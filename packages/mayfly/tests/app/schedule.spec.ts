/**
 * End-to-end feature controller tests for `mayfly.view.schedule` and `/schedule` overlay
 * (tabs, status filters, dynamic create/edit forms, conflict retry, pause/resume, run,
 * paginated delivery history + session jump, delete, deleteInactive, unload/generation fences).
 * @module @ephemeral-ai/mayfly/tests/app/schedule
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { apply as uiProvider } from '@ephemeral-ai/mayfly-ui/provider'
import type { MayflyUiActionEvent, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import * as frontend from '../../src/frontend/index.ts'
import { HostKey, type HostClient, type HostConnectionState } from '../../src/client/types.ts'
import type { RemoteFeatureContext, RemoteFeatureSelection } from '../../src/app/features.ts'
import { RemoteFeatureCommandRegistry } from '../../src/app/features/commands.ts'
import { mountScheduleFeature, type RemoteScheduleRecord } from '../../src/app/features/schedule.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'
import {
  SCHEDULE_VIEW_LIST_ID,
  SCHEDULE_VIEW_PAUSE_ID,
  SCHEDULE_VIEW_RUN_ID,
} from '../../src/app/panels/schedule.ts'
import {
  SCHEDULE_ACTION_IDS,
  SCHEDULE_HISTORY_LIST_ID,
  SCHEDULE_LIST_NARROW_ID,
  SCHEDULE_TABS_ID,
} from '../../src/interaction/schedule-model.ts'
import {
  SCHEDULE_FORM_CANCEL_ID,
  SCHEDULE_FORM_ID,
  SCHEDULE_FORM_SAVE_ID,
} from '../../src/interaction/schedule-form-model.ts'
import { activated, good, tick } from './task-feature-fixture.ts'
import { fakeMayflyComponents, plainColors } from './render-fixture.ts'

const opened = vi.hoisted(() => vi.fn())
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: opened }))

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop()
  vi.restoreAllMocks()
  vi.useRealTimers()
  opened.mockReset()
})

const sid = (id: string) => id as SessionId
const tid = (id: string) => id as RemoteScheduleRecord['id']
const mid = (id: string) => id as NonNullable<RemoteScheduleRecord['lastDelivery']>['messageId']

function entry(overrides: Partial<RemoteScheduleRecord> = {}): RemoteScheduleRecord {
  return {
    id: tid('task-1'),
    title: 'Morning brief',
    prompt: 'Summarize PRs',
    kind: 'daily',
    time: '09:00:00.000',
    timeZone: 'UTC',
    scheduledAt: '2026-11-26T09:00:00.000Z',
    status: 'active',
    updatedAt: '2026-11-26T00:00:00.000Z',
    target: { kind: 'session', sessionId: sid('session-a') },
    involvedSessionIds: [sid('session-a')],
    ...overrides,
  } as RemoteScheduleRecord
}

async function setup(initialSelected = true) {
  const ctx = new Context()
  const ui = await ctx.plugin({ name: 'schedule-test-ui', apply: uiProvider })
  const front = await ctx.plugin(frontend)
  ctx.mayflyLocale.setPreference('en')

  const panels: Array<{
    options: RemoteBrowserOptions
    refresh: ReturnType<typeof vi.fn<() => void>>
    close: ReturnType<typeof vi.fn<() => void>>
  }> = []
  opened.mockImplementation((_base, options: RemoteBrowserOptions) => {
    let closed = false
    const panel = {
      options,
      refresh: vi.fn(),
      close: vi.fn(() => {
        if (closed) return
        closed = true
        options.signal?.removeEventListener('abort', panel.close)
        options.onClosed?.()
      }),
      get closed() {
        return closed
      },
    }
    options.signal?.addEventListener('abort', panel.close, { once: true })
    panels.push(panel)
    return panel
  })

  const viewListeners = new Set<() => void>()
  let viewsState = { isEntered: false, active: undefined as string | undefined }
  const screen = {
    views: {
      get isEntered() { return viewsState.isEntered },
      get active() { return viewsState.active },
      subscribe: (listener: () => void) => {
        viewListeners.add(listener)
        return () => { viewListeners.delete(listener) }
      },
    },
    leaveViews: vi.fn(() => {
      viewsState = { isEntered: false, active: undefined }
      for (const listener of viewListeners) listener()
    }),
  }

  const topology = new Set<() => void>()
  const connections = new Set<() => void>()
  const events = new Map<string, Set<(event: unknown) => void>>()
  const conn: { status: HostConnectionState['status']; generation: number } = { status: 'connected', generation: 1 }

  const schedule = {
    catalog: vi.fn(async (): Promise<unknown> => good([])),
    create: vi.fn(async (req: unknown): Promise<unknown> => {
      const request = req as { title: string; prompt: string; timing: unknown; target?: { kind: 'session' | 'new_once' | 'new'; sessionId?: SessionId; create?: Record<string, string> } }
      const target = request.target?.kind === 'session'
        ? { kind: 'session' as const, sessionId: request.target.sessionId ?? sid('session-a') }
        : request.target?.kind === 'new'
          ? { kind: 'new' as const, create: request.target.create ?? {} }
          : { kind: 'new_once' as const, sessionId: sid('reserved-1'), create: request.target?.create ?? {} }
      return good(entry({ id: tid('created-1'), title: request.title, prompt: request.prompt, target }))
    }),
    edit: vi.fn(async (req: unknown): Promise<unknown> => good(entry({ id: (req as { id: RemoteScheduleRecord['id'] }).id, updatedAt: '2026-11-26T00:05:00.000Z' }))),
    run: vi.fn(async (req: unknown): Promise<unknown> => good(entry({ id: (req as { id: RemoteScheduleRecord['id'] }).id }))),
    view: vi.fn(async (req: unknown): Promise<unknown> => good(entry({ id: (req as { id: RemoteScheduleRecord['id'] }).id, updatedAt: '2026-11-26T01:00:00.000Z' }))),
    history: vi.fn(async (req: unknown): Promise<unknown> => good({
      id: (req as { id: RemoteScheduleRecord['id'] }).id,
      records: [],
      earlierRecordsUnavailable: false,
      earlierRecordsPruned: false,
      retention: { days: 30, records: 200 },
    })),
    deleteInactive: vi.fn(async (): Promise<unknown> => good({ deleted: 1 })),
    deliveryLimits: vi.fn(async (): Promise<unknown> => good({ newSessionIntervalSeconds: 90 })),
  }
  const agentPresets = {
    list: vi.fn(async (): Promise<unknown> => good({ presets: [{ id: 'coder', name: 'Coder' }] })),
  }
  const client = {
    key: HostKey('host-1'),
    state: {
      getSnapshot: () => conn,
      subscribe: (fn: () => void) => {
        connections.add(fn)
        return () => { connections.delete(fn) }
      },
    },
    remote: {
      schedule,
      agentPresets,
      $on: vi.fn((name: string, fn: (event: unknown) => void) => {
        const set = events.get(name) ?? new Set()
        set.add(fn)
        events.set(name, set)
        return () => { set.delete(fn) }
      }),
    },
  } as unknown as HostClient

  const selectionA: RemoteFeatureSelection = { client, ref: { host: client.key, sessionId: sid('session-a') }, binding: {} as never }
  const selectionB: RemoteFeatureSelection = { client, ref: { host: client.key, sessionId: sid('session-b') }, binding: {} as never }
  let current: RemoteFeatureSelection | undefined = initialSelected ? selectionA : undefined
  let attached: HostClient[] = [client]
  const commands = new RemoteFeatureCommandRegistry()
  const selectSession = vi.fn(async () => {})
  const notice = { set: vi.fn() }
  const registration = vi.spyOn(ctx.mayflyPanes, 'register')
  const notify = () => { for (const listener of topology) listener() }

  const options = {
    ctx,
    screen,
    components: fakeMayflyComponents(),
    colors: plainColors(),
    commands,
    t: (k: string) => k,
    subscribeLocale: (fn: () => void) => ctx.mayflyLocale.subscribe(fn),
    selectSession,
    hosts: {
      active: () => attached[0],
      list: () => attached,
      current: () => current,
      subscribe: (fn: () => void) => {
        topology.add(fn)
        return () => { topology.delete(fn) }
      },
    },
    notice,
  } as unknown as RemoteFeatureContext

  const dispose = mountScheduleFeature(options)
  cleanups.push(async () => {
    dispose()
    await front.dispose()
    await ui.dispose()
    await ctx.fiber.dispose()
  })
  await tick()

  const viewPane = () => ctx.mayflyPanes.list().find(p => p.id === 'mayfly.view.schedule')
  const dispatchView = async (event: MayflyUiActionEvent, signal = new AbortController().signal) =>
    await registration.mock.calls.at(-1)![0].onEvent!.action!(event, { signal } as never)
  const actOverlay = async (event: MayflyUiActionEvent, signal = new AbortController().signal) =>
    await panels.at(-1)!.options.action!(event, { surfaceId: 'remote.schedule', source: [], signal, revision: 1, operationId: 'op', report: () => {} })

  return {
    ctx,
    commands,
    panels,
    schedule,
    agentPresets,
    selectSession,
    notice,
    screen,
    viewPane,
    registration,
    dispatchView,
    actOverlay,
    openView: (node: MayflyUiNode | null = null) => {
      void node
      viewsState = { isEntered: true, active: 'mayfly.view.schedule' }
      for (const listener of viewListeners) listener()
    },
    emit: (name: string) => { for (const fn of events.get(name) ?? []) fn({}) },
    setSession: (next: 'a' | 'b' | undefined) => {
      current = next === 'a' ? selectionA : next === 'b' ? selectionB : undefined
      notify()
    },
    detachAll: () => {
      current = undefined
      attached = []
      notify()
    },
    setConnection: (status: HostConnectionState['status'], bump = false) => {
      if (bump) conn.generation += 1
      conn.status = status
      for (const fn of connections) fn()
    },
    dispose,
  }
}

describe('RemoteScheduleController integration', () => {
  it('registers bottom views pane priority 12 without status badges and supports Enter, Run, Pause', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = await setup(true)
    expect(f.ctx.mayflyStatus.list()).toEqual([])
    expect(f.registration.mock.calls[0]![0]).toMatchObject({ id: 'mayfly.view.schedule', placement: 'views', priority: 12 })
    const pane = f.viewPane()!
    expect(pane.id).toBe('mayfly.view.schedule')
    expect(pane.summary).toBeNull()
    expect(pane.node).toBeNull()

    const r1 = entry({ id: tid('r1'), title: 'Session reminder', involvedSessionIds: [sid('session-a')] })
    const rOther = entry({ id: tid('r2'), title: 'Other session', involvedSessionIds: [sid('session-b')] })
    const rPaused = entry({ id: tid('r3'), title: 'Paused reminder', status: 'paused', involvedSessionIds: [sid('session-a')] })
    f.schedule.catalog.mockResolvedValue(good([r1, rOther, rPaused]))
    f.emit('schedule/changed')
    await tick()

    expect(JSON.stringify(f.viewPane()?.summary)).toContain('tasks ')
    expect(JSON.stringify(f.viewPane()?.summary)).not.toContain('schedule')
    expect(JSON.stringify(f.viewPane()?.summary)).toContain('1')
    f.ctx.mayflyLocale.setPreference('zh')
    f.emit('schedule/changed')
    await tick()
    expect(JSON.stringify(f.viewPane()?.summary)).toContain('定时任务 ')
    f.ctx.mayflyLocale.setPreference('en')
    f.emit('schedule/changed')
    await tick()
    expect(JSON.stringify(f.viewPane()?.node)).toContain('Session reminder')
    expect(JSON.stringify(f.viewPane()?.node)).not.toContain('Other session')

    f.openView()
    expect(vi.getTimerCount()).toBe(1)

    // Press 'r' (Run now) from bottom view
    const runReply = await f.dispatchView({
      kind: 'activate',
      controlId: 'schedule-view-actions',
      actionId: SCHEDULE_VIEW_RUN_ID,
      pagePath: [],
      inputs: { actionId: SCHEDULE_VIEW_RUN_ID, draftRevision: 1, forms: [], source: [], selections: [{ pagePath: [], controlId: SCHEDULE_VIEW_LIST_ID, selectedIds: ['r1'] }] },
    })
    expect(runReply).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })
    expect(f.schedule.run).toHaveBeenCalledWith({ id: 'r1' }, expect.any(AbortSignal))

    // Press 'p' (Pause) from bottom view
    f.schedule.edit.mockResolvedValueOnce(good({ ...r1, status: 'paused' }))
    const pauseReply = await f.dispatchView({
      kind: 'activate',
      controlId: 'schedule-view-actions',
      actionId: SCHEDULE_VIEW_PAUSE_ID,
      pagePath: [],
      inputs: { actionId: SCHEDULE_VIEW_PAUSE_ID, draftRevision: 1, forms: [], source: [], selections: [{ pagePath: [], controlId: SCHEDULE_VIEW_LIST_ID, selectedIds: ['r1'] }] },
    })
    expect(pauseReply).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })
    expect(f.schedule.edit).toHaveBeenCalledWith(expect.objectContaining({ id: 'r1', action: 'update', patch: { active: false } }), expect.any(AbortSignal))
    expect(f.viewPane()?.summary).toBeNull()

    // Re-arm and test Enter -> leaves views and opens /schedule focused on task
    f.schedule.catalog.mockResolvedValue(good([r1]))
    f.emit('schedule/changed')
    await tick()
    await f.dispatchView({ kind: 'selection-accept', controlId: SCHEDULE_VIEW_LIST_ID, selectedIds: ['r1'], pagePath: [] })
    expect(f.screen.leaveViews).toHaveBeenCalledOnce()
    expect(f.panels).toHaveLength(1)
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('Session reminder')
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('"focusItem":{"id":"r1"')
    f.panels[0]!.close()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('supports tabs, filter cycling, narrow detail back, create/edit with conflict & error handling', async () => {
    const f = await setup(true)
    const active = entry({ id: tid('t-act'), title: 'Active task', involvedSessionIds: [sid('session-a')] })
    const paused = entry({ id: tid('t-pas'), title: 'Paused task', status: 'paused', involvedSessionIds: [sid('session-b')] })
    const ended = entry({ id: tid('t-end'), title: 'Ended task', status: 'ended', involvedSessionIds: [] })
    f.schedule.catalog.mockResolvedValue(good([active, paused, ended]))

    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()

    // Default tab is 'session'
    let json = JSON.stringify(f.panels[0]!.options.view())
    expect(json).toContain('Active task')
    expect(json).not.toContain('Ended task')

    // Switch to 'all' tab via observation & cycle status filter with 'f'
    f.panels[0]!.options.observe!({ kind: 'tab-change', controlId: SCHEDULE_TABS_ID, tabId: 'all', pagePath: [] })
    json = JSON.stringify(f.panels[0]!.options.view())
    expect(json).toContain('Ended task')

    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.filter)) // -> active
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.filter)) // -> paused
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('Paused task')
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.filter)) // -> ended
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.filter)) // -> all

    // Narrow selection-accept opens detail & back() returns to list before closing
    await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_LIST_NARROW_ID, selectedIds: ['t-act'], pagePath: [] })
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('"escapeLabel":"back"')
    expect(f.panels[0]!.options.back!()).toBe(true)
    expect(f.panels[0]!.options.back!()).toBe(false)

    // Create task via dynamic form value-change + submit
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.new))
    await tick()
    f.panels[0]!.options.observe!({ kind: 'value-change', formId: SCHEDULE_FORM_ID, controlId: 'kind', value: 'daily', draftRevision: 2, pagePath: [] })
    f.panels[0]!.options.observe!({ kind: 'value-change', formId: SCHEDULE_FORM_ID, controlId: 'targetKind', value: 'new_once', draftRevision: 3, pagePath: [] })
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('Working directory')

    // Invalid form submit stays inline
    const invalidReply = await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 3, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 3, fields: [{ id: 'title', change: 'set', value: '' }, { id: 'prompt', change: 'set', value: 'Run report' }] }] },
    })
    expect(invalidReply).toMatchObject({ kind: 'invalid' })

    // Server input-invalid maps back cleanly
    f.schedule.create.mockResolvedValueOnce({ ok: false, error: { code: 'schedule/input-invalid', message: 'invalid time_zone Asia/Mars' } })
    const serverInvalid = await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 4, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 4, fields: [{ id: 'title', change: 'set', value: 'Daily sync' }, { id: 'prompt', change: 'set', value: 'Run report' }] }] },
    })
    expect(serverInvalid).toMatchObject({ kind: 'invalid', errors: [expect.objectContaining({ fieldId: 'timeZone' })] })

    // Valid create returns accepted & switches back to list focused on created item
    const createdReply = await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 5, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 5, fields: [{ id: 'title', change: 'set', value: 'Daily sync' }, { id: 'prompt', change: 'set', value: 'Run report' }] }] },
    })
    expect(createdReply).toMatchObject({ kind: 'accepted', feedback: { severity: 'success' } })

    // Edit task & simulate schedule_conflict recovery
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    expect(f.panels[0]!.options.back!()).toBe(true) // Cancel via Esc goes back to list
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('created-1'), code: 'schedule_conflict' }))
    f.schedule.view.mockResolvedValueOnce(good(entry({ id: tid('created-1'), title: 'Daily sync (remote)', updatedAt: '2026-11-26T02:00:00.000Z' })))
    const conflictReply = await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 6, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 6, fields: [{ id: 'title', change: 'set', value: 'Daily sync v2' }, { id: 'prompt', change: 'set', value: 'Run report' }] }] },
    })
    expect(conflictReply).toMatchObject({ kind: 'conflict' })
    await f.actOverlay(activated(SCHEDULE_FORM_CANCEL_ID))
  })

  it('handles run, pause/resume, delete, clearEnded, and paginated delivery history + session jump', async () => {
    const f = await setup(true)
    const t1 = entry({ id: tid('t1'), title: 'Build monitor', involvedSessionIds: [sid('session-a')] })
    const tEnd = entry({ id: tid('t2'), title: 'Old one-shot', status: 'ended', involvedSessionIds: [sid('session-a')] })
    f.schedule.catalog.mockResolvedValue(good([t1, tEnd]))
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()

    // Focus t1
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })

    // Run: pending, target-archived, not found
    f.schedule.run.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_execution_pending' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run))).toMatchObject({ kind: 'completed', feedback: { severity: 'warning' } })

    f.schedule.run.mockResolvedValueOnce({ ok: false, error: { code: 'schedule/target-archived', message: 'archived' } })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run))).toMatchObject({ kind: 'failed' })

    // Paginated history + Load older + Enter session jump
    f.schedule.history.mockResolvedValueOnce(good({
      id: tid('t1'),
      records: [{ scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:02.000Z', messageId: mid('m2'), targetSessionId: sid('target-sess-99') }],
      nextBefore: mid('m2'),
      earlierRecordsUnavailable: false,
      earlierRecordsPruned: true,
      retention: { days: 30, records: 200 },
    }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history))
    await tick()

    f.schedule.history.mockResolvedValueOnce(good({
      id: tid('t1'),
      records: [{ scheduledAt: '2026-11-25T07:00:00.000Z', deliveredAt: '2026-11-25T07:00:02.000Z', messageId: mid('m1'), targetSessionId: sid('target-sess-98') }],
      earlierRecordsUnavailable: true,
      earlierRecordsPruned: false,
      retention: { days: 30, records: 200 },
    }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.historyMore))
    await tick()
    expect(f.schedule.history).toHaveBeenLastCalledWith({ id: 't1', limit: 20, before: 'm2' })

    // Cursor expired fallback reload
    f.schedule.history
      .mockResolvedValueOnce(good({
        id: tid('t1'),
        records: [{ scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:02.000Z', messageId: mid('m2'), targetSessionId: sid('target-sess-99') }],
        nextBefore: mid('m2'),
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 200 },
      }))
      .mockResolvedValueOnce(good({ id: tid('t1'), code: 'delivery_cursor_not_found' }))
      .mockResolvedValueOnce(good({
        id: tid('t1'),
        records: [{ scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:02.000Z', messageId: mid('m3'), targetSessionId: sid('target-sess-99') }],
        earlierRecordsUnavailable: false,
        earlierRecordsPruned: false,
        retention: { days: 30, records: 200 },
      }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history))
    await tick()
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.historyMore))
    await tick()

    // Press Enter on history record -> jumps via selectSession and closes overlay
    const jumpReply = await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: ['m3'], pagePath: [] })
    expect(jumpReply).toMatchObject({ kind: 'completed', dismiss: true })
    expect(f.selectSession).toHaveBeenCalledWith('target-sess-99', expect.any(AbortSignal))

    // Reopen to test delete & clearEnded
    f.schedule.catalog.mockResolvedValue(good([t1, tEnd]))
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), deleted: true }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.clearEnded))).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })
    expect(f.schedule.deleteInactive).toHaveBeenCalledOnce()
  })

  it('guards connection state, empty action errors, and dispose cleanup cleanly', async () => {
    const f = await setup(false)
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('All tasks')
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))).toMatchObject({ kind: 'failed' })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'failed' })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run))).toMatchObject({ kind: 'failed' })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history))).toMatchObject({ kind: 'failed' })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))).toMatchObject({ kind: 'failed' })

    f.detachAll()
    f.setSession(undefined)
    await f.commands.execute('schedule', '', new AbortController().signal)
    expect(f.notice.set).toHaveBeenCalledWith('Schedule unavailable', 'error')

    f.dispose()
    expect(f.ctx.mayflyPanes.list()).toEqual([])
  })

  it('covers pause/resume/conflict/not-found/error branches, history edge errors, and aborted views', async () => {
    const f = await setup(true)
    const tActive = entry({ id: tid('t1'), title: 'Active task', involvedSessionIds: [sid('session-a')] })
    const tPaused = entry({ id: tid('t2'), title: 'Paused task', status: 'paused', involvedSessionIds: [sid('session-a')] })
    const tEnded = entry({ id: tid('t3'), title: 'Ended task', status: 'ended', involvedSessionIds: [sid('session-a')] })
    f.schedule.catalog.mockResolvedValue(good([tActive, tPaused, tEnded]))

    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()

    // No-op duplicate tab-change & focus-change & title value-change observations
    f.panels[0]!.options.observe!({ kind: 'tab-change', controlId: SCHEDULE_TABS_ID, tabId: 'session', pagePath: [] })
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    expect(await f.actOverlay(activated('unrelated-action'))).toEqual({ kind: 'completed' })

    // Run: schedule_not_found & thrown transport error
    f.schedule.run.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run))).toMatchObject({ kind: 'failed' })
    f.schedule.catalog.mockResolvedValue(good([tActive, tPaused, tEnded]))
    f.emit('schedule/changed'); await tick()
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    f.schedule.run.mockRejectedValueOnce(new Error('rpc timeout'))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run))).toMatchObject({ kind: 'failed' })

    // Toggle pause/resume: ended error, deleted, conflict, not_found, thrown error, resume success
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't3', pagePath: [] })
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'failed' })

    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't2', pagePath: [] })
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t2'), deleted: true }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toEqual({ kind: 'completed' })

    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_conflict' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'conflict' })

    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'failed' })

    f.schedule.catalog.mockResolvedValue(good([tPaused]))
    f.emit('schedule/changed'); await tick()
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't2', pagePath: [] })
    f.schedule.edit.mockRejectedValueOnce(new Error('network error'))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'failed' })
    f.schedule.edit.mockResolvedValueOnce(good({ ...tPaused, status: 'active' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })

    // Delete: conflict, not_found, catch; ClearEnded: deleted:0, catch
    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_conflict' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))).toMatchObject({ kind: 'conflict' })
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))).toMatchObject({ kind: 'failed' })

    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    f.panels[0]!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 't1', pagePath: [] })
    f.schedule.edit.mockRejectedValueOnce(new Error('delete boom'))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))).toMatchObject({ kind: 'failed' })

    f.schedule.deleteInactive.mockResolvedValueOnce(good({ deleted: 0 }))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.clearEnded))).toMatchObject({ kind: 'completed', feedback: { severity: 'success' } })
    f.schedule.deleteInactive.mockRejectedValueOnce(new Error('clear boom'))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.clearEnded))).toMatchObject({ kind: 'failed' })

    // Form edit branches: no-op save, successful edit, conflict when reload returns not_found, generic error, unmapped server invalid, and failing support loads
    f.schedule.deliveryLimits.mockRejectedValueOnce(new Error('limits unavailable'))
    f.agentPresets.list.mockRejectedValueOnce(new Error('presets unavailable'))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    await tick()
    f.panels[0]!.options.observe!({ kind: 'value-change', formId: SCHEDULE_FORM_ID, controlId: 'title', value: 'Active task', draftRevision: 2, pagePath: [] })
    // No-op save (patch empty)
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 2, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 2, fields: [{ id: 'title', change: 'unchanged', value: 'Active task' }] }] },
    })).toMatchObject({ kind: 'accepted' })

    // Successful edit
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 3, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 3, fields: [{ id: 'title', change: 'set', value: 'Renamed' }] }] },
    })).toMatchObject({ kind: 'accepted' })

    // Edit conflict + view() misses (task deleted concurrently)
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_conflict' }))
    f.schedule.view.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 4, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 4, fields: [{ id: 'title', change: 'set', value: 'Conflict miss' }] }] },
    })).toMatchObject({ kind: 'failed' })

    // Re-open create -> generic thrown error + unmapped server input-invalid on rrule
    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.new))
    f.panels[0]!.options.observe!({ kind: 'value-change', formId: SCHEDULE_FORM_ID, controlId: 'kind', value: 'rrule', draftRevision: 2, pagePath: [] })
    f.schedule.create.mockResolvedValueOnce({ ok: false, error: { code: 'schedule/input-invalid', message: 'unclassified rule issue' } })
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 3, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 3, fields: [{ id: 'title', change: 'set', value: 'R' }, { id: 'prompt', change: 'set', value: 'P' }] }] },
    })).toMatchObject({ kind: 'failed' })

    // History error, schedule_not_found, duplicate messageId + selectSession rejection, and aborted signal
    f.panels[0]!.close()
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()
    f.schedule.history.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history)); await tick()
    expect(f.notice.set).toHaveBeenCalledWith('Task no longer exists', 'error')

    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    f.schedule.history.mockRejectedValueOnce(new Error('history failed'))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history)); await tick()
    expect(JSON.stringify(f.panels.at(-1)!.options.view())).toContain('history failed')
    expect(f.panels.at(-1)!.options.back!()).toBe(true)

    f.schedule.history.mockResolvedValueOnce(good({
      id: tid('t1'),
      records: [
        { scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:02.000Z', messageId: mid('dup'), targetSessionId: sid('sess-1') },
        { scheduledAt: '2026-11-25T07:00:00.000Z', deliveredAt: '2026-11-25T07:00:02.000Z', messageId: mid('dup'), targetSessionId: sid('sess-2') },
      ],
      earlierRecordsUnavailable: false,
      earlierRecordsPruned: false,
      retention: { days: 30, records: 200 },
    }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history)); await tick()
    f.selectSession.mockRejectedValueOnce(new Error('cannot switch session'))
    expect(await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: ['dup:1'], pagePath: [] })).toMatchObject({ kind: 'failed' })
    const cancelled = new AbortController(); cancelled.abort()
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.run), cancelled.signal)).toEqual({ kind: 'cancelled' })

    // View actions error/unknown/already-open overlay refocus + focusTaskId
    f.panels.at(-1)!.close()
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()
    await f.dispatchView({ kind: 'selection-accept', controlId: SCHEDULE_VIEW_LIST_ID, selectedIds: ['t1'], pagePath: [] })
    expect(await f.dispatchView({ kind: 'activate', controlId: 'schedule-view-actions', actionId: 'other', pagePath: [] })).toMatchObject({ kind: 'failed' })
    expect(await f.dispatchView({ kind: 'selection-accept', controlId: SCHEDULE_VIEW_LIST_ID, selectedIds: ['missing'], pagePath: [] })).toEqual({ kind: 'completed' })

    // Sessionless connection bounce covers hostConnections listener
    f.setSession(undefined)
    f.setConnection('disconnected', false); await tick()
    f.setConnection('connected', false); await tick()
    expect(f.schedule.catalog).toHaveBeenCalled()

    // Additional abort / submit / not-found / loading guard paths
    f.setSession('a')
    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    f.panels.at(-1)?.close()
    await f.commands.execute('schedule', '', new AbortController().signal)
    await tick()
    const focusSpy = vi.spyOn(f.ctx.mayflyOverlays, 'focus')
    await f.commands.execute('schedule', '', new AbortController().signal)
    expect(focusSpy).toHaveBeenCalledWith('remote.schedule')

    // Edit submit returning schedule_not_found directly & conflict where view rejects
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_not_found' }))
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 10, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 10, fields: [{ id: 'title', change: 'set', value: 'Deleted meanwhile' }] }] },
    })).toMatchObject({ kind: 'failed' })

    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    f.schedule.edit.mockResolvedValueOnce(good({ id: tid('t1'), code: 'schedule_conflict' }))
    f.schedule.view.mockRejectedValueOnce(new Error('view failed'))
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 11, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 11, fields: [{ id: 'title', change: 'set', value: 'View fail' }] }] },
    })).toMatchObject({ kind: 'failed' })

    // Generic error thrown during submit & aborted run/pause/delete/clearEnded
    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    f.schedule.edit.mockRejectedValueOnce(new Error('unexpected server failure'))
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 12, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 12, fields: [{ id: 'title', change: 'set', value: 'Boom' }] }] },
    })).toMatchObject({ kind: 'failed' })
    await f.actOverlay(activated(SCHEDULE_FORM_CANCEL_ID))

    // History loading more guard & jump ignored when selectSession unavailable
    const slowHist = Promise.withResolvers<unknown>()
    f.schedule.history.mockReturnValueOnce(slowHist.promise)
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history))
    expect(await f.actOverlay(activated(SCHEDULE_ACTION_IDS.historyMore))).toEqual({ kind: 'completed' })
    slowHist.resolve(good({ id: tid('t1'), records: [], earlierRecordsUnavailable: false, earlierRecordsPruned: false, retention: { days: 30, records: 200 } }))
    await tick()

    // Mid-flight caller abort on run/togglePause/delete/clearEnded
    for (const [actionId, fn] of [
      [SCHEDULE_ACTION_IDS.run, f.schedule.run],
      [SCHEDULE_ACTION_IDS.togglePause, f.schedule.edit],
      [SCHEDULE_ACTION_IDS.delete, f.schedule.edit],
      [SCHEDULE_ACTION_IDS.clearEnded, f.schedule.deleteInactive],
    ] as const) {
      f.panels.at(-1)!.options.back!()
      const gate = Promise.withResolvers<unknown>()
      fn.mockReturnValueOnce(gate.promise)
      const ac = new AbortController()
      const p = f.actOverlay(activated(actionId), ac.signal)
      ac.abort()
      gate.resolve(good({}))
      expect(await p).toEqual({ kind: 'cancelled' })
    }

    // Broken preset, undefined updatedAt, empty narrow selection, history miss/abort, formDraft undefined submit, and host detach cleanup
    f.agentPresets.list.mockResolvedValueOnce(good({ presets: [{ id: 'broken-p', name: 'Broken', broken: 'missing' }] }))
    const { updatedAt: _omitUpdatedAt, ...noUpdated } = entry({ id: tid('no-upd'), title: 'No updatedAt', involvedSessionIds: [sid('session-a')] })
    f.schedule.catalog.mockResolvedValue(good([noUpdated as RemoteScheduleRecord]))
    f.emit('schedule/changed'); await tick()
    f.panels.at(-1)!.options.observe!({ kind: 'focus-change', controlId: 'schedule-list', itemId: 'no-upd', pagePath: [] })
    await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_LIST_NARROW_ID, selectedIds: [], pagePath: [] })
    expect(f.panels.at(-1)!.options.back!()).toBe(true)
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.edit))
    await tick()
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 20, source: [], forms: [{ pagePath: [], formId: SCHEDULE_FORM_ID, draftRevision: 20, fields: [{ id: 'title', change: 'set', value: 'Updated no-upd' }] }] },
    })).toMatchObject({ kind: 'accepted' })
    expect(await f.actOverlay({
      kind: 'submit',
      controlId: 'schedule-form-actions',
      pagePath: [],
      submission: { actionId: SCHEDULE_FORM_SAVE_ID, draftRevision: 21, source: [], forms: [] },
    })).toEqual({ kind: 'completed' })
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.togglePause))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.delete))

    f.schedule.catalog.mockResolvedValue(good([tActive]))
    f.emit('schedule/changed'); await tick()
    const rejGate = Promise.withResolvers<unknown>()
    f.schedule.run.mockReturnValueOnce(rejGate.promise)
    const runAc = new AbortController()
    const runRej = f.actOverlay(activated(SCHEDULE_ACTION_IDS.run), runAc.signal)
    runAc.abort(); rejGate.reject(new Error('aborted err'))
    expect(await runRej).toEqual({ kind: 'cancelled' })

    f.schedule.history.mockResolvedValueOnce(good({
      id: tid('t1'),
      records: [{ scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:02.000Z', messageId: mid('m9'), targetSessionId: sid('s9') }],
      earlierRecordsUnavailable: false,
      earlierRecordsPruned: false,
      retention: { days: 30, records: 200 },
    }))
    await f.actOverlay(activated(SCHEDULE_ACTION_IDS.history)); await tick()
    expect(await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: [], pagePath: [] })).toEqual({ kind: 'completed' })
    expect(await f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: ['unknown-id'], pagePath: [] })).toEqual({ kind: 'completed' })

    const selGate = Promise.withResolvers<void>()
    f.selectSession.mockReturnValueOnce(selGate.promise)
    const jumpAc = new AbortController()
    const jumpP = f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: ['m9'], pagePath: [] }, jumpAc.signal)
    jumpAc.abort(); selGate.reject(new Error('aborted select'))
    expect(await jumpP).toEqual({ kind: 'cancelled' })

    const selResGate = Promise.withResolvers<void>()
    f.selectSession.mockReturnValueOnce(selResGate.promise)
    const jumpAc2 = new AbortController()
    const jumpP2 = f.actOverlay({ kind: 'selection-accept', controlId: SCHEDULE_HISTORY_LIST_ID, selectedIds: ['m9'], pagePath: [] }, jumpAc2.signal)
    jumpAc2.abort(); selResGate.resolve()
    expect(await jumpP2).toEqual({ kind: 'cancelled' })

    f.detachAll()
  })
})
