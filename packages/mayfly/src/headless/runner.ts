/**
 * Non-TTY headless runner over official dsh Client APIs and Mayfly Host projections.
 * @module @ephemeral-ai/mayfly/headless/runner
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding, SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { TYPERT_REMOTE } from '@ephemeral-ai/mayfly-host/remote'
import type {
  ConversationEntry,
  ConversationFacts,
  ConversationProjection,
  MayflySandboxStatus,
  MayflySubagentTreeEntry,
} from '@ephemeral-ai/mayfly-host/types'
import { canonicalHostBaseUrl } from '../client/auth.ts'
import { createHostClient } from '../client/host-client.ts'
import { HostKey, type HostClient } from '../client/types.ts'
import { mayflySessionReferenceSource } from '../hosts/host-registry.ts'
import { subscribeSessionChanges } from '../hosts/session-facts.ts'
import {
  onApprovalRequest,
  type ApprovalOutcome,
  type ApprovalRequest,
  type QuestionAnswer,
  type QuestionItem,
  type QuestionRequest,
  type RemoteQuestionProjection,
} from '../app/interactions/official.ts'

/** Default overall turn timeout in headless mode (5 minutes). */
export const DEFAULT_HEADLESS_TIMEOUT_MS = 300_000

/** Minimum `--timeout` (60 seconds) at which automatic pre-timeout wind-down notices activate. */
export const MIN_HEADLESS_WIND_DOWN_TIMEOUT_MS = 60_000

/** Maximum automatic pre-timeout wind-down grace window for standard runs (90 seconds). */
export const MAX_HEADLESS_GRACE_PERIOD_MS = 90_000

/** Maximum automatic pre-timeout wind-down grace window for `--team` multi-agent runs (210 seconds). */
export const MAX_TEAM_HEADLESS_GRACE_PERIOD_MS = 210_000

const SANDBOX_POLL_INTERVAL_MS = 2_000
const SUBAGENT_POLL_INTERVAL_MS = 250
const SUBAGENT_SETTLE_DRAIN_MS = 100
const CANCEL_GRACE_MS = 1_500
const PROBE_GRACE_MS = 2_000

/** Supported headless stdout formats. */
export type HeadlessOutputFormat = 'text' | 'jsonl'

/** Supported headless handling policies for `ask_user_question`. */
export type HeadlessQuestionsMode = 'recommended' | 'fail'

/** Client-safe subagent summary emitted in the terminal JSONL `done` event. */
export interface HeadlessSubagentSummary {
  readonly sessionId: string
  readonly parentId: string
  readonly depth: number
  readonly label?: string
  readonly mode?: string
  readonly activity: 'running' | 'inactive'
}

/** Structured JSONL events emitted by headless mode when `--output-format jsonl` is active. */
export type HeadlessJsonlEvent =
  | {
    readonly type: 'session'
    readonly sessionId: string
    readonly preset: string | null
    readonly cwd: string
  }
  | {
    readonly type: 'sandbox'
    readonly status: MayflySandboxStatus
  }
  | {
    readonly type: 'tool_call'
    readonly callId: string
    readonly name: string
    readonly status: string
  }
  | {
    readonly type: 'tool_result'
    readonly callId: string
    readonly name: string
    readonly isError: boolean
  }
  | {
    readonly type: 'approval'
    readonly id: string
    readonly decision: 'approved' | 'denied'
  }
  | {
    readonly type: 'question'
    readonly callId: string
    readonly action: 'answered' | 'failed'
  }
  | {
    readonly type: 'assistant'
    readonly text: string
  }
  | {
    readonly type: 'done'
    readonly sessionId: string
    readonly ok: boolean
    readonly durationMs: number
    readonly sandboxStatus: MayflySandboxStatus | null
    readonly subagents: readonly HeadlessSubagentSummary[]
    readonly error?: string
  }

/** Configuration for one non-TTY headless execution against a dsh Host. */
export interface HeadlessRunOptions {
  readonly startupUrl: string
  readonly hostId?: string
  readonly sessionId?: string
  readonly cwd?: string
  readonly task: string
  readonly preset?: string
  readonly outputFormat?: HeadlessOutputFormat
  readonly permissionMode?: string
  readonly autoApprove?: boolean
  readonly team?: boolean
  readonly swarm?: boolean
  readonly questions?: HeadlessQuestionsMode
  readonly timeoutMs?: number
  /**
   * Optional wind-down grace window (ms) before hard `timeoutMs` aborts the run.
   * When omitted, runs with `timeoutMs >= 60_000` default to `min(90_000, floor(timeoutMs * 0.1))`
   * (`min(210_000, floor(timeoutMs * 0.12))` when `team: true` or `swarm: true`).
   * Pass `0` to disable the pre-timeout wind-down steer notice.
   */
  readonly gracePeriodMs?: number
  readonly stdout?: (chunk: string) => void
  readonly signal?: AbortSignal
  /** Optional Client factory override for deterministic unit tests. */
  readonly createClient?: (options: {
    readonly key: HostKey
    readonly startupUrl: string
    readonly mayflyHost: typeof TYPERT_REMOTE
  }) => Promise<HostClient>
}

/** Result returned to programmatic callers when a headless run finishes cleanly. */
export interface HeadlessRunResult {
  readonly ok: true
  readonly sessionId: string
  readonly text: string
  readonly durationMs: number
  readonly sandboxStatus: MayflySandboxStatus | null
  readonly subagents: readonly HeadlessSubagentSummary[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function redactErrorText(error: unknown, startupUrl: string): string {
  let message = error instanceof Error ? error.message : String(error)
  const secrets = new Set<string>([startupUrl])
  try {
    const parsed = new URL(startupUrl)
    secrets.add(parsed.href)
    const token = parsed.searchParams.get('token')
    if (token !== null && token !== '') {
      secrets.add(token)
      secrets.add(encodeURIComponent(token))
    }
  } catch {
    // Ignore malformed startup URLs during best-effort redaction.
  }
  for (const secret of [...secrets].filter(value => value !== '').sort((left, right) => right.length - left.length)) {
    message = message.replaceAll(secret, '<redacted>')
  }
  return message
    .replaceAll(/([?&](?:token|cookie)=)[^&\s]+/giu, '$1<redacted>')
    .replaceAll(/((?:cookie|authorization)\s*:\s*)[^\r\n]+/giu, '$1<redacted>')
}

function createAbortError(message: string): Error {
  const error = new Error(message)
  error.name = 'AbortError'
  return error
}

function createQuestionError(code: 'ASK_ABORTED' | 'ASK_CANCELLED'): Error {
  const message = code === 'ASK_ABORTED'
    ? 'ask_user_question was aborted before the user answered'
    : 'the user cancelled ask_user_question'
  const error = new Error(message) as Error & { code: string }
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

async function waitForConnection(client: HostClient, signal: AbortSignal): Promise<void> {
  let check!: () => void
  const ready = new Promise<void>((resolve, reject) => {
    check = (): void => {
      if (signal.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : createAbortError('Headless connection aborted'))
        return
      }
      const state = client.state.getSnapshot()
      if (state.status === 'authentication-required' || state.status === 'failed') {
        reject(state.error)
        return
      }
      if (state.status === 'detached') {
        reject(new Error('Host Client is detached'))
        return
      }
      if (state.status === 'connected' && client.connection.generation.getSnapshot() !== undefined) {
        resolve()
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

async function validatePreset(client: HostClient, presetId: string): Promise<void> {
  const roster = await client.remote.agentPresets.list()
  if (!roster.ok) throw new Error(roster.error.message)
  const found = roster.value.presets.find(preset => preset.id === presetId)
  if (found === undefined) throw new Error(`Unknown agent preset "${presetId}"`)
  if (found.broken !== undefined) throw new Error(`Agent preset "${presetId}" is unavailable: ${found.broken}`)
}

function readAgentPreset(value: unknown): string | null | undefined {
  return value === null || typeof value === 'string' ? value : undefined
}

function readWorkingDirectory(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function readConversationProjection(value: unknown): ConversationProjection | undefined {
  if (!isRecord(value) || !Array.isArray(value['entries']) || typeof value['streaming'] !== 'boolean') return undefined
  if (!Array.isArray(value['settledSteps']) || !Array.isArray(value['turns'])) return undefined
  return value as unknown as ConversationProjection
}

function readConversationFacts(value: unknown): ConversationFacts | undefined {
  if (!isRecord(value) || typeof value['active'] !== 'boolean' || typeof value['turn'] !== 'number') return undefined
  return value as unknown as ConversationFacts
}

function queuedReplies(snapshot: unknown): Set<string> {
  const inbox = isRecord(snapshot) ? snapshot : undefined
  const queued = new Set<string>()
  for (const lane of [inbox?.['next-step'], inbox?.['next-turn']]) {
    if (!Array.isArray(lane)) continue
    for (const message of lane) {
      const source = isRecord(message) && isRecord(message['source']) ? message['source'] : undefined
      if (source?.['kind'] === 'user-question-reply' && typeof source['callId'] === 'string') {
        queued.add(source['callId'])
      }
    }
  }
  return queued
}

function hasPendingInboxMessages(snapshot: unknown): boolean {
  const inbox = isRecord(snapshot) ? snapshot : undefined
  for (const lane of [inbox?.['next-step'], inbox?.['next-turn']]) {
    if (Array.isArray(lane) && lane.some(item => isRecord(item))) return true
  }
  return false
}

function buildRecommendedAnswer(questions: readonly QuestionItem[]): QuestionAnswer {
  return {
    answers: questions.map(question => {
      const first = question.options?.[0]
      if (first === undefined) {
        throw new Error(`Cannot select recommended answer for question "${question.question}": no options available`)
      }
      return { id: question.id, selected: [first.label] }
    }),
  }
}

function formatQuestionLabel(questions: readonly QuestionItem[], callId?: string): string {
  const text = questions[0]?.question.trim()
  if (text !== undefined && text !== '') return text
  return callId === undefined ? 'ask_user_question' : `ask_user_question (${callId})`
}

function isOwnedSession(client: HostClient, rootId: SessionId, targetId: SessionId | undefined): boolean {
  if (targetId === undefined) return false
  if (targetId === rootId) return true
  const byId = client.sessions.list.getSnapshot().byId
  let current: SessionId | undefined = targetId
  const seen = new Set<SessionId>()
  while (current !== undefined && !seen.has(current)) {
    seen.add(current)
    const parentId: SessionId | undefined = byId[current]?.parentId
    if (parentId === rootId) return true
    current = parentId
  }
  return false
}

function isNewEntry(entry: ConversationEntry, baselineTurn: number, baselineIds: ReadonlySet<string>): boolean {
  return entry.turn > baselineTurn || !baselineIds.has(entry.id)
}

function latestAssistantText(
  entries: readonly ConversationEntry[],
  baselineTurn: number,
  baselineIds: ReadonlySet<string>,
): string {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!
    if (!isNewEntry(entry, baselineTurn, baselineIds)) continue
    if (entry.kind === 'assistant' && entry.text.trim() !== '') return entry.text
  }
  return ''
}

function mapSubagents(entries: readonly MayflySubagentTreeEntry[]): readonly HeadlessSubagentSummary[] {
  const rows: HeadlessSubagentSummary[] = []
  for (const entry of entries) {
    if (entry.kind !== 'child') continue
    rows.push({
      sessionId: String(entry.id),
      parentId: String(entry.parentId),
      depth: entry.depth,
      ...(entry.label === undefined ? {} : { label: entry.label }),
      ...(entry.mode === undefined ? {} : { mode: entry.mode }),
      activity: entry.activity,
    })
  }
  return rows
}

async function readSandboxStatus(
  client: HostClient,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<MayflySandboxStatus | undefined> {
  if (typeof client.remote.mayflyHost?.sandboxStatus !== 'function') return undefined
  const controller = new AbortController()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const timer = setTimeout(() => { controller.abort() }, PROBE_GRACE_MS)
  timer.unref()
  try {
    const result = await client.remote.mayflyHost.sandboxStatus({ sessionId }, combined)
    return result.ok ? result.value : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

async function readSubagents(
  client: HostClient,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<readonly HeadlessSubagentSummary[]> {
  if (typeof client.remote.mayflyHost?.subagentTree !== 'function') return []
  const controller = new AbortController()
  const combined = signal === undefined ? controller.signal : AbortSignal.any([signal, controller.signal])
  const timer = setTimeout(() => { controller.abort() }, PROBE_GRACE_MS)
  timer.unref()
  try {
    const result = await client.remote.mayflyHost.subagentTree({ sessionId }, combined)
    return result.ok ? mapSubagents(result.value) : []
  } catch {
    return []
  } finally {
    clearTimeout(timer)
  }
}

async function cancelTurnSafely(client: HostClient, binding: SessionBinding): Promise<void> {
  if (client.state.getSnapshot().status !== 'connected') return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      binding.session.cancel().then(() => undefined, () => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, CANCEL_GRACE_MS)
        timer.unref()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function steerRunningSubagentsForWindDown(
  client: HostClient,
  rootSessionId: SessionId,
  remainingSec: number,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  const children = await readSubagents(client, rootSessionId, signal)
  const runningChildren = children.filter(
    child => child.activity === 'running' && child.sessionId !== String(rootSessionId),
  )
  if (runningChildren.length === 0 || signal.aborted) return

  const childNotice = `[System headless --timeout notice] Approximately ${String(remainingSec)}s remain in the parent CLI run (including parent branch integration and verification). Stop starting new searches or test loops now: keep modified files syntactically valid, remove temporary scratch files, and finish your turn immediately with your summary so the Lead can integrate your work before timeout.`

  await Promise.allSettled(runningChildren.map(async child => {
    const controller = new AbortController()
    const combined = AbortSignal.any([signal, controller.signal])
    const timer = setTimeout(() => { controller.abort() }, PROBE_GRACE_MS)
    timer.unref()
    let childRef: SessionReference | undefined
    try {
      childRef = client.sessions.retain(SessionId(child.sessionId), {
        source: mayflySessionReferenceSource,
        signal: combined,
      })
      const childBinding = await childRef.ready
      if (!combined.aborted) {
        await childBinding.session.prompt(
          [{ type: 'text', text: childNotice }],
          'steer',
          combined,
        )
      }
    } catch {
      // Best-effort child steer; parent wind-down continues regardless.
    } finally {
      clearTimeout(timer)
      childRef?.release()
    }
  }))
}

function resolveHeadlessGracePeriodMs(
  timeoutMs: number,
  gracePeriodMs: number | undefined,
  team: boolean,
): number {
  if (gracePeriodMs === undefined) {
    if (timeoutMs < MIN_HEADLESS_WIND_DOWN_TIMEOUT_MS) return 0
    return team
      ? Math.min(MAX_TEAM_HEADLESS_GRACE_PERIOD_MS, Math.floor(timeoutMs * 0.12))
      : Math.min(MAX_HEADLESS_GRACE_PERIOD_MS, Math.floor(timeoutMs * 0.1))
  }
  if (!Number.isSafeInteger(gracePeriodMs) || gracePeriodMs < 0 || gracePeriodMs >= timeoutMs) {
    throw new Error('gracePeriodMs must be a non-negative integer smaller than --timeout')
  }
  return gracePeriodMs
}

/**
 * Execute one prompt against a dsh Host in non-TTY headless mode and detach cleanly.
 * @param options - startup URL, task text, preset/permission/question/timeout policies, and output format.
 * @returns completion summary when the turn succeeds; rejects with a redacted Error otherwise.
 */
export async function runHeadless(options: HeadlessRunOptions): Promise<HeadlessRunResult> {
  if (options.task.trim() === '') {
    throw new Error('Headless mode requires a non-empty task')
  }
  if (options.team === true && options.swarm === true) {
    throw new Error('--team and --swarm cannot be combined')
  }
  const outputFormat: HeadlessOutputFormat = options.outputFormat ?? 'text'
  const questionsMode: HeadlessQuestionsMode = options.questions ?? 'fail'
  const autoApprove = options.autoApprove === true || options.permissionMode === 'danger-full-access'
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEADLESS_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('--timeout must be a positive integer in milliseconds')
  }
  const effectiveGraceMs = resolveHeadlessGracePeriodMs(
    timeoutMs,
    options.gracePeriodMs,
    options.team === true || options.swarm === true,
  )

  const write = options.stdout ?? ((chunk: string) => { process.stdout.write(chunk) })
  const emitJsonl = (event: HeadlessJsonlEvent): void => {
    if (outputFormat === 'jsonl') write(`${JSON.stringify(event)}\n`)
  }
  const startedAt = Date.now()
  const runController = new AbortController()
  let abortReason: Error | undefined

  const triggerAbort = (error: Error): void => {
    abortReason ??= error
    if (!runController.signal.aborted) runController.abort(error)
  }

  const onCallerAbort = (): void => {
    const reason = options.signal?.reason
    triggerAbort(reason instanceof Error ? reason : createAbortError('Headless run aborted'))
  }
  if (options.signal?.aborted === true) onCallerAbort()
  options.signal?.addEventListener('abort', onCallerAbort, { once: true })

  const onSigint = (): void => { triggerAbort(createAbortError('Headless run interrupted by SIGINT')) }
  const onSigterm = (): void => { triggerAbort(createAbortError('Headless run interrupted by SIGTERM')) }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  const timeoutTimer = setTimeout(() => {
    triggerAbort(new Error(`Headless run timed out after ${String(timeoutMs)}ms`))
  }, timeoutMs)
  timeoutTimer.unref()

  let client: HostClient | undefined
  let reference: SessionReference | undefined
  let binding: SessionBinding | undefined
  let sessionId: SessionId | undefined
  let hasSandbox = false
  let lastSandboxStatus: MayflySandboxStatus | undefined
  let lastSandboxJson: string | undefined
  let sandboxPollTimer: ReturnType<typeof setInterval> | undefined
  let promptSubmitted = false
  let turnSettled = false
  let turnCompletedOnHost = false
  let finalText = ''
  let runError: Error | undefined
  const cleanups: Array<() => void> = []

  const recordSandboxStatus = (status: MayflySandboxStatus | undefined): void => {
    if (status === undefined) return
    const serialized = JSON.stringify(status)
    if (serialized === lastSandboxJson) return
    lastSandboxJson = serialized
    lastSandboxStatus = status
    emitJsonl({ type: 'sandbox', status })
  }

  let finalSandboxStatus: MayflySandboxStatus | null = null
  let subagents: readonly HeadlessSubagentSummary[] = []
  let durationMs = 0

  try {
    runController.signal.throwIfAborted()
    const url = new URL(options.startupUrl)
    const key = options.hostId === undefined
      ? HostKey(canonicalHostBaseUrl(url).href)
      : HostKey(options.hostId)
    const createClient = options.createClient ?? (input => createHostClient(input))
    client = await createClient({ key, startupUrl: options.startupUrl, mayflyHost: TYPERT_REMOTE })
    runController.signal.throwIfAborted()

    await waitForConnection(client, runController.signal)
    await client.sessions.refresh()
    runController.signal.throwIfAborted()

    if (typeof client.remote.mayflyHost?.capabilities === 'function') {
      const capabilities = await client.remote.mayflyHost.capabilities()
      runController.signal.throwIfAborted()
      hasSandbox = capabilities.ok && capabilities.value.features.includes('sandbox')
    }

    if (options.preset !== undefined) {
      await validatePreset(client, options.preset)
      runController.signal.throwIfAborted()
    }

    const requestedCwd = options.cwd ?? process.cwd()
    sessionId = options.sessionId === undefined
      ? await client.sessions.create({
        cwd: requestedCwd,
        ...(options.preset === undefined ? {} : { agentPreset: options.preset }),
      })
      : SessionId(options.sessionId)
    runController.signal.throwIfAborted()

    reference = client.sessions.retain(sessionId, {
      source: mayflySessionReferenceSource,
      signal: runController.signal,
    })
    binding = await reference.ready
    runController.signal.throwIfAborted()

    if (options.sessionId !== undefined && options.preset !== undefined) {
      const isBlank = binding.session.getSnapshot().blank
      const currentPreset = readAgentPreset(binding.session.projections.faceOf('agentPreset').getSnapshot())
      if (isBlank || currentPreset !== options.preset) {
        const selected = await client.remote.agentPresets.select(sessionId, options.preset)
        if (!selected.ok) throw new Error(selected.error.message)
      }
    }

    if (options.permissionMode !== undefined) {
      const permission = await client.remote.commands.execute(
        sessionId,
        `/permission ${options.permissionMode}`,
        [],
        runController.signal,
      )
      if (!permission.ok) throw new Error(permission.error.message)
      if (permission.value === undefined) throw new Error('Permission command is unavailable on this Host')
      if (permission.value.result.kind === 'error') {
        throw new Error(permission.value.result.text ?? 'Permission command failed')
      }
    }

    if (options.team === true) {
      const setTeamEnabled = (client.remote as {
        readonly agentTeams?: {
          readonly setEnabled?: (id: SessionId, enabled: boolean, signal?: AbortSignal) => Promise<
            | { readonly ok: true, readonly value: unknown }
            | { readonly ok: false, readonly error: { readonly message: string } }
          >
        }
      }).agentTeams?.setEnabled
      if (typeof setTeamEnabled !== 'function') {
        throw new Error('Agent Teams is unavailable on this Host')
      }
      const teamRes = await setTeamEnabled(sessionId, true, runController.signal)
      if (!teamRes.ok) throw new Error(teamRes.error.message)
    }

    if (options.swarm === true) {
      const sandboxAction = client.remote.mayflyHost?.sandboxAction
      if (typeof sandboxAction !== 'function') {
        throw new Error('Cloud Swarm Mode is unavailable on this Host')
      }
      const swarmRes = await sandboxAction(
        { sessionId, action: 'configure-swarm', swarmEnabled: true },
        runController.signal,
      )
      if (!swarmRes.ok) throw new Error(swarmRes.error.message)
      recordSandboxStatus(swarmRes.value.status)
    }

    const effectivePreset = readAgentPreset(binding.session.projections.faceOf('agentPreset').getSnapshot())
      ?? options.preset
      ?? null
    const effectiveCwd = readWorkingDirectory(binding.session.projections.faceOf('workingDirectory').getSnapshot())
      ?? client.sessions.list.getSnapshot().byId[sessionId]?.cwd
      ?? requestedCwd

    emitJsonl({
      type: 'session',
      sessionId: String(sessionId),
      preset: effectivePreset,
      cwd: effectiveCwd,
    })

    if (hasSandbox) {
      recordSandboxStatus(await readSandboxStatus(client, sessionId, runController.signal))
      sandboxPollTimer = setInterval(() => {
        if (runController.signal.aborted || turnSettled || client === undefined || sessionId === undefined) return
        void readSandboxStatus(client, sessionId, runController.signal).then(status => {
          if (!runController.signal.aborted && !turnSettled) recordSandboxStatus(status)
        })
      }, SANDBOX_POLL_INTERVAL_MS)
      sandboxPollTimer.unref()
    }

    const activeClient = client
    const activeBinding = binding
    const activeSessionId = sessionId

    const convFace = activeBinding.session.projections.faceOf('mayflyConversation')
    const factsFace = activeBinding.session.projections.faceOf('mayflyConversationFacts')
    const questionsFace = activeBinding.session.projections.faceOf('userQuestions')
    const inboxFace = activeBinding.session.projections.faceOf('inbox')

    const initialConv = readConversationProjection(convFace.getSnapshot())
    const initialFacts = readConversationFacts(factsFace.getSnapshot())
    const baselineTurn = Math.max(initialFacts?.turn ?? 0, initialConv?.turns.at(-1)?.turn ?? 0)
    const baselineIds = new Set((initialConv?.entries ?? []).map(entry => entry.id))

    const emittedCalls = new Set<string>()
    const emittedResults = new Set<string>()
    const emittedAssistantIds = new Set<string>()
    const handledQuestions = new Set<string>()
    const pendingQuestionWrites = new Set<Promise<void>>()

    let sawTurnStart = false
    let sawSubagentDispatch = false
    let subagentCheckInFlight = false
    let subagentRecheckTimer: ReturnType<typeof setTimeout> | undefined
    let subagentDrainTimer: ReturnType<typeof setTimeout> | undefined
    let windDownTimer: ReturnType<typeof setTimeout> | undefined
    let latestTurnError: string | undefined
    const turnDeferred = Promise.withResolvers<void>()

    const clearWindDownTimer = (): void => {
      if (windDownTimer !== undefined) {
        clearTimeout(windDownTimer)
        windDownTimer = undefined
      }
    }
    cleanups.push(clearWindDownTimer)

    const clearSubagentTimers = (): void => {
      if (subagentRecheckTimer !== undefined) {
        clearTimeout(subagentRecheckTimer)
        subagentRecheckTimer = undefined
      }
      if (subagentDrainTimer !== undefined) {
        clearTimeout(subagentDrainTimer)
        subagentDrainTimer = undefined
      }
    }
    cleanups.push(clearSubagentTimers)

    const settleSuccess = (): void => {
      if (turnSettled) return
      turnSettled = true
      turnCompletedOnHost = true
      clearWindDownTimer()
      clearSubagentTimers()
      const conv = readConversationProjection(convFace.getSnapshot())
      if (conv !== undefined) {
        for (const entry of conv.entries) {
          if (!isNewEntry(entry, baselineTurn, baselineIds)) continue
          if (entry.kind === 'assistant' && entry.text.trim() !== '' && !emittedAssistantIds.has(entry.id)) {
            emittedAssistantIds.add(entry.id)
            emitJsonl({ type: 'assistant', text: entry.text })
          }
        }
        finalText = latestAssistantText(conv.entries, baselineTurn, baselineIds)
      }
      turnDeferred.resolve()
    }

    const failTurn = (error: unknown): void => {
      if (turnSettled) return
      turnSettled = true
      clearWindDownTimer()
      clearSubagentTimers()
      const normalized = error instanceof Error ? error : new Error(String(error))
      turnDeferred.reject(normalized)
    }

    const handleQuestions = (): void => {
      if (turnSettled || runController.signal.aborted) return
      const snapshot = questionsFace.getSnapshot() as RemoteQuestionProjection | undefined
      const active = snapshot?.active ?? []
      if (active.length === 0) return
      const queued = queuedReplies(inboxFace.getSnapshot())
      for (const row of active) {
        const callKey = String(row.callId)
        if (handledQuestions.has(callKey)) continue
        if (questionsMode === 'fail') {
          if (queued.has(callKey)) continue
          handledQuestions.add(callKey)
          emitJsonl({ type: 'question', callId: callKey, action: 'failed' })
          failTurn(new Error(`Pending user question requires interactive input (--questions fail): ${formatQuestionLabel(row.questions, callKey)}`))
          return
        }
        if (row.state !== 'continued' || queued.has(callKey)) continue
        handledQuestions.add(callKey)
        let answer: QuestionAnswer
        try {
          answer = buildRecommendedAnswer(row.questions)
        } catch (error) {
          emitJsonl({ type: 'question', callId: callKey, action: 'failed' })
          failTurn(error)
          return
        }
        const writeAnswer = (async () => {
          try {
            const response = await activeClient.remote.userQuestions.answer(activeSessionId, row.callId, answer)
            if (turnSettled || runController.signal.aborted) return
            if (!response.ok) throw new Error(response.error.message)
            if (!response.value) throw new Error(`Question ${callKey} is no longer waiting for an answer`)
            emitJsonl({ type: 'question', callId: callKey, action: 'answered' })
          } catch (error) {
            if (turnSettled || runController.signal.aborted) return
            emitJsonl({ type: 'question', callId: callKey, action: 'failed' })
            failTurn(error)
          }
        })()
        pendingQuestionWrites.add(writeAnswer)
        void writeAnswer.finally(() => {
          pendingQuestionWrites.delete(writeAnswer)
          evaluateTurn()
        })
      }
    }

    const isRootBusy = (): boolean => {
      const snap = activeBinding.session.getSnapshot()
      if (snap.running) return true
      const curFacts = readConversationFacts(factsFace.getSnapshot())
      if (curFacts?.active === true) return true
      const curConv = readConversationProjection(convFace.getSnapshot())
      if (curConv?.streaming === true) return true
      if (curConv?.turns.some(turn => turn.turn > baselineTurn && turn.endedAt === undefined) === true) return true
      if (hasPendingInboxMessages(inboxFace.getSnapshot())) return true
      const curQuestions = questionsFace.getSnapshot() as RemoteQuestionProjection | undefined
      return (curQuestions?.active?.length ?? 0) > 0 || pendingQuestionWrites.size > 0
    }

    const scheduleSubagentQuiescenceCheck = (): void => {
      if (subagentCheckInFlight || subagentDrainTimer !== undefined || turnSettled || runController.signal.aborted) {
        return
      }
      if (subagentRecheckTimer !== undefined) {
        clearTimeout(subagentRecheckTimer)
        subagentRecheckTimer = undefined
      }
      subagentCheckInFlight = true
      void (async () => {
        try {
          const children = await readSubagents(activeClient, activeSessionId, runController.signal)
          if (turnSettled || runController.signal.aborted) return
          if (isRootBusy()) {
            evaluateTurn()
            return
          }
          if (children.some(child => child.activity === 'running')) {
            subagentRecheckTimer = setTimeout(() => {
              subagentRecheckTimer = undefined
              evaluateTurn()
            }, SUBAGENT_POLL_INTERVAL_MS)
            subagentRecheckTimer.unref()
            return
          }
          subagentDrainTimer = setTimeout(() => {
            subagentDrainTimer = undefined
            if (turnSettled || runController.signal.aborted) return
            if (isRootBusy()) {
              evaluateTurn()
              return
            }
            settleSuccess()
          }, SUBAGENT_SETTLE_DRAIN_MS)
          subagentDrainTimer.unref()
        } finally {
          subagentCheckInFlight = false
        }
      })()
    }

    const evaluateTurn = (): void => {
      if (turnSettled || runController.signal.aborted) return
      const sessionSnap = activeBinding.session.getSnapshot()
      if (sessionSnap.removed) {
        turnCompletedOnHost = true
        failTurn(new Error(`Session ${String(activeSessionId)} was removed`))
        return
      }
      if (sessionSnap.promptError !== null && sessionSnap.promptError.op === 'send') {
        failTurn(new Error(sessionSnap.promptError.error.message))
        return
      }

      const conv = readConversationProjection(convFace.getSnapshot())
      const facts = readConversationFacts(factsFace.getSnapshot())

      if ((facts?.agentCalls?.length ?? 0) > 0) {
        sawSubagentDispatch = true
      }

      if (conv !== undefined) {
        for (const entry of conv.entries) {
          if (!isNewEntry(entry, baselineTurn, baselineIds)) continue
          if (entry.kind === 'tool') {
            if (
              entry.name === 'subagent'
              || entry.name === 'subagent_fork'
              || entry.name === 'send_message'
              || entry.name === 'swarm'
              || entry.name === 'post_message'
            ) {
              sawSubagentDispatch = true
            }
            if (!emittedCalls.has(entry.callId)) {
              emittedCalls.add(entry.callId)
              emitJsonl({ type: 'tool_call', callId: entry.callId, name: entry.name, status: 'running' })
            }
            if (entry.result !== undefined && !emittedResults.has(entry.callId)) {
              emittedResults.add(entry.callId)
              emitJsonl({ type: 'tool_result', callId: entry.callId, name: entry.name, isError: entry.result.isError })
            }
          } else if (entry.kind === 'assistant' && !entry.streaming && entry.text.trim() !== '' && !emittedAssistantIds.has(entry.id)) {
            emittedAssistantIds.add(entry.id)
            emitJsonl({ type: 'assistant', text: entry.text })
          } else if (entry.kind === 'error') {
            latestTurnError = entry.message
          }
        }
      }

      const newTurn = conv?.turns.findLast(turn => turn.turn > baselineTurn)
      const factsNewTurn = facts !== undefined && facts.turn > baselineTurn
      if (sessionSnap.running || facts?.active === true || factsNewTurn || conv?.streaming === true || newTurn !== undefined) {
        sawTurnStart = true
      }
      if (!sawTurnStart) return

      const questionsSnap = questionsFace.getSnapshot() as RemoteQuestionProjection | undefined
      if ((questionsSnap?.active?.length ?? 0) > 0 || pendingQuestionWrites.size > 0) {
        clearSubagentTimers()
        return
      }

      const hasOpenTurn = conv?.turns.some(turn => turn.turn > baselineTurn && turn.endedAt === undefined) === true
      const turnEndedByConv = newTurn !== undefined && newTurn.endedAt !== undefined && !hasOpenTurn
      const turnEndedByFacts = factsNewTurn && !facts.active && facts.runOutcome !== undefined && !hasOpenTurn
      const turnEndedFallback = conv === undefined && facts === undefined && !sessionSnap.running

      if (!turnEndedByConv && !turnEndedByFacts && !turnEndedFallback) {
        clearSubagentTimers()
        return
      }

      const failedOutcome = (turnEndedByConv && newTurn.outcome !== undefined && newTurn.outcome !== 'completed')
        || (turnEndedByFacts && facts.runOutcome === 'failed')
        || latestTurnError !== undefined
        || sessionSnap.lastAgentError !== null

      if (failedOutcome) {
        turnCompletedOnHost = true
        const message = latestTurnError
          ?? sessionSnap.lastAgentError
          ?? (turnEndedByFacts && facts.runStopped ? 'Agent turn was stopped before completion'
            : turnEndedByConv && newTurn.outcome !== undefined ? `Agent turn ended with outcome "${newTurn.outcome}"`
              : 'Agent turn failed')
        failTurn(new Error(message))
        return
      }

      if (sessionSnap.running || facts?.active === true || conv?.streaming === true || hasPendingInboxMessages(inboxFace.getSnapshot())) {
        clearSubagentTimers()
        return
      }

      if (sawSubagentDispatch) {
        scheduleSubagentQuiescenceCheck()
        return
      }

      settleSuccess()
    }

    const offApproval = onApprovalRequest(activeClient, async function (
      this: Context,
      request: ApprovalRequest,
      next: () => Promise<ApprovalOutcome>,
    ): Promise<ApprovalOutcome> {
      const reqSessionId = activeClient.sessions.scopeOf(this)
      if (turnSettled || !isOwnedSession(activeClient, activeSessionId, reqSessionId)) return next()
      if (request.signal?.aborted) return 'cancelled'
      const approvalId = String(request.callId ?? request.toolName)
      if (autoApprove) {
        emitJsonl({ type: 'approval', id: approvalId, decision: 'approved' })
        return 'allowed-once'
      }
      emitJsonl({ type: 'approval', id: approvalId, decision: 'denied' })
      failTurn(new Error(`Tool "${request.toolName}" requires approval in headless mode; re-run with --auto-approve`))
      return 'rejected'
    })
    cleanups.push(offApproval)

    const offQuestionWaterfall = activeClient.remote.$on('user-questions/request', async function (
      this: Context,
      request: QuestionRequest,
      next: () => Promise<QuestionAnswer>,
    ): Promise<QuestionAnswer> {
      const reqSessionId = activeClient.sessions.scopeOf(this)
      if (turnSettled || !isOwnedSession(activeClient, activeSessionId, reqSessionId)) return next()
      if (request.signal?.aborted) throw createQuestionError('ASK_ABORTED')
      const callKey = request.wait?.callId === undefined ? undefined : String(request.wait.callId)
      const label = formatQuestionLabel(request.questions, callKey)
      if (questionsMode === 'fail') {
        if (callKey === undefined || !handledQuestions.has(callKey)) {
          if (callKey !== undefined) handledQuestions.add(callKey)
          emitJsonl({ type: 'question', callId: callKey ?? 'question', action: 'failed' })
          failTurn(new Error(`Pending user question requires interactive input (--questions fail): ${label}`))
        }
        throw createQuestionError('ASK_CANCELLED')
      }
      try {
        const answer = buildRecommendedAnswer(request.questions)
        if (callKey !== undefined) handledQuestions.add(callKey)
        emitJsonl({ type: 'question', callId: callKey ?? 'question', action: 'answered' })
        return answer
      } catch (error) {
        if (callKey === undefined || !handledQuestions.has(callKey)) {
          if (callKey !== undefined) handledQuestions.add(callKey)
          emitJsonl({ type: 'question', callId: callKey ?? 'question', action: 'failed' })
          failTurn(error)
        }
        throw createQuestionError('ASK_CANCELLED')
      }
    })
    cleanups.push(offQuestionWaterfall)

    cleanups.push(questionsFace.subscribe(() => { handleQuestions(); evaluateTurn() }))
    cleanups.push(inboxFace.subscribe(() => { handleQuestions(); evaluateTurn() }))
    cleanups.push(convFace.subscribe(() => { evaluateTurn() }))
    cleanups.push(factsFace.subscribe(() => { evaluateTurn() }))
    cleanups.push(subscribeSessionChanges(activeBinding.session, () => { evaluateTurn() }))

    const checkConnection = (): void => {
      const state = activeClient.state.getSnapshot()
      if (state.status === 'authentication-required' || state.status === 'failed') {
        failTurn(state.error)
      } else if (state.status === 'detached') {
        failTurn(new Error('Host Client detached during headless execution'))
      }
    }
    cleanups.push(activeClient.state.subscribe(checkConnection))

    const onRunAbort = (): void => {
      failTurn(abortReason ?? createAbortError('Headless run aborted'))
    }
    runController.signal.addEventListener('abort', onRunAbort, { once: true })
    cleanups.push(() => { runController.signal.removeEventListener('abort', onRunAbort) })

    handleQuestions()
    if (!turnSettled) {
      const submission = activeBinding.session.beginSubmission({
        mode: 'queue',
        text: options.task,
        attachments: [],
      })
      let promptResult: Awaited<ReturnType<typeof activeBinding.session.prompt>>
      try {
        promptResult = await activeBinding.session.prompt(
          [{ type: 'text', text: options.task }],
          'queue',
          runController.signal,
          submission.requestId,
        )
      } catch (error) {
        submission.abandon()
        throw error
      }
      if (!promptResult.ok) {
        throw new Error(promptResult.error.message)
      }
      promptSubmitted = true
      evaluateTurn()
      if (!turnSettled && effectiveGraceMs > 0) {
        const elapsedMs = Math.max(0, Date.now() - startedAt)
        const delayMs = Math.max(0, timeoutMs - effectiveGraceMs - elapsedMs)
        const remainingSec = Math.max(1, Math.round(Math.max(1, timeoutMs - elapsedMs - delayMs) / 1_000))
        const windDownNotice = `[System headless --timeout notice] Approximately ${String(remainingSec)}s remain before this non-interactive CLI run reaches its hard --timeout (${String(timeoutMs)}ms) and is aborted. Do NOT start new long waits or searches: wrap up in-progress edits now, keep modified files syntactically valid, remove temporary debug or scratch files, integrate ready subagent branches (and checkpoint/export if requested), run one fast check if time permits, and write your final summary.`
        windDownTimer = setTimeout(() => {
          windDownTimer = undefined
          if (sawSubagentDispatch || options.team === true || options.swarm === true) {
            void steerRunningSubagentsForWindDown(activeClient, activeSessionId, remainingSec, runController.signal)
          }
          void activeBinding.session.prompt(
            [{ type: 'text', text: windDownNotice }],
            'steer',
            runController.signal,
          ).catch(() => undefined)
        }, delayMs)
        windDownTimer.unref()
      }
    }

    await turnDeferred.promise
  } catch (error) {
    const fallback = abortReason ?? (error instanceof Error ? error : new Error(String(error)))
    runError = fallback
  } finally {
    clearTimeout(timeoutTimer)
    if (sandboxPollTimer !== undefined) clearInterval(sandboxPollTimer)
    process.removeListener('SIGINT', onSigint)
    process.removeListener('SIGTERM', onSigterm)
    options.signal?.removeEventListener('abort', onCallerAbort)

    for (const dispose of cleanups.splice(0).reverse()) dispose()

    if (promptSubmitted && !turnCompletedOnHost && client !== undefined && binding !== undefined) {
      await cancelTurnSafely(client, binding)
    }

    finalSandboxStatus = lastSandboxStatus ?? null
    if (client !== undefined && sessionId !== undefined && runError === undefined) {
      if (hasSandbox) {
        const refreshed = await readSandboxStatus(client, sessionId)
        if (refreshed !== undefined) {
          recordSandboxStatus(refreshed)
          finalSandboxStatus = refreshed
        }
      }
      subagents = await readSubagents(client, sessionId)
    } else if (!hasSandbox) {
      finalSandboxStatus = null
    }

    durationMs = Math.max(0, Date.now() - startedAt)
    if (outputFormat === 'jsonl') {
      emitJsonl({
        type: 'done',
        sessionId: sessionId === undefined ? '' : String(sessionId),
        ok: runError === undefined,
        durationMs,
        sandboxStatus: finalSandboxStatus,
        subagents,
        ...(runError === undefined ? {} : { error: redactErrorText(runError, options.startupUrl) }),
      })
    } else if (runError === undefined) {
      write(`${finalText}\n`)
    }

    reference?.release()
    if (client !== undefined) {
      await new Promise<void>(resolve => { setImmediate(resolve) })
      await client.detach()
    }
  }

  if (runError !== undefined) {
    throw new Error(redactErrorText(runError, options.startupUrl))
  }
  return {
    ok: true,
    sessionId: sessionId === undefined ? '' : String(sessionId),
    text: finalText,
    durationMs,
    sandboxStatus: finalSandboxStatus,
    subagents,
  }
}
