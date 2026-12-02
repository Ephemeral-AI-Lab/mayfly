/**
 * Track A (Control Group) benchmark runner: executes Mayfly headless
 * (`--preset standard`) strictly INSIDE a brand-new ephemeral E2B sandbox.
 *
 * Stages a 100% self-contained, read-only offline `.tar.gz` closure of the
 * local built Mayfly + dsh runtime (never invoking `pnpm deploy` against the
 * workspace and never mutating `ROOT/node_modules`), uploads credentials with
 * `0600` permissions strictly inside the sandbox without logging credential
 * bytes, smoke-tests both `mayfly` and `dsh` inside the sandbox during setup,
 * runs each task with `mayfly --headless`, archives full redacted trajectories
 * (including `.v4.jsonl.zstd` main & subagent traces downloaded before teardown),
 * applies official hidden tests/patches inside the sandbox, and always tears
 * down the ephemeral sandbox in `finally` while never touching `PROTECTED_SANDBOX_ID`.
 *
 * @module script/benchmark/runner-control-e2b
 */

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import {
  CACHE_DIR,
  DEFAULT_PROFILE,
  PROTECTED_SANDBOX_ID,
  REMOTE_POLYGLOT_JS_DEPS_DIR,
  ROOT,
  auditSessionTraces,
  buildScenario6WarmFollowUpPrompt,
  collectSecrets,
  computeSandboxTimeoutSec,
  createE2bDriver,
  installPolyglotJsDepsInSandbox,
  installTaskToolchainsInSandbox,
  installTerminalBenchVerifierInSandbox,
  redactObject,
  redactText,
  resolveTaskTimeoutMs,
  resolveTaskWorkspaceSubpath,
} from './common.mjs'
import { materializeTaskWorkspace } from './fetch-datasets.mjs'
import { classifyTaskFailure, computePatchStats, parseVerifySubtestStats } from './metrics.mjs'
import {
  archiveTaskTrajectory,
  buildScenario4Prompt,
  collectCredentialFileSecrets,
} from './runner-mayfly-cloud.mjs'

const CONTROL_PROFILE_NAME = 'mayfly-bench-control'
const BUNDLE_SCHEMA_VERSION = 'v4'
const REMOTE_RUNTIME_DIR = '/opt/mayfly-runtime'
const REMOTE_DSH_HOME = '/opt/mayfly-dsh'
const REMOTE_BENCH_ROOT = '/workspace/bench'
const DEFAULT_TASK_TIMEOUT_MS = 300_000
const DEFAULT_VERIFY_TIMEOUT_MS = 900_000
const MIN_NODE_MAJOR = 24
const MIN_NODE_MINOR = 9
const MAX_DIFF_CHARS = 32_000
const MAX_LOG_CHARS = 16_000

const WORKSPACE_PACKAGE_NAMES = ['ui', 'host', 'mayfly', 'cli']
const SKIPPED_PLATFORM_ENTRY_RE = /(?:-(?:darwin|win32|win|android|freebsd|openbsd|sunos)(?:[-@]|$)|libreoffice-kit-(?:darwin|win32|wasm)|node-addon-system-(?:darwin|win32)|sherpa-onnx-(?:darwin|win))/iu

function shouldSkipPlatformEntry(entryName) {
  if (typeof entryName !== 'string' || entryName.length === 0) return true
  // Never skip @deepseek-ai/* packages (e.g. dsh-subprocess-local statically imports @deepseek-ai/dsh-win32-process on Linux!).
  if (entryName.startsWith('@deepseek-ai+')) return false
  return SKIPPED_PLATFORM_ENTRY_RE.test(entryName)
}

function extractPatchBlockById(localPatchText, blockId) {
  if (typeof localPatchText !== 'string' || localPatchText.trim() === '') return null
  const lines = localPatchText.split(/\r?\n/u)
  const re = new RegExp(`^-\\s+id:\\s*${blockId}\\b`, 'u')
  const startIdx = lines.findIndex(line => re.test(line.trim()))
  if (startIdx === -1) return null
  const block = [lines[startIdx]]
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^-\s+/u.test(line)) break
    block.push(line)
  }
  while (block.length > 0 && block.at(-1).trim() === '') block.pop()
  return block.join('\n')
}

/**
 * Extract the `agent-default-model` YAML entry from a local `cordis.patch.yml`
 * so Track A uses the exact same LLM model/provider/reasoning effort as Track B.
 */
export function extractDefaultModelBlock(localPatchText) {
  return extractPatchBlockById(localPatchText, 'agent-default-model')
}

/**
 * Collect LLM provider API key environment variables referenced via `apiKeyEnv`
 * in `localPatchText` (plus `DEEPSEEK_API_KEY`) from `env`, never forwarding
 * `E2B_API_KEY`.
 */
export function collectForwardedLlmEnv(localPatchText = '', env = process.env) {
  const names = new Set(['DEEPSEEK_API_KEY'])
  if (typeof localPatchText === 'string') {
    for (const match of localPatchText.matchAll(/\bapiKeyEnv:\s*["']?([A-Za-z_][A-Za-z0-9_]*)["']?/gu)) {
      if (match[1] && match[1] !== 'E2B_API_KEY') {
        names.add(match[1])
      }
    }
  }
  const forwarded = {}
  for (const name of names) {
    const val = env?.[name]
    if (typeof val === 'string' && val.trim().length > 0) {
      forwarded[name] = val.trim()
    }
  }
  return forwarded
}

function rewriteLoopbackBaseUrls(yamlBlock, controlLlmBaseUrl) {
  const replacement = typeof controlLlmBaseUrl === 'string' ? controlLlmBaseUrl.trim().replace(/\/+$/u, '') : ''
  if (replacement === '') return yamlBlock
  return yamlBlock.replace(
    /(\bbaseURL:\s*["']?)https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?/gu,
    `$1${replacement}`,
  )
}

/**
 * Build a clean `mayfly-bench-control` `cordis.patch.yml` with
 * `selectedDefault: standard`, no cloud sandbox routing, and the same
 * `llm-pi-ai` provider + `agent-default-model` blocks as the local Track B
 * profile when available (rewriting loopback gateway URLs when
 * `MAYFLY_CONTROL_LLM_BASE_URL` or `options.controlLlmBaseUrl` is set).
 */
export function buildControlCordisPatch(localPatchText = '', options = {}) {
  const sections = [
    '# Clean Track A control profile inside ephemeral E2B sandbox (standard preset, no nested cloud sandbox).',
    '- id: agent-preset-registry',
    '  name: "@deepseek-ai/dsh-agent-preset-registry"',
    '  config:',
    '    default: standard',
    '    selectedDefault: standard',
  ]
  const controlLlmBaseUrl = options.controlLlmBaseUrl ?? process.env.MAYFLY_CONTROL_LLM_BASE_URL ?? ''
  const llmProvidersBlock = extractPatchBlockById(localPatchText, 'llm-pi-ai')
  if (llmProvidersBlock !== null) {
    sections.push(rewriteLoopbackBaseUrls(llmProvidersBlock, controlLlmBaseUrl))
  }
  const modelBlock = extractDefaultModelBlock(localPatchText)
  if (modelBlock !== null) {
    sections.push(modelBlock)
  }
  return `${sections.join('\n')}\n`
}

/**
 * Parse newline-delimited JSON output from `mayfly --headless --output-format jsonl`.
 */
export function parseHeadlessJsonlOutput(stdout, secrets = []) {
  const events = []
  const nonJsonLines = []
  const toolCounts = {}
  let toolCalls = 0
  let toolErrors = 0
  let sessionId = null
  let doneEvent = null
  let subagents = []
  const assistantTexts = []

  for (const rawLine of String(stdout ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    try {
      const event = JSON.parse(line)
      events.push(event)
      if (event && typeof event === 'object') {
        if (event.type === 'session') {
          const id = event.sessionId ?? event.session_id
          if (typeof id === 'string' && id.length > 0) sessionId = id
        } else if (event.type === 'tool_call') {
          const name = typeof event.name === 'string' ? event.name : 'unknown'
          toolCalls += 1
          toolCounts[name] = (toolCounts[name] ?? 0) + 1
        } else if (event.type === 'tool_result') {
          if (event.isError === true) toolErrors += 1
        } else if (event.type === 'assistant' && typeof event.text === 'string' && event.text.length > 0) {
          assistantTexts.push(event.text)
        } else if (event.type === 'done') {
          doneEvent = event
          const id = event.sessionId ?? event.session_id
          if (typeof id === 'string' && id.length > 0) sessionId = id
          if (Array.isArray(event.subagents)) subagents = event.subagents
        }
      }
    } catch {
      nonJsonLines.push(redactText(line, secrets))
    }
  }

  return {
    sessionId,
    doneEvent: redactObject(doneEvent, secrets),
    doneOk: doneEvent?.ok === true,
    toolCalls,
    toolErrors,
    toolCounts,
    subagents: redactObject(subagents, secrets),
    assistantText: redactText(assistantTexts.join('\n'), secrets),
    eventCount: events.length,
    events: redactObject(events, secrets),
    nonJsonLines: nonJsonLines.slice(0, 30),
  }
}

/**
 * Parse a Node version string like `v24.21.0` and check whether it meets `>= 24.9.0`.
 */
export function isNodeVersionSupported(versionText) {
  const match = /v?(\d+)\.(\d+)\.(\d+)/u.exec(String(versionText ?? ''))
  if (!match) return false
  const major = Number(match[1])
  const minor = Number(match[2])
  return major > MIN_NODE_MAJOR || (major === MIN_NODE_MAJOR && minor >= MIN_NODE_MINOR)
}

/**
 * Build the Track A prompt for a task. When Scenario 4 (parallel subagent
 * comparison) is enabled for this task, uses the same multi-subagent prompt
 * instructions as Track B (adapted for shared local directory without LayerFS).
 */
export function buildControlTaskPrompt({ task, basePrompt, scenario4Enabled }) {
  if (scenario4Enabled) {
    return buildScenario4Prompt({
      task,
      basePrompt,
      mode: 'control',
    })
  }
  return [
    basePrompt,
    '',
    'Execution constraints:',
    '- Do NOT call `web_search` or `web_fetch`; work strictly offline from the local workspace.',
    '- Work directly inside the current task workspace directory.',
    '- Inspect existing code and run tests using the available local toolchains before concluding.',
    '- Leave the repository with a clean, minimal solution patch for the problem statement.',
  ].join('\n')
}

function sanitizeTaskSlug(id) {
  return String(id ?? 'task').replace(/[^a-zA-Z0-9._-]+/gu, '-')
}

function shellQuote(value) {
  return `'${String(value ?? '').replaceAll('\'', '\'\\\'\'')}'`
}

function computeRuntimeFingerprint(workspaceRoot = ROOT) {
  const hash = createHash('sha256')
  hash.update(`schema:${BUNDLE_SCHEMA_VERSION}\n`)
  const probeFiles = [
    resolve(workspaceRoot, 'packages/ui/lib/index.js'),
    resolve(workspaceRoot, 'packages/host/lib/index.js'),
    resolve(workspaceRoot, 'packages/host/lib/typert.remote-client.js'),
    resolve(workspaceRoot, 'packages/mayfly/lib/bin.js'),
    resolve(workspaceRoot, 'packages/cli/lib/bin.js'),
    resolve(workspaceRoot, 'packages/host/cordis.patch.yml'),
  ]
  for (const file of probeFiles) {
    if (!existsSync(file)) {
      throw new Error(`Built workspace artifact missing: ${file}. Run "pnpm run build" first.`)
    }
    const st = statSync(file)
    hash.update(`${file}:${String(st.size)}:${String(Math.trunc(st.mtimeMs))}\n`)
  }
  return hash.digest('hex').slice(0, 16)
}

function createTarGzFromDir(sourceDir, outFile, excludes = []) {
  const args = ['-czf', outFile]
  for (const pattern of excludes) {
    args.push('--exclude', pattern)
  }
  args.push('-C', sourceDir, '.')
  execFileSync('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] })
}

// ---------------------------------------------------------------------------
// Read-only pure-Node `.pnpm` runtime closure stager (NEVER mutates ROOT!)
// ---------------------------------------------------------------------------

function extractPnpmEntryName(absTarget, pnpmRoot) {
  const rel = relative(pnpmRoot, absTarget)
  if (!rel || rel.startsWith('..')) return null
  const firstSegment = rel.split(/[/\\]/u)[0]
  if (!firstSegment || firstSegment === 'node_modules' || firstSegment.startsWith('.')) return null
  return firstSegment
}

function collectSymlinksInNodeModulesDir(nmDir, onSymlink) {
  if (!existsSync(nmDir)) return
  let entries = []
  try {
    entries = readdirSync(nmDir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === '.bin' || entry.name === '.pnpm' || entry.name.startsWith('.')) continue
    const full = join(nmDir, entry.name)
    if (entry.isSymbolicLink()) {
      onSymlink(full, entry.name)
    } else if (entry.isDirectory() && entry.name.startsWith('@')) {
      let scopedEntries = []
      try {
        scopedEntries = readdirSync(full, { withFileTypes: true })
      } catch {
        continue
      }
      for (const scoped of scopedEntries) {
        const scopedFull = join(full, scoped.name)
        if (scoped.isSymbolicLink()) {
          onSymlink(scopedFull, `${entry.name}/${scoped.name}`)
        }
      }
    }
  }
}

/**
 * Read-only stager that copies the exact built workspace packages
 * (`packages/{ui,host,mayfly,cli}`) and their transitive runtime `.pnpm`
 * dependency closure into `stageRoot` WITHOUT invoking `pnpm` or mutating
 * `workspaceRoot/node_modules`.
 */
export function stageOfflineControlRuntime({
  stageRoot,
  workspaceRoot = ROOT,
  localPatchText = '',
  profileDirName = CONTROL_PROFILE_NAME,
} = {}) {
  const pnpmRoot = resolve(workspaceRoot, 'node_modules', '.pnpm')
  if (!existsSync(pnpmRoot)) {
    throw new Error(`Workspace virtual store not found at ${pnpmRoot}; run pnpm install first`)
  }

  const wsDest = join(stageRoot, 'workspace')
  const pnpmDest = join(wsDest, 'node_modules', '.pnpm')
  mkdirSync(pnpmDest, { recursive: true })
  cpSync(resolve(workspaceRoot, 'package.json'), join(wsDest, 'package.json'))

  // 1. Collect transitive runtime `.pnpm` entries via BFS from packages/{ui,host,mayfly,cli}/node_modules.
  //    Exclude devDependencies of workspace packages by filtering direct links against dependencies/peerDependencies!
  const neededEntries = new Set()
  const queue = []
  const enqueueEntry = entryName => {
    if (!entryName || neededEntries.has(entryName)) return
    if (shouldSkipPlatformEntry(entryName)) return
    if (!existsSync(join(pnpmRoot, entryName))) return
    neededEntries.add(entryName)
    queue.push(entryName)
  }

  for (const pkg of WORKSPACE_PACKAGE_NAMES) {
    const srcPkgDir = resolve(workspaceRoot, 'packages', pkg)
    const dstPkgDir = join(wsDest, 'packages', pkg)
    mkdirSync(dstPkgDir, { recursive: true })
    const manifest = JSON.parse(readFileSync(join(srcPkgDir, 'package.json'), 'utf8'))
    cpSync(join(srcPkgDir, 'package.json'), join(dstPkgDir, 'package.json'))
    cpSync(join(srcPkgDir, 'lib'), join(dstPkgDir, 'lib'), { recursive: true })
    if (pkg === 'host') {
      if (existsSync(join(srcPkgDir, 'cordis.patch.yml'))) {
        cpSync(join(srcPkgDir, 'cordis.patch.yml'), join(dstPkgDir, 'cordis.patch.yml'))
      }
      if (existsSync(join(srcPkgDir, 'presets'))) {
        cpSync(join(srcPkgDir, 'presets'), join(dstPkgDir, 'presets'), { recursive: true })
      }
    }

    // Only include runtime dependencies & peerDependencies (skip @types/* and test/build devDeps!).
    const allowedRuntimeDeps = new Set([
      ...Object.keys(manifest.dependencies ?? {}),
      ...Object.keys(manifest.peerDependencies ?? {}),
    ])
    const srcNm = join(srcPkgDir, 'node_modules')
    collectSymlinksInNodeModulesDir(srcNm, (linkPath, depName) => {
      if (!allowedRuntimeDeps.has(depName)) return
      const rawTarget = readlinkSync(linkPath)
      const absTarget = resolve(dirname(linkPath), rawTarget)
      const pnpmEntry = extractPnpmEntryName(absTarget, pnpmRoot)
      if (pnpmEntry) {
        if (shouldSkipPlatformEntry(pnpmEntry)) return
        enqueueEntry(pnpmEntry)
      }
      const dstLink = join(dstPkgDir, 'node_modules', depName)
      mkdirSync(dirname(dstLink), { recursive: true })
      symlinkSync(rawTarget, dstLink)
    })
  }

  // BFS through `.pnpm/<entry>/node_modules` to capture every nested transitive runtime dependency.
  while (queue.length > 0) {
    const entryName = queue.shift()
    const entryNmDir = join(pnpmRoot, entryName, 'node_modules')
    collectSymlinksInNodeModulesDir(entryNmDir, linkPath => {
      const rawTarget = readlinkSync(linkPath)
      const absTarget = resolve(dirname(linkPath), rawTarget)
      const nextEntry = extractPnpmEntryName(absTarget, pnpmRoot)
      if (nextEntry) enqueueEntry(nextEntry)
    })
  }

  // 2. Copy all needed `.pnpm/<entry>` directories preserving relative symlinks verbatim.
  for (const entryName of neededEntries) {
    const srcEntry = join(pnpmRoot, entryName)
    const dstEntry = join(pnpmDest, entryName)
    cpSync(srcEntry, dstEntry, {
      recursive: true,
      verbatimSymlinks: true,
      filter: src => {
        const norm = src.replaceAll('\\', '/')
        if (norm.endsWith('.map') || norm.endsWith('.pdb')) return false
        if (norm.includes('/libreoffice-kit-wasm/assets/')) return false
        if (/\/prebuilds\/(?:win32|darwin)-/u.test(norm)) return false
        if (norm.includes('/third_party/conpty/')) return false
        return true
      },
    })
    // Prune any symlinks pointing to skipped non-Linux platform packages so no dangling links remain.
    const dstEntryNm = join(dstEntry, 'node_modules')
    collectSymlinksInNodeModulesDir(dstEntryNm, linkPath => {
      const rawTarget = readlinkSync(linkPath)
      const absTarget = resolve(dirname(linkPath), rawTarget)
      const targetEntry = extractPnpmEntryName(absTarget, pnpmDest)
      if (targetEntry && !neededEntries.has(targetEntry)) {
        rmSync(linkPath, { force: true })
      }
    })
  }

  // 3. Copy `.pnpm/node_modules` hoisted links ONLY when their targets are in `neededEntries`.
  const srcHoistedNm = join(pnpmRoot, 'node_modules')
  const dstHoistedNm = join(pnpmDest, 'node_modules')
  collectSymlinksInNodeModulesDir(srcHoistedNm, (linkPath, depName) => {
    const rawTarget = readlinkSync(linkPath)
    const absTarget = resolve(dirname(linkPath), rawTarget)
    const targetEntry = extractPnpmEntryName(absTarget, pnpmRoot)
    if (!targetEntry || !neededEntries.has(targetEntry)) return
    const dstLink = join(dstHoistedNm, depName)
    mkdirSync(dirname(dstLink), { recursive: true })
    symlinkSync(rawTarget, dstLink)
  })

  // 4. Write clean control profile configuration (no credentials!).
  const profileDir = join(stageRoot, 'profile')
  mkdirSync(profileDir, { recursive: true })
  const remoteHostPkgPath = `${REMOTE_RUNTIME_DIR}/workspace/packages/host`
  const profilePkg = {
    name: `dsh-profile-${profileDirName}`,
    private: true,
    dependencies: {
      '@ephemeral-ai/mayfly-host': `link:${remoteHostPkgPath}`,
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/dsh-base',
          '@deepseek-ai/dsh-web-app',
          '@ephemeral-ai/mayfly-host',
        ],
      },
    },
  }
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify(profilePkg, null, 2)}\n`, 'utf8')
  writeFileSync(join(profileDir, 'cordis.yml'), '[]\n', 'utf8')
  writeFileSync(join(profileDir, 'cordis.patch.yml'), buildControlCordisPatch(localPatchText), 'utf8')
  writeFileSync(
    join(stageRoot, 'bundle-meta.json'),
    `${JSON.stringify({
      schemaVersion: BUNDLE_SCHEMA_VERSION,
      strategy: 'readonly-pnpm-closure',
      pnpmEntryCount: neededEntries.size,
      controlProfile: profileDirName,
      createdAt: new Date().toISOString(),
    }, null, 2)}\n`,
    'utf8',
  )

  return {
    workspaceDir: wsDest,
    profileDir,
    dshBin: join(wsDest, 'packages/cli/node_modules/@deepseek-ai/dsh/lib/bin.js'),
    mayflyBin: join(wsDest, 'packages/mayfly/lib/bin.js'),
    mayflyClient: join(wsDest, 'packages/mayfly/lib/client.js'),
    hostPkgDir: join(wsDest, 'packages/host'),
    pnpmEntryCount: neededEntries.size,
  }
}

/**
 * Package local built Mayfly runtime (`packages/{ui,host,mayfly,cli}/lib/` +
 * transitive runtime `.pnpm` closure + clean control profile skeleton) into an
 * offline `.tar.gz` cached under `cacheDir`. Never includes `.credentials.yaml`
 * and never mutates `ROOT/node_modules`.
 */
export function ensureOfflineRuntimeTarball({ cacheDir = CACHE_DIR, profile = DEFAULT_PROFILE, dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh') } = {}) {
  mkdirSync(cacheDir, { recursive: true })
  const fingerprint = computeRuntimeFingerprint(ROOT)
  const localPatchPath = join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  const localPatchText = existsSync(localPatchPath) ? readFileSync(localPatchPath, 'utf8') : ''
  const controlLlmBaseUrl = (process.env.MAYFLY_CONTROL_LLM_BASE_URL ?? '').trim()
  const patchHash = createHash('sha256').update(`${localPatchText}\nCONTROL_BASE=${controlLlmBaseUrl}`).digest('hex').slice(0, 8)
  const tarballPath = join(cacheDir, `control-runtime-${BUNDLE_SCHEMA_VERSION}-${fingerprint}-${patchHash}.tar.gz`)
  if (existsSync(tarballPath) && statSync(tarballPath).size > 0) {
    return { tarballPath, cached: true }
  }

  const stageRoot = mkdtempSync(join(tmpdir(), 'mayfly-control-bundle-'))
  try {
    stageOfflineControlRuntime({
      stageRoot,
      workspaceRoot: ROOT,
      localPatchText,
      profileDirName: CONTROL_PROFILE_NAME,
    })

    createTarGzFromDir(stageRoot, tarballPath, [
      '*.map',
      '.credentials.yaml',
    ])

    return { tarballPath, cached: false }
  } finally {
    rmSync(stageRoot, { recursive: true, force: true })
  }
}

async function execChecked(driver, instance, command, options = {}, secrets = []) {
  const result = await driver.exec(instance, {
    command,
    timeoutMs: options.timeoutMs ?? 60_000,
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env } : {}),
  })
  if (result.timedOut || result.exitCode !== 0) {
    const detail = redactText(`${result.stdout}\n${result.stderr}`.trim().slice(-2_000), secrets)
    throw new Error(
      `Control sandbox command failed (exit=${String(result.exitCode)}, timedOut=${String(result.timedOut)}): ${detail}`,
    )
  }
  return result
}

async function ensureSandboxNodeBinary({ driver, instance, secrets }) {
  const probe = await driver.exec(instance, {
    command: 'node -v 2>/dev/null || true',
    timeoutMs: 15_000,
  })
  if (probe.exitCode === 0 && isNodeVersionSupported(probe.stdout.trim())) {
    return 'node'
  }

  const nvmProbe = await driver.exec(instance, {
    command: [
      'for p in /usr/local/bin/node /root/.nvm/versions/node/*/bin/node /home/*/.nvm/versions/node/*/bin/node /home/*/.config/nvm/versions/node/*/bin/node; do',
      '  if [ -x "$p" ]; then v="$("$p" -v 2>/dev/null || true)"; echo "$p $v"; fi',
      'done',
    ].join('\n'),
    timeoutMs: 15_000,
  })
  for (const line of nvmProbe.stdout.split(/\r?\n/u)) {
    const [binPath, version] = line.trim().split(/\s+/u)
    if (binPath && isNodeVersionSupported(version)) {
      return binPath
    }
  }

  await execChecked(driver, instance, `mkdir -p ${REMOTE_RUNTIME_DIR}/bin`, {}, secrets)
  const nodeBytes = readFileSync(process.execPath)
  const remoteNode = `${REMOTE_RUNTIME_DIR}/bin/node`
  await driver.uploadBytes(instance, remoteNode, nodeBytes)
  await execChecked(driver, instance, `chmod 0755 ${remoteNode} && ${remoteNode} -v`, {}, secrets)
  return remoteNode
}

async function setupControlSandbox({
  driver,
  instance,
  cacheDir,
  profile,
  dshHome,
  secrets,
}) {
  const setupStart = performance.now()
  const { tarballPath, cached } = ensureOfflineRuntimeTarball({ cacheDir, profile, dshHome })
  const tarballBytes = readFileSync(tarballPath)
  const tarballBytesCount = tarballBytes.byteLength

  await execChecked(
    driver,
    instance,
    `mkdir -p ${REMOTE_RUNTIME_DIR} ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME} ${REMOTE_BENCH_ROOT} && chmod 0700 ${REMOTE_DSH_HOME} && git config --global --add safe.directory '*'`,
    {},
    secrets,
  )

  const nodeBin = await ensureSandboxNodeBinary({ driver, instance, secrets })

  // Upload and unpack offline runtime tarball.
  await driver.uploadBytes(instance, '/tmp/mayfly-control-runtime.tar.gz', tarballBytes)
  await execChecked(
    driver,
    instance,
    `tar -xzf /tmp/mayfly-control-runtime.tar.gz -C ${REMOTE_RUNTIME_DIR} && rm -f /tmp/mayfly-control-runtime.tar.gz`,
    { timeoutMs: 120_000 },
    secrets,
  )

  const dshBin = `${REMOTE_RUNTIME_DIR}/workspace/packages/cli/node_modules/@deepseek-ai/dsh/lib/bin.js`
  const mayflyBin = `${REMOTE_RUNTIME_DIR}/workspace/packages/mayfly/lib/bin.js`
  const mayflyLibDir = `${REMOTE_RUNTIME_DIR}/workspace/packages/mayfly/lib`
  const hostPkgDir = `${REMOTE_RUNTIME_DIR}/workspace/packages/host`

  // Install clean control profile files & link @ephemeral-ai/mayfly-host.
  await execChecked(
    driver,
    instance,
    [
      `cp ${REMOTE_RUNTIME_DIR}/profile/package.json ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME}/package.json`,
      `cp ${REMOTE_RUNTIME_DIR}/profile/cordis.yml ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME}/cordis.yml`,
      `cp ${REMOTE_RUNTIME_DIR}/profile/cordis.patch.yml ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME}/cordis.patch.yml`,
      `mkdir -p ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME}/node_modules/@ephemeral-ai`,
      `ln -sfn ${hostPkgDir} ${REMOTE_DSH_HOME}/profiles/${CONTROL_PROFILE_NAME}/node_modules/@ephemeral-ai/mayfly-host`,
      `[ -f "${dshBin}" ] && [ -f "${mayflyBin}" ]`,
    ].join('\n'),
    {},
    secrets,
  )

  // Fast fail-early smoke check inside the Control sandbox verifying BOTH mayfly
  // (CLI + headless client/runner ESM imports incl. @deepseek-ai/cordis) AND dsh profile!
  await execChecked(
    driver,
    instance,
    [
      `export PATH="${dirname(nodeBin)}:$PATH"`,
      `export DSH_HOME="${REMOTE_DSH_HOME}"`,
      `"${nodeBin}" "${mayflyBin}" --help >/dev/null`,
      `"${nodeBin}" "${mayflyBin}" --version`,
      `"${nodeBin}" -e "const fs=require('node:fs'); const path=require('node:path'); const lib=${JSON.stringify(mayflyLibDir)}; const runner=fs.readdirSync(lib).find(f=>/^runner-.*\\.js$/u.test(f)); if(!runner) throw new Error('missing runner chunk'); Promise.all([import(path.join(lib,'client.js')), import(path.join(lib,runner))]).then(()=>console.log('CONTROL_RUNTIME_SMOKE_OK'));"`,
      `"${nodeBin}" "${dshBin}" --profile "${CONTROL_PROFILE_NAME}" --dump-config >/dev/null`,
    ].join('\n'),
    { timeoutMs: 45_000 },
    secrets,
  )

  // Upload ~/.dsh/.credentials.yaml and/or ephemeral .llm.env strictly inside the sandbox with chmod 0600 (never logged!).
  const localPatchPath = join(dshHome, 'profiles', profile, 'cordis.patch.yml')
  const localPatchText = existsSync(localPatchPath) ? readFileSync(localPatchPath, 'utf8') : ''
  const forwardedLlmEnv = collectForwardedLlmEnv(localPatchText, process.env)
  const hasForwardedLlmEnv = Object.keys(forwardedLlmEnv).length > 0
  const credPath = join(dshHome, '.credentials.yaml')
  if (existsSync(credPath)) {
    const credBytes = readFileSync(credPath)
    await driver.uploadBytes(instance, `${REMOTE_DSH_HOME}/.credentials.yaml`, credBytes)
    await execChecked(driver, instance, `chmod 0600 ${REMOTE_DSH_HOME}/.credentials.yaml`, {}, secrets)
  } else if (!hasForwardedLlmEnv) {
    throw new Error(`Missing dsh credentials at ${credPath}; authenticate dsh before running Track A`)
  }
  if (hasForwardedLlmEnv) {
    const envPayload = `${Object.entries(forwardedLlmEnv).map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('\n')}\n`
    await driver.uploadBytes(instance, `${REMOTE_DSH_HOME}/.llm.env`, Buffer.from(envPayload, 'utf8'))
    await execChecked(driver, instance, `chmod 0600 ${REMOTE_DSH_HOME}/.llm.env`, {}, secrets)
  }

  // Firecracker VMs have a read-only /etc and block UDP/53 DNS while allowing TCP/443 egress.
  // Pre-resolve LLM provider hostnames on the runner host and inject a dsh-only dns.lookup preload.
  const candidateHosts = new Set(['api.deepseek.com'])
  for (const match of localPatchText.matchAll(/\bbaseURL:\s*["']?https?:\/\/([^/"':\s]+)/gu)) {
    const h = match[1]?.trim()
    if (h && h !== '127.0.0.1' && h !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/u.test(h)) {
      candidateHosts.add(h)
    }
  }
  const resolvedHostEntries = []
  for (const hostName of candidateHosts) {
    const addrs = await dnsLookup(hostName, { family: 4, all: true }).catch(() => [])
    if (addrs.length > 0 && addrs[0]?.address) {
      resolvedHostEntries.push([hostName, addrs[0].address])
    }
  }
  const dnsPreloadScript = [
    "import dns from 'node:dns';",
    `const MAP = new Map(${JSON.stringify(resolvedHostEntries)});`,
    'const origLookup = dns.lookup.bind(dns);',
    'dns.lookup = function patchedLookup(hostname, options, callback) {',
    '  let opts = options, cb = callback;',
    "  if (typeof options === 'function') { cb = options; opts = {}; }",
    '  const mapped = MAP.get(hostname);',
    '  if (mapped && typeof cb === "function") {',
    "    const all = typeof opts === 'object' && opts !== null && opts.all === true;",
    '    queueMicrotask(() => all ? cb(null, [{ address: mapped, family: 4 }]) : cb(null, mapped, 4));',
    '    return;',
    '  }',
    '  return origLookup(hostname, options, callback);',
    '};',
  ].join('\n')
  await driver.uploadBytes(instance, `${REMOTE_DSH_HOME}/dns-preload.mjs`, Buffer.from(`${dnsPreloadScript}\n`, 'utf8'))
  await execChecked(driver, instance, `chmod 0600 ${REMOTE_DSH_HOME}/dns-preload.mjs`, {}, secrets)

  // Start dsh inside the sandbox and capture startup URL into a 0600 file without ever printing its token!
  const startHostCmd = [
    `export PATH="${dirname(nodeBin)}:$PATH"`,
    `export DSH_HOME="${REMOTE_DSH_HOME}"`,
    `if [ -f "${REMOTE_DSH_HOME}/.llm.env" ]; then . "${REMOTE_DSH_HOME}/.llm.env"; rm -f "${REMOTE_DSH_HOME}/.llm.env"; fi`,
    `rm -f ${REMOTE_DSH_HOME}/host.log ${REMOTE_DSH_HOME}/startup.url ${REMOTE_DSH_HOME}/host.pid`,
    `nohup "${nodeBin}" --import "${REMOTE_DSH_HOME}/dns-preload.mjs" "${dshBin}" --profile "${CONTROL_PROFILE_NAME}" --host 127.0.0.1 --port 0 --no-open > ${REMOTE_DSH_HOME}/host.log 2>&1 </dev/null &`,
    `echo $! > ${REMOTE_DSH_HOME}/host.pid`,
    'for i in $(seq 1 180); do',
    `  if grep -Eq 'mayfly host:[[:space:]]*https?://' ${REMOTE_DSH_HOME}/host.log; then`,
    `    "${nodeBin}" -e "const fs=require('node:fs'); const txt=fs.readFileSync('${REMOTE_DSH_HOME}/host.log','utf8'); const m=/mayfly host:\\s*(https?:\\/\\/[^\\s\\x1b]+)/u.exec(txt); if(!m) process.exit(1); fs.writeFileSync('${REMOTE_DSH_HOME}/startup.url', m[1], {mode:0o600}); const u=new URL(m[1]); console.log('HOST_READY origin='+u.origin);"`,
    '    exit 0',
    '  fi',
    `  if ! kill -0 "$(cat ${REMOTE_DSH_HOME}/host.pid)" 2>/dev/null; then`,
    `    echo "DSH_EXITED_EARLY"`,
    `    sed -E 's/([?&](token|cookie)=)[^&[:space:]]+/\\1<redacted>/gi' ${REMOTE_DSH_HOME}/host.log | tail -n 40`,
    '    exit 1',
    '  fi',
    '  sleep 0.5',
    'done',
    'echo "DSH_START_TIMEOUT"',
    `sed -E 's/([?&](token|cookie)=)[^&[:space:]]+/\\1<redacted>/gi' ${REMOTE_DSH_HOME}/host.log | tail -n 40`,
    'exit 1',
  ].join('\n')

  const readyRes = await execChecked(driver, instance, startHostCmd, { timeoutMs: 110_000 }, secrets)
  const originMatch = /HOST_READY origin=(https?:\/\/[^\s]+)/u.exec(readyRes.stdout)
  if (!originMatch) {
    throw new Error(`Control sandbox dsh failed to signal readiness: ${redactText(readyRes.stdout, secrets)}`)
  }

  return {
    nodeBin,
    dshBin,
    mayflyBin,
    hostOrigin: originMatch[1],
    bundleCached: cached,
    bundleBytes: tarballBytesCount,
    setupDurationMs: Math.round(performance.now() - setupStart),
  }
}

async function uploadDirectoryToSandbox({ driver, instance, localDir, remoteDir, exclude = [], secrets }) {
  const tmpTarDir = mkdtempSync(join(tmpdir(), 'mayfly-upload-tar-'))
  try {
    const tarFile = join(tmpTarDir, 'payload.tar.gz')
    createTarGzFromDir(localDir, tarFile, exclude)
    const bytes = readFileSync(tarFile)
    const remoteTar = `/tmp/bench-upload-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}.tar.gz`
    await driver.uploadBytes(instance, remoteTar, bytes)
    await execChecked(
      driver,
      instance,
      `rm -rf "${remoteDir}" && mkdir -p "${remoteDir}" && tar --no-same-owner -xzf "${remoteTar}" -C "${remoteDir}" && rm -f "${remoteTar}"`,
      { timeoutMs: 120_000 },
      secrets,
    )
    return bytes.byteLength
  } finally {
    rmSync(tmpTarDir, { recursive: true, force: true })
  }
}

/**
 * Download `$REMOTE_DSH_HOME/sessions` from the Control E2B sandbox into a
 * local temporary directory so `.v4.jsonl.zstd` traces can be decompressed,
 * redacted, and archived before the ephemeral sandbox is killed.
 */
async function downloadControlSandboxSessions({ driver, instance, slug, localDestDir }) {
  const remoteTar = `/tmp/bench-ctrl-sessions-${slug}-${String(Date.now())}.tar.gz`
  const packRes = await driver.exec(instance, {
    command: `if [ -d "${REMOTE_DSH_HOME}/sessions" ]; then tar -czf "${remoteTar}" -C "${REMOTE_DSH_HOME}" sessions && echo "SESSIONS_PACKED"; else echo "NO_SESSIONS"; fi`,
    timeoutMs: 45_000,
  })
  if (!packRes.stdout.includes('SESSIONS_PACKED')) return null
  try {
    const bytes = await driver.downloadBytes(instance, remoteTar)
    mkdirSync(localDestDir, { recursive: true })
    const localTar = join(localDestDir, 'sessions.tar.gz')
    writeFileSync(localTar, bytes)
    execFileSync('tar', ['-xzf', localTar, '-C', localDestDir], { stdio: ['ignore', 'pipe', 'pipe'] })
    const extracted = join(localDestDir, 'sessions')
    return existsSync(extracted) ? extracted : null
  } finally {
    await driver.exec(instance, { command: `rm -f "${remoteTar}"`, timeoutMs: 15_000 }).catch(() => undefined)
  }
}

async function applyOfficialTestsAndVerifyInSandbox({
  driver,
  instance,
  remoteWorkDir,
  task,
  materialized,
  verifyTimeoutMs,
  secrets,
}) {
  const verifyStart = performance.now()
  const slug = sanitizeTaskSlug(task.id)
  const verifyCommand = materialized.verifyCommand || task.verifyCommand

  if (Array.isArray(materialized.restorePathsBeforeVerify) && materialized.restorePathsBeforeVerify.length > 0) {
    const restoreCmds = [
      `cd ${shellQuote(remoteWorkDir)}`,
      ...materialized.restorePathsBeforeVerify.map(
        p => `rm -rf -- ${shellQuote(p)} && (git -c safe.directory='*' checkout bench-base -- ${shellQuote(p)} 2>/dev/null || git -c safe.directory='*' checkout HEAD -- ${shellQuote(p)} 2>/dev/null || true)`,
      ),
    ]
    await driver.exec(instance, {
      command: restoreCmds.join('\n'),
      timeoutMs: 30_000,
    })
  }

  if (Array.isArray(materialized.verifySteps) && materialized.verifySteps.length > 0) {
    await driver.exec(instance, {
      command: [
        `cd ${shellQuote(remoteWorkDir)}`,
        'git -c safe.directory=\'*\' config user.email "bench@mayfly.local"',
        'git -c safe.directory=\'*\' config user.name "Mayfly Benchmark"',
        'git -c safe.directory=\'*\' add -A',
        'git -c safe.directory=\'*\' commit -q --allow-empty -m "bench-agent-solution"',
      ].join('\n'),
      timeoutMs: 30_000,
    })

    const stepResults = []
    for (let idx = 0; idx < materialized.verifySteps.length; idx += 1) {
      const step = materialized.verifySteps[idx]
      const stepLabel = String(step.label ?? `step-${String(idx + 1)}`)
      const stepPrepCmds = [
        `cd ${shellQuote(remoteWorkDir)}`,
        'git -c safe.directory=\'*\' reset -q --hard HEAD',
        'git -c safe.directory=\'*\' clean -fdq',
        ...(Array.isArray(step.testFiles) ? step.testFiles : []).map(
          f => `rm -f -- ${shellQuote(f)} && (git -c safe.directory='*' checkout bench-base -- ${shellQuote(f)} 2>/dev/null || true)`,
        ),
      ]
      if (typeof step.testPatch === 'string' && step.testPatch.trim().length > 0) {
        const remoteStepPatch = `/tmp/bench-step-patch-${slug}-${String(idx)}.diff`
        await driver.uploadBytes(instance, remoteStepPatch, Buffer.from(step.testPatch, 'utf8'))
        stepPrepCmds.push(
          `if ! git -c safe.directory='*' apply --whitespace=nowarn ${shellQuote(remoteStepPatch)} 2>/dev/null; then`,
          `  patch -p1 --batch --forward < ${shellQuote(remoteStepPatch)}`,
          'fi',
          `rm -f ${shellQuote(remoteStepPatch)}`,
        )
      }
      await execChecked(driver, instance, stepPrepCmds.join('\n'), { timeoutMs: 60_000 }, secrets)

      const stepCommand = step.command || verifyCommand
      const stepRes = await driver.exec(instance, {
        command: stepCommand,
        cwd: remoteWorkDir,
        timeoutMs: verifyTimeoutMs,
      })
      const stepPassed = stepRes.exitCode === 0 && !stepRes.timedOut && !stepRes.aborted
      const stepCombined = `${stepRes.stdout}${stepRes.stderr ? `\n--- stderr ---\n${stepRes.stderr}` : ''}`.trim()
      stepResults.push({
        label: stepLabel,
        passed: stepPassed,
        exitCode: stepRes.exitCode,
        timedOut: stepRes.timedOut,
        command: stepCommand,
        output: stepCombined,
      })
    }

    const verifyDurationMs = Math.round(performance.now() - verifyStart)
    const combinedLog = redactText(
      stepResults
        .map((s, i) => `=== Verify Step ${String(i + 1)}/${String(stepResults.length)} [${s.label}] passed=${String(s.passed)} exit=${String(s.exitCode)} ===\n${s.output}`)
        .join('\n\n'),
      secrets,
    )
    const passed = stepResults.every(s => s.passed)
    const timedOut = stepResults.some(s => s.timedOut)
    const exitCode = passed ? 0 : (stepResults.find(s => !s.passed)?.exitCode ?? 1)
    const subtestStats = parseVerifySubtestStats(combinedLog)
    const featuresPassed = stepResults.filter(s => s.passed).length
    const featureStats = stepResults.length >= 2
      ? {
        passed: featuresPassed,
        total: stepResults.length,
        scorePct: Math.round((featuresPassed / stepResults.length) * 1000) / 10,
        steps: stepResults.map(s => ({ label: s.label, passed: s.passed, exitCode: s.exitCode })),
      }
      : null

    return {
      passed,
      exitCode,
      timedOut,
      verifyDurationMs,
      verifyCommand,
      fullOutput: combinedLog,
      verifyOutput: combinedLog.slice(-MAX_LOG_CHARS),
      subtestStats,
      featureStats,
    }
  }

  const testPatch = materialized.testPatch ?? ''
  if (typeof testPatch === 'string' && testPatch.trim().length > 0) {
    const remotePatch = `/tmp/bench-test-patch-${slug}.diff`
    await driver.uploadBytes(instance, remotePatch, Buffer.from(testPatch, 'utf8'))
    await execChecked(
      driver,
      instance,
      [
        `cd "${remoteWorkDir}"`,
        `if ! git -c safe.directory='*' apply --whitespace=nowarn "${remotePatch}" 2>/dev/null; then`,
        `  patch -p1 --batch --forward < "${remotePatch}"`,
        'fi',
        `rm -f "${remotePatch}"`,
      ].join('\n'),
      { timeoutMs: 60_000 },
      secrets,
    )
  }

  // Copy held-out test directory when materialized provides one (e.g. Terminal-Bench tests/).
  // Unpack outside remoteWorkDir when hiddenTestsTargetRel !== '.' so anti-cheat checks on /app stay clean.
  const hiddenTestsDir = materialized.hiddenTestsDir
    ?? materialized.metadata?.hiddenTestsDir
    ?? materialized.metadata?.testsDir
    ?? null
  const hiddenTestsTargetRel = materialized.hiddenTestsTargetRel
    ?? materialized.metadata?.hiddenTestsTargetRel
    ?? 'tests'
  let linkedGlobalTests = false
  if (typeof hiddenTestsDir === 'string' && hiddenTestsDir.length > 0 && existsSync(hiddenTestsDir)) {
    const targetPath = hiddenTestsTargetRel === '.'
      ? remoteWorkDir
      : `/tmp/bench-hidden-tests-${slug}`
    await uploadDirectoryToSandbox({
      driver,
      instance,
      localDir: hiddenTestsDir,
      remoteDir: targetPath,
      secrets,
    })
    // Terminal-Bench verify commands reference `/tests/test_outputs.py` and `/tests/test.sh` (rewardkit requires `/tests` to be a real root-owned directory, refusing symlinks via O_NOFOLLOW).
    await execChecked(
      driver,
      instance,
      `rm -rf /tests /output /logs /run/session-candidate && mkdir -p /tests && cp -a "${targetPath}/." /tests && chown -R 0:0 /tests && chmod 700 /tests && chmod +x /tests/*.sh 2>/dev/null || true`,
      { timeoutMs: 30_000 },
      secrets,
    )
    linkedGlobalTests = true
  }

  let verifyRes
  try {
    verifyRes = await driver.exec(instance, {
      command: verifyCommand,
      cwd: remoteWorkDir,
      timeoutMs: verifyTimeoutMs,
    })
  } finally {
    if (linkedGlobalTests) {
      await driver.exec(instance, {
        command: `rm -rf /tests /app /output /logs /run/session-candidate "/tmp/bench-hidden-tests-${slug}"`,
        timeoutMs: 15_000,
      }).catch(() => undefined)
    }
  }
  const verifyDurationMs = Math.round(performance.now() - verifyStart)
  const combinedLog = redactText(
    `${verifyRes.stdout}${verifyRes.stderr ? `\n--- stderr ---\n${verifyRes.stderr}` : ''}`.trim(),
    secrets,
  )
  const subtestStats = parseVerifySubtestStats(combinedLog)

  return {
    passed: verifyRes.exitCode === 0 && !verifyRes.timedOut && !verifyRes.aborted,
    exitCode: verifyRes.exitCode,
    timedOut: verifyRes.timedOut,
    verifyDurationMs,
    verifyCommand,
    fullOutput: combinedLog,
    verifyOutput: combinedLog.slice(-MAX_LOG_CHARS),
    subtestStats,
    featureStats: null,
  }
}

/**
 * Run Track A (Control Group: Mayfly headless `--preset standard` running
 * completely INSIDE a brand-new ephemeral E2B sandbox).
 */
export async function runControlTrack({
  tasks,
  scenarios = ['1', '2', '3', '4', '5', '6'],
  e2bConfig,
  profile = DEFAULT_PROFILE,
  cacheDir = CACHE_DIR,
  artifactsDir,
  timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
  timeoutOverrideMs = null,
  keepSandboxes = false,
  team = false,
  secrets: inputSecrets = [],
  pricing = {},
  repeat = 1,
  dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh'),
  driverFactory = createE2bDriver,
}) {
  const credentialSecrets = collectCredentialFileSecrets(dshHome)
  const secrets = collectSecrets(undefined, [e2bConfig?.apiKey, ...inputSecrets, ...credentialSecrets])
  const driver = await driverFactory({
    ...e2bConfig,
    requestTimeoutMs: Math.max(3_000_000, Number(e2bConfig?.requestTimeoutMs ?? 0) || 0),
  })
  const selectedScenarioSet = new Set(scenarios.map(s => String(s)))
  const trackStartedAt = performance.now()
  let controlSandbox = null
  let controlKeepAliveTimer = null
  let setupInfo = null
  const taskResults = []

  try {
    const createStart = performance.now()
    controlSandbox = await driver.create({
      template: e2bConfig.template,
      timeoutSec: computeSandboxTimeoutSec(tasks, { timeoutMs, timeoutOverrideMs }, DEFAULT_TASK_TIMEOUT_MS),
      metadata: {
        role: 'mayfly-bench-control',
        track: 'control',
      },
    })
    if (controlSandbox.id === PROTECTED_SANDBOX_ID) {
      throw new Error(`Refusing to operate on PROTECTED_SANDBOX_ID (${PROTECTED_SANDBOX_ID})`)
    }
    if (typeof driver.connect === 'function') {
      controlKeepAliveTimer = setInterval(() => {
        driver.connect(controlSandbox.id, { timeoutSec: 3_600 }).catch(() => undefined)
      }, 600_000)
      controlKeepAliveTimer.unref?.()
    }
    const sandboxCreateMs = Math.round(performance.now() - createStart)

    setupInfo = await setupControlSandbox({
      driver,
      instance: controlSandbox,
      cacheDir,
      profile,
      dshHome,
      secrets,
    })
    const jsDepsStart = performance.now()
    if (tasks.some(t => t.suite === 'polyglot' && t.language === 'javascript')) {
      await installPolyglotJsDepsInSandbox({
        driver,
        instance: controlSandbox,
        cacheDir,
        secrets,
      })
    }
    const jsDepsSetupMs = tasks.some(t => t.suite === 'polyglot' && t.language === 'javascript')
      ? Math.round(performance.now() - jsDepsStart)
      : 0
    const tbenchDepsStart = performance.now()
    const needsTbenchVerifier = tasks.some(
      t => t.suite === 'terminal-bench' || t.collaborationKind === 'tbench-best-of-n',
    )
    if (needsTbenchVerifier) {
      await installTerminalBenchVerifierInSandbox({
        driver,
        instance: controlSandbox,
        cacheDir,
        secrets,
      })
    }
    const tbenchDepsSetupMs = needsTbenchVerifier
      ? Math.round(performance.now() - tbenchDepsStart)
      : 0
    const toolchainStart = performance.now()
    await installTaskToolchainsInSandbox({
      driver,
      instance: controlSandbox,
      tasks,
      cacheDir,
      secrets,
    })
    const toolchainSetupMs = Math.round(performance.now() - toolchainStart)
    const totalSetupDurationMs = sandboxCreateMs + setupInfo.setupDurationMs + jsDepsSetupMs + tbenchDepsSetupMs + toolchainSetupMs

    for (const task of tasks) {
      if (typeof driver.connect === 'function') {
        await driver.connect(controlSandbox.id, { timeoutSec: 3_600 }).catch(() => undefined)
      }
      const { slug, parentRel, workRel } = resolveTaskWorkspaceSubpath(task)
      const remoteParentDir = `${REMOTE_BENCH_ROOT}/${parentRel}`
      const remoteWorkDir = `${REMOTE_BENCH_ROOT}/${workRel}`
      const localStageDir = mkdtempSync(join(tmpdir(), `mayfly-bench-ctrl-${slug}-`))
      const localSessionsDir = mkdtempSync(join(tmpdir(), `mayfly-bench-ctrl-sess-${slug}-`))
      const taskTimeoutMs = resolveTaskTimeoutMs(task, { timeoutMs, timeoutOverrideMs }, DEFAULT_TASK_TIMEOUT_MS)
      const taskScenarios = Array.isArray(task.scenarios) ? task.scenarios.map(String) : ['1']
      const scenario4Enabled = taskScenarios.includes('4') && selectedScenarioSet.has('4')
      const scenario6Enabled = taskScenarios.includes('6') && selectedScenarioSet.has('6')
      const activeControlScenarios = [
        '1',
        ...(scenario4Enabled ? ['4'] : []),
        ...(scenario6Enabled ? ['6'] : []),
      ]

      let taskRecord
      let devDurationMs = 0
      let warmTurnDurationMs = null
      let headlessTurns = []
      let capturedSessionId = null
      let fullGitDiff = ''
      let verifyResult = null

      try {
        if (typeof driver.connect === 'function') {
          await driver.connect(controlSandbox.id, { timeoutSec: 3_600 }).catch(() => undefined)
        }
        const materialized = await materializeTaskWorkspace({
          task,
          cacheDir,
          destDir: localStageDir,
        })

        // Upload clean task workspace into /workspace/bench/<slug>[/<exerciseDir>] inside Control sandbox.
        await execChecked(driver, controlSandbox, `rm -rf "${remoteParentDir}" && mkdir -p "${remoteWorkDir}"`, {}, secrets)
        await uploadDirectoryToSandbox({
          driver,
          instance: controlSandbox,
          localDir: materialized.workDir,
          remoteDir: remoteWorkDir,
          exclude: ['.mayfly'],
          secrets,
        })

        if (task?.suite === 'polyglot' && task?.language === 'javascript') {
          await execChecked(
            driver,
            controlSandbox,
            [
              `if [ -d "${REMOTE_POLYGLOT_JS_DEPS_DIR}" ] && [ ! -e "${remoteWorkDir}/node_modules" ]; then`,
              `  ln -sfn "${REMOTE_POLYGLOT_JS_DEPS_DIR}" "${remoteWorkDir}/node_modules"`,
              `  mkdir -p "${remoteWorkDir}/.git/info"`,
              `  grep -qxF 'node_modules' "${remoteWorkDir}/.git/info/exclude" 2>/dev/null || echo 'node_modules' >> "${remoteWorkDir}/.git/info/exclude"`,
              'fi',
            ].join('\n'),
            { timeoutMs: 15_000 },
            secrets,
          )
        }

        const promptText = buildControlTaskPrompt({
          task,
          basePrompt: materialized.prompt,
          scenario4Enabled,
        })
        const remotePromptFile = `/tmp/bench-prompt-${slug}.txt`
        await driver.uploadBytes(controlSandbox, remotePromptFile, Buffer.from(promptText, 'utf8'))

        // Execute Mayfly headless (--preset standard) INSIDE the Control E2B sandbox.
        const devStart = performance.now()
        const headlessCmd = [
          `export PATH="${dirname(setupInfo.nodeBin)}:$PATH"`,
          `export DSH_HOME="${REMOTE_DSH_HOME}"`,
          `export MAYFLY_DSH_STARTUP_URL="$(cat ${REMOTE_DSH_HOME}/startup.url)"`,
          'unset E2B_API_KEY',
          `"${setupInfo.nodeBin}" "${setupInfo.mayflyBin}" \\`,
          '  --headless \\',
          '  --preset standard \\',
          ...(team ? ['  --team \\'] : []),
          '  --permission-mode danger-full-access \\',
          '  --auto-approve \\',
          '  --questions fail \\',
          '  --output-format jsonl \\',
          `  --timeout ${String(taskTimeoutMs)} \\`,
          `  --cwd "${remoteWorkDir}" \\`,
          `  < "${remotePromptFile}"`,
        ].join('\n')

        const headlessExec = await driver.exec(controlSandbox, {
          command: headlessCmd,
          cwd: remoteWorkDir,
          timeoutMs: taskTimeoutMs + 30_000,
        })
        const turn1DurationMs = Math.round(performance.now() - devStart)
        devDurationMs = turn1DurationMs
        const parsed = parseHeadlessJsonlOutput(headlessExec.stdout, secrets)
        headlessTurns = [{ label: 'main', events: parsed.events }]
        capturedSessionId = parsed.sessionId

        let fallbackToolCalls = parsed.toolCalls
        let fallbackToolErrors = parsed.toolErrors
        const fallbackToolCounts = { ...parsed.toolCounts }
        let s6Stdout = ''
        let s6Stderr = ''

        if (scenario6Enabled && capturedSessionId && parsed.doneOk && !headlessExec.timedOut) {
          const s6PromptText = buildScenario6WarmFollowUpPrompt({ mode: 'control' })
          const remoteS6PromptFile = `/tmp/bench-prompt-s6-${slug}.txt`
          await driver.uploadBytes(controlSandbox, remoteS6PromptFile, Buffer.from(s6PromptText, 'utf8'))
          const s6TimeoutMs = Math.min(taskTimeoutMs, 180_000)
          const s6Start = performance.now()
          const s6Cmd = [
            `export PATH="${dirname(setupInfo.nodeBin)}:$PATH"`,
            `export DSH_HOME="${REMOTE_DSH_HOME}"`,
            `export MAYFLY_DSH_STARTUP_URL="$(cat ${REMOTE_DSH_HOME}/startup.url)"`,
            'unset E2B_API_KEY',
            `"${setupInfo.nodeBin}" "${setupInfo.mayflyBin}" \\`,
            '  --headless \\',
            `  --resume "${capturedSessionId}" \\`,
            '  --permission-mode danger-full-access \\',
            '  --auto-approve \\',
            '  --questions fail \\',
            '  --output-format jsonl \\',
            `  --timeout ${String(s6TimeoutMs)} \\`,
            `  --cwd "${remoteWorkDir}" \\`,
            `  < "${remoteS6PromptFile}"`,
          ].join('\n')
          const s6Exec = await driver.exec(controlSandbox, {
            command: s6Cmd,
            cwd: remoteWorkDir,
            timeoutMs: s6TimeoutMs + 30_000,
          })
          warmTurnDurationMs = Math.round(performance.now() - s6Start)
          devDurationMs += warmTurnDurationMs
          s6Stdout = s6Exec.stdout
          s6Stderr = s6Exec.stderr
          const parsedS6 = parseHeadlessJsonlOutput(s6Exec.stdout, secrets)
          headlessTurns.push({ label: 's6-warm-turn', events: parsedS6.events })
          fallbackToolCalls += parsedS6.toolCalls
          fallbackToolErrors += parsedS6.toolErrors
          for (const [k, v] of Object.entries(parsedS6.toolCounts)) {
            fallbackToolCounts[k] = (fallbackToolCounts[k] ?? 0) + v
          }
        }

        // Secret leak check across raw stdout/stderr.
        const apiKey = e2bConfig?.apiKey ?? ''
        const secretLeakDetected = apiKey.length > 0
          && (
            headlessExec.stdout.includes(apiKey)
            || headlessExec.stderr.includes(apiKey)
            || s6Stdout.includes(apiKey)
            || s6Stderr.includes(apiKey)
          )

        // Measure peak disk usage (KB) inside the Control sandbox workspace.
        const diskProbe = await driver.exec(controlSandbox, {
          command: `du -sk "${remoteWorkDir}" 2>/dev/null | awk '{print $1}'`,
          timeoutMs: 15_000,
        })
        const peakDiskKb = Number.parseInt(diskProbe.stdout.trim(), 10)

        // Capture git diff before applying official hidden tests.
        const diffProbe = await driver.exec(controlSandbox, {
          command: `cd "${remoteWorkDir}" && git -c safe.directory='*' status --short && echo "===GIT_DIFF===" && git -c safe.directory='*' diff`,
          timeoutMs: 30_000,
        })
        const rawDiffParts = diffProbe.stdout.split('===GIT_DIFF===')
        const gitStatusShort = redactText((rawDiffParts[0] ?? '').trim(), secrets)
        fullGitDiff = redactText((rawDiffParts[1] ?? '').trim(), secrets)
        const gitDiff = fullGitDiff.slice(0, MAX_DIFF_CHARS)

        // Download `$REMOTE_DSH_HOME/sessions` from the Control sandbox BEFORE verify/teardown.
        let downloadedSessionsDir = null
        if (artifactsDir) {
          downloadedSessionsDir = await downloadControlSandboxSessions({
            driver,
            instance: controlSandbox,
            slug,
            localDestDir: localSessionsDir,
          }).catch(() => null)
        }

        // Audit downloaded `.v4.jsonl.zstd` traces (main + subagents) for parity with Track B.
        const traceAudit = downloadedSessionsDir && capturedSessionId
          ? auditSessionTraces({
            sessionsDir: downloadedSessionsDir,
            mainSessionId: capturedSessionId,
            sessionIds: [capturedSessionId],
            startedAtMs: 0,
            devDurationMs,
            pricing,
            secrets,
          })
          : null
        const useTraceAudit = Boolean(traceAudit && traceAudit.traceCount > 0)
        const effectiveToolCalls = useTraceAudit ? traceAudit.totalToolCalls : fallbackToolCalls
        const effectiveToolErrors = useTraceAudit ? traceAudit.toolErrorCount : fallbackToolErrors
        const effectiveToolCounts = useTraceAudit ? traceAudit.toolCounts : fallbackToolCounts
        const effectiveSecretLeak = secretLeakDetected || Boolean(traceAudit?.secretLeakDetected)
        const patchStats = computePatchStats(fullGitDiff, gitStatusShort)

        // Apply official testPatch / hidden tests & execute verifyCommand INSIDE Control sandbox.
        verifyResult = await applyOfficialTestsAndVerifyInSandbox({
          driver,
          instance: controlSandbox,
          remoteWorkDir,
          task,
          materialized,
          verifyTimeoutMs: Number.isFinite(task.verifyTimeoutMs) && task.verifyTimeoutMs > 0
            ? task.verifyTimeoutMs
            : DEFAULT_VERIFY_TIMEOUT_MS,
          secrets,
        })

        const taskPassed = verifyResult.passed && !effectiveSecretLeak

        // Archive full redacted trajectory for Track A task.
        const trajectory = archiveTaskTrajectory({
          artifactsDir,
          track: 'control',
          task,
          passed: taskPassed,
          devDurationMs,
          verifyDurationMs: verifyResult.verifyDurationMs,
          headlessTurns,
          sessionsDir: downloadedSessionsDir,
          sessionIds: capturedSessionId ? [capturedSessionId] : [],
          startedAtMs: 0,
          gitDiff: fullGitDiff,
          verify: {
            passed: verifyResult.passed,
            exitCode: verifyResult.exitCode,
            timedOut: verifyResult.timedOut,
            command: verifyResult.verifyCommand,
            output: verifyResult.verifyOutput,
            fullOutput: verifyResult.fullOutput,
          },
          secrets,
        })

        taskRecord = {
          track: 'control',
          repeat,
          taskId: task.id,
          suite: task.suite,
          dimension: task.dimension ?? null,
          collaborationKind: task.collaborationKind ?? null,
          language: task.language,
          title: task.title,
          scenarios: activeControlScenarios,
          passed: taskPassed,
          subtestStats: verifyResult.subtestStats ?? null,
          featureStats: verifyResult.featureStats ?? null,
          setupDurationMs: totalSetupDurationMs,
          devDurationMs,
          verifyDurationMs: verifyResult.verifyDurationMs,
          totalDurationMs: devDurationMs + verifyResult.verifyDurationMs,
          headlessExitCode: headlessExec.exitCode,
          headlessTimedOut: headlessExec.timedOut,
          doneOk: parsed.doneOk,
          doneEvent: parsed.doneEvent,
          sessionId: parsed.sessionId,
          sandboxId: controlSandbox.id,
          toolCalls: effectiveToolCalls,
          toolErrors: effectiveToolErrors,
          toolErrorCount: effectiveToolErrors,
          toolCounts: effectiveToolCounts,
          subagentCount: useTraceAudit ? traceAudit.subagentSessions.length : parsed.subagents.length,
          subagents: parsed.subagents,
          peakDiskKb: Number.isFinite(peakDiskKb) ? peakDiskKb : null,
          secretLeakDetected: effectiveSecretLeak,
          telemetry: traceAudit?.telemetry ? redactObject(traceAudit.telemetry, secrets) : null,
          patchStats,
          infraMetrics: {
            sandboxCreateMs,
            runtimeSetupMs: setupInfo.setupDurationMs,
            bundleBytes: setupInfo.bundleBytes,
            bundleCached: setupInfo.bundleCached,
            jsDepsSetupMs,
            tbenchDepsSetupMs,
            turn1DurationMs,
            warmTurnDurationMs,
          },
          traceAudit: traceAudit ? redactObject(traceAudit, secrets) : null,
          trajectoryDir: trajectory?.traceDir ?? null,
          gitStatusShort,
          gitDiff,
          verify: {
            passed: verifyResult.passed,
            exitCode: verifyResult.exitCode,
            timedOut: verifyResult.timedOut,
            command: verifyResult.verifyCommand,
            output: verifyResult.verifyOutput,
            subtestStats: verifyResult.subtestStats ?? null,
            featureStats: verifyResult.featureStats ?? null,
          },
          stderr: redactText(headlessExec.stderr.trim().slice(-MAX_LOG_CHARS), secrets),
          assistantPreview: parsed.assistantText.slice(0, 1000),
          error: null,
        }
        taskRecord.failureCategory = classifyTaskFailure(taskRecord)
      } catch (error) {
        const errorText = redactText(error instanceof Error ? error.message : String(error), secrets)
        let downloadedSessionsDir = null
        if (artifactsDir && controlSandbox) {
          downloadedSessionsDir = await downloadControlSandboxSessions({
            driver,
            instance: controlSandbox,
            slug,
            localDestDir: localSessionsDir,
          }).catch(() => null)
        }
        const catchAudit = downloadedSessionsDir && capturedSessionId
          ? auditSessionTraces({
            sessionsDir: downloadedSessionsDir,
            mainSessionId: capturedSessionId,
            sessionIds: [capturedSessionId],
            startedAtMs: 0,
            devDurationMs,
            pricing,
            secrets,
          })
          : null
        const catchPatchStats = computePatchStats(fullGitDiff, '')
        const trajectory = archiveTaskTrajectory({
          artifactsDir,
          track: 'control',
          task,
          passed: false,
          devDurationMs,
          verifyDurationMs: verifyResult?.verifyDurationMs ?? 0,
          headlessTurns,
          sessionsDir: downloadedSessionsDir,
          sessionIds: capturedSessionId ? [capturedSessionId] : [],
          startedAtMs: 0,
          gitDiff: fullGitDiff,
          verify: verifyResult
            ? {
              passed: verifyResult.passed,
              exitCode: verifyResult.exitCode,
              timedOut: verifyResult.timedOut,
              command: verifyResult.verifyCommand,
              output: verifyResult.verifyOutput,
              fullOutput: verifyResult.fullOutput,
            }
            : { passed: false, exitCode: null, timedOut: false, command: task.verifyCommand, output: errorText },
          secrets,
        })

        taskRecord = {
          track: 'control',
          repeat,
          taskId: task.id,
          suite: task.suite,
          dimension: task.dimension ?? null,
          collaborationKind: task.collaborationKind ?? null,
          language: task.language,
          title: task.title,
          scenarios: activeControlScenarios,
          passed: false,
          subtestStats: verifyResult?.subtestStats ?? null,
          featureStats: verifyResult?.featureStats ?? null,
          setupDurationMs: totalSetupDurationMs,
          devDurationMs,
          verifyDurationMs: verifyResult?.verifyDurationMs ?? 0,
          totalDurationMs: devDurationMs + (verifyResult?.verifyDurationMs ?? 0),
          headlessExitCode: null,
          headlessTimedOut: false,
          doneOk: false,
          sessionId: capturedSessionId,
          sandboxId: controlSandbox.id,
          toolCalls: catchAudit?.totalToolCalls ?? 0,
          toolErrors: catchAudit?.toolErrorCount ?? 0,
          toolErrorCount: catchAudit?.toolErrorCount ?? 0,
          toolCounts: catchAudit?.toolCounts ?? {},
          subagentCount: catchAudit?.subagentSessions?.length ?? 0,
          subagents: [],
          peakDiskKb: null,
          secretLeakDetected: Boolean(catchAudit?.secretLeakDetected),
          telemetry: catchAudit?.telemetry ? redactObject(catchAudit.telemetry, secrets) : null,
          patchStats: catchPatchStats,
          infraMetrics: {
            sandboxCreateMs,
            runtimeSetupMs: setupInfo?.setupDurationMs ?? 0,
            bundleBytes: setupInfo?.bundleBytes ?? 0,
            bundleCached: Boolean(setupInfo?.bundleCached),
            jsDepsSetupMs,
            tbenchDepsSetupMs,
            warmTurnDurationMs,
          },
          traceAudit: catchAudit ? redactObject(catchAudit, secrets) : null,
          trajectoryDir: trajectory?.traceDir ?? null,
          gitStatusShort: '',
          gitDiff: fullGitDiff.slice(0, MAX_DIFF_CHARS),
          verify: {
            passed: false,
            exitCode: verifyResult?.exitCode ?? null,
            timedOut: Boolean(verifyResult?.timedOut),
            command: task.verifyCommand,
            output: verifyResult?.verifyOutput ?? '',
            subtestStats: verifyResult?.subtestStats ?? null,
            featureStats: verifyResult?.featureStats ?? null,
          },
          stderr: '',
          assistantPreview: '',
          error: errorText,
        }
        taskRecord.failureCategory = classifyTaskFailure(taskRecord)
      } finally {
        rmSync(localStageDir, { recursive: true, force: true })
        rmSync(localSessionsDir, { recursive: true, force: true })
        await driver.exec(controlSandbox, {
          command: `rm -rf "${remoteParentDir}" "/tmp/bench-prompt-${slug}.txt" "/tmp/bench-prompt-s6-${slug}.txt"`,
          timeoutMs: 30_000,
        }).catch(() => undefined)
      }

      taskResults.push(taskRecord)
    }

    return {
      track: 'control',
      sandboxId: controlSandbox.id,
      setupDurationMs: totalSetupDurationMs,
      sandboxCreateMs,
      runtimeSetupMs: setupInfo.setupDurationMs,
      bundleCached: setupInfo.bundleCached,
      bundleBytes: setupInfo.bundleBytes,
      durationMs: Math.round(performance.now() - trackStartedAt),
      tasks: taskResults,
      artifactsDir: artifactsDir ?? null,
    }
  } finally {
    if (controlKeepAliveTimer !== null) {
      clearInterval(controlKeepAliveTimer)
    }
    if (controlSandbox !== null) {
      await driver.exec(controlSandbox, {
        command: `if [ -f ${REMOTE_DSH_HOME}/host.pid ]; then kill "$(cat ${REMOTE_DSH_HOME}/host.pid)" 2>/dev/null || true; fi`,
        timeoutMs: 10_000,
      }).catch(() => undefined)

      if (!keepSandboxes && controlSandbox.id !== PROTECTED_SANDBOX_ID) {
        await driver.kill(controlSandbox.id).catch(() => undefined)
      }
    }
  }
}
