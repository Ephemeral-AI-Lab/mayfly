/**
 * Multi-dimensional telemetry extraction, latency decomposition, token/cache/cost
 * accounting, per-tool profiling, subagent concurrency analysis, patch hygiene,
 * failure taxonomy, and CSV export helpers for the Mayfly A/B benchmark harness.
 *
 * All metrics are derived directly from native `dsh` `.v4.jsonl.zstd` session
 * events (`assistant/message`, `turn/*`, `step/*`, `tool/call`, `tool/result`,
 * `job/*`, `approval/*`, `llm/retry`, `subagent/descriptor`), `git diff`, and
 * official verifier results without requiring invasive runtime hooks.
 *
 * @module script/benchmark/metrics
 */

import { existsSync, readFileSync } from 'node:fs'

const FILE_OP_TOOLS = new Set([
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'ls',
  'find',
  'multi_edit',
  'notebook_edit',
])

const SHELL_EXEC_TOOLS = new Set([
  'bash',
  'job_output',
  'job_kill',
  'job_wait',
  'shell',
])

const CLOUD_ORCHESTRATION_TOOLS = new Set([
  'sandbox_import',
  'sandbox_export',
  'skill',
])

const SUBAGENT_TOOLS = new Set([
  'subagent',
  'subagent_fork',
  'list_subagent_models',
  'wait_agent',
  'list_agents',
  'send_message',
  'kill_agent',
  'spawn_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
])

const BRANCH_TOOL_RE = /^branch_/u
const EDIT_TOOLS = new Set(['write', 'edit', 'multi_edit'])
const TEST_OR_BUILD_CMD_RE = /\b(?:pytest|unittest|jest|npm\s+test|npx\s+jest|cargo\s+test|cmake|ctest|g\+\+|clang\+\+|make|vitest|go\s+test|python3?\s+-m\s+(?:pytest|unittest))\b/iu
const COMPILE_OR_SYNTAX_ERROR_RE = /\b(?:SyntaxError|IndentationError|ImportError|ModuleNotFoundError|CMake Error|error\[E\d+\]|CompileError|Cannot find module|command not found|not found|undefined reference|fatal error:)\b/iu
const TEMP_ARTIFACT_RE = /(?:^|\/)(?:__pycache__|\.pytest_cache|\.bench-subagent-[^/]*|node_modules|\.venv|venv|target|build)(?:\/|$)|\.pyc$/u

/**
 * Built-in USD per-1M-token pricing entries for standard public models.
 * Custom routing groups (such as `group/dsh-hours`) are intentionally left
 * unpriced unless supplied via `--pricing <file.json>` so costs are never guessed.
 */
export const DEFAULT_MODEL_PRICING = {
  'deepseek-chat': { inputPerM: 0.27, cacheReadPerM: 0.07, cacheWritePerM: 0.27, outputPerM: 1.1 },
  'deepseek-reasoner': { inputPerM: 0.55, cacheReadPerM: 0.14, cacheWritePerM: 0.55, outputPerM: 2.19 },
  'deepseek-v4': { inputPerM: 0.55, cacheReadPerM: 0.14, cacheWritePerM: 0.55, outputPerM: 2.19 },
  'claude-sonnet': { inputPerM: 3.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15.0 },
  'claude-opus': { inputPerM: 15.0, cacheReadPerM: 1.5, cacheWritePerM: 18.75, outputPerM: 75.0 },
  'gpt-5': { inputPerM: 1.25, cacheReadPerM: 0.125, cacheWritePerM: 1.25, outputPerM: 10.0 },
  'gpt-4o': { inputPerM: 2.5, cacheReadPerM: 1.25, cacheWritePerM: 2.5, outputPerM: 10.0 },
}

// ---------------------------------------------------------------------------
// Generic math, percentile, and interval-merging utilities
// ---------------------------------------------------------------------------

function toNonNegNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function roundTo(value, decimals = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

/**
 * Compute distribution summary (`count`, `mean`, `min`, `p50`, `p90`, `p95`, `max`)
 * over a numeric array using nearest-rank percentiles.
 */
export function computeDistribution(values) {
  const clean = (Array.isArray(values) ? values : [])
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b)
  const count = clean.length
  if (count === 0) {
    return { count: 0, mean: null, min: null, p50: null, p90: null, p95: null, max: null }
  }
  const sum = clean.reduce((acc, v) => acc + v, 0)
  const pick = pct => {
    const idx = Math.min(count - 1, Math.max(0, Math.ceil((pct / 100) * count) - 1))
    return clean[idx]
  }
  return {
    count,
    mean: Math.round(sum / count),
    min: Math.round(clean[0]),
    p50: Math.round(pick(50)),
    p90: Math.round(pick(90)),
    p95: Math.round(pick(95)),
    max: Math.round(clean[count - 1]),
  }
}

/**
 * Merge overlapping `[startMs, endMs]` intervals and return total non-overlapping
 * wall duration in milliseconds.
 */
export function mergeIntervalsDurationMs(intervals) {
  const valid = (Array.isArray(intervals) ? intervals : [])
    .filter(pair => Array.isArray(pair) && Number.isFinite(pair[0]) && Number.isFinite(pair[1]) && pair[1] > pair[0])
    .map(pair => [pair[0], pair[1]])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1])
  if (valid.length === 0) return 0
  let total = 0
  let curStart = valid[0][0]
  let curEnd = valid[0][1]
  for (let i = 1; i < valid.length; i += 1) {
    const [s, e] = valid[i]
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e
    } else {
      total += curEnd - curStart
      curStart = s
      curEnd = e
    }
  }
  total += curEnd - curStart
  return Math.round(total)
}

/** Classify a tool name into a functional category for profile & orchestration-tax reporting. */
export function classifyToolCategory(toolName) {
  const name = String(toolName ?? '').trim()
  if (CLOUD_ORCHESTRATION_TOOLS.has(name) || BRANCH_TOOL_RE.test(name)) return 'cloud_orchestration'
  if (SUBAGENT_TOOLS.has(name)) return 'subagent'
  if (FILE_OP_TOOLS.has(name)) return 'file_ops'
  if (SHELL_EXEC_TOOLS.has(name)) return 'shell_exec'
  return 'other'
}

// ---------------------------------------------------------------------------
// Pricing loader & USD cost estimator
// ---------------------------------------------------------------------------

/** Load a JSON pricing table from disk, returning `{}` if absent. */
export function loadPricingTable(filePath) {
  if (!filePath || typeof filePath !== 'string') return {}
  if (!existsSync(filePath)) {
    throw new Error(`Pricing file not found: ${filePath}`)
  }
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Pricing file at ${filePath} must be a JSON object keyed by model name or prefix`)
  }
  return parsed
}

function resolveModelPricing(modelKey, customPricing = {}) {
  const normalized = String(modelKey ?? '').trim().toLowerCase()
  const modelOnly = normalized.includes('/') ? normalized.split('/').slice(1).join('/') : normalized
  const search = (table, source) => {
    if (!table || typeof table !== 'object') return null
    for (const [pattern, rate] of Object.entries(table)) {
      if (!rate || typeof rate !== 'object') continue
      const p = pattern.trim().toLowerCase()
      if (p === '' ) continue
      if (normalized === p || modelOnly === p || normalized.includes(p) || modelOnly.includes(p)) {
        return {
          inputPerM: toNonNegNumber(rate.inputPerM ?? rate.promptPerM ?? 0),
          cacheReadPerM: toNonNegNumber(rate.cacheReadPerM ?? rate.inputCacheReadPerM ?? rate.inputPerM ?? 0),
          cacheWritePerM: toNonNegNumber(rate.cacheWritePerM ?? rate.inputCacheWritePerM ?? rate.inputPerM ?? 0),
          outputPerM: toNonNegNumber(rate.outputPerM ?? rate.completionPerM ?? 0),
          source,
        }
      }
    }
    return null
  }
  return search(customPricing, 'custom') ?? search(DEFAULT_MODEL_PRICING, 'default')
}

/** Estimate USD cost from a `byModel` token usage map. */
export function estimateTokenCostUsd(byModel = {}, customPricing = {}) {
  let totalUsd = 0
  let pricedModels = 0
  let unpricedModels = 0
  const sources = new Set()

  for (const [modelKey, bucket] of Object.entries(byModel ?? {})) {
    if (!bucket || typeof bucket !== 'object') continue
    const rate = resolveModelPricing(modelKey, customPricing)
    if (!rate) {
      unpricedModels += 1
      continue
    }
    pricedModels += 1
    sources.add(rate.source)
    const usd = (
      (toNonNegNumber(bucket.inputTokens) * rate.inputPerM)
      + (toNonNegNumber(bucket.cacheReadTokens) * rate.cacheReadPerM)
      + (toNonNegNumber(bucket.cacheWriteTokens) * rate.cacheWritePerM)
      + (toNonNegNumber(bucket.outputTokens) * rate.outputPerM)
    ) / 1_000_000
    totalUsd += usd
  }

  if (pricedModels === 0) {
    return {
      estimatedUsd: null,
      pricingSource: 'unpriced',
      pricedModels: 0,
      unpricedModels,
    }
  }
  return {
    estimatedUsd: roundTo(totalUsd, 6),
    pricingSource: unpricedModels > 0 ? 'partial' : (sources.has('custom') ? 'custom' : 'default'),
    pricedModels,
    unpricedModels,
  }
}

// ---------------------------------------------------------------------------
// Patch hygiene & Failure taxonomy
// ---------------------------------------------------------------------------

/** Compute diff churn and untracked temp-artifact hygiene from `git diff` + `git status --short`. */
export function computePatchStats(gitDiff = '', gitStatusShort = '') {
  const diffText = String(gitDiff ?? '')
  let filesChanged = 0
  let insertions = 0
  let deletions = 0
  const fileSet = new Set()

  for (const line of diffText.split(/\r?\n/u)) {
    if (line.startsWith('diff --git ')) {
      filesChanged += 1
      const match = /^diff --git a\/(.+?) b\/(.+)$/u.exec(line)
      if (match?.[2]) fileSet.add(match[2])
    } else if (line.startsWith('+++ ') || line.startsWith('--- ') || line.startsWith('@@ ')) {
      continue
    } else if (line.startsWith('+')) {
      insertions += 1
    } else if (line.startsWith('-')) {
      deletions += 1
    }
  }

  let untrackedCount = 0
  let untrackedArtifactCount = 0
  const untrackedArtifacts = []
  for (const rawLine of String(gitStatusShort ?? '').split(/\r?\n/u)) {
    const trimmed = rawLine.trimEnd()
    if (!trimmed.startsWith('?? ')) continue
    untrackedCount += 1
    const rel = trimmed.slice(3).trim()
    if (TEMP_ARTIFACT_RE.test(rel)) {
      untrackedArtifactCount += 1
      untrackedArtifacts.push(rel)
    }
  }

  return {
    filesChanged: fileSet.size > 0 ? fileSet.size : filesChanged,
    insertions,
    deletions,
    diffBytes: Buffer.byteLength(diffText, 'utf8'),
    hasPatch: diffText.trim().length > 0,
    untrackedCount,
    untrackedArtifactCount,
    untrackedArtifacts: untrackedArtifacts.slice(0, 20),
  }
}

/**
 * Parse pytest / test-runner summary lines across single or multi-step verification
 * outputs into granular subtest counts (`passed`, `failed`, `errors`, `total`, `scorePct`).
 */
export function parseVerifySubtestStats(outputText) {
  const text = String(outputText ?? '')
  if (text.trim().length === 0) return null
  let passed = 0
  let failed = 0
  let errors = 0
  let matched = false

  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.trim()
    // Match pytest summary lines like "=== 2 failed, 7 passed in 1.72s ===" or "167 passed in 0.77s"
    if (!/\bin\s+\d+(?:\.\d+)?s\b/u.test(line)) continue
    if (!/\b(?:passed|failed|error|errors)\b/u.test(line)) continue
    const pMatch = /(\d+)\s+passed\b/u.exec(line)
    const fMatch = /(\d+)\s+failed\b/u.exec(line)
    const eMatch = /(\d+)\s+errors?\b/u.exec(line)
    if (!pMatch && !fMatch && !eMatch) continue
    matched = true
    if (pMatch) passed += Number(pMatch[1])
    if (fMatch) failed += Number(fMatch[1])
    if (eMatch) errors += Number(eMatch[1])
  }

  const total = passed + failed + errors
  if (!matched || total === 0) return null
  return {
    passed,
    failed,
    errors,
    total,
    scorePct: roundTo((passed / total) * 100, 1),
  }
}

/**
 * Classify a task failure into a canonical failure taxonomy bucket, or `null`
 * when both official verification and all scenario hard gates passed.
 */
export function classifyTaskFailure(record) {
  if (!record || typeof record !== 'object') return 'unknown_failure'
  const passed = Boolean(record.passed)
  const allGatesPassed = record.allGatesPassed !== false
  if (passed && allGatesPassed) return null

  const errText = `${String(record.error ?? '')}\n${String(record.stderr ?? '')}\n${String(record.doneEvent?.error ?? '')}`
  const llmRetries = Number(record.telemetry?.steps?.llmRetries ?? record.traceAudit?.telemetry?.steps?.llmRetries ?? 0) || 0
  const llmSteps = Number(record.telemetry?.steps?.llmSteps ?? record.traceAudit?.telemetry?.steps?.llmSteps ?? 0) || 0

  if (/Connection error|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|TRANSPORT/iu.test(errText) || (llmRetries > 0 && llmSteps === 0)) {
    return 'llm_transport_error'
  }
  if (record.headlessTimedOut === true || /Headless run timed out/iu.test(errText)) {
    return 'turn_timeout'
  }
  if (record.error && /sandbox|LayerFS|E2B|mayflyHost\/sandbox/iu.test(String(record.error))) {
    return 'sandbox_infra_error'
  }
  if (record.error && !record.doneOk) {
    return 'runner_error'
  }
  if (record.secretLeakDetected === true) {
    return 'hard_gate_violation'
  }
  if (record.verify?.timedOut === true) {
    return 'verify_timeout'
  }

  const diffBytes = Number(record.patchStats?.diffBytes ?? Buffer.byteLength(String(record.gitDiff ?? ''), 'utf8')) || 0
  const verifyPassed = Boolean(record.verify?.passed ?? passed)
  if (!verifyPassed) {
    if (diffBytes === 0 && record.doneOk === true) {
      return 'missing_export'
    }
    const verifyOut = String(record.verify?.output ?? '')
    if (COMPILE_OR_SYNTAX_ERROR_RE.test(verifyOut)) {
      return 'compile_or_syntax_error'
    }
    return 'test_assertion_failure'
  }
  if (!allGatesPassed) {
    return 'hard_gate_violation'
  }
  return 'unknown_failure'
}

// ---------------------------------------------------------------------------
// Multi-repeat Pass@k & Pass^k estimators
// ---------------------------------------------------------------------------

/** Unbiased Chen et al. (2021) Pass@k estimator given `n` samples and `c` successes. */
export function computePassAtK(n, c, k) {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k) || n <= 0 || k <= 0 || k > n) {
    return null
  }
  if (c <= 0) return 0
  if (n - c < k) return 1
  let prod = 1
  for (let i = 0; i < k; i += 1) {
    prod *= (n - c - i) / (n - i)
  }
  return roundTo(1 - prod, 4)
}

/** Pass^k consistency probability (`(c / n)^k`) across `n` independent repeats. */
export function computePassPowerK(n, c, k) {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k) || n <= 0 || k <= 0) {
    return null
  }
  return roundTo((Math.max(0, Math.min(n, c)) / n) ** k, 4)
}

// ---------------------------------------------------------------------------
// Session-trace 7-dimension telemetry extractor
// ---------------------------------------------------------------------------

function emptyTokenBucket() {
  return {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
  }
}

function addTokenUsage(bucket, usage) {
  const input = toNonNegNumber(usage?.inputTokens)
  const cacheRead = toNonNegNumber(usage?.cacheReadTokens)
  const cacheWrite = toNonNegNumber(usage?.cacheWriteTokens)
  const output = toNonNegNumber(usage?.outputTokens)
  const total = toNonNegNumber(usage?.totalTokens) || (input + cacheRead + cacheWrite + output)
  bucket.calls += 1
  bucket.inputTokens += input
  bucket.cacheReadTokens += cacheRead
  bucket.cacheWriteTokens += cacheWrite
  bucket.outputTokens += output
  bucket.totalTokens += total
  return { input, cacheRead, cacheWrite, output, total, contextTokens: input + cacheRead + cacheWrite }
}

function computeCacheHitRatePct(bucket) {
  const denom = bucket.inputTokens + bucket.cacheReadTokens + bucket.cacheWriteTokens
  return denom > 0 ? roundTo((bucket.cacheReadTokens / denom) * 100, 1) : null
}

/**
 * Extract rich 7-dimension telemetry from parsed session traces (as produced by
 * `auditSessionTraces` in `script/benchmark/common.mjs`).
 */
export function extractSessionTelemetry(analyzedSessions = [], {
  devDurationMs = 0,
  pricing = {},
} = {}) {
  const totalTokens = emptyTokenBucket()
  const mainTokens = emptyTokenBucket()
  const subagentTokens = emptyTokenBucket()
  const byModel = {}

  let peakContextTokens = 0
  let coordinatorPeakContextTokens = 0
  const contextGrowthSlopes = []
  let compactionCount = 0

  let turns = 0
  let llmSteps = 0
  let llmRetries = 0
  let llmRetryDelayMs = 0
  let reasoningSteps = 0
  let reasoningChars = 0
  let emittedToolCallsFromAssistant = 0

  let llmInferenceMs = 0
  let llmRetryAttemptMs = 0
  let approvalCount = 0
  let approvalWaitMs = 0

  const llmIntervals = []
  const llmRetryIntervals = []
  const approvalIntervals = []
  const allToolIntervals = []
  const categoryIntervals = {
    file_ops: [],
    shell_exec: [],
    cloud_orchestration: [],
    subagent: [],
    other: [],
  }
  const categoryCounts = {
    file_ops: 0,
    shell_exec: 0,
    cloud_orchestration: 0,
    subagent: 0,
    other: 0,
  }
  const byTool = {}
  const bashDurations = []
  let firstSandboxOpMs = null
  let toolRetries = 0
  let toolRetryRecovered = 0
  let editTestCycles = 0
  let totalTools = 0
  let totalToolErrors = 0

  const subagentIntervals = []
  let subagentTotalWallMs = 0
  const subagentBreakdown = []
  const subagentEditedFilesMap = new Map()
  let branchMergeCalls = 0
  let branchMergeClean = 0
  let branchMergeConflicts = 0
  let branchDiffCalls = 0

  const normalizeEditedPath = rawPath => {
    if (typeof rawPath !== 'string') return null
    const cleaned = rawPath.trim().replaceAll('\\', '/')
    if (!cleaned || cleaned.startsWith('/tmp/')) return null
    const stripped = cleaned
      .replace(/^\/workspace\/bench\/[^/]+\//u, '')
      .replace(/^\/var\/lib\/layerfs\/[^/]+\/machine\/native\/run\/[^/]+\/workspaces\/[^/]+\//u, '')
      .replace(/^\/tmp\/mayfly-bench-ws-[^/]+\//u, '')
      .replace(/^\.\//u, '')
    return stripped || null
  }

  const ensureToolEntry = name => {
    if (!byTool[name]) {
      byTool[name] = {
        category: classifyToolCategory(name),
        calls: 0,
        errors: 0,
        durations: [],
      }
    }
    return byTool[name]
  }

  for (const session of analyzedSessions) {
    const events = Array.isArray(session?.events) ? session.events : []
    const isSubagent = session?.role === 'subagent'

    const sessionTokens = emptyTokenBucket()
    let sessionSteps = 0
    let sessionToolCalls = 0
    let sessionToolErrors = 0
    let sessionFirstTime = Infinity
    let sessionLastTime = -Infinity

    const stepStartTimes = new Map()
    const approvalAskTimes = new Map()
    const callStartTimes = new Map()
    const callInfo = new Map()
    const orderedToolOutcomes = []
    let sawEditSinceLastTest = false
    let sessionFirstContext = null
    let sessionLastContext = null
    let sessionStepCountForSlope = 0

    for (const ev of events) {
      if (!ev || typeof ev !== 'object') continue
      const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : null
      if (evTime !== null) {
        if (evTime < sessionFirstTime) sessionFirstTime = evTime
        if (evTime > sessionLastTime) sessionLastTime = evTime
      }

      const type = ev.type
      const data = ev.data ?? {}

      if (type === 'turn/start') {
        turns += 1
      } else if (type === 'step/start') {
        const key = `${String(data.turn ?? 0)}:${String(data.step ?? 0)}`
        if (evTime !== null) stepStartTimes.set(key, evTime)
      } else if (type === 'llm/retry') {
        llmRetries += 1
        const delay = toNonNegNumber(data.delayMs)
        llmRetryDelayMs += delay
        if (evTime !== null && delay > 0) {
          llmRetryIntervals.push([evTime, evTime + delay])
        }
      } else if (type === 'assistant/attempt') {
        const stream = Array.isArray(data.stream) ? data.stream : []
        if (stream.length >= 2) {
          const firstT = stream[0]?.time
          const lastT = stream.at(-1)?.time
          const finishReason = stream.at(-1)?.chunk?.reason?.kind
          if (finishReason === 'error' && Number.isFinite(firstT) && Number.isFinite(lastT) && lastT >= firstT) {
            llmRetryAttemptMs += lastT - firstT
            if (lastT > firstT) llmRetryIntervals.push([firstT, lastT])
          }
        }
      } else if (type === 'context/compact' || type === 'compaction' || type === 'session/compact') {
        compactionCount += 1
      } else if (type === 'approval/asked') {
        approvalCount += 1
        const id = String(data.id ?? data.callId ?? ev.seq ?? approvalCount)
        if (evTime !== null) approvalAskTimes.set(id, evTime)
      } else if (type === 'approval/decided') {
        const id = String(data.id ?? data.callId ?? '')
        const askedAt = approvalAskTimes.get(id)
        if (askedAt !== undefined && evTime !== null && evTime >= askedAt) {
          approvalWaitMs += evTime - askedAt
          if (evTime > askedAt) approvalIntervals.push([askedAt, evTime])
        }
      } else if (type === 'assistant/message') {
        llmSteps += 1
        sessionSteps += 1
        const stepKey = `${String(data.turn ?? 0)}:${String(data.step ?? 0)}`
        const startedAt = stepStartTimes.get(stepKey)
        if (startedAt !== undefined && evTime !== null && evTime >= startedAt) {
          llmInferenceMs += evTime - startedAt
          if (evTime > startedAt) llmIntervals.push([startedAt, evTime])
        }

        const usage = data.usage
        if (usage && typeof usage === 'object') {
          const added = addTokenUsage(totalTokens, usage)
          addTokenUsage(isSubagent ? subagentTokens : mainTokens, usage)
          addTokenUsage(sessionTokens, usage)

          const source = data.message?.source ?? {}
          const provider = typeof source.provider === 'string' && source.provider ? source.provider : 'unknown'
          const model = typeof source.model === 'string' && source.model ? source.model : 'unknown'
          const modelKey = `${provider}/${model}`
          if (!byModel[modelKey]) byModel[modelKey] = emptyTokenBucket()
          addTokenUsage(byModel[modelKey], usage)

          if (added.contextTokens > peakContextTokens) peakContextTokens = added.contextTokens
          if (!isSubagent && added.contextTokens > coordinatorPeakContextTokens) {
            coordinatorPeakContextTokens = added.contextTokens
          }
          if (sessionFirstContext === null) sessionFirstContext = added.contextTokens
          sessionLastContext = added.contextTokens
          sessionStepCountForSlope += 1
        }

        const content = data.message?.content
        if (Array.isArray(content)) {
          let hasReasoning = false
          for (const block of content) {
            if (!block || typeof block !== 'object') continue
            if (block.type === 'reasoning' || block.type === 'thinking') {
              hasReasoning = true
              const text = typeof block.text === 'string'
                ? block.text
                : typeof block.reasoning === 'string'
                  ? block.reasoning
                  : ''
              reasoningChars += text.length
            } else if (block.type === 'tool-call') {
              emittedToolCallsFromAssistant += 1
            }
          }
          if (hasReasoning) reasoningSteps += 1
        }
      } else if (type === 'tool/call') {
        const callId = String(data.callId ?? data.id ?? `seq-${String(ev.seq ?? totalTools)}`)
        const name = typeof data.name === 'string' ? data.name : 'unknown'
        const cat = classifyToolCategory(name)
        totalTools += 1
        sessionToolCalls += 1
        categoryCounts[cat] += 1
        const entry = ensureToolEntry(name)
        entry.calls += 1
        if (evTime !== null) callStartTimes.set(callId, evTime)
        const argsRaw = typeof data.arguments === 'string' ? data.arguments : JSON.stringify(data.arguments ?? {})
        callInfo.set(callId, { name, category: cat, argsRaw, isError: false })
        orderedToolOutcomes.push({ callId, name, isError: false })

        if (EDIT_TOOLS.has(name)) {
          sawEditSinceLastTest = true
          if (isSubagent) {
            try {
              const parsedArgs = typeof data.arguments === 'string' ? JSON.parse(data.arguments) : (data.arguments ?? {})
              const rel = normalizeEditedPath(parsedArgs?.file_path ?? parsedArgs?.path)
              if (rel) {
                const editors = subagentEditedFilesMap.get(rel) ?? new Set()
                editors.add(String(session.sessionId ?? session.label ?? subagentBreakdown.length))
                subagentEditedFilesMap.set(rel, editors)
              }
            } catch {
              // Ignore malformed JSON arguments.
            }
          }
        } else if (name === 'bash' && sawEditSinceLastTest && TEST_OR_BUILD_CMD_RE.test(argsRaw)) {
          editTestCycles += 1
          sawEditSinceLastTest = false
        }
        if (name === 'branch_merge') branchMergeCalls += 1
        else if (name === 'branch_diff') branchDiffCalls += 1
      } else if (type === 'tool/result') {
        const msg = data.message ?? {}
        const callId = String(msg.toolCallId ?? msg.source?.callId ?? data.callId ?? '')
        const isError = Boolean(data.isError || msg.isError || data.error)
        const info = callInfo.get(callId)
        if (!info && !isError) continue
        const name = info?.name ?? 'unknown'
        const cat = info?.category ?? classifyToolCategory(name)
        const entry = ensureToolEntry(name)
        if (name === 'branch_merge' && !isError) {
          const outRaw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
          if (/"status"\s*:\s*"conflict"/iu.test(outRaw)) branchMergeConflicts += 1
          else if (/"status"\s*:\s*"merged"/iu.test(outRaw)) branchMergeClean += 1
        }
        if (isError) {
          totalToolErrors += 1
          sessionToolErrors += 1
          entry.errors += 1
          if (info) info.isError = true
          const outcome = orderedToolOutcomes.find(item => item.callId === callId)
          if (outcome) outcome.isError = true
        }
        const startedAt = callStartTimes.get(callId)
        if (startedAt !== undefined && evTime !== null && evTime >= startedAt) {
          const dur = evTime - startedAt
          entry.durations.push(dur)
          // Exclude passive parent `wait_agent` from active `allToolIntervals`
          // so parallel subagent work is not double-counted in wall budgets.
          if (name !== 'wait_agent') {
            allToolIntervals.push([startedAt, evTime])
          }
          categoryIntervals[cat].push([startedAt, evTime])
          if (name === 'bash') bashDurations.push(dur)
          if (firstSandboxOpMs === null && (name === 'sandbox_import' || name === 'bash')) {
            firstSandboxOpMs = dur
          }
        }
      }
    }

    if (sessionStepCountForSlope > 1 && sessionFirstContext !== null && sessionLastContext !== null) {
      contextGrowthSlopes.push((sessionLastContext - sessionFirstContext) / (sessionStepCountForSlope - 1))
    }

    // Detect consecutive same-tool retries after error within the same session.
    for (let i = 1; i < orderedToolOutcomes.length; i += 1) {
      const prev = orderedToolOutcomes[i - 1]
      const curr = orderedToolOutcomes[i]
      if (prev.name === curr.name && prev.isError) {
        toolRetries += 1
        if (!curr.isError) toolRetryRecovered += 1
      }
    }

    if (isSubagent) {
      const wallMs = Number.isFinite(sessionFirstTime) && Number.isFinite(sessionLastTime) && sessionLastTime >= sessionFirstTime
        ? Math.round(sessionLastTime - sessionFirstTime)
        : 0
      if (Number.isFinite(sessionFirstTime) && Number.isFinite(sessionLastTime) && sessionLastTime > sessionFirstTime) {
        subagentIntervals.push([sessionFirstTime, sessionLastTime])
      }
      subagentTotalWallMs += wallMs
      subagentBreakdown.push({
        sessionId: session.sessionId,
        label: session.label ?? null,
        llmSteps: sessionSteps,
        toolCalls: sessionToolCalls,
        toolErrors: sessionToolErrors,
        wallMs,
        totalTokens: sessionTokens.totalTokens,
        inputTokens: sessionTokens.inputTokens,
        cacheReadTokens: sessionTokens.cacheReadTokens,
        outputTokens: sessionTokens.outputTokens,
      })
    }
  }

  // Finalize per-tool stats with success rates and latency percentiles.
  const toolByName = {}
  for (const [name, raw] of Object.entries(byTool)) {
    if (raw.calls === 0 && raw.errors === 0) continue
    const dist = computeDistribution(raw.durations)
    const totalMs = Math.round(raw.durations.reduce((acc, v) => acc + v, 0))
    toolByName[name] = {
      category: raw.category,
      calls: raw.calls,
      errors: raw.errors,
      successRatePct: raw.calls > 0 ? roundTo(((raw.calls - raw.errors) / raw.calls) * 100, 1) : 100,
      totalMs,
      p50Ms: dist.p50,
      p95Ms: dist.p95,
      maxMs: dist.max,
    }
  }

  // Compute merged wall times per category and overall (preventing double-count across parallel subagents).
  const toolWallMs = mergeIntervalsDurationMs(allToolIntervals)
  const toolMsByCategory = {
    file_ops: mergeIntervalsDurationMs(categoryIntervals.file_ops),
    shell_exec: mergeIntervalsDurationMs(categoryIntervals.shell_exec),
    cloud_orchestration: mergeIntervalsDurationMs(categoryIntervals.cloud_orchestration),
    subagent: mergeIntervalsDurationMs(categoryIntervals.subagent),
    other: mergeIntervalsDurationMs(categoryIntervals.other),
  }

  // Detect sandbox cold-boot spike on the first sandbox operation vs warm bash median.
  let sandboxColdBootMs = 0
  if (firstSandboxOpMs !== null && firstSandboxOpMs >= 3_000) {
    const warmBash = bashDurations.length > 1 ? computeDistribution(bashDurations.slice(1)).p50 : null
    if (warmBash === null || firstSandboxOpMs > Math.max(3_000, warmBash * 3)) {
      sandboxColdBootMs = Math.round(firstSandboxOpMs)
    }
  }

  const llmRetryTotalMs = llmRetryIntervals.length > 0
    ? mergeIntervalsDurationMs(llmRetryIntervals)
    : Math.round(llmRetryDelayMs + llmRetryAttemptMs)
  const llmInferenceRounded = llmIntervals.length > 0
    ? mergeIntervalsDurationMs(llmIntervals)
    : Math.round(llmInferenceMs)
  const approvalWaitRounded = approvalIntervals.length > 0
    ? mergeIntervalsDurationMs(approvalIntervals)
    : Math.round(approvalWaitMs)
  const effectiveDevMs = toNonNegNumber(devDurationMs)
  const activeUnionMs = mergeIntervalsDurationMs([
    ...llmIntervals,
    ...llmRetryIntervals,
    ...allToolIntervals,
    ...approvalIntervals,
  ])
  const accountedMs = activeUnionMs > 0
    ? activeUnionMs
    : (llmInferenceRounded + llmRetryTotalMs + toolWallMs + approvalWaitRounded)
  const frameworkOverheadMs = effectiveDevMs > 0 ? Math.max(0, Math.round(effectiveDevMs - accountedMs)) : 0

  const orchestrationCalls = categoryCounts.cloud_orchestration
  const orchestrationTaxCallsPct = totalTools > 0 ? roundTo((orchestrationCalls / totalTools) * 100, 1) : 0
  const orchestrationTaxTimePct = effectiveDevMs > 0
    ? roundTo((toolMsByCategory.cloud_orchestration / effectiveDevMs) * 100, 1)
    : (toolWallMs > 0 ? roundTo((toolMsByCategory.cloud_orchestration / toolWallMs) * 100, 1) : 0)

  const subagentUnionWallMs = mergeIntervalsDurationMs(subagentIntervals)
  const parallelSpeedup = subagentUnionWallMs > 0
    ? roundTo(subagentTotalWallMs / subagentUnionWallMs, 2)
    : null

  const avgContextGrowthPerStep = contextGrowthSlopes.length > 0
    ? Math.round(contextGrowthSlopes.reduce((a, b) => a + b, 0) / contextGrowthSlopes.length)
    : null

  const cost = estimateTokenCostUsd(byModel, pricing)

  return {
    tokens: {
      total: totalTokens,
      main: mainTokens,
      subagents: subagentTokens,
      byModel,
      cacheHitRatePct: computeCacheHitRatePct(totalTokens),
      peakContextTokens,
      avgContextGrowthPerStep,
      compactionCount,
      cost,
    },
    steps: {
      turns,
      llmSteps,
      llmRetries,
      llmRetryDelayMs: Math.round(llmRetryDelayMs),
      reasoningSteps,
      reasoningStepRatioPct: llmSteps > 0 ? roundTo((reasoningSteps / llmSteps) * 100, 1) : 0,
      reasoningChars,
      avgToolFanout: llmSteps > 0
        ? roundTo((emittedToolCallsFromAssistant > 0 ? emittedToolCallsFromAssistant : totalTools) / llmSteps, 2)
        : 0,
    },
    timing: {
      llmInferenceMs: llmInferenceRounded,
      llmRetryBackoffMs: llmRetryTotalMs,
      sandboxColdBootMs,
      toolWallMs,
      toolMsByCategory,
      approvalCount,
      approvalWaitMs: approvalWaitRounded,
      frameworkOverheadMs,
    },
    tools: {
      total: totalTools,
      errors: totalToolErrors,
      successRatePct: totalTools > 0 ? roundTo(((totalTools - totalToolErrors) / totalTools) * 100, 1) : 100,
      wastedCallsPct: totalTools > 0 ? roundTo((totalToolErrors / totalTools) * 100, 1) : 0,
      retries: toolRetries,
      retryRecovered: toolRetryRecovered,
      retryRecoveryRatePct: toolRetries > 0 ? roundTo((toolRetryRecovered / toolRetries) * 100, 1) : null,
      editTestCycles,
      byCategory: categoryCounts,
      orchestrationTaxCallsPct,
      orchestrationTaxTimePct,
      byName: toolByName,
    },
    subagents: {
      count: subagentBreakdown.length,
      totalWallMs: subagentTotalWallMs,
      unionWallMs: subagentUnionWallMs,
      parallelSpeedup,
      bySession: subagentBreakdown,
    },
    collaboration: {
      coordinatorPeakContextTokens,
      coordinatorContextOffloadPct: totalTokens.totalTokens > 0
        ? roundTo((subagentTokens.totalTokens / totalTokens.totalTokens) * 100, 1)
        : 0,
      distinctSubagentsEditing: new Set(
        [...subagentEditedFilesMap.values()].flatMap(set => [...set]),
      ).size,
      concurrentFileOverlaps: [...subagentEditedFilesMap.entries()]
        .filter(([, editors]) => editors.size >= 2)
        .map(([file]) => file)
        .sort(),
      concurrentFileOverlapCount: [...subagentEditedFilesMap.values()].filter(editors => editors.size >= 2).length,
      branchDiffCalls,
      branchMergeCalls,
      branchMergeClean,
      branchMergeConflicts,
    },
  }
}

// ---------------------------------------------------------------------------
// Flat CSV export (`tasks.csv`)
// ---------------------------------------------------------------------------

function csvCell(value) {
  if (value === null || value === undefined) return ''
  const str = String(value)
  if (/[",\r\n]/u.test(str)) {
    return `"${str.replaceAll('"', '""')}"`
  }
  return str
}

const CSV_COLUMNS = [
  'runId',
  'repeat',
  'track',
  'taskId',
  'suite',
  'dimension',
  'language',
  'scenarios',
  'passed',
  'verifyPassed',
  'subtestScorePct',
  'allGatesPassed',
  'doneOk',
  'failureCategory',
  'setupDurationMs',
  'devDurationMs',
  'verifyDurationMs',
  'totalDurationMs',
  'llmInferenceMs',
  'llmRetryBackoffMs',
  'sandboxColdBootMs',
  'toolWallMs',
  'orchestrationToolMs',
  'approvalWaitMs',
  'frameworkOverheadMs',
  'turns',
  'llmSteps',
  'llmRetries',
  'reasoningSteps',
  'avgToolFanout',
  'toolCalls',
  'toolErrors',
  'toolSuccessRatePct',
  'toolRetries',
  'editTestCycles',
  'orchestrationTaxCallsPct',
  'orchestrationTaxTimePct',
  'inputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'outputTokens',
  'totalTokens',
  'cacheHitRatePct',
  'peakContextTokens',
  'estimatedCostUsd',
  'subagentCount',
  'subagentParallelSpeedup',
  'coordinatorPeakContextTokens',
  'coordinatorContextOffloadPct',
  'concurrentFileOverlapCount',
  'patchFilesChanged',
  'patchInsertions',
  'patchDeletions',
  'untrackedArtifacts',
  'peakDiskKb',
  'importDedupRatioPct',
  'prewarmDurationMs',
  'warmTurnDurationMs',
  'pauseDurationMs',
  'destroyDurationMs',
]

/** Render normalized benchmark task records as RFC-4180 CSV for downstream plotting. */
export function formatTasksCsv(records = [], { runId = '' } = {}) {
  const rows = [CSV_COLUMNS.join(',')]
  for (const r of records) {
    const tel = r.telemetry ?? r.traceAudit?.telemetry ?? null
    const tok = tel?.tokens?.total ?? null
    const tim = tel?.timing ?? null
    const stp = tel?.steps ?? null
    const tls = tel?.tools ?? null
    const sub = tel?.subagents ?? null
    const patch = r.patchStats ?? null
    const infra = r.infraMetrics ?? null

    const vals = [
      runId,
      r.repeat ?? 1,
      r.track,
      r.taskId,
      r.suite,
      r.dimension ?? '',
      r.language,
      Array.isArray(r.scenarios) ? r.scenarios.join('|') : '',
      Boolean(r.passed),
      Boolean(r.verify?.passed ?? r.passed),
      r.subtestStats?.scorePct ?? r.verify?.subtestStats?.scorePct ?? '',
      r.allGatesPassed ?? '',
      Boolean(r.doneOk),
      r.failureCategory ?? '',
      r.setupDurationMs ?? 0,
      r.devDurationMs ?? 0,
      r.verifyDurationMs ?? 0,
      (r.devDurationMs ?? 0) + (r.verifyDurationMs ?? 0),
      tim?.llmInferenceMs ?? '',
      tim?.llmRetryBackoffMs ?? '',
      tim?.sandboxColdBootMs ?? '',
      tim?.toolWallMs ?? '',
      tim?.toolMsByCategory?.cloud_orchestration ?? '',
      tim?.approvalWaitMs ?? '',
      tim?.frameworkOverheadMs ?? '',
      stp?.turns ?? '',
      stp?.llmSteps ?? '',
      stp?.llmRetries ?? '',
      stp?.reasoningSteps ?? '',
      stp?.avgToolFanout ?? '',
      r.toolCalls ?? tls?.total ?? 0,
      r.toolErrorCount ?? tls?.errors ?? 0,
      tls?.successRatePct ?? '',
      tls?.retries ?? '',
      tls?.editTestCycles ?? '',
      tls?.orchestrationTaxCallsPct ?? '',
      tls?.orchestrationTaxTimePct ?? '',
      tok?.inputTokens ?? '',
      tok?.cacheReadTokens ?? '',
      tok?.cacheWriteTokens ?? '',
      tok?.outputTokens ?? '',
      tok?.totalTokens ?? '',
      tel?.tokens?.cacheHitRatePct ?? '',
      tel?.tokens?.peakContextTokens ?? '',
      tel?.tokens?.cost?.estimatedUsd ?? '',
      sub?.count ?? r.subagentCount ?? 0,
      sub?.parallelSpeedup ?? '',
      tel?.collaboration?.coordinatorPeakContextTokens ?? '',
      tel?.collaboration?.coordinatorContextOffloadPct ?? '',
      tel?.collaboration?.concurrentFileOverlapCount ?? '',
      patch?.filesChanged ?? '',
      patch?.insertions ?? '',
      patch?.deletions ?? '',
      patch?.untrackedArtifactCount ?? '',
      r.peakDiskKb ?? '',
      infra?.importDedupRatioPct ?? '',
      infra?.prewarmDurationMs ?? '',
      infra?.warmTurnDurationMs ?? '',
      infra?.pauseDurationMs ?? '',
      infra?.destroyDurationMs ?? '',
    ]
    rows.push(vals.map(csvCell).join(','))
  }
  return `${rows.join('\n')}\n`
}
