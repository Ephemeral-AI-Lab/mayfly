/** Native activity authority, live overlay merging, semantic summaries, clock-skew TPS, and throttled announcements. @module */
import { describe, expect, it } from 'vitest'
import type { ConversationFacts, ConversationProjection } from '@ephemeral-ai/mayfly-host/types'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { RemoteLiveActivity } from '../../src/conversation/live.ts'
import {
  deriveRemoteActivity,
  enrichActivityCalls,
  liveActivityAnnouncer,
  liveActivitySignature,
  mergeLiveActivity,
  remoteCompactElapsedMs,
  remoteFlightDetail,
  remoteFlightLabel,
  remoteOutputRate,
  remoteTokenCounter,
  type RemoteActivityCall,
} from '../../src/app/status/activity.ts'
import { interpolateLocaleMessage } from '../../src/frontend/locale.ts'
import type { TranscriptModel } from '../../src/frontend/models.ts'
import { flightMetadataOf } from '../../src/transcript/tool-calls.ts'

const session = (running: boolean) => ({ running }) as SessionSnapshot
const projection = (
  entries: readonly unknown[],
  turns: readonly unknown[] = [{ turn: 1, startedAt: 100 }],
  streaming = true,
  settledSteps: readonly string[] = [],
) => ({ entries, turns, streaming, settledSteps }) as ConversationProjection
const progress = { startedAt: 100, updatedAt: 1100, initialChars: 4, chars: 84 }
const facts = (extra: Readonly<Record<string, unknown>> = {}) => ({ active: true, phase: 'waiting', turn: 3, flowDownChars: 80, agentCalls: [], ...extra }) as ConversationFacts

describe('Remote native activity facts', () => {
  it.each([
    [false, 'tool', 'idle'], [true, 'waiting', 'diving'], [true, 'thinking', 'thinking'], [true, 'composing', 'writing'], [true, 'tool', 'tool'],
  ] as const)('uses native facts %s/%s before Session.running and fallback transcript', (active, phase, expected) => {
    expect(deriveRemoteActivity(projection([], [{ turn: 9 }]), session(!active), facts({ active, phase }))).toEqual({
      active, phase: expected, turn: 3, flowDownChars: 80, inFlight: [],
    })
  })

  it('keeps native request progress, token totals, call times, and settlement facts exact', () => {
    const input = facts({
      turnStartedAt: 50,
      outputProgress: progress,
      epochTokens: 30_500,
      epochOutputTokens: 300,
      runOutcome: 'completed',
      inFlight: [{ callId: 'read', name: 'read', startedAt: 60 }, { callId: 'bash', name: 'bash', startedAt: 70 }],
    })
    expect(deriveRemoteActivity(undefined, undefined, input)).toEqual({
      active: true,
      phase: 'diving',
      turn: 3,
      flowDownChars: 80,
      turnStartedAt: 50,
      outputProgress: progress,
      epochTokens: 30_500,
      epochOutputTokens: 300,
      latestOutcome: 'completed',
      inFlight: [
        { callId: 'read', name: 'read', startedAt: 60, preparing: false },
        { callId: 'bash', name: 'bash', startedAt: 70, preparing: false },
      ],
    })
  })

  it('stays idle without a native running fact and counts only the current turn assistant output', () => {
    expect(deriveRemoteActivity(undefined, undefined)).toEqual({ active: false, phase: 'idle', turn: 0, flowDownChars: 0, inFlight: [] })
    expect(deriveRemoteActivity(projection([{ kind: 'assistant', turn: 1, text: 'old turn' }, { kind: 'assistant', turn: 2, text: 'hello' }, { kind: 'thinking', turn: 2, text: 'private' }], [{ turn: 2, outcome: 'completed', endedAt: 100 }], false), session(false))).toMatchObject({ active: false, phase: 'idle', turn: 2, flowDownChars: 5, latestOutcome: 'completed' })
    expect(deriveRemoteActivity(projection([], []), session(true))).toMatchObject({ active: true, phase: 'diving', turn: 0 })
    expect(deriveRemoteActivity(projection([], [{ turn: 1 }], false), session(false))).toMatchObject({ active: false })
    expect(deriveRemoteActivity(projection([], [{ turn: 1 }], true), undefined)).toMatchObject({ active: true, phase: 'diving' })
  })

  it('maps actual unsettled tools and omits settled/todo records', () => {
    const value = deriveRemoteActivity(projection([
      { kind: 'tool', turn: 1, callId: 'settled', name: 'read', result: {}, arguments: '{}' },
      { kind: 'tool', turn: 1, callId: 'todo', name: 'todo_write', channel: 'todo', arguments: '{}' },
      { kind: 'tool', turn: 1, callId: 'read', name: 'read', arguments: '{}', startedAt: 5 },
      { kind: 'tool', turn: 1, callId: 'empty', name: 'bash', arguments: ' ', startedAt: 6 },
    ]), session(true))
    expect(value.phase).toBe('tool')
    expect(value.inFlight).toEqual([
      { callId: 'read', name: 'read', startedAt: 5, preparing: false },
      { callId: 'empty', name: 'bash', startedAt: 6, preparing: false },
    ])
  })

  it('uses the latest native stream lane and carries actual thinking and assistant output progress', () => {
    expect(deriveRemoteActivity(projection([{ kind: 'assistant', turn: 1, text: 'writing', streaming: true }]), session(true))).toMatchObject({ phase: 'writing', flowDownChars: 7, turnStartedAt: 100 })
    expect(deriveRemoteActivity(projection([{ kind: 'assistant', turn: 1, text: 'writing', streaming: true, outputProgress: progress }]), session(true))).toMatchObject({ phase: 'writing', outputProgress: progress })
    expect(deriveRemoteActivity(projection([{ kind: 'thinking', turn: 1, text: 'reasoning', streaming: true, outputProgress: progress }]), session(true))).toMatchObject({ phase: 'thinking', outputProgress: progress })
    expect(deriveRemoteActivity(projection([{ kind: 'thinking', turn: 1, text: 'reasoning', streaming: true }]), session(true))).not.toHaveProperty('outputProgress')
    expect(deriveRemoteActivity(projection([{ kind: 'assistant', turn: 1, text: 'settled', streaming: false }]), session(true))).toMatchObject({ phase: 'diving' })
  })

  it('merges live attempt activity over facts while guarding settled steps, ended turns, and turn transitions', () => {
    const base = deriveRemoteActivity(undefined, undefined, facts({ turn: 2, phase: 'waiting', turnStartedAt: 10, epochTokens: 10_000, epochOutputTokens: 200 }))
    const live = (extra: Partial<Omit<RemoteLiveActivity, 'outputProgress'>> & { readonly outputProgress?: RemoteLiveActivity['outputProgress'] | undefined } = {}): RemoteLiveActivity => {
      const { outputProgress = progress, ...rest } = extra
      return {
        attemptId: 'a1', turn: 2, step: 1, phase: 'thinking', chars: 400, receivedAt: 5_000, preparing: [],
        ...('outputProgress' in extra ? (extra.outputProgress === undefined ? {} : { outputProgress: extra.outputProgress }) : { outputProgress }),
        ...rest,
      }
    }
    expect(mergeLiveActivity(base, undefined, undefined)).toBe(base)
    expect(mergeLiveActivity(base, live({ turn: 1 }), undefined)).toBe(base)
    expect(mergeLiveActivity(base, live(), projection([], [{ turn: 2, startedAt: 10 }], true, ['2:1']))).toBe(base)
    expect(mergeLiveActivity(base, live(), projection([], [{ turn: 2, startedAt: 10, endedAt: 50 }], false))).toBe(base)
    const doneBase = deriveRemoteActivity(undefined, undefined, facts({ turn: 2, active: false, phase: 'idle', runOutcome: 'completed' }))
    expect(mergeLiveActivity(doneBase, live({ turn: 2 }), undefined)).toBe(doneBase)

    // Active thinking / composing / waiting live overlays.
    expect(mergeLiveActivity(base, live(), undefined)).toMatchObject({
      active: true, phase: 'thinking', turn: 2, turnStartedAt: 10, epochTokens: 10_000, epochOutputTokens: 200,
      liveChars: 400, outputProgress: progress, outputReceivedAt: 5_000,
    })
    expect(mergeLiveActivity(base, live({ phase: 'composing' }), undefined)).toMatchObject({ phase: 'writing', outputProgress: progress })
    expect(mergeLiveActivity(base, live({ phase: 'waiting', outputProgress: undefined }), undefined)).toMatchObject({ phase: 'diving' })
    // Preparing calls deduplicate against already-committed durable inFlight calls and clear live TPS when only durable tools run.
    const withDurable = deriveRemoteActivity(undefined, undefined, facts({ turn: 2, phase: 'tool', inFlight: [{ callId: 'c1', name: 'bash', startedAt: 50 }] }))
    const mergedBoth = mergeLiveActivity(withDurable, live({
      phase: 'preparing',
      preparing: [{ callId: 'c1', name: 'bash', arguments: '{}', startedAt: 40 }, { callId: 'c2', name: 'write', arguments: '{}', startedAt: 60 }],
    }), undefined)
    expect(mergedBoth.inFlight).toEqual([
      { callId: 'c1', name: 'bash', startedAt: 50, preparing: false },
      { callId: 'c2', name: 'write', startedAt: 60, preparing: true },
    ])
    expect(mergedBoth.outputProgress).toEqual(progress)
    const durableOnly = mergeLiveActivity(withDurable, live({ phase: 'preparing', preparing: [{ callId: 'c1', name: 'bash', arguments: '{}', startedAt: 40 }] }), undefined)
    expect(durableOnly.outputProgress).toBeUndefined()

    // Newer live turn resets prior turn's tokens/inFlight without leaking turn 2 metrics into turn 3.
    const nextTurn = mergeLiveActivity(doneBase, live({ turn: 3, step: 0, phase: 'waiting', outputProgress: undefined }), undefined)
    expect(nextTurn).toEqual({ active: true, phase: 'diving', turn: 3, flowDownChars: 0, liveChars: 400, inFlight: [] })
  })
})

describe('Remote reference activity labels, token counters, and clock-skew TPS', () => {
  it.each([[-1, '0s'], [59_999, '59s'], [60_000, '1m 0s'], [3_599_000, '59m 59s'], [3_600_000, '1h 0m 0s'], [3_661_000, '1h 1m 1s']])('formats elapsed %s as %s', (ms, text) => { expect(remoteCompactElapsedMs(ms as number)).toBe(text) })

  it('formats turn ↑/↓ token counters without double-counting settled steps', () => {
    expect(remoteTokenCounter({ flowDownChars: 3 })).toBe('')
    expect(remoteTokenCounter({ flowDownChars: 80 })).toBe('↓20')
    expect(remoteTokenCounter({ epochTokens: 31_225, epochOutputTokens: 300, liveChars: 1360, flowDownChars: 1200 })).toBe('↑30.2k ↓640')
    // After a step settles (`liveChars: undefined`), `flowDownChars` is not added on top of `epochOutputTokens`.
    expect(remoteTokenCounter({ epochTokens: 31_225, epochOutputTokens: 300, flowDownChars: 1200 })).toBe('↑30.2k ↓300')
    // Input-only when output is 0 or epochOutputTokens is absent.
    expect(remoteTokenCounter({ epochTokens: 1_024, epochOutputTokens: 0, flowDownChars: 0 })).toBe('↑1k')
    expect(remoteTokenCounter({ epochTokens: 2_048, flowDownChars: 0 })).toBe('↑2k')
    // Fresh turn with epochOutputTokens=0 and live chars.
    expect(remoteTokenCounter({ epochTokens: 0, epochOutputTokens: 0, liveChars: 400, flowDownChars: 0 })).toBe('↓100')
    // Durable failed attempt before settlement (`epochOutputTokens: 0`, `liveChars: undefined`).
    expect(remoteTokenCounter({ epochTokens: 0, epochOutputTokens: 0, flowDownChars: 200 })).toBe('↓50')
  })

  it('reports current rates with English tok/s and eliminates cross-host clock skew via receivedAt', () => {
    expect(remoteOutputRate(undefined, 1200)).toBe('')
    expect(remoteOutputRate(progress, 3101)).toBe('')
    expect(remoteOutputRate({ ...progress, updatedAt: 200 }, 200)).toBe('')
    expect(remoteOutputRate(progress, 1200)).toBe('20 tok/s')
    // Remote Host clock lags local clock by 10 seconds: receivedAt keeps TPS alive while producer delta drives the rate.
    expect(remoteOutputRate(progress, 11_500, 10_000)).toBe('20 tok/s')
    // Stale > 2s after local receivedAt drops cleanly.
    expect(remoteOutputRate(progress, 12_001, 10_000)).toBe('')
  })

  it('retains native tool labels, str_replace_editor classifications, MCP resource servers, preparation, and mixed counts', () => {
    const call = (name: string, preparing = false, extra: Partial<RemoteActivityCall> = {}): RemoteActivityCall => ({ callId: name, name, preparing, ...extra })
    expect(remoteFlightLabel([])).toEqual({ key: 'Deep diving' })
    expect(remoteFlightLabel([call('read')])).toEqual({ key: 'Reading files' })
    expect(remoteFlightLabel([call('read', true)])).toEqual({ key: 'Preparing to read files' })
    expect(remoteFlightLabel([call('external_tool')])).toEqual({ key: 'Calling tools' })
    expect(remoteFlightLabel([call('external_tool', true)])).toEqual({ key: 'Preparing tool calls' })
    expect(remoteFlightLabel([call('read'), call('bash')])).toEqual({ key: 'Running {count} tools', values: { count: 2 } })
    expect(remoteFlightLabel([call('read', true), call('bash', true)])).toEqual({ key: 'Preparing {count} tool calls', values: { count: 2 } })
    expect(remoteFlightLabel([call('str_replace_editor', false, { activity: 'read' })])).toEqual({ key: 'Reading files' })
    expect(remoteFlightLabel([call('str_replace_editor', false, { activity: 'write' })])).toEqual({ key: 'Writing files' })
    expect(remoteFlightLabel([call('str_replace_editor', true, { activity: 'edit' })])).toEqual({ key: 'Preparing to edit files' })
    expect(remoteFlightLabel([call('list_mcp_resources', false, { activity: 'mcp', server: 'github' })])).toEqual({ key: 'Calling {server}', values: { server: 'github' } })
    expect(remoteFlightLabel([call('read_mcp_resource', true, { activity: 'mcp', server: 'github' })])).toEqual({ key: 'Preparing to call {server}', values: { server: 'github' } })
  })

  it('shares a label across a category, however the tools differ, and says the server of MCP calls', () => {
    const call = (name: string, preparing = false) => ({ callId: name, name, preparing })
    expect(remoteFlightLabel([call('grep'), call('glob')])).toEqual({ key: 'Searching code' })
    expect(remoteFlightLabel([call('subagent')])).toEqual({ key: 'Coordinating subagents' })
    expect(remoteFlightLabel([call('mcp__github__a'), call('mcp__github__b')])).toEqual({ key: 'Calling {server}', values: { server: 'github' } })
    expect(remoteFlightLabel([call('mcp__github__a', true)])).toEqual({ key: 'Preparing to call {server}', values: { server: 'github' } })
    expect(remoteFlightLabel([call('mcp__github__a'), call('mcp__linear__a')])).toEqual({ key: 'Running {count} tools', values: { count: 2 } })
    expect(remoteFlightLabel([call('mcp__cut')])).toEqual({ key: 'Calling tools' })
  })

  it('counts a spawn until the Harness answers it, in the current turn only', () => {
    const agentCalls = [
      { turn: 3, callId: 'live', name: 'subagent', startedAt: 9 },
      { turn: 3, callId: 'answered', name: 'subagent', startedAt: 8, result: { text: 'x', isError: false, endedAt: 9 } },
      { turn: 2, callId: 'older', name: 'subagent', startedAt: 1 },
    ]
    expect(deriveRemoteActivity(undefined, undefined, facts({ agentCalls })).inFlight).toEqual([{ callId: 'live', name: 'subagent', startedAt: 9, preparing: false }])
  })

  it('builds single-tool elapsed + semantic summaries, same-kind (+N more), preparing multi-tool elapsed, and mixed tool lists', () => {
    const t = interpolateLocaleMessage
    const call = (name: string, startedAt?: number, extra: Partial<RemoteActivityCall> = {}): RemoteActivityCall => ({
      callId: name, name, preparing: startedAt === undefined, ...startedAt === undefined ? {} : { startedAt }, ...extra,
    })
    expect(remoteFlightDetail([], 60_000, t)).toEqual({ tail: [] })
    // Single running tool now shows its elapsed time and semantic summary when available.
    expect(remoteFlightDetail([call('read', 55_000, { summary: { head: 'Read', detail: 'src/a.ts', detailCut: 'middle' } })], 60_000, t)).toEqual({
      tail: [{ text: '5s', priority: 1 }],
      info: { head: 'Read', detail: 'src/a.ts', detailCut: 'middle' },
    })
    // Single tool without startedAt falls back to turnStartedAt; without summary leaves info absent.
    expect(remoteFlightDetail([call('read')], 60_000, t, 58_000)).toEqual({ tail: [{ text: '2s', priority: 1 }] })
    expect(remoteFlightDetail([call('read')], 60_000, t)).toEqual({ tail: [] })
    // Multiple same-kind tools: in-flight count + oldest (>=10s) + first summary (+N more).
    expect(remoteFlightDetail([
      call('read', 55_000, { summary: { head: 'Read', detail: 'src/a.ts', detailCut: 'middle' } }),
      call('read', 56_000, { summary: { head: 'Read', detail: 'src/b.ts', detailCut: 'middle' } }),
    ], 60_000, t)).toEqual({
      tail: [{ text: '2 in flight', priority: 1 }],
      info: { head: 'Read', detail: 'src/a.ts', detailCut: 'middle', suffix: '(+1 more)' },
    })
    expect(remoteFlightDetail([call('read', 40_000), call('read', 56_000)], 60_000, t)).toEqual({
      tail: [{ text: '2 in flight', priority: 1 }, { text: 'oldest 20s', priority: 1 }],
    })
    // Same-kind distinct tools (Grep + Glob) without summaries fall back to distinct names.
    expect(remoteFlightDetail([call('grep', 55_000), call('glob', 56_000)], 60_000, t)).toEqual({
      tail: [{ text: '2 in flight', priority: 1 }],
      info: { head: 'Grep · Glob' },
    })
    // Multiple preparing tools show in-flight count + preparing elapsed.
    expect(remoteFlightDetail([call('read', undefined, { startedAt: 57_000, preparing: true }), call('read', undefined, { startedAt: 58_000, preparing: true })], 60_000, t)).toEqual({
      tail: [{ text: '2 in flight', priority: 1 }, { text: '3s', priority: 1 }],
    })
    // Mixed tools omit redundant in-flight count (header names count) and list distinct names.
    expect(remoteFlightDetail([call('read', 40_000), call('mcp__github__get_issue', 56_000)], 60_000, t)).toEqual({
      tail: [{ text: 'oldest 20s', priority: 1 }],
      info: { head: 'Read · github › get_issue' },
    })
    expect(remoteFlightDetail([call('mcp__cut'), call('web_search'), call('bash'), call('grep'), call('glob')], 60_000, t)).toEqual({
      tail: [],
      info: { head: 'cut · WebSearch · Bash', suffix: '+2 more' },
    })
    expect(remoteFlightDetail([
      { callId: 'a', name: 'bash', preparing: true },
      { callId: 'b', name: 'bash', preparing: true },
    ], 10_000, interpolateLocaleMessage)).toEqual({ tail: [{ text: '2 in flight', priority: 1 }] })
  })

  it('enriches activity calls from TranscriptModel metadata and skips unknown ids', () => {
    const model = {
      kind: 'transcript',
      id: 't',
      generation: 1,
      entries: [
        {
          kind: 'transcript-tool',
          id: 'tool:c1',
          seq: 1,
          updatedSeq: 1,
          turn: 1,
          step: 0,
          callId: 'c1',
          name: 'list_mcp_resources',
          family: 'other',
          activity: 'mcp',
          detail: '',
          arguments: '{"server":"github"}',
          startedAt: 42,
        },
        {
          kind: 'transcript-tool',
          id: 'tool:c2',
          seq: 2,
          updatedSeq: 2,
          turn: 1,
          step: 0,
          callId: 'c2',
          name: 'bash',
          family: 'command',
          activity: 'commands',
          detail: '',
          arguments: '{}',
          startedAt: 50,
        },
      ],
    } as unknown as TranscriptModel
    const meta = flightMetadataOf(model, '/w', interpolateLocaleMessage)
    const calls: RemoteActivityCall[] = [
      { callId: 'c1', name: 'list_mcp_resources', preparing: false },
      { callId: 'c2', name: 'bash', startedAt: 49, preparing: false },
      { callId: 'missing', name: 'bash', startedAt: 9, preparing: false },
    ]
    expect(enrichActivityCalls(calls, new Map())).toBe(calls)
    expect(enrichActivityCalls(calls, meta)).toEqual([
      { callId: 'c1', name: 'list_mcp_resources', activity: 'mcp', server: 'github', displayName: 'github › list_mcp_resources', summary: { head: 'github › list_mcp_resources' }, startedAt: 42, preparing: false },
      { callId: 'c2', name: 'bash', activity: 'commands', displayName: 'Bash', startedAt: 49, preparing: false },
      { callId: 'missing', name: 'bash', startedAt: 9, preparing: false },
    ])
    expect(liveActivitySignature(undefined, model, '/w')).toContain('github')
  })

  it('announces structural live-activity transitions only, never pure character/token growth', () => {
    let fires = 0
    const announce = liveActivityAnnouncer(() => { fires += 1 })
    const emptyModel = { kind: 'transcript', id: 'm', generation: 1, entries: [] } as unknown as TranscriptModel
    const live = (extra: Partial<RemoteLiveActivity>): RemoteLiveActivity => ({
      attemptId: 'a1', turn: 1, step: 0, phase: 'thinking', chars: 10, receivedAt: 1, preparing: [], ...extra,
    })
    // Initial empty state does not emit.
    announce(undefined, emptyModel, '/w')
    expect(fires).toBe(0)
    // Entering thinking fires once; 50 chunks of character growth fire 0 times.
    announce(live({ phase: 'thinking', chars: 10 }), emptyModel, '/w')
    expect(fires).toBe(1)
    for (let chars = 20; chars <= 500; chars += 10) announce(live({ phase: 'thinking', chars }), emptyModel, '/w')
    expect(fires).toBe(1)
    // Transition to composing fires once; further text growth fires 0 times.
    announce(live({ phase: 'composing', chars: 510 }), emptyModel, '/w')
    expect(fires).toBe(2)
    announce(live({ phase: 'composing', chars: 900 }), emptyModel, '/w')
    expect(fires).toBe(2)
    // Preparing Bash: fires when call appears and when description updates, NOT while command streams after description finishes.
    const bashModel = (args: string) => ({
      kind: 'transcript',
      id: 'm',
      generation: 1,
      entries: [],
      live: {
        turn: 1,
        step: 0,
        entries: [{
          kind: 'transcript-tool', id: 'tool:c1', seq: 1, updatedSeq: 1, turn: 1, step: 0, callId: 'c1',
          name: 'bash', family: 'command', activity: 'commands', detail: '', arguments: args, startedAt: 10, preparing: { characters: args.length },
        }],
      },
    }) as unknown as TranscriptModel
    const prepLive = (args: string) => live({ phase: 'preparing', chars: 900 + args.length, preparing: [{ callId: 'c1', name: 'bash', arguments: args, startedAt: 10 }] })
    announce(prepLive('{"description":"Run'), bashModel('{"description":"Run'), '/w')
    expect(fires).toBe(3)
    announce(prepLive('{"description":"Run tests","command":"echo 1'), bashModel('{"description":"Run tests","command":"echo 1'), '/w')
    expect(fires).toBe(4)
    announce(prepLive('{"description":"Run tests","command":"echo 1 && echo 2 && echo 3"}'), bashModel('{"description":"Run tests","command":"echo 1 && echo 2 && echo 3"}'), '/w')
    expect(fires).toBe(4)
    // Settling clears live activity and fires once.
    announce(undefined, emptyModel, '/w')
    expect(fires).toBe(5)
  })
})
