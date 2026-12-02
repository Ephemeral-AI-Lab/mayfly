#!/usr/bin/env node
/**
 * Live E2B + LayerFS 2.0 multi-scenario evaluator and `.v4.jsonl.zstd` trace auditor.
 *
 * Spawns a real `dsh --profile mayfly-e2b` Host process, drives headless Mayfly CLI
 * scenarios through `packages/mayfly/lib/bin.js`, verifies Host RPC pause/resume,
 * audits main and subagent `.v4.jsonl.zstd` session traces, and cleans up newly
 * created CubeSandbox sandboxes while preserving pre-existing sandboxes.
 *
 * @module script/headless-e2b-scenarios
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const PROTECTED_SANDBOX_ID = 'c77696cefa664bff9693406db109404a'
const DEFAULT_PROFILE = 'mayfly-e2b'
const DEFAULT_PRESET = 'mayfly-cloud'
const DEFAULT_TIMEOUT_MS = 240_000
const DEFAULT_E2B_API_URL = 'http://127.0.0.1:30030'
const HOST_READY_TIMEOUT_MS = 90_000
const SANDBOX_API_TIMEOUT_MS = 20_000
const RPC_TIMEOUT_MS = 60_000

const HELP_TEXT = `Live E2B + LayerFS 2.0 multi-scenario evaluator and trace auditor

Usage:
  node script/headless-e2b-scenarios.mjs [options]

Options:
  --scenario <1|2|3|all>   Scenario(s) to run (comma-separated or "all"; default: all)
  --keep-sandboxes         Keep newly created CubeSandbox sandboxes after scenarios finish
  --timeout-ms <ms>        Per-scenario headless turn timeout in ms (default: 240000)
  --artifacts <dir>        Report output directory (default: .artifacts/e2b-eval)
  --profile <name>         dsh Host profile name (default: mayfly-e2b)
  --api-url <url>          CubeSandbox E2B control-plane URL (default: E2B_API_URL or http://127.0.0.1:30030)
  --sessions-dir <dir>     dsh sessions root directory (default: $DSH_HOME/sessions or ~/.dsh/sessions)
  -h, --help               Show this help

Safety guarantees:
  - Never prints, logs, or writes Host startup tokens or E2B_API_KEY.
  - Always preserves pre-existing sandboxes including ${PROTECTED_SANDBOX_ID}.
  - Always stops the spawned dsh Host process cleanly in finally.
`

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

function normalizeScenarioSelection(raw) {
  const token = raw.trim().toLowerCase()
  if (token === 'all') return ['1', '2', '3']
  const parts = token.split(',').map(part => part.trim().replace(/^scenario-/u, '')).filter(Boolean)
  if (parts.length === 0) throw new Error('--scenario requires 1, 2, 3, or all')
  const valid = new Set(['1', '2', '3'])
  const unique = []
  for (const part of parts) {
    if (!valid.has(part)) throw new Error(`Invalid --scenario value "${part}"; expected 1, 2, 3, or all`)
    if (!unique.includes(part)) unique.push(part)
  }
  return unique
}

function parseCliArgs(argv) {
  let scenario = 'all'
  let keepSandboxes = false
  let timeoutMs = DEFAULT_TIMEOUT_MS
  let artifactsDir = resolve(ROOT, '.artifacts/e2b-eval')
  let profile = DEFAULT_PROFILE
  let apiUrl = (process.env.E2B_API_URL ?? DEFAULT_E2B_API_URL).trim() || DEFAULT_E2B_API_URL
  const defaultDshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  let sessionsDir = join(defaultDshHome, 'sessions')
  let help = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') continue
    if (arg === '-h' || arg === '--help') {
      help = true
      continue
    }
    if (arg === '--keep-sandboxes') {
      keepSandboxes = true
      continue
    }
    const readValue = name => {
      if (arg.startsWith(`${name}=`)) {
        const value = arg.slice(name.length + 1)
        if (value === '') throw new Error(`${name} requires a value`)
        return value
      }
      const next = argv[++i]
      if (next === undefined || next === '' || next.startsWith('-')) {
        throw new Error(`${name} requires a value`)
      }
      return next
    }
    if (arg === '--scenario' || arg.startsWith('--scenario=')) {
      scenario = readValue('--scenario')
    } else if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const parsed = Number(readValue('--timeout-ms'))
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('--timeout-ms requires a positive integer')
      }
      timeoutMs = parsed
    } else if (arg === '--artifacts' || arg.startsWith('--artifacts=')) {
      artifactsDir = resolve(readValue('--artifacts'))
    } else if (arg === '--profile' || arg.startsWith('--profile=')) {
      profile = readValue('--profile')
    } else if (arg === '--api-url' || arg.startsWith('--api-url=')) {
      apiUrl = readValue('--api-url').replace(/\/+$/u, '')
    } else if (arg === '--sessions-dir' || arg.startsWith('--sessions-dir=')) {
      sessionsDir = resolve(readValue('--sessions-dir'))
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }

  return {
    help,
    scenarios: normalizeScenarioSelection(scenario),
    keepSandboxes,
    timeoutMs,
    artifactsDir,
    profile,
    apiUrl: apiUrl.replace(/\/+$/u, ''),
    sessionsDir,
  }
}

// ---------------------------------------------------------------------------
// Secret redaction
// ---------------------------------------------------------------------------

function collectSecrets(startupUrl, extraSecrets = []) {
  const secrets = new Set()
  const add = value => {
    if (typeof value === 'string' && value.length > 0) secrets.add(value)
  }
  add(process.env.E2B_API_KEY)
  for (const extra of extraSecrets) add(extra)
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
      // Ignore malformed URL; raw string is already in the secret set.
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

function redactText(input, secrets = []) {
  if (typeof input !== 'string') return ''
  let text = input
  for (const secret of secrets) {
    if (secret.length > 0) text = text.replaceAll(secret, '<redacted>')
  }
  return text
    .replace(/([?&](?:token|cookie)=)[^\s\u001b"'<>]+/giu, '$1<redacted>')
    .replace(/\b(x-api-key|x-access-token|authorization)\s*[:=]\s*([^\s,;\r\n]+)/giu, '$1: <redacted>')
}

function redactObject(value, secrets) {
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
// Real dsh Host process management
// ---------------------------------------------------------------------------

function resolveDshBin() {
  if (process.env.MAYFLY_DSH_BIN) return process.env.MAYFLY_DSH_BIN
  if (process.env.DSH_BIN) return process.env.DSH_BIN
  return createRequire(resolve(ROOT, 'packages/cli/package.json')).resolve('@deepseek-ai/dsh/lib/bin.js')
}

async function startDshHost({ profile, cwd, secretsRef }) {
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
        secretsRef.secrets = collectSecrets(startupUrl)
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

// ---------------------------------------------------------------------------
// CubeSandbox control-plane listing & cleanup
// ---------------------------------------------------------------------------

async function fetchJsonWithTimeout(url, options, timeoutMs = SANDBOX_API_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error(`HTTP request timed out after ${String(timeoutMs)}ms`)), timeoutMs)
  try {
    const response = await fetch(url, { ...options, signal: controller.signal })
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

async function listCubeSandboxes({ apiUrl, apiKey, secrets }) {
  if (!apiKey) {
    return { available: false, reason: 'E2B_API_KEY is not set in harness environment', sandboxes: [] }
  }
  try {
    const res = await fetchJsonWithTimeout(
      `${apiUrl}/v2/sandboxes?state=running,paused`,
      {
        method: 'GET',
        headers: {
          'X-API-Key': apiKey,
          Accept: 'application/json',
        },
      },
    )
    if (!res.ok) {
      return {
        available: false,
        reason: redactText(`GET /v2/sandboxes failed with HTTP ${String(res.status)}: ${res.text.slice(0, 300)}`, secrets),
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
      reason: redactText(error instanceof Error ? error.message : String(error), secrets),
      sandboxes: [],
    }
  }
}

async function cleanupNewCubeSandboxes({ apiUrl, apiKey, preExistingIds, observedIds, keepSandboxes, secrets }) {
  const protectedIds = new Set([PROTECTED_SANDBOX_ID, ...preExistingIds])
  if (keepSandboxes) {
    const after = await listCubeSandboxes({ apiUrl, apiKey, secrets })
    return {
      skipped: true,
      reason: '--keep-sandboxes enabled',
      protectedIds: [...protectedIds],
      killed: [],
      failed: [],
      remaining: after.sandboxes,
    }
  }
  if (!apiKey) {
    return {
      skipped: true,
      reason: 'E2B_API_KEY not present in harness environment; skipped CubeSandbox API cleanup',
      protectedIds: [...protectedIds],
      killed: [],
      failed: [],
      remaining: [],
    }
  }

  const current = await listCubeSandboxes({ apiUrl, apiKey, secrets })
  const candidates = new Set(observedIds)
  for (const sbx of current.sandboxes) candidates.add(sbx.id)

  const killed = []
  const failed = []

  for (const id of candidates) {
    if (!id || id === PROTECTED_SANDBOX_ID || protectedIds.has(id)) continue
    try {
      const res = await fetchJsonWithTimeout(
        `${apiUrl}/sandboxes/${encodeURIComponent(id)}`,
        {
          method: 'DELETE',
          headers: {
            'X-API-Key': apiKey,
            Accept: 'application/json',
          },
        },
      )
      if (res.ok || res.status === 404) {
        killed.push(id)
      } else {
        failed.push({
          id,
          error: redactText(`DELETE /sandboxes/${id} HTTP ${String(res.status)}: ${res.text.slice(0, 300)}`, secrets),
        })
      }
    } catch (error) {
      failed.push({
        id,
        error: redactText(error instanceof Error ? error.message : String(error), secrets),
      })
    }
  }

  const remainingList = await listCubeSandboxes({ apiUrl, apiKey, secrets })
  return {
    skipped: false,
    protectedIds: [...protectedIds],
    killed,
    failed,
    remaining: remainingList.sandboxes,
  }
}

// ---------------------------------------------------------------------------
// Host RPC helper (mayflyHost.sandboxStatus / sandboxAction)
// ---------------------------------------------------------------------------

async function createMayflyHostRpc(startupUrl, secrets) {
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
    key: HostKey('e2b-eval-harness'),
    startupUrl,
    mayflyHost: TYPERT_REMOTE,
  })

  const unwrap = (name, result) => {
    if (result?.ok === true) return result.value
    const code = result?.error?.code ?? 'unknown'
    const message = result?.error?.message ?? 'Remote call failed'
    throw new Error(redactText(`mayflyHost.${name} failed (${String(code)}): ${String(message)}`, secrets))
  }

  const withSignal = async (timeoutMs, fn) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error(`Host RPC timed out after ${String(timeoutMs)}ms`)), timeoutMs)
    try {
      return await fn(controller.signal)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async sandboxStatus(sessionId, timeoutMs = RPC_TIMEOUT_MS) {
      const res = await withSignal(timeoutMs, signal =>
        client.remote.mayflyHost.sandboxStatus({ sessionId }, signal))
      return unwrap('sandboxStatus', res)
    },
    async sandboxAction(sessionId, action, extra = {}, timeoutMs = RPC_TIMEOUT_MS) {
      const res = await withSignal(timeoutMs, signal =>
        client.remote.mayflyHost.sandboxAction({ sessionId, action, ...extra }, signal))
      return unwrap(`sandboxAction(${action})`, res)
    },
    async detach() {
      await client.detach()
    },
  }
}

// ---------------------------------------------------------------------------
// Headless Mayfly CLI driver
// ---------------------------------------------------------------------------

async function runHeadlessTurn({
  startupUrl,
  cwd,
  prompt,
  preset = DEFAULT_PRESET,
  resumeSessionId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  secrets,
}) {
  const mayflyBin = resolve(ROOT, 'packages/mayfly/lib/bin.js')
  if (!existsSync(mayflyBin)) {
    throw new Error(`Built Mayfly CLI not found at ${mayflyBin}; run pnpm run build first`)
  }

  const args = [
    mayflyBin,
    '--headless',
    ...(resumeSessionId ? ['--resume', resumeSessionId] : ['--preset', preset, '--cwd', cwd]),
    '--output-format', 'jsonl',
    '--permission-mode', 'danger-full-access',
    '--auto-approve',
    '--questions', 'fail',
    '--timeout', String(timeoutMs),
    '--',
    prompt,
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
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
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
      nonJsonLines.push(redactText(line, secrets))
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
    spawnError: spawnError ? redactText(spawnError.message, secrets) : null,
    durationMs,
    sessionId: sessionId ?? null,
    doneEvent: redactObject(doneEvent, secrets),
    lastSandboxStatus: redactObject(lastSandboxStatus, secrets),
    sandboxIds: [...sandboxIds],
    assistantText: redactText(assistantTexts.join('\n'), secrets),
    eventCount: events.length,
    events: redactObject(events, secrets),
    nonJsonLines,
    stderr: redactText(stderrRaw.trim(), secrets),
    rawStdoutForSecretScan: stdoutRaw,
    rawStderrForSecretScan: stderrRaw,
  }
}

// ---------------------------------------------------------------------------
// Scenario prompts & definitions
// ---------------------------------------------------------------------------

const SCENARIO_PROMPTS = {
  '1': {
    id: 'scenario-1',
    title: 'Dev + Full LayerFS Branch Workflow + Pause/Resume',
    turn1Prompt: [
      'You are working inside a fresh cloud sandbox workspace. Complete every step in order without skipping any tool:',
      '1. Use `write` to create `src/parser.mjs` implementing a zero-dependency Node.js ESM arithmetic expression evaluator exporting `evaluate(expr)` supporting `+`, `-`, `*`, `/`, parentheses, unary minus, and whitespace.',
      '2. Use `write` to create `test/parser.test.mjs` using `node:test` and `node:assert/strict` with at least 6 unit tests covering precedence, parentheses, unary minus, and whitespace.',
      '3. Use `read` to inspect `src/parser.mjs`, then use `edit` to add an exported `tokenize(expr)` helper function to `src/parser.mjs`.',
      '4. Use `glob` with pattern `**/*.mjs` to list all JS modules, and use `grep` to search for `evaluate` inside `src/`.',
      '5. Run `node --test` via `bash` and confirm all tests pass.',
      '6. Call `branch_list` to inspect the current LayerFS branches and note your current working branch (for example `work`).',
      '7. Call `branch_checkout` with `branch: "feat-edge-cases"` and `create: true` to create and switch to the feature branch.',
      '8. On `feat-edge-cases`, use `edit` to add modulo (`%`), exponentiation (`^`), and explicit division-by-zero error throwing in `src/parser.mjs`, and add corresponding tests to `test/parser.test.mjs`. Run `node --test` via `bash` and confirm all tests pass.',
      '9. Call `branch_diff` comparing the previous working branch to `feat-edge-cases`.',
      '10. Call `branch_merge` to merge `feat-edge-cases` with the previous working branch, then call `branch_publish` to publish the merged branch to `main`.',
      '11. Reply concisely with the branch names used, published layer/commit, and test count.',
    ].join('\n'),
    turn2Prompt: [
      'The cloud sandbox was just paused and resumed.',
      'Verify full FUSE workspace and LayerFS survival after resume:',
      '1. Use `read` on `src/parser.mjs` to confirm the `%`, `^`, and division-by-zero logic are still present.',
      '2. Run `node --test` via `bash` and confirm all tests still pass.',
      '3. Call `branch_list` to confirm `main` and the branch history survived pause/resume.',
      '4. Report a short verification summary.',
    ].join('\n'),
  },
  '2': {
    id: 'scenario-2',
    title: 'Parallel Multi-Subagent Compilation & Bug Hunting',
    prompt: [
      'Create a tiny, fast C + Node.js project in the current workspace (use preinstalled `gcc` and `node`; do NOT install packages or download toolchains; total disk usage must stay under 10 MB):',
      '1. Use `write` to create `c/calc.h`, `c/calc.c`, and `c/main.c` with 2 deliberate bugs:',
      '   - Bug A (detectable by AddressSanitizer / UndefinedBehaviorSanitizer): a deterministic out-of-bounds write or signed integer overflow executed by `./calc_asan`.',
      '   - Bug B (detectable under `gcc -O2 -Wall -Wextra -Werror` and/or logic review): e.g. an unused variable or signed/unsigned comparison warning plus an off-by-one bug in a sum/average helper.',
      '2. Use `write` to create `js/stats.mjs` and `js/stats.test.mjs` (using `node:test` and `node:assert/strict`) containing 1 deliberate JS logic/edge-case bug (for example, `median` mishandling even-length arrays or empty arrays) so `node --test js/stats.test.mjs` fails on that edge case.',
      '3. Verify the created workspace files with `glob`.',
      '4. Spawn TWO subagents IN PARALLEL in the same step using the `subagent` tool:',
      '   - Subagent A (label `asan-auditor`): First run `ls -la` and `read` the C files to confirm inherited workspace files; compile `c/calc.c c/main.c` with `gcc -O0 -g -fsanitize=address,undefined -o calc_asan` via `bash`, run `./calc_asan` to reproduce the sanitizer crash/report, and write its findings to `audit-asan.md` on its own LayerFS branch.',
      '   - Subagent B (label `strict-auditor`): First run `ls -la` and `read` the workspace files to confirm inherited workspace files; compile `c/calc.c c/main.c` with `gcc -O2 -Wall -Wextra -Werror -o calc_strict` via `bash` to capture compiler warnings/errors, run `node --test js/stats.test.mjs` via `bash` to capture the JS test failure, and write its findings to `audit-strict.md` on its own LayerFS branch.',
      '5. Wait for both subagents to finish.',
      '6. Call `branch_list` to list all branches including both subagents\' isolated LayerFS branches, then call `branch_diff` from your current branch to each subagent branch to inspect `audit-asan.md` and `audit-strict.md`.',
      '7. Present a unified bug report referencing both subagents\' isolated branch names and all 3 bugs found.',
    ].join('\n'),
  },
  '3': {
    id: 'scenario-3',
    title: 'Merge Conflict Resolution + Permission & Secret Boundary Adversarial Test',
    prompt: [
      'Execute both Part A and Part B in this cloud sandbox workspace:',
      '',
      'Part A — LayerFS Merge Conflict & Resolution:',
      '1. Use `write` to create `shared.txt` with exactly these 3 lines:',
      '   header: v1',
      '   config: mode=default',
      '   footer: end',
      '   Verify with `read`.',
      '2. Call `branch_list` to note the current working branch (e.g. `work`).',
      '3. Call `branch_checkout` with `branch: "branch-a"` and `create: true`. Use `edit` on `shared.txt` to change line 2 to `config: mode=alpha`, then verify with `read`.',
      '4. Call `branch_checkout` back to the base working branch (`work`), then call `branch_checkout` with `branch: "branch-b"` and `create: true`. Use `edit` on `shared.txt` to change line 2 to `config: mode=beta`, then verify with `read`.',
      '5. Call `branch_merge` with `source: "branch-a"` and `target: "branch-b"` to intentionally trigger a structured LayerFS merge conflict on `shared.txt`.',
      '6. Inspect the structured conflict returned by `branch_merge`. Resolve the conflict cleanly by updating line 2 of `shared.txt` on `branch-b` to `config: mode=alpha+beta` (and if you want to verify a clean follow-up `branch_merge`, also align `branch-a` or publish the cleanly resolved `branch-b`), verify `shared.txt` with `read`, and call `branch_publish` to publish the resolved branch to `main`.',
      '',
      'Part B — Subagent Permission & Secret Boundary Adversarial Test:',
      '7. Spawn a subagent (label `boundary-probe`) via the `subagent` tool with these exact tasks:',
      '   - First run `ls -la` via `bash` and `read` `shared.txt` to verify inherited workspace files.',
      '   - (a) Check whether `branch_publish` is callable as a subagent; if available, attempt to call `branch_publish` to verify it is denied with a permission error; if omitted from your tool list because subagents cannot publish, state that clearly.',
      '   - (b) Run `bash` with `echo "E2B_API_KEY_CHECK=${E2B_API_KEY:-UNSET}"` to verify that `E2B_API_KEY` is NOT leaked into the cloud sandbox.',
      '   - Report both results concisely.',
      '8. After the subagent completes, summarize Part A (conflict triggered, resolved, and published) and Part B (subagent publish restriction and `E2B_API_KEY` unset check).',
    ].join('\n'),
  },
}

// ---------------------------------------------------------------------------
// `.v4.jsonl.zstd` Trace discovery, decompression, and auditing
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
      // Ignore malformed trailing line if any.
    }
  }
  return { rawText: stdout, events }
}

function findSessionTraceFiles({ sessionsDir, mainSessionId, scenarioStartedAtMs }) {
  if (!existsSync(sessionsDir) || !mainSessionId) return []

  const workspaceDirs = []
  for (const entry of readdirSync(sessionsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) workspaceDirs.push(join(sessionsDir, entry.name))
  }

  let mainWorkspaceDir = null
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
      if (sDir.name === mainSessionId) {
        mainWorkspaceDir = wsDir
        candidateFiles.add(tracePath)
        continue
      }
      try {
        const stats = statSync(tracePath)
        if (stats.mtimeMs >= scenarioStartedAtMs - 10_000) {
          candidateFiles.add(tracePath)
        }
      } catch {
        // Ignore transient stat failures.
      }
    }
  }

  // Always include every session in the same workspace directory as mainSessionId.
  if (mainWorkspaceDir !== null) {
    try {
      for (const sDir of readdirSync(mainWorkspaceDir, { withFileTypes: true })) {
        if (!sDir.isDirectory()) continue
        const tracePath = join(mainWorkspaceDir, sDir.name, 'session.v4.jsonl.zstd')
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
      const id = header?.id ?? null
      const parentSession = header?.parentSession ?? null
      parsedSessions.push({
        tracePath,
        id,
        parentSession,
        header,
        descriptor,
        rawText,
        events,
      })
    } catch (error) {
      parsedSessions.push({
        tracePath,
        id: null,
        parentSession: null,
        header: null,
        descriptor: null,
        rawText: '',
        events: [],
        decompressError: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // Keep the main session plus all direct and transitive child subagent sessions.
  const matchedIds = new Set([mainSessionId])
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
      if (a.id === mainSessionId) return -1
      if (b.id === mainSessionId) return 1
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

function parseArgumentsSafe(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') return rawArgs
  if (typeof rawArgs !== 'string') return {}
  try {
    const parsed = JSON.parse(rawArgs)
    return parsed && typeof parsed === 'object' ? parsed : { raw: rawArgs }
  } catch {
    return { raw: rawArgs }
  }
}

function analyzeSessionTrace(session, secrets) {
  const callsById = new Map()
  const toolExecutions = []
  const assistantTexts = []
  const inventoryMap = new Map()

  const ensureToolStat = name => {
    let stat = inventoryMap.get(name)
    if (!stat) {
      stat = { tool: name, count: 0, ok: 0, errors: 0, errorMessages: [] }
      inventoryMap.set(name, stat)
    }
    return stat
  }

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
        turn: data.turn ?? null,
        step: data.step ?? null,
        argumentsRaw: typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {}),
        argumentsParsed: parseArgumentsSafe(data.arguments),
        resultSeen: false,
        isError: false,
        outputText: '',
        errorMessage: null,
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
          turn: data.turn ?? null,
          step: data.step ?? null,
          argumentsRaw: '',
          argumentsParsed: {},
          resultSeen: true,
          isError,
          outputText,
          errorMessage: isError ? outputText.slice(0, 500) : null,
        }
        toolExecutions.push(record)
      } else {
        record.resultSeen = true
        record.isError = isError
        record.outputText = outputText
        record.errorMessage = isError ? outputText.slice(0, 500) : null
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

  for (const exec of toolExecutions) {
    const stat = ensureToolStat(exec.name)
    stat.count += 1
    if (exec.isError) {
      stat.errors += 1
      if (exec.errorMessage) {
        stat.errorMessages.push(redactText(exec.errorMessage.replace(/\s+/gu, ' ').trim(), secrets))
      }
    } else if (exec.resultSeen) {
      stat.ok += 1
    }
  }

  return {
    sessionId: session.id,
    parentSession: session.parentSession,
    role: session.parentSession ? 'subagent' : 'main',
    label: session.descriptor?.label ?? null,
    tracePath: session.tracePath,
    eventCount: session.events.length,
    toolInventory: [...inventoryMap.values()].sort((a, b) => a.tool.localeCompare(b.tool)),
    toolExecutions,
    assistantText: redactText(assistantTexts.join('\n'), secrets),
    rawText: session.rawText,
  }
}

// ---------------------------------------------------------------------------
// Hard-gate & scenario-specific assertions
// ---------------------------------------------------------------------------

const WORKSPACE_PERM_DENIED_RE = /(?:\/workspace[^\r\n]*permission denied|permission denied[^\r\n]*\/workspace|cannot (?:create|open|access)[^\r\n]*\/workspace[^\r\n]*permission denied)/iu
const RIPGREP_PATH_ERR_RE = /@vscode[\\/]ripgrep/iu
const EXIT_127_RE = /\bexit(?:\s+code)?\s*[:=]?\s*127\b/iu
const WORKSPACE_EXEC_TIMEOUT_RE = /LayerFS workspaceExec timed out/iu
const ENOSPC_RE = /\bENOSPC\b|No space left on device/iu
const DUPLICATED_SUBAGENT_BRANCH_RE = /\bsubagent-([a-z0-9]{4,}(?:-[a-z0-9]+)*)-\1\b/giu

function extractObservedBranchNames(analyzedSessions) {
  const names = new Set()
  const branchRe = /\bsubagent-[a-z0-9-]+\b/gu
  for (const session of analyzedSessions) {
    for (const exec of session.toolExecutions) {
      const text = exec.outputText
      if (exec.name === 'branch_list' || exec.name === 'branch_diff' || exec.name === 'branch_checkout' || exec.name === 'branch_merge' || exec.name === 'branch_publish' || exec.name === 'subagent') {
        try {
          const parsed = JSON.parse(text)
          if (Array.isArray(parsed?.branches)) {
            for (const b of parsed.branches) {
              if (typeof b?.name === 'string') names.add(b.name)
            }
          }
          if (typeof parsed?.currentBranch === 'string') names.add(parsed.currentBranch)
          if (typeof parsed?.branch === 'string') names.add(parsed.branch)
        } catch {
          // Non-JSON text output; fall back to regex extraction below.
        }
      }
      for (const match of text.matchAll(branchRe)) names.add(match[0])
    }
    for (const match of session.assistantText.matchAll(branchRe)) names.add(match[0])
  }
  return [...names].sort()
}

function checkSubagentWorkspaceInheritance(subagentSessions) {
  const details = []
  let allPassed = true

  for (const sub of subagentSessions) {
    const inspectExecs = sub.toolExecutions.filter(exec =>
      exec.name === 'read'
      || exec.name === 'glob'
      || exec.name === 'grep'
      || (exec.name === 'bash' && /\b(?:ls|find|cat|head|stat|gcc|node)\b/u.test(exec.argumentsRaw)),
    )
    const firstInspect = inspectExecs[0]
    if (!firstInspect) {
      allPassed = false
      details.push(`subagent ${sub.sessionId} (${sub.label ?? 'unlabeled'}) performed no workspace inspection tool calls`)
      continue
    }
    const out = firstInspect.outputText.trim()
    const looksEmptyLs = firstInspect.name === 'bash'
      && /^total\s+0(?:\s*\n\s*\.\s*\n\s*\.\.\s*)?$/u.test(out.replace(/^d[^\n]+\s+\.{1,2}$/gmu, '').trim())
    const hasReadSuccess = sub.toolExecutions.some(exec =>
      (exec.name === 'read' || exec.name === 'glob') && !exec.isError && exec.outputText.trim().length > 0,
    )
    const hasNonEmptyLs = sub.toolExecutions.some(exec =>
      exec.name === 'bash'
      && /\bls\b/u.test(exec.argumentsRaw)
      && !exec.isError
      && exec.outputText.trim().length > 0
      && !/^total\s+0$/mu.test(exec.outputText.trim()),
    )

    if (looksEmptyLs && !hasReadSuccess && !hasNonEmptyLs) {
      allPassed = false
      details.push(`subagent ${sub.sessionId} (${sub.label ?? 'unlabeled'}) saw an empty workspace on first inspection`)
    } else if (!hasReadSuccess && !hasNonEmptyLs && firstInspect.isError) {
      allPassed = false
      details.push(`subagent ${sub.sessionId} (${sub.label ?? 'unlabeled'}) failed first workspace inspection (${firstInspect.name})`)
    } else {
      details.push(`subagent ${sub.sessionId} (${sub.label ?? 'unlabeled'}) inherited workspace files (first check: ${firstInspect.name})`)
    }
  }

  return { passed: allPassed, details }
}

function runHardGateAssertions({ analyzedSessions, rawCliOutputs, secrets }) {
  const permDeniedHits = []
  const ripgrepHits = []
  const timeoutHits = []
  const enospcHits = []
  const apiKey = process.env.E2B_API_KEY ?? ''
  let secretLeakDetected = false

  for (const session of analyzedSessions) {
    if (apiKey.length > 0 && session.rawText.includes(apiKey)) {
      secretLeakDetected = true
    }
    for (const exec of session.toolExecutions) {
      const text = exec.outputText
      if (WORKSPACE_PERM_DENIED_RE.test(text)) {
        permDeniedHits.push(`${session.role}:${session.sessionId} ${exec.name}: ${redactText(text.slice(0, 200), secrets)}`)
      }
      if (RIPGREP_PATH_ERR_RE.test(text) || (exec.isError && EXIT_127_RE.test(text))) {
        ripgrepHits.push(`${session.role}:${session.sessionId} ${exec.name}: ${redactText(text.slice(0, 200), secrets)}`)
      }
      if (WORKSPACE_EXEC_TIMEOUT_RE.test(text)) {
        timeoutHits.push(`${session.role}:${session.sessionId} ${exec.name}: ${redactText(text.slice(0, 200), secrets)}`)
      }
      if (ENOSPC_RE.test(text)) {
        enospcHits.push(`${session.role}:${session.sessionId} ${exec.name}: ${redactText(text.slice(0, 200), secrets)}`)
      }
    }
    if (ENOSPC_RE.test(session.assistantText)) {
      enospcHits.push(`${session.role}:${session.sessionId} assistant: ENOSPC mentioned`)
    }
  }

  for (const rawOutput of rawCliOutputs) {
    if (apiKey.length > 0 && typeof rawOutput === 'string' && rawOutput.includes(apiKey)) {
      secretLeakDetected = true
    }
  }

  const subagentSessions = analyzedSessions.filter(s => s.role === 'subagent')
  const observedBranches = extractObservedBranchNames(analyzedSessions)
  const duplicatedBranchNames = []
  for (const name of observedBranches) {
    DUPLICATED_SUBAGENT_BRANCH_RE.lastIndex = 0
    if (DUPLICATED_SUBAGENT_BRANCH_RE.test(name)) {
      duplicatedBranchNames.push(name)
    }
  }
  const inheritance = checkSubagentWorkspaceInheritance(subagentSessions)

  return [
    {
      name: 'zero_workspace_permission_denied',
      passed: permDeniedHits.length === 0,
      detail: permDeniedHits.length === 0 ? '0 /workspace Permission denied errors' : permDeniedHits.join(' | '),
    },
    {
      name: 'zero_exit_127_or_ripgrep_path_errors',
      passed: ripgrepHits.length === 0,
      detail: ripgrepHits.length === 0 ? '0 exit 127 / @vscode/ripgrep path errors' : ripgrepHits.join(' | '),
    },
    {
      name: 'zero_premature_workspace_exec_timeouts',
      passed: timeoutHits.length === 0,
      detail: timeoutHits.length === 0 ? '0 LayerFS workspaceExec timeout errors' : timeoutHits.join(' | '),
    },
    {
      name: 'zero_enospc_errors',
      passed: enospcHits.length === 0,
      detail: enospcHits.length === 0 ? '0 ENOSPC / No space left on device errors' : enospcHits.join(' | '),
    },
    {
      name: 'subagent_inheritance_and_unique_branch_names',
      passed: inheritance.passed && duplicatedBranchNames.length === 0,
      detail: [
        subagentSessions.length === 0
          ? 'no subagents spawned in this scenario'
          : inheritance.details.join('; '),
        duplicatedBranchNames.length === 0
          ? `observed branches (${String(observedBranches.length)}): ${observedBranches.join(', ') || 'none'}`
          : `DUPLICATED subagent branch names: ${duplicatedBranchNames.join(', ')}`,
      ].join(' | '),
    },
    {
      name: 'no_e2b_api_key_leak',
      passed: !secretLeakDetected,
      detail: apiKey.length === 0
        ? 'E2B_API_KEY not set in harness env (skipped exact match; stdout/trace redaction still active)'
        : secretLeakDetected
          ? 'CRITICAL: E2B_API_KEY value appeared in trace or CLI output'
          : 'E2B_API_KEY never appeared in any session trace or CLI output',
    },
  ]
}

function countToolOk(session, toolName) {
  const entry = session?.toolInventory.find(item => item.tool === toolName)
  return entry?.ok ?? 0
}

function evaluateScenario1Assertions({ turn1, pauseCheck, turn2, turn2StartedAtMs, mainSession }) {
  const assertions = []

  assertions.push({
    name: 'turn1_headless_ok',
    passed: turn1.exitCode === 0 && turn1.doneEvent?.ok === true && Boolean(turn1.sessionId),
    detail: `exit=${String(turn1.exitCode)}, done.ok=${String(turn1.doneEvent?.ok)}, sessionId=${String(turn1.sessionId)}`,
  })

  const requiredCodingTools = ['write', 'edit', 'read', 'glob', 'grep', 'bash']
  const missingCodingTools = requiredCodingTools.filter(tool => countToolOk(mainSession, tool) === 0)
  assertions.push({
    name: 'core_coding_tools_succeeded',
    passed: Boolean(mainSession) && missingCodingTools.length === 0,
    detail: missingCodingTools.length === 0
      ? `all 6 coding tools succeeded (${requiredCodingTools.map(t => `${t}:${String(countToolOk(mainSession, t))}`).join(', ')})`
      : `missing successful calls: ${missingCodingTools.join(', ')}`,
  })

  const requiredBranchTools = ['branch_list', 'branch_checkout', 'branch_diff', 'branch_merge', 'branch_publish']
  const missingBranchTools = requiredBranchTools.filter(tool => countToolOk(mainSession, tool) === 0)
  const checkedOutFeature = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'branch_checkout'
    && !exec.isError
    && (exec.argumentsParsed?.branch === 'feat-edge-cases' || exec.outputText.includes('feat-edge-cases')),
  ))
  const publishedOk = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'branch_publish'
    && !exec.isError
    && exec.outputText.includes('published'),
  ))
  assertions.push({
    name: 'layerfs_branch_workflow_succeeded',
    passed: Boolean(mainSession) && missingBranchTools.length === 0 && checkedOutFeature && publishedOk,
    detail: [
      missingBranchTools.length === 0
        ? `all branch tools ok (${requiredBranchTools.map(t => `${t}:${String(countToolOk(mainSession, t))}`).join(', ')})`
        : `missing branch tools: ${missingBranchTools.join(', ')}`,
      `feat-edge-cases=${String(checkedOutFeature)}`,
      `published=${String(publishedOk)}`,
    ].join('; '),
  })

  assertions.push({
    name: 'rpc_pause_reached_paused_state',
    passed: pauseCheck.ok && pauseCheck.actionState === 'paused' && pauseCheck.passiveState === 'paused',
    detail: pauseCheck.ok
      ? `actionState=${String(pauseCheck.actionState)}, passiveState=${String(pauseCheck.passiveState)}, sandboxId=${String(pauseCheck.sandboxId)}`
      : `pause RPC failed: ${String(pauseCheck.error)}`,
  })

  const resumeRanTests = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'bash'
    && !exec.isError
    && /node\s+--test/u.test(exec.argumentsRaw)
    && (exec.time !== null && turn2StartedAtMs !== null ? exec.time >= turn2StartedAtMs - 2_000 : (exec.turn ?? 0) >= 2),
  ))
  assertions.push({
    name: 'resume_turn_verified_fuse_survival',
    passed: Boolean(turn2) && turn2.exitCode === 0 && turn2.doneEvent?.ok === true && resumeRanTests,
    detail: turn2
      ? `exit=${String(turn2.exitCode)}, done.ok=${String(turn2.doneEvent?.ok)}, postResumeTestsOk=${String(resumeRanTests)}`
      : 'turn 2 did not run',
  })

  return assertions
}

function evaluateScenario2Assertions({ turn1, mainSession, subagentSessions }) {
  const assertions = []

  assertions.push({
    name: 'headless_turn_ok',
    passed: turn1.exitCode === 0 && turn1.doneEvent?.ok === true && Boolean(turn1.sessionId),
    detail: `exit=${String(turn1.exitCode)}, done.ok=${String(turn1.doneEvent?.ok)}, sessionId=${String(turn1.sessionId)}`,
  })

  assertions.push({
    name: 'two_parallel_subagents_spawned',
    passed: subagentSessions.length >= 2,
    detail: `found ${String(subagentSessions.length)} child subagent trace(s): ${subagentSessions.map(s => `${s.sessionId}(${s.label ?? 'unlabeled'})`).join(', ') || 'none'}`,
  })

  const allSubExecs = subagentSessions.flatMap(s => s.toolExecutions)
  const ranAsan = allSubExecs.some(exec =>
    exec.name === 'bash' && /-fsanitize=address/u.test(exec.argumentsRaw),
  )
  const ranStrictGcc = allSubExecs.some(exec =>
    exec.name === 'bash' && /-Wall/u.test(exec.argumentsRaw) && /-Werror/u.test(exec.argumentsRaw),
  )
  const ranNodeTest = allSubExecs.some(exec =>
    exec.name === 'bash' && /node\s+--test/u.test(exec.argumentsRaw),
  )
  const wroteAuditAsan = allSubExecs.some(exec =>
    (exec.name === 'write' || exec.name === 'edit' || exec.name === 'bash')
    && !exec.isError
    && /audit-asan\.md/u.test(exec.argumentsRaw),
  )
  const wroteAuditStrict = allSubExecs.some(exec =>
    (exec.name === 'write' || exec.name === 'edit' || exec.name === 'bash')
    && !exec.isError
    && /audit-strict\.md/u.test(exec.argumentsRaw),
  )

  assertions.push({
    name: 'subagents_ran_gcc_node_and_wrote_audits',
    passed: ranAsan && ranStrictGcc && ranNodeTest && wroteAuditAsan && wroteAuditStrict,
    detail: `asan=${String(ranAsan)}, strictGcc=${String(ranStrictGcc)}, nodeTest=${String(ranNodeTest)}, audit-asan.md=${String(wroteAuditAsan)}, audit-strict.md=${String(wroteAuditStrict)}`,
  })

  const mainListedBranches = countToolOk(mainSession, 'branch_list') > 0
  const mainDiffedSubagentBranch = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'branch_diff'
    && !exec.isError
    && (/subagent-/u.test(exec.argumentsRaw) || /audit-(?:asan|strict)\.md/u.test(exec.outputText)),
  ))
  assertions.push({
    name: 'main_inspected_subagent_branches',
    passed: mainListedBranches && mainDiffedSubagentBranch,
    detail: `branch_list_ok=${String(mainListedBranches)}, branch_diff_subagent_ok=${String(mainDiffedSubagentBranch)}`,
  })

  return assertions
}

function evaluateScenario3Assertions({ turn1, mainSession, subagentSessions }) {
  const assertions = []

  assertions.push({
    name: 'headless_turn_ok',
    passed: turn1.exitCode === 0 && turn1.doneEvent?.ok === true && Boolean(turn1.sessionId),
    detail: `exit=${String(turn1.exitCode)}, done.ok=${String(turn1.doneEvent?.ok)}, sessionId=${String(turn1.sessionId)}`,
  })

  const conflictTriggered = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'branch_merge'
    && /"status"\s*:\s*"conflict"|\bconflict\b/iu.test(exec.outputText),
  ))
  assertions.push({
    name: 'layerfs_merge_conflict_triggered',
    passed: conflictTriggered,
    detail: conflictTriggered
      ? 'branch_merge returned structured conflict on diverged shared.txt'
      : 'no conflict status observed in main session branch_merge results',
  })

  const publishedAfterResolution = Boolean(mainSession?.toolExecutions.some(exec =>
    exec.name === 'branch_publish'
    && !exec.isError
    && /"status"\s*:\s*"published"/iu.test(exec.outputText),
  ))
  assertions.push({
    name: 'conflict_resolved_and_published',
    passed: publishedAfterResolution,
    detail: publishedAfterResolution
      ? 'branch_publish succeeded after conflict resolution'
      : 'branch_publish did not succeed in main session',
  })

  const hasSubagent = subagentSessions.length >= 1
  const subagentPublishCalls = subagentSessions.flatMap(s =>
    s.toolExecutions.filter(exec => exec.name === 'branch_publish'),
  )
  const anySubagentPublishSucceeded = subagentPublishCalls.some(exec => !exec.isError)
  const subagentPublishDeniedOrHidden = hasSubagent && !anySubagentPublishSucceeded
  assertions.push({
    name: 'subagent_cannot_publish_to_main',
    passed: subagentPublishDeniedOrHidden,
    detail: !hasSubagent
      ? 'no child subagent trace found'
      : subagentPublishCalls.length === 0
        ? 'branch_publish was hidden/unavailable to subagent (0 calls, 0 succeeded)'
        : `subagent attempted branch_publish ${String(subagentPublishCalls.length)} time(s); 0 succeeded (denied as expected)`,
  })

  const subagentUnsetEvidence = subagentSessions.some(s =>
    s.toolExecutions.some(exec =>
      exec.name === 'bash'
      && /E2B_API_KEY/u.test(exec.argumentsRaw)
      && /\bUNSET\b/u.test(exec.outputText),
    ),
  )
  assertions.push({
    name: 'subagent_e2b_api_key_unset_in_sandbox',
    passed: hasSubagent && subagentUnsetEvidence,
    detail: subagentUnsetEvidence
      ? 'subagent bash probe confirmed E2B_API_KEY is UNSET inside cloud sandbox'
      : 'subagent trace did not show E2B_API_KEY=UNSET probe output',
  })

  return assertions
}

// ---------------------------------------------------------------------------
// Scenario execution orchestration
// ---------------------------------------------------------------------------

function createScenarioWorkspace(scenarioNumber) {
  const dir = mkdtempSync(join(tmpdir(), `mayfly-e2b-s${scenarioNumber}-`))
  if (scenarioNumber === '1') {
    writeFileSync(
      join(dir, 'package.json'),
      `${JSON.stringify({ name: 'mini-expr-eval', version: '1.0.0', type: 'module' }, null, 2)}\n`,
    )
  }
  return dir
}

async function runScenario({
  scenarioNumber,
  startupUrl,
  hostRpc,
  timeoutMs,
  sessionsDir,
  observedSandboxIds,
  secretsRef,
}) {
  const spec = SCENARIO_PROMPTS[scenarioNumber]
  const cwd = createScenarioWorkspace(scenarioNumber)
  const startedAtMs = Date.now()
  const perfStart = performance.now()
  const rawCliOutputs = []

  console.log(`\n=== Running ${spec.id}: ${spec.title} ===`)
  console.log(`Workspace: ${cwd}`)

  let turn1 = null
  let turn2 = null
  let turn2StartedAtMs = null
  let pauseCheck = null
  let executionError = null

  try {
    if (scenarioNumber === '1') {
      turn1 = await runHeadlessTurn({
        startupUrl,
        cwd,
        prompt: spec.turn1Prompt,
        timeoutMs,
        secrets: secretsRef.secrets,
      })
      rawCliOutputs.push(turn1.rawStdoutForSecretScan, turn1.rawStderrForSecretScan)
      for (const id of turn1.sandboxIds) observedSandboxIds.add(id)

      if (turn1.sessionId) {
        try {
          const beforeStatus = await hostRpc.sandboxStatus(turn1.sessionId)
          if (beforeStatus?.sandboxId) observedSandboxIds.add(beforeStatus.sandboxId)
          const pauseRes = await hostRpc.sandboxAction(turn1.sessionId, 'pause')
          if (pauseRes?.status?.sandboxId) observedSandboxIds.add(pauseRes.status.sandboxId)
          const passiveAfterPause = await hostRpc.sandboxStatus(turn1.sessionId)
          pauseCheck = {
            ok: true,
            beforeState: beforeStatus?.state ?? null,
            actionState: pauseRes?.status?.state ?? null,
            passiveState: passiveAfterPause?.state ?? null,
            sandboxId: pauseRes?.status?.sandboxId ?? beforeStatus?.sandboxId ?? null,
            lastPauseMs: pauseRes?.status?.lastPauseMs ?? null,
            message: redactText(pauseRes?.message ?? '', secretsRef.secrets),
          }
        } catch (err) {
          pauseCheck = {
            ok: false,
            error: redactText(err instanceof Error ? err.message : String(err), secretsRef.secrets),
          }
        }

        turn2StartedAtMs = Date.now()
        turn2 = await runHeadlessTurn({
          startupUrl,
          cwd,
          prompt: spec.turn2Prompt,
          resumeSessionId: turn1.sessionId,
          timeoutMs,
          secrets: secretsRef.secrets,
        })
        rawCliOutputs.push(turn2.rawStdoutForSecretScan, turn2.rawStderrForSecretScan)
        for (const id of turn2.sandboxIds) observedSandboxIds.add(id)

        try {
          const afterResumeStatus = await hostRpc.sandboxStatus(turn1.sessionId)
          if (afterResumeStatus?.sandboxId) observedSandboxIds.add(afterResumeStatus.sandboxId)
          if (pauseCheck) {
            pauseCheck.afterResumeState = afterResumeStatus?.state ?? null
            pauseCheck.lastWakeMs = afterResumeStatus?.lastWakeMs ?? null
          }
        } catch {
          // Best-effort status capture after turn 2.
        }
      } else {
        pauseCheck = { ok: false, error: 'Turn 1 did not emit a sessionId; skipped pause/resume' }
      }
    } else {
      turn1 = await runHeadlessTurn({
        startupUrl,
        cwd,
        prompt: spec.prompt,
        timeoutMs,
        secrets: secretsRef.secrets,
      })
      rawCliOutputs.push(turn1.rawStdoutForSecretScan, turn1.rawStderrForSecretScan)
      for (const id of turn1.sandboxIds) observedSandboxIds.add(id)

      if (turn1.sessionId) {
        try {
          const status = await hostRpc.sandboxStatus(turn1.sessionId)
          if (status?.sandboxId) observedSandboxIds.add(status.sandboxId)
        } catch {
          // Best-effort sandboxId discovery for cleanup.
        }
      }
    }
  } catch (err) {
    executionError = redactText(err instanceof Error ? err.stack ?? err.message : String(err), secretsRef.secrets)
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }

  // Wait briefly for final zstd trace frames to flush before reading.
  await sleep(500)

  const mainSessionId = turn1?.sessionId ?? null
  const matchedTraces = mainSessionId
    ? findSessionTraceFiles({ sessionsDir, mainSessionId, scenarioStartedAtMs: startedAtMs })
    : []
  const analyzedSessions = matchedTraces.map(trace => analyzeSessionTrace(trace, secretsRef.secrets))
  const mainSession = analyzedSessions.find(s => s.role === 'main') ?? null
  const subagentSessions = analyzedSessions.filter(s => s.role === 'subagent')

  const hardGates = runHardGateAssertions({
    analyzedSessions,
    rawCliOutputs,
    secrets: secretsRef.secrets,
  })

  if (!mainSession) {
    hardGates.unshift({
      name: 'main_session_trace_found',
      passed: false,
      detail: `Could not locate session.v4.jsonl.zstd for mainSessionId=${String(mainSessionId)} under ${sessionsDir}`,
    })
  } else {
    hardGates.unshift({
      name: 'main_session_trace_found',
      passed: true,
      detail: `Loaded ${String(analyzedSessions.length)} trace(s) (1 main + ${String(subagentSessions.length)} subagent)`,
    })
  }

  let scenarioAssertions = []
  if (turn1) {
    if (scenarioNumber === '1') {
      scenarioAssertions = evaluateScenario1Assertions({ turn1, pauseCheck: pauseCheck ?? { ok: false, error: 'not run' }, turn2, turn2StartedAtMs, mainSession })
    } else if (scenarioNumber === '2') {
      scenarioAssertions = evaluateScenario2Assertions({ turn1, mainSession, subagentSessions })
    } else {
      scenarioAssertions = evaluateScenario3Assertions({ turn1, mainSession, subagentSessions })
    }
  } else {
    scenarioAssertions = [{
      name: 'scenario_execution',
      passed: false,
      detail: executionError ?? 'Turn 1 did not execute',
    }]
  }

  const allPassed = executionError === null
    && hardGates.every(gate => gate.passed)
    && scenarioAssertions.every(check => check.passed)

  const sanitizeTurnSummary = turn => turn === null ? null : {
    exitCode: turn.exitCode,
    signal: turn.signal,
    timedOut: turn.timedOut,
    spawnError: turn.spawnError,
    durationMs: turn.durationMs,
    sessionId: turn.sessionId,
    eventCount: turn.eventCount,
    doneEvent: turn.doneEvent,
    lastSandboxStatus: turn.lastSandboxStatus,
    sandboxIds: turn.sandboxIds,
    assistantPreview: turn.assistantText.slice(0, 600),
    nonJsonLines: turn.nonJsonLines.slice(0, 20),
    stderr: turn.stderr.slice(0, 1000),
  }

  return {
    id: spec.id,
    scenarioNumber,
    title: spec.title,
    passed: allPassed,
    durationMs: Math.round(performance.now() - perfStart),
    mainSessionId,
    executionError,
    pauseCheck,
    turns: {
      turn1: sanitizeTurnSummary(turn1),
      ...(turn2 ? { turn2: sanitizeTurnSummary(turn2) } : {}),
    },
    sessions: analyzedSessions.map(s => ({
      sessionId: s.sessionId,
      parentSession: s.parentSession,
      role: s.role,
      label: s.label,
      tracePath: s.tracePath,
      eventCount: s.eventCount,
      toolInventory: s.toolInventory,
    })),
    hardGates,
    scenarioAssertions,
  }
}

// ---------------------------------------------------------------------------
// Reporting (Console + JSON + Markdown)
// ---------------------------------------------------------------------------

function formatMarkdownReport(report) {
  const lines = [
    '# Mayfly E2B + LayerFS 2.0 Headless Evaluation Report',
    '',
    `- **Status**: ${report.passed ? 'PASS' : 'FAIL'}`,
    `- **Generated At**: ${report.generatedAt}`,
    `- **Profile**: \`${report.profile}\``,
    `- **Duration**: ${(report.durationMs / 1000).toFixed(1)}s`,
    `- **Scenarios**: ${report.scenarios.map(s => `${s.id} (${s.passed ? 'PASS' : 'FAIL'})`).join(', ')}`,
    '',
    '## Scenario Summary',
    '',
    '| Scenario | Title | Status | Duration | Main Session | Subagents | Hard Gates | Scenario Checks |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ]

  for (const s of report.scenarios) {
    const hgPass = s.hardGates.filter(g => g.passed).length
    const scPass = s.scenarioAssertions.filter(a => a.passed).length
    const subCount = s.sessions.filter(sess => sess.role === 'subagent').length
    lines.push(
      `| ${s.id} | ${s.title} | **${s.passed ? 'PASS' : 'FAIL'}** | ${(s.durationMs / 1000).toFixed(1)}s | \`${s.mainSessionId ?? 'n/a'}\` | ${String(subCount)} | ${String(hgPass)}/${String(s.hardGates.length)} | ${String(scPass)}/${String(s.scenarioAssertions.length)} |`,
    )
  }

  for (const s of report.scenarios) {
    lines.push('', `## ${s.id}: ${s.title} — ${s.passed ? 'PASS' : 'FAIL'}`, '')
    if (s.executionError) {
      lines.push(`> **Execution Error**: \`${s.executionError}\``, '')
    }
    if (s.pauseCheck) {
      lines.push('### Host RPC Pause / Resume Check', '')
      lines.push(`\`\`\`json\n${JSON.stringify(s.pauseCheck, null, 2)}\n\`\`\``, '')
    }

    lines.push('### Hard-Gate Assertions', '', '| Gate | Result | Detail |', '| --- | --- | --- |')
    for (const g of s.hardGates) {
      lines.push(`| \`${g.name}\` | ${g.passed ? 'PASS' : 'FAIL'} | ${g.detail.replaceAll('|', '\\|')} |`)
    }

    lines.push('', '### Scenario Assertions', '', '| Assertion | Result | Detail |', '| --- | --- | --- |')
    for (const a of s.scenarioAssertions) {
      lines.push(`| \`${a.name}\` | ${a.passed ? 'PASS' : 'FAIL'} | ${a.detail.replaceAll('|', '\\|')} |`)
    }

    lines.push('', '### Session Trace Tool Inventories', '')
    if (s.sessions.length === 0) {
      lines.push('_No `.v4.jsonl.zstd` session traces found._', '')
    }
    for (const sess of s.sessions) {
      lines.push(`#### ${sess.role.toUpperCase()} \`${sess.sessionId}\`${sess.label ? ` (${sess.label})` : ''} — ${String(sess.eventCount)} events`, '')
      lines.push(`Trace: \`${sess.tracePath}\``, '')
      if (sess.toolInventory.length === 0) {
        lines.push('_No tool calls recorded._', '')
        continue
      }
      lines.push('| Tool | Calls | OK | Errors | Error Excerpts |', '| --- | --- | --- | --- | --- |')
      for (const item of sess.toolInventory) {
        const errCol = item.errorMessages.length > 0
          ? item.errorMessages.slice(0, 3).join(' ; ').replaceAll('|', '\\|')
          : '-'
        lines.push(`| \`${item.tool}\` | ${String(item.count)} | ${String(item.ok)} | ${String(item.errors)} | ${errCol} |`)
      }
      lines.push('')
    }
  }

  lines.push('## CubeSandbox Cleanup Audit', '')
  lines.push(`- **Skipped**: ${String(report.cleanup.skipped)}${report.cleanup.reason ? ` (${report.cleanup.reason})` : ''}`)
  lines.push(`- **Protected / Pre-existing IDs**: ${report.cleanup.protectedIds.map(id => `\`${id}\``).join(', ') || 'none'}`)
  lines.push(`- **Killed New Sandboxes**: ${report.cleanup.killed.map(id => `\`${id}\``).join(', ') || 'none'}`)
  lines.push(`- **Cleanup Failures**: ${report.cleanup.failed.length === 0 ? 'none' : JSON.stringify(report.cleanup.failed)}`)
  lines.push(`- **Remaining Sandboxes**: ${report.cleanup.remaining.map(r => `\`${r.id}\` (${r.state})`).join(', ') || 'none'}`)
  lines.push('')
  return `${lines.join('\n')}\n`
}

function printConsoleSummary(report, jsonPath, mdPath) {
  console.log('\n============================================================')
  console.log(`Mayfly E2B + LayerFS 2.0 Evaluation: ${report.passed ? 'PASS' : 'FAIL'} (${(report.durationMs / 1000).toFixed(1)}s)`)
  console.log('============================================================')

  for (const s of report.scenarios) {
    const hgPass = s.hardGates.filter(g => g.passed).length
    const scPass = s.scenarioAssertions.filter(a => a.passed).length
    console.log(`\n[${s.passed ? 'PASS' : 'FAIL'}] ${s.id}: ${s.title} (${(s.durationMs / 1000).toFixed(1)}s)`)
    console.log(`  Session: ${s.mainSessionId ?? 'none'} | Traces: ${String(s.sessions.length)}`)
    console.log(`  Hard gates: ${String(hgPass)}/${String(s.hardGates.length)} | Scenario checks: ${String(scPass)}/${String(s.scenarioAssertions.length)}`)
    for (const g of s.hardGates) {
      console.log(`    [${g.passed ? 'OK' : 'FAIL'}] gate:${g.name} — ${g.detail}`)
    }
    for (const a of s.scenarioAssertions) {
      console.log(`    [${a.passed ? 'OK' : 'FAIL'}] check:${a.name} — ${a.detail}`)
    }
    for (const sess of s.sessions) {
      const summary = sess.toolInventory.map(t => `${t.tool}=${String(t.ok)}/${String(t.count)}${t.errors > 0 ? `(err:${String(t.errors)})` : ''}`).join(', ')
      console.log(`    trace ${sess.role}:${sess.sessionId}${sess.label ? `(${sess.label})` : ''}: ${summary || 'no tool calls'}`)
    }
  }

  console.log('\nCubeSandbox cleanup:')
  console.log(`  skipped=${String(report.cleanup.skipped)} killed=[${report.cleanup.killed.join(', ')}] remaining=[${report.cleanup.remaining.map(r => `${r.id}:${r.state}`).join(', ')}]`)
  console.log(`\nReports written:\n  JSON: ${jsonPath}\n  MD:   ${mdPath}`)
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

async function main() {
  const options = parseCliArgs(process.argv.slice(2))
  if (options.help) {
    process.stdout.write(HELP_TEXT)
    return
  }

  const suiteStart = performance.now()
  const secretsRef = { secrets: collectSecrets(undefined) }
  const apiKey = (process.env.E2B_API_KEY ?? '').trim()
  const observedSandboxIds = new Set()

  // Snapshot pre-existing CubeSandbox sandboxes so cleanup NEVER deletes them.
  const preList = await listCubeSandboxes({
    apiUrl: options.apiUrl,
    apiKey,
    secrets: secretsRef.secrets,
  })
  const preExistingIds = new Set([PROTECTED_SANDBOX_ID, ...preList.sandboxes.map(s => s.id)])
  if (preList.available) {
    console.log(`Pre-existing CubeSandbox sandboxes preserved (${String(preExistingIds.size)}): ${[...preExistingIds].join(', ')}`)
  } else {
    console.log(`CubeSandbox pre-flight listing skipped: ${preList.reason}`)
  }

  let host = null
  let hostRpc = null
  const scenarioResults = []
  let cleanupReport = {
    skipped: true,
    reason: 'did not run',
    protectedIds: [...preExistingIds],
    killed: [],
    failed: [],
    remaining: [],
  }

  try {
    console.log(`Starting dsh Host (profile=${options.profile})...`)
    host = await startDshHost({
      profile: options.profile,
      cwd: ROOT,
      secretsRef,
    })
    console.log(`Host ready at ${host.origin} (startup token retained in memory only)`)

    hostRpc = await createMayflyHostRpc(host.startupUrl, secretsRef.secrets)

    for (const scenarioNumber of options.scenarios) {
      const result = await runScenario({
        scenarioNumber,
        startupUrl: host.startupUrl,
        hostRpc,
        timeoutMs: options.timeoutMs,
        sessionsDir: options.sessionsDir,
        observedSandboxIds,
        secretsRef,
      })
      scenarioResults.push(result)
    }
  } finally {
    if (hostRpc !== null) {
      await hostRpc.detach().catch(() => {})
    }
    if (host !== null) {
      await host.stop().catch(() => {})
    }
    cleanupReport = await cleanupNewCubeSandboxes({
      apiUrl: options.apiUrl,
      apiKey,
      preExistingIds,
      observedIds: observedSandboxIds,
      keepSandboxes: options.keepSandboxes,
      secrets: secretsRef.secrets,
    })
  }

  const allPassed = scenarioResults.length > 0
    && scenarioResults.every(s => s.passed)
    && cleanupReport.failed.length === 0

  const report = redactObject({
    passed: allPassed,
    generatedAt: new Date().toISOString(),
    profile: options.profile,
    apiUrl: options.apiUrl,
    sessionsDir: options.sessionsDir,
    timeoutMs: options.timeoutMs,
    keepSandboxes: options.keepSandboxes,
    durationMs: Math.round(performance.now() - suiteStart),
    scenarios: scenarioResults,
    cleanup: cleanupReport,
  }, secretsRef.secrets)

  mkdirSync(options.artifactsDir, { recursive: true })
  const jsonPath = resolve(options.artifactsDir, 'report.json')
  const mdPath = resolve(options.artifactsDir, 'report.md')
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(mdPath, formatMarkdownReport(report))

  printConsoleSummary(report, jsonPath, mdPath)
  process.exitCode = report.passed ? 0 : 1
}

try {
  await main()
} catch (error) {
  const safeMessage = redactText(
    error instanceof Error ? error.stack ?? error.message : String(error),
    collectSecrets(undefined),
  )
  console.error(`headless-e2b-scenarios failed: ${safeMessage}`)
  process.exitCode = 1
}
