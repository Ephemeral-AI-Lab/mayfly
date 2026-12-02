/** Non-TTY headless runner lifecycle, JSONL schema, approvals, questions, and disposal tests. @module */
import { once } from 'node:events'
import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { SessionBinding, SessionReference, SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ConversationFacts, ConversationProjection, MayflySandboxStatus, MayflySubagentTreeEntry } from '@ephemeral-ai/mayfly-host/types'
import type { HostClient, HostConnectionState } from '../../src/client/types.ts'
import type { ApprovalListener, ApprovalOutcome, ApprovalRequest, QuestionAnswer, QuestionRequest } from '../../src/app/interactions/official.ts'
import {
  DEFAULT_HEADLESS_TIMEOUT_MS,
  MAX_HEADLESS_GRACE_PERIOD_MS,
  MAX_TEAM_HEADLESS_GRACE_PERIOD_MS,
  MIN_HEADLESS_WIND_DOWN_TIMEOUT_MS,
  runHeadless,
  type HeadlessJsonlEvent,
  type HeadlessRunOptions,
} from '../../src/headless/runner.ts'

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: (next: T): void => {
      value = next
      for (const listener of Array.from(listeners)) listener()
    },
    listenerCount: () => listeners.size,
  }
}

interface MockHarnessOptions {
  readonly sessionId?: string
  readonly blank?: boolean
  readonly preset?: string | null
  readonly cwd?: string
  readonly hasSandbox?: boolean
  readonly initialSandboxStatus?: MayflySandboxStatus
  readonly initialConversation?: ConversationProjection
  readonly initialFacts?: ConversationFacts
  readonly initialQuestions?: unknown
  readonly initialInbox?: unknown
  readonly presets?: ReadonlyArray<{ readonly id: string; readonly isDefault: boolean; readonly broken?: string }>
  readonly presetsListOk?: boolean
  readonly presetSelectOk?: boolean
  readonly hasAgentTeams?: boolean
  readonly teamSetOk?: boolean
  readonly hasSandboxAction?: boolean
  readonly sandboxActionOk?: boolean
  readonly permissionResult?: { readonly ok: true; readonly value: { readonly result: { readonly kind: 'success' | 'error'; readonly text?: string } } | undefined } | { readonly ok: false; readonly error: { readonly message: string } }
  readonly promptResult?: { readonly ok: true; readonly value: { readonly accepted: true } } | { readonly ok: false; readonly error: { readonly message: string } }
  readonly promptReject?: Error
  readonly cancelReject?: Error
  readonly cancelHang?: boolean
  readonly subagents?: readonly MayflySubagentTreeEntry[]
  readonly subagentTreeOk?: boolean
  readonly connectionInitiallyReady?: boolean
  readonly initialState?: HostConnectionState
}

function defaultSandboxStatus(overrides: Partial<MayflySandboxStatus> = {}): MayflySandboxStatus {
  return {
    enabled: true,
    state: 'running',
    sandboxId: 'sbx-1',
    storageTier: 'loop-ext4',
    activeLeases: 1,
    currentBranch: 'main',
    publishedLayer: null,
    lastWakeMs: 120,
    lastPauseMs: null,
    lastError: null,
    ...overrides,
  }
}

function baseSessionSnapshot(sessionId: SessionId, blank: boolean): SessionSnapshot {
  return {
    sessionId,
    pendingSubmissions: [],
    running: false,
    subagent: null,
    removed: false,
    openState: 'open',
    openError: null,
    hasMore: false,
    historyWasPartial: false,
    loadingOlder: false,
    historyLoadStatus: 'idle',
    promptError: null,
    blank,
    lastAgentError: null,
    promptAttempted: false,
    awaitingFirstTurn: false,
  }
}

function createMockHarness(config: MockHarnessOptions = {}) {
  const sid = SessionId(config.sessionId ?? 'sess-1')
  const generation = observable<{ readonly id: number } | undefined>(
    config.connectionInitiallyReady === false ? undefined : { id: 1 },
  )
  const connState = observable<HostConnectionState>(
    config.initialState ?? { status: 'connected', generation: 1 },
  )
  const sessionSnap = observable<SessionSnapshot>(baseSessionSnapshot(sid, config.blank ?? true))
  const convProj = observable<ConversationProjection | undefined>(config.initialConversation)
  const factsProj = observable<ConversationFacts | undefined>(config.initialFacts)
  const questionsProj = observable<unknown>(config.initialQuestions)
  const inboxProj = observable<unknown>(config.initialInbox)
  const cwdProj = observable<unknown>(config.cwd ?? '/work')
  const presetProj = observable<unknown>(config.preset ?? null)

  let scopeId: SessionId | undefined = sid
  const listState = observable<{
    readonly ids: SessionId[]
    readonly byId: Record<string, { readonly id: SessionId; readonly cwd?: string; readonly parentId?: SessionId }>
  }>({
    ids: [sid],
    byId: {
      [sid]: { id: sid, ...(config.cwd === undefined ? {} : { cwd: config.cwd }) },
    },
  })

  const remoteListeners = new Map<string, (...args: never[]) => unknown>()
  let sandboxStatusValue = config.initialSandboxStatus ?? defaultSandboxStatus()
  let sandboxPollCount = 0

  const beginSubmission = vi.fn(() => ({
    requestId: 'req-1' as never,
    abandon: vi.fn(),
  }))
  const prompt = vi.fn(async () => {
    if (config.promptReject !== undefined) throw config.promptReject
    return config.promptResult ?? { ok: true as const, value: { accepted: true as const } }
  })
  const cancel = vi.fn(async () => {
    if (config.cancelHang) return await new Promise<never>(() => {})
    if (config.cancelReject !== undefined) throw config.cancelReject
    return { ok: true as const, value: { accepted: true as const } }
  })

  const binding = {
    sessionId: sid,
    session: {
      sessionId: sid,
      getSnapshot: sessionSnap.getSnapshot,
      subscribe: sessionSnap.subscribe,
      beginSubmission,
      prompt,
      cancel,
      projections: {
        faceOf(key: string) {
          switch (key) {
            case 'mayflyConversation': return convProj
            case 'mayflyConversationFacts': return factsProj
            case 'userQuestions': return questionsProj
            case 'inbox': return inboxProj
            case 'workingDirectory': return cwdProj
            case 'agentPreset': return presetProj
            default: return observable(undefined)
          }
        },
      },
    },
  } as unknown as SessionBinding

  const release = vi.fn()
  const reference: SessionReference = {
    sessionId: sid,
    binding,
    ready: Promise.resolve(binding),
    release,
    [Symbol.dispose]: release,
  }

  const create = vi.fn(async () => sid)
  const refresh = vi.fn(async () => {})
  const retain = vi.fn(() => reference)
  const detach = vi.fn(async () => {})

  const presetsList = vi.fn(async () => config.presetsListOk === false
    ? { ok: false as const, error: { code: 'err', message: 'preset list failed' } }
    : {
      ok: true as const,
      value: {
        presets: config.presets ?? [
          { id: 'default', isDefault: true },
          { id: 'mayfly-cloud', isDefault: false },
          { id: 'broken-preset', isDefault: false, broken: 'missing plugin' },
        ],
      },
    })
  const presetsSelect = vi.fn(async () => config.presetSelectOk === false
    ? { ok: false as const, error: { code: 'agent-preset/locked', message: 'preset is locked' } }
    : { ok: true as const, value: 'mayfly-cloud' })
  const agentTeamsSetEnabled = vi.fn(async () => config.teamSetOk === false
    ? { ok: false as const, error: { code: 'agent-team/err', message: 'team enable failed' } }
    : { ok: true as const, value: true })
  const commandsExecute = vi.fn(async () => config.permissionResult ?? {
    ok: true as const,
    value: { result: { kind: 'success' as const, text: 'applied' } },
  })
  const userQuestionsAnswer = vi.fn(async () => ({ ok: true as const, value: true }))
  const capabilities = vi.fn(async () => ({
    ok: true as const,
    value: {
      protocolVersion: 1,
      hostVersion: '0.1.6-rc.1',
      requiredDshVersion: '0.2.2-rc.5',
      features: config.hasSandbox === false ? ['mayflyConversation'] : ['mayflyConversation', 'sandbox'],
    },
  }))
  const sandboxStatus = vi.fn(async (_input?: unknown, _signal?: AbortSignal) => {
    sandboxPollCount += 1
    return { ok: true as const, value: sandboxStatusValue }
  })
  const sandboxAction = vi.fn(async (_input?: unknown, _signal?: AbortSignal) => {
    if (config.sandboxActionOk === false) {
      return { ok: false as const, error: { code: 'mayflyHost/sandbox-unavailable', message: 'swarm configure failed' } }
    }
    sandboxStatusValue = { ...sandboxStatusValue, swarmEnabled: true }
    return { ok: true as const, value: { action: 'configure-swarm' as const, status: sandboxStatusValue, message: 'enabled' } }
  })
  const subagentTree = vi.fn(async (_input?: unknown, _signal?: AbortSignal) => config.subagentTreeOk === false
    ? { ok: false as const, error: { code: 'subagent/err', message: 'tree failed' } }
    : { ok: true as const, value: config.subagents ?? [] })

  const client = {
    key: 'http://127.0.0.1:3080/' as never,
    origin: 'http://127.0.0.1:3080',
    connection: { generation },
    state: connState,
    sessions: {
      list: listState,
      create,
      refresh,
      retain,
      scopeOf: () => scopeId,
    },
    remote: {
      $on: vi.fn((event: string, listener: (...args: never[]) => unknown) => {
        remoteListeners.set(event, listener)
        return () => { remoteListeners.delete(event) }
      }),
      agentPresets: { list: presetsList, select: presetsSelect },
      ...(config.hasAgentTeams === false ? {} : { agentTeams: { setEnabled: agentTeamsSetEnabled } }),
      commands: { execute: commandsExecute },
      userQuestions: { answer: userQuestionsAnswer },
      mayflyHost: {
        capabilities,
        sandboxStatus,
        ...(config.hasSandboxAction === false ? {} : { sandboxAction }),
        subagentTree,
      },
    },
    detach,
  } as unknown as HostClient

  const ctx = new Context()
  const triggerApproval = (request: { readonly toolName?: string; readonly callId?: ApprovalRequest['callId']; readonly reason?: string; readonly signal?: AbortSignal } = {}, next = vi.fn(async (): Promise<ApprovalOutcome> => 'unavailable')) => {
    const fn = remoteListeners.get('approval/request') as ApprovalListener | undefined
    if (fn === undefined) throw new Error('approval/request listener not registered')
    const base: ApprovalRequest = {
      toolName: request.toolName ?? 'bash',
      ...('callId' in request ? request.callId === undefined ? {} : { callId: request.callId } : { callId: ToolCallId('call-app') }),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    }
    return fn.call(ctx, base, next)
  }
  const triggerQuestion = (request: { readonly questions?: QuestionRequest['questions']; readonly wait?: QuestionRequest['wait']; readonly signal?: AbortSignal } = {}, next = vi.fn(async (): Promise<QuestionAnswer> => ({ answers: [] }))) => {
    const fn = remoteListeners.get('user-questions/request') as ((this: Context, r: QuestionRequest, n: () => Promise<QuestionAnswer>) => Promise<QuestionAnswer>) | undefined
    if (fn === undefined) throw new Error('user-questions/request listener not registered')
    const base: QuestionRequest = {
      questions: request.questions ?? [{ id: 'q1', question: 'Pick a path?', options: [{ label: 'Option A' }, { label: 'Option B' }] }],
      ...('wait' in request ? request.wait === undefined ? {} : { wait: request.wait } : { wait: { callId: ToolCallId('q-call-1'), timed: true } }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    }
    return fn.call(ctx, base, next)
  }

  return {
    client,
    sid,
    generation,
    connState,
    sessionSnap,
    convProj,
    factsProj,
    questionsProj,
    inboxProj,
    cwdProj,
    presetProj,
    listState,
    create,
    refresh,
    retain,
    release,
    detach,
    beginSubmission,
    prompt,
    cancel,
    presetsList,
    presetsSelect,
    agentTeamsSetEnabled,
    commandsExecute,
    userQuestionsAnswer,
    capabilities,
    sandboxStatus,
    subagentTree,
    setScope: (id: SessionId | undefined) => { scopeId = id },
    setSandboxStatus: (next: MayflySandboxStatus) => { sandboxStatusValue = next },
    sandboxPollCount: () => sandboxPollCount,
    triggerApproval,
    triggerQuestion,
    disposeCtx: () => ctx.fiber.dispose(),
  }
}

const startupUrl = 'http://127.0.0.1:3080/?token=secret-token'
const contexts: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const cleanup of contexts.splice(0).reverse()) await cleanup()
})

function runWith(harness: ReturnType<typeof createMockHarness>, extra: Partial<HeadlessRunOptions> = {}) {
  contexts.push(harness.disposeCtx)
  const chunks: string[] = []
  const promise = runHeadless({
    startupUrl,
    task: 'build feature',
    createClient: async () => harness.client,
    stdout: chunk => { chunks.push(chunk) },
    ...extra,
  })
  return {
    promise,
    chunks,
    events: (): HeadlessJsonlEvent[] => chunks.join('').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as HeadlessJsonlEvent),
  }
}

describe('headless runner', () => {
  it('completes a new session turn in text mode and detaches cleanly', async () => {
    const h = createMockHarness({ cwd: '/repo', preset: 'mayfly-cloud' })
    h.prompt.mockImplementation(async () => {
      h.sessionSnap.set({ ...h.sessionSnap.getSnapshot(), running: true })
      h.factsProj.set({ phase: 'composing', active: true, turn: 1, flowDownChars: 10, agentCalls: [] })
      h.convProj.set({
        entries: [{ kind: 'assistant', id: 'a1', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'All done', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      h.factsProj.set({ phase: 'idle', active: false, turn: 1, flowDownChars: 10, runOutcome: 'completed', agentCalls: [] })
      h.sessionSnap.set({ ...h.sessionSnap.getSnapshot(), running: false })
      return { ok: true as const, value: { accepted: true as const } }
    })

    const { promise, chunks } = runWith(h, { preset: 'mayfly-cloud', permissionMode: 'accept-edits', hostId: 'custom-host' })
    const result = await promise

    expect(DEFAULT_HEADLESS_TIMEOUT_MS).toBe(300_000)
    expect(h.presetsList).toHaveBeenCalledOnce()
    expect(h.create).toHaveBeenCalledWith({ cwd: process.cwd(), agentPreset: 'mayfly-cloud' })
    expect(h.commandsExecute).toHaveBeenCalledWith(h.sid, '/permission accept-edits', [], expect.any(AbortSignal))
    expect(h.beginSubmission).toHaveBeenCalledWith({ mode: 'queue', text: 'build feature', attachments: [] })
    expect(result.text).toBe('All done')
    expect(chunks.join('')).toBe('All done\n')
    expect(h.release).toHaveBeenCalledOnce()
    expect(h.detach).toHaveBeenCalledOnce()
    expect(h.convProj.listenerCount()).toBe(0)
    expect(h.factsProj.listenerCount()).toBe(0)
    expect(h.questionsProj.listenerCount()).toBe(0)
  })

  it('writes to process.stdout when stdout override is omitted', async () => {
    const h = createMockHarness()
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true)
    h.prompt.mockImplementation(async () => {
      h.convProj.set({
        entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'via stdout', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      return { ok: true as const, value: { accepted: true as const } }
    })
    await runHeadless({ startupUrl, task: 'say hi', createClient: async () => h.client })
    expect(writeSpy).toHaveBeenCalledWith('via stdout\n')
  })

  it('emits full jsonl lifecycle events including sandbox, tools, subagents, and resume delta filtering', async () => {
    const h = createMockHarness({
      sessionId: 'resumed-1',
      blank: false,
      preset: 'mayfly-cloud',
      cwd: '/workspace',
      initialConversation: {
        entries: [
          { kind: 'tool', id: 't-old', seq: 1, updatedSeq: 1, turn: 1, step: 1, callId: 'old-call', name: 'read', arguments: '{}', startedAt: 1, channel: 'transcript', result: { content: [], text: 'old', isError: false, endedAt: 2 } },
          { kind: 'assistant', id: 'a-old', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'Old reply', streaming: false },
        ],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      },
      initialFacts: { phase: 'idle', active: false, turn: 1, flowDownChars: 5, runOutcome: 'completed', agentCalls: [] },
      subagents: [
        { kind: 'child', id: SessionId('child-1'), parentId: SessionId('resumed-1'), depth: 1, label: 'audit', mode: 'one-shot', activity: 'inactive', hasChildren: false },
        { kind: 'diagnostic', id: SessionId('diag-1'), parentId: SessionId('resumed-1'), depth: 1, reason: 'unavailable' },
      ],
    })

    const { promise, events } = runWith(h, {
      sessionId: 'resumed-1',
      preset: 'mayfly-cloud',
      outputFormat: 'jsonl',
    })

    await vi.waitFor(() => { expect(h.prompt).toHaveBeenCalledOnce() })
    expect(h.presetsSelect).not.toHaveBeenCalled()

    const prevEntries = h.convProj.getSnapshot()!.entries
    const prevTurns = h.convProj.getSnapshot()!.turns

    h.sessionSnap.set({ ...h.sessionSnap.getSnapshot(), running: true })
    h.convProj.set({
      entries: [
        ...prevEntries,
        { kind: 'tool', id: 't-1', seq: 3, updatedSeq: 3, turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: '{}', startedAt: 10, channel: 'transcript' },
      ],
      streaming: true,
      settledSteps: ['1:1'],
      turns: [...prevTurns, { turn: 2, startedAt: 10 }],
    })
    h.setSandboxStatus(defaultSandboxStatus({ state: 'paused', activeLeases: 0 }))
    h.convProj.set({
      entries: [
        ...prevEntries,
        { kind: 'tool', id: 't-1', seq: 3, updatedSeq: 4, turn: 2, step: 1, callId: 'c1', name: 'bash', arguments: '{}', startedAt: 10, channel: 'transcript', result: { content: [], text: 'ok', isError: false, endedAt: 11 } },
        { kind: 'assistant', id: 'a-new', seq: 5, updatedSeq: 5, turn: 2, step: 2, text: 'Final summary', streaming: false },
      ],
      streaming: false,
      settledSteps: ['1:1', '2:2'],
      turns: [...prevTurns, { turn: 2, startedAt: 10, endedAt: 12, outcome: 'completed' }],
    })
    h.sessionSnap.set({ ...h.sessionSnap.getSnapshot(), running: false })

    const result = await promise
    expect(result.subagents).toHaveLength(1)
    const list = events()
    expect(list.map(e => e.type)).toEqual(['session', 'sandbox', 'tool_call', 'tool_result', 'assistant', 'sandbox', 'done'])
    expect(list[0]).toEqual({ type: 'session', sessionId: 'resumed-1', preset: 'mayfly-cloud', cwd: '/workspace' })
    expect(list[2]).toEqual({ type: 'tool_call', callId: 'c1', name: 'bash', status: 'running' })
    expect(list[3]).toEqual({ type: 'tool_result', callId: 'c1', name: 'bash', isError: false })
    expect(list[4]).toEqual({ type: 'assistant', text: 'Final summary' })
    expect(list[6]).toMatchObject({
      type: 'done',
      sessionId: 'resumed-1',
      ok: true,
      sandboxStatus: { state: 'paused' },
      subagents: [{ sessionId: 'child-1', parentId: 'resumed-1', depth: 1, label: 'audit', mode: 'one-shot', activity: 'inactive' }],
    })
  })

  it('polls sandbox status during long turns and handles hosts without sandbox feature', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const h = createMockHarness()
    const { promise, events } = runWith(h, { outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(h.prompt).toHaveBeenCalledOnce() })
    h.setSandboxStatus(defaultSandboxStatus({ publishedLayer: 'L3' }))
    await vi.advanceTimersByTimeAsync(2_100)
    h.convProj.set({
      entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'Done', streaming: true }],
      streaming: false,
      settledSteps: ['1:1'],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
    })
    await promise
    expect(events().filter(e => e.type === 'sandbox')).toHaveLength(2)

    const noSbx = createMockHarness({ hasSandbox: false, subagentTreeOk: false })
    noSbx.prompt.mockImplementation(async () => {
      noSbx.convProj.set({
        entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'Plain', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      return { ok: true as const, value: { accepted: true as const } }
    })
    const plain = runWith(noSbx, { outputFormat: 'jsonl' })
    await plain.promise
    expect(plain.events().find(e => e.type === 'done')).toMatchObject({ sandboxStatus: null, subagents: [] })
  })

  it('validates presets and permission modes including blank session selection and failures', async () => {
    const blankResume = createMockHarness({ sessionId: 'blank-1', blank: true })
    blankResume.prompt.mockImplementation(async () => {
      blankResume.sessionSnap.set({ ...blankResume.sessionSnap.getSnapshot(), running: true })
      blankResume.sessionSnap.set({ ...blankResume.sessionSnap.getSnapshot(), running: false })
      return { ok: true as const, value: { accepted: true as const } }
    })
    await runWith(blankResume, { sessionId: 'blank-1', preset: 'mayfly-cloud' }).promise
    expect(blankResume.presetsSelect).toHaveBeenCalledWith(SessionId('blank-1'), 'mayfly-cloud')

    await expect(runWith(createMockHarness(), { preset: 'missing' }).promise).rejects.toThrow('Unknown agent preset "missing"')
    await expect(runWith(createMockHarness(), { preset: 'broken-preset' }).promise).rejects.toThrow('is unavailable: missing plugin')
    await expect(runWith(createMockHarness({ presetsListOk: false }), { preset: 'mayfly-cloud' }).promise).rejects.toThrow('preset list failed')
    await expect(runWith(createMockHarness({ sessionId: 'b', blank: true, presetSelectOk: false }), { sessionId: 'b', preset: 'mayfly-cloud' }).promise).rejects.toThrow('preset is locked')
    await expect(runWith(createMockHarness({ permissionResult: { ok: false, error: { message: 'perm rpc error' } } }), { permissionMode: 'bad' }).promise).rejects.toThrow('perm rpc error')
    await expect(runWith(createMockHarness({ permissionResult: { ok: true, value: undefined } }), { permissionMode: 'bad' }).promise).rejects.toThrow('Permission command is unavailable')
    await expect(runWith(createMockHarness({ permissionResult: { ok: true, value: { result: { kind: 'error', text: 'unknown mode' } } } }), { permissionMode: 'bad' }).promise).rejects.toThrow('unknown mode')
  })

  it('handles auto-approve vs fail-closed approval requests and subagent/foreign scopes', async () => {
    const hAuto = createMockHarness()
    hAuto.listState.set({
      ids: [hAuto.sid, SessionId('child-app')],
      byId: {
        [hAuto.sid]: { id: hAuto.sid },
        [SessionId('child-app')]: { id: SessionId('child-app'), parentId: hAuto.sid },
      },
    })
    const autoRun = runWith(hAuto, { autoApprove: true, outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hAuto.prompt).toHaveBeenCalledOnce() })

    hAuto.setScope(SessionId('foreign'))
    const foreignNext = vi.fn(async () => 'unavailable' as const)
    await expect(hAuto.triggerApproval({}, foreignNext)).resolves.toBe('unavailable')
    expect(foreignNext).toHaveBeenCalledOnce()

    hAuto.setScope(SessionId('child-app'))
    const aborted = new AbortController(); aborted.abort()
    await expect(hAuto.triggerApproval({ signal: aborted.signal })).resolves.toBe('cancelled')
    await expect(hAuto.triggerApproval({ callId: undefined, toolName: 'write' })).resolves.toBe('allowed-once')

    hAuto.convProj.set({
      entries: [{ kind: 'assistant', id: 'a', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'approved', streaming: false }],
      streaming: false,
      settledSteps: ['1:1'],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
    })
    await autoRun.promise
    expect(autoRun.events().find(e => e.type === 'approval')).toEqual({ type: 'approval', id: 'write', decision: 'approved' })

    const hDeny = createMockHarness()
    const denyRun = runWith(hDeny, { autoApprove: false, outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hDeny.prompt).toHaveBeenCalledOnce() })
    await expect(hDeny.triggerApproval({ toolName: 'rm_rf', callId: ToolCallId('c-deny') })).resolves.toBe('rejected')
    await expect(denyRun.promise).rejects.toThrow('Tool "rm_rf" requires approval in headless mode; re-run with --auto-approve')
    expect(denyRun.events().find(e => e.type === 'approval')).toEqual({ type: 'approval', id: 'c-deny', decision: 'denied' })
    expect(denyRun.events().at(-1)).toMatchObject({ type: 'done', ok: false })

    // --permission-mode danger-full-access implicitly auto-approves client approval waterfalls
    const hDanger = createMockHarness()
    const dangerRun = runWith(hDanger, { permissionMode: 'danger-full-access', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hDanger.prompt).toHaveBeenCalledOnce() })
    expect(hDanger.commandsExecute).toHaveBeenCalledWith(
      hDanger.sid,
      '/permission danger-full-access',
      [],
      expect.any(AbortSignal),
    )
    await expect(hDanger.triggerApproval({ toolName: 'sandbox_import', callId: ToolCallId('c-danger') })).resolves.toBe('allowed-once')
    hDanger.convProj.set({
      entries: [{ kind: 'assistant', id: 'ad', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'ok', streaming: false }],
      streaming: false,
      settledSteps: ['1:1'],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
    })
    await dangerRun.promise
  })

  it('handles ask_user_question in fail and recommended modes across live waterfalls and continued projections', async () => {
    const hFailLive = createMockHarness()
    const failLiveRun = runWith(hFailLive, { questions: 'fail', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hFailLive.prompt).toHaveBeenCalledOnce() })
    await expect(hFailLive.triggerQuestion()).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    await expect(failLiveRun.promise).rejects.toThrow('Pending user question requires interactive input (--questions fail): Pick a path?')
    expect(failLiveRun.events().find(e => e.type === 'question')).toEqual({ type: 'question', callId: 'q-call-1', action: 'failed' })

    const hFailProj = createMockHarness({
      initialQuestions: { active: [{ callId: ToolCallId('q-proj'), questions: [{ id: 'q', question: 'Already pending?' }], state: 'continued' }], settled: [] },
    })
    await expect(runWith(hFailProj, { questions: 'fail', outputFormat: 'jsonl' }).promise).rejects.toThrow('Already pending?')

    const hRecLive = createMockHarness()
    const recLiveRun = runWith(hRecLive, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hRecLive.prompt).toHaveBeenCalledOnce() })
    hRecLive.setScope(undefined)
    const foreignQNext = vi.fn(async () => ({ answers: [] }))
    await expect(hRecLive.triggerQuestion({}, foreignQNext)).resolves.toEqual({ answers: [] })
    expect(foreignQNext).toHaveBeenCalledOnce()
    hRecLive.setScope(hRecLive.sid)
    const abortedQ = new AbortController(); abortedQ.abort()
    await expect(hRecLive.triggerQuestion({ signal: abortedQ.signal })).rejects.toMatchObject({ code: 'ASK_ABORTED' })
    await expect(hRecLive.triggerQuestion()).resolves.toEqual({ answers: [{ id: 'q1', selected: ['Option A'] }] })
    hRecLive.convProj.set({
      entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'answered', streaming: false }],
      streaming: false,
      settledSteps: ['1:1'],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
    })
    await recLiveRun.promise
    expect(recLiveRun.events().find(e => e.type === 'question')).toEqual({ type: 'question', callId: 'q-call-1', action: 'answered' })

    const hNoOpt = createMockHarness()
    const noOptRun = runWith(hNoOpt, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hNoOpt.prompt).toHaveBeenCalledOnce() })
    await expect(hNoOpt.triggerQuestion({ questions: [{ id: 'q1', question: 'Free text?' }], wait: undefined })).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    await expect(noOptRun.promise).rejects.toThrow('no options available')

    const hContinued = createMockHarness()
    const contRun = runWith(hContinued, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hContinued.prompt).toHaveBeenCalledOnce() })
    hContinued.inboxProj.set({ 'next-step': [{ source: { kind: 'user-question-reply', callId: 'q-cont' } }], 'next-turn': [] })
    hContinued.questionsProj.set({ active: [{ callId: ToolCallId('q-cont'), questions: [{ id: 'c1', question: 'Continue?', options: [{ label: 'Yes (Recommended)' }] }], state: 'continued' }], settled: [] })
    expect(hContinued.userQuestionsAnswer).not.toHaveBeenCalled()
    hContinued.inboxProj.set({ 'next-step': [], 'next-turn': [] })
    await vi.waitFor(() => { expect(hContinued.userQuestionsAnswer).toHaveBeenCalledWith(hContinued.sid, ToolCallId('q-cont'), { answers: [{ id: 'c1', selected: ['Yes (Recommended)'] }] }) })
    hContinued.questionsProj.set({ active: [], settled: [] })
    hContinued.factsProj.set({ phase: 'idle', active: false, turn: 1, flowDownChars: 5, runOutcome: 'completed', agentCalls: [] })
    await contRun.promise
    expect(contRun.events().find(e => e.type === 'question')).toEqual({ type: 'question', callId: 'q-cont', action: 'answered' })

    const hContFail = createMockHarness()
    hContFail.userQuestionsAnswer.mockResolvedValueOnce({ ok: true, value: false })
    const contFailRun = runWith(hContFail, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hContFail.prompt).toHaveBeenCalledOnce() })
    hContFail.questionsProj.set({ active: [{ callId: ToolCallId('q-late'), questions: [{ id: 'c1', question: 'Continue?', options: [{ label: 'Yes' }] }], state: 'continued' }], settled: [] })
    await expect(contFailRun.promise).rejects.toThrow('no longer waiting for an answer')
  })

  it('handles timeouts, SIGINT, SIGTERM, caller abort, connection failures, and redaction cleanly', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      const hTimeout = createMockHarness({ cancelHang: true })
      const timeoutRun = runWith(hTimeout, { timeoutMs: 500, outputFormat: 'jsonl' })
      await vi.waitFor(() => { expect(hTimeout.prompt).toHaveBeenCalledOnce() })
      const rejectAssertion = expect(timeoutRun.promise).rejects.toThrow('Headless run timed out after 500ms')
      await vi.advanceTimersByTimeAsync(2_500)
      await rejectAssertion
      expect(hTimeout.cancel).toHaveBeenCalledOnce()
      expect(hTimeout.detach).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }

    const hSigint = createMockHarness()
    const sigintRun = runWith(hSigint)
    await vi.waitFor(() => { expect(hSigint.prompt).toHaveBeenCalledOnce() })
    process.emit('SIGINT')
    await expect(sigintRun.promise).rejects.toThrow('interrupted by SIGINT')
    expect(hSigint.cancel).toHaveBeenCalledOnce()

    const hSigterm = createMockHarness()
    const sigtermRun = runWith(hSigterm)
    await vi.waitFor(() => { expect(hSigterm.prompt).toHaveBeenCalledOnce() })
    process.emit('SIGTERM')
    await expect(sigtermRun.promise).rejects.toThrow('interrupted by SIGTERM')

    const callerAbort = new AbortController()
    callerAbort.abort(new Error('caller cancelled with secret-token'))
    const hAborted = createMockHarness()
    await expect(runWith(hAborted, { signal: callerAbort.signal, outputFormat: 'jsonl' }).promise).rejects.toThrow('caller cancelled with <redacted>')

    const hAuthFail = createMockHarness({
      connectionInitiallyReady: false,
      initialState: { status: 'authentication-required', generation: 1, error: new Error('bad token secret-token') as never },
    })
    await expect(runWith(hAuthFail, { outputFormat: 'jsonl' }).promise).rejects.toThrow('bad token <redacted>')

    const hDetached = createMockHarness({
      connectionInitiallyReady: false,
      initialState: { status: 'detached', generation: 1 },
    })
    await expect(runWith(hDetached).promise).rejects.toThrow('Host Client is detached')

    const hMidDisconnect = createMockHarness()
    const midRun = runWith(hMidDisconnect)
    await vi.waitFor(() => { expect(hMidDisconnect.prompt).toHaveBeenCalledOnce() })
    hMidDisconnect.connState.set({ status: 'detached', generation: 2 })
    await expect(midRun.promise).rejects.toThrow('Host Client detached during headless execution')
  })

  it('surfaces turn errors, prompt rejections, removed sessions, and invalid arguments', async () => {
    await expect(runHeadless({ startupUrl, task: '   ' })).rejects.toThrow('non-empty task')
    await expect(runHeadless({ startupUrl, task: 'hi', timeoutMs: 0 })).rejects.toThrow('positive integer')

    const hPromptReject = createMockHarness({ promptReject: new Error('network boom ?token=secret-token') })
    const rejectRun = runWith(hPromptReject, { outputFormat: 'jsonl' })
    await expect(rejectRun.promise).rejects.toThrow('network boom ?token=<redacted>')
    expect(rejectRun.events().at(-1)).toMatchObject({ type: 'done', ok: false, error: 'network boom ?token=<redacted>' })

    const hPromptErr = createMockHarness({ promptResult: { ok: false, error: { message: 'busy' } } })
    await expect(runWith(hPromptErr).promise).rejects.toThrow('busy')

    const hRemoved = createMockHarness()
    const removedRun = runWith(hRemoved)
    await vi.waitFor(() => { expect(hRemoved.prompt).toHaveBeenCalledOnce() })
    hRemoved.sessionSnap.set({ ...hRemoved.sessionSnap.getSnapshot(), removed: true })
    await expect(removedRun.promise).rejects.toThrow('was removed')

    const hSendErr = createMockHarness()
    const sendErrRun = runWith(hSendErr)
    await vi.waitFor(() => { expect(hSendErr.prompt).toHaveBeenCalledOnce() })
    hSendErr.sessionSnap.set({ ...hSendErr.sessionSnap.getSnapshot(), promptError: { op: 'send', error: { code: 'gateway/internal', message: 'send failed' } as never } })
    await expect(sendErrRun.promise).rejects.toThrow('send failed')

    const hTurnErr = createMockHarness()
    const turnErrRun = runWith(hTurnErr, { outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hTurnErr.prompt).toHaveBeenCalledOnce() })
    hTurnErr.convProj.set({
      entries: [
        { kind: 'tool', id: 't1', seq: 1, updatedSeq: 1, turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}', startedAt: 1, channel: 'transcript', result: { content: [], text: 'boom', isError: true, endedAt: 2 } },
        { kind: 'error', id: 'e1', seq: 2, updatedSeq: 2, turn: 1, message: 'LLM quota exceeded' },
      ],
      streaming: false,
      settledSteps: [],
      turns: [{ turn: 1, startedAt: 1, endedAt: 3, outcome: 'error' }],
    })
    await expect(turnErrRun.promise).rejects.toThrow('LLM quota exceeded')
    expect(turnErrRun.events().find(e => e.type === 'tool_result')).toEqual({ type: 'tool_result', callId: 'c1', name: 'bash', isError: true })

    const hStopped = createMockHarness()
    const stoppedRun = runWith(hStopped)
    await vi.waitFor(() => { expect(hStopped.prompt).toHaveBeenCalledOnce() })
    hStopped.factsProj.set({ phase: 'idle', active: false, turn: 1, flowDownChars: 0, runOutcome: 'failed', runStopped: true, agentCalls: [] })
    await expect(stoppedRun.promise).rejects.toThrow('stopped before completion')
  })

  it('connects using the default createHostClient factory against a real HTTP auth endpoint', async () => {
    const server = createServer((req, res) => {
      if (req.url?.startsWith('/connect')) {
        res.writeHead(401)
        res.end()
        return
      }
      res.writeHead(404)
      res.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      const addr = server.address() as { port: number }
      await expect(runHeadless({
        startupUrl: `http://127.0.0.1:${String(addr.port)}/?token=live-secret`,
        task: 'hello',
      })).rejects.toThrow('Host startup token was rejected')
    } finally {
      server.closeAllConnections()
      await new Promise<void>(resolve => { server.close(() => { resolve() }) })
    }
  })

  it('handles non-object projection snapshots, cwd/preset fallbacks, subagent optional fields, and empty assistant text', async () => {
    const hCatalogCwd = createMockHarness({
      cwd: '/from-catalog',
      subagents: [
        { kind: 'child', id: SessionId('child-bare'), parentId: SessionId('sess-1'), depth: 1, mode: 'one-shot', activity: 'running', hasChildren: false },
      ],
    })
    hCatalogCwd.presetProj.set(123)
    hCatalogCwd.cwdProj.set('')
    hCatalogCwd.convProj.set({ entries: [], streaming: false } as unknown as ConversationProjection)
    hCatalogCwd.prompt.mockImplementation(async () => {
      hCatalogCwd.convProj.set({
        entries: [
          { kind: 'assistant', id: 'a-base', seq: 1, updatedSeq: 1, turn: 0, step: 1, text: 'older', streaming: false },
          { kind: 'tool', id: 't-new', seq: 2, updatedSeq: 2, turn: 1, step: 1, callId: 'c-1', name: 'ls', arguments: '{}', startedAt: 1, channel: 'transcript' },
          { kind: 'assistant', id: 'a-blank', seq: 3, updatedSeq: 3, turn: 1, step: 2, text: '   ', streaming: false },
        ],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      return { ok: true as const, value: { accepted: true as const } }
    })
    // Seed a baseline entry id so latestAssistantText skips !isNewEntry on turn 0
    hCatalogCwd.convProj.set({
      entries: [{ kind: 'assistant', id: 'a-base', seq: 1, updatedSeq: 1, turn: 0, step: 1, text: 'older', streaming: false }],
      streaming: false,
      settledSteps: [],
      turns: [],
    })
    const catRun = runWith(hCatalogCwd, { outputFormat: 'jsonl' })
    const catResult = await catRun.promise
    expect(catResult.text).toBe('')
    expect(catResult.subagents).toEqual([
      { sessionId: 'child-bare', parentId: 'sess-1', depth: 1, mode: 'one-shot', activity: 'running' },
    ])
    expect(catRun.events()[0]).toEqual({
      type: 'session',
      sessionId: 'sess-1',
      preset: null,
      cwd: '/from-catalog',
    })

    const hRequestedCwd = createMockHarness()
    hRequestedCwd.cwdProj.set(undefined)
    hRequestedCwd.convProj.set({ entries: [], streaming: false } as unknown as ConversationProjection)
    hRequestedCwd.listState.set({ ids: [hRequestedCwd.sid], byId: { [hRequestedCwd.sid]: { id: hRequestedCwd.sid } } })
    ;(hRequestedCwd.client.remote as { mayflyHost?: unknown }).mayflyHost = undefined
    hRequestedCwd.prompt.mockImplementation(async () => {
      hRequestedCwd.sessionSnap.set({ ...hRequestedCwd.sessionSnap.getSnapshot(), running: true })
      hRequestedCwd.sessionSnap.set({ ...hRequestedCwd.sessionSnap.getSnapshot(), running: false })
      return { ok: true as const, value: { accepted: true as const } }
    })
    const reqRun = runWith(hRequestedCwd, { cwd: '/requested-cwd', outputFormat: 'jsonl' })
    await reqRun.promise
    expect(reqRun.events()[0]).toEqual({
      type: 'session',
      sessionId: 'sess-1',
      preset: null,
      cwd: '/requested-cwd',
    })

    const hPermNoText = createMockHarness({
      permissionResult: { ok: true, value: { result: { kind: 'error' } } },
    })
    await expect(runWith(hPermNoText, { permissionMode: 'broken' }).promise).rejects.toThrow('Permission command failed')
  })

  it('guards sandbox and subagent probes against missing methods, non-ok results, probe timeouts, and post-settlement races', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })

    const hMissingSbxFn = createMockHarness()
    ;(hMissingSbxFn.client.remote.mayflyHost as { sandboxStatus?: unknown }).sandboxStatus = undefined
    hMissingSbxFn.subagentTree.mockImplementation((_input: unknown, signal?: AbortSignal) => new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => { reject(new Error('subagent probe aborted')) }, { once: true })
    }))
    hMissingSbxFn.prompt.mockImplementation(async () => {
      hMissingSbxFn.convProj.set({
        entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'ok', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      return { ok: true as const, value: { accepted: true as const } }
    })
    const missingRun = runWith(hMissingSbxFn, { outputFormat: 'jsonl' })
    await vi.advanceTimersByTimeAsync(2_500)
    const missingRes = await missingRun.promise
    expect(missingRes.sandboxStatus).toBeNull()
    expect(missingRes.subagents).toEqual([])

    const hSbxRace = createMockHarness()
    let pollDeferred: ReturnType<typeof Promise.withResolvers<{ readonly ok: true; readonly value: MayflySandboxStatus }>> | undefined
    let callNum = 0
    hSbxRace.sandboxStatus.mockImplementation((_input: unknown, signal?: AbortSignal) => {
      callNum += 1
      if (callNum === 1) {
        return Promise.resolve({ ok: false as const, error: { code: 'sbx/err', message: 'not ready' } } as never)
      }
      if (callNum === 2) {
        pollDeferred = Promise.withResolvers()
        return pollDeferred.promise
      }
      return new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => { reject(new Error('sandbox probe aborted')) }, { once: true })
      })
    })
    const raceRun = runWith(hSbxRace, { outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hSbxRace.prompt).toHaveBeenCalledOnce() })
    await vi.advanceTimersByTimeAsync(2_000)
    expect(pollDeferred).toBeDefined()

    hSbxRace.convProj.set({
      entries: [{ kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 1, text: 'settled', streaming: false }],
      streaming: false,
      settledSteps: ['1:1'],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
    })
    pollDeferred!.resolve({ ok: true, value: defaultSandboxStatus({ publishedLayer: 'late-layer' }) })
    await vi.advanceTimersByTimeAsync(2_500)
    const raceRes = await raceRun.promise
    expect(raceRes.sandboxStatus).toBeNull()
    expect(raceRun.events().filter(e => e.type === 'sandbox')).toHaveLength(0)
  })

  it('covers question edge cases: blank labels, queued replies in fail mode, missing options, and late answer settlements', async () => {
    const hBlankLive = createMockHarness()
    const blankLiveRun = runWith(hBlankLive, { questions: 'fail', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hBlankLive.prompt).toHaveBeenCalledOnce() })
    await expect(hBlankLive.triggerQuestion({
      questions: [{ id: 'q1', question: '   ' }],
      wait: undefined,
    })).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    await expect(blankLiveRun.promise).rejects.toThrow('Pending user question requires interactive input (--questions fail): ask_user_question')
    expect(blankLiveRun.events().find(e => e.type === 'question')).toEqual({ type: 'question', callId: 'question', action: 'failed' })

    const hQueuedFail = createMockHarness({
      initialInbox: {
        'next-step': [
          null,
          {},
          { source: { kind: 'other-source', callId: 'ignored' } },
          { source: { kind: 'user-question-reply', callId: 'q-already-queued' } },
        ],
        'next-turn': [],
      },
      initialQuestions: {
        active: [
          { callId: ToolCallId('q-already-queued'), questions: [{ id: 'q0', question: 'Queued?' }], state: 'continued' },
          { callId: ToolCallId('q-blank'), questions: [], state: 'continued' },
        ],
        settled: [],
      },
    })
    await expect(runWith(hQueuedFail, { questions: 'fail', outputFormat: 'jsonl' }).promise).rejects.toThrow('ask_user_question (q-blank)')

    const hRecWaitless = createMockHarness()
    const recWaitlessRun = runWith(hRecWaitless, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hRecWaitless.prompt).toHaveBeenCalledOnce() })
    await expect(hRecWaitless.triggerQuestion({
      questions: [{ id: 'q1', question: 'Pick?', options: [{ label: 'Opt 1' }] }],
      wait: undefined,
    })).resolves.toEqual({ answers: [{ id: 'q1', selected: ['Opt 1'] }] })
    await expect(hRecWaitless.triggerQuestion({
      questions: [{ id: 'q2', question: 'No options?' }],
      wait: { callId: ToolCallId('q-no-opt'), timed: true },
    })).rejects.toMatchObject({ code: 'ASK_CANCELLED' })
    await expect(recWaitlessRun.promise).rejects.toThrow('no options available')
    expect(recWaitlessRun.events().filter(e => e.type === 'question')).toEqual([
      { type: 'question', callId: 'question', action: 'answered' },
      { type: 'question', callId: 'q-no-opt', action: 'failed' },
    ])

    const hContNoOpt = createMockHarness({
      initialQuestions: {
        active: [{ callId: ToolCallId('q-cont-no-opt'), questions: [{ id: 'c1', question: 'Open ended?' }], state: 'continued' }],
        settled: [],
      },
    })
    const contNoOptRun = runWith(hContNoOpt, { questions: 'recommended', outputFormat: 'jsonl' })
    await expect(contNoOptRun.promise).rejects.toThrow('no options available')
    expect(contNoOptRun.events().find(e => e.type === 'question')).toEqual({ type: 'question', callId: 'q-cont-no-opt', action: 'failed' })

    const hAnsRpcErr = createMockHarness()
    hAnsRpcErr.userQuestionsAnswer.mockResolvedValueOnce({ ok: false, error: { code: 'err', message: 'answer rpc failed' } } as never)
    const ansRpcErrRun = runWith(hAnsRpcErr, { questions: 'recommended', outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hAnsRpcErr.prompt).toHaveBeenCalledOnce() })
    hAnsRpcErr.questionsProj.set({
      active: [{ callId: ToolCallId('q-rpc-err'), questions: [{ id: 'c1', question: 'Go?', options: [{ label: 'Yes' }] }], state: 'continued' }],
      settled: [],
    })
    await expect(ansRpcErrRun.promise).rejects.toThrow('answer rpc failed')

    const hLateResolve = createMockHarness()
    const answerResolveDeferred = Promise.withResolvers<{ readonly ok: true; readonly value: boolean }>()
    hLateResolve.userQuestionsAnswer.mockReturnValueOnce(answerResolveDeferred.promise)
    const lateResolveCtrl = new AbortController()
    const lateResolveRun = runWith(hLateResolve, { questions: 'recommended', signal: lateResolveCtrl.signal, outputFormat: 'jsonl' })
    await vi.waitFor(() => { expect(hLateResolve.prompt).toHaveBeenCalledOnce() })
    const activeQ = {
      active: [{ callId: ToolCallId('q-inflight'), questions: [{ id: 'c1', question: 'Wait?', options: [{ label: 'Yes' }] }], state: 'continued' }],
      settled: [],
    }
    hLateResolve.questionsProj.set(activeQ)
    // Duplicate emission while writeAnswer is still in flight hits handledQuestions guard
    hLateResolve.questionsProj.set({ ...activeQ })
    expect(hLateResolve.userQuestionsAnswer).toHaveBeenCalledOnce()
    const lateResolveExpectation = expect(lateResolveRun.promise).rejects.toThrow('Headless run aborted')
    lateResolveCtrl.abort('non-error-abort')
    // Emitting after abort hits early return in handleQuestions
    hLateResolve.questionsProj.set({ ...activeQ })
    answerResolveDeferred.resolve({ ok: true, value: true })
    await lateResolveExpectation

    const hLateReject = createMockHarness({ cancelReject: new Error('cancel rpc rejected') })
    const answerRejectDeferred = Promise.withResolvers<{ readonly ok: true; readonly value: boolean }>()
    hLateReject.userQuestionsAnswer.mockReturnValueOnce(answerRejectDeferred.promise)
    const lateRejectCtrl = new AbortController()
    const lateRejectRun = runWith(hLateReject, { questions: 'recommended', signal: lateRejectCtrl.signal })
    await vi.waitFor(() => { expect(hLateReject.prompt).toHaveBeenCalledOnce() })
    hLateReject.questionsProj.set(activeQ)
    const lateRejectExpectation = expect(lateRejectRun.promise).rejects.toThrow('Headless run aborted')
    lateRejectCtrl.abort('non-error-abort')
    answerRejectDeferred.reject(new Error('late network error'))
    await lateRejectExpectation
    expect(hLateReject.cancel).toHaveBeenCalledOnce()
  })

  it('handles connection aborts, non-Error failures, cancel rejections, and alternative turn failure outcomes', async () => {
    const hWaitAbort = createMockHarness({
      connectionInitiallyReady: false,
      initialState: { status: 'connecting', generation: 0 },
    })
    const waitAbortCtrl = new AbortController()
    const waitAbortRun = runWith(hWaitAbort, { signal: waitAbortCtrl.signal })
    await vi.waitFor(() => { expect(hWaitAbort.connState.listenerCount()).toBeGreaterThan(0) })
    const waitAbortExpectation = expect(waitAbortRun.promise).rejects.toThrow('Headless run aborted')
    waitAbortCtrl.abort('plain-string-reason')
    process.emit('SIGINT')
    await waitAbortExpectation

    const hConnFail = createMockHarness()
    const connFailRun = runWith(hConnFail)
    await vi.waitFor(() => { expect(hConnFail.prompt).toHaveBeenCalledOnce() })
    hConnFail.connState.set({ status: 'connecting', generation: 2 })
    const connFailExpectation = expect(connFailRun.promise).rejects.toThrow('socket died')
    hConnFail.connState.set({ status: 'failed', generation: 2, error: 'socket died' as never })
    // Second failure after turnSettled hits failTurn early guard
    hConnFail.connState.set({ status: 'failed', generation: 3, error: 'second failure' as never })
    await connFailExpectation

    await expect(runHeadless({
      startupUrl: 'http://127.0.0.1:3080/',
      task: 'no token url',
      createClient: async () => Promise.reject('non-error rejection'),
    })).rejects.toThrow('non-error rejection')

    await expect(runHeadless({
      startupUrl: 'not-a-valid-url',
      task: 'bad url',
    })).rejects.toThrow()

    const hOutcomeCancelled = createMockHarness()
    const cancelledRun = runWith(hOutcomeCancelled)
    await vi.waitFor(() => { expect(hOutcomeCancelled.prompt).toHaveBeenCalledOnce() })
    hOutcomeCancelled.convProj.set({
      entries: [],
      streaming: false,
      settledSteps: [],
      turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'cancelled' }],
    })
    await expect(cancelledRun.promise).rejects.toThrow('Agent turn ended with outcome "cancelled"')

    const hFactsGenericFail = createMockHarness()
    const genericFailRun = runWith(hFactsGenericFail)
    await vi.waitFor(() => { expect(hFactsGenericFail.prompt).toHaveBeenCalledOnce() })
    hFactsGenericFail.factsProj.set({
      phase: 'idle',
      active: false,
      turn: 1,
      flowDownChars: 0,
      runOutcome: 'failed',
      runStopped: false,
      agentCalls: [],
    })
    await expect(genericFailRun.promise).rejects.toThrow('Agent turn failed')
  })

  it('waits for background subagents and queued inbox follow-up turns before settling multi-agent runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      let childRunning = true
      const hMulti = createMockHarness({ hasSandbox: false })
      hMulti.subagentTree.mockImplementation(async () => ({
        ok: true as const,
        value: [
          {
            kind: 'child' as const,
            id: SessionId('child-async-1'),
            parentId: hMulti.sid,
            depth: 1,
            label: 'worker-1',
            mode: 'one-shot' as const,
            activity: childRunning ? 'running' as const : 'inactive' as const,
            hasChildren: false,
          },
        ],
      }))

      const run = runWith(hMulti, { outputFormat: 'jsonl' })
      await vi.waitFor(() => { expect(hMulti.prompt).toHaveBeenCalledOnce() })

      // Turn 1 dispatches async subagent and ends Turn 1 while child-async-1 is still running!
      hMulti.sessionSnap.set({ ...hMulti.sessionSnap.getSnapshot(), running: true })
      hMulti.convProj.set({
        entries: [
          {
            kind: 'tool',
            id: 't-sub',
            seq: 1,
            updatedSeq: 1,
            turn: 1,
            step: 1,
            callId: 'c-sub-1',
            name: 'subagent',
            arguments: '{"prompt":"do work"}',
            startedAt: 1,
            channel: 'transcript',
            result: { content: [], text: 'spawned', isError: false, endedAt: 2 },
          },
          {
            kind: 'assistant',
            id: 'a-turn1',
            seq: 2,
            updatedSeq: 2,
            turn: 1,
            step: 2,
            text: 'Waiting on workers...',
            streaming: false,
          },
        ],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 3, outcome: 'completed' }],
      })
      hMulti.sessionSnap.set({ ...hMulti.sessionSnap.getSnapshot(), running: false })

      // Advance past multiple 250ms subagent polls — runner MUST NOT settle prematurely while childRunning is true!
      await vi.advanceTimersByTimeAsync(600)
      expect(run.events().some(e => e.type === 'done')).toBe(false)
      expect(hMulti.subagentTree).toHaveBeenCalled()

      // Subagent finishes and deposits its message in inbox 'next-turn' right before Turn 2 starts
      childRunning = false
      hMulti.inboxProj.set({ 'next-step': [], 'next-turn': [{ source: { kind: 'subagent-result' } }] })
      await vi.advanceTimersByTimeAsync(400)
      expect(run.events().some(e => e.type === 'done')).toBe(false)

      // Turn 2 consumes inbox, merges, and completes
      hMulti.sessionSnap.set({ ...hMulti.sessionSnap.getSnapshot(), running: true })
      hMulti.inboxProj.set({ 'next-step': [], 'next-turn': [] })
      const turn1Entries = hMulti.convProj.getSnapshot()!.entries
      hMulti.convProj.set({
        entries: [
          ...turn1Entries,
          {
            kind: 'assistant',
            id: 'a-turn2',
            seq: 3,
            updatedSeq: 3,
            turn: 2,
            step: 1,
            text: 'Merged and published!',
            streaming: false,
          },
        ],
        streaming: false,
        settledSteps: ['1:2', '2:1'],
        turns: [
          { turn: 1, startedAt: 1, endedAt: 3, outcome: 'completed' },
          { turn: 2, startedAt: 10, endedAt: 15, outcome: 'completed' },
        ],
      })
      hMulti.sessionSnap.set({ ...hMulti.sessionSnap.getSnapshot(), running: false })

      // Advance past quiescence probe + 100ms drain window
      await vi.advanceTimersByTimeAsync(400)
      const result = await run.promise
      expect(result.text).toBe('Merged and published!')
      expect(result.subagents).toEqual([
        { sessionId: 'child-async-1', parentId: 'sess-1', depth: 1, label: 'worker-1', mode: 'one-shot', activity: 'inactive' },
      ])

      // Also cover drain-window interruption when root becomes busy mid-drain, plus abort clearing recheck timer
      let slowProbe = Promise.withResolvers<{ readonly ok: true; readonly value: never[] }>()
      const hDrainWake = createMockHarness({ hasSandbox: false })
      let probeCalls = 0
      hDrainWake.subagentTree.mockImplementation(() => {
        probeCalls += 1
        if (probeCalls === 1) return slowProbe.promise
        return Promise.resolve({ ok: true as const, value: [] })
      })
      const drainRun = runWith(hDrainWake)
      await vi.waitFor(() => { expect(hDrainWake.prompt).toHaveBeenCalledOnce() })
      hDrainWake.factsProj.set({
        phase: 'idle',
        active: false,
        turn: 1,
        flowDownChars: 5,
        runOutcome: 'completed',
        agentCalls: [{ id: 'ac-1' } as never],
      })
      // Root becomes busy while probe #1 is in-flight -> probe #1 sees isRootBusy() and defers!
      hDrainWake.factsProj.set({
        phase: 'composing',
        active: true,
        turn: 2,
        flowDownChars: 10,
        agentCalls: [{ id: 'ac-1' } as never],
      })
      slowProbe.resolve({ ok: true, value: [] })
      await vi.advanceTimersByTimeAsync(0)
      // Turn 2 finishes -> enters 100ms drainTimer -> wake root at 50ms via inbox -> then finish cleanly!
      hDrainWake.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-d1', seq: 1, updatedSeq: 1, turn: 2, step: 1, text: 'Final drain text', streaming: false }],
        streaming: false,
        settledSteps: ['2:1'],
        turns: [{ turn: 2, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      hDrainWake.factsProj.set({
        phase: 'idle',
        active: false,
        turn: 2,
        flowDownChars: 10,
        runOutcome: 'completed',
        agentCalls: [{ id: 'ac-1' } as never],
      })
      await vi.advanceTimersByTimeAsync(50)
      hDrainWake.inboxProj.set({ 'next-step': [{ source: { kind: 'late' } }], 'next-turn': [] })
      await vi.advanceTimersByTimeAsync(60)
      expect(probeCalls).toBeGreaterThanOrEqual(2)
      hDrainWake.inboxProj.set({ 'next-step': [], 'next-turn': [] })
      await vi.advanceTimersByTimeAsync(200)
      const drainRes = await drainRun.promise
      expect(drainRes.text).toBe('Final drain text')
    } finally {
      vi.useRealTimers()
    }
  })

  it('delivers pre-timeout grace-period steer notices before hard timeout and clears timers on settlement', async () => {
    expect(MIN_HEADLESS_WIND_DOWN_TIMEOUT_MS).toBe(60_000)
    expect(MAX_HEADLESS_GRACE_PERIOD_MS).toBe(90_000)
    expect(MAX_TEAM_HEADLESS_GRACE_PERIOD_MS).toBe(210_000)

    await expect(runHeadless({ startupUrl, task: 'hi', timeoutMs: 10_000, gracePeriodMs: -1 }))
      .rejects.toThrow('gracePeriodMs must be a non-negative integer smaller than --timeout')
    await expect(runHeadless({ startupUrl, task: 'hi', timeoutMs: 10_000, gracePeriodMs: 10_000 }))
      .rejects.toThrow('gracePeriodMs must be a non-negative integer smaller than --timeout')
    await expect(runHeadless({ startupUrl, task: 'hi', timeoutMs: 10_000, gracePeriodMs: 1.5 }))
      .rejects.toThrow('gracePeriodMs must be a non-negative integer smaller than --timeout')

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      // 1. Default automatic grace window on 30-min timeout caps at 90s (fires at 1_710_000ms) and allows clean wrap-up!
      const hAuto = createMockHarness({ hasSandbox: false })
      const autoRun = runWith(hAuto, { timeoutMs: 1_800_000 })
      await vi.waitFor(() => { expect(hAuto.prompt).toHaveBeenCalledOnce() })
      hAuto.sessionSnap.set({ ...hAuto.sessionSnap.getSnapshot(), running: true })
      hAuto.factsProj.set({ phase: 'composing', active: true, turn: 1, flowDownChars: 10, agentCalls: [] })

      await vi.advanceTimersByTimeAsync(1_709_000)
      expect(hAuto.prompt).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1_500)
      expect(hAuto.prompt).toHaveBeenCalledTimes(2)
      expect(hAuto.prompt).toHaveBeenLastCalledWith(
        [{ type: 'text', text: expect.stringContaining('Approximately 90s remain') }],
        'steer',
        expect.any(AbortSignal),
      )

      // Agent receives steer, finishes cleanly before 1_800_000ms!
      hAuto.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-wrap', seq: 2, updatedSeq: 2, turn: 1, step: 2, text: 'Wrapped up cleanly', streaming: false }],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 1_720, outcome: 'completed' }],
      })
      hAuto.factsProj.set({ phase: 'idle', active: false, turn: 1, flowDownChars: 20, runOutcome: 'completed', agentCalls: [] })
      hAuto.sessionSnap.set({ ...hAuto.sessionSnap.getSnapshot(), running: false })
      const autoRes = await autoRun.promise
      expect(autoRes.text).toBe('Wrapped up cleanly')

      // 2. Explicit gracePeriodMs tolerates rejected steer prompt without aborting the turn, and early settlement cancels windDownTimer
      const hSteerErr = createMockHarness({ hasSandbox: false })
      let callCount = 0
      hSteerErr.prompt.mockImplementation(async () => {
        callCount += 1
        if (callCount === 2) throw new Error('transient steer transport error')
        return { ok: true as const, value: { accepted: true as const } }
      })
      const steerErrRun = runWith(hSteerErr, { timeoutMs: 10_000, gracePeriodMs: 2_000 })
      await vi.waitFor(() => { expect(hSteerErr.prompt).toHaveBeenCalledOnce() })
      hSteerErr.sessionSnap.set({ ...hSteerErr.sessionSnap.getSnapshot(), running: true })
      await vi.advanceTimersByTimeAsync(8_100)
      expect(callCount).toBe(2)
      hSteerErr.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-ok', seq: 2, updatedSeq: 2, turn: 1, step: 2, text: 'Recovered', streaming: false }],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 9, outcome: 'completed' }],
      })
      hSteerErr.sessionSnap.set({ ...hSteerErr.sessionSnap.getSnapshot(), running: false })
      expect((await steerErrRun.promise).text).toBe('Recovered')

      // 3. Explicit gracePeriodMs: 0 disables wind-down steer completely even when timeoutMs >= 60_000
      const hDisabled = createMockHarness({ hasSandbox: false })
      const disabledRun = runWith(hDisabled, { timeoutMs: 100_000, gracePeriodMs: 0 })
      await vi.waitFor(() => { expect(hDisabled.prompt).toHaveBeenCalledOnce() })
      hDisabled.sessionSnap.set({ ...hDisabled.sessionSnap.getSnapshot(), running: true })
      await vi.advanceTimersByTimeAsync(95_000)
      expect(hDisabled.prompt).toHaveBeenCalledTimes(1)
      hDisabled.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-dis', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'Done without steer', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 95, outcome: 'completed' }],
      })
      hDisabled.sessionSnap.set({ ...hDisabled.sessionSnap.getSnapshot(), running: false })
      expect((await disabledRun.promise).text).toBe('Done without steer')

      // 4. Early settlement clears windDownTimer before grace window fires
      const hEarly = createMockHarness({ hasSandbox: false })
      const earlyRun = runWith(hEarly, { timeoutMs: 100_000 })
      await vi.waitFor(() => { expect(hEarly.prompt).toHaveBeenCalledOnce() })
      hEarly.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-fast', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'Fast finish', streaming: false }],
        streaming: false,
        settledSteps: ['1:1'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 2, outcome: 'completed' }],
      })
      expect((await earlyRun.promise).text).toBe('Fast finish')
      await vi.advanceTimersByTimeAsync(95_000)
      expect(hEarly.prompt).toHaveBeenCalledTimes(1)

      // 5. `--team` uses adaptive 210s grace window on 30-min runs (fires at 1_590_000ms) and steers running subagents while releasing child references!
      const childSteerPrompt = vi.fn(async () => ({ ok: true as const, value: { accepted: true as const } }))
      const childReleaseOk = vi.fn()
      const childReleaseErr = vi.fn()
      const hTeamWind = createMockHarness({
        hasSandbox: false,
        hasAgentTeams: true,
        subagents: [
          {
            kind: 'child',
            id: SessionId('sub-running'),
            parentId: SessionId('sess-1'),
            depth: 1,
            activity: 'running',
            label: 'fields-worker',
            tokens: { input: 0, output: 0, total: 0 },
            toolCalls: 2,
            durationMs: 100,
          } as unknown as MayflySubagentTreeEntry,
          {
            kind: 'child',
            id: SessionId('sub-err'),
            parentId: SessionId('sess-1'),
            depth: 1,
            activity: 'running',
            label: 'flaky-worker',
            tokens: { input: 0, output: 0, total: 0 },
            toolCalls: 1,
            durationMs: 50,
          } as unknown as MayflySubagentTreeEntry,
          {
            kind: 'child',
            id: SessionId('sub-settled'),
            parentId: SessionId('sess-1'),
            depth: 1,
            activity: 'inactive',
            label: 'done-worker',
            tokens: { input: 0, output: 0, total: 0 },
            toolCalls: 3,
            durationMs: 200,
          } as unknown as MayflySubagentTreeEntry,
        ],
      })
      const baseRetain = hTeamWind.client.sessions.retain
      hTeamWind.client.sessions.retain = vi.fn((targetId: SessionId, retainOpts) => {
        if (String(targetId) === 'sub-running') {
          const ref: SessionReference = {
            sessionId: targetId,
            binding: { sessionId: targetId, session: { prompt: childSteerPrompt } } as unknown as SessionBinding,
            ready: Promise.resolve({ sessionId: targetId, session: { prompt: childSteerPrompt } } as unknown as SessionBinding),
            release: childReleaseOk,
            [Symbol.dispose]: childReleaseOk,
          }
          return ref
        }
        if (String(targetId) === 'sub-err') {
          const ref: SessionReference = {
            sessionId: targetId,
            binding: undefined as unknown as SessionBinding,
            ready: Promise.reject(new Error('child detached')),
            release: childReleaseErr,
            [Symbol.dispose]: childReleaseErr,
          }
          return ref
        }
        return baseRetain(targetId, retainOpts)
      }) as typeof hTeamWind.client.sessions.retain

      const teamWindRun = runWith(hTeamWind, { timeoutMs: 1_800_000, team: true })
      await vi.waitFor(() => { expect(hTeamWind.prompt).toHaveBeenCalledOnce() })
      hTeamWind.sessionSnap.set({ ...hTeamWind.sessionSnap.getSnapshot(), running: true })
      hTeamWind.factsProj.set({ phase: 'composing', active: true, turn: 1, flowDownChars: 5, agentCalls: [] })

      await vi.advanceTimersByTimeAsync(1_589_000)
      expect(hTeamWind.prompt).toHaveBeenCalledTimes(1)
      expect(childSteerPrompt).not.toHaveBeenCalled()

      await vi.advanceTimersByTimeAsync(1_500)
      await vi.waitFor(() => { expect(childSteerPrompt).toHaveBeenCalledOnce() })
      expect(hTeamWind.prompt).toHaveBeenCalledTimes(2)
      expect(childSteerPrompt).toHaveBeenCalledWith(
        [{ type: 'text', text: expect.stringContaining('Approximately 210s remain in the parent CLI run') }],
        'steer',
        expect.any(AbortSignal),
      )
      expect(childReleaseOk).toHaveBeenCalledOnce()
      expect(childReleaseErr).toHaveBeenCalledOnce()

      // Settle subagents to completed so subagent quiescence passes on completion
      hTeamWind.subagentTree.mockResolvedValue({ ok: true as const, value: [] })
      hTeamWind.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-team-wrap', seq: 2, updatedSeq: 2, turn: 1, step: 2, text: 'Team merged and exported', streaming: false }],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 1_600, outcome: 'completed' }],
      })
      hTeamWind.factsProj.set({ phase: 'idle', active: false, turn: 1, flowDownChars: 20, runOutcome: 'completed', agentCalls: [] })
      hTeamWind.sessionSnap.set({ ...hTeamWind.sessionSnap.getSnapshot(), running: false })
      await vi.advanceTimersByTimeAsync(300)
      expect((await teamWindRun.promise).text).toBe('Team merged and exported')

      // 6. `--team` wind-down when zero running subagents remain skips child retain cleanly
      const hTeamIdleChildren = createMockHarness({ hasSandbox: false, hasAgentTeams: true, subagents: [] })
      const idleTeamRun = runWith(hTeamIdleChildren, { timeoutMs: 100_000, team: true })
      await vi.waitFor(() => { expect(hTeamIdleChildren.prompt).toHaveBeenCalledOnce() })
      hTeamIdleChildren.sessionSnap.set({ ...hTeamIdleChildren.sessionSnap.getSnapshot(), running: true })
      await vi.advanceTimersByTimeAsync(88_500)
      expect(hTeamIdleChildren.prompt).toHaveBeenCalledTimes(2)
      expect(hTeamIdleChildren.retain).toHaveBeenCalledTimes(1)
      hTeamIdleChildren.convProj.set({
        entries: [{ kind: 'assistant', id: 'a-idle-team', seq: 2, updatedSeq: 2, turn: 1, step: 2, text: 'Idle team done', streaming: false }],
        streaming: false,
        settledSteps: ['1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 90, outcome: 'completed' }],
      })
      hTeamIdleChildren.sessionSnap.set({ ...hTeamIdleChildren.sessionSnap.getSnapshot(), running: false })
      expect((await idleTeamRun.promise).text).toBe('Idle team done')
    } finally {
      vi.useRealTimers()
    }
  })

  it('enables Agent Teams when team: true is passed, rejects missing/failed RPCs, and tracks subagent_fork dispatch', async () => {
    const hOk = createMockHarness({
      subagents: [{ kind: 'child', id: SessionId('fork-1'), parentId: SessionId('sess-1'), depth: 1, label: 'worker', mode: 'one-shot', activity: 'inactive', hasChildren: false }],
    })
    hOk.prompt.mockImplementation(async () => {
      hOk.sessionSnap.set({ ...hOk.sessionSnap.getSnapshot(), running: true })
      hOk.convProj.set({
        entries: [
          {
            kind: 'tool',
            id: 'tf1',
            seq: 1,
            updatedSeq: 2,
            turn: 1,
            step: 1,
            callId: 'call-fork-1',
            name: 'subagent_fork',
            arguments: '{}',
            startedAt: 1,
            channel: 'transcript',
            result: { content: [], text: 'forked', isError: false, endedAt: 2 },
          },
          { kind: 'assistant', id: 'af1', seq: 3, updatedSeq: 3, turn: 1, step: 2, text: 'Team finished', streaming: false },
        ],
        streaming: false,
        settledSteps: ['1:1', '1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 3, outcome: 'completed' }],
      })
      hOk.sessionSnap.set({ ...hOk.sessionSnap.getSnapshot(), running: false })
      return { ok: true as const, value: { accepted: true as const } }
    })

    const okRes = await runWith(hOk, { team: true }).promise
    expect(hOk.agentTeamsSetEnabled).toHaveBeenCalledWith(hOk.sid, true, expect.any(AbortSignal))
    expect(okRes.text).toBe('Team finished')
    expect(okRes.subagents).toHaveLength(1)

    const hNoTeam = createMockHarness({ hasAgentTeams: false })
    await expect(runWith(hNoTeam, { team: true }).promise).rejects.toThrow('Agent Teams is unavailable on this Host')

    const hTeamErr = createMockHarness({ teamSetOk: false })
    await expect(runWith(hTeamErr, { team: true }).promise).rejects.toThrow('team enable failed')

    // Rejects combining --team and --swarm
    const hBoth = createMockHarness()
    await expect(runWith(hBoth, { team: true, swarm: true }).promise).rejects.toThrow('--team and --swarm cannot be combined')

    // Enables Cloud Swarm Mode when swarm: true is passed and tracks swarm tool dispatch
    const hSwarm = createMockHarness({
      subagents: [{ kind: 'child', id: SessionId('swarm-w1'), parentId: SessionId('sess-1'), depth: 1, label: 'swarm:w1', mode: 'continuable', activity: 'inactive', hasChildren: false }],
    })
    hSwarm.prompt.mockImplementation(async () => {
      hSwarm.sessionSnap.set({ ...hSwarm.sessionSnap.getSnapshot(), running: true })
      hSwarm.convProj.set({
        entries: [
          {
            kind: 'tool',
            id: 'tsw1',
            seq: 1,
            updatedSeq: 2,
            turn: 1,
            step: 1,
            callId: 'call-swarm-1',
            name: 'swarm',
            arguments: '{"action":"add"}',
            startedAt: 1,
            channel: 'transcript',
            result: { content: [], text: 'added', isError: false, endedAt: 2 },
          },
          { kind: 'assistant', id: 'asw1', seq: 3, updatedSeq: 3, turn: 1, step: 2, text: 'Swarm finished', streaming: false },
        ],
        streaming: false,
        settledSteps: ['1:1', '1:2'],
        turns: [{ turn: 1, startedAt: 1, endedAt: 3, outcome: 'completed' }],
      })
      hSwarm.sessionSnap.set({ ...hSwarm.sessionSnap.getSnapshot(), running: false })
      return { ok: true as const, value: { accepted: true as const } }
    })
    const swarmRes = await runWith(hSwarm, { swarm: true }).promise
    expect(swarmRes.text).toBe('Swarm finished')
    expect(swarmRes.sandboxStatus?.swarmEnabled).toBe(true)
    expect(swarmRes.subagents).toHaveLength(1)

    const hNoSwarmRpc = createMockHarness({ hasSandboxAction: false })
    await expect(runWith(hNoSwarmRpc, { swarm: true }).promise).rejects.toThrow('Cloud Swarm Mode is unavailable on this Host')

    const hSwarmErr = createMockHarness({ sandboxActionOk: false })
    await expect(runWith(hSwarmErr, { swarm: true }).promise).rejects.toThrow('swarm configure failed')
  })
})
