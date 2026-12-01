#!/usr/bin/env node
/**
 * Unified CLI entrypoint for the Mayfly A/B real-benchmark harness comparing
 * Track A (Control: Mayfly headless inside a brand-new E2B sandbox) vs
 * Track B (Experimental: `mayfly-cloud` + LayerFS 2.0 + Scenarios 1~5).
 *
 * @module script/benchmark/run
 */

import { mkdirSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import {
  CACHE_DIR,
  DEFAULT_PROFILE,
  PROTECTED_SANDBOX_ID,
  ROOT,
  checkE2bHealth,
  cleanupNewCubeSandboxes,
  collectSecrets,
  listCubeSandboxes,
  redactText,
  resolveE2bConfig,
  resolveTaskTimeoutMs,
} from './common.mjs'
import { ensureDatasetsCached, loadManifest } from './fetch-datasets.mjs'
import { loadPricingTable } from './metrics.mjs'
import { generateBenchmarkReport } from './report.mjs'
import { ensureOfflineRuntimeTarball, runControlTrack } from './runner-control-e2b.mjs'
import { runMayflyCloudTrack } from './runner-mayfly-cloud.mjs'

const VALID_TRACKS = new Set(['control', 'cloud', 'both'])
const VALID_SUITES = ['polyglot', 'swebench', 'terminal-bench', 'multiagent']
const VALID_SCENARIOS = ['1', '2', '3', '4', '5', '6']
const DEFAULT_TIMEOUT_MS = 300_000

const HELP_TEXT = `Mayfly A/B Cloud Sandbox Real-Benchmark Harness

Usage:
  node script/benchmark/run.mjs [options]

Options:
  --track <control|cloud|both>              Tracks to run (default: both)
  --suite <polyglot|swebench|terminal-bench|multiagent|all>
                                            Comma-separated suite filter or "all" (default: all)
  --scenario <1,2,3,4,5,6|all>              Comma-separated scenario filter or "all" (default: all)
  --tasks <id1,id2,...>                     Optional comma-separated task ID subset
  --fetch-only                              Download/cache official datasets and exit 0
  --dry-run                                 Validate manifest, print plan & check E2B health (no sandboxes/LLMs)
  --timeout-ms <ms>                         Per-task turn timeout in milliseconds (default: 300000)
  --artifacts <dir>                         Artifacts base directory (default: .artifacts/benchmarks)
  --profile <name>                          dsh Host profile name (default: ${DEFAULT_PROFILE})
  --api-url <url>                           Override E2B control-plane API URL
  --sandbox-url <url>                       Override E2B sandbox data-plane URL
  --template <id>                           Override E2B sandbox template ID
  --repeats <n>                             Repeat each track N times for Pass@k / variance (default: 1)
  --pricing <file>                          Optional JSON model pricing map for USD cost estimation
  --team                                    Enable native Agent Teams coordination mode (--team)
  --swarm                                   Enable Cloud Swarm shared-board coordination mode (--swarm)
  --parallel-tracks                         Run Track A and Track B concurrently when --track=both
  --keep-sandboxes                          Preserve newly created sandboxes after completion
  -h, --help                                Show this help
`

function parseCsvList(raw, flagName) {
  const items = raw.split(',').map(part => part.trim()).filter(Boolean)
  if (items.length === 0) throw new Error(`${flagName} requires at least one value`)
  return [...new Set(items)]
}

function normalizeSuites(raw) {
  const token = raw.trim().toLowerCase()
  if (token === 'all') return [...VALID_SUITES]
  const parts = parseCsvList(token, '--suite')
  for (const part of parts) {
    if (!VALID_SUITES.includes(part)) {
      throw new Error(`Invalid --suite value "${part}"; expected polyglot, swebench, terminal-bench, multiagent, or all`)
    }
  }
  return parts
}

function normalizeScenarios(raw) {
  const token = raw.trim().toLowerCase()
  if (token === 'all') return [...VALID_SCENARIOS]
  const parts = parseCsvList(token, '--scenario').map(p => p.replace(/^(?:scenario-|s)/u, ''))
  for (const part of parts) {
    if (!VALID_SCENARIOS.includes(part)) {
      throw new Error(`Invalid --scenario value "${part}"; expected 1, 2, 3, 4, 5, 6, or all`)
    }
  }
  return [...new Set(parts)]
}

/**
 * Parse and validate CLI arguments for `script/benchmark/run.mjs`.
 */
export function parseBenchmarkArgs(argv = []) {
  let help = false
  let track = 'both'
  let suiteRaw = 'all'
  let scenarioRaw = 'all'
  let taskIds = null
  let fetchOnly = false
  let dryRun = false
  let timeoutMs = DEFAULT_TIMEOUT_MS
  let timeoutOverrideMs = null
  let artifactsDir = resolve(ROOT, '.artifacts/benchmarks')
  let profile = DEFAULT_PROFILE
  let apiUrl
  let sandboxUrl
  let template
  let repeats = 1
  let pricingFile = process.env.MAYFLY_BENCH_PRICING_FILE || null
  let team = false
  let swarm = false
  let parallelTracks = false
  let keepSandboxes = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--fetch-only') {
      fetchOnly = true
      continue
    }
    if (arg === '--dry-run') {
      dryRun = true
      continue
    }
    if (arg === '--team') {
      team = true
      continue
    }
    if (arg === '--swarm') {
      swarm = true
      continue
    }
    if (arg === '--parallel-tracks') {
      parallelTracks = true
      continue
    }
    if (arg === '--keep-sandboxes') {
      keepSandboxes = true
      continue
    }
    const readValue = name => {
      if (arg.startsWith(`${name}=`)) {
        const value = arg.slice(name.length + 1)
        if (value.trim() === '') throw new Error(`${name} requires a value`)
        return value
      }
      const next = argv[++i]
      if (next === undefined || next.trim() === '' || next.startsWith('-')) {
        throw new Error(`${name} requires a value`)
      }
      return next
    }

    if (arg === '--track' || arg.startsWith('--track=')) {
      const value = readValue('--track').trim().toLowerCase()
      if (!VALID_TRACKS.has(value)) {
        throw new Error(`Invalid --track value "${value}"; expected control, cloud, or both`)
      }
      track = value
    } else if (arg === '--suite' || arg.startsWith('--suite=')) {
      suiteRaw = readValue('--suite')
    } else if (arg === '--scenario' || arg.startsWith('--scenario=')) {
      scenarioRaw = readValue('--scenario')
    } else if (arg === '--tasks' || arg.startsWith('--tasks=')) {
      taskIds = parseCsvList(readValue('--tasks'), '--tasks')
    } else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const parsed = Number(readValue('--timeout-ms'))
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--timeout-ms requires a positive integer')
      }
      timeoutMs = parsed
      timeoutOverrideMs = parsed
    } else if (arg === '--artifacts' || arg.startsWith('--artifacts=')) {
      artifactsDir = resolve(readValue('--artifacts'))
    } else if (arg === '--profile' || arg.startsWith('--profile=')) {
      profile = readValue('--profile')
    } else if (arg === '--api-url' || arg.startsWith('--api-url=')) {
      apiUrl = readValue('--api-url').replace(/\/+$/u, '')
    } else if (arg === '--sandbox-url' || arg.startsWith('--sandbox-url=')) {
      sandboxUrl = readValue('--sandbox-url').replace(/\/+$/u, '')
    } else if (arg === '--template' || arg.startsWith('--template=')) {
      template = readValue('--template').trim()
    } else if (arg === '--repeats' || arg.startsWith('--repeats=')) {
      const parsed = Number(readValue('--repeats'))
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--repeats requires a positive integer')
      }
      repeats = parsed
    } else if (arg === '--pricing' || arg.startsWith('--pricing=')) {
      pricingFile = resolve(readValue('--pricing'))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  if (team && swarm) {
    throw new Error('--team and --swarm cannot be combined')
  }

  return {
    help,
    track,
    suites: normalizeSuites(suiteRaw),
    scenarios: normalizeScenarios(scenarioRaw),
    taskIds,
    fetchOnly,
    dryRun,
    timeoutMs,
    timeoutOverrideMs,
    artifactsDir,
    profile,
    apiUrl,
    sandboxUrl,
    template,
    repeats,
    pricingFile,
    team,
    swarm,
    parallelTracks,
    keepSandboxes,
  }
}

/**
 * Validate manifest task schema and return normalized task list.
 */
export function validateManifestTasks(manifest) {
  const tasks = Array.isArray(manifest) ? manifest : manifest?.tasks
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('Manifest must contain a non-empty tasks array')
  }
  const seenIds = new Set()
  const errors = []

  for (const task of tasks) {
    if (!task || typeof task !== 'object') {
      errors.push('Encountered non-object task entry in manifest')
      continue
    }
    const requiredStrings = ['id', 'suite', 'language', 'title', 'verifyCommand']
    for (const field of requiredStrings) {
      if (typeof task[field] !== 'string' || task[field].trim() === '') {
        errors.push(`Task "${String(task.id ?? '<missing>')}" missing non-empty string field "${field}"`)
      }
    }
    if (task.id) {
      if (seenIds.has(task.id)) errors.push(`Duplicate task id "${task.id}"`)
      seenIds.add(task.id)
    }
    if (!VALID_SUITES.includes(task.suite)) {
      errors.push(`Task "${String(task.id)}" has invalid suite "${String(task.suite)}"`)
    }
    if (!Array.isArray(task.scenarios) || task.scenarios.length === 0) {
      errors.push(`Task "${String(task.id)}" must declare a non-empty scenarios array`)
    } else {
      for (const s of task.scenarios) {
        if (!VALID_SCENARIOS.includes(String(s))) {
          errors.push(`Task "${String(task.id)}" has invalid scenario "${String(s)}"`)
        }
      }
    }
    if (typeof task.timeoutMs !== 'number' || !Number.isFinite(task.timeoutMs) || task.timeoutMs <= 0) {
      errors.push(`Task "${String(task.id)}" requires a positive numeric timeoutMs`)
    }
    if (task.suite === 'polyglot' && (typeof task.exercisePath !== 'string' || task.exercisePath.trim() === '')) {
      errors.push(`Polyglot task "${String(task.id)}" requires exercisePath`)
    }
    if (task.suite === 'swebench') {
      for (const field of ['instanceId', 'repo', 'baseCommit']) {
        if (typeof task[field] !== 'string' || task[field].trim() === '') {
          errors.push(`SWE-bench task "${String(task.id)}" requires "${field}"`)
        }
      }
    }
    if (task.suite === 'terminal-bench' && (typeof task.taskDir !== 'string' || task.taskDir.trim() === '')) {
      errors.push(`Terminal-Bench task "${String(task.id)}" requires taskDir`)
    }
    if (task.suite === 'multiagent') {
      for (const field of ['dimension', 'collaborationKind']) {
        if (typeof task[field] !== 'string' || task[field].trim() === '') {
          errors.push(`Multi-agent task "${String(task.id)}" requires "${field}"`)
        }
      }
      if (task.workerRoles !== undefined && (!Array.isArray(task.workerRoles) || task.workerRoles.length < 2)) {
        errors.push(`Multi-agent task "${String(task.id)}" workerRoles must contain at least 2 entries when provided`)
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Manifest validation failed:\n- ${errors.join('\n- ')}`)
  }
  return tasks
}

/**
 * Filter manifest tasks by `--suite`, `--scenario`, and optional `--tasks`.
 */
export function filterManifestTasks(tasks, { suites, scenarios, taskIds }) {
  const suiteSet = new Set(suites)
  const scenarioSet = new Set(scenarios.map(String))
  const idSet = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds) : null

  const filtered = tasks.filter(task => {
    if (!suiteSet.has(task.suite)) return false
    const taskScenarios = (task.scenarios ?? ['1']).map(String)
    if (!taskScenarios.some(s => scenarioSet.has(s))) return false
    if (idSet !== null && !idSet.has(task.id)) return false
    return true
  })

  if (idSet !== null) {
    const foundIds = new Set(filtered.map(t => t.id))
    const missing = [...idSet].filter(id => !foundIds.has(id))
    if (missing.length > 0) {
      throw new Error(`Requested --tasks ID(s) not matched by active suite/scenario filter: ${missing.join(', ')}`)
    }
  }

  return filtered
}

/**
 * Format a redacted execution plan summary for `--dry-run` and startup logs.
 */
export function buildExecutionPlan({ options, tasks, e2bConfig, health, runId, runArtifactsDir }) {
  const tracks = options.track === 'both' ? ['control', 'cloud'] : [options.track]
  return {
    runId,
    tracks,
    suites: options.suites,
    scenarios: options.scenarios,
    taskCount: tasks.length,
    profile: options.profile,
    template: e2bConfig.template,
    apiUrl: e2bConfig.apiUrl,
    sandboxUrl: e2bConfig.sandboxUrl,
    hasApiKey: Boolean(e2bConfig.apiKey),
    protectedSandboxId: PROTECTED_SANDBOX_ID,
    e2bHealth: health,
    artifactsDir: runArtifactsDir,
    tasks: tasks.map(t => ({
      id: t.id,
      suite: t.suite,
      language: t.language,
      title: t.title,
      scenarios: t.scenarios.map(String).filter(s => options.scenarios.includes(s)),
      timeoutMs: resolveTaskTimeoutMs(t, options, DEFAULT_TIMEOUT_MS),
    })),
  }
}

function formatPlanText(plan) {
  const lines = [
    'Mayfly A/B Benchmark Execution Plan',
    `  Run ID:            ${plan.runId}`,
    `  Tracks:            ${plan.tracks.join(', ')}`,
    `  Suites:            ${plan.suites.join(', ')}`,
    `  Scenarios:         ${plan.scenarios.map(s => `S${s}`).join(', ')}`,
    `  Profile:           ${plan.profile}`,
    `  Template:          ${plan.template}`,
    `  E2B API URL:       ${plan.apiUrl}`,
    `  E2B Sandbox URL:   ${plan.sandboxUrl}`,
    `  E2B API Key:       ${plan.hasApiKey ? 'present (redacted)' : 'MISSING'}`,
    `  E2B Health:        ${plan.e2bHealth?.reachable ? `reachable (HTTP ${String(plan.e2bHealth.status ?? 200)})` : `unreachable (${String(plan.e2bHealth?.error ?? 'unknown')})`}`,
    `  Protected Sandbox: ${plan.protectedSandboxId}`,
    `  Artifacts Dir:     ${plan.artifactsDir}`,
    `  Selected Tasks (${String(plan.taskCount)}):`,
  ]
  for (const task of plan.tasks) {
    lines.push(
      `    - [${task.suite}/${task.language}] ${task.id} (${task.scenarios.map(s => `S${s}`).join(',')}) — ${task.title}`,
    )
  }
  return `${lines.join('\n')}\n`
}

function generateRunId() {
  return `bench-${new Date().toISOString().replace(/[:.]/gu, '-')}`
}

/**
 * Main CLI entrypoint for `script/benchmark/run.mjs`.
 */
export async function main(argv = process.argv.slice(2)) {
  const options = parseBenchmarkArgs(argv)
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return { exitCode: 0 }
  }

  const manifest = await loadManifest()
  const allTasks = validateManifestTasks(manifest)
  const selectedTasks = filterManifestTasks(allTasks, {
    suites: options.suites,
    scenarios: options.scenarios,
    taskIds: options.taskIds,
  })

  if (options.fetchOnly) {
    const fetchResult = await ensureDatasetsCached({
      suites: options.suites,
      cacheDir: CACHE_DIR,
    })
    process.stdout.write(`Cached datasets for suites [${options.suites.join(', ')}] in ${CACHE_DIR}\n`)
    return { exitCode: 0, fetchResult }
  }

  const e2bConfig = resolveE2bConfig({
    apiUrl: options.apiUrl,
    sandboxUrl: options.sandboxUrl,
    template: options.template,
    profile: options.profile,
  })
  const secrets = collectSecrets(undefined, [e2bConfig.apiKey])
  const runId = generateRunId()
  const runArtifactsDir = join(options.artifactsDir, runId)

  const health = await checkE2bHealth({
    apiUrl: e2bConfig.apiUrl,
    apiKey: e2bConfig.apiKey,
    secrets,
  })

  const plan = buildExecutionPlan({
    options,
    tasks: selectedTasks,
    e2bConfig,
    health,
    runId,
    runArtifactsDir,
  })

  if (options.dryRun) {
    process.stdout.write(redactText(formatPlanText(plan), secrets))
    return { exitCode: 0, plan }
  }

  if (selectedTasks.length === 0) {
    throw new Error('No benchmark tasks matched the selected --suite / --scenario / --tasks filters')
  }
  if (!health.reachable) {
    throw new Error(
      redactText(`E2B control plane at ${e2bConfig.apiUrl} is not reachable: ${String(health.error ?? 'unknown')}`, secrets),
    )
  }

  process.stdout.write(redactText(formatPlanText(plan), secrets))

  await ensureDatasetsCached({
    suites: [...new Set(selectedTasks.map(t => t.suite))],
    cacheDir: CACHE_DIR,
  })

  mkdirSync(runArtifactsDir, { recursive: true })
  const pricing = options.pricingFile ? loadPricingTable(options.pricingFile) : {}
  const startedAt = performance.now()
  const results = {
    control: null,
    cloud: null,
  }
  const controlAllTasks = []
  const cloudAllTasks = []
  let lastCleanup = null

  for (let rep = 1; rep <= options.repeats; rep += 1) {
    const repLabel = options.repeats > 1 ? ` [repeat ${String(rep)}/${String(options.repeats)}]` : ''
    const repArtifactsDir = options.repeats > 1 ? join(runArtifactsDir, `repeat-${String(rep)}`) : runArtifactsDir

    if (options.track === 'both' && options.parallelTracks) {
      process.stdout.write(
        `\n=== Running Track A + Track B in parallel${repLabel} — ${String(selectedTasks.length)} task(s) per track ===\n`,
      )
      // Pre-stage Track A offline runtime tarball synchronously BEFORE spawning Track B's Host
      // so cold tarball creation never blocks startDshHost's readiness timer on the shared event loop.
      ensureOfflineRuntimeTarball({ cacheDir: CACHE_DIR, profile: options.profile })
      const preExistingSnapshot = await listCubeSandboxes({
        apiUrl: e2bConfig.apiUrl,
        apiKey: e2bConfig.apiKey,
        secrets,
      }).catch(() => ({ sandboxes: [] }))
      const preExistingIds = [
        ...new Set([
          PROTECTED_SANDBOX_ID,
          ...(preExistingSnapshot.sandboxes ?? []).map(item => item.id ?? item.sandboxID ?? item.sandboxId).filter(Boolean),
        ]),
      ]
      const observedSet = new Set()

      try {
        const [ctrlRes, cloudRes] = await Promise.all([
          runControlTrack({
            tasks: selectedTasks,
            scenarios: options.scenarios,
            e2bConfig,
            profile: options.profile,
            cacheDir: CACHE_DIR,
            artifactsDir: repArtifactsDir,
            timeoutMs: options.timeoutMs,
            timeoutOverrideMs: options.timeoutOverrideMs,
            keepSandboxes: true,
            team: options.team,
            pricing,
            repeat: rep,
            secrets,
          }),
          runMayflyCloudTrack({
            tasks: selectedTasks,
            scenarios: options.scenarios,
            e2bConfig,
            profile: options.profile,
            cacheDir: CACHE_DIR,
            artifactsDir: repArtifactsDir,
            timeoutMs: options.timeoutMs,
            timeoutOverrideMs: options.timeoutOverrideMs,
            keepSandboxes: true,
            team: options.team,
            swarm: options.swarm,
            pricing,
            repeat: rep,
            secrets,
          }),
        ])
        results.control = ctrlRes
        results.cloud = cloudRes
        if (ctrlRes?.sandboxId) observedSet.add(ctrlRes.sandboxId)
        for (const t of cloudRes?.tasks ?? []) {
          if (t?.sandboxId) observedSet.add(t.sandboxId)
        }
        controlAllTasks.push(...(ctrlRes?.tasks ?? []))
        cloudAllTasks.push(...(cloudRes?.tasks ?? []))
      } finally {
        const afterSnapshot = await listCubeSandboxes({
          apiUrl: e2bConfig.apiUrl,
          apiKey: e2bConfig.apiKey,
          secrets,
        }).catch(() => ({ sandboxes: [] }))
        for (const item of afterSnapshot.sandboxes ?? []) {
          const id = item.id ?? item.sandboxID ?? item.sandboxId
          if (id) observedSet.add(id)
        }
        lastCleanup = await cleanupNewCubeSandboxes({
          apiUrl: e2bConfig.apiUrl,
          apiKey: e2bConfig.apiKey,
          preExistingIds,
          observedIds: [...observedSet],
          keepSandboxes: options.keepSandboxes,
          secrets,
        }).catch(err => ({
          skipped: false,
          error: redactText(err instanceof Error ? err.message : String(err), secrets),
          protectedIds: preExistingIds,
          killed: [],
          failed: [],
          remaining: [],
          protectedIntact: true,
        }))
      }
      continue
    }

    if (options.track === 'control' || options.track === 'both') {
      process.stdout.write(`\n=== Running Track A (Control: Mayfly Headless inside E2B Sandbox)${repLabel} — ${String(selectedTasks.length)} task(s) ===\n`)
      const runRes = await runControlTrack({
        tasks: selectedTasks,
        scenarios: options.scenarios,
        e2bConfig,
        profile: options.profile,
        cacheDir: CACHE_DIR,
        artifactsDir: repArtifactsDir,
        timeoutMs: options.timeoutMs,
        timeoutOverrideMs: options.timeoutOverrideMs,
        keepSandboxes: options.keepSandboxes,
        team: options.team,
        pricing,
        repeat: rep,
        secrets,
      })
      results.control = runRes
      controlAllTasks.push(...(runRes?.tasks ?? []))
    }

    if (options.track === 'cloud' || options.track === 'both') {
      process.stdout.write(`\n=== Running Track B (Experimental: mayfly-cloud + LayerFS 2.0)${repLabel} — ${String(selectedTasks.length)} task(s) ===\n`)
      const runRes = await runMayflyCloudTrack({
        tasks: selectedTasks,
        scenarios: options.scenarios,
        e2bConfig,
        profile: options.profile,
        cacheDir: CACHE_DIR,
        artifactsDir: repArtifactsDir,
        timeoutMs: options.timeoutMs,
        timeoutOverrideMs: options.timeoutOverrideMs,
        keepSandboxes: options.keepSandboxes,
        team: options.team,
        swarm: options.swarm,
        pricing,
        repeat: rep,
        secrets,
      })
      results.cloud = runRes
      cloudAllTasks.push(...(runRes?.tasks ?? []))
      if (runRes?.cleanup) lastCleanup = runRes.cleanup
    }
  }

  const totalDurationMs = Math.round(performance.now() - startedAt)
  const reportResults = {
    control: controlAllTasks,
    cloud: cloudAllTasks,
  }
  const metadata = {
    runId,
    generatedAt: new Date().toISOString(),
    durationMs: totalDurationMs,
    track: options.track,
    suites: options.suites,
    scenarios: options.scenarios,
    repeats: options.repeats,
    pricingFile: options.pricingFile ?? null,
    profile: options.profile,
    template: e2bConfig.template,
    apiUrl: e2bConfig.apiUrl,
    sandboxUrl: e2bConfig.sandboxUrl,
    protectedSandboxId: PROTECTED_SANDBOX_ID,
    manifestVersion: manifest?.version ?? null,
    taskCount: selectedTasks.length,
    controlSetupDurationMs: results.control?.setupDurationMs ?? 0,
    cloudSetupDurationMs: results.cloud?.setupDurationMs ?? 0,
    tracesDir: join(runArtifactsDir, 'traces'),
    cleanup: lastCleanup,
    secrets,
  }

  const reportPaths = generateBenchmarkReport({
    runId,
    results: reportResults,
    artifactsDir: runArtifactsDir,
    metadata,
  })

  process.stdout.write(
    `\nBenchmark complete (${(totalDurationMs / 1000).toFixed(1)}s). Report written to ${reportPaths?.markdownPath ?? join(runArtifactsDir, 'report.md')}${reportPaths?.csvPath ? ` (CSV: ${reportPaths.csvPath})` : ''}\n`,
  )
  return { exitCode: 0, runId, results, reportPaths }
}

if (
  process.argv[1] !== undefined
  && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]))
) {
  main().catch(error => {
    const secrets = collectSecrets(undefined, [process.env.E2B_API_KEY])
    process.stderr.write(`benchmark: ${redactText(error instanceof Error ? error.message : String(error), secrets)}\n`)
    process.exitCode = 1
  })
}
