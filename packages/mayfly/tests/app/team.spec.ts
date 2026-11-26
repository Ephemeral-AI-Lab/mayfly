/**
 * Agent Team operations and bottom view lifecycle: `/team [on|off]`, `/team` browser overlay, `mayfly.view.team`,
 * Web-parity root-only gate + disable confirmation, owner subagent navigation, and stale-generation/unload fences.
 * @module @ephemeral-ai/mayfly/tests/app/team
 */

import type { TeamProjection, TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { DECISION_NO, DECISION_YES, type MayflyUiActionEvent, type MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mountRemoteTeamOperations } from '../../src/app/operations/team.ts'
import { mountTeamView, type TeamViewSeam } from '../../src/app/operations/team-view.ts'
import { RemotePresentSlot, type RemoteOperationsContext } from '../../src/app/operations/support.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'
import { TEAM_VIEW_LIST_ID, TEAM_VIEW_OPEN_ACTION } from '../../src/app/panels/team.ts'
import {
  TEAM_LIST_ID,
  TEAM_LIST_NARROW_ID,
  TEAM_OPEN_ACTION,
  TEAM_TOGGLE_ACTION,
} from '../../src/interaction/team-model.ts'
import { projection } from './approval-feature-fixture.ts'
import { bad, good, taskFixture, tick } from './task-feature-fixture.ts'

const browserMock = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: browserMock.open }))

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop()
  vi.restoreAllMocks()
  browserMock.open.mockReset()
})

const eventContext = (signal = new AbortController().signal): MayflyUiEventContext => ({
  surfaceId: 'mayfly.team',
  source: [],
  signal,
  revision: 1,
  operationId: 'action',
  report: vi.fn(),
})

const task = (overrides: Partial<TeamTaskView> = {}): TeamTaskView => ({
  id: 't1' as TeamTaskId,
  revision: 1,
  subject: 'Implement module',
  description: 'Build the module',
  status: 'pending',
  blockedBy: [],
  writeScopes: [],
  ready: true,
  writeScopeWarnings: [],
  ...overrides,
})

async function viewFixture(selected = true) {
  const f = await taskFixture(selected)
  const agentTeam = projection<TeamProjection | undefined>(undefined)
  const subagentCatalog = projection<unknown>([])
  Object.assign(f.state, { agentTeam, subagentCatalog })
  const views = {
    isEntered: false,
    active: undefined as string | undefined,
    listeners: new Set<() => void>(),
    subscribe(fn: () => void) { this.listeners.add(fn); return () => { this.listeners.delete(fn) } },
  }
  const leaveViews = vi.fn()
  Object.assign(f.options, { screen: { views, leaveViews } })
  const seam: TeamViewSeam = {
    openOwner: vi.fn(async () => ({ kind: 'completed' as const })),
    openBrowser: vi.fn(async () => {}),
  }
  const stop = mountTeamView(f.options, seam)
  cleanups.push(async () => { stop(); await f.dispose() })
  const pane = () => f.pane('mayfly.view.team')
  const act = (event: MayflyUiActionEvent, signal = new AbortController().signal) =>
    f.registration.mock.calls.at(-1)![0].onEvent!.action!(event, { signal } as unknown as MayflyUiEventContext)
  return { ...f, agentTeam, subagentCatalog, seam, stop, pane, leaveViews, act }
}

async function opsFixture(opts: {
  readonly selected?: boolean
  readonly access?: 'interactive' | 'resumable' | 'readonly'
  readonly kind?: 'primary' | 'subagent' | 'btw'
  readonly origin?: 'subagent'
  readonly withSessions?: boolean
} = {}) {
  const f = await taskFixture(opts.selected ?? true)
  const agentTeam = projection<TeamProjection | undefined>({ enabled: false, tasks: [] })
  const subagentCatalog = projection<unknown>([])
  const subagent = projection<unknown>(null)
  const modelSelection = projection<unknown>({ next: { provider: 'deepseek', model: 'chat' }, lastUsed: null })
  Object.assign(f.state, { agentTeam, subagentCatalog, subagent, modelSelection })

  const catalogListeners = new Set<() => void>()
  const addresses = new Map<string, { parentSessionId: SessionId, childSessionId: SessionId, mode: 'continuable' | 'one-shot' | 'unknown' }>([
    ['child-1', { parentSessionId: SessionId('session'), childSessionId: SessionId('child-1'), mode: 'continuable' }],
    ['cold-1', { parentSessionId: SessionId('session'), childSessionId: SessionId('cold-1'), mode: 'one-shot' }],
  ])
  const refreshProjections = vi.fn(async () => {})
  const sessions = opts.withSessions === false ? undefined : {
    list: {
      getSnapshot: () => ({
        byId: {
          ...opts.origin === undefined ? {} : { session: { origin: opts.origin } },
          'child-1': { displayTitle: 'Alpha Worker', cwd: '/repo/alpha' },
          'cold-1': { displayTitle: 'Cold Worker', cwd: '/repo/cold' },
        },
      }),
      subscribe: (fn: () => void) => { catalogListeners.add(fn); return () => { catalogListeners.delete(fn) } },
    },
    subagentAddress: (id: SessionId) => addresses.get(String(id)),
    refreshProjections,
  }
  const setEnabled = vi.fn(async (..._args: unknown[]) => good(undefined))
  const listSessions = vi.fn(async () => good({
    items: [{ sessionId: SessionId('child-1'), agentAvailable: true, blank: false, running: false, updatedAt: 1 }],
  }))
  if (sessions !== undefined) Object.assign(f.client, { sessions })
  Object.assign(f.client.remote, { agentTeams: { setEnabled }, session: { list: listSessions } })

  const sel = f.options.hosts.current()
  if (sel !== undefined) {
    Object.assign(sel, {
      ...opts.access === undefined ? {} : { access: opts.access },
      ...opts.kind === undefined ? {} : { kind: opts.kind },
    })
  }

  const present = vi.fn()
  const closePresent = vi.fn()
  const showPrimary = vi.fn()
  const release = vi.fn()
  const retain = vi.fn(() => ({ ready: Promise.resolve({ sessionId: SessionId('child-1') }), release }))
  const options = {
    localCwd: '/repo',
    present,
    closePresent,
    showPrimary,
    btw: { retainColdSubagentView: retain },
  } as unknown as RemoteOperationsContext['options']
  const presentSlot = new RemotePresentSlot(options)
  const context: RemoteOperationsContext = { base: f.options, options, presentSlot }
  const panels: Array<{ options: RemoteBrowserOptions, refresh: ReturnType<typeof vi.fn<() => void>>, close: ReturnType<typeof vi.fn<() => void>>, closed: boolean }> = []
  let closeOnOpen = false
  browserMock.open.mockImplementation((_base, browserOptions: RemoteBrowserOptions) => {
    const result = {
      options: browserOptions,
      refresh: vi.fn(),
      closed: false,
      close: vi.fn(() => {
        if (result.closed) return
        result.closed = true
        browserOptions.onClosed?.()
      }),
    }
    panels.push(result)
    if (closeOnOpen) result.close()
    return result
  })

  let pendingTeam = false
  Object.assign(f.options, {
    startupTeam: {
      pending: () => pendingTeam,
      set: (enabled: boolean) => { pendingTeam = enabled; f.select(false) },
    },
  })
  const stop = mountRemoteTeamOperations(context)
  cleanups.push(async () => { stop(); presentSlot.dispose(); await f.dispose() })
  return {
    ...f,
    getPendingTeam: () => pendingTeam,
    agentTeam,
    subagentCatalog,
    subagent,
    modelSelection,
    setEnabled,
    listSessions,
    addresses,
    refreshProjections,
    catalogListeners,
    present,
    showPrimary,
    retain,
    release,
    panels,
    stop,
    act: (event: MayflyUiActionEvent, index = -1, signal?: AbortSignal) =>
      panels.at(index)!.options.action!(event, eventContext(signal)),
    observe: (itemId: string, controlId = TEAM_LIST_ID) =>
      panels.at(-1)!.options.observe!({ kind: 'focus-change', controlId, itemId, pagePath: [] } as never),
    closeDuringOpen: () => { closeOnOpen = true },
  }
}

describe('RemoteTeamViewController (mayfly.view.team)', () => {
  it('stays hidden when disabled with zero tasks and shows summary/rows when enabled or tasks exist', async () => {
    const f = await viewFixture(false)
    expect(f.pane()?.summary).toBeNull()
    expect(f.pane()?.node).toBeNull()

    f.select(true)
    expect(f.pane()?.summary).toBeNull()
    expect(f.pane()?.node).toBeNull()

    f.agentTeam.set({ enabled: true, tasks: [] })
    expect(f.pane()?.summary).toBeNull()
    expect(f.pane()?.node).toBeNull()

    f.subagentCatalog.set([{ id: 'w1', mode: 'continuable', name: 'alpha', label: 'Review module boundaries' }])
    expect(JSON.stringify(f.pane()?.summary)).toContain('team')
    expect(JSON.stringify(f.pane()?.node)).toContain('member:w1')

    f.agentTeam.set({
      enabled: false,
      tasks: [task({ id: 't1' as TeamTaskId, ownerId: SessionId('w1'), ownerName: 'alpha' }), task({ id: 't2' as TeamTaskId })],
    })
    expect(JSON.stringify(f.pane()?.summary)).toContain('0/2')
    const panelJson = JSON.stringify(f.pane()?.node)
    expect(panelJson).toContain('Implement module')
    expect(panelJson).toContain('member:w1')
    expect(panelJson).toContain('Review module boundaries')
    expect(panelJson).toContain('"group":"Tasks"')
    expect(panelJson).toContain('"group":"Members"')

    await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['task:t1'], pagePath: [] })
    expect(f.seam.openOwner).toHaveBeenCalledWith('w1', expect.any(AbortSignal))
    expect(f.leaveViews).toHaveBeenCalledTimes(1)

    await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['task:t2'], pagePath: [] })
    expect(f.seam.openBrowser).toHaveBeenCalledTimes(1)
    expect(f.leaveViews).toHaveBeenCalledTimes(2)

    await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['member:w1'], pagePath: [] })
    expect(f.seam.openOwner).toHaveBeenCalledTimes(2)

    await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: [], pagePath: [] })
    await f.act({ kind: 'activate', controlId: 'actions', actionId: TEAM_VIEW_OPEN_ACTION, pagePath: [] })
    expect(f.seam.openBrowser).toHaveBeenCalledTimes(3)
  })

  it('ignores non-matching events, handles failed owner opens without leaving views, and fences stale/aborted/disposed states', async () => {
    const f = await viewFixture()
    f.agentTeam.set({ enabled: true, tasks: [task({ id: 't1' as TeamTaskId, ownerId: SessionId('w1') })] })
    vi.mocked(f.seam.openOwner).mockResolvedValueOnce({ kind: 'failed', message: 'gone' })
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['task:t1'], pagePath: [] })).toEqual({ kind: 'failed', message: 'gone' })
    expect(f.leaveViews).not.toHaveBeenCalled()

    expect(await f.act({ kind: 'selection-accept', controlId: 'other', selectedIds: ['task:t1'], pagePath: [] })).toEqual({ kind: 'completed' })
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['task:missing'], pagePath: [] })).toEqual({ kind: 'completed' })

    const aborted = new AbortController()
    aborted.abort()
    expect(await f.act({ kind: 'activate', controlId: 'actions', actionId: TEAM_VIEW_OPEN_ACTION, pagePath: [] }, aborted.signal)).toEqual({ kind: 'cancelled' })

    const stale = [...f.agentTeam.listeners][0]!
    f.reconnect()
    f.agentTeam.listeners.delete(stale)
    const rev = f.pane()!.revision
    stale()
    expect(f.pane()!.revision).toBe(rev)

    f.stop()
    f.stop()
    expect(f.agentTeam.listeners.size).toBe(0)
    expect(f.subagentCatalog.listeners.size).toBe(0)
    expect(await f.act({ kind: 'activate', controlId: 'actions', actionId: TEAM_VIEW_OPEN_ACTION, pagePath: [] })).toEqual({ kind: 'cancelled' })
  })
})

describe('RemoteTeamController (/team command, toggle, and browser overlay)', () => {
  it('validates arguments, supports sessionless startupTeam, readonly session, and root-only gates on /team', async () => {
    const missing = await opsFixture({ selected: false })
    await expect(missing.run('team', 'invalid')).rejects.toThrow('usage: /team [on|off]')
    await missing.run('team', 'on')
    expect(missing.getPendingTeam()).toBe(true)
    expect(missing.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork on for the next session', 'info')
    await missing.run('team', 'off')
    expect(missing.getPendingTeam()).toBe(false)
    expect(missing.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork off for the next session', 'info')
    await missing.run('team')
    expect(missing.panels).toHaveLength(1)
    expect(missing.panels[0]!.options.scope).toEqual({ kind: 'app', targetId: 'mayfly.team' })
    const initialRender = missing.render(missing.panels[0]!.options.view(), 80).join('\n')
    expect(initialRender).toContain('Agent teamwork off for the next session')
    expect(initialRender).not.toContain('Disable agent teamwork?')
    expect(await missing.panels[0]!.options.action!({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] }, eventContext())).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Agent teamwork on for the next session' },
    })
    expect(missing.getPendingTeam()).toBe(true)
    expect(missing.render(missing.panels[0]!.options.view(), 80).join('\n')).toContain('Agent teamwork on for the next session')
    // Switching to an active Session automatically retires the sessionless panel.
    missing.select(true)
    expect(missing.panels[0]!.closed).toBe(true)

    // Sessionless focus guard, irrelevant action, synchronous close, and missing startupTeam gate
    missing.select(false)
    const focusSpy = vi.spyOn(missing.ctx.mayflyOverlays, 'focus').mockReturnValueOnce(true)
    await missing.run('team')
    expect(missing.panels).toHaveLength(1)
    focusSpy.mockRestore()
    await missing.run('team')
    expect(await missing.panels[1]!.options.action!({ kind: 'completion-dismiss', controlId: TEAM_LIST_ID, pagePath: [] }, eventContext())).toEqual({ kind: 'completed' })
    ;(missing.options as { startupTeam: { set(enabled: boolean): void } }).startupTeam.set(true)
    expect(missing.panels[1]!.refresh).toHaveBeenCalled()
    missing.panels[1]!.close()
    delete (missing.options as { startupTeam?: unknown }).startupTeam
    await missing.run('team', 'on')
    expect(missing.options.notice.set).toHaveBeenLastCalledWith('Team mode is unavailable', 'error')
    await missing.run('team')
    expect(await missing.panels[2]!.options.action!({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] }, eventContext())).toEqual({
      kind: 'failed',
      message: 'Team mode is unavailable',
    })
    missing.panels[2]!.close()

    const ro = await opsFixture({ access: 'readonly' })
    await ro.run('team', 'on')
    expect(ro.setEnabled).not.toHaveBeenCalled()
    expect(ro.options.notice.set).toHaveBeenCalledWith('This conversation is read-only', 'error')

    const subView = await opsFixture({ kind: 'subagent' })
    await subView.run('team', 'on')
    expect(subView.setEnabled).not.toHaveBeenCalled()
    expect(subView.options.notice.set).toHaveBeenCalledWith('Team mode can only be configured on a root session', 'error')

    const subProj = await opsFixture()
    subProj.subagent.set({ mode: 'continuable', label: 'worker', seq: 1 })
    await subProj.run('team', 'off')
    expect(subProj.setEnabled).not.toHaveBeenCalled()
    expect(subProj.options.notice.set).toHaveBeenCalledWith('Team mode can only be configured on a root session', 'error')

    const subOrigin = await opsFixture({ origin: 'subagent' })
    await subOrigin.run('team', 'on')
    expect(subOrigin.setEnabled).not.toHaveBeenCalled()
    expect(subOrigin.options.notice.set).toHaveBeenCalledWith('Team mode can only be configured on a root session', 'error')
  })

  it('toggles /team on and /team off with idempotent checks and Web-parity disable confirmation', async () => {
    const f = await opsFixture()
    await f.run('team', 'off')
    expect(f.setEnabled).not.toHaveBeenCalled()
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork is already off', 'info')

    await f.run('team', 'on')
    expect(f.setEnabled).toHaveBeenCalledWith(f.options.hosts.current()!.ref.sessionId, true, expect.any(AbortSignal))
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork enabled', 'success')

    f.agentTeam.set({ enabled: true, tasks: [] })
    await f.run('team', 'on')
    expect(f.setEnabled).toHaveBeenCalledTimes(1)
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork is already on', 'info')

    // lastUsed == null -> disables directly without confirmation
    await f.run('team', 'off')
    expect(f.setEnabled).toHaveBeenCalledTimes(2)
    expect(f.setEnabled).toHaveBeenLastCalledWith(f.options.hosts.current()!.ref.sessionId, false, expect.any(AbortSignal))
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Agent teamwork disabled', 'success')

    // lastUsed != null -> requires MayflyConfirmation with exact Web copy
    f.modelSelection.set({ next: { provider: 'deepseek', model: 'chat' }, lastUsed: { provider: 'deepseek', model: 'chat' } })
    const cancelFlow = f.run('team', 'off')
    await tick()
    expect(f.panels).toHaveLength(1)
    expect(f.panels[0]!.options.id).toBe('mayfly.team.confirm')
    const confirmJson = JSON.stringify(f.panels[0]!.options.view())
    expect(confirmJson).toContain('Disable agent teamwork?')
    expect(confirmJson).toContain('Disabling agent teamwork during a conversation stops the use of shared task tools and team coordination instructions.')
    expect(await f.act({ kind: 'activate', actionId: 'unrelated', controlId: 'actions', pagePath: [] })).toEqual({ kind: 'completed' })
    expect(await f.act({ kind: 'activate', actionId: DECISION_NO, controlId: 'team-confirm-actions', pagePath: [] })).toEqual({ kind: 'completed', dismiss: true })
    await cancelFlow
    expect(f.setEnabled).toHaveBeenCalledTimes(2)

    const okFlow = f.run('team', 'off')
    await tick()
    expect(await f.act({ kind: 'activate', actionId: DECISION_YES, controlId: 'team-confirm-actions', pagePath: [] })).toEqual({ kind: 'completed', dismiss: true })
    await okFlow
    expect(f.setEnabled).toHaveBeenCalledTimes(3)
    expect(f.setEnabled).toHaveBeenLastCalledWith(f.options.hosts.current()!.ref.sessionId, false, expect.any(AbortSignal))

    // Confirm panel closed immediately during open -> resolves false safely; also close open overlay during open
    f.closeDuringOpen()
    await f.run('team', 'off')
    expect(f.setEnabled).toHaveBeenCalledTimes(3)
    await f.run('team')
    expect(f.panels.at(-1)!.closed).toBe(true)
  })

  it('opens `/team` overlay, navigates wide/narrow details, toggles team mode, and handles RPC failures', async () => {
    const f = await opsFixture()
    f.agentTeam.set({
      enabled: false,
      tasks: [
        task({ id: 't1' as TeamTaskId, subject: 'Assigned', ownerId: SessionId('child-1'), ownerName: 'Alpha' }),
        task({ id: 't2' as TeamTaskId, subject: 'Unassigned' }),
        task({ id: 't3' as TeamTaskId, subject: 'External', ownerId: SessionId('ext-1'), ownerName: 'Ext' }),
        task({ id: 't4' as TeamTaskId, subject: 'Lead task', ownerId: SessionId('session'), ownerName: 'Lead' }),
      ],
    })
    f.subagentCatalog.set([
      { id: 'child-1', mode: 'continuable', name: 'Alpha' },
      { id: 'ext-1', mode: 'external', name: 'Ext' },
    ])
    await f.run('team')
    expect(f.panels).toHaveLength(1)
    const panel = f.panels[0]!
    expect(panel.options.id).toBe('mayfly.team')
    expect(panel.options.isCurrent()).toBe(true)
    expect(JSON.stringify(panel.options.view())).toContain('Assigned')

    // Focus change updates detail; duplicate or non-list ignored
    f.observe('task:t2')
    expect(panel.refresh).toHaveBeenCalledTimes(1)
    f.observe('task:t2')
    f.observe('task:t2', 'other-list')
    expect(panel.refresh).toHaveBeenCalledTimes(1)

    // Narrow list opens detail mode, resets detailMode when items disappear, and back() exits detail mode
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_LIST_NARROW_ID, selectedIds: ['task:t2'], pagePath: [] })).toEqual({ kind: 'completed' })
    expect(JSON.stringify(panel.options.view())).toContain('"escapeLabel":"back"')
    expect(panel.options.back!()).toBe(true)
    expect(panel.options.back!()).toBe(false)
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_LIST_NARROW_ID, selectedIds: ['task:t2'], pagePath: [] })).toEqual({ kind: 'completed' })
    f.subagentCatalog.set([])
    f.agentTeam.set({ enabled: false, tasks: [] })
    expect(JSON.stringify(panel.options.view())).toContain('"escapeLabel":"close"')

    // Empty / unrelated actions
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: [], pagePath: [] })).toEqual({ kind: 'completed' })
    expect(await f.act({ kind: 'activate', actionId: 'other', controlId: 'actions', pagePath: [] })).toEqual({ kind: 'completed' })

    // Unassigned task fails cleanly (both via selection-accept and TEAM_OPEN_ACTION with no row)
    f.agentTeam.set({ enabled: false, tasks: [task({ id: 't2' as TeamTaskId, subject: 'Unassigned' })] })
    expect(await f.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: ['task:t2'], pagePath: [] })).toEqual({ kind: 'failed', message: 'No owner yet' })
    expect(await f.act({ kind: 'activate', actionId: TEAM_OPEN_ACTION, controlId: 'actions', pagePath: [] })).toEqual({ kind: 'failed', message: 'No owner yet' })
    f.agentTeam.set({ enabled: false, tasks: [] })
    expect(await f.act({ kind: 'activate', actionId: TEAM_OPEN_ACTION, controlId: 'actions', pagePath: [] })).toEqual({ kind: 'failed', message: 'No owner yet' })

    // Toggle team mode inside overlay (false -> true, then error, then true -> false)
    expect(await f.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] })).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Agent teamwork enabled' },
    })
    f.agentTeam.set({ enabled: true, tasks: [] })
    f.setEnabled.mockResolvedValueOnce(bad('denied') as never)
    expect(await f.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] })).toEqual({ kind: 'failed', message: 'denied' })
    expect(await f.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] })).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Agent teamwork disabled' },
    })
    f.subagent.set({ mode: 'continuable', label: 'worker', seq: 1 })
    expect(await f.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] })).toEqual({
      kind: 'failed',
      message: 'Team mode can only be configured on a root session',
    })

    // Aborted owner signal is cancelled; stale projection callback & observe after reconnect are ignored
    const abortedAction = new AbortController()
    abortedAction.abort()
    expect(await f.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] }, -1, abortedAction.signal)).toEqual({ kind: 'cancelled' })

    const staleListener = [...f.agentTeam.listeners].at(-1)!
    const refreshCallsBeforeReconnect = panel.refresh.mock.calls.length
    f.reconnect()
    staleListener()
    f.observe('task:t1')
    expect(panel.refresh.mock.calls.length).toBe(refreshCallsBeforeReconnect)
    expect(panel.options.isCurrent()).toBe(false)

    // Reopen fresh panel to verify close cleans up overlay listeners and leaves only view listeners until stop()
    f.subagent.set(null)
    await f.run('team')
    const panel2 = f.panels.at(-1)!
    f.agentTeam.set({ enabled: false, tasks: [] })
    for (const listener of f.catalogListeners) listener()
    expect(panel2.refresh).toHaveBeenCalled()
    panel2.close()
    expect(f.agentTeam.listeners.size).toBe(1)
    expect(f.subagentCatalog.listeners.size).toBe(1)
    expect(f.subagent.listeners.size).toBe(0)
    expect(f.modelSelection.listeners.size).toBe(0)
    expect(f.catalogListeners.size).toBe(1)
    f.stop()
    expect(f.agentTeam.listeners.size).toBe(0)
    expect(f.subagentCatalog.listeners.size).toBe(0)
    expect(f.catalogListeners.size).toBe(0)
  })

  it('opens owner subagent conversations through the shared side-view slot and handles external/unknown/primary owners', async () => {
    const f = await opsFixture()
    f.agentTeam.set({
      enabled: true,
      tasks: [
        task({ id: 't1' as TeamTaskId, ownerId: SessionId('child-1'), ownerName: 'Alpha' }),
        task({ id: 't2' as TeamTaskId, ownerId: SessionId('cold-1'), ownerName: 'Cold' }),
        task({ id: 't3' as TeamTaskId, ownerId: SessionId('ext-1'), ownerName: 'Ext' }),
        task({ id: 't4' as TeamTaskId, ownerId: SessionId('session'), ownerName: 'Lead' }),
        task({ id: 't5' as TeamTaskId, ownerId: SessionId('missing-1'), ownerName: 'Missing' }),
      ],
    })
    f.subagentCatalog.set([{ id: 'ext-1', mode: 'external', name: 'Ext' }])

    // From bottom Team view seam:
    const viewPane = f.pane('mayfly.view.team')!
    const viewAct = (selectedId: string) => viewPane.definition.onEvent!.action!(
      { kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: [selectedId], pagePath: [] },
      eventContext(),
    )

    // External subagent refused
    expect(await viewAct('task:t3')).toEqual({ kind: 'failed', message: 'External subagents have no local conversation' })
    // Lead self-owner returns to primary
    expect(await viewAct('task:t4')).toEqual({ kind: 'completed' })
    expect(f.showPrimary).toHaveBeenCalledOnce()
    // Missing address refreshes projections and still reports unavailable
    expect(await viewAct('task:t5')).toEqual({ kind: 'failed', message: 'Owner subagent conversation is unavailable' })
    expect(f.refreshProjections).toHaveBeenCalledWith(SessionId('session'))
    // Continuable live child opens interactive
    expect(await viewAct('task:t1')).toEqual({ kind: 'completed' })
    expect(f.present).toHaveBeenLastCalledWith(
      { host: f.client.key, sessionId: SessionId('child-1') },
      { sessionId: SessionId('child-1') },
      expect.objectContaining({ kind: 'subagent', access: 'interactive', label: 'Alpha Worker', cwd: '/repo/alpha' }),
    )
    // One-shot child opens readonly
    expect(await viewAct('task:t2')).toEqual({ kind: 'completed' })
    expect(f.present).toHaveBeenLastCalledWith(
      { host: f.client.key, sessionId: SessionId('cold-1') },
      { sessionId: SessionId('child-1') },
      expect.objectContaining({ kind: 'subagent', access: 'readonly', label: 'Cold Worker', cwd: '/repo/cold' }),
    )

    // Opening from `/team` overlay using `o` action closes overlay and opens owner
    await f.run('team')
    expect(await f.act({
      kind: 'activate',
      actionId: TEAM_OPEN_ACTION,
      controlId: 'actions',
      pagePath: [],
      inputs: { actionId: TEAM_OPEN_ACTION, draftRevision: 1, source: [], forms: [], selections: [{ pagePath: [], controlId: TEAM_LIST_ID, selectedIds: ['task:t1'] }] },
    })).toEqual({ kind: 'completed' })
    expect(f.panels[0]!.closed).toBe(true)

    // Opening `/team` via `o` from bottom view
    await viewPane.definition.onEvent!.action!(
      { kind: 'activate', actionId: TEAM_VIEW_OPEN_ACTION, controlId: 'actions', pagePath: [] },
      eventContext(),
    )
    expect(f.panels).toHaveLength(2)
  })

  it('fences stale-generation/aborted/disposed RPC results and handles missing sessions service', async () => {
    const noSessions = await opsFixture({ withSessions: false })
    noSessions.agentTeam.set({ enabled: true, tasks: [task({ id: 't1' as TeamTaskId, ownerId: SessionId('child-1') })] })
    await noSessions.run('team')
    expect(await noSessions.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: ['task:t1'], pagePath: [] }))
      .toEqual({ kind: 'failed', message: 'Owner subagent conversation is unavailable' })

    const f = await opsFixture()
    const pending = Promise.withResolvers<{ ok: true, value: undefined }>()
    f.setEnabled.mockReturnValueOnce(pending.promise)
    const cmd = f.run('team', 'on')
    f.stop()
    pending.resolve(good(undefined))
    await cmd
    expect(f.options.notice.set).not.toHaveBeenCalled()

    const aborted = new AbortController()
    aborted.abort()
    await f.run('team', 'on', aborted.signal)
    expect(f.panels).toHaveLength(0)

    const f2 = await opsFixture()
    f2.setEnabled.mockRejectedValueOnce(new Error('network down'))
    await f2.run('team', 'on')
    expect(f2.options.notice.set).toHaveBeenCalledWith('network down', 'error')

    // Late rejection during owner listSessions after reconnect, plus aborted / detached / resumable-without-meta cases
    const f3 = await opsFixture()
    const listGate = Promise.withResolvers<never>()
    f3.listSessions.mockReturnValueOnce(listGate.promise)
    f3.agentTeam.set({
      enabled: true,
      tasks: [
        task({ id: 't1' as TeamTaskId, ownerId: SessionId('child-1') }),
        task({ id: 't2' as TeamTaskId, ownerId: SessionId('resumable-1') }),
      ],
    })
    await f3.run('team')
    const opening = f3.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: ['task:t1'], pagePath: [] })
    f3.reconnect()
    listGate.reject(new Error('stale'))
    expect(await opening).toEqual({ kind: 'cancelled' })

    // Resolving 'unknown' -> 'continuable' via refreshProjections with non-live child and no catalog metadata
    f3.addresses.set('resumable-1', { parentSessionId: SessionId('session'), childSessionId: SessionId('resumable-1'), mode: 'unknown' })
    f3.refreshProjections.mockImplementationOnce(async () => {
      f3.addresses.set('resumable-1', { parentSessionId: SessionId('session'), childSessionId: SessionId('resumable-1'), mode: 'continuable' })
    })
    await f3.run('team')
    expect(await f3.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: ['task:t2'], pagePath: [] })).toEqual({ kind: 'completed' })
    expect(f3.present).toHaveBeenLastCalledWith(
      { host: f3.client.key, sessionId: SessionId('resumable-1') },
      { sessionId: SessionId('child-1') },
      { kind: 'subagent', access: 'resumable', address: { parentSessionId: SessionId('session'), childSessionId: SessionId('resumable-1'), mode: 'continuable' } },
    )

    // Refresh projections aborted before completion -> cancelled
    const refreshGate = Promise.withResolvers<void>()
    f3.addresses.set('resumable-1', { parentSessionId: SessionId('session'), childSessionId: SessionId('resumable-1'), mode: 'unknown' })
    f3.refreshProjections.mockReturnValueOnce(refreshGate.promise)
    await f3.run('team')
    const pendingRefresh = f3.act({ kind: 'selection-accept', controlId: TEAM_LIST_ID, selectedIds: ['task:t2'], pagePath: [] })
    f3.reconnect()
    refreshGate.resolve()
    expect(await pendingRefresh).toEqual({ kind: 'cancelled' })

    // Overlay TEAM_TOGGLE_ACTION late resolution after dispose -> cancelled
    await f3.run('team')
    const toggleGate = Promise.withResolvers<{ ok: true, value: undefined }>()
    f3.setEnabled.mockReturnValueOnce(toggleGate.promise)
    const toggling = f3.act({ kind: 'activate', actionId: TEAM_TOGGLE_ACTION, controlId: 'actions', pagePath: [] })
    f3.stop()
    toggleGate.resolve(good(undefined))
    expect(await toggling).toEqual({ kind: 'cancelled' })

    // Detached client / deselected view seam guards
    const f4 = await opsFixture()
    const viewPane = f4.pane('mayfly.view.team')!
    f4.agentTeam.set({ enabled: true, tasks: [task({ id: 't1' as TeamTaskId, ownerId: SessionId('child-1') })] })
    // Client absent from hosts.list() while hosts.current() still references it -> sessionOperation returns undefined
    vi.spyOn(f4.options.hosts, 'list').mockReturnValue([])
    await f4.run('team', 'on')
    await f4.run('team')
    expect(await viewPane.definition.onEvent!.action!(
      { kind: 'selection-accept', controlId: TEAM_VIEW_LIST_ID, selectedIds: ['task:t1'], pagePath: [] },
      eventContext(),
    )).toEqual({ kind: 'cancelled' })
    f4.silentlyDeselect()
    await viewPane.definition.onEvent!.action!(
      { kind: 'activate', actionId: TEAM_VIEW_OPEN_ACTION, controlId: 'actions', pagePath: [] },
      eventContext(),
    )
    expect(f4.panels).toHaveLength(0)
  })
})
