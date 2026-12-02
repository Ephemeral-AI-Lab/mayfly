/** The Agents view: members from the parent's facts and child states, its panel, and the owner of its one poll. @module */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamProjection, TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MayflyUiActionEvent, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import type { MayflySubagentTreeEntry } from '../../src/hosts/host-contract.ts'
import { mountAgentsView, type AgentsViewSeam } from '../../src/app/operations/agents-view.ts'
import {
  agentMembers,
  agentsActive,
  agentsLive,
  agentsPanel,
  agentsSummary,
  AGENTS_DONE_LINGER_MS,
  AGENTS_VIEW_INTERRUPT_ID,
  AGENTS_VIEW_LIST_ID,
  AGENTS_VIEW_STOP_ID,
  AGENTS_VIEW_TEAM_ID,
  type AgentMember,
} from '../../src/app/panels/agents.ts'
import { interpolateLocaleMessage as t } from '../../src/frontend/locale.ts'
import type { SpawnedChildren } from '../../src/transcript/tool-calls.ts'
import { projection } from './approval-feature-fixture.ts'
import { taskFixture, tick } from './task-feature-fixture.ts'

const teamTask = (overrides: Partial<TeamTaskView> = {}): TeamTaskView => ({
  id: 't1' as TeamTaskId,
  revision: 1,
  subject: 'Audit core boundary',
  description: 'Verify core boundary',
  status: 'pending',
  blockedBy: [],
  writeScopes: [],
  ready: true,
  writeScopeWarnings: [],
  ...overrides,
})

const NOW = 100_000
const PROGRESS = { chars: 8_000, initialChars: 400, startedAt: NOW - 2_000, updatedAt: NOW }
const call = (callId: string, description: string | undefined, result?: { readonly text?: string, readonly isError?: boolean, readonly endedAt?: number }) => ({
  seq: 1, turn: 1, step: 1, callId, name: 'subagent', startedAt: NOW - 41_000,
  arguments: JSON.stringify(description === undefined ? { prompt: 'p' } : { description, prompt: 'p' }),
  ...result === undefined ? {} : { result: { text: 'started', isError: false, endedAt: NOW - 40_900, ...result } },
})
const child = (id: string, extra: Partial<Extract<MayflySubagentTreeEntry, { readonly kind: 'child' }>> = {}): MayflySubagentTreeEntry => ({
  kind: 'child', id: id as never, parentId: 'session' as never, depth: 1, activity: 'running', hasChildren: false, mode: 'continuable', ...extra,
} as MayflySubagentTreeEntry)
const known = (states: Record<string, NonNullable<ReturnType<SpawnedChildren['byId']['get']>> | undefined>): SpawnedChildren => ({
  byCall: new Map(Object.keys(states).map(callId => [callId, `child-${callId}`])),
  byId: new Map(Object.entries(states).flatMap(([callId, state]) => state === undefined ? [] : [[`child-${callId}`, state]])),
})
const member = (extra: Partial<AgentMember> = {}): AgentMember => ({ callId: 'a', childId: 'child-a', label: 'Explore', state: 'running', startedAt: NOW - 41_000, ...extra })

describe('agent members', () => {
  it('reads a spawn as its child does, its failed call as failed, and an unknown child as its call', () => {
    const calls = [
      call('pending', 'Pending'),
      call('refused', 'Refused', { isError: true, endedAt: 5 }),
      call('working', 'Working', {}),
      call('done', 'Done', {}),
      call('broke', 'Broke', {}),
      call('halted', 'Halted', {}),
      call('endless', 'Endless', {}),
      call('nameless', undefined, {}),
      call('unstated', 'Unstated', {}),
    ]
    const children = known({
      pending: { state: 'running' }, working: { state: 'running' },
      done: { state: 'settled', failed: false, endedAt: 77 }, broke: { state: 'settled', failed: true, endedAt: 78 },
      halted: { state: 'settled', failed: false, stopped: true, endedAt: 79 }, endless: { state: 'settled', failed: false }, unstated: undefined,
    })
    const members = agentMembers(calls, children)
    expect(members.map(each => [each.callId, each.state, each.endedAt])).toEqual([
      ['pending', 'running', undefined], ['refused', 'failed', 5], ['working', 'running', undefined], ['done', 'completed', 77], ['broke', 'failed', 78],
      ['halted', 'stopped', 79], ['endless', 'completed', NOW - 40_900], ['nameless', 'completed', NOW - 40_900], ['unstated', 'completed', NOW - 40_900],
    ])
    expect(members[0]).toMatchObject({ childId: 'child-pending', label: 'Pending' })
    expect(members[1]).not.toHaveProperty('childId')
    expect(members[7]!.label).toBe('subagent')
  })

  it('takes the label field of a fork, and needs no child states at all', () => {
    const fork = { ...call('fork', undefined, {}), arguments: JSON.stringify({ label: 'Forked' }) }
    expect(agentMembers([fork], undefined)[0]).toMatchObject({ label: 'Forked', state: 'completed' })
    expect(agentsLive(agentMembers([fork], undefined))).toBe(false)
    expect(agentsLive(agentMembers([call('p', 'P')], undefined))).toBe(true)
  })
})

describe('the Agents item and panel', () => {
  const none = (): undefined => undefined
  const text = (value: unknown): string => JSON.stringify(value)

  it('counts settled over all, marks a failure once all settled, and is absent with no members', () => {
    expect(agentsSummary([], t)).toBeNull()
    expect(text(agentsSummary([member(), member({ state: 'completed' }), member({ state: 'failed' })], t))).toMatch(/●.*agents.*2\/3/u)
    expect(text(agentsSummary([member({ state: 'completed' }), member({ state: 'failed' })], t))).toMatch(/✕.*2\/2/u)
    expect(text(agentsSummary([member({ state: 'completed' }), member({ state: 'stopped' })], t))).toMatch(/✓.*2\/2/u)
  })

  it('lists live members first and says what each does, leaving figures out until they are there', () => {
    expect(agentsPanel([], [], none, NOW, t)).toBeNull()
    const members = [
      member({ callId: 'd', childId: 'd', label: 'Done', state: 'completed', endedAt: NOW - 1_000 }),
      member({ callId: 'l', childId: 'l', label: 'Live' }),
      member({ callId: 'f', childId: 'f', label: 'Failed', state: 'failed', endedAt: NOW - 1_000 }),
      member({ callId: 's', childId: 's', label: 'Stopped', state: 'stopped', endedAt: NOW - 1_000 }),
      member({ callId: 'w', childId: 'w', label: 'Writer' }),
      member({ callId: 'u', childId: 'u', label: 'User' }),
      { callId: 'n', label: 'Unnamed', state: 'running' as const, startedAt: NOW - 41_000 },
    ]
    const tree = [
      child('l', { inputTokens: 49_152, outputTokens: 6_400, outputProgress: PROGRESS, liveChars: 400 }),
      child('w', { streamPhase: 'composing', inputTokens: 0, outputTokens: 0 }),
      child('u', { currentTool: 'bash' }),
      { kind: 'diagnostic', id: 'bad' as never, parentId: 'session' as never, depth: 1, reason: 'corrupt' },
    ] as readonly MayflySubagentTreeEntry[]
    const node = agentsPanel(members, tree, none, NOW, t) as unknown as { children: { node?: { kind: string, items: readonly Record<string, unknown>[] }, kind?: string, items?: readonly Record<string, unknown>[] }[] }
    const list = node.children.map(each => each.node ?? each).find(each => each.kind === 'list')!
    const items = list.items!.filter(item => item['gap'] !== true)
    expect(items.map(item => item['label'])).toEqual(['Live', 'Writer', 'User', 'Unnamed', 'Done', 'Failed', 'Stopped'])
    const activity = (id: string) => text((items.find(item => item['id'] === id)!['cells'] as readonly unknown[])[1])
    expect(activity('l')).toContain('Thinking…')
    expect(activity('w')).toContain('Writing…')
    expect(activity('u')).toContain('Using bash')
    expect(activity('d')).toContain('"spans":[]')
    expect(activity('f')).toContain('failed')
    expect(activity('s')).toContain('stopped')
    const right = (id: string) => text(items.find(item => item['id'] === id)!['right'])
    expect(right('l')).toContain('↑48k  ↓6.3k  ')
    expect(right('l')).toContain('tok/s')
    expect(right('l')).toContain('41s')
    expect(right('w')).toContain('"41s"')
    expect(right('d')).toContain('40s')
    expect(items.find(item => item['id'] === 'n')!['disabled']).toBe(true)
    expect(items.find(item => item['id'] === 'l')).not.toHaveProperty('disabled')
  })

  it('names the reason a row cannot stop or interrupt', () => {
    const node = agentsPanel([member(), member({ callId: 'done', childId: 'done', state: 'completed', endedAt: NOW })], [], (_entry, m) => m.state === 'running' ? undefined : 'Not live', NOW, t)
    expect(text(node)).toContain(`"unavailableActions":{"${AGENTS_VIEW_INTERRUPT_ID}":"Not running; there is nothing to interrupt","${AGENTS_VIEW_STOP_ID}":"Not live"}`)
    expect(text(node)).toContain(`"id":"${AGENTS_VIEW_INTERRUPT_ID}","key":"i"`)
  })

  it('keeps an agents-only summary pill and prioritizes shared Team tasks by status above subagents', () => {
    expect(agentsSummary([], t, { enabled: true, tasks: [] })).toBeNull()
    expect(agentsPanel([], [], none, NOW, t, { enabled: true, tasks: [] })).toBeNull()

    const warnSummary = agentsSummary([], t, { enabled: true, tasks: [], failure: 'corrupt' })
    expect(text(warnSummary)).toContain('⚠')
    expect(text(warnSummary)).toContain('agents')
    expect(text(warnSummary)).not.toContain('team')
    expect(text(warnSummary)).not.toContain('tasks')
    expect(text(warnSummary)).not.toContain('0/0')
    const failPanel = agentsPanel([], [], none, NOW, t, { enabled: true, tasks: [], failure: 'corrupt' })
    expect(text(failPanel)).toContain('Team state failed to load: corrupt')
    expect(text(failPanel)).toContain(AGENTS_VIEW_TEAM_ID)

    const idleTasksOnly = agentsSummary([], t, { enabled: true, tasks: [teamTask()] })
    expect(text(idleTasksOnly)).toContain('○')
    expect(text(idleTasksOnly)).toContain('agents')
    expect(text(idleTasksOnly)).not.toContain('tasks')
    expect(text(idleTasksOnly)).not.toContain('0/0')
    expect(text(idleTasksOnly)).not.toContain('0/1')

    const activeTasksOnly = agentsSummary([], t, { enabled: true, tasks: [teamTask({ status: 'in_progress' })] })
    expect(text(activeTasksOnly)).toContain('●')
    expect(text(activeTasksOnly)).toContain('agents')
    expect(text(activeTasksOnly)).not.toContain('tasks')

    const doneTasksOnly = agentsSummary([], t, { enabled: true, tasks: [teamTask({ status: 'completed' })] })
    expect(text(doneTasksOnly)).toContain('✓')
    expect(text(doneTasksOnly)).toContain('agents')
    expect(text(doneTasksOnly)).not.toContain('tasks')
    expect(text(doneTasksOnly)).not.toContain('1/1')

    const team: TeamProjection = {
      enabled: true,
      tasks: [
        teamTask({ id: 't-done-1' as TeamTaskId, subject: 'Done first', status: 'completed' }),
        teamTask({ id: 't-blocked-1' as TeamTaskId, subject: 'Verify layers', status: 'pending', ready: false, blockedBy: ['t-run-1' as TeamTaskId], writeScopeWarnings: ['overlap'] }),
        teamTask({ id: 't-ready-1' as TeamTaskId, subject: 'Ready first', status: 'pending', ready: true }),
        teamTask({ id: 't-run-1' as TeamTaskId, subject: 'Scan boundaries', status: 'in_progress', ownerId: SessionId('child-a'), ownerName: 'alpha' }),
        teamTask({ id: 't-done-2' as TeamTaskId, subject: 'Done second', status: 'completed' }),
        teamTask({ id: 't-blocked-2' as TeamTaskId, subject: 'Blocked by flag', status: 'pending', ready: false }),
        teamTask({ id: 't-ready-2' as TeamTaskId, subject: 'Ready second', status: 'pending', ready: true }),
        teamTask({ id: 't-run-2' as TeamTaskId, subject: 'Implement fix', status: 'in_progress', ownerId: SessionId('child-b'), ownerName: 'beta' }),
      ],
    }
    const combinedSummary = agentsSummary([member(), member({ callId: 'b', childId: 'child-b', state: 'completed', endedAt: NOW })], t, team)
    expect(text(combinedSummary)).toContain('⚠')
    expect(text(combinedSummary)).toContain('agents ')
    expect(text(combinedSummary)).toContain('1/2')
    expect(text(combinedSummary)).not.toContain('tasks')
    expect(text(combinedSummary)).not.toContain('2/8')

    const activeSummary = agentsSummary([member({ state: 'completed' })], t, { enabled: true, tasks: [teamTask({ status: 'in_progress' })] })
    expect(text(activeSummary)).toContain('●')
    expect(text(activeSummary)).toContain('agents ')
    expect(text(activeSummary)).toContain('1/1')
    expect(text(activeSummary)).not.toContain('tasks')

    const pendingWithSettledSummary = agentsSummary([member({ state: 'completed' })], t, { enabled: true, tasks: [teamTask({ status: 'pending' })] })
    expect(text(pendingWithSettledSummary)).toContain('○')
    expect(text(pendingWithSettledSummary)).toContain('agents ')
    expect(text(pendingWithSettledSummary)).toContain('1/1')

    const node = agentsPanel(
      [member({ callId: 'done', childId: 'child-done', label: 'Done worker', state: 'completed', endedAt: NOW }), member({ callId: 'a', childId: 'child-a', label: 'Live worker' })],
      [],
      none,
      NOW,
      t,
      team,
    ) as unknown as { children: { node?: { kind: string, items: readonly Record<string, unknown>[], maxRows?: number }, kind?: string, items?: readonly Record<string, unknown>[], maxRows?: number }[] }
    const list = node.children.map(each => each.node ?? each).find(each => each.kind === 'list')!
    expect(list.maxRows).toBe(7)
    const items = list.items!.filter(item => item['gap'] !== true)
    expect(items.map(item => [item['group'], item['id']])).toEqual([
      ['Tasks', 'task:t-run-1'],
      ['Tasks', 'task:t-run-2'],
      ['Tasks', 'task:t-ready-1'],
      ['Tasks', 'task:t-ready-2'],
      ['Tasks', 'task:t-blocked-1'],
      ['Tasks', 'task:t-blocked-2'],
      ['Tasks', 'task:t-done-1'],
      ['Tasks', 'task:t-done-2'],
      ['Subagents', 'child-a'],
      ['Subagents', 'child-done'],
    ])
    expect(text(items[0])).toContain('@alpha')
    expect(text(items[4])).toContain('unassigned')
    expect(text(items[4])).toContain('[blocked] [scope conflict]')
    expect(text(items[0])).toContain(`"${AGENTS_VIEW_INTERRUPT_ID}":"Select a subagent first"`)
    expect(text(node)).toContain(AGENTS_VIEW_TEAM_ID)
  })
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const stop of cleanups.splice(0).reverse()) await stop(); vi.useRealTimers(); vi.restoreAllMocks() })

async function fixture(selected = true) {
  const f = await taskFixture(selected)
  const agentTeam = projection<TeamProjection | undefined>(undefined)
  Object.assign(f.state, { agentTeam })
  const views = { isEntered: false, active: undefined as string | undefined, listeners: new Set<() => void>(), subscribe(listener: () => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } } }
  const leaveViews = vi.fn()
  Object.assign(f.options, { screen: { views, leaveViews } })
  const childListeners = new Set<() => void>()
  let children: SpawnedChildren | undefined
  const seam = {
    tree: vi.fn(async (_signal: AbortSignal): Promise<readonly MayflySubagentTreeEntry[] | undefined> => [child('child-a', { outputTokens: 2_000 })]),
    interrupt: vi.fn(async (_id: string, _signal: AbortSignal) => ({ kind: 'completed' as const })),
    stop: vi.fn(async (_id: string, _signal: AbortSignal) => ({ kind: 'completed' as const })),
    open: vi.fn(async (_id: string, _signal: AbortSignal) => ({ kind: 'completed' as const })),
    openTeam: vi.fn(async (_signal: AbortSignal) => {}),
    blocked: vi.fn((reason: string) => `blocked: ${reason}`),
    children: () => children,
    subscribeChildren: (listener: () => void) => { childListeners.add(listener); return () => { childListeners.delete(listener) } },
  } satisfies AgentsViewSeam
  const stop = mountAgentsView(f.options, seam)
  cleanups.push(async () => { stop(); await f.dispose() })
  const pane = () => f.pane('mayfly.view.agents')
  const spawn = (next: readonly unknown[]) => { f.state.mayflyConversationFacts.set({ agentCalls: next }) }
  const enter = async (value = true, active = 'mayfly.view.agents') => { views.isEntered = value; views.active = value ? active : undefined; for (const listener of views.listeners) listener(); await tick() }
  const act = async (event: MayflyUiActionEvent, signal = new AbortController().signal) => await (f.registration.mock.calls[0]![0].onEvent!.action as (event: MayflyUiActionEvent, context: MayflyUiEventContext) => Promise<unknown>)(event, { signal } as MayflyUiEventContext)
  return { ...f, agentTeam, views, leaveViews, seam, stop, pane, spawn, enter, act, childListeners,
    setChildren: (next: SpawnedChildren | undefined) => { children = next; for (const listener of childListeners) listener() } }
}
const interruptEvent = (id?: string): MayflyUiActionEvent => ({ kind: 'activate', controlId: 'agents-view-actions', actionId: AGENTS_VIEW_INTERRUPT_ID, pagePath: [], ...id === undefined ? {} : { inputs: { actionId: AGENTS_VIEW_INTERRUPT_ID, draftRevision: 0, forms: [], selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID, selectedIds: [id] }] } } } as unknown as MayflyUiActionEvent)
const stopEvent = (id?: string): MayflyUiActionEvent => ({ kind: 'activate', controlId: 'agents-view-actions', actionId: AGENTS_VIEW_STOP_ID, pagePath: [], ...id === undefined ? {} : { inputs: { actionId: AGENTS_VIEW_STOP_ID, draftRevision: 0, forms: [], selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID, selectedIds: [id] }] } } } as unknown as MayflyUiActionEvent)
const accept = (controlId: string, selectedIds: readonly string[]): MayflyUiActionEvent => ({ kind: 'selection-accept', pagePath: [], controlId, selectedIds } as unknown as MayflyUiActionEvent)

describe('the Agents view owner', () => {
  it('registers first among the views and follows the facts and children with no read of the tree', async () => {
    const f = await fixture()
    expect(f.registration.mock.calls[0]![0]).toMatchObject({ id: 'mayfly.view.agents', placement: 'views', priority: 11 })
    expect(f.pane()?.summary).toBeNull()
    expect(agentsActive([], undefined)).toBe(false)
    expect(agentsActive([member({ state: 'completed' })], { enabled: true, tasks: [teamTask({ status: 'completed' })] })).toBe(false)
    expect(agentsActive([member()], undefined)).toBe(true)
    expect(agentsActive([], { enabled: true, tasks: [teamTask({ status: 'pending' })] })).toBe(true)
    expect(agentsActive([], { enabled: true, tasks: [], failure: 'corrupt' })).toBe(true)
    // Already-settled subagents on session resume stay hidden in the bottom status bar.
    f.spawn([call('a', 'Explore', {})])
    expect(f.pane()?.summary).toBeNull()
    expect(f.pane()?.node).toBeNull()
    f.setChildren(known({ a: { state: 'running' } }))
    expect(JSON.stringify(f.pane()?.summary)).toContain('0/1')
    expect(f.seam.tree).not.toHaveBeenCalled()
    f.state.mayflyConversationFacts.set(undefined)
    expect(f.pane()?.summary).toBeNull()
  })

  it('lingers settled agents and team tasks for 5 seconds, cancels linger on new activity, and fences timers on reconnect/dispose', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const f = await fixture()
    f.spawn([call('a', 'Explore', {})])
    f.setChildren(known({ a: { state: 'running' } }))
    expect(JSON.stringify(f.pane()?.summary)).toContain('0/1')

    // Transitioning from live -> settled lingers ✓ agents 1/1 for AGENTS_DONE_LINGER_MS, then hides.
    f.setChildren(known({ a: { state: 'settled', failed: false } }))
    expect(JSON.stringify(f.pane()?.summary)).toContain('✓')
    expect(JSON.stringify(f.pane()?.summary)).toContain('1/1')
    expect(f.pane()?.node).not.toBeNull()

    // New activity during linger cancels auto-hide.
    f.agentTeam.set({ enabled: true, tasks: [teamTask({ status: 'in_progress' })] })
    await vi.advanceTimersByTimeAsync(AGENTS_DONE_LINGER_MS)
    expect(JSON.stringify(f.pane()?.summary)).toContain('●')
    expect(JSON.stringify(f.pane()?.summary)).toContain('1/1')

    // Completing the last team task starts a fresh linger and then hides both summary and panel.
    f.agentTeam.set({ enabled: true, tasks: [teamTask({ status: 'completed' })] })
    expect(JSON.stringify(f.pane()?.summary)).toContain('✓')
    expect(JSON.stringify(f.pane()?.summary)).toContain('1/1')
    await vi.advanceTimersByTimeAsync(AGENTS_DONE_LINGER_MS - 1)
    expect(f.pane()?.summary).not.toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(f.pane()?.summary).toBeNull()
    expect(f.pane()?.node).toBeNull()

    // Clearing items during linger resets cleanly, and reconnect/dispose drops pending linger timers.
    f.setChildren(known({ a: { state: 'running' } }))
    f.setChildren(known({ a: { state: 'settled', failed: false } }))
    expect(vi.getTimerCount()).toBe(1)
    f.reconnect()
    expect(vi.getTimerCount()).toBe(0)
    expect(f.pane()?.summary).toBeNull()

    f.spawn([call('a', 'Explore', {})])
    f.setChildren(known({ a: { state: 'running' } }))
    f.setChildren(known({ a: { state: 'settled', failed: false } }))
    expect(vi.getTimerCount()).toBe(1)
    f.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('reads the tree once on entry, and polls at one a second only while it is entered with a live member', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = await fixture()
    f.spawn([call('a', 'Explore', {})])
    await f.enter(true, 'mayfly.view.jobs')
    expect(f.seam.tree).not.toHaveBeenCalled()
    await f.enter()
    expect(f.seam.tree).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
    f.setChildren(known({ a: { state: 'running' } }))
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(2_000)
    expect(f.seam.tree).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(f.pane()?.node)).toContain('↓2k')
    f.setChildren(known({ a: { state: 'settled', failed: false } }))
    expect(vi.getTimerCount()).toBe(0)
    f.setChildren(known({ a: { state: 'running' } }))
    expect(vi.getTimerCount()).toBe(1)
    await f.enter(false)
    expect(vi.getTimerCount()).toBe(0)
    await f.enter()
    expect(vi.getTimerCount()).toBe(1)
    f.stop()
    expect(vi.getTimerCount()).toBe(0)
    expect(f.pane()).toBeUndefined()
  })

  it('reads the tree on a new selection while entered, and keeps one read per generation in flight', async () => {
    const f = await fixture()
    let release!: (value: readonly MayflySubagentTreeEntry[]) => void
    f.seam.tree.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    await f.enter()
    f.setChildren(known({}))
    await f.enter(false)
    await f.enter()
    expect(f.seam.tree).toHaveBeenCalledOnce()
    const stale = f.seam.tree.mock.calls[0]![0]
    f.reconnect()
    expect(stale.aborted).toBe(true)
    expect(f.seam.tree).toHaveBeenCalledTimes(2)
    release([child('child-a', { outputTokens: 9_000 })])
    await tick()
    f.spawn([call('a', 'Explore', {})])
    f.setChildren(known({ a: { state: 'running' } }))
    expect(JSON.stringify(f.pane()?.node)).not.toContain('↓9k')
    f.setConnection('disconnected', true)
    expect(f.seam.tree).toHaveBeenCalledTimes(2)
    f.setConnection('connected', false)
    expect(f.seam.tree).toHaveBeenCalledTimes(3)
  })

  it('keeps the last readable tree when a read fails or finds no Session, and stops following on deselection', async () => {
    const f = await fixture()
    f.spawn([call('a', 'Explore', {})])
    f.setChildren(known({ a: { state: 'running' } }))
    await f.enter()
    await tick()
    expect(JSON.stringify(f.pane()?.node)).toContain('↓2k')
    f.seam.tree.mockRejectedValueOnce(new Error('no tree'))
    await f.enter(false); await f.enter()
    expect(JSON.stringify(f.pane()?.node)).toContain('↓2k')
    f.seam.tree.mockResolvedValueOnce(undefined)
    await f.enter(false); await f.enter()
    expect(JSON.stringify(f.pane()?.node)).toContain('↓2k')
    const listeners = f.state.mayflyConversationFacts.listeners
    expect(listeners.size).toBe(1)
    f.select(false)
    expect(listeners.size).toBe(0)
    expect(f.pane()?.summary).toBeNull()
    await tick()
  })

  it('names why a row cannot stop: the native reason first, then a settled member', async () => {
    const f = await fixture()
    f.spawn([call('a', 'Explore', {}), call('b', 'Settled', {})])
    f.setChildren(known({ a: { state: 'running' }, b: { state: 'settled', failed: false } }))
    f.seam.tree.mockResolvedValue([child('child-a', { stopBlocked: 'not-continuable' }), child('child-b')])
    await f.enter(); await tick()
    expect(JSON.stringify(f.pane()?.node)).toContain('blocked: not-continuable')
    expect(JSON.stringify(f.pane()?.node)).toContain('blocked: not-live')
    f.seam.tree.mockResolvedValue([child('child-a')])
    await f.enter(false); await f.enter()
    expect(JSON.stringify(f.pane()?.node)).not.toContain('blocked: not-continuable')
  })

  it('opens and stops the selected child through the seam, and reads again after a stop', async () => {
    const f = await fixture()
    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, ['child-a']))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.open).toHaveBeenCalledWith('child-a', expect.any(AbortSignal))
    expect(f.leaveViews).toHaveBeenCalledOnce()
    f.seam.open.mockResolvedValueOnce({ kind: 'failed', message: 'unavailable' } as never)
    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, ['child-a']))).resolves.toEqual({ kind: 'failed', message: 'unavailable' })
    expect(f.leaveViews).toHaveBeenCalledOnce()
    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, []))).resolves.toEqual({ kind: 'completed' })
    await expect(f.act(accept('other', ['child-a']))).resolves.toEqual({ kind: 'completed' })
    await expect(f.act({ kind: 'activate', controlId: 'x', actionId: 'other', pagePath: [] } as never)).resolves.toEqual({ kind: 'completed' })
    await expect(f.act(interruptEvent())).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.interrupt).not.toHaveBeenCalled()
    await expect(f.act(interruptEvent('child-a'))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.interrupt).toHaveBeenCalledWith('child-a', expect.any(AbortSignal))
    expect(f.seam.tree).toHaveBeenCalledOnce()
    f.seam.interrupt.mockResolvedValueOnce({ kind: 'failed', message: 'busy' } as never)
    await expect(f.act(interruptEvent('child-a'))).resolves.toEqual({ kind: 'failed', message: 'busy' })
    expect(f.seam.tree).toHaveBeenCalledOnce()
    await expect(f.act(stopEvent())).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.stop).not.toHaveBeenCalled()
    await expect(f.act(stopEvent('child-a'))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.stop).toHaveBeenCalledWith('child-a', expect.any(AbortSignal))
    expect(f.seam.tree).toHaveBeenCalledTimes(2)
    f.seam.stop.mockResolvedValueOnce({ kind: 'failed', message: 'no' } as never)
    await expect(f.act(stopEvent('child-a'))).resolves.toEqual({ kind: 'failed', message: 'no' })
    expect(f.seam.tree).toHaveBeenCalledTimes(2)
    expect(f.seam.open).toHaveBeenCalledTimes(2)
  })

  it('answers cancelled to an aborted caller and after unload, ignores late facts and reads, and disposes once', async () => {
    const f = await fixture()
    const aborted = new AbortController(); aborted.abort()
    await expect(f.act(stopEvent('child-a'), aborted.signal)).resolves.toEqual({ kind: 'cancelled' })
    let release!: (value: readonly MayflySubagentTreeEntry[]) => void
    f.seam.tree.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    await f.enter()
    const signal = f.seam.tree.mock.calls[0]![0]
    const late = [...f.childListeners][0]!
    const panes = f.ctx.mayflyPanes.list().length
    f.stop(); f.stop()
    expect(signal.aborted).toBe(true)
    expect(f.ctx.mayflyPanes.list().length).toBe(panes - 1)
    expect(f.childListeners.size).toBe(0)
    expect(f.views.listeners.size).toBe(0)
    expect(f.state.mayflyConversationFacts.listeners.size).toBe(0)
    late()
    release([])
    await tick()
    await expect(f.act(stopEvent('child-a'))).resolves.toEqual({ kind: 'cancelled' })
  })

  it('ignores a facts callback left over from the previous generation', async () => {
    const f = await fixture()
    const stale = [...f.state.mayflyConversationFacts.listeners][0]!
    f.reconnect()
    f.state.mayflyConversationFacts.listeners.delete(stale)
    const before = f.pane()?.revision
    stale()
    expect(f.pane()?.revision).toBe(before)
  })

  it('starts without a Session', async () => {
    const f = await fixture(false)
    expect(f.pane()?.summary).toBeNull()
    await f.enter()
  })

  it('tracks agentTeam tasks, opens task owners or /team, ignores interrupt/stop on task rows, and cleans up team listeners', async () => {
    const f = await fixture()
    f.agentTeam.set({
      enabled: true,
      tasks: [
        teamTask({ id: 't1' as TeamTaskId, ownerId: SessionId('child-a'), ownerName: 'alpha' }),
        teamTask({ id: 't2' as TeamTaskId }),
      ],
    })
    expect(JSON.stringify(f.pane()?.summary)).toContain('agents')
    expect(JSON.stringify(f.pane()?.summary)).not.toContain('tasks')
    expect(JSON.stringify(f.pane()?.summary)).not.toContain('0/2')
    expect(JSON.stringify(f.pane()?.node)).toContain('task:t1')
    f.spawn([call('a', 'Explore', {})])
    expect(JSON.stringify(f.pane()?.summary)).toContain('agents ')
    expect(JSON.stringify(f.pane()?.summary)).toContain('1/1')
    expect(JSON.stringify(f.pane()?.summary)).not.toContain('tasks')

    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, ['task:t1']))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.open).toHaveBeenCalledWith('child-a', expect.any(AbortSignal))
    expect(f.leaveViews).toHaveBeenCalledTimes(1)

    f.seam.open.mockResolvedValueOnce({ kind: 'failed', message: 'gone' } as never)
    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, ['task:t1']))).resolves.toEqual({ kind: 'failed', message: 'gone' })
    expect(f.leaveViews).toHaveBeenCalledTimes(1)

    await expect(f.act(accept(AGENTS_VIEW_LIST_ID, ['task:t2']))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.openTeam).toHaveBeenCalledTimes(1)
    expect(f.leaveViews).toHaveBeenCalledTimes(2)

    await expect(f.act({ kind: 'activate', controlId: 'agents-view-actions', actionId: AGENTS_VIEW_TEAM_ID, pagePath: [] } as never)).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.openTeam).toHaveBeenCalledTimes(2)
    expect(f.leaveViews).toHaveBeenCalledTimes(3)

    await expect(f.act(interruptEvent('task:t1'))).resolves.toEqual({ kind: 'completed' })
    await expect(f.act(stopEvent('task:t1'))).resolves.toEqual({ kind: 'completed' })
    expect(f.seam.interrupt).not.toHaveBeenCalled()
    expect(f.seam.stop).not.toHaveBeenCalled()

    f.stop()
    expect(f.agentTeam.listeners.size).toBe(0)
  })

  it('keeps subagent TPS alive across clock skew using local progressReceivedAt and clears stale or absent progress', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] })
    vi.setSystemTime(100_000)
    const f = await fixture()
    f.spawn([call('a', 'Explore', {})])
    f.setChildren(known({ a: { state: 'running' } }))
    // Remote Host clock lags 30 seconds behind local clock: updatedAt=70_000 vs now=100_000.
    f.seam.tree.mockResolvedValueOnce([
      child('child-a', { outputProgress: { chars: 8_000, initialChars: 400, startedAt: 68_000, updatedAt: 70_000 } }),
      { kind: 'diagnostic', id: 'diag' as never, parentId: 'session' as never, depth: 1, reason: 'unavailable' },
    ])
    await f.enter()
    await tick()
    expect(JSON.stringify(f.pane()?.node)).toContain('950 tok/s')

    // Unchanged updatedAt for > 2s clears stale TPS; clearing outputProgress removes tracking.
    f.seam.tree.mockResolvedValueOnce([
      child('child-a', { outputProgress: { chars: 8_000, initialChars: 400, startedAt: 68_000, updatedAt: 70_000 } }),
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    await tick()
    expect(JSON.stringify(f.pane()?.node)).toContain('950 tok/s')

    f.seam.tree.mockResolvedValueOnce([
      child('child-a', { outputProgress: { chars: 8_000, initialChars: 400, startedAt: 68_000, updatedAt: 70_000 } }),
    ])
    await vi.advanceTimersByTimeAsync(2_000)
    await tick()
    expect(JSON.stringify(f.pane()?.node)).not.toContain('tok/s')

    f.seam.tree.mockResolvedValueOnce([
      child('child-a'),
      child('child-b', { outputProgress: { chars: 2_000, initialChars: 0, startedAt: 69_000, updatedAt: 70_000 } }),
    ])
    await vi.advanceTimersByTimeAsync(1_000)
    await tick()
    expect(JSON.stringify(f.pane()?.node)).not.toContain('tok/s')

    // Dropping child-b from the tree prunes its tracked progressSeen entry cleanly.
    f.seam.tree.mockResolvedValueOnce([])
    await vi.advanceTimersByTimeAsync(1_000)
    await tick()
    f.stop()
  })
})
