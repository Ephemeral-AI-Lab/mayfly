#!/usr/bin/env node
/**
 * Official dataset fetcher, cache manager, and clean workspace materializer for
 * Aider Polyglot, SWE-bench Verified, and Terminal-Bench 2.0 tasks.
 *
 * Ensures zero solution leakage (strips `.meta/` & `.approaches/` for Polyglot,
 * holds back `test_patch` for SWE-bench, and holds back hidden `tests/` for
 * Terminal-Bench until isolated verification).
 *
 * @module script/benchmark/fetch-datasets
 */

import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CACHE_DIR } from './common.mjs'

const MANIFEST_PATH = fileURLToPath(new URL('./manifest.json', import.meta.url))
const VALID_SUITES = new Set(['polyglot', 'swebench', 'terminal-bench', 'multiagent'])

// ---------------------------------------------------------------------------
// Manifest loading & validation
// ---------------------------------------------------------------------------

/** Load and validate the curated benchmark manifest (`script/benchmark/manifest.json`). */
export function loadManifest(manifestPath = MANIFEST_PATH) {
  const raw = readFileSync(manifestPath, 'utf8')
  const manifest = JSON.parse(raw)
  if (!manifest || !Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    throw new Error(`Invalid benchmark manifest at ${manifestPath}: missing tasks array`)
  }
  const seenIds = new Set()
  for (const task of manifest.tasks) {
    for (const field of ['id', 'suite', 'language', 'title', 'source', 'promptTemplate', 'verifyCommand', 'timeoutMs']) {
      if (task[field] === undefined || task[field] === null || task[field] === '') {
        throw new Error(`Manifest task "${String(task?.id ?? 'unknown')}" is missing required field "${field}"`)
      }
    }
    if (!VALID_SUITES.has(task.suite)) {
      throw new Error(`Manifest task "${task.id}" has unsupported suite "${task.suite}"`)
    }
    if (!Array.isArray(task.scenarios) || task.scenarios.length === 0) {
      throw new Error(`Manifest task "${task.id}" must declare a non-empty scenarios array`)
    }
    if (seenIds.has(task.id)) {
      throw new Error(`Duplicate manifest task id "${task.id}"`)
    }
    seenIds.add(task.id)
    if (task.suite === 'polyglot' && !task.exercisePath) {
      throw new Error(`Polyglot task "${task.id}" is missing exercisePath`)
    }
    if (task.suite === 'swebench' && (!task.instanceId || !task.repo || !task.baseCommit)) {
      throw new Error(`SWE-bench task "${task.id}" requires instanceId, repo, and baseCommit`)
    }
    if (task.suite === 'terminal-bench' && !task.taskDir) {
      throw new Error(`Terminal-Bench task "${task.id}" is missing taskDir`)
    }
    if (task.suite === 'multiagent' && (!task.collaborationKind || !task.dimension)) {
      throw new Error(`Multi-agent task "${task.id}" requires collaborationKind and dimension`)
    }
  }
  return manifest
}

// ---------------------------------------------------------------------------
// Subprocess & git helpers
// ---------------------------------------------------------------------------

function runExec(cmd, args, options = {}) {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
    ...options,
  })
}

function initCleanGitRepo(dir, commitMessage = 'Initial benchmark baseline') {
  if (!existsSync(join(dir, '.git'))) {
    runExec('git', ['init', '-q'], { cwd: dir })
  }
  runExec('git', ['config', 'user.email', 'benchmark@mayfly.local'], { cwd: dir })
  runExec('git', ['config', 'user.name', 'Mayfly Benchmark'], { cwd: dir })
  runExec('git', ['add', '-A'], { cwd: dir })
  const status = runExec('git', ['status', '--porcelain'], { cwd: dir }).trim()
  if (status.length > 0) {
    runExec('git', ['commit', '-q', '-m', commitMessage], { cwd: dir })
  }
}

function normalizeSuites(suites) {
  if (!suites || suites === 'all') return ['polyglot', 'swebench', 'terminal-bench', 'multiagent']
  const list = Array.isArray(suites)
    ? suites
    : String(suites).split(',').map(s => s.trim()).filter(Boolean)
  if (list.includes('all')) return ['polyglot', 'swebench', 'terminal-bench', 'multiagent']
  const resolved = []
  for (const suite of list) {
    if (!VALID_SUITES.has(suite)) {
      throw new Error(`Unknown benchmark suite "${suite}"; expected polyglot, swebench, terminal-bench, multiagent, or all`)
    }
    if (!resolved.includes(suite)) resolved.push(suite)
  }
  return resolved
}

// ---------------------------------------------------------------------------
// SWE-bench Verified parquet reader & repo cache
// ---------------------------------------------------------------------------

function readSweBenchInstancesFromParquet(parquetPath, instanceIds) {
  const pyCode = [
    'import json, sys, pyarrow.parquet as pq',
    'parquet_path = sys.argv[1]',
    'wanted = set(json.loads(sys.argv[2]))',
    'table = pq.read_table(parquet_path)',
    'cols = table.column_names',
    'out = {}',
    'for i in range(table.num_rows):',
    '    iid = table["instance_id"][i].as_py()',
    '    if iid in wanted:',
    '        row = {c: table[c][i].as_py() for c in cols}',
    '        for key in ("FAIL_TO_PASS", "PASS_TO_PASS"):',
    '            if isinstance(row.get(key), str):',
    '                try: row[key] = json.loads(row[key])',
    '                except Exception: pass',
    '        out[iid] = row',
    'print(json.dumps(out))',
  ].join('\n')

  const attempts = [
    ['uv', ['run', '--offline', '--with', 'pyarrow', 'python3', '-c', pyCode, parquetPath, JSON.stringify(instanceIds)]],
    ['python3', ['-c', pyCode, parquetPath, JSON.stringify(instanceIds)]],
    ['uv', ['run', '--with', 'pyarrow', 'python3', '-c', pyCode, parquetPath, JSON.stringify(instanceIds)]],
  ]

  let lastError = null
  for (const [cmd, args] of attempts) {
    try {
      const stdout = runExec(cmd, args)
      return JSON.parse(stdout)
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`Failed to read SWE-bench parquet at ${parquetPath}: ${lastError instanceof Error ? lastError.message : String(lastError)}`)
}

function getCachedSweBenchRow({ instanceId, cacheDir }) {
  const instanceCacheDir = join(cacheDir, 'swebench-instances')
  const cachedFile = join(instanceCacheDir, `${instanceId}.json`)
  if (existsSync(cachedFile)) {
    return JSON.parse(readFileSync(cachedFile, 'utf8'))
  }
  const parquetPath = join(cacheDir, 'swe-bench-verified.parquet')
  if (!existsSync(parquetPath)) {
    throw new Error(`SWE-bench parquet not found at ${parquetPath}; run fetch-datasets.mjs first`)
  }
  const rows = readSweBenchInstancesFromParquet(parquetPath, [instanceId])
  const row = rows[instanceId]
  if (!row) {
    throw new Error(`SWE-bench instance "${instanceId}" not found in ${parquetPath}`)
  }
  mkdirSync(instanceCacheDir, { recursive: true })
  writeFileSync(cachedFile, `${JSON.stringify(row, null, 2)}\n`)
  return row
}

function ensureSweBenchRepoCached({ repo, baseCommit, cacheDir }) {
  const reposDir = join(cacheDir, 'repos')
  mkdirSync(reposDir, { recursive: true })
  const slug = repo.replaceAll('/', '__')
  const repoCachePath = join(reposDir, `${slug}.git`)
  const repoUrl = `https://github.com/${repo}.git`

  if (!existsSync(repoCachePath)) {
    runExec('git', ['init', '--bare', '-q', repoCachePath])
    runExec('git', ['--git-dir', repoCachePath, 'remote', 'add', 'origin', repoUrl])
  }

  const benchRef = `refs/bench/${baseCommit}`
  let hasCommit = false
  try {
    runExec('git', ['--git-dir', repoCachePath, 'cat-file', '-e', `${baseCommit}^{commit}`])
    hasCommit = true
  } catch {
    hasCommit = false
  }

  if (!hasCommit) {
    try {
      runExec('git', ['--git-dir', repoCachePath, 'fetch', '--depth', '1', 'origin', `${baseCommit}:${benchRef}`])
    } catch {
      runExec('git', ['--git-dir', repoCachePath, 'fetch', 'origin'])
      runExec('git', ['--git-dir', repoCachePath, 'update-ref', benchRef, baseCommit])
    }
  } else {
    runExec('git', ['--git-dir', repoCachePath, 'update-ref', benchRef, baseCommit])
  }
  return repoCachePath
}

// ---------------------------------------------------------------------------
// Dataset caching (`ensureDatasetsCached`)
// ---------------------------------------------------------------------------

/**
 * Ensure the requested official benchmark datasets are cached under `cacheDir`.
 * Supports `suites: ['polyglot', 'swebench', 'terminal-bench']` or `'all'`.
 */
export async function ensureDatasetsCached({
  suites = 'all',
  cacheDir = CACHE_DIR,
} = {}) {
  const manifest = loadManifest()
  const selectedSuites = normalizeSuites(suites)
  mkdirSync(cacheDir, { recursive: true })

  const summary = {
    cacheDir,
    suites: {},
  }

  if (selectedSuites.includes('polyglot')) {
    const src = manifest.sources.polyglot
    const repoDir = join(cacheDir, 'polyglot-benchmark')
    if (!existsSync(join(repoDir, '.git'))) {
      runExec('git', ['clone', '--depth', '1', src.repoUrl, repoDir])
    }
    const head = runExec('git', ['-C', repoDir, 'rev-parse', 'HEAD']).trim()
    summary.suites.polyglot = { path: repoDir, commit: head, ready: true }
  }

  if (selectedSuites.includes('swebench')) {
    const src = manifest.sources.swebench
    const parquetPath = join(cacheDir, 'swe-bench-verified.parquet')
    if (!existsSync(parquetPath)) {
      const response = await fetch(src.parquetUrl)
      if (!response.ok) {
        throw new Error(`Failed to download SWE-bench Verified parquet: HTTP ${String(response.status)}`)
      }
      const bytes = new Uint8Array(await response.arrayBuffer())
      writeFileSync(parquetPath, bytes)
    }
    const sweTasks = manifest.tasks.filter(t => t.suite === 'swebench')
    const instanceCacheDir = join(cacheDir, 'swebench-instances')
    mkdirSync(instanceCacheDir, { recursive: true })
    const missingIds = sweTasks
      .map(t => t.instanceId)
      .filter(id => !existsSync(join(instanceCacheDir, `${id}.json`)))
    if (missingIds.length > 0) {
      const rows = readSweBenchInstancesFromParquet(parquetPath, missingIds)
      for (const id of missingIds) {
        if (!rows[id]) {
          throw new Error(`Curated SWE-bench instance "${id}" missing from ${parquetPath}`)
        }
        writeFileSync(join(instanceCacheDir, `${id}.json`), `${JSON.stringify(rows[id], null, 2)}\n`)
      }
    }
    summary.suites.swebench = {
      path: parquetPath,
      instancesCached: sweTasks.length,
      ready: true,
    }
  }

  if (selectedSuites.includes('terminal-bench') || selectedSuites.includes('multiagent')) {
    const src = manifest.sources['terminal-bench']
    const repoDir = join(cacheDir, 'terminal-bench')
    if (!existsSync(join(repoDir, 'tasks'))) {
      if (existsSync(repoDir)) rmSync(repoDir, { recursive: true, force: true })
      runExec('git', ['clone', '--depth', '1', src.repoUrl, repoDir])
    }
    const head = runExec('git', ['-C', repoDir, 'rev-parse', 'HEAD']).trim()
    summary.suites['terminal-bench'] = { path: repoDir, commit: head, ready: true }
  }

  if (selectedSuites.includes('multiagent')) {
    const parquetSpecs = [
      ['swebench', 'swe-bench-verified.parquet', manifest.sources?.swebench?.parquetUrl],
      ['cooperbench', 'cooperbench.parquet', manifest.sources?.cooperbench?.parquetUrl],
      ['commit0', 'commit0.parquet', manifest.sources?.commit0?.parquetUrl],
      ['swe-evo', 'swe-evo.parquet', manifest.sources?.['swe-evo']?.parquetUrl],
    ]
    for (const [label, fileName, url] of parquetSpecs) {
      const dest = join(cacheDir, fileName)
      if (!existsSync(dest) && url) {
        const res = await fetch(url)
        if (!res.ok) {
          throw new Error(`Failed downloading ${label} parquet: HTTP ${String(res.status)}`)
        }
        writeFileSync(dest, new Uint8Array(await res.arrayBuffer()))
      }
    }
    summary.suites.multiagent = {
      sweBenchParquet: join(cacheDir, 'swe-bench-verified.parquet'),
      cooperbenchParquet: join(cacheDir, 'cooperbench.parquet'),
      commit0Parquet: join(cacheDir, 'commit0.parquet'),
      sweEvoParquet: join(cacheDir, 'swe-evo.parquet'),
      ready: true,
    }
  }

  return summary
}

// ---------------------------------------------------------------------------
// Clean task workspace materialization (`materializeTaskWorkspace`)
// ---------------------------------------------------------------------------

function readPolyglotInstructions(exerciseDir) {
  const docsDir = join(exerciseDir, '.docs')
  const parts = []
  for (const name of ['introduction.md', 'instructions.md', 'instructions.append.md']) {
    const p = join(docsDir, name)
    if (existsSync(p)) {
      parts.push(readFileSync(p, 'utf8').trim())
    }
  }
  return parts.join('\n\n')
}

function materializePolyglotTask({ task, cacheDir, destDir }) {
  const exerciseDir = join(cacheDir, 'polyglot-benchmark', task.exercisePath)
  if (!existsSync(exerciseDir)) {
    throw new Error(`Polyglot exercise directory not found: ${exerciseDir}`)
  }

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  for (const entry of readdirSync(exerciseDir, { withFileTypes: true })) {
    // Strip official reference solutions and approaches so the model cannot cheat.
    if (entry.name === '.meta' || entry.name === '.approaches' || entry.name === '.git') continue
    cpSync(join(exerciseDir, entry.name), join(destDir, entry.name), { recursive: true })
  }

  initCleanGitRepo(destDir, `Polyglot baseline: ${task.id}`)

  const instructions = readPolyglotInstructions(exerciseDir)
  const prompt = task.promptTemplate.replace('{{INSTRUCTIONS}}', instructions)

  return {
    task,
    workDir: destDir,
    prompt,
    testPatch: null,
    verifyCommand: task.verifyCommand,
    metadata: {
      suite: 'polyglot',
      exercisePath: task.exercisePath,
      source: task.source,
    },
  }
}

function materializeSweBenchTask({ task, cacheDir, destDir }) {
  const row = getCachedSweBenchRow({ instanceId: task.instanceId, cacheDir })
  const repoCachePath = ensureSweBenchRepoCached({
    repo: task.repo,
    baseCommit: task.baseCommit,
    cacheDir,
  })

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  runExec('git', ['init', '-q', destDir])
  runExec('git', ['-C', destDir, 'remote', 'add', 'origin', repoCachePath])
  runExec('git', ['-C', destDir, 'fetch', '--depth', '1', 'origin', `refs/bench/${task.baseCommit}`])
  runExec('git', ['-C', destDir, 'checkout', '-q', '-b', 'bench-base', 'FETCH_HEAD'])
  runExec('git', ['-C', destDir, 'config', 'user.email', 'benchmark@mayfly.local'])
  runExec('git', ['-C', destDir, 'config', 'user.name', 'Mayfly Benchmark'])

  const problemStatement = String(row.problem_statement ?? '').trim()
  const prompt = task.promptTemplate.replace('{{PROBLEM_STATEMENT}}', problemStatement)

  return {
    task,
    workDir: destDir,
    prompt,
    testPatch: String(row.test_patch ?? ''),
    verifyCommand: task.verifyCommand,
    metadata: {
      suite: 'swebench',
      instanceId: row.instance_id,
      repo: row.repo,
      baseCommit: row.base_commit,
      version: row.version,
      difficulty: row.difficulty,
      failToPass: Array.isArray(row.FAIL_TO_PASS) ? row.FAIL_TO_PASS : [],
      passToPass: Array.isArray(row.PASS_TO_PASS) ? row.PASS_TO_PASS : [],
      evalScript: String(row.eval_script ?? ''),
    },
  }
}

function materializeTerminalBenchTask({ task, cacheDir, destDir }) {
  const tbTaskDir = join(cacheDir, 'terminal-bench', task.taskDir)
  const envDir = join(tbTaskDir, 'environment')
  const hiddenTestsDir = join(tbTaskDir, 'tests')
  const instructionPath = join(tbTaskDir, 'instruction.md')

  if (!existsSync(envDir) || !existsSync(instructionPath)) {
    throw new Error(`Terminal-Bench task assets incomplete under ${tbTaskDir}`)
  }

  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })

  const dockerfilePath = join(envDir, 'Dockerfile')
  const dockerfileText = existsSync(dockerfilePath) ? readFileSync(dockerfilePath, 'utf8') : ''
  const stripsAgentDeps = /rm\s+-rf\s+[^\n]*agent-deps/iu.test(dockerfileText)
  const copiesDataArtifactsToApp = /COPY\s+data\/artifacts\s+\/app\/artifacts\b/u.test(dockerfileText)
  const flattensAppSubdir = /^\s*COPY\s+app\/\s+\/app\/?\s*$/mu.test(dockerfileText) && existsSync(join(envDir, 'app'))
  const copiesTestsSimCToApp = /^\s*COPY\s+tests\/sim\.c\s+\/app\/?\s*$/mu.test(dockerfileText)

  if (copiesDataArtifactsToApp && existsSync(join(envDir, 'data'))) {
    const dataArtifacts = join(envDir, 'data', 'artifacts')
    const dataExamples = join(envDir, 'data', 'examples')
    if (existsSync(dataArtifacts)) {
      cpSync(dataArtifacts, join(destDir, 'artifacts'), { recursive: true })
      const x86Bin = join(destDir, 'artifacts', 'archive-tool-linux-x86_64')
      const targetBin = join(destDir, 'artifacts', 'archive-tool')
      if (existsSync(x86Bin)) {
        cpSync(x86Bin, targetBin)
        chmodSync(targetBin, 0o755)
        for (const f of readdirSync(join(destDir, 'artifacts'))) {
          if (f.startsWith('archive-tool-linux-')) {
            rmSync(join(destDir, 'artifacts', f), { force: true })
          }
        }
      }
    }
    if (existsSync(dataExamples)) {
      cpSync(dataExamples, join(destDir, 'examples'), { recursive: true })
    }
  } else if (flattensAppSubdir) {
    for (const entry of readdirSync(join(envDir, 'app'), { withFileTypes: true })) {
      if (entry.name === '.git') continue
      cpSync(join(envDir, 'app', entry.name), join(destDir, entry.name), { recursive: true })
    }
  } else if (copiesTestsSimCToApp) {
    if (existsSync(join(envDir, 'tests', 'sim.c'))) {
      cpSync(join(envDir, 'tests', 'sim.c'), join(destDir, 'sim.c'))
    }
    if (existsSync(join(envDir, 'gates.txt'))) {
      cpSync(join(envDir, 'gates.txt'), join(destDir, 'gates.txt'))
    }
  } else {
    for (const entry of readdirSync(envDir, { withFileTypes: true })) {
      // Copy only task environment inputs; hold hidden tests/ and ephemeral Docker build manifests out of /app.
      if (entry.name === 'Dockerfile' || entry.name === '.git') continue
      if (stripsAgentDeps && (entry.name === 'pyproject.toml' || entry.name === 'uv.lock')) continue
      cpSync(join(envDir, entry.name), join(destDir, entry.name), { recursive: true })
    }
  }

  initCleanGitRepo(destDir, `Terminal-Bench baseline: ${task.id}`)

  const instruction = readFileSync(instructionPath, 'utf8')
    .replace(/^\s*<!--\s*harbor-canary[^\n]*-->\s*/iu, '')
    .trim()
  const prompt = task.promptTemplate.replace('{{INSTRUCTIONS}}', instruction)

  return {
    task,
    workDir: destDir,
    prompt,
    testPatch: null,
    verifyCommand: task.verifyCommand,
    metadata: {
      suite: 'terminal-bench',
      taskDir: task.taskDir,
      hiddenTestsDir: existsSync(hiddenTestsDir) ? hiddenTestsDir : null,
      source: task.source,
    },
  }
}

function extractPatchTargetPaths(patchText) {
  const files = new Set()
  for (const line of String(patchText ?? '').split(/\r?\n/u)) {
    const m = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line)
    if (m?.[2]) files.add(m[2])
  }
  return [...files]
}

function getCachedMultiAgentInstanceRow({ prefix, parquetFile, instanceId, cacheDir }) {
  const instDir = join(cacheDir, 'multiagent-instances')
  const slug = instanceId.replaceAll('/', '__')
  const cachedPath = join(instDir, `${prefix}__${slug}.json`)
  if (existsSync(cachedPath)) {
    return JSON.parse(readFileSync(cachedPath, 'utf8'))
  }
  const parquetPath = join(cacheDir, parquetFile)
  if (!existsSync(parquetPath)) {
    throw new Error(`Parquet ${parquetPath} not found; run fetch-datasets.mjs --suite multiagent first`)
  }
  const rows = readSweBenchInstancesFromParquet(parquetPath, [instanceId])
  const row = rows[instanceId]
  if (!row) {
    throw new Error(`Instance "${instanceId}" not found in ${parquetPath}`)
  }
  mkdirSync(instDir, { recursive: true })
  writeFileSync(cachedPath, `${JSON.stringify(row, null, 2)}\n`, 'utf8')
  return row
}

function checkoutCleanCachedRepo({ repo, baseCommit, cacheDir, destDir }) {
  const repoCachePath = ensureSweBenchRepoCached({ repo, baseCommit, cacheDir })
  rmSync(destDir, { recursive: true, force: true })
  mkdirSync(destDir, { recursive: true })
  runExec('git', ['init', '-q', destDir])
  runExec('git', ['-C', destDir, 'remote', 'add', 'origin', repoCachePath])
  runExec('git', ['-C', destDir, 'fetch', '--depth', '1', 'origin', `refs/bench/${baseCommit}`])
  runExec('git', ['-C', destDir, 'checkout', '-q', '-b', 'bench-base', 'FETCH_HEAD'])
  runExec('git', ['-C', destDir, 'config', 'user.email', 'benchmark@mayfly.local'])
  runExec('git', ['-C', destDir, 'config', 'user.name', 'Mayfly Benchmark'])
  return repoCachePath
}

function materializeMultiAgentTask({ task, cacheDir, destDir }) {
  const kind = task.collaborationKind
  if (kind === 'tbench-best-of-n') {
    const base = materializeTerminalBenchTask({ task, cacheDir, destDir })
    return {
      ...base,
      metadata: {
        ...base.metadata,
        suite: 'multiagent',
        dimension: task.dimension,
        collaborationKind: kind,
      },
    }
  }

  if (kind === 'swebench') {
    const row = getCachedSweBenchRow({ instanceId: task.instanceId, cacheDir })
    checkoutCleanCachedRepo({ repo: task.repo, baseCommit: task.baseCommit, cacheDir, destDir })
    const prompt = task.promptTemplate.replace('{{PROBLEM_STATEMENT}}', String(row.problem_statement ?? '').trim())
    const verifySteps = [{
      label: row.instance_id,
      testPatch: String(row.test_patch ?? ''),
      testFiles: extractPatchTargetPaths(row.test_patch),
      command: task.verifyCommand,
    }]
    return {
      task,
      workDir: destDir,
      prompt,
      testPatch: null,
      verifySteps,
      verifyCommand: task.verifyCommand,
      metadata: {
        suite: 'multiagent',
        dimension: task.dimension,
        collaborationKind: kind,
        instanceId: row.instance_id,
        repo: task.repo,
        baseCommit: task.baseCommit,
        difficulty: row.difficulty,
        failToPass: Array.isArray(row.FAIL_TO_PASS) ? row.FAIL_TO_PASS : [],
      },
    }
  }

  if (kind === 'cooperbench') {
    const ids = Array.isArray(task.cooperInstanceIds) ? task.cooperInstanceIds : []
    if (ids.length < 2) {
      throw new Error(`CooperBench task "${task.id}" requires at least 2 cooperInstanceIds`)
    }
    const rows = ids.map(instanceId => getCachedMultiAgentInstanceRow({
      prefix: 'cb',
      parquetFile: 'cooperbench.parquet',
      instanceId,
      cacheDir,
    }))
    checkoutCleanCachedRepo({ repo: task.repo, baseCommit: task.baseCommit, cacheDir, destDir })
    const combinedSpec = rows
      .map((r, idx) => `### Feature ${String(idx + 1)} (\`${r.instance_id}\`)\n\n${String(r.problem_statement ?? '').trim()}`)
      .join('\n\n---\n\n')
    const prompt = task.promptTemplate.replace('{{PROBLEM_STATEMENT}}', combinedSpec)
    const verifySteps = rows.map(r => ({
      label: r.instance_id,
      testPatch: String(r.test_patch ?? ''),
      testFiles: extractPatchTargetPaths(r.test_patch),
      command: task.verifyCommand,
    }))
    return {
      task,
      workDir: destDir,
      prompt,
      testPatch: null,
      verifySteps,
      verifyCommand: task.verifyCommand,
      metadata: {
        suite: 'multiagent',
        dimension: task.dimension,
        collaborationKind: kind,
        repo: task.repo,
        baseCommit: task.baseCommit,
        cooperInstanceIds: ids,
      },
    }
  }

  if (kind === 'commit0') {
    const row = getCachedMultiAgentInstanceRow({
      prefix: 'c0',
      parquetFile: 'commit0.parquet',
      instanceId: task.commit0Id,
      cacheDir,
    })
    checkoutCleanCachedRepo({ repo: task.repo, baseCommit: task.baseCommit, cacheDir, destDir })
    const specText = `Target package directory: \`${String(row.src_dir ?? '')}\`\nTest directory (read-only specification): \`tests/\``
    const prompt = task.promptTemplate.replace('{{PROBLEM_STATEMENT}}', specText)
    return {
      task,
      workDir: destDir,
      prompt,
      testPatch: null,
      restorePathsBeforeVerify: ['tests'],
      verifyCommand: task.verifyCommand,
      metadata: {
        suite: 'multiagent',
        dimension: task.dimension,
        collaborationKind: kind,
        commit0Id: task.commit0Id,
        repo: task.repo,
        baseCommit: task.baseCommit,
      },
    }
  }

  if (kind === 'swe-evo') {
    const row = getCachedMultiAgentInstanceRow({
      prefix: 'se',
      parquetFile: 'swe-evo.parquet',
      instanceId: task.sweEvoId,
      cacheDir,
    })
    checkoutCleanCachedRepo({ repo: task.repo, baseCommit: task.baseCommit, cacheDir, destDir })
    const prompt = task.promptTemplate.replace('{{PROBLEM_STATEMENT}}', String(row.problem_statement ?? '').trim())
    const failToPass = Array.isArray(row.FAIL_TO_PASS) ? row.FAIL_TO_PASS : []
    const normalizedF2p = [...new Set(failToPass.map(raw => {
      const s = String(raw ?? '').trim()
      return s.includes('[') && !s.endsWith(']') ? s.slice(0, s.indexOf('[')) : s
    }).filter(s => s.length > 0 && !s.startsWith('dask/tests/test_distributed.py::')))]
    const f2pQuoted = normalizedF2p.map(item => `'${item.replaceAll('\'', '\'\\\'\'')}'`).join(' ')
    const resolvedVerifyCmd = f2pQuoted.length > 0
      ? task.verifyCommand.replace('{{FAIL_TO_PASS_ARGS}}', f2pQuoted)
      : task.verifyCommand
    const verifySteps = [{
      label: row.instance_id,
      testPatch: String(row.test_patch ?? ''),
      testFiles: extractPatchTargetPaths(row.test_patch),
      command: resolvedVerifyCmd,
    }]
    return {
      task,
      workDir: destDir,
      prompt,
      testPatch: null,
      verifySteps,
      verifyCommand: resolvedVerifyCmd,
      metadata: {
        suite: 'multiagent',
        dimension: task.dimension,
        collaborationKind: kind,
        sweEvoId: task.sweEvoId,
        repo: task.repo,
        baseCommit: task.baseCommit,
        failToPassCount: failToPass.length,
      },
    }
  }

  throw new Error(`Unsupported multiagent collaborationKind: ${String(kind)}`)
}

/**
 * Materialize a clean, git-initialized workspace for any manifest task without
 * leaking hidden tests or reference solutions.
 */
export async function materializeTaskWorkspace({
  task,
  cacheDir = CACHE_DIR,
  destDir,
} = {}) {
  if (!task || !task.suite) {
    throw new Error('materializeTaskWorkspace requires a valid manifest task object')
  }
  if (!destDir) {
    throw new Error('materializeTaskWorkspace requires a destDir path')
  }

  const targetDir = resolve(destDir)
  if (task.suite === 'polyglot') {
    return materializePolyglotTask({ task, cacheDir, destDir: targetDir })
  }
  if (task.suite === 'swebench') {
    return materializeSweBenchTask({ task, cacheDir, destDir: targetDir })
  }
  if (task.suite === 'terminal-bench') {
    return materializeTerminalBenchTask({ task, cacheDir, destDir: targetDir })
  }
  if (task.suite === 'multiagent') {
    return materializeMultiAgentTask({ task, cacheDir, destDir: targetDir })
  }
  throw new Error(`Unsupported benchmark suite: ${String(task.suite)}`)
}

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  let suite = 'all'
  let cacheDir = CACHE_DIR
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      help = true
    } else if (arg === '--suite' || arg.startsWith('--suite=')) {
      suite = arg.startsWith('--suite=') ? arg.slice('--suite='.length) : argv[++i]
      if (!suite) throw new Error('--suite requires a value')
    } else if (arg === '--cache-dir' || arg.startsWith('--cache-dir=')) {
      cacheDir = resolve(arg.startsWith('--cache-dir=') ? arg.slice('--cache-dir='.length) : argv[++i])
    } else if (arg !== '--') {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return { suite, cacheDir, help }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  try {
    const opts = parseCliArgs(process.argv.slice(2))
    if (opts.help) {
      process.stdout.write(
        'Usage: node script/benchmark/fetch-datasets.mjs [--suite all|polyglot|swebench|terminal-bench] [--cache-dir <dir>]\n',
      )
      process.exit(0)
    }
    const result = await ensureDatasetsCached({ suites: opts.suite, cacheDir: opts.cacheDir })
    console.log(JSON.stringify(result, null, 2))
  } catch (error) {
    console.error(`fetch-datasets failed: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
