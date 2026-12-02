/** Projection-derived activity, exact shared row height, and native decision presentation. @module */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import { visibleWidth } from '@earendil-works/pi-tui'
import { ActivityRow } from '../../src/components/activity-row.ts'
import type { MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { RemoteLiveActivity } from '../../src/conversation/live.ts'
import type { TranscriptModel } from '../../src/frontend/models.ts'
import { mountActivityFeature } from '../../src/app/features/activity.ts'
import { approvalFixture, flushApproval } from './approval-feature-fixture.ts'
import { plain } from './render-fixture.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const dispose of cleanups.splice(0).reverse()) await dispose(); vi.useRealTimers() })
async function fixture(initial?: Readonly<Record<string, unknown>>, conversation?: unknown, kind?: 'primary' | 'btw' | 'subagent') {
  const f = await approvalFixture()
  const current = f.options.hosts.current
  vi.spyOn(f.options.hosts, 'current').mockImplementation(() => {
    const selection = current()
    return selection === undefined ? undefined : { ...selection, ...kind === undefined ? {} : { kind } }
  })
  let liveActivity: RemoteLiveActivity | undefined
  let transcriptModel: TranscriptModel | undefined
  let cwd: string | undefined = '/work/mayfly'
  const liveListeners = new Set<() => void>()
  Object.assign(f.options, {
    activity: {
      model: () => transcriptModel,
      liveActivity: () => liveActivity,
      cwd: () => cwd,
      subscribe: (listener: () => void) => {
        liveListeners.add(listener)
        return () => { liveListeners.delete(listener) }
      },
    },
  })
  // The fold always carries the list of spawns; these facts are written by hand.
  const setFacts = f.facts.set.bind(f.facts)
  f.facts.set = (value: unknown) => { setFacts((value === undefined ? undefined : { agentCalls: [], ...value as object }) as never) }
  if (initial !== undefined) f.facts.set(initial)
  if (conversation !== undefined) f.conversation.set(conversation)
  const dispose = mountActivityFeature(f.options)
  cleanups.push(async () => { dispose(); await f.cleanup() })
  const node = (): MayflyUiNode | null => f.ctx.mayflyPanes.list().find(pane => pane.id === 'mayfly.pane.activity')?.node ?? null
  const rows = (width = 80): string[] => {
    const value = node()
    if (value === null) return []
    const compiled = compileMayflyUiNode(value, { components: f.options.components, colors: f.options.colors, getViewport: () => ({ columns: width, rows: 24 }), screenMode: 'alternate', emit: () => {} })
    if (!compiled.ok) throw new Error(compiled.message)
    return plain(compiled.value.component.render(width))
  }
  const active = (turn = 1, extra: Readonly<Record<string, unknown>> = {}) => f.facts.set({ active: true, phase: 'tool', turn, flowDownChars: 0, inFlight: [{ callId: 'probe', name: 'ParityProbe' }], ...extra })
  const idle = (turn = 1) => f.facts.set({ active: false, phase: 'idle', turn, flowDownChars: 0, inFlight: [] })
  const setLive = (next: RemoteLiveActivity | undefined, notify = true) => {
    liveActivity = next
    if (notify) for (const listener of [...liveListeners]) listener()
  }
  const setModel = (next: TranscriptModel | undefined, notify = false) => {
    transcriptModel = next
    if (notify) for (const listener of [...liveListeners]) listener()
  }
  const setCwd = (next: string | undefined) => { cwd = next }
  return { ...f, node, rows, active, idle, setLive, setModel, setCwd, liveListeners, disposeActivity: dispose }
}

describe('Remote shared activity and approval waiting', () => {
  it.each(['primary', 'btw', 'subagent'] as const)('announces history only for the primary view (%s)', async kind => {
    const f = await fixture({ active: false, phase: 'idle', turn: 2, flowDownChars: 0, inFlight: [] }, undefined, kind)
    const notices = f.ctx.mayflyUiInteraction.notificationSnapshot().filter(record => record.message.startsWith('Resumed session'))
    expect(notices).toHaveLength(kind === 'primary' ? 1 : 0)
  })
  it('publishes the exact shared three-row tool model, retaining its teaching tip without a detail', async () => {
    const f = await fixture(); f.active()
    expect(f.node()).toEqual(ActivityRow({ phase: 'tool', label: 'Calling tools', tail: [], tip: 'Tip: Esc to interrupt the turn' }))
    expect(f.rows()).toHaveLength(3)
    expect(f.rows()[1]).toContain('Calling tools')
    expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    f.idle()
    expect(f.node()).toBeNull()
    expect(f.rows()).toEqual([])
  })
  it.each([1, 8, 20, 39, 40, 80, 120])('preserves exactly three activity rows at width %s', async width => {
    const f = await fixture(); f.active(1, { inFlight: [{ callId: 'a', name: 'a_very_long_native_tool_name_你好'.repeat(4), startedAt: 0 }, { callId: 'b', name: 'bash', startedAt: 0 }] })
    const rows = f.rows(width)
    expect(rows).toHaveLength(3)
    expect(rows.every(row => visibleWidth(row) <= width)).toBe(true)
  })
  it('presents the real native approval wait and restores tool activity when the request ends', async () => {
    const f = await fixture(); f.active()
    const pending = f.request({ reason: 'Approve the actual call' })
    expect(f.rows()[1]).toContain('Waiting for your approval')
    expect(f.rows()[1]).toContain('0s')
    expect(f.rows()[2]).toContain('Tip: Esc to interrupt the turn')
    f.model().requestClose(); await expect(pending).resolves.toBe('rejected')
    expect(f.rows()[1]).toContain('Calling tools')
    f.idle(); expect(f.rows()).toEqual([])
  })
  it('advances the common weighted rotation on a new turn and never rotates while idle', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1000)
    const f = await fixture()
    f.active(); expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    f.idle(); await vi.advanceTimersByTimeAsync(60_000)
    f.active(2)
    expect(f.rows()[2]).toContain('Ctrl+O to expand tool details')
    await vi.advanceTimersByTimeAsync(15_000)
    expect(f.rows()[2]).not.toContain('Ctrl+O to expand tool details')
  })
  it('retains the current tip across topology and binding refreshes without consuming a new rotation entry', async () => {
    const f = await fixture()
    f.active(1)
    expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    f.notify(); f.notify()
    expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    f.rebind()
    expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    f.idle(1); f.active(2)
    expect(f.rows()[2]).toContain('Ctrl+O to expand tool details')
    f.notify()
    expect(f.rows()[2]).toContain('Ctrl+O to expand tool details')
    f.ctx.emit('mayfly/editor-slot-swapped', true)
    f.ctx.emit('mayfly/editor-slot-swapped', false)
    expect(f.rows()[2]).toContain('/plugin to browse and install plugins')
    f.deselect()
    expect(f.rows()).toEqual([])
    f.selectSession(SessionId('same-session'))
    expect(f.rows()[2]).toContain('! to run a shell command')
  })
  it('anchors elapsed time to native waiting, independent of the whole-turn clock', async () => {
    vi.useFakeTimers(); vi.setSystemTime(10_000)
    const f = await fixture(); f.active(1, { turnStartedAt: 0 })
    const pending = f.request()
    expect(f.rows()[1]).toContain('approval · 0s')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.rows()[1]).toContain('approval · 2s')
    f.model().requestClose(); await pending
    vi.setSystemTime(20_000)
    const next = f.request()
    expect(f.rows()[1]).toContain('approval · 0s')
    f.model().requestClose(); await next
  })
  it('names different tools under the row, while one tool leaves it the shared tip', async () => {
    const f = await fixture()
    f.active(1, { inFlight: [{ callId: 'a', name: 'bash', startedAt: 0 }, { callId: 'b', name: 'read', startedAt: 0 }] })
    expect(f.rows()[2]).toContain('Bash · Read')
    expect(f.rows()[2]).not.toContain('Tip:')
    f.active(1, { inFlight: [{ callId: 'a', name: 'bash', startedAt: 0 }] })
    expect(f.rows()[2]).toContain('Tip: Esc to interrupt the turn')
  })
  it('shows the calls an attempt still writes, joined with those committed, until the Host has them', async () => {
    const f = await fixture()
    f.active(1, { phase: 'waiting', inFlight: [] })
    expect(f.rows()[1]).toContain('Deep diving')
    f.setLive({
      attemptId: 'a1', turn: 1, step: 0, phase: 'preparing', chars: 40, receivedAt: Date.now(),
      preparing: [{ callId: 'w', name: 'write', arguments: '{"file_path":"/work/mayfly/src/a.ts"}', startedAt: Date.now() }],
    })
    expect(f.rows()[1]).toContain('Preparing to write files')
    f.active(1, { phase: 'tool', inFlight: [{ callId: 'r', name: 'read', startedAt: 0 }] })
    expect(f.rows()[1]).toContain('Running 2 tools')
    expect(f.rows()[2]).toContain('Read · Write')
    f.setLive(undefined)
    f.active(1, { phase: 'waiting', inFlight: [] })
    expect(f.rows()[1]).toContain('Deep diving')
    const stale = [...f.liveListeners]
    f.disposeActivity()
    for (const listener of stale) listener()
    expect(f.node()).toBeNull()
    expect(f.liveListeners.size).toBe(0)
  })
  it('keeps waiting visible above a decision and hides activity beneath an ordinary panel', async () => {
    const f = await fixture(); f.active()
    f.ctx.emit('mayfly/editor-slot-swapped', true)
    expect(f.rows()).toEqual([])
    const pending = f.request()
    expect(f.rows()[1]).toContain('Waiting for your approval')
    f.model().requestClose(); await pending
    expect(f.rows()).toEqual([])
    f.ctx.emit('mayfly/editor-slot-swapped', false)
    expect(f.rows()[1]).toContain('Calling tools')
  })
  it('follows native user-question projection while selecting the localized approval label', async () => {
    const f = await fixture()
    f.questions.set({ active: [{ callId: 'native-question' }] })
    expect(f.rows()[1]).toContain('Waiting for your answer')
    f.questions.set({ active: [] }); expect(f.rows()).toEqual([])
    f.locale('zh')
    const pending = f.request()
    expect(f.rows()[1]).toContain('等待你的批准')
    f.model().requestClose(); await pending
  })
  it.each([1, 3])('reports native resumed history once for %s completed turns', async turn => {
    const f = await fixture({ active: false, phase: 'idle', turn, flowDownChars: 0, inFlight: [] })
    const notices = () => f.ctx.mayflyUiInteraction.notificationSnapshot().filter(record => record.message.startsWith('Resumed session'))
    expect(notices()).toHaveLength(1)
    expect(notices()[0]?.message).toBe(`Resumed session · ${String(turn)} ${turn === 1 ? 'turn' : 'turns'}`)
    f.reconnect()
    expect(notices()).toHaveLength(0)
    f.reconnect(); expect(notices()).toHaveLength(0)
  })
  it('never announces a fresh Session again when the person returns to its completed history', async () => {
    const f = await fixture({ active: false, phase: 'idle', turn: 0, flowDownChars: 0, inFlight: [] })
    f.active(1); f.idle(1)
    f.deselect(); f.selectSession(SessionId('same-session'))
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot().some(record => record.message.startsWith('Resumed session'))).toBe(false)
  })
  it('records the first active binding without announcing it later and distinguishes the same SessionId on another Host', async () => {
    const f = await fixture({ active: true, phase: 'tool', turn: 1, flowDownChars: 0, inFlight: [] })
    const notices = () => f.ctx.mayflyUiInteraction.notificationSnapshot().filter(record => record.message.startsWith('Resumed session'))
    expect(notices()).toEqual([])
    f.idle(1); f.rebind()
    expect(notices()).toEqual([])
    f.switchHost()
    expect(notices()).toHaveLength(1)
    expect(notices()[0]?.message).toBe('Resumed session · 1 turn')
  })
  it('uses the shared last-active message from the native history completion timestamp', async () => {
    vi.useFakeTimers(); vi.setSystemTime(600_000)
    const f = await fixture({ active: false, phase: 'idle', turn: 3, endedAt: 300_000, flowDownChars: 0, inFlight: [] })
    const notice = f.ctx.mayflyUiInteraction.notificationSnapshot().find(record => record.message.startsWith('Resumed session'))
    expect(notice?.message).toBe('Resumed session · 3 turns · last active 5m ago')
  })
  it('can announce readonly native Conversation history when the optional Facts projection is unavailable', async () => {
    const f = await fixture(undefined, { entries: [], turns: [{ turn: 2, startedAt: 0, endedAt: 1, outcome: 'completed' }], streaming: false })
    const notice = f.ctx.mayflyUiInteraction.notificationSnapshot().find(record => record.message.startsWith('Resumed session'))
    expect(notice?.message).toBe('Resumed session · 2 turns')
  })
  it('uses native thinking timestamps, the escalation ladder, writing counters, and the Session running fallback', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000)
    const f = await fixture()
    f.active(1, { phase: 'thinking', inFlight: [], outputProgress: { startedAt: 1_000, chars: 80 } })
    expect(f.rows()[1]).toContain('Pondering')
    await vi.advanceTimersByTimeAsync(5_000); expect(f.rows()[1]).toContain('Mulling')
    await vi.advanceTimersByTimeAsync(10_000); expect(f.rows()[1]).toContain('DeepThinking')
    await vi.advanceTimersByTimeAsync(30_000); expect(f.rows()[1]).toContain('Fathoming')
    f.active(1, { phase: 'composing', inFlight: [], turnStartedAt: 1_000, flowDownChars: 200 })
    expect(f.rows()[1]).toContain('Writing')
    expect(f.rows()[1]).toContain('45s')
    expect(f.rows()[1]).toContain('↓50')
    f.active(1, { phase: 'thinking', inFlight: [], outputProgress: undefined })
    expect(f.rows()[1]).toContain('Pondering')
    await vi.advanceTimersByTimeAsync(1_000); expect(f.rows()[1]).toContain('1s')
    f.facts.set(undefined); f.session.set({ running: true })
    expect(f.rows()[1]).toContain('Deep diving')
    f.session.set({ running: false }); expect(f.rows()).toEqual([])
  })
  it('keeps current native Facts authoritative when Session.running arrives before a new turn', async () => {
    const f = await fixture(); f.active(1); f.idle(1)
    f.session.set({ running: true })
    expect(f.rows()).toEqual([])
    f.active(2)
    expect(f.rows()[2]).toContain('Ctrl+O to expand tool details')
    f.idle(2)
    expect(f.rows()).toEqual([])
  })
  it('matches the reference rotation across native approval cancellation and editor-slot release', async () => {
    const f = await fixture(); f.active(1)
    const rejected = f.request()
    f.ctx.emit('mayfly/editor-slot-swapped', true)
    expect(f.rows()[2]).toContain('Esc to interrupt the turn')
    // A user answer closes the occupied slot before settling the native request.
    f.ctx.emit('mayfly/editor-slot-swapped', false)
    f.model().requestClose(); await rejected
    f.idle(1); f.active(2)
    const cancellation = new AbortController()
    const aborted = f.request({ signal: cancellation.signal })
    f.ctx.emit('mayfly/editor-slot-swapped', true)
    expect(f.rows()[2]).toContain('Ctrl+O to expand tool details')
    cancellation.abort(); await expect(aborted).resolves.toBe('cancelled')
    // A native cancellation clears the wait before the renderer releases its slot.
    expect(f.rows()).toEqual([])
    f.ctx.emit('mayfly/editor-slot-swapped', false)
    expect(f.rows()[2]).toContain('/plugin to browse and install plugins')
    f.idle(2); f.active(3)
    expect(f.rows()[2]).toContain('! to run a shell command')
  })
  it('keeps the first thinking stage when a native timestamp is slightly ahead of the local clock', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000)
    const f = await fixture(); f.active(1, { phase: 'thinking', inFlight: [], outputProgress: { startedAt: 2_000, chars: 0 } })
    expect(f.rows()[1]).toContain('Pondering')
    expect(f.rows()[1]).toContain('0s')
  })
  it('ignores locale callbacks queued before the activity owner was unloaded', async () => {
    const f = await fixture(); f.active()
    const callbacks = [...f.localeListeners]
    f.disposeActivity()
    for (const callback of callbacks) callback()
    expect(f.ctx.mayflyPanes.list()).toEqual([])
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toEqual([])
  })
  it('bounds the names of the tools in flight and summarizes the others', async () => {
    const f = await fixture()
    f.active(1, { inFlight: ['bash', 'read', 'grep', 'glob', 'bash'].map((name, index) => ({ callId: String(index), name, startedAt: 0 })) })
    expect(f.rows()[1]).toContain('Running 5 tools')
    expect(f.rows()[2]).toContain('Bash · Read · Grep +1 more')
    expect(f.rows()[2]).not.toContain('Glob')
  })
  it.each([
    [{ status: 429, reason: 'temporary pressure' }, 'rate limited · temporary pressure · retrying in 4s · 1/3'],
    [{ status: 503, reason: '' }, 'HTTP 503 · retrying in 4s · 1/3'],
    [{}, 'retrying in 4s · 1/3'],
  ])('reports the native retry countdown %j and withdraws it on settlement', async (extra, expected) => {
    vi.useFakeTimers(); vi.setSystemTime(10_000)
    const f = await fixture()
    f.active(1, { retrying: { at: 10_000, delayMs: 4_000, retry: 1, maxRetries: 3, ...extra } })
    const retry = () => f.ctx.mayflyUiInteraction.notificationSnapshot().find(record => record.tail === '1/3')
    expect(retry()?.message).toBe(expected)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(retry()?.message).toContain('retrying in 3s')
    f.locale('zh'); expect(retry()?.message).toContain('3 秒后重试')
    f.active(1); expect(retry()).toBeUndefined()
  })
  it('raises native context warnings only at threshold escalation and resets below the threshold', async () => {
    const f = await fixture()
    const context = () => f.ctx.mayflyUiInteraction.notificationSnapshot().find(record => record.message.includes('Context'))
    f.pressure.set({ pressureTokens: 91, contextWindow: 100 }); expect(context()).toBeUndefined()
    f.pressure.set({ pressureTokens: 92, contextWindow: 100 }); expect(context()?.message).toContain('92% full')
    f.pressure.set({ projectedTokens: 94, pressureTokens: 99, contextWindow: 100 }); expect(context()?.message).toContain('92% full')
    f.pressure.set({ projectedTokens: 95, contextWindow: 100 }); expect(context()?.message).toContain('95% full')
    f.pressure.set({ projectedTokens: 98, contextWindow: 100 }); expect(context()?.message).toContain('98% full')
    f.pressure.set({ contextWindow: 100 }); expect(context()).toBeUndefined()
    f.pressure.set({ projectedTokens: 92 }); expect(context()).toBeUndefined()
    f.pressure.set({ projectedTokens: 92, contextWindow: 100 }); expect(context()?.message).toContain('92% full')
  })
  it('ignores a queued projection callback after a new connection generation retires it', async () => {
    const f = await fixture(); f.active()
    const stale = [...f.facts.listeners, ...f.conversation.listeners, ...f.session.listeners]
    f.deselect(); for (const callback of stale) callback()
    expect(f.rows()).toEqual([])
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toEqual([])
  })
  it('drops projection listeners and activity on detach, ignoring late native facts', async () => {
    const f = await fixture(); f.active()
    expect(f.facts.listeners.size).toBe(1)
    f.detach()
    expect(f.rows()).toEqual([])
    expect(f.facts.listeners.size).toBe(0)
    f.active(2); expect(f.rows()).toEqual([])
    f.disposeActivity(); f.disposeActivity()
    f.ctx.emit('mayfly/decision-wait-changed', { kind: 'approval' })
    await flushApproval()
    expect(f.ctx.mayflyPanes.list().some(pane => pane.id === 'mayfly.pane.activity')).toBe(false)
  })
  it('republishes the activity pane only when its row changes, not for every streamed chunk', async () => {
    vi.useFakeTimers(); vi.setSystemTime(1_000)
    const f = await fixture()
    const upserts: unknown[] = []
    const off = f.ctx.mayflyPanes.subscribe(delta => { if (delta.kind === 'upsert' && delta.entry.id === 'mayfly.pane.activity') upserts.push(delta.entry.node) })
    upserts.length = 0
    const writing = { phase: 'composing', inFlight: [], turnStartedAt: 1_000, flowDownChars: 200 }
    f.active(1, writing)
    f.session.set({ running: true })
    expect(upserts).toHaveLength(1)
    // The Client republishes an equal Session snapshot per chunk, and an equal Facts value repaints nothing.
    for (let chunk = 0; chunk < 20; chunk += 1) f.session.set({ running: true })
    f.active(1, writing)
    expect(upserts).toHaveLength(1)
    f.active(1, { ...writing, flowDownChars: 400 })
    expect(upserts).toHaveLength(2)
    expect(f.rows()[1]).toContain('↓100')
    // The clock repaints the elapsed time once its text changes.
    await vi.advanceTimersByTimeAsync(1_000)
    expect(upserts).toHaveLength(3)
    expect(f.rows()[1]).toContain('1s')
    f.idle()
    f.idle()
    expect(upserts.filter(node => node === null)).toHaveLength(1)
    off()
  })

  it('streams live Thinking/Writing/Preparing phases, ↑/↓ counters, and clock-skew-safe untranslated tok/s on tick without per-chunk recompilation', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(100_000)
    const f = await fixture()
    const upserts: unknown[] = []
    const off = f.ctx.mayflyPanes.subscribe(delta => { if (delta.kind === 'upsert' && delta.entry.id === 'mayfly.pane.activity') upserts.push(delta.entry.node) })
    f.active(1, { phase: 'waiting', inFlight: [], turnStartedAt: 98_000, epochTokens: 31_225, epochOutputTokens: 300 })
    upserts.length = 0

    // Live thinking with remote Host clock lagging 20s behind local clock: receivedAt keeps TPS alive.
    f.setLive({
      attemptId: 'a1', turn: 1, step: 1, phase: 'thinking', chars: 400,
      outputProgress: { chars: 400, initialChars: 40, startedAt: 79_000, updatedAt: 80_000 },
      receivedAt: 100_000, preparing: [],
    }, true)
    expect(upserts).toHaveLength(1)
    expect(f.rows(120)[1]).toContain('↑30.2k ↓400')
    expect(f.rows(120)[1]).toContain('90 tok/s')

    // Pure character/token growth does NOT notify immediately (zero bottom-lane recompilation); 1s tick pulls it.
    f.setLive({
      attemptId: 'a1', turn: 1, step: 1, phase: 'thinking', chars: 800,
      outputProgress: { chars: 800, initialChars: 40, startedAt: 79_000, updatedAt: 81_000 },
      receivedAt: 101_000, preparing: [],
    }, false)
    expect(upserts).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(upserts).toHaveLength(2)
    expect(f.rows(120)[1]).toContain('↑30.2k ↓500')
    expect(f.rows(120)[1]).toContain('95 tok/s')

    // ZH locale translates phase label while keeping 'tok/s' untranslated.
    f.locale('zh')
    f.setLive({
      attemptId: 'a1', turn: 1, step: 1, phase: 'composing', chars: 1360,
      outputProgress: { chars: 560, initialChars: 40, startedAt: 80_000, updatedAt: 81_000 },
      receivedAt: 101_000, preparing: [],
    }, true)
    expect(f.rows(120)[1]).toContain('输出中')
    expect(f.rows(120)[1]).toContain('↑30.2k ↓640')
    expect(f.rows(120)[1]).toContain('130 tok/s')

    // Preparing Bash keeps elapsed + ↑/↓ + tok/s AND shows semantic summary on Line 2.
    f.locale('en')
    f.setModel({
      kind: 'transcript', id: 'm', generation: 1, entries: [],
      live: {
        turn: 1, step: 1,
        entries: [{
          kind: 'transcript-tool', id: 'tool:b1', seq: 1, updatedSeq: 1, turn: 1, step: 1, callId: 'b1',
          name: 'bash', family: 'command', activity: 'commands', detail: '',
          arguments: '{"description":"Run transcript and tool-line tests","command":"pnpm test"}',
          startedAt: 99_000, preparing: { characters: 72 },
        }],
      },
    } as unknown as TranscriptModel)
    f.setLive({
      attemptId: 'a1', turn: 1, step: 1, phase: 'preparing', chars: 1400,
      outputProgress: { chars: 400, initialChars: 40, startedAt: 80_000, updatedAt: 81_000 },
      receivedAt: 101_000,
      preparing: [{ callId: 'b1', name: 'bash', arguments: '{"description":"Run transcript and tool-line tests"}', startedAt: 99_000 }],
    }, true)
    expect(f.rows(120)[1]).toContain('Preparing to run commands')
    expect(f.rows(120)[1]).toContain('2s')
    expect(f.rows(120)[1]).toContain('↑30.2k ↓650')
    expect(f.rows(120)[1]).toContain('90 tok/s')
    expect(f.rows(120)[2]).toContain('⎿ Bash · Run transcript and tool-line tests')

    // Once committed as a single running tool, shows call elapsed + ↑/↓ without stale tok/s, and keeps Line 2 summary.
    f.setLive(undefined, false)
    f.setModel({
      kind: 'transcript', id: 'm', generation: 1,
      entries: [{
        kind: 'transcript-command-group', id: 'cg1', seq: 2, updatedSeq: 2, turn: 1, step: 1,
        commands: [{
          callId: 'b1', activity: 'commands', detail: 'pnpm test', seq: 2, updatedSeq: 2, turn: 1, step: 1,
          name: 'bash', startedAt: 99_000, command: 'pnpm test', description: 'Run transcript and tool-line tests', state: 'pending',
        }],
      }],
    } as unknown as TranscriptModel)
    f.active(1, { phase: 'tool', turnStartedAt: 98_000, epochTokens: 31_225, epochOutputTokens: 650, inFlight: [{ callId: 'b1', name: 'bash', startedAt: 99_000 }] })
    expect(f.rows(120)[1]).toContain('Running commands')
    expect(f.rows(120)[1]).toContain('2s')
    expect(f.rows(120)[1]).toContain('↑29.9k ↓650')
    expect(f.rows(120)[1]).not.toContain('tok/s')
    expect(f.rows(120)[2]).toContain('⎿ Bash · Run transcript and tool-line tests')
    off()
  })

  it('shows waiting queue position (1/3) and the pending approval call semantic summary on Line 2', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(10_000)
    const f = await fixture()
    f.setModel({
      kind: 'transcript', id: 'm', generation: 1,
      entries: [{
        kind: 'transcript-command-group', id: 'cg1', seq: 1, updatedSeq: 1, turn: 1, step: 0,
        commands: [{
          callId: 'rm-1', activity: 'commands', detail: 'rm -rf dist', seq: 1, updatedSeq: 1, turn: 1, step: 0,
          name: 'bash', startedAt: 9_000, command: 'rm -rf dist', description: 'Remove build outputs and prune cache', state: 'pending',
        }],
      }],
    } as unknown as TranscriptModel)
    f.active(1, { inFlight: [{ callId: 'rm-1', name: 'bash', startedAt: 9_000 }] })
    const p1 = f.request({ callId: 'rm-1' as never, toolName: 'bash', reason: 'Deletes files' })
    const p2 = f.request({ callId: 'rm-2' as never, toolName: 'bash', reason: 'Second' })
    const p3 = f.request({ callId: 'rm-3' as never, toolName: 'bash', reason: 'Third' })
    expect(f.rows(120)[1]).toContain('Waiting for your approval · 0s · 1/3')
    expect(f.rows(120)[2]).toContain('⎿ Bash · Remove build outputs and prune cache')
    // Dismiss all three approvals cleanly.
    f.model().requestClose(); await p1
    f.model().requestClose(); await p2
    f.model().requestClose(); await p3
    // Approval without callId falls back to matching pending toolName; multi-question waiting shows 1/2.
    const p4 = f.request({ toolName: 'bash' })
    expect(f.rows(120)[2]).toContain('⎿ Bash · Remove build outputs and prune cache')
    f.model().requestClose(); await p4
    f.idle()
    f.questions.set({ active: [{ callId: 'q1' }, { callId: 'q2' }] })
    expect(f.rows(120)[1]).toContain('Waiting for your answer · 0s · 1/2')
    f.questions.set({ active: [] })
  })
})

