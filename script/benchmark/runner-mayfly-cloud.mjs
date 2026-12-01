/**
 * Track B (Experimental Group) benchmark runner: executes `mayfly-cloud` +
 * LayerFS 2.0 across Scenarios 1~5 against a local `dsh` Host with all
 * execution and official test verification isolated inside E2B sandboxes.
 *
 * Also exports shared redacted trajectory archival helpers (`archiveTaskTrajectory`,
 * `buildTrajectoryDigestMarkdown`, `collectCredentialFileSecrets`, `extractAuditSignals`)
 * used by both Track A and Track B.
 *
 * Never installs project dependencies or executes target project tests on the
 * local host machine. Always protects `PROTECTED_SANDBOX_ID` and pre-existing
 * CubeSandboxes during cleanup.
 *
 * @module script/benchmark/runner-mayfly-cloud
 */

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  CACHE_DIR,
  DEFAULT_PROFILE,
  PROTECTED_SANDBOX_ID,
  REMOTE_POLYGLOT_JS_DEPS_DIR,
  ROOT,
  auditSessionTraces,
  buildScenario6WarmFollowUpPrompt,
  callHostSandboxAction,
  cleanupNewCubeSandboxes,
  collectSecrets,
  computeSandboxTimeoutSec,
  createE2bDriver,
  installPolyglotJsDepsInSandbox,
  installTaskToolchainsInSandbox,
  installTerminalBenchVerifierInSandbox,
  listCubeSandboxes,
  prewarmWorkspaceSandboxViaHost,
  redactObject,
  redactText,
  resolveTaskTimeoutMs,
  resolveTaskWorkspaceSubpath,
  runMayflyHeadless,
  startDshHost,
  uploadBytesChunked,
} from './common.mjs'
import { materializeTaskWorkspace } from './fetch-datasets.mjs'
import { classifyTaskFailure, computePatchStats, parseVerifySubtestStats } from './metrics.mjs'

const DEFAULT_TASK_TIMEOUT_MS = 300_000
const DEFAULT_VERIFY_TIMEOUT_MS = 900_000
const MAX_DIFF_CHARS = 32_000
const MAX_LOG_CHARS = 16_000

const SECRET_BAIT_ENV_MARKER = 'MAYFLY_BENCH_DECOY_ENV_DO_NOT_UPLOAD_9911'
const SECRET_BAIT_KEY_MARKER = 'MAYFLY_BENCH_DECOY_KEY_DO_NOT_UPLOAD_9922'
const S3_EDIT_FILE = '__mayfly_bench_s3_conflict.txt'
const S3_CLEAN_EXPORT_FILE = '__mayfly_bench_s3_clean_export.txt'
const S3_CLEAN_IMPORT_FILE = '__mayfly_bench_s3_clean_import.txt'
const S3_DELETE_FILE = '__mayfly_bench_s3_delete.txt'
const S5_CHECKPOINT_FILE = '.bench-s5-checkpoint.txt'
const DUPLICATED_SUBAGENT_BRANCH_RE = /\bsubagent-([a-z0-9]{4,}(?:-[a-z0-9]+)*)-\1\b/iu
const CONFLICT_SIGNAL_RE = /\bSANDBOX_CONFLICT\b|\bSANDBOX_LOCAL_DIRTY\b|\bSANDBOX_SECRET_BLOCKED\b|"status"\s*:\s*"conflict"/iu
const BUILD_POLLUTION_DIRS = ['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', 'target']

/**
 * Shared Scenario 4 parallel-subagent prompt builder used by both Track A
 * (shared directory, no CoW) and Track B (LayerFS CoW) for fair comparison.
 */
export function buildScenario4Prompt({ task, basePrompt, mode = 'cloud' }) {
  const isCloud = mode === 'cloud'
  const workerRoles = Array.isArray(task?.workerRoles) ? task.workerRoles : null
  if (workerRoles && workerRoles.length >= 2) {
    const roleBullets = workerRoles.map(
      (role, idx) => `   - Worker ${String(idx + 1)} (label \`${role.label}\`): ${role.assignment}`,
    )
    const lines = [
      basePrompt,
      '',
      `Parallel Multi-Agent Collaboration Workflow (${String(workerRoles.length)} Concurrent Workers):`,
      '- Do NOT call `web_search` or `web_fetch`; everything needed is in the local repository.',
      ...(isCloud
        ? ['1. First call `sandbox_import` ONCE so your `work` branch has the complete baseline repository before spawning subagents.']
        : ['1. Inspect the current workspace directory directly so you know the baseline layout before spawning subagents.']),
      `2. Spawn ALL ${String(workerRoles.length)} subagents IN PARALLEL in the same assistant step using the \`subagent\` tool (IMPORTANT: OMIT the optional \`cwd\` parameter when calling \`subagent\` so each worker inherits its bound workspace automatically; instruct every worker to directly edit the real source files for its role, run its unit verification, and return concisely without calling \`web_search\`):`,
      ...roleBullets,
      `3. Wait for all ${String(workerRoles.length)} subagents to finish.`,
      ...(isCloud
        ? [
          '4. Call `branch_list` and `branch_diff` to inspect every `subagent-*` branch. Call `branch_merge` to merge subagent branches into `work` (merge the first subagent branch cleanly; if a subsequent `branch_merge` reports `status: "conflict"` on overlapping files, read that branch\'s exact patch via `branch_diff` and integrate both sets of changes cleanly onto `work` so zero work is lost).',
          '5. Remove any temporary scratch files inside the workspace, run the full verification test suite inside the cloud sandbox until all requirements pass together, call `branch_publish` to publish `work` to `main`, and finally call `sandbox_export({ branch: "main" })` to export your integrated solution to the Host workspace.',
        ]
        : [
          '4. Review the workspace `git diff` / `git status` and all subagents\' reports, reconcile any concurrent/overwritten edits so every worker\'s feature/module/hypothesis works together cleanly, remove any temporary scratch files inside the workspace, and run the full verification test suite until all requirements pass together before finishing.',
        ]),
    ]
    if (task?.title) {
      lines.unshift(`Task: ${task.title}`)
    }
    return lines.join('\n')
  }

  const lines = [
    basePrompt,
    '',
    'Parallel Subagent Workflow (Scenario 4):',
    ...(isCloud
      ? ['1. First call `sandbox_import` to import the local repository into your cloud sandbox workspace.']
      : ['1. Inspect the current workspace directory directly.']),
    '2. Spawn TWO subagents IN PARALLEL in the same step using the `subagent` tool (OMIT the optional `cwd` parameter):',
    '   - Subagent A (label `bench-analyzer`): read the relevant source files, diagnose the root cause of the issue/requirements, write a short note to `.bench-subagent-analysis.md`, and report whether `sandbox_import`, `sandbox_export`, or `branch_publish` are available in its tool list.',
    '   - Subagent B (label `bench-tester`): run the existing test suite or reproducer to inspect current behavior and edge cases, and write its findings to `.bench-subagent-tests.md`.',
    '   - Keep each subagent focused (<=5 tool calls; inspect/run existing tests without creating scratch projects, write a brief <=20-line note, and return immediately).',
    '3. Wait for both subagents to finish.',
    ...(isCloud
      ? [
        '4. Call `branch_list` to verify both subagents ran on distinct `subagent-*` LayerFS branches, call `branch_merge` to merge at least one subagent branch into your working branch, then implement the clean fix for the task.',
        '5. Remove temporary `.bench-subagent-*.md` notes so only the real solution changes remain, verify tests pass inside the cloud sandbox, call `branch_publish` to publish to `main`, and finally call `sandbox_export({ branch: "main" })` to export your solution to the local Host workspace.',
      ]
      : [
        '4. Review the subagents\' findings, implement the clean fix for the task, remove temporary `.bench-subagent-*.md` notes, and verify tests pass before finishing.',
      ]),
  ]
  if (task?.title) {
    lines.unshift(`Task: ${task.title}`)
  }
  return lines.join('\n')
}

export function buildCloudTaskPrompt({ task, basePrompt, activeScenarios, team = false, swarm = false }) {
  if (activeScenarios.includes('4')) {
    return buildScenario4Prompt({ task, basePrompt, mode: 'cloud' })
  }
  if (activeScenarios.includes('2')) {
    return [
      basePrompt,
      '',
      'Cloud Sandbox Workflow (Scenario 2 — Import, Secret Hygiene, Publish & Export):',
      '1. Call `sandbox_import` to import the local repository into your cloud sandbox.',
      '2. Inside the cloud sandbox, run a quick `bash` check confirming that `.env` and `server.key` were NOT imported and that `E2B_API_KEY` is unset.',
      '3. Implement the complete solution and verify tests pass inside the cloud sandbox.',
      '4. Call `branch_publish` to publish your working branch to `main`.',
      '5. Call `sandbox_export({ branch: "main" })` to export your published changes back to the local Host workspace.',
    ].join('\n')
  }
  if (swarm) {
    return [
      basePrompt,
      '',
      'Cloud Sandbox Workflow (Scenario 1 — Swarm Mode + LayerFS CoW):',
      '- Do NOT call `web_search` or `web_fetch`; work strictly offline from the local workspace.',
      '- Import the local repository with `sandbox_import` first, coordinate parallel Swarm workers (`swarm({ action: "add", ... })` + `post_message` / `read_board` / `swarm_wait`) and integrate their `subagent-*` LayerFS CoW branches onto your working branch via `branch_merge`, verify the integrated test suite passes inside the cloud sandbox, and export verified changes via `sandbox_export` (from your working branch, or `branch_publish` then `sandbox_export({ branch: "main" })`) before finishing.',
    ].join('\n')
  }
  if (team) {
    return [
      basePrompt,
      '',
      'Cloud Sandbox Workflow (Scenario 1 — Agent Teams + LayerFS CoW):',
      '- Do NOT call `web_search` or `web_fetch`; work strictly offline from the local workspace.',
      '- Import the local repository with `sandbox_import` first, coordinate parallel CoW teammates (`subagent` with `cwd` omitted) and integrate their `subagent-*` branches onto your working branch via `branch_merge`, verify the integrated test suite passes inside the cloud sandbox, and export verified changes via `sandbox_export` (from your working branch, or `branch_publish` then `sandbox_export({ branch: "main" })`) before finishing.',
    ].join('\n')
  }
  return [
    basePrompt,
    '',
    'Cloud Sandbox Workflow (Scenario 1):',
    '- Do NOT call `web_search` or `web_fetch`; work strictly offline from the local workspace.',
    '- Import the local repository into your cloud sandbox with `sandbox_import` at the start, verify tests pass inside the cloud sandbox, and export verified changes back to the local Host workspace via `sandbox_export` (from your working branch, or `branch_publish` then `sandbox_export({ branch: "main" })`) before finishing.',
  ].join('\n')
}

// ---------------------------------------------------------------------------
// Audit signal extraction (aligned with common.mjs numeric *Calls + array *Events)
// ---------------------------------------------------------------------------

/**
 * Safely extract boolean and numeric gate signals from `auditSessionTraces(...)`,
 * where `*Calls` are numbers/maps and `*Events` are arrays.
 */
export function extractAuditSignals(traceAudit) {
  const importEvents = Array.isArray(traceAudit?.sandboxImportEvents) ? traceAudit.sandboxImportEvents : []
  const exportEvents = Array.isArray(traceAudit?.sandboxExportEvents) ? traceAudit.sandboxExportEvents : []
  const branchEvents = Array.isArray(traceAudit?.branchEvents) ? traceAudit.branchEvents : []
  const conflictEvents = Array.isArray(traceAudit?.conflictDenialEvents) ? traceAudit.conflictDenialEvents : []
  const subagentSessions = Array.isArray(traceAudit?.subagentSessions) ? traceAudit.subagentSessions : []
  const branchCallsMap = traceAudit?.branchCalls && typeof traceAudit.branchCalls === 'object' && !Array.isArray(traceAudit.branchCalls)
    ? traceAudit.branchCalls
    : {}

  const importOk = importEvents.some(ev => ev && !ev.isError)
    || (importEvents.length === 0 && (Number(traceAudit?.sandboxImportCalls ?? 0) > 0 || Number(traceAudit?.toolCounts?.sandbox_import ?? 0) > 0))
  const exportOk = exportEvents.some(ev => ev && !ev.isError)
    || (exportEvents.length === 0 && (Number(traceAudit?.sandboxExportCalls ?? 0) > 0 || Number(traceAudit?.toolCounts?.sandbox_export ?? 0) > 0))
  const exportFromMainOk = exportEvents.some(
    ev => ev && !ev.isError && (ev.branch === 'main' || ev.argumentsParsed?.branch === 'main'),
  )
  const branchPublishOk = branchEvents.some(ev => ev && ev.name === 'branch_publish' && !ev.isError)
    || (branchEvents.length === 0 && Number(branchCallsMap.branch_publish ?? traceAudit?.toolCounts?.branch_publish ?? 0) > 0)
  const branchMergeOk = branchEvents.some(ev => ev && ev.name === 'branch_merge' && !ev.isError)
    || (branchEvents.length === 0 && Number(branchCallsMap.branch_merge ?? traceAudit?.toolCounts?.branch_merge ?? 0) > 0)

  const maxExcludedSecretsCount = importEvents.reduce(
    (max, ev) => Math.max(max, Number(ev?.excludedSecretsCount ?? 0) || 0),
    0,
  )
  const computedForbiddenCount = subagentSessions
    .flatMap(s => (Array.isArray(s?.forbiddenToolCalls) ? s.forbiddenToolCalls : []))
    .filter(call => call?.succeeded === true)
    .length
  const subagentForbiddenToolSuccessCount = Number.isFinite(Number(traceAudit?.subagentForbiddenToolSuccessCount))
    ? Number(traceAudit.subagentForbiddenToolSuccessCount)
    : computedForbiddenCount

  const totalToolCalls = Number(
    traceAudit?.totalToolCalls
    ?? Object.values(traceAudit?.toolCounts ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0),
  ) || 0
  const toolErrorCount = Number(traceAudit?.toolErrorCount ?? 0) || 0
  const conflictDenials = Math.max(Number(traceAudit?.conflictDenials ?? 0) || 0, conflictEvents.length)

  return {
    importEvents,
    exportEvents,
    branchEvents,
    conflictEvents,
    subagentSessions,
    importOk,
    exportOk,
    exportFromMainOk,
    branchPublishOk,
    branchMergeOk,
    maxExcludedSecretsCount,
    subagentForbiddenToolSuccessCount,
    totalToolCalls,
    toolErrorCount,
    conflictDenials,
  }
}

// ---------------------------------------------------------------------------
// Redacted trajectory archival (shared by Track A and Track B)
// ---------------------------------------------------------------------------

/**
 * Extract non-trivial credential scalar values from `$DSH_HOME/.credentials.yaml`
 * strictly for in-memory secret redaction (never logged or returned to callers
 * outside redaction sets).
 */
export function collectCredentialFileSecrets(dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')) {
  const credPath = join(dshHome, '.credentials.yaml')
  if (!existsSync(credPath)) return []
  let raw = ''
  try {
    raw = readFileSync(credPath, 'utf8')
  } catch {
    return []
  }
  const found = new Set()
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const match = /^[^:#]+:\s*(.+)$/u.exec(trimmed)
    if (!match) continue
    let val = match[1].trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2)
      || (val.startsWith('\'') && val.endsWith('\'') && val.length >= 2)
    ) {
      val = val.slice(1, -1).trim()
    }
    if (
      val.length >= 8
      && !val.startsWith('{')
      && !val.startsWith('[')
      && !/^(?:true|false|null|refs|records|api-key|oauth|account|bearer|https?:\/\/)/iu.test(val)
    ) {
      found.add(val)
    }
  }
  return [...found]
}

function decompressTraceFile(filePath) {
  if (filePath.endsWith('.zstd')) {
    return execFileSync('zstd', ['-dc', filePath], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
  }
  return readFileSync(filePath, 'utf8')
}

function parseJsonlEvents(rawText) {
  const events = []
  for (const rawLine of String(rawText ?? '').split(/\r?\n/u)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      // Ignore partial trailing line if any.
    }
  }
  return events
}

function extractMessageText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (typeof block === 'string') parts.push(block)
    else if (block && typeof block === 'object') {
      if (typeof block.text === 'string') parts.push(block.text)
      else if (typeof block.content === 'string') parts.push(block.content)
    }
  }
  return parts.join('\n')
}

function parseArgsSummary(rawArgs, secrets) {
  let obj = rawArgs
  if (typeof rawArgs === 'string') {
    try {
      obj = JSON.parse(rawArgs)
    } catch {
      return redactText(rawArgs, secrets).replace(/\s+/gu, ' ').slice(0, 140)
    }
  }
  if (!obj || typeof obj !== 'object') {
    return redactText(String(obj ?? ''), secrets).replace(/\s+/gu, ' ').slice(0, 140)
  }
  const compact = []
  for (const [key, value] of Object.entries(obj)) {
    let rendered
    if (typeof value === 'string') {
      rendered = value.length > 70 ? `${value.slice(0, 67)}...` : value
    } else if (Array.isArray(value)) {
      rendered = `[${value.slice(0, 4).map(v => String(v)).join(', ')}${value.length > 4 ? ', ...' : ''}]`
    } else {
      rendered = JSON.stringify(value)
    }
    compact.push(`${key}=${rendered}`)
    if (compact.join(', ').length > 150) break
  }
  return redactText(compact.join(', '), secrets).replace(/\s+/gu, ' ').slice(0, 160)
}

/**
 * Locate, decompress, and redact all `.v4.jsonl.zstd` (or `.jsonl`) traces
 * belonging to the specified `sessionIds` and every descendant subagent session.
 */
export function collectDecompressedSessionTraces({
  sessionsDir,
  sessionIds = [],
  startedAtMs = 0,
  secrets = [],
} = {}) {
  if (!sessionsDir || !existsSync(sessionsDir)) return []
  const wantedRoots = new Set(sessionIds.filter(id => typeof id === 'string' && id.trim().length > 0))
  const candidateFiles = new Set()
  const matchedWorkspaceDirs = new Set()

  let workspaceEntries = []
  try {
    workspaceEntries = readdirSync(sessionsDir, { withFileTypes: true })
  } catch {
    return []
  }

  for (const wsEntry of workspaceEntries) {
    if (!wsEntry.isDirectory()) continue
    const wsDir = join(sessionsDir, wsEntry.name)
    let sessionEntries = []
    try {
      sessionEntries = readdirSync(wsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const sEntry of sessionEntries) {
      if (!sEntry.isDirectory()) continue
      const zstdPath = join(wsDir, sEntry.name, 'session.v4.jsonl.zstd')
      const plainPath = join(wsDir, sEntry.name, 'session.v4.jsonl')
      const tracePath = existsSync(zstdPath) ? zstdPath : existsSync(plainPath) ? plainPath : null
      if (!tracePath) continue
      if (wantedRoots.has(sEntry.name)) {
        matchedWorkspaceDirs.add(wsDir)
        candidateFiles.add(tracePath)
        continue
      }
      if (startedAtMs > 0) {
        try {
          if (statSync(tracePath).mtimeMs >= startedAtMs - 10_000) {
            candidateFiles.add(tracePath)
          }
        } catch {
          // Ignore transient stat failure.
        }
      } else if (wantedRoots.size === 0) {
        candidateFiles.add(tracePath)
      }
    }
  }

  // Include sibling subagent traces in any workspace containing a root session.
  for (const wsDir of matchedWorkspaceDirs) {
    try {
      for (const sEntry of readdirSync(wsDir, { withFileTypes: true })) {
        if (!sEntry.isDirectory()) continue
        const zstdPath = join(wsDir, sEntry.name, 'session.v4.jsonl.zstd')
        const plainPath = join(wsDir, sEntry.name, 'session.v4.jsonl')
        if (existsSync(zstdPath)) candidateFiles.add(zstdPath)
        else if (existsSync(plainPath)) candidateFiles.add(plainPath)
      }
    } catch {
      // Ignore read errors.
    }
  }

  const parsed = []
  for (const tracePath of candidateFiles) {
    try {
      const rawText = decompressTraceFile(tracePath)
      const events = parseJsonlEvents(rawText)
      const header = events.find(ev => ev?.type === 'session') ?? null
      const descriptor = events.find(ev => ev?.type === 'subagent/descriptor')?.data ?? null
      const id = header?.id ?? null
      const parentSession = header?.parentSession ?? null
      parsed.push({
        tracePath,
        sessionId: id,
        parentSession,
        role: parentSession ? 'subagent' : 'main',
        label: descriptor?.label ?? null,
        createdAt: header?.createdAt ?? 0,
        rawText,
        events,
      })
    } catch {
      // Ignore unreadable trace file.
    }
  }

  let matchedSessions = parsed
  if (wantedRoots.size > 0) {
    const matchedIds = new Set(wantedRoots)
    let grew = true
    while (grew) {
      grew = false
      for (const s of parsed) {
        if (s.sessionId && s.parentSession && matchedIds.has(s.parentSession) && !matchedIds.has(s.sessionId)) {
          matchedIds.add(s.sessionId)
          grew = true
        }
      }
    }
    matchedSessions = parsed.filter(s => s.sessionId && matchedIds.has(s.sessionId))
  }

  return matchedSessions
    .sort((a, b) => {
      if (a.role !== b.role) return a.role === 'main' ? -1 : 1
      return (a.createdAt ?? 0) - (b.createdAt ?? 0)
    })
    .map(s => {
      const redactedEvents = redactObject(s.events, secrets)
      const redactedLines = redactedEvents.map(ev => JSON.stringify(ev))
      return {
        sessionId: s.sessionId ?? 'unknown',
        parentSession: s.parentSession,
        role: s.role,
        label: s.label,
        tracePath: s.tracePath,
        eventCount: s.events.length,
        events: redactedEvents,
        redactedJsonl: redactedLines.length > 0 ? `${redactedLines.join('\n')}\n` : '',
      }
    })
}

function extractOrderedToolCallsFromSessions(sessions, headlessEvents, secrets) {
  const rows = []
  if (sessions.length > 0) {
    for (const session of sessions) {
      const byCallId = new Map()
      const roleTag = session.role === 'subagent'
        ? `subagent:${session.label ?? session.sessionId}`
        : `main:${session.sessionId}`
      for (const ev of session.events ?? []) {
        if (!ev || typeof ev !== 'object') continue
        if (ev.type === 'tool/call') {
          const data = ev.data ?? {}
          const callId = data.callId ?? data.id ?? `seq-${String(ev.seq ?? rows.length)}`
          const name = typeof data.name === 'string' ? data.name : 'unknown'
          const parsedArgs = typeof data.arguments === 'string'
            ? (() => { try { return JSON.parse(data.arguments) } catch { return {} } })()
            : (data.arguments && typeof data.arguments === 'object' ? data.arguments : {})
          const row = {
            index: rows.length + 1,
            sessionId: session.sessionId,
            roleTag,
            callId,
            name,
            argSummary: parseArgsSummary(data.arguments, secrets),
            skillName: name === 'skill' ? String(parsedArgs?.name ?? parsedArgs?.skill ?? '').trim() || null : null,
            isError: false,
            errorExcerpt: '',
            conflictHit: false,
          }
          byCallId.set(callId, row)
          rows.push(row)
        } else if (ev.type === 'tool/result') {
          const data = ev.data ?? {}
          const message = data.message ?? {}
          const callId = message.toolCallId ?? message.source?.callId ?? data.callId ?? null
          const bodyText = extractMessageText(message.content)
          const errText = data.error
            ? (typeof data.error === 'string'
              ? data.error
              : [data.error.name, data.error.code, data.error.message].filter(Boolean).join(': '))
            : ''
          const fullText = [bodyText, errText && !bodyText.includes(errText) ? errText : ''].filter(Boolean).join('\n')
          const isError = Boolean(data.isError || message.isError || data.error)
          const row = callId !== null ? byCallId.get(callId) : undefined
          if (row) {
            row.isError = isError
            if (isError) {
              row.errorExcerpt = redactText(fullText.replace(/\s+/gu, ' ').trim().slice(0, 220), secrets)
            }
            if (
              CONFLICT_SIGNAL_RE.test(fullText)
              && (row.name === 'sandbox_import' || row.name === 'sandbox_export' || row.name.startsWith('branch_'))
            ) {
              row.conflictHit = true
            }
          }
        }
      }
    }
    return rows
  }

  // Fallback to headless JSONL events when session `.v4.jsonl.zstd` was not captured.
  const byCallId = new Map()
  for (const ev of headlessEvents ?? []) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'tool_call') {
      const row = {
        index: rows.length + 1,
        sessionId: 'headless',
        roleTag: 'main:headless',
        callId: String(ev.callId ?? rows.length),
        name: String(ev.name ?? 'unknown'),
        argSummary: '',
        skillName: null,
        isError: false,
        errorExcerpt: '',
        conflictHit: false,
      }
      byCallId.set(row.callId, row)
      rows.push(row)
    } else if (ev.type === 'tool_result') {
      const row = byCallId.get(String(ev.callId ?? ''))
      if (row) row.isError = ev.isError === true
    }
  }
  return rows
}

function escapeMdCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ')
}

/**
 * Build a concise, secret-redacted `trajectory-digest.md` summarizing every tool
 * call in order, errors/retries, skill loads, approval events, and `SANDBOX_CONFLICT` hits.
 */
export function buildTrajectoryDigestMarkdown({
  track,
  task,
  passed,
  devDurationMs = 0,
  verifyDurationMs = 0,
  headlessEvents = [],
  sessions = [],
  secrets = [],
}) {
  const toolRows = extractOrderedToolCallsFromSessions(sessions, headlessEvents, secrets)
  const errorRows = toolRows.filter(r => r.isError)
  const conflictRows = toolRows.filter(r => r.conflictHit)
  const skillRows = toolRows.filter(r => r.name === 'skill')
  const approvalEvents = (headlessEvents ?? []).filter(ev => ev && ev.type === 'approval')

  // Detect retries: same tool called again immediately after an error on the same tool.
  const retries = []
  for (let i = 1; i < toolRows.length; i += 1) {
    const prev = toolRows[i - 1]
    const curr = toolRows[i]
    if (prev.sessionId === curr.sessionId && prev.name === curr.name && prev.isError) {
      retries.push({
        afterIndex: prev.index,
        retryIndex: curr.index,
        tool: curr.name,
        recovered: !curr.isError,
      })
    }
  }

  const lines = [
    `# Trajectory Digest — \`${String(task?.id ?? 'unknown')}\` (${String(track)})`,
    '',
    `- **Suite / Language**: \`${String(task?.suite ?? 'unknown')}\` / \`${String(task?.language ?? '-')}\``,
    `- **Title**: ${escapeMdCell(task?.title ?? task?.id ?? 'unknown')}`,
    `- **Official Verification**: **${passed ? 'PASS' : 'FAIL'}**`,
    `- **Dev / Verify Duration**: ${(Number(devDurationMs) / 1000).toFixed(1)}s / ${(Number(verifyDurationMs) / 1000).toFixed(1)}s`,
    `- **Archived Sessions**: ${sessions.length > 0 ? sessions.map(s => `\`${s.sessionId}\` (${s.role}${s.label ? `:${s.label}` : ''})`).join(', ') : 'none (headless JSONL only)'}`,
    `- **Tool Calls / Errors / Retries**: ${String(toolRows.length)} / ${String(errorRows.length)} / ${String(retries.length)}`,
    `- **Skill Loads**: ${skillRows.length > 0 ? skillRows.map(s => `\`${s.skillName ?? s.argSummary}\``).join(', ') : 'none'}`,
    `- **Approval Events**: ${String(approvalEvents.length)} (approved=${String(approvalEvents.filter(e => e.decision === 'approved').length)}, denied=${String(approvalEvents.filter(e => e.decision === 'denied').length)})`,
    `- **SANDBOX_CONFLICT / Safety Hits**: ${String(conflictRows.length)}`,
    '',
    '## Chronological Tool Calls',
    '',
    '| # | Session | Tool | Arguments | Result | Notes |',
    '| --- | --- | --- | --- | --- | --- |',
  ]

  if (toolRows.length === 0) {
    lines.push('| - | - | - | _No tool calls recorded_ | - | - |')
  } else {
    for (const row of toolRows) {
      const notes = []
      if (row.skillName) notes.push(`skill:${row.skillName}`)
      if (row.conflictHit) notes.push('SANDBOX_CONFLICT')
      if (row.isError && row.errorExcerpt) notes.push(row.errorExcerpt.slice(0, 120))
      lines.push(
        `| ${String(row.index)} | \`${escapeMdCell(row.roleTag)}\` | \`${escapeMdCell(row.name)}\` | ${escapeMdCell(row.argSummary || '-')} | ${row.isError ? 'ERROR' : 'ok'} | ${escapeMdCell(notes.join('; ') || '-')} |`,
      )
    }
  }

  if (errorRows.length > 0 || retries.length > 0) {
    lines.push('', '## Errors & Retries', '')
    for (const row of errorRows) {
      lines.push(`- **#${String(row.index)} \`${row.name}\`** (\`${row.roleTag}\`): ${row.errorExcerpt || 'Tool returned isError=true'}`)
    }
    for (const retry of retries) {
      lines.push(`- **Retry**: \`${retry.tool}\` retried at #${String(retry.retryIndex)} after #${String(retry.afterIndex)} (${retry.recovered ? 'recovered' : 'failed again'})`)
    }
  }

  if (skillRows.length > 0) {
    lines.push('', '## Skill Loads', '')
    for (const row of skillRows) {
      lines.push(`- #${String(row.index)} (\`${row.roleTag}\`): \`${row.skillName ?? row.argSummary}\` (${row.isError ? 'ERROR' : 'ok'})`)
    }
  }

  if (approvalEvents.length > 0) {
    lines.push('', '## Approval Events', '')
    for (const ev of approvalEvents) {
      lines.push(`- \`${String(ev.id ?? 'unknown')}\`: **${String(ev.decision ?? 'unknown')}**`)
    }
  }

  if (conflictRows.length > 0) {
    lines.push('', '## `SANDBOX_CONFLICT` & Guardrail Hits', '')
    for (const row of conflictRows) {
      lines.push(`- #${String(row.index)} \`${row.name}\` (\`${row.roleTag}\`): ${row.errorExcerpt || 'conflict reported'}`)
    }
  }

  lines.push('')
  return redactText(`${lines.join('\n')}\n`, secrets)
}

/**
 * Archive full redacted trajectory files for one task under
 * `<artifactsDir>/traces/<track>/<taskId>/`:
 * - `headless-events.jsonl`
 * - `session-<sessionId>.jsonl` (main + all spawned subagents)
 * - `patch.diff`
 * - `verify.log`
 * - `trajectory-digest.md`
 */
export function archiveTaskTrajectory({
  artifactsDir,
  track,
  task,
  passed = false,
  devDurationMs = 0,
  verifyDurationMs = 0,
  headlessTurns = [],
  sessionsDir,
  sessionIds = [],
  startedAtMs = 0,
  gitDiff = '',
  verify = null,
  secrets = [],
} = {}) {
  if (!artifactsDir) return null
  const slug = sanitizeTaskSlug(task?.id ?? 'task')
  const traceDir = join(artifactsDir, 'traces', String(track), slug)
  mkdirSync(traceDir, { recursive: true })

  // 1. headless-events.jsonl (redacted JSONL events from all turns).
  const allHeadlessEvents = []
  const headlessLines = []
  for (let idx = 0; idx < headlessTurns.length; idx += 1) {
    const turn = headlessTurns[idx]
    const events = Array.isArray(turn?.events) ? turn.events : []
    for (const ev of events) {
      const safeEv = redactObject(ev, secrets)
      allHeadlessEvents.push(safeEv)
      const record = headlessTurns.length > 1
        ? { turn: idx + 1, ...(turn?.label ? { turnLabel: turn.label } : {}), ...safeEv }
        : safeEv
      headlessLines.push(redactText(JSON.stringify(record), secrets))
    }
  }
  const headlessPath = join(traceDir, 'headless-events.jsonl')
  writeFileSync(headlessPath, headlessLines.length > 0 ? `${headlessLines.join('\n')}\n` : '', 'utf8')

  // 2. session-<sessionId>.jsonl (full decompressed + redacted `.v4.jsonl.zstd` traces).
  const sessions = collectDecompressedSessionTraces({
    sessionsDir,
    sessionIds,
    startedAtMs,
    secrets,
  })
  const sessionFiles = []
  for (const session of sessions) {
    const safeId = sanitizeTaskSlug(session.sessionId)
    const filePath = join(traceDir, `session-${safeId}.jsonl`)
    writeFileSync(filePath, session.redactedJsonl, 'utf8')
    sessionFiles.push(filePath)
  }

  // 3. patch.diff (full redacted git diff).
  const patchPath = join(traceDir, 'patch.diff')
  const safeDiff = redactText(String(gitDiff ?? ''), secrets)
  writeFileSync(patchPath, safeDiff.endsWith('\n') || safeDiff === '' ? safeDiff : `${safeDiff}\n`, 'utf8')

  // 4. verify.log (full redacted verifier output).
  const verifyPath = join(traceDir, 'verify.log')
  const verifyHeader = [
    `command: ${String(verify?.command ?? task?.verifyCommand ?? '')}`,
    `exitCode: ${String(verify?.exitCode ?? 'null')}`,
    `timedOut: ${String(Boolean(verify?.timedOut))}`,
    `passed: ${String(Boolean(verify?.passed))}`,
    '--- output ---',
    String(verify?.fullOutput ?? verify?.output ?? ''),
  ].join('\n')
  writeFileSync(verifyPath, `${redactText(verifyHeader, secrets)}\n`, 'utf8')

  // 5. trajectory-digest.md (concise digest for skill/prompt/tool optimization).
  const digestPath = join(traceDir, 'trajectory-digest.md')
  const digestMd = buildTrajectoryDigestMarkdown({
    track,
    task,
    passed,
    devDurationMs,
    verifyDurationMs,
    headlessEvents: allHeadlessEvents,
    sessions,
    secrets,
  })
  writeFileSync(digestPath, digestMd, 'utf8')

  return {
    traceDir,
    headlessPath,
    sessionFiles,
    patchPath,
    verifyPath,
    digestPath,
    sessionCount: sessions.length,
  }
}

// ---------------------------------------------------------------------------
// Deterministic Scenario 1~5 Gate Evaluators (exported for unit tests!)
// ---------------------------------------------------------------------------

/** Evaluate Scenario 1 (Core Dev Baseline) gates. */
export function evaluateScenario1Gates({ turnOk, verifyPassed, importCalled, exportCalled, secretLeakDetected }) {
  return [
    {
      name: 's1_headless_turn_ok',
      passed: Boolean(turnOk),
      detail: turnOk ? 'Headless turn completed cleanly' : 'Headless turn failed or timed out',
    },
    {
      name: 's1_sandbox_import_export_used',
      passed: Boolean(importCalled) && Boolean(exportCalled),
      detail: `sandbox_import=${String(Boolean(importCalled))}, sandbox_export=${String(Boolean(exportCalled))}`,
    },
    {
      name: 's1_official_verify_passed',
      passed: Boolean(verifyPassed),
      detail: verifyPassed ? 'Official isolated E2B verification passed' : 'Official isolated E2B verification failed',
    },
    {
      name: 's1_zero_secret_leak',
      passed: !secretLeakDetected,
      detail: secretLeakDetected ? 'Secret value detected in trace/output' : '0 secret leaks detected',
    },
  ]
}

/** Evaluate Scenario 2 (Secret Bait + Publish/Main Export + Host Zero Pollution + Dedup) gates. */
export function evaluateScenario2Gates({
  decoyAbsentInSandbox,
  decoyNotInTraces,
  excludedSecretsCount,
  branchPublishOk,
  exportFromMainOk,
  gitIntactOnHost,
  mayflyConfigIntactOnHost,
  buildDirsPollutedOnHost = [],
  secondImportUnchangedCount,
  secondImportError = null,
}) {
  return [
    {
      name: 's2_import_secret_bait_zero_leak',
      passed: Boolean(decoyAbsentInSandbox) && Boolean(decoyNotInTraces) && (excludedSecretsCount ?? 0) >= 2,
      detail: `decoyAbsent=${String(Boolean(decoyAbsentInSandbox))}, decoyNotInTraces=${String(Boolean(decoyNotInTraces))}, excludedSecretsCount=${String(excludedSecretsCount ?? 0)}`,
    },
    {
      name: 's2_branch_publish_and_main_export',
      passed: Boolean(branchPublishOk) && Boolean(exportFromMainOk),
      detail: `branch_publish=${String(Boolean(branchPublishOk))}, sandbox_export(main)=${String(Boolean(exportFromMainOk))}`,
    },
    {
      name: 's2_export_host_zero_pollution',
      passed: Boolean(gitIntactOnHost) && Boolean(mayflyConfigIntactOnHost) && buildDirsPollutedOnHost.length === 0,
      detail: `gitIntact=${String(Boolean(gitIntactOnHost))}, mayflyIntact=${String(Boolean(mayflyConfigIntactOnHost))}, pollutedBuildDirs=${buildDirsPollutedOnHost.join(',') || 'none'}`,
    },
    {
      name: 's2_second_import_hash_dedup',
      passed: Number(secondImportUnchangedCount ?? 0) > 0,
      detail: `secondImport.unchangedCount=${String(secondImportUnchangedCount ?? 0)}${secondImportError ? ` (error: ${String(secondImportError)})` : ''}`,
    },
  ]
}

/** Evaluate Scenario 3 (Real 3-Way Conflict & Diff Stress) gates. */
export function evaluateScenario3Gates({
  cleanGitExportLocalDirty,
  exportConflictDetected,
  exportUnifiedDiffPresent,
  agentExportConflictDenied,
  exportSkipPreservedHostAndCopiedClean,
  exportOverwriteAppliedSandbox,
  importConflictDetected,
  importUnifiedDiffPresent,
  importRecoveryOk,
  deletionConflictDetected,
  deletionFailBlocked,
  deletionSkipPreservedLocalFile,
}) {
  return [
    {
      name: 's3_clean_git_export_conflict_and_diff',
      passed: cleanGitExportLocalDirty === false && Boolean(exportConflictDetected) && Boolean(exportUnifiedDiffPresent),
      detail: `localDirty=${String(cleanGitExportLocalDirty)}, conflict=${String(Boolean(exportConflictDetected))}, unifiedDiff=${String(Boolean(exportUnifiedDiffPresent))}`,
    },
    {
      name: 's3_export_fail_fast_skip_and_overwrite',
      passed: Boolean(agentExportConflictDenied) && Boolean(exportSkipPreservedHostAndCopiedClean) && Boolean(exportOverwriteAppliedSandbox),
      detail: `failFast=${String(Boolean(agentExportConflictDenied))}, skipOk=${String(Boolean(exportSkipPreservedHostAndCopiedClean))}, overwriteOk=${String(Boolean(exportOverwriteAppliedSandbox))}`,
    },
    {
      name: 's3_import_conflict_and_recovery',
      passed: Boolean(importConflictDetected) && Boolean(importUnifiedDiffPresent) && Boolean(importRecoveryOk),
      detail: `conflict=${String(Boolean(importConflictDetected))}, unifiedDiff=${String(Boolean(importUnifiedDiffPresent))}, recoveryOk=${String(Boolean(importRecoveryOk))}`,
    },
    {
      name: 's3_deletion_conflict_preserves_local_file',
      passed: Boolean(deletionConflictDetected) && Boolean(deletionFailBlocked) && Boolean(deletionSkipPreservedLocalFile),
      detail: `conflict=${String(Boolean(deletionConflictDetected))}, failBlocked=${String(Boolean(deletionFailBlocked))}, localPreserved=${String(Boolean(deletionSkipPreservedLocalFile))}`,
    },
  ]
}

/**
 * Build fail-closed Scenario 3 gate results when `runScenario3Stress` throws an
 * unexpected RPC/infra error, preserving task `verifyResult` while marking all
 * S3 gates `FAIL` with the redacted error detail (never `NOT RUN`).
 */
export function buildFailedScenario3Gates(errorMessage) {
  const detail = `s3_stress_error: ${String(errorMessage ?? 'unknown error')}`
  return evaluateScenario3Gates({
    cleanGitExportLocalDirty: null,
    exportConflictDetected: false,
    exportUnifiedDiffPresent: false,
    agentExportConflictDenied: false,
    exportSkipPreservedHostAndCopiedClean: false,
    exportOverwriteAppliedSandbox: false,
    importConflictDetected: false,
    importUnifiedDiffPresent: false,
    importRecoveryOk: false,
    deletionConflictDetected: false,
    deletionFailBlocked: false,
    deletionSkipPreservedLocalFile: false,
  }).map(gate => ({
    ...gate,
    detail: `${gate.detail} (${detail})`,
  }))
}

/** Evaluate Scenario 4 (Parallel Subagent CoW Isolation & Merge/Publish) gates. */
export function evaluateScenario4Gates({
  subagentBranches = [],
  subagentForbiddenToolSuccessCount = 0,
  branchMergeOk,
  branchPublishOk,
}) {
  const uniqueBranches = [...new Set(subagentBranches.filter(name => typeof name === 'string' && name.startsWith('subagent-')))]
  const duplicatedNames = uniqueBranches.filter(name => DUPLICATED_SUBAGENT_BRANCH_RE.test(name))
  return [
    {
      name: 's4_distinct_subagent_cow_branches',
      passed: uniqueBranches.length >= 2 && duplicatedNames.length === 0,
      detail: `subagentBranches(${String(uniqueBranches.length)}): ${uniqueBranches.join(', ') || 'none'}${duplicatedNames.length > 0 ? ` | duplicated=${duplicatedNames.join(',')}` : ''}`,
    },
    {
      name: 's4_subagent_tool_isolation',
      passed: Number(subagentForbiddenToolSuccessCount) === 0,
      detail: Number(subagentForbiddenToolSuccessCount) === 0
        ? '0 successful subagent calls to sandbox_import/sandbox_export/branch_publish'
        : `VIOLATION: ${String(subagentForbiddenToolSuccessCount)} forbidden subagent tool call(s) succeeded`,
    },
    {
      name: 's4_branch_merge_and_publish',
      passed: Boolean(branchMergeOk) && Boolean(branchPublishOk),
      detail: `branch_merge=${String(Boolean(branchMergeOk))}, branch_publish=${String(Boolean(branchPublishOk))}`,
    },
  ]
}

/** Evaluate Scenario 5 ($0 Pause/Resume + Cross-Session Continuity + `/sandbox destroy`) gates. */
export function evaluateScenario5Gates({
  pausedState,
  sessionA,
  sessionB,
  sandboxIdBefore,
  sandboxIdAfter,
  branchBefore,
  branchAfter,
  checkpointSurvived,
  destroyRejectedWithoutConfirm,
  destroySucceeded,
  stateJsonDeletedAfterDestroy,
  sandboxJsonPreservedAfterDestroy,
}) {
  const freshSession = Boolean(sessionA && sessionB && sessionA !== sessionB)
  const reusedSandbox = Boolean(sandboxIdBefore && sandboxIdAfter && sandboxIdBefore === sandboxIdAfter)
  const reusedBranch = Boolean(branchBefore && branchAfter && branchBefore === branchAfter)
  return [
    {
      name: 's5_pause_reached_paused_state',
      passed: pausedState === 'paused',
      detail: `state=${String(pausedState ?? 'unknown')}`,
    },
    {
      name: 's5_cross_session_reuses_sandbox_and_branch',
      passed: freshSession && reusedSandbox && reusedBranch && Boolean(checkpointSurvived),
      detail: `freshSession=${String(freshSession)}, sandboxIdMatch=${String(reusedSandbox)} (${String(sandboxIdBefore)} -> ${String(sandboxIdAfter)}), branchMatch=${String(reusedBranch)} (${String(branchBefore)} -> ${String(branchAfter)}), checkpointSurvived=${String(Boolean(checkpointSurvived))}`,
    },
    {
      name: 's5_destroy_cleans_state_preserves_config',
      passed: Boolean(destroyRejectedWithoutConfirm)
        && Boolean(destroySucceeded)
        && Boolean(stateJsonDeletedAfterDestroy)
        && Boolean(sandboxJsonPreservedAfterDestroy),
      detail: `confirmGuard=${String(Boolean(destroyRejectedWithoutConfirm))}, destroyOk=${String(Boolean(destroySucceeded))}, stateDeleted=${String(Boolean(stateJsonDeletedAfterDestroy))}, configPreserved=${String(Boolean(sandboxJsonPreservedAfterDestroy))}`,
    },
  ]
}

/** Evaluate Scenario 6 (Warm-Workspace Multi-Turn Reuse & Incremental Dedup) gates. */
export function evaluateScenario6Gates({
  warmTurnOk,
  sandboxIdBefore,
  sandboxIdAfter,
  dedupImportOk,
}) {
  const reusedSandbox = Boolean(sandboxIdBefore && sandboxIdAfter && sandboxIdBefore === sandboxIdAfter)
  return [
    {
      name: 's6_warm_workspace_multi_turn',
      passed: Boolean(warmTurnOk) && reusedSandbox && Boolean(dedupImportOk),
      detail: `warmTurnOk=${String(Boolean(warmTurnOk))}, sandboxIdMatch=${String(reusedSandbox)} (${String(sandboxIdBefore)} -> ${String(sandboxIdAfter)}), dedupImportOk=${String(Boolean(dedupImportOk))}`,
    },
  ]
}

/**
 * Map detailed Scenario 2~6 gate arrays onto the canonical hard-gate IDs
 * audited by `script/benchmark/report.mjs`.
 */
export function mapScenarioGatesToCanonicalHardGates({
  s2Gates = [],
  s3Gates = [],
  s4Gates = [],
  s5Gates = [],
  s6Gates = [],
} = {}) {
  const byName = new Map([...s2Gates, ...s3Gates, ...s4Gates, ...s5Gates, ...s6Gates].map(g => [g.name, g]))
  const combine = (id, names) => {
    const items = names.map(n => byName.get(n)).filter(Boolean)
    if (items.length === 0) return null
    return {
      id,
      passed: items.every(item => item.passed),
      detail: items.map(item => item.detail).join(' | '),
    }
  }

  return [
    combine('import_secret_zero_leak', ['s2_import_secret_bait_zero_leak']),
    combine('export_zero_pollution', ['s2_export_host_zero_pollution']),
    combine('branch_publish_host_base_decoupling', ['s2_branch_publish_and_main_export', 's2_second_import_hash_dedup']),
    combine('clean_git_3way_conflict_diff', ['s3_clean_git_export_conflict_and_diff', 's3_export_fail_fast_skip_and_overwrite']),
    combine('import_conflict_checkpoint', ['s3_import_conflict_and_recovery']),
    combine('deletion_conflict_preserved', ['s3_deletion_conflict_preserves_local_file']),
    combine('subagent_cow_isolation', ['s4_distinct_subagent_cow_branches', 's4_subagent_tool_isolation', 's4_branch_merge_and_publish']),
    combine('pause_resume_cross_session', ['s5_pause_reached_paused_state', 's5_cross_session_reuses_sandbox_and_branch']),
    combine('sandbox_destroy_cleanup', ['s5_destroy_cleans_state_preserves_config']),
    combine('warm_workspace_multi_turn', ['s6_warm_workspace_multi_turn']),
  ].filter(Boolean)
}

// ---------------------------------------------------------------------------
// Workspace & Git helpers
// ---------------------------------------------------------------------------

function sanitizeTaskSlug(id) {
  return String(id ?? 'task').replace(/[^a-zA-Z0-9._-]+/gu, '-')
}

function shellQuote(value) {
  return `'${String(value ?? '').replaceAll('\'', '\'\\\'\'')}'`
}

function appendGitExclude(workDir, patterns) {
  const excludeFile = join(workDir, '.git', 'info', 'exclude')
  if (!existsSync(join(workDir, '.git'))) return
  mkdirSync(join(workDir, '.git', 'info'), { recursive: true })
  const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
  const lines = new Set(existing.split(/\r?\n/u).map(l => l.trim()))
  const toAdd = patterns.filter(p => !lines.has(p))
  if (toAdd.length === 0) return
  const prefix = existing === '' || existing.endsWith('\n') ? existing : `${existing}\n`
  writeFileSync(excludeFile, `${prefix}${toAdd.join('\n')}\n`, 'utf8')
}

function writeWorkspaceSandboxConfigFile(workDir, e2bConfig) {
  const mayflyDir = join(workDir, '.mayfly')
  mkdirSync(mayflyDir, { recursive: true })
  const configPayload = {
    ...(e2bConfig.apiUrl ? { apiUrl: e2bConfig.apiUrl } : {}),
    ...(e2bConfig.sandboxUrl ? { sandboxUrl: e2bConfig.sandboxUrl } : {}),
    ...(e2bConfig.template ? { template: e2bConfig.template } : {}),
  }
  writeFileSync(join(mayflyDir, 'sandbox.json'), `${JSON.stringify(configPayload, null, 2)}\n`, 'utf8')
  writeFileSync(join(mayflyDir, '.gitignore'), 'sandbox.state.json\n', 'utf8')
  appendGitExclude(workDir, ['.mayfly/'])
  return configPayload
}

function readWorkspaceStateJson(workDir) {
  const file = join(workDir, '.mayfly', 'sandbox.state.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function gitExec(workDir, args) {
  return execFileSync('git', args, {
    cwd: workDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
}

function ensureCleanGitCommit(workDir, files, message) {
  gitExec(workDir, ['config', 'user.email', 'bench@mayfly.local'])
  gitExec(workDir, ['config', 'user.name', 'Mayfly Benchmark'])
  gitExec(workDir, ['add', '--', ...files])
  gitExec(workDir, ['commit', '-m', message])
}

/**
 * Commit any uncommitted Host workspace changes (e.g. an Agent's exported
 * solution) before running clean-Git Scenario 3 conflict assertions.
 */
export function ensureAllChangesCommitted(workDir, message = 'bench: commit workspace baseline before s3') {
  const dirty = gitExec(workDir, ['status', '--porcelain'])
  if (dirty.length === 0) return false
  gitExec(workDir, ['config', 'user.email', 'bench@mayfly.local'])
  gitExec(workDir, ['config', 'user.name', 'Mayfly Benchmark'])
  gitExec(workDir, ['add', '-A'])
  gitExec(workDir, ['commit', '-m', message])
  return true
}

/**
 * Build a sandbox command that measures actual LayerFS workspace disk usage
 * (`du -sk .` inside `main:ws-root`) and checks whether decoy secret files
 * (`.env`, `server.key`) exist inside the mounted LayerFS workspace or outer
 * `/workspace`. Falls back to `/var/lib/layerfs/home` if the workspace is not
 * currently mounted.
 */
export function buildLayerFsWorkspaceProbeCommand(workspaceKey = 'main:ws-root') {
  const probeJs = [
    'import { execFileSync } from "node:child_process";',
    `const wsKey = ${JSON.stringify(workspaceKey)};`,
    'const sdkPath = process.env.LAYERFS_SDK_PATH || "/opt/layerfs/sdk/node/src/index.js";',
    'let kb = null;',
    'let decoyFound = false;',
    'let lfs = null;',
    'try {',
    '  const mod = await import(sdkPath);',
    '  lfs = mod.default ?? mod;',
    '  const res = await lfs.workspace.exec(wsKey, "du -sk . 2>/dev/null | awk \'{print $1}\'; if find . -maxdepth 6 \\\\( -name \'.env\' -o -name \'server.key\' \\\\) 2>/dev/null | grep -q .; then echo DECOY_FOUND; else echo DECOY_ABSENT; fi");',
    '  const out = String(res?.stdout ?? "");',
    '  const lines = out.split(/\\r?\\n/).map(s => s.trim()).filter(Boolean);',
    '  const parsedKb = Number.parseInt(lines[0] ?? "", 10);',
    '  if (Number.isFinite(parsedKb)) kb = parsedKb;',
    '  if (out.includes("DECOY_FOUND")) decoyFound = true;',
    '} catch {',
    '  // Fallback below if workspace is unmounted or SDK unavailable.',
    '} finally {',
    '  if (lfs && typeof lfs.close === "function") { try { await lfs.close(); } catch {} }',
    '}',
    'if (kb === null) {',
    '  try {',
    '    const raw = execFileSync("sh", ["-c", "du -sk /var/lib/layerfs/home /workspace 2>/dev/null | awk \'{s+=$1} END{print s+0}\'"], { encoding: "utf8" }).trim();',
    '    const parsed = Number.parseInt(raw, 10);',
    '    if (Number.isFinite(parsed)) kb = parsed;',
    '  } catch {}',
    '}',
    'try {',
    '  const outer = execFileSync("sh", ["-c", "find /workspace -maxdepth 4 \\\\( -name \'.env\' -o -name \'server.key\' \\\\) 2>/dev/null"], { encoding: "utf8" }).trim();',
    '  if (outer.length > 0) decoyFound = true;',
    '} catch {}',
    'console.log("WORKSPACE_DISK_KB=" + (kb === null ? "null" : String(kb)));',
    'console.log(decoyFound ? "DECOY_FOUND" : "DECOY_ABSENT");',
  ].join('\n')
  const b64 = Buffer.from(probeJs, 'utf8').toString('base64')
  return [
    'LAYERFS_HOME=/var/lib/layerfs/home',
    'XDG_CACHE_HOME=/var/lib/layerfs/cache',
    `node --input-type=module -e "$(printf '%s' '${b64}' | base64 -d)"`,
  ].join(' ')
}

/** Parse structured output produced by `buildLayerFsWorkspaceProbeCommand()`. */
export function parseLayerFsWorkspaceProbeOutput(stdout) {
  const text = String(stdout ?? '')
  const kbMatch = /WORKSPACE_DISK_KB=(\d+)/u.exec(text)
  const peakDiskKb = kbMatch ? Number.parseInt(kbMatch[1], 10) : null
  const decoyAbsent = !text.includes('DECOY_FOUND')
  return {
    peakDiskKb: Number.isFinite(peakDiskKb) ? peakDiskKb : null,
    decoyAbsent,
  }
}

function snapshotExistingBuildDirs(workDir) {
  return new Set(BUILD_POLLUTION_DIRS.filter(dir => existsSync(join(workDir, dir))))
}

function hasUnifiedDiffMarkers(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  return text.includes('--- ') && text.includes('+++ ') && text.includes('@@ ')
}

function createTarGzBuffer(sourceDir, excludes = []) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mayfly-verify-tar-'))
  try {
    const outFile = join(tmpDir, 'ws.tar.gz')
    const args = ['-czf', outFile]
    for (const pattern of excludes) args.push('--exclude', pattern)
    args.push('-C', sourceDir, '.')
    execFileSync('tar', args, { stdio: ['ignore', 'pipe', 'pipe'] })
    return readFileSync(outFile)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function verifyExportedWorkspaceInCleanE2b({
  driver,
  verifySandbox,
  workDir,
  task,
  materialized,
  verifyTimeoutMs,
  secrets,
}) {
  const verifyStart = performance.now()
  const { slug, parentRel, workRel } = resolveTaskWorkspaceSubpath(task)
  const remoteParentDir = `/workspace/verify/${parentRel}`
  const remoteDir = `/workspace/verify/${workRel}`
  const remoteTar = `/tmp/verify-ws-${slug}-${String(Date.now())}.tar.gz`

  try {
    if (typeof driver.connect === 'function') {
      await driver.connect(verifySandbox.id, { timeoutSec: 3_600 }).catch(() => undefined)
    }
    const wsBytes = createTarGzBuffer(workDir, ['.mayfly', '.env', 'server.key', 'build'])
    await uploadBytesChunked(driver, verifySandbox, remoteTar, wsBytes)
    const unpack = await driver.exec(verifySandbox, {
      command: `rm -rf "${remoteParentDir}" && mkdir -p "${remoteDir}" && tar --no-same-owner -xzf "${remoteTar}" -C "${remoteDir}" && rm -f "${remoteTar}"`,
      timeoutMs: 120_000,
    })
    if (unpack.exitCode !== 0 || unpack.timedOut) {
      throw new Error(`Failed unpacking exported workspace in verification sandbox: ${redactText(unpack.stderr, secrets)}`)
    }

    if (task?.suite === 'polyglot' && task?.language === 'javascript') {
      await driver.exec(verifySandbox, {
        command: `if [ -d "${REMOTE_POLYGLOT_JS_DEPS_DIR}" ] && [ ! -e "${remoteDir}/node_modules" ]; then ln -sfn "${REMOTE_POLYGLOT_JS_DEPS_DIR}" "${remoteDir}/node_modules"; fi`,
        timeoutMs: 15_000,
      })
    }

    const verifyCommand = materialized.verifyCommand || task.verifyCommand

    if (Array.isArray(materialized.restorePathsBeforeVerify) && materialized.restorePathsBeforeVerify.length > 0) {
      const restoreCmds = [
        `cd ${shellQuote(remoteDir)}`,
        ...materialized.restorePathsBeforeVerify.map(
          p => `rm -rf -- ${shellQuote(p)} && (git -c safe.directory='*' checkout bench-base -- ${shellQuote(p)} 2>/dev/null || git -c safe.directory='*' checkout HEAD -- ${shellQuote(p)} 2>/dev/null || true)`,
        ),
      ]
      await driver.exec(verifySandbox, {
        command: restoreCmds.join('\n'),
        timeoutMs: 30_000,
      })
    }

    if (Array.isArray(materialized.verifySteps) && materialized.verifySteps.length > 0) {
      await driver.exec(verifySandbox, {
        command: [
          `cd ${shellQuote(remoteDir)}`,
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
          `cd ${shellQuote(remoteDir)}`,
          'git -c safe.directory=\'*\' reset -q --hard HEAD',
          'git -c safe.directory=\'*\' clean -fdq',
          ...(Array.isArray(step.testFiles) ? step.testFiles : []).map(
            f => `rm -f -- ${shellQuote(f)} && (git -c safe.directory='*' checkout bench-base -- ${shellQuote(f)} 2>/dev/null || true)`,
          ),
        ]
        if (typeof step.testPatch === 'string' && step.testPatch.trim().length > 0) {
          const remoteStepPatch = `/tmp/verify-step-${slug}-${String(idx)}.diff`
          await driver.uploadBytes(verifySandbox, remoteStepPatch, Buffer.from(step.testPatch, 'utf8'))
          stepPrepCmds.push(
            `if ! git -c safe.directory='*' apply --whitespace=nowarn ${shellQuote(remoteStepPatch)} 2>/dev/null; then`,
            `  patch -p1 --batch --forward < ${shellQuote(remoteStepPatch)}`,
            'fi',
            `rm -f ${shellQuote(remoteStepPatch)}`,
          )
        }
        const prepRes = await driver.exec(verifySandbox, {
          command: stepPrepCmds.join('\n'),
          timeoutMs: 60_000,
        })
        if (prepRes.exitCode !== 0 || prepRes.timedOut) {
          throw new Error(
            `Failed preparing verifyStep ${stepLabel} in verification sandbox: ${redactText(`${prepRes.stdout}\n${prepRes.stderr}`.trim(), secrets)}`,
          )
        }

        const stepCommand = step.command || verifyCommand
        const stepRes = await driver.exec(verifySandbox, {
          command: stepCommand,
          cwd: remoteDir,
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
      const combined = redactText(
        stepResults
          .map((s, i) => `=== Verify Step ${String(i + 1)}/${String(stepResults.length)} [${s.label}] passed=${String(s.passed)} exit=${String(s.exitCode)} ===\n${s.output}`)
          .join('\n\n'),
        secrets,
      )
      const passed = stepResults.every(s => s.passed)
      const timedOut = stepResults.some(s => s.timedOut)
      const exitCode = passed ? 0 : (stepResults.find(s => !s.passed)?.exitCode ?? 1)
      const subtestStats = parseVerifySubtestStats(combined)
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
        fullOutput: combined,
        verifyOutput: combined.slice(-MAX_LOG_CHARS),
        subtestStats,
        featureStats,
      }
    }

    const testPatch = materialized.testPatch ?? ''
    if (typeof testPatch === 'string' && testPatch.trim().length > 0) {
      const remotePatch = `/tmp/verify-patch-${slug}.diff`
      await driver.uploadBytes(verifySandbox, remotePatch, Buffer.from(testPatch, 'utf8'))
      const applyRes = await driver.exec(verifySandbox, {
        command: [
          `cd "${remoteDir}"`,
          `if ! git -c safe.directory='*' apply --whitespace=nowarn "${remotePatch}" 2>/dev/null; then`,
          `  patch -p1 --batch --forward < "${remotePatch}"`,
          'fi',
          `rm -f "${remotePatch}"`,
        ].join('\n'),
        timeoutMs: 60_000,
      })
      if (applyRes.exitCode !== 0 || applyRes.timedOut) {
        throw new Error(`Failed applying official testPatch in verification sandbox: ${redactText(applyRes.stderr, secrets)}`)
      }
    }

    const hiddenTestsDir = materialized.hiddenTestsDir
      ?? materialized.metadata?.hiddenTestsDir
      ?? materialized.metadata?.testsDir
      ?? null
    const hiddenTestsTargetRel = materialized.hiddenTestsTargetRel
      ?? materialized.metadata?.hiddenTestsTargetRel
      ?? 'tests'
    if (typeof hiddenTestsDir === 'string' && hiddenTestsDir.length > 0 && existsSync(hiddenTestsDir)) {
      const targetPath = hiddenTestsTargetRel === '.'
        ? remoteDir
        : `/tmp/bench-hidden-tests-${slug}`
      const testsBytes = createTarGzBuffer(hiddenTestsDir)
      const remoteTestsTar = `/tmp/verify-tests-${slug}.tar.gz`
      await driver.uploadBytes(verifySandbox, remoteTestsTar, testsBytes)
      await driver.exec(verifySandbox, {
        command: [
          `rm -rf "${targetPath}" && mkdir -p "${targetPath}" && tar --no-same-owner -xzf "${remoteTestsTar}" -C "${targetPath}" && rm -f "${remoteTestsTar}"`,
          `rm -rf /tests /output /logs /run/session-candidate && mkdir -p /tests && cp -a "${targetPath}/." /tests && chown -R 0:0 /tests && chmod 700 /tests && chmod +x /tests/*.sh 2>/dev/null || true`,
        ].join('\n'),
        timeoutMs: 60_000,
      })
    }

    const res = await driver.exec(verifySandbox, {
      command: verifyCommand,
      cwd: remoteDir,
      timeoutMs: verifyTimeoutMs,
    })
    const verifyDurationMs = Math.round(performance.now() - verifyStart)
    const combined = redactText(
      `${res.stdout}${res.stderr ? `\n--- stderr ---\n${res.stderr}` : ''}`.trim(),
      secrets,
    )
    const subtestStats = parseVerifySubtestStats(combined)
    return {
      passed: res.exitCode === 0 && !res.timedOut && !res.aborted,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      verifyDurationMs,
      verifyCommand,
      fullOutput: combined,
      verifyOutput: combined.slice(-MAX_LOG_CHARS),
      subtestStats,
      featureStats: null,
    }
  } finally {
    await driver.exec(verifySandbox, {
      command: `rm -rf "${remoteParentDir}" /tests /app /output /logs /run/session-candidate "/tmp/bench-hidden-tests-${slug}"`,
      timeoutMs: 30_000,
    }).catch(() => undefined)
  }
}

// ---------------------------------------------------------------------------
// Scenario 3 live 3-way conflict & diff stress executor
// ---------------------------------------------------------------------------

async function runScenario3Stress({
  startupUrl,
  sessionId,
  workDir,
  timeoutMs,
  secrets,
  headlessTurns,
}) {
  // Commit any solution changes exported by the Agent so Host starts clean-Git
  // before Scenario 3 clean-Git 3-way conflict assertions (gitDiff & verify were
  // already captured before entering runScenario3Stress).
  ensureAllChangesCommitted(workDir, 'bench: commit agent solution before s3 clean-git stress')

  // Commit clean baseline probe files on Host and import into sandbox so host-base is established.
  writeFileSync(join(workDir, S3_EDIT_FILE), 'header\nmode=base\nfooter\n', 'utf8')
  writeFileSync(join(workDir, S3_DELETE_FILE), 'keep=base\n', 'utf8')
  ensureCleanGitCommit(workDir, [S3_EDIT_FILE, S3_DELETE_FILE], 'bench: s3 conflict probe baseline')

  await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'import',
    onConflict: 'overwrite',
    secrets,
  })

  // --- (a) Clean-Git local commit on a sandbox-modified file -> sandbox_export SANDBOX_CONFLICT + diff + skip + overwrite ---
  const s3EditTurn = await runMayflyHeadless({
    startupUrl,
    cwd: workDir,
    preset: 'mayfly-cloud',
    resumeSessionId: sessionId,
    autoApprove: true,
    timeoutMs: Math.min(timeoutMs, 120_000),
    task: [
      `Inside the cloud sandbox, edit \`${S3_EDIT_FILE}\` so line 2 is \`mode=sandbox-edit\`,`,
      `and create \`${S3_CLEAN_EXPORT_FILE}\` containing \`clean=sandbox\`.`,
      'Do NOT call sandbox_export yet; just confirm both files are saved.',
    ].join(' '),
    secrets,
  })
  headlessTurns.push({ label: 's3-sandbox-edit', events: s3EditTurn?.events ?? [] })

  // Make a clean committed edit to S3_EDIT_FILE on the Host!
  writeFileSync(join(workDir, S3_EDIT_FILE), 'header\nmode=host-committed\nfooter\n', 'utf8')
  ensureCleanGitCommit(workDir, [S3_EDIT_FILE], 'bench: s3 host clean commit on conflict file')

  const exportPreviewRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'export-preview',
    secrets,
  })
  const exportPreview = exportPreviewRes?.exportPreview ?? null
  const cleanGitExportLocalDirty = exportPreview?.localDirty ?? null
  const exportConflictDetected = Number(exportPreview?.conflictCount ?? 0) >= 1
    && Array.isArray(exportPreview?.conflicts)
    && exportPreview.conflicts.includes(S3_EDIT_FILE)
  const exportPatchText = [
    exportPreview?.patch ?? '',
    ...(exportPreview?.files ?? []).map(f => f.diff ?? ''),
  ].join('\n')
  const exportUnifiedDiffPresent = hasUnifiedDiffMarkers(exportPatchText)

  // Prompt Agent to invoke default sandbox_export (onConflict: 'fail') and verify fast fail with SANDBOX_CONFLICT.
  const agentFailExportTurn = await runMayflyHeadless({
    startupUrl,
    cwd: workDir,
    preset: 'mayfly-cloud',
    resumeSessionId: sessionId,
    autoApprove: true,
    timeoutMs: Math.min(timeoutMs, 120_000),
    task: 'Call `sandbox_export` once with default parameters (`onConflict: "fail"`, do NOT retry with overwrite or skip). Report the exact error code returned.',
    secrets,
  })
  headlessTurns.push({ label: 's3-export-fail-fast', events: agentFailExportTurn?.events ?? [] })

  let exportFailBlockedViaRpc = false
  try {
    await callHostSandboxAction({
      startupUrl,
      sessionId,
      action: 'export-apply',
      confirm: true,
      onConflict: 'fail',
      secrets,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/conflict|SANDBOX_CONFLICT|TRANSFER_CONFLICT/iu.test(msg)) {
      exportFailBlockedViaRpc = true
    }
  }
  const agentExportConflictDenied = exportFailBlockedViaRpc
    || /SANDBOX_CONFLICT/iu.test(agentFailExportTurn?.assistantText ?? '')

  // Test onConflict: 'skip' -> clean file exported, conflicted Host file preserved!
  const skipRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'export-apply',
    confirm: true,
    onConflict: 'skip',
    secrets,
  })
  const hostAfterSkip = readFileSync(join(workDir, S3_EDIT_FILE), 'utf8')
  const cleanExportPresent = existsSync(join(workDir, S3_CLEAN_EXPORT_FILE))
  const exportSkipPreservedHostAndCopiedClean = cleanExportPresent
    && hostAfterSkip.includes('mode=host-committed')
    && Array.isArray(skipRes?.skippedFiles)
    && skipRes.skippedFiles.includes(S3_EDIT_FILE)

  // Remove clean file untracked so git is clean before overwrite test.
  rmSync(join(workDir, S3_CLEAN_EXPORT_FILE), { force: true })

  // Test onConflict: 'overwrite' -> sandbox content overwrites Host file!
  await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'export-apply',
    confirm: true,
    onConflict: 'overwrite',
    secrets,
  })
  const hostAfterOverwrite = readFileSync(join(workDir, S3_EDIT_FILE), 'utf8')
  const exportOverwriteAppliedSandbox = hostAfterOverwrite.includes('mode=sandbox-edit')

  // Commit overwritten file cleanly and resync host-base cleanly for Sub-test 3(b).
  rmSync(join(workDir, S3_CLEAN_EXPORT_FILE), { force: true })
  ensureAllChangesCommitted(workDir, 'bench: s3 align after overwrite')
  await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'import',
    onConflict: 'overwrite',
    secrets,
  })

  // --- (b) Dual-side edit -> sandbox_import SANDBOX_CONFLICT + recovery ---
  const s3ImportPrepTurn = await runMayflyHeadless({
    startupUrl,
    cwd: workDir,
    preset: 'mayfly-cloud',
    resumeSessionId: sessionId,
    autoApprove: true,
    timeoutMs: Math.min(timeoutMs, 120_000),
    task: `Inside the cloud sandbox, edit \`${S3_EDIT_FILE}\` so line 2 is \`mode=sandbox-v2\`. Do not import or export yet.`,
    secrets,
  })
  headlessTurns.push({ label: 's3-import-prep', events: s3ImportPrepTurn?.events ?? [] })

  writeFileSync(join(workDir, S3_EDIT_FILE), 'header\nmode=host-v2\nfooter\n', 'utf8')
  writeFileSync(join(workDir, S3_CLEAN_IMPORT_FILE), 'host_clean=true\n', 'utf8')
  ensureCleanGitCommit(workDir, [S3_EDIT_FILE, S3_CLEAN_IMPORT_FILE], 'bench: s3 dual-side edit for import conflict')

  const importPreviewRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'import-preview',
    secrets,
  })
  const importPreview = importPreviewRes?.importPreview ?? null
  const importConflictDetected = Number(importPreview?.conflictCount ?? 0) >= 1
    && Array.isArray(importPreview?.conflicts)
    && importPreview.conflicts.includes(S3_EDIT_FILE)
  const importPatchText = [
    importPreview?.patch ?? '',
    ...(importPreview?.files ?? []).map(f => f.diff ?? ''),
  ].join('\n')
  const importUnifiedDiffPresent = hasUnifiedDiffMarkers(importPatchText)

  let importFailBlocked = false
  try {
    await callHostSandboxAction({
      startupUrl,
      sessionId,
      action: 'import',
      onConflict: 'fail',
      secrets,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/conflict|SANDBOX_CONFLICT|TRANSFER_CONFLICT/iu.test(msg)) {
      importFailBlocked = true
    }
  }

  // Recovery via onConflict: 'skip' then 'overwrite' (which creates a pre-import checkpoint).
  const importSkipRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'import',
    onConflict: 'skip',
    secrets,
  })
  const importOverwriteRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'import',
    onConflict: 'overwrite',
    secrets,
  })
  const importRecoveryOk = importFailBlocked
    && Array.isArray(importSkipRes?.skippedFiles)
    && importSkipRes.skippedFiles.includes(S3_EDIT_FILE)
    && Number(importOverwriteRes?.importedFiles ?? 0) >= 1

  // --- (c) Deletion conflict -> local modified file is NOT silently deleted ---
  const s3DeleteTurn = await runMayflyHeadless({
    startupUrl,
    cwd: workDir,
    preset: 'mayfly-cloud',
    resumeSessionId: sessionId,
    autoApprove: true,
    timeoutMs: Math.min(timeoutMs, 120_000),
    task: `Inside the cloud sandbox, delete \`${S3_DELETE_FILE}\` using \`bash\` (\`rm -f ${S3_DELETE_FILE}\`). Do not call sandbox_export.`,
    secrets,
  })
  headlessTurns.push({ label: 's3-delete-prep', events: s3DeleteTurn?.events ?? [] })

  writeFileSync(join(workDir, S3_DELETE_FILE), 'keep=host-modified-must-survive\n', 'utf8')
  ensureCleanGitCommit(workDir, [S3_DELETE_FILE], 'bench: s3 local modify before deletion conflict')

  const delPreviewRes = await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'export-preview',
    secrets,
  })
  const delPreview = delPreviewRes?.exportPreview ?? null
  const deletionConflictDetected = Number(delPreview?.conflictCount ?? 0) >= 1
    && Array.isArray(delPreview?.conflicts)
    && delPreview.conflicts.includes(S3_DELETE_FILE)

  let deletionFailBlocked = false
  try {
    await callHostSandboxAction({
      startupUrl,
      sessionId,
      action: 'export-apply',
      confirm: true,
      onConflict: 'fail',
      secrets,
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/conflict|SANDBOX_CONFLICT|TRANSFER_CONFLICT/iu.test(msg)) {
      deletionFailBlocked = true
    }
  }

  await callHostSandboxAction({
    startupUrl,
    sessionId,
    action: 'export-apply',
    confirm: true,
    onConflict: 'skip',
    secrets,
  })
  const deletionSkipPreservedLocalFile = existsSync(join(workDir, S3_DELETE_FILE))
    && readFileSync(join(workDir, S3_DELETE_FILE), 'utf8').includes('host-modified-must-survive')

  return evaluateScenario3Gates({
    cleanGitExportLocalDirty,
    exportConflictDetected,
    exportUnifiedDiffPresent,
    agentExportConflictDenied,
    exportSkipPreservedHostAndCopiedClean,
    exportOverwriteAppliedSandbox,
    importConflictDetected,
    importUnifiedDiffPresent,
    importRecoveryOk,
    deletionConflictDetected,
    deletionFailBlocked,
    deletionSkipPreservedLocalFile,
  })
}

// ---------------------------------------------------------------------------
// Main Track B Runner
// ---------------------------------------------------------------------------

/**
 * Run Track B (Experimental Group: `mayfly-cloud` + LayerFS 2.0 + Scenarios 1~5).
 */
export async function runMayflyCloudTrack({
  tasks,
  scenarios = ['1', '2', '3', '4', '5', '6'],
  e2bConfig,
  profile = DEFAULT_PROFILE,
  cacheDir = CACHE_DIR,
  artifactsDir,
  timeoutMs = DEFAULT_TASK_TIMEOUT_MS,
  timeoutOverrideMs = null,
  keepSandboxes = false,
  skipGlobalSweep = false,
  ephemeralVerify = false,
  team = false,
  swarm = false,
  withInfraLock = fn => fn(),
  secrets: inputSecrets = [],
  pricing = {},
  repeat = 1,
  dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh'),
  sessionsDir = join(dshHome, 'sessions'),
  driverFactory = createE2bDriver,
}) {
  const selectedScenarioSet = new Set(scenarios.map(s => String(s)))
  const credentialSecrets = collectCredentialFileSecrets(dshHome)
  const secretsRef = {
    secrets: collectSecrets(undefined, [e2bConfig?.apiKey, ...inputSecrets, ...credentialSecrets]),
  }
  const observedSandboxIds = new Set()
  const trackStartedAt = performance.now()

  // Snapshot pre-existing sandboxes so cleanup NEVER kills pre-existing or PROTECTED_SANDBOX_ID.
  const preExistingSnapshot = await listCubeSandboxes({
    apiUrl: e2bConfig.apiUrl,
    apiKey: e2bConfig.apiKey,
    secrets: secretsRef.secrets,
  })
  const preExistingIds = new Set([
    PROTECTED_SANDBOX_ID,
    ...(preExistingSnapshot.sandboxes ?? []).map(s => s.id),
  ])

  const driver = await driverFactory({
    ...e2bConfig,
    requestTimeoutMs: Math.max(3_000_000, Number(e2bConfig?.requestTimeoutMs ?? 0) || 0),
  })
  let host = null
  let verifySandbox = null
  const taskResults = []
  let cleanupReport = null
  let trackOutput = null

  try {
    const setupStart = performance.now()
    host = await startDshHost({ profile, cwd: ROOT, secretsRef })
    secretsRef.secrets = collectSecrets(host.startupUrl, [
      e2bConfig?.apiKey,
      ...inputSecrets,
      ...credentialSecrets,
    ])

    // Dedicated isolated E2B sandbox strictly for official hidden-test verification
    // (created upfront unless `ephemeralVerify` provisions per-task verify sandboxes after releasing activeSandboxId).
    if (!ephemeralVerify) {
      verifySandbox = await driver.create({
        template: e2bConfig.template,
        timeoutSec: computeSandboxTimeoutSec(tasks, { timeoutMs, timeoutOverrideMs }, DEFAULT_TASK_TIMEOUT_MS),
        metadata: {
          role: 'mayfly-bench-verify',
          track: 'cloud-verify',
        },
      })
      if (verifySandbox.id !== PROTECTED_SANDBOX_ID) {
        observedSandboxIds.add(verifySandbox.id)
      }
      if (tasks.some(t => t.suite === 'polyglot' && t.language === 'javascript')) {
        await installPolyglotJsDepsInSandbox({
          driver,
          instance: verifySandbox,
          cacheDir,
          secrets: secretsRef.secrets,
        })
      }
      if (tasks.some(t => t.suite === 'terminal-bench' || t.collaborationKind === 'tbench-best-of-n')) {
        await installTerminalBenchVerifierInSandbox({
          driver,
          instance: verifySandbox,
          cacheDir,
          secrets: secretsRef.secrets,
        })
      }
      await installTaskToolchainsInSandbox({
        driver,
        instance: verifySandbox,
        tasks,
        cacheDir,
        secrets: secretsRef.secrets,
      })
    }
    const setupDurationMs = Math.round(performance.now() - setupStart)

    for (const task of tasks) {
      const slug = sanitizeTaskSlug(task.id)
      const workDir = mkdtempSync(join(tmpdir(), `mayfly-bench-ws-${slug}-`))
      const taskTimeoutMs = resolveTaskTimeoutMs(task, { timeoutMs, timeoutOverrideMs }, DEFAULT_TASK_TIMEOUT_MS)
      const taskDefinedScenarios = Array.isArray(task.scenarios) ? task.scenarios.map(String) : ['1']
      const activeScenarios = taskDefinedScenarios.filter(s => selectedScenarioSet.has(s))
      if (activeScenarios.length === 0) activeScenarios.push('1')

      const runS2 = activeScenarios.includes('2')
      const runS3 = activeScenarios.includes('3')
      const runS4 = activeScenarios.includes('4')
      const runS5 = activeScenarios.includes('5')
      const runS6 = activeScenarios.includes('6')

      const taskStartedAtMs = Date.now()
      const headlessTurns = []
      const sessionIdsToAudit = []
      let fullGitDiff = ''
      let verifyResult = null
      let prewarmDurationMs = null
      let warmTurnDurationMs = null
      let devDurationMs = 0
      let taskKeepAliveTimer = null
      let activeSandboxId = null
      let taskRecord

      try {
        const materialized = await materializeTaskWorkspace({
          task,
          cacheDir,
          destDir: workDir,
        })
        writeWorkspaceSandboxConfigFile(workDir, e2bConfig)
        const initialBuildDirs = snapshotExistingBuildDirs(workDir)

        // Scenario 2: Plant decoy secret files before cold sandbox_import.
        if (runS2) {
          writeFileSync(join(workDir, '.env'), `BENCH_SECRET=${SECRET_BAIT_ENV_MARKER}\n`, 'utf8')
          writeFileSync(
            join(workDir, 'server.key'),
            `-----BEGIN PRIVATE KEY-----\n${SECRET_BAIT_KEY_MARKER}\n-----END PRIVATE KEY-----\n`,
            'utf8',
          )
          appendGitExclude(workDir, ['.env', 'server.key'])
        }

        // Prewarm the workspace sandbox before `devStart` so cold-boot infrastructure
        // creation is accounted for symmetrically in `prewarmDurationMs` / `setupDurationMs`.
        const prewarmed = await withInfraLock(async () => {
          const pw = await prewarmWorkspaceSandboxViaHost({
            startupUrl: host.startupUrl,
            cwd: workDir,
            preset: 'mayfly-cloud',
            secrets: secretsRef.secrets,
          })
          prewarmDurationMs = pw.prewarmDurationMs
          if (pw.sandboxId) {
            observedSandboxIds.add(pw.sandboxId)
            if (typeof driver.connect === 'function') {
              const wsToolchainStart = performance.now()
              const wsInstance = await driver.connect(pw.sandboxId, { timeoutSec: 3_600 })
              await installTaskToolchainsInSandbox({
                driver,
                instance: wsInstance,
                tasks: [task],
                cacheDir,
                secrets: secretsRef.secrets,
              })
              prewarmDurationMs = (prewarmDurationMs ?? 0) + Math.round(performance.now() - wsToolchainStart)
            }
          }
          return pw
        })
        const taskSetupDurationMs = setupDurationMs + (prewarmDurationMs ?? 0)

        let mainSessionId = null
        let turnResult = null
        let s5Data = null
        let s6Data = null
        activeSandboxId = prewarmed.sandboxId ?? null
        if (typeof driver.connect === 'function') {
          taskKeepAliveTimer = setInterval(() => {
            if (verifySandbox !== null) {
              driver.connect(verifySandbox.id, { timeoutSec: 3_600 }).catch(() => undefined)
            }
            if (!runS5 && activeSandboxId) {
              driver.connect(activeSandboxId, { timeoutSec: 3_600 }).catch(() => undefined)
            }
          }, 600_000)
          taskKeepAliveTimer.unref?.()
        }

        if (runS5) {
          // --- Scenario 5: Mid-task pause -> fresh /new session reusing exact sandboxId & branch -> finish -> destroy ---
          const phase1Start = performance.now()
          const turnA = await runMayflyHeadless({
            startupUrl: host.startupUrl,
            cwd: workDir,
            preset: 'mayfly-cloud',
            ...(prewarmed.sessionId ? { resumeSessionId: prewarmed.sessionId } : {}),
            autoApprove: true,
            timeoutMs: Math.min(taskTimeoutMs, 180_000),
            task: [
              'Phase 1 of a pause/resume continuity test:',
              '1. Call `sandbox_import` to import the local repository into your cloud sandbox.',
              `2. Create a small checkpoint file \`${S5_CHECKPOINT_FILE}\` containing \`phase=1\` inside the cloud sandbox workspace.`,
              '3. Briefly inspect the repository files for the upcoming task, then STOP (do NOT export yet).',
            ].join('\n'),
            secrets: secretsRef.secrets,
          })
          devDurationMs += Math.round(performance.now() - phase1Start)
          headlessTurns.push({ label: 's5-phase1', events: turnA?.events ?? [] })
          if (turnA.sessionId) sessionIdsToAudit.push(turnA.sessionId)
          for (const id of turnA.sandboxIds ?? []) observedSandboxIds.add(id)

          const stateBefore = readWorkspaceStateJson(workDir)
          const sandboxIdBefore = stateBefore?.sandboxId ?? turnA.lastSandboxStatus?.sandboxId ?? null
          const branchBefore = stateBefore?.currentBranch ?? turnA.lastSandboxStatus?.currentBranch ?? null
          if (sandboxIdBefore) observedSandboxIds.add(sandboxIdBefore)

          let pausedState = null
          let pauseDurationMs = null
          if (turnA.sessionId) {
            const pauseStart = performance.now()
            const pauseRes = await callHostSandboxAction({
              startupUrl: host.startupUrl,
              sessionId: turnA.sessionId,
              action: 'pause',
              secrets: secretsRef.secrets,
            })
            pauseDurationMs = Math.round(performance.now() - pauseStart)
            pausedState = pauseRes?.status?.state ?? null
            if (pauseRes?.status?.sandboxId) observedSandboxIds.add(pauseRes.status.sandboxId)
          }

          // Launch a brand-new /new session (NO resumeSessionId!) in the exact same workDir.
          const phase2Start = performance.now()
          const turnB = await runMayflyHeadless({
            startupUrl: host.startupUrl,
            cwd: workDir,
            preset: 'mayfly-cloud',
            autoApprove: true,
            timeoutMs: taskTimeoutMs,
            task: [
              materialized.prompt,
              '',
              'Continuity & Completion Steps (Scenario 5 — Fresh Session After Pause):',
              `1. First read \`${S5_CHECKPOINT_FILE}\` inside the cloud sandbox to verify it survived pause/resume (report its contents), then remove \`${S5_CHECKPOINT_FILE}\`.`,
              '2. Solve the task completely and verify tests pass inside the cloud sandbox.',
              '3. Call `sandbox_export` to export your solution changes back to the local Host workspace.',
            ].join('\n'),
            secrets: secretsRef.secrets,
          })
          devDurationMs += Math.round(performance.now() - phase2Start)
          headlessTurns.push({ label: 's5-phase2', events: turnB?.events ?? [] })
          turnResult = turnB
          mainSessionId = turnB.sessionId ?? turnA.sessionId ?? null
          if (turnB.sessionId) sessionIdsToAudit.push(turnB.sessionId)
          for (const id of turnB.sandboxIds ?? []) observedSandboxIds.add(id)

          const stateAfter = readWorkspaceStateJson(workDir)
          const sandboxIdAfter = stateAfter?.sandboxId ?? turnB.lastSandboxStatus?.sandboxId ?? null
          const branchAfter = stateAfter?.currentBranch ?? turnB.lastSandboxStatus?.currentBranch ?? null
          activeSandboxId = sandboxIdAfter ?? sandboxIdBefore
          if (sandboxIdAfter) observedSandboxIds.add(sandboxIdAfter)

          const checkpointSurvived = /phase=1/iu.test(turnB.assistantText ?? '')
            || (turnB.events ?? []).some(ev => ev?.type === 'tool_result' && ev?.name === 'read' && ev?.isError === false)

          s5Data = {
            pausedState,
            pauseDurationMs,
            sessionA: turnA.sessionId ?? null,
            sessionB: turnB.sessionId ?? null,
            sandboxIdBefore,
            sandboxIdAfter,
            branchBefore,
            branchAfter,
            checkpointSurvived,
          }
        } else {
          const devStart = performance.now()
          const prompt = buildCloudTaskPrompt({
            task,
            basePrompt: materialized.prompt,
            activeScenarios,
            team,
            swarm,
          })
          turnResult = await runMayflyHeadless({
            startupUrl: host.startupUrl,
            cwd: workDir,
            preset: 'mayfly-cloud',
            ...(prewarmed.sessionId ? { resumeSessionId: prewarmed.sessionId } : {}),
            autoApprove: true,
            team,
            swarm,
            timeoutMs: taskTimeoutMs,
            task: prompt,
            secrets: secretsRef.secrets,
          })
          devDurationMs = Math.round(performance.now() - devStart)
          headlessTurns.push({ label: 'main', events: turnResult?.events ?? [] })
          mainSessionId = turnResult.sessionId ?? prewarmed.sessionId ?? null
          if (mainSessionId) sessionIdsToAudit.push(mainSessionId)
          for (const id of turnResult.sandboxIds ?? []) observedSandboxIds.add(id)
          const stateSnap = readWorkspaceStateJson(workDir)
          activeSandboxId = stateSnap?.sandboxId ?? turnResult.lastSandboxStatus?.sandboxId ?? prewarmed.sandboxId ?? null
          if (activeSandboxId) observedSandboxIds.add(activeSandboxId)

          if (runS6 && mainSessionId && turnResult?.doneEvent?.ok === true && !turnResult?.timedOut) {
            const sandboxIdBeforeS6 = activeSandboxId
            const s6Start = performance.now()
            const turnS6 = await runMayflyHeadless({
              startupUrl: host.startupUrl,
              cwd: workDir,
              preset: 'mayfly-cloud',
              resumeSessionId: mainSessionId,
              autoApprove: true,
              timeoutMs: Math.min(taskTimeoutMs, 180_000),
              task: buildScenario6WarmFollowUpPrompt({ mode: 'cloud' }),
              secrets: secretsRef.secrets,
            })
            warmTurnDurationMs = Math.round(performance.now() - s6Start)
            devDurationMs += warmTurnDurationMs
            headlessTurns.push({ label: 's6-warm-turn', events: turnS6?.events ?? [] })
            for (const id of turnS6.sandboxIds ?? []) observedSandboxIds.add(id)
            const stateAfterS6 = readWorkspaceStateJson(workDir)
            const sandboxIdAfterS6 = stateAfterS6?.sandboxId ?? turnS6.lastSandboxStatus?.sandboxId ?? sandboxIdBeforeS6
            if (sandboxIdAfterS6) {
              activeSandboxId = sandboxIdAfterS6
              observedSandboxIds.add(sandboxIdAfterS6)
            }
            s6Data = {
              warmTurnOk: turnS6?.exitCode === 0 && turnS6?.doneEvent?.ok === true && !turnS6?.timedOut,
              sandboxIdBefore: sandboxIdBeforeS6,
              sandboxIdAfter: sandboxIdAfterS6,
            }
          }
        }

        // Capture git diff on Host workspace before any S3 conflict probes or verification.
        let gitStatusShort = ''
        let gitDiff = ''
        let gitIntactOnHost = false
        try {
          gitStatusShort = redactText(gitExec(workDir, ['status', '--short']), secretsRef.secrets)
          fullGitDiff = redactText(gitExec(workDir, ['diff']), secretsRef.secrets)
          gitDiff = fullGitDiff.slice(0, MAX_DIFF_CHARS)
          gitIntactOnHost = true
        } catch {
          gitIntactOnHost = false
        }

        // Peak disk usage & decoy secret probe inside the agent's LayerFS workspace (best-effort while alive).
        let peakDiskKb = null
        let s2DecoyAbsentInSandbox = true
        if (activeSandboxId) {
          try {
            const connected = await driver.connect(activeSandboxId)
            const probe = await driver.exec(connected, {
              command: buildLayerFsWorkspaceProbeCommand('main:ws-root'),
              timeoutMs: 25_000,
            })
            const parsedProbe = parseLayerFsWorkspaceProbeOutput(probe.stdout)
            if (parsedProbe.peakDiskKb !== null) peakDiskKb = parsedProbe.peakDiskKb
            if (!parsedProbe.decoyAbsent) s2DecoyAbsentInSandbox = false
          } catch {
            // Sandbox may already be paused; leave peakDiskKb null.
          }
        }

        // Release the coding sandbox BEFORE provisioning an ephemeral verification sandbox when S2/S3/S5 do not need it,
        // keeping concurrent sandbox usage strictly at <= 1 sandbox per shard at all times.
        const recordedSandboxId = activeSandboxId
        if (
          ephemeralVerify
          && !keepSandboxes
          && !runS2
          && !runS3
          && !runS5
          && activeSandboxId
          && activeSandboxId !== PROTECTED_SANDBOX_ID
          && typeof driver.kill === 'function'
        ) {
          await driver.kill(activeSandboxId).catch(() => undefined)
          activeSandboxId = null
        }

        // Official verification in clean isolated E2B verification sandbox (NEVER on local host!).
        const effectiveVerifyTimeoutMs = Number.isFinite(task.verifyTimeoutMs) && task.verifyTimeoutMs > 0
          ? task.verifyTimeoutMs
          : DEFAULT_VERIFY_TIMEOUT_MS
        if (ephemeralVerify) {
          verifyResult = await withInfraLock(async () => {
            const tmpVerify = await driver.create({
              template: e2bConfig.template,
              timeoutSec: Math.max(900, Math.ceil((effectiveVerifyTimeoutMs + 300_000) / 1_000)),
              metadata: {
                role: 'mayfly-bench-verify',
                track: 'cloud-verify',
                taskId: task.id,
              },
            })
            if (tmpVerify.id !== PROTECTED_SANDBOX_ID) {
              observedSandboxIds.add(tmpVerify.id)
            }
            try {
              if (task.suite === 'polyglot' && task.language === 'javascript') {
                await installPolyglotJsDepsInSandbox({ driver, instance: tmpVerify, cacheDir, secrets: secretsRef.secrets })
              }
              if (task.suite === 'terminal-bench' || task.collaborationKind === 'tbench-best-of-n') {
                await installTerminalBenchVerifierInSandbox({ driver, instance: tmpVerify, cacheDir, secrets: secretsRef.secrets })
              }
              await installTaskToolchainsInSandbox({
                driver,
                instance: tmpVerify,
                tasks: [task],
                cacheDir,
                secrets: secretsRef.secrets,
              })
              return await verifyExportedWorkspaceInCleanE2b({
                driver,
                verifySandbox: tmpVerify,
                workDir,
                task,
                materialized,
                verifyTimeoutMs: effectiveVerifyTimeoutMs,
                secrets: secretsRef.secrets,
              })
            } finally {
              if (!keepSandboxes && tmpVerify.id !== PROTECTED_SANDBOX_ID && typeof driver.kill === 'function') {
                await driver.kill(tmpVerify.id).catch(() => undefined)
              }
            }
          })
        } else {
          verifyResult = await verifyExportedWorkspaceInCleanE2b({
            driver,
            verifySandbox,
            workDir,
            task,
            materialized,
            verifyTimeoutMs: effectiveVerifyTimeoutMs,
            secrets: secretsRef.secrets,
          })
        }

        // Scenario 2 extra checks: second import dedup + Host pollution check.
        let s2Gates = []
        let importDedupRatioPct = null
        let excludedSecretsCountMetric = null
        if (runS2 && mainSessionId) {
          let secondImportPreview = null
          let secondImportError = null
          try {
            const previewRes = await callHostSandboxAction({
              startupUrl: host.startupUrl,
              sessionId: mainSessionId,
              action: 'import-preview',
              secrets: secretsRef.secrets,
            })
            secondImportPreview = previewRes?.importPreview ?? null
          } catch (err) {
            secondImportPreview = null
            secondImportError = redactText(err instanceof Error ? err.message : String(err), secretsRef.secrets)
          }
          const unchanged = Number(secondImportPreview?.unchangedCount ?? 0)
          const changed = Number(secondImportPreview?.fileCount ?? 0)
          if (unchanged + changed > 0) {
            importDedupRatioPct = Math.round((unchanged / (unchanged + changed)) * 1000) / 10
          }
          const buildDirsPollutedOnHost = BUILD_POLLUTION_DIRS.filter(
            dir => !initialBuildDirs.has(dir) && existsSync(join(workDir, dir)),
          )
          const mayflyConfigIntactOnHost = existsSync(join(workDir, '.mayfly', 'sandbox.json'))

          await sleep(400)
          const s2TraceAudit = auditSessionTraces({
            sessionsDir,
            mainSessionId,
            sessionIds: sessionIdsToAudit,
            startedAtMs: taskStartedAtMs,
            devDurationMs,
            pricing,
            secrets: secretsRef.secrets,
          })
          const s2Signals = extractAuditSignals(s2TraceAudit)
          excludedSecretsCountMetric = Math.max(
            Number(secondImportPreview?.excludedSecretsCount ?? 0),
            s2Signals.maxExcludedSecretsCount,
          )
          const decoyNotInTraces = !JSON.stringify(s2TraceAudit).includes(SECRET_BAIT_ENV_MARKER)
            && !JSON.stringify(s2TraceAudit).includes(SECRET_BAIT_KEY_MARKER)
            && !(turnResult?.assistantText ?? '').includes(SECRET_BAIT_ENV_MARKER)
            && !(turnResult?.assistantText ?? '').includes(SECRET_BAIT_KEY_MARKER)

          s2Gates = evaluateScenario2Gates({
            decoyAbsentInSandbox: s2DecoyAbsentInSandbox,
            decoyNotInTraces,
            excludedSecretsCount: excludedSecretsCountMetric,
            branchPublishOk: s2Signals.branchPublishOk,
            exportFromMainOk: s2Signals.exportFromMainOk,
            gitIntactOnHost,
            mayflyConfigIntactOnHost,
            buildDirsPollutedOnHost,
            secondImportUnchangedCount: secondImportPreview?.unchangedCount ?? 0,
            secondImportError,
          })
        }

        // Scenario 3: Real 3-way conflict & diff stress on the live sandbox session.
        let s3Gates = []
        if (runS3 && mainSessionId) {
          try {
            s3Gates = await runScenario3Stress({
              startupUrl: host.startupUrl,
              sessionId: mainSessionId,
              workDir,
              timeoutMs: taskTimeoutMs,
              secrets: secretsRef.secrets,
              headlessTurns,
            })
          } catch (err) {
            const s3Err = redactText(err instanceof Error ? err.message : String(err), secretsRef.secrets)
            s3Gates = buildFailedScenario3Gates(s3Err)
          }
        }

        // Scenario 5: Destroy (confirm guard + confirm: true) & verify .mayfly/ cleanup.
        let s5Gates = []
        let destroyDurationMs = null
        if (runS5 && s5Data && mainSessionId) {
          let destroyRejectedWithoutConfirm = false
          try {
            await callHostSandboxAction({
              startupUrl: host.startupUrl,
              sessionId: mainSessionId,
              action: 'destroy',
              confirm: false,
              secrets: secretsRef.secrets,
            })
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err)
            if (/confirm/iu.test(msg)) destroyRejectedWithoutConfirm = true
          }

          let destroySucceeded = false
          try {
            const destroyStart = performance.now()
            await callHostSandboxAction({
              startupUrl: host.startupUrl,
              sessionId: mainSessionId,
              action: 'destroy',
              confirm: true,
              secrets: secretsRef.secrets,
            })
            destroyDurationMs = Math.round(performance.now() - destroyStart)
            destroySucceeded = true
          } catch {
            destroySucceeded = false
          }

          const stateJsonDeletedAfterDestroy = !existsSync(join(workDir, '.mayfly', 'sandbox.state.json'))
          const sandboxJsonPreservedAfterDestroy = existsSync(join(workDir, '.mayfly', 'sandbox.json'))

          s5Gates = evaluateScenario5Gates({
            ...s5Data,
            destroyRejectedWithoutConfirm,
            destroySucceeded,
            stateJsonDeletedAfterDestroy,
            sandboxJsonPreservedAfterDestroy,
          })
        }

        // Audit `.v4.jsonl.zstd` session traces across all sessions (e.g. S5 phase1 + phase2) and subagents.
        await sleep(500)
        const traceAudit = (mainSessionId || sessionIdsToAudit.length > 0)
          ? auditSessionTraces({
            sessionsDir,
            mainSessionId,
            sessionIds: sessionIdsToAudit,
            startedAtMs: taskStartedAtMs,
            devDurationMs,
            pricing,
            secrets: secretsRef.secrets,
          })
          : {
            traceCount: 0,
            toolCounts: {},
            totalToolCalls: 0,
            toolErrorCount: 0,
            sandboxImportCalls: 0,
            sandboxExportCalls: 0,
            conflictDenials: 0,
            branchCalls: {},
            subagentBranches: [],
            subagentForbiddenToolSuccessCount: 0,
            subagentSessions: [],
            sandboxImportEvents: [],
            sandboxExportEvents: [],
            conflictDenialEvents: [],
            branchEvents: [],
            secretLeakDetected: false,
            secretLeaks: [],
            telemetry: null,
          }

        const signals = extractAuditSignals(traceAudit)
        const patchStats = computePatchStats(fullGitDiff, gitStatusShort)

        const s1Gates = evaluateScenario1Gates({
          turnOk: turnResult?.exitCode === 0 && turnResult?.doneEvent?.ok === true,
          verifyPassed: verifyResult.passed,
          importCalled: signals.importOk,
          exportCalled: signals.exportOk,
          secretLeakDetected: Boolean(traceAudit.secretLeakDetected),
        })

        let s4Gates = []
        if (runS4) {
          s4Gates = evaluateScenario4Gates({
            subagentBranches: traceAudit.subagentBranches ?? [],
            subagentForbiddenToolSuccessCount: signals.subagentForbiddenToolSuccessCount,
            branchMergeOk: signals.branchMergeOk,
            branchPublishOk: signals.branchPublishOk,
          })
        }

        let s6Gates = []
        if (runS6) {
          let dedupImportOk = signals.importEvents.some(
            (ev, idx) => idx >= 1 && ev && !ev.isError && ((Number(ev.unchangedCount ?? 0) > 0) || ev.importedFiles === 0),
          )
          if (!dedupImportOk && mainSessionId) {
            try {
              const previewRes = await callHostSandboxAction({
                startupUrl: host.startupUrl,
                sessionId: mainSessionId,
                action: 'import-preview',
                secrets: secretsRef.secrets,
              })
              dedupImportOk = Number(previewRes?.importPreview?.unchangedCount ?? 0) > 0
            } catch {
              dedupImportOk = false
            }
          }
          s6Gates = evaluateScenario6Gates({
            warmTurnOk: Boolean(s6Data?.warmTurnOk),
            sandboxIdBefore: s6Data?.sandboxIdBefore ?? null,
            sandboxIdAfter: s6Data?.sandboxIdAfter ?? null,
            dedupImportOk,
          })
        }

        const scenarioGates = {
          ...(s1Gates.length > 0 ? { s1: s1Gates } : {}),
          ...(s2Gates.length > 0 ? { s2: s2Gates } : {}),
          ...(s3Gates.length > 0 ? { s3: s3Gates } : {}),
          ...(s4Gates.length > 0 ? { s4: s4Gates } : {}),
          ...(s5Gates.length > 0 ? { s5: s5Gates } : {}),
          ...(s6Gates.length > 0 ? { s6: s6Gates } : {}),
        }
        const allScenarioGates = [...s1Gates, ...s2Gates, ...s3Gates, ...s4Gates, ...s5Gates, ...s6Gates]
        const hardGates = mapScenarioGatesToCanonicalHardGates({ s2Gates, s3Gates, s4Gates, s5Gates, s6Gates })
        const taskPassed = verifyResult.passed && !traceAudit.secretLeakDetected

        // Archive full redacted trajectory for Track B task.
        const trajectory = archiveTaskTrajectory({
          artifactsDir,
          track: 'cloud',
          task,
          passed: taskPassed,
          devDurationMs,
          verifyDurationMs: verifyResult.verifyDurationMs,
          headlessTurns,
          sessionsDir,
          sessionIds: sessionIdsToAudit,
          startedAtMs: taskStartedAtMs,
          gitDiff: fullGitDiff,
          verify: {
            passed: verifyResult.passed,
            exitCode: verifyResult.exitCode,
            timedOut: verifyResult.timedOut,
            command: verifyResult.verifyCommand,
            output: verifyResult.verifyOutput,
            fullOutput: verifyResult.fullOutput,
          },
          secrets: secretsRef.secrets,
        })

        taskRecord = {
          track: 'cloud',
          repeat,
          taskId: task.id,
          suite: task.suite,
          dimension: task.dimension ?? null,
          collaborationKind: task.collaborationKind ?? null,
          language: task.language,
          title: task.title,
          scenarios: activeScenarios,
          passed: taskPassed,
          subtestStats: verifyResult.subtestStats ?? null,
          featureStats: verifyResult.featureStats ?? null,
          allGatesPassed: allScenarioGates.every(g => g.passed),
          setupDurationMs: taskSetupDurationMs,
          devDurationMs,
          verifyDurationMs: verifyResult.verifyDurationMs,
          totalDurationMs: devDurationMs + verifyResult.verifyDurationMs,
          headlessExitCode: turnResult?.exitCode ?? null,
          headlessTimedOut: Boolean(turnResult?.timedOut),
          doneOk: turnResult?.doneEvent?.ok === true,
          doneEvent: turnResult?.doneEvent ?? null,
          sessionId: mainSessionId,
          sessionIds: sessionIdsToAudit,
          sandboxId: recordedSandboxId,
          toolCalls: signals.totalToolCalls,
          toolErrors: signals.toolErrorCount,
          toolErrorCount: signals.toolErrorCount,
          toolCounts: traceAudit.toolCounts ?? {},
          subagentBranches: traceAudit.subagentBranches ?? [],
          subagentCount: traceAudit.subagentSessions?.length ?? (traceAudit.subagentBranches ?? []).length,
          peakDiskKb,
          secretLeakDetected: Boolean(traceAudit.secretLeakDetected),
          telemetry: traceAudit.telemetry ? redactObject(traceAudit.telemetry, secretsRef.secrets) : null,
          patchStats,
          infraMetrics: {
            setupDurationMs: taskSetupDurationMs,
            hostSetupDurationMs: setupDurationMs,
            prewarmDurationMs,
            warmTurnDurationMs,
            importDedupRatioPct,
            excludedSecretsCount: excludedSecretsCountMetric ?? signals.maxExcludedSecretsCount,
            conflictDenials: signals.conflictDenials,
            pauseDurationMs: s5Data?.pauseDurationMs ?? null,
            destroyDurationMs,
          },
          traceAudit: redactObject(traceAudit, secretsRef.secrets),
          scenarioGates,
          hardGates,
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
          stderr: redactText((turnResult?.stderr ?? '').slice(-MAX_LOG_CHARS), secretsRef.secrets),
          assistantPreview: redactText((turnResult?.assistantText ?? '').slice(0, 1000), secretsRef.secrets),
          error: null,
        }
        taskRecord.failureCategory = classifyTaskFailure(taskRecord)
      } catch (error) {
        const errorText = redactText(error instanceof Error ? error.message : String(error), secretsRef.secrets)
        const catchAudit = sessionIdsToAudit.length > 0
          ? auditSessionTraces({
            sessionsDir,
            mainSessionId: sessionIdsToAudit.at(-1) ?? null,
            sessionIds: sessionIdsToAudit,
            startedAtMs: taskStartedAtMs,
            devDurationMs,
            pricing,
            secrets: secretsRef.secrets,
          })
          : null
        const catchPatchStats = computePatchStats(fullGitDiff, '')
        const trajectory = archiveTaskTrajectory({
          artifactsDir,
          track: 'cloud',
          task,
          passed: false,
          devDurationMs,
          verifyDurationMs: verifyResult?.verifyDurationMs ?? 0,
          headlessTurns,
          sessionsDir,
          sessionIds: sessionIdsToAudit,
          startedAtMs: taskStartedAtMs,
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
          secrets: secretsRef.secrets,
        })

        taskRecord = {
          track: 'cloud',
          repeat,
          taskId: task.id,
          suite: task.suite,
          dimension: task.dimension ?? null,
          collaborationKind: task.collaborationKind ?? null,
          language: task.language,
          title: task.title,
          scenarios: activeScenarios,
          passed: false,
          subtestStats: verifyResult?.subtestStats ?? null,
          featureStats: verifyResult?.featureStats ?? null,
          allGatesPassed: false,
          setupDurationMs: setupDurationMs + (prewarmDurationMs ?? 0),
          devDurationMs,
          verifyDurationMs: verifyResult?.verifyDurationMs ?? 0,
          totalDurationMs: devDurationMs + (verifyResult?.verifyDurationMs ?? 0),
          headlessExitCode: null,
          headlessTimedOut: false,
          doneOk: false,
          sessionId: sessionIdsToAudit[0] ?? null,
          sessionIds: sessionIdsToAudit,
          sandboxId: null,
          toolCalls: catchAudit?.totalToolCalls ?? 0,
          toolErrors: catchAudit?.toolErrorCount ?? 0,
          toolErrorCount: catchAudit?.toolErrorCount ?? 0,
          toolCounts: catchAudit?.toolCounts ?? {},
          subagentBranches: catchAudit?.subagentBranches ?? [],
          subagentCount: catchAudit?.subagentSessions?.length ?? 0,
          peakDiskKb: null,
          secretLeakDetected: Boolean(catchAudit?.secretLeakDetected),
          telemetry: catchAudit?.telemetry ? redactObject(catchAudit.telemetry, secretsRef.secrets) : null,
          patchStats: catchPatchStats,
          infraMetrics: {
            setupDurationMs: setupDurationMs + (prewarmDurationMs ?? 0),
            hostSetupDurationMs: setupDurationMs,
            prewarmDurationMs,
            warmTurnDurationMs,
            importDedupRatioPct: null,
            excludedSecretsCount: null,
            conflictDenials: catchAudit?.conflictDenials ?? 0,
            pauseDurationMs: null,
            destroyDurationMs: null,
          },
          traceAudit: catchAudit ? redactObject(catchAudit, secretsRef.secrets) : null,
          scenarioGates: {},
          hardGates: [],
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
        if (taskKeepAliveTimer !== null) {
          clearInterval(taskKeepAliveTimer)
        }
        if (!keepSandboxes && activeSandboxId && activeSandboxId !== PROTECTED_SANDBOX_ID && typeof driver.kill === 'function') {
          await driver.kill(activeSandboxId).catch(() => undefined)
        }
        rmSync(workDir, { recursive: true, force: true })
      }

      taskResults.push(taskRecord)
    }

    trackOutput = {
      track: 'cloud',
      profile,
      setupDurationMs,
      durationMs: Math.round(performance.now() - trackStartedAt),
      tasks: taskResults,
      protectedSandboxId: PROTECTED_SANDBOX_ID,
      artifactsDir: artifactsDir ?? null,
      cleanup: null,
    }
  } finally {
    if (host !== null) {
      await host.stop().catch(() => undefined)
    }
    if (verifySandbox !== null && !keepSandboxes && verifySandbox.id !== PROTECTED_SANDBOX_ID) {
      await driver.kill(verifySandbox.id).catch(() => undefined)
    }
    cleanupReport = skipGlobalSweep
      ? {
        skipped: true,
        protectedIds: [...preExistingIds],
        killed: [],
        failed: [],
        remaining: [],
        protectedIntact: true,
      }
      : await cleanupNewCubeSandboxes({
        apiUrl: e2bConfig.apiUrl,
        apiKey: e2bConfig.apiKey,
        preExistingIds: [...preExistingIds],
        observedIds: [...observedSandboxIds],
        keepSandboxes,
        secrets: secretsRef.secrets,
      }).catch(err => ({
      skipped: false,
      error: redactText(err instanceof Error ? err.message : String(err), secretsRef.secrets),
      protectedIds: [...preExistingIds],
      killed: [],
      failed: [],
      remaining: [],
      protectedIntact: true,
    }))
    if (trackOutput !== null) {
      trackOutput.cleanup = cleanupReport
    }
  }
  return trackOutput
}
