/** Native Todo/Schedule projections, reminder catalogs and lifecycle-safe presentation. @module */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { mountTodoFeature } from '../../src/app/features/todo.ts'
import { mountScheduleFeature, type RemoteScheduleRecord } from '../../src/app/features/schedule.ts'
import { todoPanel, todoSummary } from '../../src/transcript/todo-model.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'
import { taskFixture, tick, translate, activated, good, bad } from './task-feature-fixture.ts'

const opened = vi.hoisted(() => vi.fn())
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: opened }))
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); vi.restoreAllMocks(); vi.useRealTimers(); opened.mockReset() })
const pending = [{ content: 'Native task', status: 'pending' }]
const done = [{ content: 'Native task', status: 'completed' }]

async function fixture(kind: 'todo' | 'schedule', selected = true) {
  const f = await taskFixture(selected)
  const panels: Array<{ options: RemoteBrowserOptions, refresh: ReturnType<typeof vi.fn<() => void>>, close: ReturnType<typeof vi.fn<() => void>> }> = []
  opened.mockImplementation((_base, options: RemoteBrowserOptions) => { let closed = false; const panel = { options, refresh: vi.fn(), close: vi.fn(() => { if (closed) return; closed = true; options.signal?.removeEventListener('abort', panel.close); options.onClosed?.() }), get closed() { return closed } }; options.signal?.addEventListener('abort', panel.close, { once: true }); panels.push(panel); return panel })
  const localeSubscriptions = vi.spyOn(f.ctx.mayflyLocale, 'subscribe')
  const registered = vi.spyOn(f.options.commands, 'register')
  const dispose = kind === 'todo' ? mountTodoFeature(f.options) : mountScheduleFeature(f.options)
  cleanups.push(async () => { dispose(); await f.dispose() })
  await tick()
  return {
    ...f,
    panels,
    localeSubscriptions,
    stop: dispose,
    node: (): MayflyUiNode | null => f.pane(kind === 'todo' ? 'mayfly.view.todo' : 'mayfly.view.schedule')?.node ?? null,
    summary: () => f.pane(kind === 'todo' ? 'mayfly.view.todo' : 'mayfly.view.schedule')?.summary ?? null,
    invoke: (signal: AbortSignal) => registered.mock.calls[0]![0].execute('', signal),
    status: () => f.ctx.mayflyStatus.list().find(entry => entry.id === 'mayfly.schedule')?.node ?? null,
    viewPane: () => f.pane('mayfly.view.schedule'),
  }
}
const panelText = (f: Awaited<ReturnType<typeof fixture>>) => JSON.stringify(f.panels.at(-1)?.options.view())
const reminder = (extra: Record<string, unknown> = {}): RemoteScheduleRecord => ({ id: 'reminder', title: 'Native reminder', prompt: 'Native reminder prompt', kind: 'at', scheduledAt: new Date(2_000).toISOString(), status: 'active', involvedSessionIds: ['session'], target: { kind: 'session', sessionId: 'session' }, ...extra }) as RemoteScheduleRecord

describe('native Todo projection owner', () => {
  it('keeps no baseline rows and only lingers completion after observing unfinished work', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }); vi.setSystemTime(1_000)
    const f = await fixture('todo', false)
    expect(f.node()).toBeNull(); expect(f.summary()).toBeNull()
    f.select(true); f.state.todos.set(done)
    expect(f.summary()).toBeNull()
    f.state.todos.set(pending)
    expect(f.render(f.node()).join('\n')).toContain('Native task')
    f.state.todos.set(done)
    expect(f.node()).toBeNull(); expect(JSON.stringify(f.summary())).toContain('✓')
    f.state.todos.set(done); f.state.todos.set([])
    expect(JSON.stringify(f.summary())).toContain('✓')
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.summary()).toBeNull()
    f.state.todos.set(pending); f.state.todos.set(done); f.state.todos.set(pending)
    expect(JSON.stringify(f.summary())).toContain('●')
    f.state.todos.set(done); f.select(false)
    expect(f.summary()).toBeNull()
    f.state.todos.set(null); f.select(true)
    expect(f.node()).toBeNull()
  })

  it('uses the latest durable turn outcome and retires queued projection/timer work on unload', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const timers = vi.spyOn(globalThis, 'setTimeout')
    const f = await fixture('todo')
    f.state.todos.set(pending)
    f.state.mayflyConversationFacts.set({ active: false })
    f.state.mayflyConversationFacts.set({ active: true, runOutcome: 'failed' })
    expect(f.render(f.node()).join('\n')).not.toContain('interrupted')
    f.state.mayflyConversationFacts.set({ active: false, runOutcome: 'failed' })
    expect(f.render(f.node()).join('\n')).toContain('interrupted')
    f.state.mayflyConversationFacts.set({ active: false, runOutcome: 'completed' })
    const queued = [...f.state.todos.listeners]
    f.state.todos.set(done)
    const callback = timers.mock.calls.findLast(call => call[1] === 5_000)![0] as () => void
    f.stop(); f.stop(); callback(); for (const update of queued) update()
    expect(f.ctx.mayflyPanes.list()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('follows native viewHistory and locale sources while retiring queued settings and same-id binding work', async () => {
    const f = await fixture('todo')
    f.state.todos.set([{ content: 'Done', status: 'completed' }, { content: 'Pending', status: 'pending' }])
    expect(f.render(f.node()).join('\n')).not.toContain('Done')
    const interaction = f.ctx.get('mayflyInteractionState')!
    const settings = interaction.settingsSource()
    interaction.settingsSource = () => ({ ...settings, viewHistory: true })
    f.ctx.emit('mayfly/settings-source-ready', interaction.settingsSource())
    expect(f.render(f.node()).join('\n')).toContain('Done')
    interaction.settingsSource = () => ({ ...settings, viewHistory: false })
    f.ctx.emit('settings/document-updated', 'other' as never, 1)
    expect(f.render(f.node()).join('\n')).toContain('Done')
    f.ctx.emit('settings/document-updated', 'mayfly' as never, 2)
    expect(f.render(f.node()).join('\n')).not.toContain('Done')
    f.state.mayflyConversationFacts.set({ active: false, runOutcome: 'failed' })
    f.ctx.mayflyLocale.setPreference('zh')
    expect(f.render(f.node()).join('\n')).toContain('已中断')
    vi.spyOn(f.ctx, 'get').mockReturnValueOnce(undefined)
    f.ctx.emit('mayfly/settings-source-ready', settings)
    const queued = [...f.state.todos.listeners]
    f.replaceBinding(true)
    f.state.todos.set([{ content: 'Wrong binding', status: 'pending' }])
    expect(f.render(f.node()).join('\n')).not.toContain('Wrong binding')
    f.stop()
    for (const [listener] of f.localeSubscriptions.mock.calls) listener(f.ctx.mayflyLocale.snapshot)
    for (const listener of queued) listener()
    expect(f.ctx.mayflyPanes.list()).toEqual([])
  })

  it('renders every native checklist state within width and retains completed row facts', async () => {
    const f = await fixture('todo')
    const state = { history: true, todos: [{ content: 'Pending 你好 '.repeat(10), status: 'pending' as const }, { content: 'Working', status: 'in_progress' as const }, { content: 'Done', status: 'completed' as const }], interrupted: true }
    const node = todoPanel(state, translate)
    for (const width of [1, 8, 20, 40, 80, 120]) expect(f.render(node, width).every(row => visibleWidth(row) <= width)).toBe(true)
    expect(f.render(node).join('\n')).toContain('Done')
    expect(f.render(todoPanel({ history: false, todos: [{ content: 'Step 1', status: 'in_progress' }, { content: 'Step 2', status: 'pending' }], interrupted: false }, translate), 80)).toHaveLength(2)
    expect(todoSummary(state, translate)).not.toBeNull()
    expect(todoSummary({ ...state, done: { total: 3 } }, translate)).not.toBeNull()
    expect(todoPanel({ todos: [], interrupted: false, history: false }, translate)).toBeNull()
    expect(todoSummary({ todos: [], interrupted: false, history: false }, translate)).toBeNull()
  })
})

describe('native Schedule reads and observations', () => {
  it('cancels invocation panels, timers and pending reads while preserving background reminder observations', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    for (const failed of [false, true]) {
      const f = await fixture('schedule')
      const cancelled = new AbortController(); cancelled.abort()
      await f.invoke(cancelled.signal)
      expect(f.panels).toHaveLength(0)
      const gate = Promise.withResolvers<unknown>()
      f.schedule.catalog.mockReturnValueOnce(gate.promise)
      const caller = new AbortController()
      await f.run('schedule', '', caller.signal)
      const panel = f.panels.at(-1)!
      expect(vi.getTimerCount()).toBe(1)
      caller.abort()
      expect(panel.close).toHaveBeenCalledOnce()
      expect(panel.options.isCurrent()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      if (failed) gate.reject(new Error('cancelled reminders'))
      else gate.resolve(good([reminder()]))
      await tick()
      expect(f.status()).toBeNull()
      expect(f.viewPane()?.node).toBeNull()
      expect(await panel.options.action!(activated('schedule-refresh'), { signal: new AbortController().signal } as never)).toEqual({ kind: 'cancelled' })
      f.schedule.catalog.mockResolvedValue(good([reminder()]))
      f.event('schedule/changed'); await tick()
      expect(f.status()).toBeNull()
      expect(JSON.stringify(f.viewPane()?.summary)).toContain('tasks')
      expect(JSON.stringify(f.viewPane()?.summary)).toContain('1')
      f.stop()
      await f.invoke(new AbortController().signal)
      expect(f.panels).toHaveLength(1)
    }
  })

  it('retires action refresh results and never starts a timer or read after synchronous renderer close', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = await fixture('schedule')
    const original = opened.getMockImplementation()!
    opened.mockImplementationOnce((...args) => { const panel = original(...args); panel.close(); return panel })
    const count = f.schedule.catalog.mock.calls.length
    await f.run('schedule')
    expect(f.schedule.catalog).toHaveBeenCalledTimes(count)
    expect(vi.getTimerCount()).toBe(0)
    await f.run('schedule')
    const panel = f.panels.at(-1)!
    const cancelled = new AbortController(); cancelled.abort()
    expect(await panel.options.action!(activated('schedule-refresh'), { signal: cancelled.signal } as never)).toEqual({ kind: 'cancelled' })
    const caller = new AbortController()
    const gate = Promise.withResolvers<unknown>()
    f.schedule.catalog.mockReturnValueOnce(gate.promise)
    const pending = panel.options.action!(activated('schedule-refresh'), { signal: caller.signal } as never)
    caller.abort(); gate.resolve(good([reminder()]))
    expect(await pending).toEqual({ kind: 'cancelled' })
    expect(f.viewPane()?.node).toBeNull()
  })

  it('refocuses the live reminder panel while keeping its first invocation owner and timer', async () => {
    const f = await fixture('schedule')
    const owner = new AbortController()
    await f.run('schedule', '', owner.signal)
    const panel = f.panels.at(-1)!
    const count = f.schedule.catalog.mock.calls.length
    const other = new AbortController()
    await f.run('schedule', '', other.signal)
    expect(f.panels).toHaveLength(1)
    expect(f.schedule.catalog).toHaveBeenCalledTimes(count)
    other.abort()
    expect(panel.close).not.toHaveBeenCalled()
    owner.abort()
    expect(panel.close).toHaveBeenCalledOnce()
  })

  it('opens selected native reminders, ignores reference command arguments, ticks only an open panel and clears exact subscriptions', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] }); vi.setSystemTime(1_000)
    const f = await fixture('schedule', false)
    await f.run('schedule'); expect(panelText(f)).toContain('Schedule')
    f.panels.at(-1)!.close()
    expect(f.viewPane()?.node).toBeNull()
    f.schedule.catalog.mockResolvedValue(good([reminder(), reminder({ id: 'paused', status: 'paused' }), reminder({ id: 'other-session', involvedSessionIds: ['elsewhere'] })]))
    f.select(true); await tick()
    expect(f.status()).toBeNull()
    expect(JSON.stringify(f.viewPane()?.summary)).toContain('tasks')
    expect(JSON.stringify(f.viewPane()?.node)).toContain('Native reminder')
    await f.run('schedule'); await tick()
    expect(panelText(f)).toContain('Schedule')
    expect(panelText(f)).toContain('"escapeLabel":"close"')
    expect(panelText(f)).toContain('"id":"schedule-new"')
    expect(f.panels.at(-1)!.options.isCurrent()).toBe(true)
    const refreshes = f.panels.at(-1)!.refresh.mock.calls.length
    await vi.advanceTimersByTimeAsync(1_000)
    expect(f.panels.at(-1)!.refresh.mock.calls.length).toBeGreaterThan(refreshes)
    await f.panels.at(-1)!.options.action!(activated('unrelated'), { signal: new AbortController().signal } as never)
    await f.panels.at(-1)!.options.action!({ kind: 'dismiss', pagePath: [] }, { signal: new AbortController().signal } as never)
    await f.panels.at(-1)!.options.action!(activated('schedule-refresh'), { signal: new AbortController().signal } as never); await tick()
    f.panels.at(-1)!.close()
    await f.run('schedule', 'all'); await tick()
    expect(panelText(f)).toContain('Schedule'); expect(f.schedule.catalog).toHaveBeenCalled()
    f.panels.at(-1)!.close()
    expect(vi.getTimerCount()).toBe(0)
    await f.run('schedule', 'invalid'); expect(panelText(f)).toContain('Schedule'); f.panels.at(-1)!.close()
    const callbacks = [...f.topology]
    f.detach(); expect(f.events.get('schedule/changed')?.size).toBe(0)
    await f.run('schedule'); expect(f.options.notice.set).toHaveBeenCalledWith('Schedule unavailable', 'error')
    f.stop(); f.stop(); for (const callback of callbacks) callback()
    expect(f.ctx.mayflyStatus.list()).toEqual([])
    expect(f.ctx.mayflyPanes.list()).toEqual([])
  })

  it('shows the exact reference unavailable state and refreshes on current Host facts only', async () => {
    const f = await fixture('schedule')
    f.schedule.catalog.mockResolvedValueOnce(bad('list denied'))
    f.event('schedule/changed'); await tick()
    expect(f.viewPane()?.node).toBeNull()
    await f.run('schedule'); await tick()
    f.schedule.catalog.mockResolvedValueOnce(bad('list denied'))
    f.event('schedule/changed'); await tick()
    expect(panelText(f)).toContain('Schedule unavailable')
    expect(panelText(f)).toContain('The Schedule capability is a Host service; enable it in profile files.')
    f.panels.at(-1)!.close()
    await f.run('schedule', 'all'); await tick()
    f.schedule.catalog.mockResolvedValueOnce(bad('list denied')); f.event('schedule/changed'); await tick()
    expect(panelText(f)).toContain('Schedule unavailable')
    for (const error of [new Error('transport down'), 'transport down']) {
      f.schedule.catalog.mockRejectedValueOnce(error); f.event('schedule/changed'); await tick()
      expect(panelText(f)).toContain('Schedule unavailable')
    }
    const stale = f.panels.at(-1)!
    f.select(false); f.event('schedule/changed'); await stale.options.action!(activated('schedule-refresh'), { signal: new AbortController().signal } as never); await tick()
    expect(f.viewPane()?.node).toBeNull()
    f.select(true); await tick(); f.reconnect(); await tick()
    expect(f.viewPane()?.node).toBeNull()
  })

  it('drops replaced and failed reads after refresh/reconnection/unload', async () => {
    const f = await fixture('schedule')
    for (const failure of [false, true]) {
      const late = Promise.withResolvers<unknown>()
      f.schedule.catalog.mockReturnValueOnce(late.promise)
      f.event('schedule/changed')
      f.event('schedule/changed'); await tick()
      if (failure) late.reject(new Error('retired refresh failed'))
      else late.resolve(good([reminder()]))
      await tick()
      expect(f.viewPane()?.node).toBeNull()
    }
    const late = Promise.withResolvers<unknown>(); f.schedule.catalog.mockReturnValueOnce(late.promise)
    f.event('schedule/changed'); f.reconnect(); late.resolve(good([])); await tick()
    expect(f.viewPane()?.node).toBeNull()
    const failed = Promise.withResolvers<unknown>(); f.schedule.catalog.mockReturnValueOnce(failed.promise)
    f.event('schedule/changed'); f.stop(); failed.reject('unloaded'); await tick()
    expect(f.ctx.mayflyPanes.list()).toEqual([])
  })

  it('waits for WebSocket reconnection before polling schedule catalog automatically', async () => {
    const f = await fixture('schedule')
    const before = f.schedule.catalog.mock.calls.length
    f.setConnection('disconnected', true); await tick()
    expect(f.schedule.catalog).toHaveBeenCalledTimes(before)
    f.setConnection('connecting', false); await tick()
    expect(f.schedule.catalog).toHaveBeenCalledTimes(before)
    f.schedule.catalog.mockResolvedValueOnce(good([reminder()]))
    f.setConnection('connected', false); await tick()
    expect(f.schedule.catalog).toHaveBeenCalledTimes(before + 1)
    expect(JSON.stringify(f.viewPane()?.summary)).toContain('tasks')
    expect(JSON.stringify(f.viewPane()?.summary)).toContain('1')
  })
})
