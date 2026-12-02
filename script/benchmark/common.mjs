/**
 * Shared configuration, secret-redaction, CubeSandbox control-plane safety,
 * Host/Headless execution, and `.v4.jsonl.zstd` trace auditing helpers for
 * the Mayfly real-benchmark A/B evaluation harness.
 *
 * @module script/benchmark/common
 */

import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { extractSessionTelemetry } from './metrics.mjs'

export const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const CACHE_DIR = resolve(ROOT, '.artifacts/benchmarks/cache')
export const PROTECTED_SANDBOX_ID = 'c77696cefa664bff9693406db109404a'
export const DEFAULT_E2B_API_URL = 'http://127.0.0.1:30030'
export const DEFAULT_E2B_SANDBOX_URL = 'http://127.0.0.1:30080'
export const DEFAULT_TEMPLATE = 'tpl-83f3c19764da489ab82014ad'
export const DEFAULT_PROFILE = 'mayfly-e2b'

const HOST_READY_TIMEOUT_MS = 90_000
const SANDBOX_API_TIMEOUT_MS = 20_000
const DEFAULT_HEADLESS_TIMEOUT_MS = 240_000
const DEFAULT_RPC_TIMEOUT_MS = 60_000

const SUBAGENT_FORBIDDEN_TOOLS = new Set([
  'sandbox_import',
  'sandbox_export',
  'branch_publish',
])

const BRANCH_TOOL_RE = /^branch_/u
const CONFLICT_SIGNAL_RE = /\bSANDBOX_CONFLICT\b|"status"\s*:\s*"conflict"|"code"\s*:\s*"SANDBOX_CONFLICT"/iu
const SUBAGENT_BRANCH_RE = /(?<![a-z0-9_.-])subagent-[a-z0-9-]+(?![a-z0-9_.-])/gu

// ---------------------------------------------------------------------------
// Timeout resolution helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the effective per-task turn timeout (ms) with precedence:
 * explicit CLI `timeoutOverrideMs` -> manifest `task.timeoutMs` -> `timeoutMs` -> `fallbackMs`.
 */
export function resolveTaskTimeoutMs(
  task,
  { timeoutMs, timeoutOverrideMs } = {},
  fallbackMs = 300_000,
) {
  if (typeof timeoutOverrideMs === 'number' && Number.isFinite(timeoutOverrideMs) && timeoutOverrideMs > 0) {
    return timeoutOverrideMs
  }
  if (typeof task?.timeoutMs === 'number' && Number.isFinite(task.timeoutMs) && task.timeoutMs > 0) {
    return task.timeoutMs
  }
  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return timeoutMs
  }
  return fallbackMs
}

/**
 * Compute E2B sandbox TTL (`timeoutSec`) covering the sum of effective
 * per-task timeouts across `tasks` plus setup/verification headroom.
 */
export function computeSandboxTimeoutSec(
  tasks = [],
  { timeoutMs, timeoutOverrideMs } = {},
  fallbackMs = 300_000,
) {
  const list = Array.isArray(tasks) && tasks.length > 0 ? tasks : [null]
  const totalTaskMs = list.reduce(
    (sum, task) => sum + resolveTaskTimeoutMs(task, { timeoutMs, timeoutOverrideMs }, fallbackMs),
    0,
  )
  return Math.min(3_600, Math.max(600, Math.ceil(totalTaskMs / 1000) + 600))
}

// ---------------------------------------------------------------------------
// Secret collection & redaction
// ---------------------------------------------------------------------------

/**
 * Collect exact secret strings (API keys, startup URLs, query tokens, and
 * caller-supplied values) sorted longest-first for safe substring redaction.
 */
export function collectSecrets(startupUrl, extraSecrets = []) {
  const secrets = new Set()
  const add = value => {
    if (typeof value === 'string' && value.trim().length > 0) {
      secrets.add(value)
      const trimmed = value.trim()
      if (trimmed !== value) secrets.add(trimmed)
    }
  }

  add(process.env.E2B_API_KEY)
  add(process.env.DEEPSEEK_API_KEY)
  if (typeof extraSecrets === 'string') {
    add(extraSecrets)
  } else if (Array.isArray(extraSecrets) || extraSecrets instanceof Set) {
    for (const extra of extraSecrets) add(extra)
  }

  if (typeof startupUrl === 'string' && startupUrl.length > 0) {
    add(startupUrl)
    try {
      const parsed = new URL(startupUrl)
      add(parsed.href)
      for (const token of parsed.searchParams.getAll('token')) {
        add(token)
        add(encodeURIComponent(token))
        add(new URLSearchParams({ token }).toString().slice(6))
      }
    } catch {
      // Ignore malformed URL; the raw string was already added.
    }
  }

  return [...secrets].sort((a, b) => b.length - a.length)
}

/** Redact explicit secrets and credential-shaped tokens from text. */
export function redactText(text, secrets = []) {
  if (typeof text !== 'string') return ''
  let sanitized = text
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      sanitized = sanitized.replaceAll(secret, '<redacted>')
    }
  }
  return sanitized
    .replace(/([?&](?:token|cookie)=)[^\s\u001b"'<>]+/giu, '$1<redacted>')
    .replace(/\b(x-api-key|x-access-token|authorization)\s*[:=]\s*([^\s,;\r\n]+)/giu, '$1: <redacted>')
    .replace(/\b(E2B_API_KEY)\s*[:=]\s*([^\s,;\r\n"']+)/gu, '$1=<redacted>')
}

/** Recursively redact strings inside arbitrary JSON-shaped values. */
export function redactObject(value, secrets = []) {
  if (typeof value === 'string') return redactText(value, secrets)
  if (Array.isArray(value)) return value.map(item => redactObject(item, secrets))
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const [key, entry] of Object.entries(value)) {
      out[key] = redactObject(entry, secrets)
    }
    return out
  }
  return value
}

// ---------------------------------------------------------------------------
// YAML config & credential parsing (zero-dependency, non-logging)
// ---------------------------------------------------------------------------

function stripYamlScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith('\'') && trimmed.endsWith('\'') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed.replace(/\s+#.*$/u, '').trim()
}

function readProfileSandboxDefaults(patchPath) {
  if (!existsSync(patchPath)) return {}
  let text = ''
  try {
    text = readFileSync(patchPath, 'utf8')
  } catch {
    return {}
  }

  const lines = text.split(/\r?\n/u)
  const result = {}
  let sandboxIndent = -1

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length

    if (sandboxIndent >= 0) {
      if (indent <= sandboxIndent) {
        sandboxIndent = -1
      } else {
        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(trimmed)
        if (kv) {
          const key = kv[1]
          const val = stripYamlScalar(kv[2])
          if (val.length > 0 && (key === 'apiUrl' || key === 'sandboxUrl' || key === 'template' || key === 'domain')) {
            result[key] = val
          }
        }
        continue
      }
    }

    if (/^sandbox\s*:\s*$/u.test(trimmed)) {
      sandboxIndent = indent
    }
  }

  return result
}

function readApiKeyFromCredentialsYaml(credentialsPath) {
  if (!existsSync(credentialsPath)) return ''
  let text = ''
  try {
    text = readFileSync(credentialsPath, 'utf8')
  } catch {
    return ''
  }

  const lines = text.split(/\r?\n/u)
  let inE2bBlock = false
  let blockIndent = -1

  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue
    const indent = line.length - line.trimStart().length

    if (inE2bBlock) {
      if (indent <= blockIndent) {
        inE2bBlock = false
      } else {
        const kv = /^(?:value|secret|token|key|apiKey|payload)\s*:\s*(.+)$/u.exec(trimmed)
        if (kv) {
          const candidate = stripYamlScalar(kv[1])
          if (candidate.length > 0 && !candidate.startsWith('{') && !candidate.startsWith('[')) {
            return candidate
          }
        }
        continue
      }
    }

    const direct = /^["']?E2B_API_KEY["']?\s*:\s*(.*)$/u.exec(trimmed)
    if (direct) {
      const inlineVal = stripYamlScalar(direct[1])
      if (inlineVal.length > 0 && !inlineVal.startsWith('{') && !inlineVal.startsWith('[')) {
        return inlineVal
      }
      inE2bBlock = true
      blockIndent = indent
    }
  }

  return ''
}

function trimTrailingSlashes(value) {
  return typeof value === 'string' ? value.trim().replace(/\/+$/u, '') : ''
}

/**
 * Resolve E2B / CubeSandbox configuration with precedence:
 * explicit arguments -> environment variables -> dsh profile `cordis.patch.yml` -> defaults.
 * Reads `E2B_API_KEY` from env or `$DSH_HOME/.credentials.yaml` without logging.
 */
export function resolveE2bConfig({
  apiUrl,
  sandboxUrl,
  template,
  profile = DEFAULT_PROFILE,
  dshHome,
} = {}) {
  const effectiveDshHome = (dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')).trim()
  const patchPath = join(effectiveDshHome, 'profiles', profile, 'cordis.patch.yml')
  const profileDefaults = readProfileSandboxDefaults(patchPath)

  const resolvedApiUrl = trimTrailingSlashes(
    apiUrl
    || process.env.E2B_API_URL
    || profileDefaults.apiUrl
    || DEFAULT_E2B_API_URL,
  ) || DEFAULT_E2B_API_URL

  const resolvedSandboxUrl = trimTrailingSlashes(
    sandboxUrl
    || process.env.E2B_SANDBOX_URL
    || profileDefaults.sandboxUrl
    || DEFAULT_E2B_SANDBOX_URL,
  ) || DEFAULT_E2B_SANDBOX_URL

  const resolvedTemplate = (
    template
    || process.env.E2B_TEMPLATE
    || profileDefaults.template
    || DEFAULT_TEMPLATE
  ).trim() || DEFAULT_TEMPLATE

  const envKey = (process.env.E2B_API_KEY ?? '').trim()
  const apiKey = envKey.length > 0
    ? envKey
    : readApiKeyFromCredentialsYaml(join(effectiveDshHome, '.credentials.yaml'))

  return {
    apiUrl: resolvedApiUrl,
    sandboxUrl: resolvedSandboxUrl,
    template: resolvedTemplate,
    apiKey,
  }
}

/**
 * Dynamically load `E2bCompatibleDriver` from `@ephemeral-ai/mayfly-host`
 * (`packages/host/lib/index.js`, falling back to `packages/host/src/sandbox/e2b-driver.ts`)
 * and instantiate a configured driver instance.
 */
export async function createE2bDriver(config) {
  const hostIndexPath = resolve(ROOT, 'packages/host/lib/index.js')
  const driverSourcePath = resolve(ROOT, 'packages/host/src/sandbox/e2b-driver.ts')

  let DriverCtor = null
  if (existsSync(hostIndexPath)) {
    try {
      const hostMod = await import(pathToFileURL(hostIndexPath).href)
      if (typeof hostMod?.E2bCompatibleDriver === 'function') {
        DriverCtor = hostMod.E2bCompatibleDriver
      }
    } catch {
      // Fall through to source module import below.
    }
  }

  if (DriverCtor === null && existsSync(driverSourcePath)) {
    const driverMod = await import(pathToFileURL(driverSourcePath).href)
    if (typeof driverMod?.E2bCompatibleDriver === 'function') {
      DriverCtor = driverMod.E2bCompatibleDriver
    }
  }

  if (DriverCtor === null) {
    throw new Error('Could not load E2bCompatibleDriver from packages/host/lib/index.js or packages/host/src/sandbox/e2b-driver.ts')
  }

  return new DriverCtor({
    apiKey: config?.apiKey ?? '',
    template: config?.template ?? DEFAULT_TEMPLATE,
    apiUrl: config?.apiUrl ?? DEFAULT_E2B_API_URL,
    sandboxUrl: config?.sandboxUrl ?? DEFAULT_E2B_SANDBOX_URL,
    ...(config?.domain ? { domain: config.domain } : {}),
    ...(config?.defaultTimeoutSec !== undefined ? { defaultTimeoutSec: config.defaultTimeoutSec } : {}),
    ...(config?.requestTimeoutMs !== undefined ? { requestTimeoutMs: config.requestTimeoutMs } : {}),
  })
}

// ---------------------------------------------------------------------------
// CubeSandbox HTTP health, listing, and protected cleanup
// ---------------------------------------------------------------------------

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = SANDBOX_API_TIMEOUT_MS, fetchImpl = globalThis.fetch) {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`HTTP request timed out after ${String(timeoutMs)}ms`)),
    timeoutMs,
  )
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal })
    const text = await response.text()
    return { status: response.status, ok: response.ok, text }
  } finally {
    clearTimeout(timer)
  }
}

function extractSandboxId(item) {
  if (item === null || typeof item !== 'object') return undefined
  const raw = item.sandboxID ?? item.sandboxId ?? item.id
  return typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : undefined
}

/** Check whether the E2B / CubeSandbox control plane is reachable without creating a sandbox. */
export async function checkE2bHealth({
  apiUrl = DEFAULT_E2B_API_URL,
  apiKey = '',
  secrets = [],
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = trimTrailingSlashes(apiUrl) || DEFAULT_E2B_API_URL
  const effectiveSecrets = collectSecrets(undefined, [...secrets, apiKey])

  if (apiKey && apiKey.trim().length > 0) {
    try {
      const res = await fetchJsonWithTimeout(
        `${base}/v2/sandboxes?state=running,paused`,
        {
          method: 'GET',
          headers: {
            'X-API-Key': apiKey.trim(),
            Accept: 'application/json',
          },
        },
        SANDBOX_API_TIMEOUT_MS,
        fetchImpl,
      )
      if (res.ok) return { reachable: true, status: res.status }
      return {
        reachable: false,
        status: res.status,
        error: redactText(`GET /v2/sandboxes returned HTTP ${String(res.status)}: ${res.text.slice(0, 240)}`, effectiveSecrets),
      }
    } catch (error) {
      return {
        reachable: false,
        error: redactText(error instanceof Error ? error.message : String(error), effectiveSecrets),
      }
    }
  }

  try {
    const healthRes = await fetchJsonWithTimeout(
      `${base}/health`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      SANDBOX_API_TIMEOUT_MS,
      fetchImpl,
    )
    if (healthRes.ok) return { reachable: true, status: healthRes.status }

    const probeRes = await fetchJsonWithTimeout(
      `${base}/v2/sandboxes?state=running,paused`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      SANDBOX_API_TIMEOUT_MS,
      fetchImpl,
    )
    if (probeRes.ok || probeRes.status === 401 || probeRes.status === 403) {
      return {
        reachable: true,
        status: probeRes.status,
        ...(probeRes.ok ? {} : { error: 'Control plane reachable; E2B_API_KEY required for authenticated operations' }),
      }
    }
    return {
      reachable: false,
      status: probeRes.status,
      error: redactText(`Control plane probe returned HTTP ${String(probeRes.status)}`, effectiveSecrets),
    }
  } catch (error) {
    return {
      reachable: false,
      error: redactText(error instanceof Error ? error.message : String(error), effectiveSecrets),
    }
  }
}

/** List running and paused CubeSandbox instances. */
export async function listCubeSandboxes({
  apiUrl = DEFAULT_E2B_API_URL,
  apiKey = '',
  secrets = [],
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = trimTrailingSlashes(apiUrl) || DEFAULT_E2B_API_URL
  const effectiveSecrets = collectSecrets(undefined, [...secrets, apiKey])

  if (!apiKey || apiKey.trim().length === 0) {
    return { available: false, reason: 'E2B_API_KEY is not set in harness environment', sandboxes: [] }
  }
  try {
    const res = await fetchJsonWithTimeout(
      `${base}/v2/sandboxes?state=running,paused`,
      {
        method: 'GET',
        headers: {
          'X-API-Key': apiKey.trim(),
          Accept: 'application/json',
        },
      },
      SANDBOX_API_TIMEOUT_MS,
      fetchImpl,
    )
    if (!res.ok) {
      return {
        available: false,
        reason: redactText(`GET /v2/sandboxes failed with HTTP ${String(res.status)}: ${res.text.slice(0, 300)}`, effectiveSecrets),
        sandboxes: [],
      }
    }
    const parsed = JSON.parse(res.text)
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.sandboxes)
        ? parsed.sandboxes
        : Array.isArray(parsed?.items)
          ? parsed.items
          : []
    const sandboxes = items
      .map(item => ({
        id: extractSandboxId(item),
        state: typeof item?.state === 'string' ? item.state : 'unknown',
      }))
      .filter(entry => entry.id !== undefined)
    return { available: true, sandboxes }
  } catch (error) {
    return {
      available: false,
      reason: redactText(error instanceof Error ? error.message : String(error), effectiveSecrets),
      sandboxes: [],
    }
  }
}

/**
 * Clean up newly created CubeSandbox instances while unconditionally protecting
 * `PROTECTED_SANDBOX_ID` and every ID in `preExistingIds`.
 */
export async function cleanupNewCubeSandboxes({
  apiUrl = DEFAULT_E2B_API_URL,
  apiKey = '',
  preExistingIds = [],
  observedIds = [],
  keepSandboxes = false,
  secrets = [],
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = trimTrailingSlashes(apiUrl) || DEFAULT_E2B_API_URL
  const effectiveSecrets = collectSecrets(undefined, [...secrets, apiKey])
  const protectedIds = new Set([PROTECTED_SANDBOX_ID, ...preExistingIds])

  if (keepSandboxes) {
    const after = await listCubeSandboxes({ apiUrl: base, apiKey, secrets: effectiveSecrets, fetchImpl })
    return {
      skipped: true,
      reason: '--keep-sandboxes enabled',
      protectedIds: [...protectedIds],
      killed: [],
      failed: [],
      remaining: after.sandboxes,
      protectedIntact: !after.available || after.sandboxes.some(s => s.id === PROTECTED_SANDBOX_ID) || !preExistingIds?.includes?.(PROTECTED_SANDBOX_ID),
    }
  }

  if (!apiKey || apiKey.trim().length === 0) {
    return {
      skipped: true,
      reason: 'E2B_API_KEY not present in harness environment; skipped CubeSandbox API cleanup',
      protectedIds: [...protectedIds],
      killed: [],
      failed: [],
      remaining: [],
      protectedIntact: true,
    }
  }

  const current = await listCubeSandboxes({ apiUrl: base, apiKey, secrets: effectiveSecrets, fetchImpl })
  const candidates = new Set(observedIds)
  for (const sbx of current.sandboxes) candidates.add(sbx.id)

  const killed = []
  const failed = []

  for (const id of candidates) {
    if (!id || id === PROTECTED_SANDBOX_ID || protectedIds.has(id)) continue
    try {
      const res = await fetchJsonWithTimeout(
        `${base}/sandboxes/${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-API-Key': apiKey.trim(),
            Accept: 'application/json',
          },
        },
        SANDBOX_API_TIMEOUT_MS,
        fetchImpl,
      )
      if (res.ok || res.status === 404) {
        killed.push(id)
      } else {
        failed.push({
          id,
          error: redactText(`DELETE /sandboxes/${id} HTTP ${String(res.status)}: ${res.text.slice(0, 300)}`, effectiveSecrets),
        })
      }
    } catch (error) {
      failed.push({
        id,
        error: redactText(error instanceof Error ? error.message : String(error), effectiveSecrets),
      })
    }
  }

  const remainingList = await listCubeSandboxes({ apiUrl: base, apiKey, secrets: effectiveSecrets, fetchImpl })
  const protectedWasKilled = killed.includes(PROTECTED_SANDBOX_ID)
  return {
    skipped: false,
    protectedIds: [...protectedIds],
    killed,
    failed,
    remaining: remainingList.sandboxes,
    protectedIntact: !protectedWasKilled,
  }
}

// ---------------------------------------------------------------------------
// dsh Host lifecycle, Mayfly headless CLI, and Host Remote RPC
// ---------------------------------------------------------------------------

function resolveDshBin() {
  if (process.env.MAYFLY_DSH_BIN) return process.env.MAYFLY_DSH_BIN
  if (process.env.DSH_BIN) return process.env.DSH_BIN
  return createRequire(resolve(ROOT, 'packages/cli/package.json')).resolve('@deepseek-ai/dsh/lib/bin.js')
}

/** Spawn a real local `dsh` Host process on an ephemeral localhost port and wait for readiness. */
export async function startDshHost({
  profile = DEFAULT_PROFILE,
  cwd = ROOT,
  secretsRef = { secrets: collectSecrets(undefined) },
} = {}) {
  const dshBin = resolveDshBin()
  const child = spawn(
    process.execPath,
    [dshBin, '--profile', profile, '--host', '127.0.0.1', '--port', '0', '--no-open'],
    {
      cwd,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )

  let rawBuffer = ''
  let startupUrl
  let origin
  let spawnError

  child.on('error', err => {
    spawnError = err
  })

  const onChunk = chunk => {
    const text = chunk.toString('utf8')
    rawBuffer = (rawBuffer + text).slice(-40_000)
    if (startupUrl === undefined) {
      const match = /mayfly host:\s*(https?:\/\/[^\s\u001b]+)/u.exec(rawBuffer)
      if (match?.[1] !== undefined) {
        startupUrl = match[1]
        try {
          origin = new URL(startupUrl).origin
        } catch {
          origin = '<unknown-origin>'
        }
        secretsRef.secrets = collectSecrets(startupUrl, secretsRef.secrets ?? [])
      }
    }
  }

  child.stdout.on('data', onChunk)
  child.stderr.on('data', onChunk)

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    for (let tick = 0; tick < 100 && child.exitCode === null && child.signalCode === null; tick += 1) {
      await sleep(50)
    }
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL')
    }
  }

  const started = performance.now()
  for (;;) {
    if (startupUrl !== undefined) {
      return {
        dshBin,
        child,
        startupUrl,
        origin,
        stop,
        diagnostics: () => redactText(rawBuffer, secretsRef.secrets),
      }
    }
    if (spawnError !== undefined || child.exitCode !== null || child.signalCode !== null) {
      await stop()
      const reason = spawnError !== undefined
        ? spawnError.message
        : `exited with code ${String(child.exitCode)} signal ${String(child.signalCode)}`
      throw new Error(`dsh Host failed before readiness (${reason}):\n${redactText(rawBuffer, secretsRef.secrets)}`)
    }
    if (performance.now() - started > HOST_READY_TIMEOUT_MS) {
      await stop()
      throw new Error(`dsh Host did not emit "mayfly host: http://..." within ${String(HOST_READY_TIMEOUT_MS)}ms:\n${redactText(rawBuffer, secretsRef.secrets)}`)
    }
    await sleep(50)
  }
}

/**
 * Run one non-TTY headless turn through `packages/mayfly/lib/bin.js`, feeding the
 * task prompt over piped stdin so arbitrary benchmark URLs/prompts bypass CLI argv checks.
 */
export async function runMayflyHeadless({
  startupUrl,
  cwd,
  preset = 'mayfly-cloud',
  task,
  prompt,
  timeoutMs = DEFAULT_HEADLESS_TIMEOUT_MS,
  resumeSessionId,
  autoApprove = true,
  team = false,
  swarm = false,
  questions = 'fail',
  permissionMode = 'danger-full-access',
  secrets = [],
} = {}) {
  const effectiveTask = typeof task === 'string' && task.trim().length > 0
    ? task
    : typeof prompt === 'string' && prompt.trim().length > 0
      ? prompt
      : ''
  if (effectiveTask.length === 0) {
    throw new Error('runMayflyHeadless requires a non-empty task string')
  }

  const mayflyBin = resolve(ROOT, 'packages/mayfly/lib/bin.js')
  if (!existsSync(mayflyBin)) {
    throw new Error(`Built Mayfly CLI not found at ${mayflyBin}; run pnpm run build first`)
  }

  const effectiveSecrets = collectSecrets(startupUrl, secrets)
  const args = [
    mayflyBin,
    '--headless',
    ...(resumeSessionId
      ? ['--resume', resumeSessionId]
      : [...(preset ? ['--preset', preset] : []), ...(cwd ? ['--cwd', cwd] : [])]),
    '--output-format', 'jsonl',
    ...(autoApprove ? ['--auto-approve'] : []),
    ...(team ? ['--team'] : []),
    ...(swarm ? ['--swarm'] : []),
    ...(questions ? ['--questions', questions] : []),
    ...(permissionMode ? ['--permission-mode', permissionMode] : []),
    '--timeout', String(timeoutMs),
  ]

  const env = {
    ...process.env,
    MAYFLY_DSH_STARTUP_URL: startupUrl,
  }
  delete env.MAYFLY_SESSION_ID
  delete env.MAYFLY_TASK
  delete env.MAYFLY_CWD

  const startedAt = performance.now()
  const child = spawn(process.execPath, args, {
    cwd: cwd || ROOT,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdoutRaw = ''
  let stderrRaw = ''
  let timedOut = false
  let spawnError

  child.on('error', err => {
    spawnError = err
  })
  child.stdout.on('data', chunk => {
    stdoutRaw += chunk.toString('utf8')
  })
  child.stderr.on('data', chunk => {
    stderrRaw += chunk.toString('utf8')
  })

  child.stdin.on('error', () => {
    // Ignore EPIPE if child exits before consuming stdin.
  })
  child.stdin.end(effectiveTask, 'utf8')

  const killAfterMs = timeoutMs + 30_000
  const killTimer = setTimeout(() => {
    timedOut = true
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM')
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      }, 5_000).unref()
    }
  }, killAfterMs)

  const exitInfo = await new Promise(resolveExit => {
    child.once('close', (code, signal) => resolveExit({ code, signal }))
    child.once('error', () => resolveExit({ code: null, signal: null }))
  })
  clearTimeout(killTimer)

  const durationMs = Math.round(performance.now() - startedAt)
  const events = []
  const nonJsonLines = []

  for (const rawLine of stdoutRaw.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      nonJsonLines.push(redactText(line, effectiveSecrets))
    }
  }

  let sessionId = resumeSessionId
  let doneEvent = null
  let lastSandboxStatus = null
  const assistantTexts = []
  const sandboxIds = new Set()

  for (const event of events) {
    if (event === null || typeof event !== 'object') continue
    if (event.type === 'session') {
      const id = event.sessionId ?? event.session_id
      if (typeof id === 'string' && id.length > 0) sessionId = id
    } else if (event.type === 'sandbox') {
      if (event.status && typeof event.status === 'object') {
        lastSandboxStatus = event.status
        if (typeof event.status.sandboxId === 'string' && event.status.sandboxId.length > 0) {
          sandboxIds.add(event.status.sandboxId)
        }
      }
    } else if (event.type === 'assistant') {
      if (typeof event.text === 'string' && event.text.length > 0) {
        assistantTexts.push(event.text)
      }
    } else if (event.type === 'done') {
      doneEvent = event
      const id = event.sessionId ?? event.session_id
      if (typeof id === 'string' && id.length > 0) sessionId = id
      const sbx = event.sandboxStatus ?? event.sandbox_status
      if (sbx && typeof sbx === 'object') {
        lastSandboxStatus = sbx
        if (typeof sbx.sandboxId === 'string' && sbx.sandboxId.length > 0) {
          sandboxIds.add(sbx.sandboxId)
        }
      }
    }
  }

  return {
    exitCode: exitInfo.code,
    signal: exitInfo.signal,
    timedOut,
    spawnError: spawnError ? redactText(spawnError.message, effectiveSecrets) : null,
    durationMs,
    sessionId: sessionId ?? null,
    doneEvent: redactObject(doneEvent, effectiveSecrets),
    lastSandboxStatus: redactObject(lastSandboxStatus, effectiveSecrets),
    sandboxIds: [...sandboxIds],
    assistantText: redactText(assistantTexts.join('\n'), effectiveSecrets),
    eventCount: events.length,
    events: redactObject(events, effectiveSecrets),
    nonJsonLines,
    stderr: redactText(stderrRaw.trim(), effectiveSecrets),
    rawStdoutForSecretScan: stdoutRaw,
    rawStderrForSecretScan: stderrRaw,
  }
}

/**
 * Resolve isolated parent and working subpaths for a task inside a sandbox.
 * Preserves the final exercise directory basename for Aider Polyglot tasks
 * (e.g. `cpp/exercises/practice/grade-school` -> `polyglot-cpp-grade-school/grade-school`)
 * because Exercism build scripts (`CMakeLists.txt`) derive target and test
 * source filenames from `CMAKE_CURRENT_SOURCE_DIR`'s basename.
 */
export function resolveTaskWorkspaceSubpath(task) {
  const slug = String(task?.id ?? 'task').replace(/[^a-zA-Z0-9._-]+/gu, '-')
  if (task?.suite === 'polyglot' && typeof task?.exercisePath === 'string') {
    const segments = task.exercisePath.split(/[/\\]+/u).filter(Boolean)
    const rawBase = segments.at(-1) ?? ''
    const exerciseDirName = rawBase.replace(/[^a-zA-Z0-9._-]+/gu, '-')
    if (exerciseDirName.length > 0 && exerciseDirName !== '.' && exerciseDirName !== '..') {
      return {
        slug,
        parentRel: slug,
        workRel: `${slug}/${exerciseDirName}`,
        exerciseDirName,
      }
    }
  }
  return {
    slug,
    parentRel: slug,
    workRel: slug,
    exerciseDirName: null,
  }
}

export const REMOTE_POLYGLOT_JS_DEPS_DIR = '/opt/polyglot-js/node_modules'

/**
 * Build and cache an offline `.tar.gz` of the shared Exercism JavaScript
 * `devDependencies` (`jest`, `babel-jest`, `@exercism/babel-preset-javascript`,
 * `eslint`, etc.) under `cacheDir` so isolated sandboxes can verify and test
 * Polyglot JS tasks offline without hitting `npm install` network timeouts.
 */
export function ensurePolyglotJsDepsTarball({
  cacheDir = CACHE_DIR,
  packageJsonPath,
} = {}) {
  const pkgPath = packageJsonPath ?? join(
    cacheDir,
    'polyglot-benchmark',
    'javascript',
    'exercises',
    'practice',
    'grade-school',
    'package.json',
  )
  if (!existsSync(pkgPath)) {
    throw new Error(`Polyglot JS package.json not found at ${pkgPath}; run --fetch-only first`)
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  const devDeps = pkg?.devDependencies ?? {}
  const depsHash = createHash('sha256').update(JSON.stringify(devDeps)).digest('hex').slice(0, 12)
  mkdirSync(cacheDir, { recursive: true })
  const tarballPath = join(cacheDir, `polyglot-js-deps-${depsHash}.tar.gz`)
  if (existsSync(tarballPath) && statSync(tarballPath).size > 0) {
    return { tarballPath, cached: true, depsHash }
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'mayfly-polyglot-js-deps-'))
  try {
    const minimalPkg = {
      name: 'mayfly-polyglot-js-deps',
      private: true,
      devDependencies: devDeps,
    }
    writeFileSync(join(stageDir, 'package.json'), `${JSON.stringify(minimalPkg, null, 2)}\n`, 'utf8')
    let installed = false
    try {
      execFileSync('pnpm', ['install', '--ignore-scripts', '--config.node-linker=hoisted', '--reporter=silent'], {
        cwd: stageDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 180_000,
      })
      installed = existsSync(join(stageDir, 'node_modules', '.bin', 'jest'))
    } catch {
      installed = false
    }
    if (!installed) {
      execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--silent'], {
        cwd: stageDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 240_000,
      })
    }
    const nmDir = join(stageDir, 'node_modules')
    if (!existsSync(nmDir)) {
      throw new Error('Package installation did not produce node_modules for Polyglot JS deps')
    }
    const tmpTar = `${tarballPath}.tmp-${String(process.pid)}`
    execFileSync('tar', ['-czf', tmpTar, '-C', stageDir, 'node_modules'], {
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    execFileSync('mv', ['-f', tmpTar, tarballPath], { stdio: ['ignore', 'pipe', 'pipe'] })
    return { tarballPath, cached: false, depsHash }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024

/**
 * Upload an arbitrary byte buffer into `remotePath` inside `instance`, splitting
 * payloads larger than 8 MiB into sequential chunks with per-chunk retry so
 * reverse proxies (e.g. OpenResty 60s `504 Gateway Time-out`) never time out.
 */
export async function uploadBytesChunked(driver, instance, remotePath, bytes, chunkBytes = UPLOAD_CHUNK_BYTES) {
  const buf = bytes instanceof Uint8Array ? bytes : Buffer.from(bytes)
  const uploadOne = async (dest, slice) => {
    let lastErr
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await driver.uploadBytes(instance, dest, slice)
        return
      } catch (err) {
        lastErr = err
        if (attempt < 3) await sleep(1_500 * attempt)
      }
    }
    throw lastErr
  }

  if (buf.byteLength <= chunkBytes) {
    await uploadOne(remotePath, buf)
    return
  }

  const partPaths = []
  try {
    for (let offset = 0, idx = 0; offset < buf.byteLength; offset += chunkBytes, idx += 1) {
      const partPath = `${remotePath}.part.${String(idx).padStart(4, '0')}`
      partPaths.push(partPath)
      await uploadOne(partPath, buf.subarray(offset, Math.min(buf.byteLength, offset + chunkBytes)))
    }
    const catRes = await driver.exec(instance, {
      command: `cat "${remotePath}".part.* > "${remotePath}" && rm -f "${remotePath}".part.*`,
      timeoutMs: 120_000,
    })
    if (catRes.exitCode !== 0 || catRes.timedOut) {
      throw new Error(`Failed reassembling chunked upload for ${remotePath}: ${catRes.stderr || catRes.stdout}`)
    }
  } catch (err) {
    await driver.exec(instance, {
      command: `rm -f "${remotePath}".part.*`,
      timeoutMs: 15_000,
    }).catch(() => undefined)
    throw err
  }
}

/**
 * Upload and unpack the cached offline Polyglot JS `node_modules` tarball into
 * `/opt/polyglot-js/node_modules` inside an E2B sandbox once per track.
 */
export async function installPolyglotJsDepsInSandbox({
  driver,
  instance,
  cacheDir = CACHE_DIR,
  secrets = [],
} = {}) {
  const { tarballPath, cached, depsHash } = ensurePolyglotJsDepsTarball({ cacheDir })
  const bytes = readFileSync(tarballPath)
  const remoteTar = `/tmp/mayfly-polyglot-js-deps-${depsHash}.tar.gz`
  await uploadBytesChunked(driver, instance, remoteTar, bytes)
  const res = await driver.exec(instance, {
    command: `mkdir -p /opt/polyglot-js && rm -rf "${REMOTE_POLYGLOT_JS_DEPS_DIR}" && tar -xzf "${remoteTar}" -C /opt/polyglot-js && rm -f "${remoteTar}" && test -x "${REMOTE_POLYGLOT_JS_DEPS_DIR}/.bin/jest"`,
    timeoutMs: 120_000,
  })
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error(
      `Failed installing offline Polyglot JS deps in sandbox: ${redactText(`${res.stdout}\n${res.stderr}`.slice(-1000), secrets)}`,
    )
  }
  return { remoteDir: REMOTE_POLYGLOT_JS_DEPS_DIR, cached, bytes: bytes.byteLength }
}

export const TBENCH_VERIFIER_TARBALL_NAME = 'tbench-verifier-deps-v2.tar.gz'
export const BENCH_GO_TARBALL_NAME = 'bench-go-1.23.6-linux-amd64.tar.gz'
export const BENCH_PYTHON_DEPS_TARBALL_NAME = 'bench-python-deps-v3.tar.gz'

const DEFAULT_PYPI_MIRROR = 'https://pypi.tuna.tsinghua.edu.cn/simple'

/**
 * Build and cache an offline `.tar.gz` containing wheels required by
 * Terminal-Bench 2.0 verifiers (`harbor-rewardkit==0.2.4` with Python 3.11
 * `typing.override` compatibility + offline `litellm` stub so `criterion` and
 * `run` work offline without `litellm`, `pytest-json-ctrf==0.5.2`, and
 * `hypothesis==6.112.0`).
 */
export function ensureTerminalBenchVerifierTarball({
  cacheDir = CACHE_DIR,
} = {}) {
  mkdirSync(cacheDir, { recursive: true })
  const tarballPath = join(cacheDir, TBENCH_VERIFIER_TARBALL_NAME)
  if (existsSync(tarballPath) && statSync(tarballPath).size > 0) {
    return { tarballPath, cached: true }
  }

  const stageDir = mkdtempSync(join(tmpdir(), 'mayfly-tbench-whl-'))
  try {
    const pyScript = [
      'import os, subprocess, sys, tarfile',
      'stage_dir, out_tar, mirror = sys.argv[1], sys.argv[2], sys.argv[3]',
      'site = os.path.join(stage_dir, "site")',
      'os.makedirs(site, exist_ok=True)',
      'def uv_install(py_ver, pkgs, plat=None):',
      '    base = ["uv", "pip", "install", "--python-version", py_ver, "--only-binary", ":all:", "--target", site, "--no-deps"]',
      '    if plat: base += ["--python-platform", plat]',
      '    for idx_args in ([], ["--index-url", mirror]):',
      '        r = subprocess.run(base + idx_args + pkgs)',
      '        if r.returncode == 0: return',
      '    raise RuntimeError(f"uv pip install failed for {pkgs}")',
      'uv_install("3.12", ["harbor-rewardkit==0.2.4"])',
      'uv_install("3.11", [',
      '    "pytest-json-ctrf==0.5.2", "pydantic==2.10.6", "pydantic-core==2.27.2",',
      '    "annotated-types==0.7.0", "typing-extensions>=4.12.2",',
      '    "hypothesis==6.112.0", "sortedcontainers==2.4.0",',
      '], "x86_64-manylinux_2_17")',
      'll_dir = os.path.join(site, "litellm")',
      'os.makedirs(ll_dir, exist_ok=True)',
      'with open(os.path.join(ll_dir, "__init__.py"), "w", encoding="utf-8") as fh:',
      '    fh.write("from typing import Literal\\nREASONING_EFFORT = Literal[\\"none\\", \\"minimal\\", \\"low\\", \\"medium\\", \\"high\\", \\"xhigh\\"]\\ndef completion(*a, **kw): raise RuntimeError(\\"offline\\")\\nasync def acompletion(*a, **kw): raise RuntimeError(\\"offline\\")\\n")',
      'rk_init = os.path.join(site, "rewardkit", "__init__.py")',
      'orig_rk = open(rk_init, encoding="utf-8").read()',
      'polyfill = "import typing as _typing\\nif not hasattr(_typing, \\"override\\"):\\n    _typing.override = lambda fn: fn\\n"',
      'with open(rk_init, "w", encoding="utf-8") as fh:',
      '    fh.write(polyfill + orig_rk)',
      'tmp_tar = out_tar + f".tmp-{os.getpid()}"',
      'with tarfile.open(tmp_tar, "w:gz") as tf:',
      '    for entry in os.listdir(site):',
      '        tf.add(os.path.join(site, entry), arcname=entry)',
      'os.replace(tmp_tar, out_tar)',
    ].join('\n')

    execFileSync('python3', ['-c', pyScript, stageDir, tarballPath, DEFAULT_PYPI_MIRROR], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 240_000,
    })
    return { tarballPath, cached: false }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * Upload and unpack cached offline Terminal-Bench verifier wheels (`rewardkit`,
 * `pytest-json-ctrf`, `hypothesis`) into Python `purelib` inside an isolated
 * E2B sandbox and expose `/opt/verifier-venv/bin/python` for official `test.sh`.
 */
export async function installTerminalBenchVerifierInSandbox({
  driver,
  instance,
  cacheDir = CACHE_DIR,
  secrets = [],
} = {}) {
  const { tarballPath, cached } = ensureTerminalBenchVerifierTarball({ cacheDir })
  const bytes = readFileSync(tarballPath)
  const remoteTar = '/tmp/mayfly-tbench-verifier-deps.tar.gz'
  await uploadBytesChunked(driver, instance, remoteTar, bytes)
  const res = await driver.exec(instance, {
    command: [
      'PURELIB="$(python3 -c \'import sysconfig; print(sysconfig.get_paths()["purelib"])\')"',
      'mkdir -p "$PURELIB" /opt/verifier-venv/bin',
      `tar --no-same-owner -xzf "${remoteTar}" -C "$PURELIB" && rm -f "${remoteTar}"`,
      'ln -sfn "$(command -v python3)" /opt/verifier-venv/bin/python',
      'ln -sfn "$(command -v python3)" /opt/verifier-venv/bin/python3',
      'python3 -c "from rewardkit import Worker, WorkerError, Reward, WorkerSetupError, criterion, run; import hypothesis"',
      'pytest --help 2>/dev/null | grep -q -- "--ctrf"',
    ].join('\n'),
    timeoutMs: 90_000,
  })
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error(
      `Failed installing offline Terminal-Bench verifier deps in sandbox: ${redactText(`${res.stdout}\n${res.stderr}`.slice(-1000), secrets)}`,
    )
  }
  return { cached, bytes: bytes.byteLength }
}

/**
 * Ensure the official Go 1.23.6 `linux-amd64` toolchain tarball is cached under `cacheDir`.
 */
export function ensureBenchmarkGoTarball({
  cacheDir = CACHE_DIR,
} = {}) {
  mkdirSync(cacheDir, { recursive: true })
  const tarballPath = join(cacheDir, BENCH_GO_TARBALL_NAME)
  if (existsSync(tarballPath) && statSync(tarballPath).size > 10_000_000) {
    return { tarballPath, cached: true }
  }
  const tmpFile = `${tarballPath}.tmp-${String(process.pid)}`
  const urls = [
    'https://golang.google.cn/dl/go1.23.6.linux-amd64.tar.gz',
    'https://go.dev/dl/go1.23.6.linux-amd64.tar.gz',
  ]
  let ok = false
  for (const url of urls) {
    try {
      execFileSync('curl', ['-fsSL', '--retry', '3', '-o', tmpFile, url], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 240_000,
      })
      ok = existsSync(tmpFile) && statSync(tmpFile).size > 10_000_000
      if (ok) break
    } catch {
      ok = false
    }
  }
  if (!ok) {
    rmSync(tmpFile, { force: true })
    throw new Error('Failed downloading Go 1.23.6 linux-amd64 toolchain archive')
  }
  execFileSync('mv', ['-f', tmpFile, tarballPath], { stdio: ['ignore', 'pipe', 'pipe'] })
  return { tarballPath, cached: false }
}

/**
 * Idempotently install the cached Go toolchain into `/usr/local/go` and symlink
 * `/usr/local/bin/{go,gofmt}` inside an E2B sandbox.
 */
export async function installBenchmarkGoInSandbox({
  driver,
  instance,
  cacheDir = CACHE_DIR,
  secrets = [],
} = {}) {
  const probe = await driver.exec(instance, {
    command: 'command -v go >/dev/null 2>&1 && go version',
    timeoutMs: 15_000,
  })
  if (probe.exitCode === 0 && !probe.timedOut) {
    return { cached: true, alreadyPresent: true, bytes: 0 }
  }
  const { tarballPath, cached } = ensureBenchmarkGoTarball({ cacheDir })
  const bytes = readFileSync(tarballPath)
  const remoteTar = '/tmp/mayfly-bench-go.tar.gz'
  await uploadBytesChunked(driver, instance, remoteTar, bytes)
  const res = await driver.exec(instance, {
    command: [
      'rm -rf /usr/local/go',
      `tar --no-same-owner -xzf "${remoteTar}" -C /usr/local && rm -f "${remoteTar}"`,
      'ln -sfn /usr/local/go/bin/go /usr/local/bin/go',
      'ln -sfn /usr/local/go/bin/gofmt /usr/local/bin/gofmt',
      'go version',
    ].join('\n'),
    timeoutMs: 120_000,
  })
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error(
      `Failed installing offline Go toolchain in sandbox: ${redactText(`${res.stdout}\n${res.stderr}`.slice(-1000), secrets)}`,
    )
  }
  return { cached, alreadyPresent: false, bytes: bytes.byteLength }
}

/**
 * Ensure cached offline Python wheels required by curated SWE-bench / Commit0 /
 * SWE-EVO repositories (`marshmallow`, `sphinx`, `dask`) exist under `cacheDir`.
 */
export function ensureBenchmarkPythonDepsTarball({
  cacheDir = CACHE_DIR,
} = {}) {
  mkdirSync(cacheDir, { recursive: true })
  const tarballPath = join(cacheDir, BENCH_PYTHON_DEPS_TARBALL_NAME)
  if (existsSync(tarballPath) && statSync(tarballPath).size > 0) {
    return { tarballPath, cached: true }
  }
  const stageDir = mkdtempSync(join(tmpdir(), 'mayfly-py-deps-'))
  try {
    const pyScript = [
      'import os, subprocess, sys, tarfile',
      'stage_dir, out_tar, mirror = sys.argv[1], sys.argv[2], sys.argv[3]',
      'site = os.path.join(stage_dir, "site")',
      'os.makedirs(site, exist_ok=True)',
      'pkgs = [',
      '    "pytz==2024.2", "simplejson==3.19.3", "docutils==0.19", "snowballstemmer==2.2.0",',
      '    "babel==2.16.0", "alabaster==0.7.13", "imagesize==1.4.1", "requests==2.32.3",',
      '    "html5lib==1.1", "webencodings==0.5.1", "sphinxcontrib-applehelp==1.0.4",',
      '    "sphinxcontrib-devhelp==1.0.2", "sphinxcontrib-jsmath==1.0.1", "sphinxcontrib-htmlhelp==2.0.1",',
      '    "sphinxcontrib-serializinghtml==1.1.5", "sphinxcontrib-qthelp==1.0.3",',
      '    "pyyaml==6.0.2", "cloudpickle==3.1.0", "fsspec==2023.6.0", "partd==1.4.2",',
      '    "locket==1.0.0", "toolz==1.0.0", "numpy==1.26.4", "pandas==2.0.3",',
      '    "python-dateutil==2.9.0.post0", "tzdata==2024.2", "pyarrow==14.0.2",',
      '    "importlib-metadata==8.5.0", "zipp==3.20.2",',
      ']',
      'base = ["uv", "pip", "install", "--python-version", "3.11", "--python-platform", "x86_64-manylinux_2_17", "--only-binary", ":all:", "--target", site, "--no-deps"]',
      'ok = False',
      'for idx_args in (["--index-url", mirror], []):',
      '    if subprocess.run(base + idx_args + pkgs).returncode == 0:',
      '        ok = True; break',
      'if not ok: raise RuntimeError("uv pip install failed for benchmark Python deps")',
      'sc = """import importlib.abc, sys\\ndef _open_if_exists(f, mode="rb"):\\n    try: return open(f, mode)\\n    except OSError: return None\\nclass _LegacyJinja2CompatFinder(importlib.abc.MetaPathFinder):\\n    _TARGETS = {"jinja2", "jinja2.utils", "markupsafe"}\\n    def find_spec(self, fullname, path, target=None):\\n        if fullname not in self._TARGETS: return None\\n        for finder in sys.meta_path:\\n            if finder is self: continue\\n            fs = getattr(finder, "find_spec", None)\\n            if fs is None: continue\\n            spec = fs(fullname, path, target)\\n            if spec is not None and spec.loader is not None:\\n                orig = spec.loader.exec_module\\n                def _w(m, _o=orig, _n=fullname):\\n                    _o(m)\\n                    if _n == "jinja2":\\n                        for old, new in (("environmentfilter", "pass_environment"), ("contextfilter", "pass_context"), ("evalcontextfilter", "pass_eval_context"), ("environmentfunction", "pass_environment"), ("contextfunction", "pass_context"), ("evalcontextfunction", "pass_eval_context")):\\n                            if not hasattr(m, old) and hasattr(m, new): setattr(m, old, getattr(m, new))\\n                    elif _n == "jinja2.utils" and not hasattr(m, "open_if_exists"):\\n                        setattr(m, "open_if_exists", _open_if_exists)\\n                    elif _n == "markupsafe" and not hasattr(m, "soft_unicode") and hasattr(m, "soft_str"):\\n                        setattr(m, "soft_unicode", getattr(m, "soft_str"))\\n                spec.loader.exec_module = _w\\n                return spec\\n        return None\\nif not any(type(f).__name__ == "_LegacyJinja2CompatFinder" for f in sys.meta_path):\\n    sys.meta_path.insert(0, _LegacyJinja2CompatFinder())\\n"""',
      'with open(os.path.join(site, "_mayfly_jinja2_compat.py"), "w", encoding="utf-8") as fh:',
      '    fh.write(sc)',
      'with open(os.path.join(site, "_mayfly_jinja2_compat.pth"), "w", encoding="utf-8") as fh:',
      '    fh.write("import _mayfly_jinja2_compat\\n")',
      'tmp_tar = out_tar + f".tmp-{os.getpid()}"',
      'with tarfile.open(tmp_tar, "w:gz") as tf:',
      '    for entry in os.listdir(site):',
      '        tf.add(os.path.join(site, entry), arcname=entry)',
      'os.replace(tmp_tar, out_tar)',
    ].join('\n')
    execFileSync('python3', ['-c', pyScript, stageDir, tarballPath, DEFAULT_PYPI_MIRROR], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 300_000,
    })
    return { tarballPath, cached: false }
  } finally {
    rmSync(stageDir, { recursive: true, force: true })
  }
}

/**
 * Idempotently unpack cached offline Python wheels into Python `purelib` inside
 * an E2B sandbox so both Track A and Track B (`work` + `subagent-*` branches)
 * share identical offline test dependencies.
 */
export async function installBenchmarkPythonDepsInSandbox({
  driver,
  instance,
  cacheDir = CACHE_DIR,
  secrets = [],
} = {}) {
  const sentinel = '/opt/.mayfly-bench-py-deps-v3'
  const probe = await driver.exec(instance, {
    command: `test -f "${sentinel}"`,
    timeoutMs: 10_000,
  })
  if (probe.exitCode === 0 && !probe.timedOut) {
    return { cached: true, alreadyPresent: true, bytes: 0 }
  }
  const { tarballPath, cached } = ensureBenchmarkPythonDepsTarball({ cacheDir })
  const bytes = readFileSync(tarballPath)
  const remoteTar = '/tmp/mayfly-bench-py-deps.tar.gz'
  await uploadBytesChunked(driver, instance, remoteTar, bytes)
  const res = await driver.exec(instance, {
    command: [
      'PURELIB="$(python3 -c \'import sysconfig; print(sysconfig.get_paths()["purelib"])\')"',
      'mkdir -p "$PURELIB"',
      `tar --no-same-owner -xzf "${remoteTar}" -C "$PURELIB" && rm -f "${remoteTar}"`,
      'python3 -c "import pytz, docutils, yaml, numpy, pandas, pyarrow"',
      `touch "${sentinel}"`,
    ].join('\n'),
    timeoutMs: 180_000,
  })
  if (res.exitCode !== 0 || res.timedOut) {
    throw new Error(
      `Failed installing offline Python benchmark deps in sandbox: ${redactText(`${res.stdout}\n${res.stderr}`.slice(-1000), secrets)}`,
    )
  }
  return { cached, alreadyPresent: false, bytes: bytes.byteLength }
}

/**
 * Provision offline language toolchains/wheels required by `tasks` inside `instance`
 * symmetrically before task coding or verification begins.
 */
export async function installTaskToolchainsInSandbox({
  driver,
  instance,
  tasks = [],
  cacheDir = CACHE_DIR,
  secrets = [],
} = {}) {
  const list = Array.isArray(tasks) ? tasks : []
  if (list.some(t => t?.language === 'go')) {
    await installBenchmarkGoInSandbox({ driver, instance, cacheDir, secrets })
  }
  const needsExtraPyDeps = list.some(
    t => t?.language === 'python'
      && (t?.collaborationKind === 'commit0' || t?.collaborationKind === 'swebench' || t?.collaborationKind === 'swe-evo'),
  )
  if (needsExtraPyDeps) {
    await installBenchmarkPythonDepsInSandbox({ driver, instance, cacheDir, secrets })
  }
}

/**
 * Build the Scenario 6 ("Warm-Workspace Reuse / Multi-Turn Iteration") follow-up
 * prompt used symmetrically on Track A (`mode: 'control'`) and Track B (`mode: 'cloud'`).
 */
export function buildScenario6WarmFollowUpPrompt({ mode = 'cloud' } = {}) {
  if (mode === 'control') {
    return [
      'Iterative Follow-Up (Scenario 6 — Warm Workspace Reuse):',
      'Without breaking any existing tests, inspect your current solution in this warm workspace, run the test suite once to verify edge cases pass cleanly, and reply in 2 concise sentences explaining how boundary inputs are handled. Do not leave temporary files behind.',
    ].join('\n')
  }
  return [
    'Iterative Follow-Up (Scenario 6 — Warm Workspace Reuse):',
    'Reusing your already-warm cloud sandbox workspace on the same sandboxId and working branch, call `sandbox_import` once to verify incremental hash deduplication (`unchangedCount > 0` or `fileCount === 0`), run the test suite once inside the cloud sandbox to confirm edge cases pass cleanly, and reply in 2 concise sentences explaining how boundary inputs are handled. Do not leave temporary files behind.',
  ].join('\n')
}

async function waitForHostClientConnection(client, signal) {
  let check
  const ready = new Promise((resolveReady, rejectReady) => {
    check = () => {
      if (signal.aborted) {
        rejectReady(signal.reason instanceof Error ? signal.reason : new Error('Host RPC connection aborted'))
        return
      }
      const state = client.state.getSnapshot()
      if (state.status === 'authentication-required' || state.status === 'failed') {
        rejectReady(state.error instanceof Error ? state.error : new Error(String(state.error ?? 'Host connection failed')))
        return
      }
      if (state.status === 'detached') {
        rejectReady(new Error('Host Client is detached'))
        return
      }
      if (state.status === 'connected' && client.connection.generation.getSnapshot() !== undefined) {
        resolveReady()
      }
    }
  })
  const offGeneration = client.connection.generation.subscribe(check)
  const offState = client.state.subscribe(check)
  signal.addEventListener('abort', check, { once: true })
  try {
    check()
    await ready
  } finally {
    signal.removeEventListener('abort', check)
    offGeneration()
    offState()
  }
}

/**
 * Invoke a `mayflyHost.sandboxStatus` (when `action === 'status'`) or
 * `mayflyHost.sandboxAction` Remote call through the official Host client.
 */
export async function callHostSandboxAction({
  startupUrl,
  sessionId,
  action,
  confirm,
  allowDirty,
  branch,
  paths,
  targetDir,
  onConflict,
  includeDiff,
  includeIgnored,
  extraExcludes,
  workspaceConfig,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
  secrets = [],
} = {}) {
  const effectiveSecrets = collectSecrets(startupUrl, secrets)
  const clientEntry = resolve(ROOT, 'packages/mayfly/lib/client.js')
  const remoteEntry = resolve(ROOT, 'packages/host/lib/typert.remote-client.js')
  if (!existsSync(clientEntry)) {
    throw new Error(`Built client library not found at ${clientEntry}; run pnpm run build first`)
  }
  if (!existsSync(remoteEntry)) {
    throw new Error(`Built host remote artifact not found at ${remoteEntry}; run pnpm run build first`)
  }

  const { createHostClient, HostKey } = await import(pathToFileURL(clientEntry).href)
  const { TYPERT_REMOTE } = await import(pathToFileURL(remoteEntry).href)
  const client = await createHostClient({
    key: HostKey(`bench-rpc-${Date.now().toString(36)}`),
    startupUrl,
    mayflyHost: TYPERT_REMOTE,
  })

  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`Host RPC timed out after ${String(timeoutMs)}ms`)),
    timeoutMs,
  )

  try {
    await waitForHostClientConnection(client, controller.signal)
    let result
    if (action === 'status') {
      result = await client.remote.mayflyHost.sandboxStatus({ sessionId }, controller.signal)
    } else {
      const request = {
        sessionId,
        action,
        ...(confirm !== undefined ? { confirm } : {}),
        ...(allowDirty !== undefined ? { allowDirty } : {}),
        ...(branch !== undefined ? { branch } : {}),
        ...(paths !== undefined ? { paths } : {}),
        ...(targetDir !== undefined ? { targetDir } : {}),
        ...(onConflict !== undefined ? { onConflict } : {}),
        ...(includeDiff !== undefined ? { includeDiff } : {}),
        ...(includeIgnored !== undefined ? { includeIgnored } : {}),
        ...(extraExcludes !== undefined ? { extraExcludes } : {}),
        ...(workspaceConfig !== undefined ? { workspaceConfig } : {}),
      }
      result = await client.remote.mayflyHost.sandboxAction(request, controller.signal)
    }

    if (result?.ok === true) {
      return redactObject(result.value, effectiveSecrets)
    }
    const code = result?.error?.code ?? 'unknown'
    const message = result?.error?.message ?? 'Remote call failed'
    const error = new Error(redactText(`mayflyHost.sandboxAction(${String(action)}) failed (${String(code)}): ${String(message)}`, effectiveSecrets))
    error.code = code
    throw error
  } finally {
    clearTimeout(timer)
    await client.detach().catch(() => {})
  }
}

/**
 * Create a `mayfly-cloud` session on `cwd` and synchronously wake its workspace
 * sandbox (`action: 'wake'`) BEFORE task coding begins so cold-boot latency is
 * measured transparently in `prewarmDurationMs` / `setupDurationMs` rather than
 * confounding warm coding `devDurationMs`.
 */
export async function prewarmWorkspaceSandboxViaHost({
  startupUrl,
  cwd,
  preset = 'mayfly-cloud',
  timeoutMs = 300_000,
  maxAttempts = 3,
  secrets = [],
} = {}) {
  const effectiveSecrets = collectSecrets(startupUrl, secrets)
  const clientEntry = resolve(ROOT, 'packages/mayfly/lib/client.js')
  const remoteEntry = resolve(ROOT, 'packages/host/lib/typert.remote-client.js')
  if (!existsSync(clientEntry)) {
    throw new Error(`Built client library not found at ${clientEntry}; run pnpm run build first`)
  }
  if (!existsSync(remoteEntry)) {
    throw new Error(`Built host remote artifact not found at ${remoteEntry}; run pnpm run build first`)
  }

  const startedAt = performance.now()
  const { createHostClient, HostKey } = await import(pathToFileURL(clientEntry).href)
  const { TYPERT_REMOTE } = await import(pathToFileURL(remoteEntry).href)
  const client = await createHostClient({
    key: HostKey(`bench-prewarm-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`),
    startupUrl,
    mayflyHost: TYPERT_REMOTE,
  })

  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error(`Host prewarm timed out after ${String(timeoutMs)}ms`)),
    timeoutMs,
  )

  try {
    await waitForHostClientConnection(client, controller.signal)
    await client.sessions.refresh()
    const sessionId = await client.sessions.create({
      cwd,
      ...(preset ? { agentPreset: preset } : {}),
    })
    const attempts = Math.max(1, Math.trunc(maxAttempts))
    let result = null
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const action = attempt === 1 ? 'wake' : 'rebuild'
      result = await client.remote.mayflyHost.sandboxAction(
        { sessionId, action },
        controller.signal,
      )
      if (result?.ok === true) {
        break
      }
      if (attempt < attempts) {
        await sleep(5_000)
      }
    }
    if (result?.ok !== true) {
      await client.remote.mayflyHost.sandboxAction(
        { sessionId, action: 'destroy', confirm: true },
        controller.signal,
      ).catch(() => undefined)
      const code = result?.error?.code ?? 'unknown'
      const message = result?.error?.message ?? 'Prewarm wake failed'
      throw new Error(redactText(`mayflyHost.sandboxAction(wake) failed (${String(code)}): ${String(message)}`, effectiveSecrets))
    }
    const status = redactObject(result.value?.status ?? null, effectiveSecrets)
    return {
      sessionId: String(sessionId),
      sandboxId: typeof status?.sandboxId === 'string' && status.sandboxId.length > 0 ? status.sandboxId : null,
      status,
      prewarmDurationMs: Math.round(performance.now() - startedAt),
    }
  } finally {
    clearTimeout(timer)
    await client.detach().catch(() => {})
  }
}

// ---------------------------------------------------------------------------
// `.v4.jsonl.zstd` Trace decompression & auditing
// ---------------------------------------------------------------------------

function decompressZstdJsonl(filePath) {
  const stdout = execFileSync('zstd', ['-dc', filePath], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const events = []
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // Ignore incomplete trailing lines if any.
    }
  }
  return { rawText: stdout, events }
}

function findSessionTraceFiles({ sessionsDir, mainSessionId, sessionIds = [], startedAtMs }) {
  const rootIds = new Set(
    [mainSessionId, ...(Array.isArray(sessionIds) ? sessionIds : [])]
      .filter(id => typeof id === 'string' && id.trim().length > 0)
      .map(id => id.trim()),
  )
  if (!sessionsDir || !existsSync(sessionsDir) || rootIds.size === 0) return []

  const workspaceDirs = []
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) workspaceDirs.push(join(sessionsDir, entry.name))
  }

  const matchedWorkspaceDirs = new Set()
  const candidateFiles = new Set()

  for (const wsDir of workspaceDirs) {
    let sessionDirs
    try {
      sessionDirs = readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sDir of sessionDirs) {
      if (!sDir.isDirectory()) continue
      const tracePath = join(wsDir, sDir.name, 'session.v4.jsonl.zstd')
      if (!existsSync(tracePath)) continue
      if (rootIds.has(sDir.name)) {
        matchedWorkspaceDirs.add(wsDir)
        candidateFiles.add(tracePath)
        continue
      }
      if (typeof startedAtMs === 'number' && startedAtMs > 0) {
        try {
          const stats = statSync(tracePath)
          if (stats.mtimeMs >= startedAtMs - 10_000) {
            candidateFiles.add(tracePath)
          }
        } catch {
          // Ignore transient stat failures.
        }
      }
    }
  }

  for (const wsDir of matchedWorkspaceDirs) {
    try {
      for (const sDir of readdirSync(wsDir, { withFileTypes: true })) {
        if (!sDir.isDirectory()) continue
        const tracePath = join(wsDir, sDir.name, 'session.v4.jsonl.zstd')
        if (existsSync(tracePath)) candidateFiles.add(tracePath)
      }
    } catch {
      // Ignore read errors.
    }
  }

  const parsedSessions = []
  for (const tracePath of candidateFiles) {
    try {
      const { rawText, events } = decompressZstdJsonl(tracePath)
      const header = events.find(ev => ev?.type === 'session') ?? null
      const descriptor = events.find(ev => ev?.type === 'subagent/descriptor')?.data ?? null
      parsedSessions.push({
        tracePath,
        id: header?.id ?? null,
        parentSession: header?.parentSession ?? null,
        isRoot: Boolean(header?.id && rootIds.has(header.id)),
        header,
        descriptor,
        rawText,
        events,
      })
    } catch {
      // Ignore unreadable/corrupt trace files.
    }
  }

  const matchedIds = new Set(rootIds)
  let grew = true
  while (grew) {
    grew = false
    for (const session of parsedSessions) {
      if (session.id && session.parentSession && matchedIds.has(session.parentSession) && !matchedIds.has(session.id)) {
        matchedIds.add(session.id)
        grew = true
      }
    }
  }

  return parsedSessions
    .filter(session => session.id !== null && matchedIds.has(session.id))
    .sort((a, b) => {
      if (a.isRoot !== b.isRoot) return a.isRoot ? -1 : 1
      return (a.header?.createdAt ?? 0) - (b.header?.createdAt ?? 0)
    })
}

function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block)
    } else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') parts.push(block.text)
      else if (typeof block.content === 'string') parts.push(block.content)
    }
  }
  return parts.join('\n')
}

function parseJsonObjectSafe(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function analyzeSingleSessionTrace(session) {
  const callsById = new Map()
  const toolExecutions = []
  const assistantTexts = []

  for (const ev of session.events) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'tool/call') {
      const data = ev.data ?? {}
      const callId = data.callId ?? data.id ?? `seq-${String(ev.seq)}`
      const name = typeof data.name === 'string' ? data.name : 'unknown'
      const record = {
        callId,
        name,
        seq: ev.seq ?? null,
        time: typeof ev.time === 'number' ? ev.time : null,
        argumentsRaw: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}),
        argumentsParsed: parseJsonObjectSafe(data.arguments) ?? {},
        resultSeen: false,
        isError: false,
        outputText: '',
      }
      callsById.set(callId, record)
      toolExecutions.push(record)
    } else if (ev.type === 'tool/result') {
      const data = ev.data ?? {}
      const message = data.message ?? {}
      const callId = message.toolCallId ?? message.source?.callId ?? data.callId ?? null
      const outputParts = []
      const bodyText = extractMessageText(message.content)
      if (bodyText) outputParts.push(bodyText)
      if (data.error) {
        const errText = typeof data.error === 'string'
          ? data.error
          : [data.error.name, data.error.code, data.error.message].filter(Boolean).join(': ')
        if (errText && !bodyText.includes(errText)) outputParts.push(errText)
      }
      const outputText = outputParts.join('\n')
      const isError = Boolean(data.isError || message.isError || data.error)
      let record = callId !== null ? callsById.get(callId) : undefined
      if (!record) {
        record = {
          callId: callId ?? `result-seq-${String(ev.seq)}`,
          name: 'unknown',
          seq: ev.seq ?? null,
          time: typeof ev.time === 'number' ? ev.time : null,
          argumentsRaw: '',
          argumentsParsed: {},
          resultSeen: true,
          isError,
          outputText,
        }
        toolExecutions.push(record)
      } else {
        record.resultSeen = true
        record.isError = isError
        record.outputText = outputText
      }
    } else if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content
      if (Array.isArray(content)) {
        const textOnly = content
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join('\n')
        if (textOnly) assistantTexts.push(textOnly)
      }
    }
  }

  return {
    sessionId: session.id,
    parentSession: session.parentSession,
    role: session.parentSession && !session.isRoot ? 'subagent' : 'main',
    label: session.descriptor?.label ?? null,
    tracePath: session.tracePath,
    eventCount: session.events.length,
    events: session.events,
    toolExecutions,
    assistantText: assistantTexts.join('\n'),
    rawText: session.rawText,
  }
}

/**
 * Decompress and audit main + descendant subagent `.v4.jsonl.zstd` traces for
 * tool inventory, transfer/conflict/branch activity, subagent isolation,
 * 7-dimension telemetry (tokens/cache/cost/latency/per-tool/subagents), and secret leaks.
 */
export function auditSessionTraces({
  sessionsDir = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions'),
  mainSessionId,
  sessionIds = [],
  startedAtMs = 0,
  devDurationMs = 0,
  pricing = {},
  secrets = [],
} = {}) {
  const effectiveSecrets = collectSecrets(undefined, secrets)
  const matched = findSessionTraceFiles({ sessionsDir, mainSessionId, sessionIds, startedAtMs })
  const analyzed = matched.map(analyzeSingleSessionTrace)
  const telemetry = extractSessionTelemetry(analyzed, { devDurationMs, pricing })

  const toolCounts = {}
  let totalToolCalls = 0
  let toolErrorCount = 0
  let sandboxImportCalls = 0
  let sandboxExportCalls = 0
  let conflictDenials = 0
  let subagentForbiddenToolSuccessCount = 0
  const branchCalls = {}
  const sandboxImportEvents = []
  const sandboxExportEvents = []
  const conflictDenialEvents = []
  const branchEvents = []
  const subagentBranchSet = new Set()
  const subagentSessions = []
  const secretLeaks = []

  const scanBranches = text => {
    if (typeof text !== 'string' || text.length === 0) return
    for (const match of text.matchAll(SUBAGENT_BRANCH_RE)) {
      subagentBranchSet.add(match[0])
    }
  }

  for (const session of analyzed) {
    // Secret leak check across raw decompressed trace (never record raw secret value!)
    for (const secret of effectiveSecrets) {
      if (secret.length >= 6 && session.rawText.includes(secret)) {
        secretLeaks.push({
          sessionId: session.sessionId,
          role: session.role,
          kind: 'matched-configured-secret',
          secretLength: secret.length,
        })
      }
    }

    scanBranches(session.assistantText)

    const sessionToolCounts = {}
    const forbiddenToolCalls = []

    for (const exec of session.toolExecutions) {
      toolCounts[exec.name] = (toolCounts[exec.name] ?? 0) + 1
      sessionToolCounts[exec.name] = (sessionToolCounts[exec.name] ?? 0) + 1
      totalToolCalls += 1
      if (exec.isError) toolErrorCount += 1

      const parsedOutput = parseJsonObjectSafe(exec.outputText)
      const redactedArgs = redactObject(exec.argumentsParsed, effectiveSecrets)
      const redactedOut = redactText(exec.outputText.slice(0, 1200), effectiveSecrets)

      scanBranches(exec.argumentsRaw)
      scanBranches(exec.outputText)
      if (parsedOutput) {
        if (Array.isArray(parsedOutput.branches)) {
          for (const b of parsedOutput.branches) {
            if (typeof b?.name === 'string' && b.name.startsWith('subagent-')) {
              subagentBranchSet.add(b.name)
            }
          }
        }
        if (typeof parsedOutput.currentBranch === 'string' && parsedOutput.currentBranch.startsWith('subagent-')) {
          subagentBranchSet.add(parsedOutput.currentBranch)
        }
        if (typeof parsedOutput.branch === 'string' && parsedOutput.branch.startsWith('subagent-')) {
          subagentBranchSet.add(parsedOutput.branch)
        }
      }

      if (session.role === 'subagent' && SUBAGENT_FORBIDDEN_TOOLS.has(exec.name)) {
        const succeeded = !exec.isError
        if (succeeded) subagentForbiddenToolSuccessCount += 1
        forbiddenToolCalls.push({
          name: exec.name,
          callId: exec.callId,
          isError: exec.isError,
          succeeded,
          outputExcerpt: redactedOut.slice(0, 300),
        })
      }

      if (exec.name === 'sandbox_import') {
        const importedFilesVal = typeof parsedOutput?.importedFiles === 'number'
          ? parsedOutput.importedFiles
          : typeof parsedOutput?.fileCount === 'number'
            ? parsedOutput.fileCount
            : null
        sandboxImportCalls += 1
        sandboxImportEvents.push({
          sessionId: session.sessionId,
          role: session.role,
          callId: exec.callId,
          argumentsParsed: redactedArgs,
          isError: exec.isError,
          unchangedCount: typeof parsedOutput?.unchangedCount === 'number' ? parsedOutput.unchangedCount : null,
          conflictCount: typeof parsedOutput?.conflictCount === 'number' ? parsedOutput.conflictCount : null,
          excludedSecretsCount: typeof parsedOutput?.excludedSecretsCount === 'number' ? parsedOutput.excludedSecretsCount : null,
          importedFiles: importedFilesVal,
          outputExcerpt: redactedOut,
        })
      } else if (exec.name === 'sandbox_export') {
        const appliedFilesVal = Array.isArray(parsedOutput?.appliedFiles)
          ? parsedOutput.appliedFiles
          : Array.isArray(parsedOutput?.applied)
            ? parsedOutput.applied
            : null
        const deletedFilesVal = Array.isArray(parsedOutput?.deletedFiles)
          ? parsedOutput.deletedFiles
          : Array.isArray(parsedOutput?.deleted)
            ? parsedOutput.deleted
            : null
        const skippedFilesVal = Array.isArray(parsedOutput?.skippedFiles)
          ? parsedOutput.skippedFiles
          : Array.isArray(parsedOutput?.skipped)
            ? parsedOutput.skipped
            : null
        sandboxExportCalls += 1
        sandboxExportEvents.push({
          sessionId: session.sessionId,
          role: session.role,
          callId: exec.callId,
          argumentsParsed: redactedArgs,
          branch: typeof redactedArgs?.branch === 'string' ? redactedArgs.branch : (typeof parsedOutput?.branch === 'string' ? parsedOutput.branch : null),
          isError: exec.isError,
          conflictCount: typeof parsedOutput?.conflictCount === 'number' ? parsedOutput.conflictCount : null,
          appliedFiles: appliedFilesVal,
          deletedFiles: deletedFilesVal,
          skippedFiles: skippedFilesVal,
          outputExcerpt: redactedOut,
        })
      } else if (BRANCH_TOOL_RE.test(exec.name)) {
        branchCalls[exec.name] = (branchCalls[exec.name] ?? 0) + 1
        branchEvents.push({
          sessionId: session.sessionId,
          role: session.role,
          callId: exec.callId,
          name: exec.name,
          argumentsParsed: redactedArgs,
          isError: exec.isError,
          outputExcerpt: redactedOut,
        })
      }

      const isConflictEligibleTool = exec.name === 'sandbox_import'
        || exec.name === 'sandbox_export'
        || BRANCH_TOOL_RE.test(exec.name)
      if (
        isConflictEligibleTool
        && (
          CONFLICT_SIGNAL_RE.test(exec.outputText)
          || (typeof parsedOutput?.conflictCount === 'number' && parsedOutput.conflictCount > 0)
        )
      ) {
        conflictDenials += 1
        conflictDenialEvents.push({
          sessionId: session.sessionId,
          role: session.role,
          tool: exec.name,
          callId: exec.callId,
          isError: exec.isError,
          outputExcerpt: redactedOut,
        })
      }
    }

    if (session.role === 'subagent') {
      subagentSessions.push({
        sessionId: session.sessionId,
        parentSession: session.parentSession,
        label: session.label,
        toolCounts: sessionToolCounts,
        forbiddenToolCalls,
      })
    }
  }

  return {
    traceCount: analyzed.length,
    toolCounts,
    totalToolCalls,
    toolErrorCount,
    sandboxImportCalls,
    sandboxExportCalls,
    conflictDenials,
    branchCalls,
    subagentBranches: [...subagentBranchSet].sort(),
    subagentForbiddenToolSuccessCount,
    subagentSessions,
    sandboxImportEvents,
    sandboxExportEvents,
    conflictDenialEvents,
    branchEvents,
    secretLeakDetected: secretLeaks.length > 0,
    secretLeaks,
    telemetry,
    sessions: analyzed.map(s => ({
      sessionId: s.sessionId,
      parentSession: s.parentSession,
      role: s.role,
      label: s.label,
      eventCount: s.eventCount,
    })),
  }
}
