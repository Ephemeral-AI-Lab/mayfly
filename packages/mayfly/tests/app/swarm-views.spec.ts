/**
 * Unified Swarm UI tests: passive `RemoteSwarmSource` polling/fencing/kill,
 * `mayfly.view.swarm` shared-board panel & unread tracking, and Swarm mode in
 * the unified `mayfly.view.agents` panel with width-scan coverage.
 * @module @ephemeral-ai/mayfly/tests/app/swarm-views
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MayflySwarmBoardMessage, MayflySwarmMember, MayflySwarmStatus } from '@ephemeral-ai/mayfly-host/types'
import type { MayflyUiActionEvent, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import type { MayflySubagentTreeEntry } from '../../src/hosts/host-contract.ts'
import { interpolateLocaleMessage as t } from '../../src/frontend/locale.ts'
import { mountAgentsView } from '../../src/app/operations/agents-view.ts'
import { createRemoteSwarmSource, type RemoteSwarmSource } from '../../src/app/operations/swarm-source.ts'
import { mountSwarmView, SWARM_VIEW_ID } from '../../src/app/operations/swarm-view.ts'
import { RemotePresentSlot } from '../../src/app/operations/support.ts'
import {
  agentsActive,
  agentsPanel,
  agentsSummary,
  AGENTS_VIEW_INTERRUPT_ID,
  AGENTS_VIEW_LIST_ID,
  AGENTS_VIEW_STOP_ID,
} from '../../src/app/panels/agents.ts'
import {
  formatSwarmWorkspace,
  isSwarmActiveInUi,
  swarmMessagePanel,
  swarmPanel,
  swarmSummary,
  SWARM_READER_NEXT_ID,
  SWARM_READER_PREV_ID,
  SWARM_VIEW_COPY_ID,
  SWARM_VIEW_LIST_ID,
  SWARM_VIEW_OPEN_AUTHOR_ID,
  SWARM_VIEW_READ_ID,
} from '../../src/app/panels/swarm.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { expectLinesFit, SCAN_WIDTHS } from '../core/width-scan.ts'
import { projection } from './approval-feature-fixture.ts'
import { taskFixture, tick, good, bad } from './task-feature-fixture.ts'

const NOW = 100_000

const member = (overrides: Partial<MayflySwarmMember> = {}): MayflySwarmMember => ({
  sessionId: 'worker-1',
  name: 'auth-impl',
  role: 'worker',
  model: 'deepseek/deepseek-chat',
  state: 'working',
  workspace: 'share',
  branch: 'swarm/auth-impl-1',
  cwd: '/tmp/wt-auth-impl',
  addedBy: 'coordinator',
  lastPostSeq: 2,
  ...overrides,
})

const message = (overrides: Partial<MayflySwarmBoardMessage> = {}): MayflySwarmBoardMessage => ({
  seq: 1,
  author: 'coordinator',
  text: '@auth-impl Implement JWT refresh tokens\nInclude unit tests.',
  mentions: ['auth-impl'],
  createdAt: Date.UTC(2026, 11, 1, 10, 30),
  ...overrides,
})

const swarmStatus = (overrides: Partial<MayflySwarmStatus> = {}): MayflySwarmStatus => ({
  enabled: true,
  rootSessionId: 'root-1',
  title: 'Auth refactor',
  backend: 'local',
  headSeq: 2,
  members: [
    member({ sessionId: 'root-1', name: 'coordinator', role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null, cwd: '/work/repo', addedBy: null, lastPostSeq: 1 }),
    member({ sessionId: 'worker-1', name: 'auth-impl', state: 'working', workspace: 'share', branch: 'swarm/auth-impl-1' }),
    member({ sessionId: 'worker-2', name: 'helper-lint', state: 'waiting', workspace: 'inherit', branch: null, addedBy: 'auth-impl', model: 'deepseek/deepseek-reasoner' }),
    member({ sessionId: 'worker-3', name: 'test-runner', state: 'stopped', workspace: 'branch', branch: 'swarm/test-runner-1' }),
    member({ sessionId: 'worker-4', name: 'old-worker', state: 'killed', workspace: 'share', branch: null }),
  ],
  messages: [
    message({ seq: 1, author: 'coordinator', text: '@auth-impl Implement JWT refresh', mentions: ['auth-impl'] }),
    message({ seq: 2, author: 'auth-impl', text: '@coordinator @all Done with JWT refresh\nAll tests pass', mentions: ['coordinator', 'all'] }),
  ],
  current: { name: 'coordinator', role: 'coordinator', workspace: 'inherit', branch: null, cwd: '/work/repo', addedBy: null },
  ...overrides,
})

const eventCtx = (signal = new AbortController().signal): MayflyUiEventContext => ({
  surfaceId: SWARM_VIEW_ID,
  source: [],
  signal,
  revision: 1,
  operationId: 'op-1',
  report: vi.fn(),
})

function fitAllWidths(node: ReturnType<typeof swarmPanel>, label: string): void {
  expect(node).not.toBeNull()
  for (const width of SCAN_WIDTHS) {
    const surface = createRealSurface(node!, width, { components: probeComponents() })
    try { expectLinesFit(label, surface.render(), width) } finally { surface.dispose() }
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Swarm panel and workspace formatters', () => {
  it('formats local and cloud workspace tags across coordinator and worker modes', () => {
    expect(formatSwarmWorkspace({ role: 'coordinator', workspace: 'inherit', branch: null }, 'local')).toBeUndefined()
    expect(formatSwarmWorkspace({ role: 'coordinator', workspace: 'inherit', branch: 'main' }, 'cloud')).toBe('main')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'share', branch: 'swarm/auth-1' }, 'local')).toBe('wt:auth-1')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'share', branch: null }, 'local')).toBe('worktree')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'branch', branch: 'swarm/test-2' }, 'local')).toBe('clone:test-2')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'branch', branch: '' }, 'local')).toBe('clone')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'inherit', branch: null }, 'local')).toBe('inherit')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'inherit', branch: null }, 'cloud')).toBe('inherit')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'share', branch: 'subagent-auth' }, 'cloud')).toBe('subagent-auth')
    expect(formatSwarmWorkspace({ role: 'worker', workspace: 'branch', branch: null }, 'cloud')).toBe('branch')
  })

  it('builds swarmSummary for disabled, empty, unread, and caught-up boards', () => {
    expect(swarmSummary(undefined, 0, t)).toBeNull()
    expect(swarmSummary(swarmStatus({ enabled: false }), 0, t)).toBeNull()
    expect(JSON.stringify(swarmSummary(swarmStatus({ headSeq: 0, messages: [] }), 0, t))).toContain('○')
    const unread = JSON.stringify(swarmSummary(swarmStatus({ headSeq: 14 }), 12, t))
    expect(unread).toContain('●')
    expect(unread).toContain('#14')
    expect(unread).toContain('+2')
    const caughtUp = JSON.stringify(swarmSummary(swarmStatus({ headSeq: 14 }), 14, t))
    expect(caughtUp).toContain('○')
    expect(caughtUp).toContain('#14')
    expect(caughtUp).not.toContain('+')
  })

  it('builds newest-first swarmPanel with header metadata, expandable body, empty placeholder, and fits every width', () => {
    expect(swarmPanel(undefined, t)).toBeNull()
    expect(swarmPanel(swarmStatus({ enabled: false }), t)).toBeNull()
    const empty = swarmPanel(swarmStatus({ title: null, backend: 'cloud', headSeq: 0, messages: [], members: [member({ role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: 'main' }), member({ name: 'w1', state: 'working', workspace: 'share', branch: 'sub-1' })] }), t)
    expect(JSON.stringify(empty)).toContain('No board messages yet')
    expect(JSON.stringify(empty)).toContain('1 branch')
    expect(JSON.stringify(empty)).not.toContain('"gap":true')
    fitAllWidths(empty, 'swarmPanel/empty')

    const populated = swarmPanel(swarmStatus({
      messages: [
        message({ seq: 1, author: 'coordinator', text: 'Plain update with no mentions\n\n', mentions: [], createdAt: 0 }),
        message({ seq: 2, author: 'ghost', text: '@all Multi-line\nsecond line', mentions: ['all'] }),
        message({ seq: 3, author: 'auth-impl', text: '   ', mentions: ['coordinator'] }),
        message({ seq: 4, author: 'auth-impl', text: ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'].join('\n'), mentions: [] }),
        message({ seq: 5, author: 'coordinator', text: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a9', 'a10'].join('\n'), mentions: ['all'] }),
      ],
    }), t)
    const serialized = JSON.stringify(populated)
    expect(serialized).not.toContain('"gap":true')
    expect(serialized.indexOf('"id":"5"')).toBeLessThan(serialized.indexOf('"id":"4"'))
    expect(serialized.indexOf('"id":"4"')).toBeLessThan(serialized.indexOf('"id":"3"'))
    expect(serialized.indexOf('"id":"3"')).toBeLessThan(serialized.indexOf('"id":"2"'))
    expect(serialized.indexOf('"id":"2"')).toBeLessThan(serialized.indexOf('"id":"1"'))
    expect(serialized).toContain('Auth refactor')
    expect(serialized).toContain('2 worktrees')
    expect(serialized).toContain('Author session is unavailable')
    expect(serialized).toContain('"acceptVerb":"expand"')
    expect(serialized).toContain('"kind":"markdown"')
    expect(serialized).toContain('a10')
    expect(serialized).toContain('l7')
    expect(serialized).not.toContain('more line')
    fitAllWidths(populated, 'swarmPanel/populated')

    // Trailing blank lines are trimmed and full content is preserved in a wrapped Markdown body.
    const sixLines = swarmPanel(swarmStatus({
      messages: [message({ seq: 1, author: 'coordinator', text: '1\n2\n3\n4\n5\n6\n\n', mentions: [] })],
    }), t)
    expect(JSON.stringify(sixLines)).toContain('"source":"1\\n2\\n3\\n4\\n5\\n6"')
    expect(JSON.stringify(sixLines)).not.toContain('more line')

    // Full-message reader panel builds scrollable Markdown with prev/next/author/copy actions and fits every width.
    const readerStatus = swarmStatus({
      messages: [
        message({ seq: 1, author: 'coordinator', text: 'First post', mentions: [], createdAt: 0 }),
        message({ seq: 2, author: 'auth-impl', text: '# Plan\n\n- step 1\n- step 2\n\nLong line with code `foo()`', mentions: ['coordinator', 'all'] }),
        message({ seq: 3, author: 'ghost', text: '   ', mentions: ['all'] }),
      ],
    })
    const missingReader = swarmMessagePanel(readerStatus, 999, t)
    expect(JSON.stringify(missingReader)).toContain('Board #999')
    expect(JSON.stringify(missingReader)).toContain('Message is no longer available')
    fitAllWidths(missingReader, 'swarmMessagePanel/missing')
    const midReader = swarmMessagePanel(readerStatus, 2, t)
    const midJson = JSON.stringify(midReader)
    expect(midJson).toContain('Board #2')
    expect(midJson).toContain('@auth-impl → @coordinator @all')
    expect(midJson).toContain('"kind":"markdown"')
    expect(midJson).toContain(`"id":"${SWARM_READER_PREV_ID}"`)
    expect(midJson).toContain(`"id":"${SWARM_READER_NEXT_ID}"`)
    fitAllWidths(midReader, 'swarmMessagePanel/mid')
    const emptyReader = swarmMessagePanel(readerStatus, 3, t)
    expect(JSON.stringify(emptyReader)).toContain('(empty message)')
    expect(JSON.stringify(emptyReader)).toContain('Author session is unavailable')
    fitAllWidths(emptyReader, 'swarmMessagePanel/empty-boundary')
    const firstReader = swarmMessagePanel(readerStatus, 1, t)
    expect(JSON.stringify(firstReader)).toContain('Board #1')
    fitAllWidths(firstReader, 'swarmMessagePanel/first')

    // Singular worktree & cloud plural branches
    const singleWt = swarmPanel(swarmStatus({
      members: [
        member({ role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null }),
        member({ name: 'solo', state: 'waiting', workspace: 'share', branch: 'swarm/solo' }),
      ],
    }), t)
    expect(JSON.stringify(singleWt)).toContain('1 worktree')
    const cloudMulti = swarmPanel(swarmStatus({
      backend: 'cloud',
      members: [
        member({ role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: 'main' }),
        member({ name: 'a', state: 'working', workspace: 'share', branch: 'sub-a' }),
        member({ name: 'b', state: 'working', workspace: 'branch', branch: 'sub-b' }),
      ],
    }), t)
    expect(JSON.stringify(cloudMulti)).toContain('2 branches')
  })

  it('scrolls a long board post to its last paragraph in a narrow reader', () => {
    const text = Array.from({ length: 18 }, (_, i) => `Paragraph ${String(i + 1)}. This is a Swarm Board preview message.`).join('\n\n')
    const node = swarmMessagePanel(swarmStatus({ messages: [message({ text })] }), 1, t)
    const surface = createRealSurface(node, 50, {
      components: probeComponents(),
      overrides: { getViewport: () => ({ columns: 50, rows: 12 }) },
    })
    try {
      const initial = surface.render().join('\n')
      expect(initial).toContain('Paragraph 1.')
      expect(initial).not.toContain('Paragraph 18.')
      expect(surface.press('\u001b[6~').join('\n')).not.toContain('Paragraph 1.')
      const last = surface.press('\u001b[F')
      expect(last.join('\n')).toContain('Paragraph 18.')
      expectLinesFit('swarmMessagePanel/last-paragraph', last, 50)
    } finally { surface.dispose() }
  })

  it('builds unified Swarm agentsSummary and agentsPanel with hierarchy, current marker, tree figures, and fits every width', () => {
    const status = swarmStatus({
      members: [
        member({ sessionId: 'root-1', name: 'coordinator', role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null, addedBy: null }),
        member({ sessionId: 'w-orphan', name: 'orphan-helper', state: 'waiting', workspace: 'inherit', branch: null, addedBy: 'vanished' }),
        member({ sessionId: 'w-done', name: 'old-worker', state: 'killed', workspace: 'share', branch: null }),
        member({ sessionId: 'w-work', name: 'auth-impl', state: 'working', workspace: 'share', branch: 'swarm/auth-impl-1' }),
        member({ sessionId: 'w-help', name: 'helper-lint', state: 'working', workspace: 'inherit', branch: null, addedBy: 'auth-impl', model: 'deepseek/deepseek-reasoner' }),
        member({ sessionId: 'w-stop', name: 'test-runner', state: 'stopped', workspace: 'branch', branch: 'swarm/test-runner-1', model: 'deepseek/deepseek-chat' }),
      ],
    })
    expect(agentsActive([], undefined, status)).toBe(true)
    const sumWorking = JSON.stringify(agentsSummary([], t, undefined, status))
    expect(sumWorking).toMatch(/●.*agents.*2\/5/u)
    const sumIdle = JSON.stringify(agentsSummary([], t, undefined, swarmStatus({
      members: [member({ sessionId: 'root-1', name: 'coordinator', role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null, addedBy: null })],
    })))
    expect(sumIdle).toMatch(/○.*agents.*0\/1/u)

    // Quiet idle default Swarm (coordinator-only, no messages, no explicit title) stays hidden in bottom views
    const quietSwarm = swarmStatus({
      title: null,
      headSeq: 0,
      messages: [],
      members: [member({ sessionId: 'root-1', name: 'coordinator', role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null, addedBy: null })],
    })
    expect(isSwarmActiveInUi(quietSwarm)).toBe(false)
    expect(agentsActive([], undefined, quietSwarm)).toBe(false)
    expect(agentsSummary([], t, undefined, quietSwarm)).toBeNull()
    expect(agentsPanel([], [], () => undefined, NOW, t, undefined, t, quietSwarm)).toBeNull()

    const tree: readonly MayflySubagentTreeEntry[] = [
      { kind: 'child', id: SessionId('w-work'), parentId: SessionId('root-1'), depth: 1, label: 'auth-impl', activity: 'running', hasChildren: false, mode: 'continuable', currentTool: 'bash', inputTokens: 12_000, outputTokens: 2_000, liveChars: 400, outputProgress: { chars: 4000, initialChars: 200, startedAt: NOW - 2000, updatedAt: NOW } },
      { kind: 'child', id: SessionId('w-help'), parentId: SessionId('w-work'), depth: 2, label: 'helper-lint', activity: 'running', hasChildren: false, mode: 'continuable', streamPhase: 'composing' },
    ]
    const panel = agentsPanel([], tree, () => undefined, NOW, t, undefined, t, status, 'w-work')
    const serialized = JSON.stringify(panel)
    expect(serialized).toContain('[lead]')
    expect(serialized).toContain('↳ ')
    expect(serialized).toContain(' ✓')
    expect(serialized).toContain('Using bash')
    expect(serialized).toContain('Writing…')
    expect(serialized).toContain('wt:auth-impl-1')
    expect(serialized).toContain('clone:test-runner-1')
    expect(serialized).toContain('deepseek-reasoner')
    expect(serialized).toContain('The coordinator cannot be killed')
    expect(serialized).toContain('Already killed')
    expect(serialized).toContain('Kill Swarm worker?')
    // Coordinator precedes auth-impl, helper-lint immediately follows auth-impl, orphan-helper appears at end
    expect(serialized.indexOf('"id":"root-1"')).toBeLessThan(serialized.indexOf('"id":"w-work"'))
    expect(serialized.indexOf('"id":"w-work"')).toBeLessThan(serialized.indexOf('"id":"w-help"'))
    expect(serialized.indexOf('"id":"w-help"')).toBeLessThan(serialized.indexOf('"id":"w-orphan"'))
    fitAllWidths(panel, 'agentsPanel/swarm')
  })
})

describe('RemoteSwarmSource lifecycle, polling, and worker kill', () => {
  async function mountSource(initial: MayflySwarmStatus | null = swarmStatus()) {
    const f = await taskFixture(true)
    let currentStatus: MayflySwarmStatus | null = initial
    const swarmStatusMock = vi.fn(async (_req: { sessionId: string }, _signal?: AbortSignal) => good(currentStatus))
    const swarmKillMock = vi.fn(async (_req: { sessionId: string, workerName: string }, _signal?: AbortSignal) => {
      currentStatus = currentStatus === null ? null : {
        ...currentStatus,
        members: currentStatus.members.map(m => m.name === _req.workerName ? { ...m, state: 'killed' as const } : m),
      }
      return good(currentStatus)
    })
    Object.assign(f.client.remote, { mayflyHost: { swarmStatus: swarmStatusMock, swarmKill: swarmKillMock } })
    const viewsListeners = new Set<() => void>()
    const viewsState = { isEntered: false, active: undefined as string | undefined }
    const views = {
      get isEntered() { return viewsState.isEntered },
      get active() { return viewsState.active },
      subscribe: (listener: () => void) => { viewsListeners.add(listener); return () => { viewsListeners.delete(listener) } },
    }
    const options = {
      ...f.options,
      screen: { views, leaveViews: vi.fn() },
    } as unknown as typeof f.options
    const closePresent = vi.fn()
    const presentSlot = new RemotePresentSlot({ closePresent })
    const source = createRemoteSwarmSource(options, presentSlot)
    cleanups.push(async () => { source.dispose(); presentSlot.dispose(); await f.dispose() })
    return {
      f, facts: f.state.mayflyConversationFacts, source, swarmStatusMock, swarmKillMock, closePresent, viewsState, viewsListeners,
      setStatus: (next: MayflySwarmStatus | null) => { currentStatus = next },
      fireViews: () => { for (const listener of [...viewsListeners]) listener() },
      fireHint: () => { f.ctx.emit('mayfly/swarm-state-changed') },
    }
  }

  it('reads passively on attach/facts/hint, adapts poll interval between active and idle, and stops timers when disabled', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const m = await mountSource(swarmStatus())
    const seen = vi.fn()
    const off = m.source.subscribe(seen)
    await tick()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(1)
    expect(m.source.snapshot()?.title).toBe('Auth refactor')
    expect(seen).toHaveBeenCalledOnce()

    // Active 1s poll while worker is working
    vi.advanceTimersByTime(1_000)
    await tick()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(2)
    // Same payload produces zero extra subscriber notifications
    expect(seen).toHaveBeenCalledOnce()

    // Switch to all-waiting -> switches to 4s idle poll
    m.setStatus(swarmStatus({
      members: [member({ sessionId: 'root-1', name: 'coordinator', role: 'coordinator', state: 'waiting', workspace: 'inherit', branch: null, addedBy: null })],
    }))
    m.fireHint()
    await tick()
    expect(seen).toHaveBeenCalledTimes(2)
    const callsAfterIdle = m.swarmStatusMock.mock.calls.length
    vi.advanceTimersByTime(1_000)
    await tick()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsAfterIdle)
    vi.advanceTimersByTime(3_000)
    await tick()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsAfterIdle + 1)

    // Entering swarm view triggers immediate read + 1s poll
    m.viewsState.isEntered = true
    m.viewsState.active = SWARM_VIEW_ID
    m.fireViews()
    await tick()
    const callsOnEnter = m.swarmStatusMock.mock.calls.length
    vi.advanceTimersByTime(1_000)
    await tick()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsOnEnter + 1)

    // Conversation facts update triggers refresh
    m.facts.set({ agentCalls: [] })
    await tick()
    expect(m.swarmStatusMock.mock.calls.length).toBeGreaterThan(callsOnEnter + 1)

    // Disabling Swarm stops all interval timers
    m.setStatus(null)
    m.source.refresh()
    await tick()
    expect(m.source.snapshot()).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)

    off()
    m.source.dispose()
    m.source.dispose()
    expect(m.viewsListeners.size).toBe(0)
  })

  it('kills workers via mayflyHost.swarmKill, closes presented views, and handles errors/unavailability/fencing', async () => {
    const m = await mountSource(swarmStatus())
    await tick()
    const reply = await m.source.killWorker('auth-impl', new AbortController().signal)
    expect(reply).toEqual({ kind: 'completed', feedback: { severity: 'success', message: 'Killed @auth-impl' } })
    expect(m.closePresent).toHaveBeenCalledWith({ host: m.f.client.key, sessionId: SessionId('worker-1') })
    expect(m.source.snapshot()?.members.find(item => item.name === 'auth-impl')?.state).toBe('killed')

    // Host error surfaces as failed reply
    m.swarmKillMock.mockResolvedValueOnce(bad('worker not found') as never)
    expect(await m.source.killWorker('missing', new AbortController().signal)).toEqual({ kind: 'failed', message: 'worker not found' })

    // Pre-aborted or detached or stale returns cancelled
    expect(await m.source.killWorker('auth-impl', AbortSignal.abort())).toEqual({ kind: 'cancelled' })
    const gate = Promise.withResolvers<Awaited<ReturnType<typeof m.swarmKillMock>>>()
    m.swarmKillMock.mockReturnValueOnce(gate.promise)
    const pendingKill = m.source.killWorker('auth-impl', new AbortController().signal)
    m.f.select(false)
    gate.resolve(good(swarmStatus()))
    expect(await pendingKill).toEqual({ kind: 'cancelled' })
    expect(await m.source.killWorker('auth-impl', new AbortController().signal)).toEqual({ kind: 'cancelled' })

    // Missing swarmKill method returns failed reply
    m.f.select(true)
    await tick()
    Object.assign(m.f.client.remote, { mayflyHost: { swarmStatus: m.swarmStatusMock } })
    expect(await m.source.killWorker('auth-impl', new AbortController().signal)).toEqual({ kind: 'failed', message: 'Swarm kill is unavailable on this Host' })

    // Transient read failure preserves last snapshot
    m.swarmStatusMock.mockRejectedValueOnce(new Error('offline'))
    m.source.refresh()
    await tick()
    expect(m.source.snapshot()).toBeDefined()

    // Concurrent read coalesces while one read is in flight, and disconnected host skips reads
    const slowRead = Promise.withResolvers<Awaited<ReturnType<typeof m.swarmStatusMock>>>()
    m.swarmStatusMock.mockReturnValueOnce(slowRead.promise)
    const callsBeforeCoalesce = m.swarmStatusMock.mock.calls.length
    m.source.refresh()
    m.source.refresh()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsBeforeCoalesce + 1)
    slowRead.resolve(good(swarmStatus()))
    await tick()

    // Non-swarm view enter does not trigger extra read
    m.viewsState.isEntered = true
    m.viewsState.active = 'mayfly.view.jobs'
    const callsBeforeOtherView = m.swarmStatusMock.mock.calls.length
    m.fireViews()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsBeforeOtherView)

    // Disconnected host skips both read and killWorker
    m.f.setConnection('disconnected')
    const callsWhileDisconnected = m.swarmStatusMock.mock.calls.length
    m.source.refresh()
    expect(m.swarmStatusMock).toHaveBeenCalledTimes(callsWhileDisconnected)
    expect(await m.source.killWorker('auth-impl', new AbortController().signal)).toEqual({ kind: 'cancelled' })

    // Reconnect with missing swarmStatus method gracefully no-ops; kill rejection after abort cancels cleanly
    m.f.setConnection('connected', true)
    await tick()
    const abortKill = new AbortController()
    const failKill = Promise.withResolvers<never>()
    m.swarmKillMock.mockReturnValueOnce(failKill.promise)
    Object.assign(m.f.client.remote, { mayflyHost: { swarmStatus: m.swarmStatusMock, swarmKill: m.swarmKillMock } })
    const abortedKill = m.source.killWorker('auth-impl', abortKill.signal)
    abortKill.abort()
    failKill.reject(new Error('aborted kill'))
    expect(await abortedKill).toEqual({ kind: 'cancelled' })

    Object.assign(m.f.client.remote, { mayflyHost: {} })
    m.source.refresh()
    await tick()

    // Minimal context without screen/ctx.on/projections works cleanly and late view callbacks after dispose no-op
    const bareSource = createRemoteSwarmSource({
      ...m.f.options,
      ctx: {} as never,
      screen: undefined as never,
    })
    bareSource.dispose()
    bareSource.refresh()
    expect(await bareSource.killWorker('auth-impl', new AbortController().signal)).toEqual({ kind: 'cancelled' })
  })
})

describe('mountSwarmView and unified mountAgentsView in Swarm mode', () => {
  function fakeSwarmSource(initial: MayflySwarmStatus | undefined) {
    let snap = initial
    const listeners = new Set<() => void>()
    const killWorker = vi.fn(async (_name: string, _signal: AbortSignal) => ({ kind: 'completed' as const, feedback: { severity: 'success' as const, message: 'Killed' } }))
    const source: RemoteSwarmSource = {
      snapshot: () => snap,
      subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
      refresh: vi.fn(),
      killWorker,
      dispose: vi.fn(),
    }
    return {
      source,
      listeners,
      killWorker,
      emit: (next: MayflySwarmStatus | undefined) => { snap = next; for (const listener of [...listeners]) listener() },
    }
  }

  it('tracks unread board watermark, opens author session on g, copies post on c, and cleans up on unload', async () => {
    const f = await taskFixture(true)
    const viewsListeners = new Set<() => void>()
    const viewsState = { isEntered: false, active: undefined as string | undefined }
    const leaveViews = vi.fn()
    const options = {
      ...f.options,
      screen: {
        views: {
          get isEntered() { return viewsState.isEntered },
          get active() { return viewsState.active },
          subscribe: (l: () => void) => { viewsListeners.add(l); return () => { viewsListeners.delete(l) } },
        },
        leaveViews,
      },
    } as unknown as typeof f.options
    const swarm = fakeSwarmSource(swarmStatus({ headSeq: 2 }))
    const open = vi.fn(async () => ({ kind: 'completed' as const }))
    const copy = vi.fn(async () => 'native' as const)
    const stop = mountSwarmView(options, { swarm: swarm.source, open, copy })
    cleanups.push(async () => { stop(); await f.dispose() })

    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).toContain('+2')

    // Entering swarm view marks headSeq=2 as read
    viewsState.isEntered = true
    viewsState.active = SWARM_VIEW_ID
    for (const l of viewsListeners) l()
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).not.toContain('+')

    // New post while staying entered stays caught up
    swarm.emit(swarmStatus({ headSeq: 3, messages: [...swarmStatus().messages, message({ seq: 3, author: 'auth-impl', text: 'Latest' })] }))
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).toContain('#3')
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).not.toContain('+')

    // Leaving and receiving another post increments unread to +1
    viewsState.isEntered = false
    for (const l of viewsListeners) l()
    swarm.emit(swarmStatus({ headSeq: 4, messages: [...swarmStatus().messages, message({ seq: 3, author: 'auth-impl', text: 'Latest' }), message({ seq: 4, author: 'ghost', text: 'Ghost post' })] }))
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).toContain('+1')

    // Action g opens author session and leaves views
    const selectEvent = (actionId: string, selectedId: string): MayflyUiActionEvent => ({
      kind: 'activate',
      controlId: 'swarm-view-actions',
      actionId,
      pagePath: [],
      inputs: { actionId, draftRevision: 1, source: [], forms: [], selections: [{ pagePath: [], controlId: SWARM_VIEW_LIST_ID, selectedIds: [selectedId] }] },
    })
    await expect(f.dispatch(selectEvent(SWARM_VIEW_OPEN_AUTHOR_ID, '2'))).resolves.toEqual({ kind: 'completed' })
    expect(open).toHaveBeenCalledWith('worker-1', expect.any(AbortSignal))
    expect(leaveViews).toHaveBeenCalledOnce()

    // Author missing fails gracefully
    await expect(f.dispatch(selectEvent(SWARM_VIEW_OPEN_AUTHOR_ID, '4'))).resolves.toEqual({ kind: 'failed', message: 'Author session is unavailable' })

    // Action c copies full original message text and inline body stays untruncated
    const longText = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', 'line 7', 'line 8'].join('\n')
    swarm.emit(swarmStatus({ headSeq: 5, messages: [...swarmStatus().messages, message({ seq: 3, author: 'auth-impl', text: 'Latest' }), message({ seq: 4, author: 'ghost', text: 'Ghost post' }), message({ seq: 5, author: 'auth-impl', text: longText })] }))
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.node)).toContain('line 8')
    await expect(f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '5'))).resolves.toMatchObject({ kind: 'completed' })
    expect(copy).toHaveBeenCalledWith(`[#5 auth-impl]\n${longText}`)
    await expect(f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '2'))).resolves.toMatchObject({ kind: 'completed' })
    expect(copy).toHaveBeenCalledWith('[#2 auth-impl]\n@coordinator @all Done with JWT refresh\nAll tests pass')
    expect(f.options.notice.set).toHaveBeenCalledWith('Copied board message #2', 'success')

    // Action o opens full-message reader overlay with p/n navigation, g open author, c copy, and lifecycle cleanup
    const overlayOpen = vi.spyOn(f.ctx.mayflyOverlays, 'open')
    await expect(f.dispatch(selectEvent(SWARM_VIEW_READ_ID, '5'))).resolves.toEqual({ kind: 'completed' })
    const readerEntry = () => f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.swarm.message')
    const readerAction = () => overlayOpen.mock.calls.at(-1)![0].onEvent!.action!
    expect(readerEntry()).toBeDefined()
    expect(JSON.stringify(readerEntry()?.node)).toContain('Board #5')
    // Re-opening o for another seq updates and focuses the existing reader overlay
    await expect(f.dispatch(selectEvent(SWARM_VIEW_READ_ID, '2'))).resolves.toEqual({ kind: 'completed' })
    expect(JSON.stringify(readerEntry()?.node)).toContain('Board #2')
    // Stepping p/n inside the reader navigates messages (newest-first: 5 -> 4 -> 3 -> 2 -> 1)
    const dispatchReader = async (actionId: string) => await readerAction()(
      { kind: 'activate', controlId: 'swarm-reader-actions', actionId, pagePath: [] },
      eventCtx(),
    )
    await expect(dispatchReader(SWARM_READER_PREV_ID)).resolves.toEqual({ kind: 'completed' })
    expect(JSON.stringify(readerEntry()?.node)).toContain('Board #3')
    await expect(dispatchReader(SWARM_READER_NEXT_ID)).resolves.toEqual({ kind: 'completed' })
    expect(JSON.stringify(readerEntry()?.node)).toContain('Board #2')
    await expect(dispatchReader(SWARM_VIEW_COPY_ID)).resolves.toMatchObject({ kind: 'completed' })
    expect(copy).toHaveBeenCalledWith('[#2 auth-impl]\n@coordinator @all Done with JWT refresh\nAll tests pass')
    await expect(dispatchReader('unknown-action')).resolves.toEqual({ kind: 'completed' })
    await expect(readerAction()({ kind: 'selection-accept', controlId: 'x', selectedIds: [], pagePath: [] }, eventCtx())).resolves.toEqual({ kind: 'completed' })
    await expect(readerAction()({ kind: 'activate', controlId: 'swarm-reader-actions', actionId: SWARM_VIEW_COPY_ID, pagePath: [] }, eventCtx(AbortSignal.abort()))).resolves.toMatchObject({ kind: 'cancelled' })
    // Opening author from reader closes the reader overlay
    open.mockClear()
    await expect(dispatchReader(SWARM_VIEW_OPEN_AUTHOR_ID)).resolves.toEqual({ kind: 'completed' })
    expect(open).toHaveBeenCalledWith('worker-1', expect.any(AbortSignal))
    expect(readerEntry()).toBeUndefined()
    // Re-open reader, verify unknown seq/missing selection no-op, and dismiss via dismiss event
    await expect(f.dispatch(selectEvent(SWARM_VIEW_READ_ID, '999'))).resolves.toEqual({ kind: 'completed' })
    expect(readerEntry()).toBeUndefined()
    await expect(f.dispatch(selectEvent(SWARM_VIEW_READ_ID, '2'))).resolves.toEqual({ kind: 'completed' })
    expect(readerEntry()).toBeDefined()
    await expect(readerAction()({ kind: 'dismiss', pagePath: [] }, eventCtx())).resolves.toEqual({ kind: 'completed' })
    expect(readerEntry()).toBeUndefined()
    // Re-open reader so vanished message and root-session switch exercise live reader cleanup
    await expect(f.dispatch(selectEvent(SWARM_VIEW_READ_ID, '2'))).resolves.toEqual({ kind: 'completed' })
    expect(readerEntry()).toBeDefined()
    swarm.emit(swarmStatus({ headSeq: 5, messages: [message({ seq: 5, author: 'auth-impl', text: longText })] }))
    await expect(dispatchReader(SWARM_VIEW_COPY_ID)).resolves.toEqual({ kind: 'completed' })
    // Root-session switch closes an open reader overlay cleanly
    swarm.emit(swarmStatus({ rootSessionId: 'root-other', headSeq: 1, messages: [message({ seq: 1 })] }))
    expect(readerEntry()).toBeUndefined()
    // Restore original status for subsequent assertions
    swarm.emit(swarmStatus({ headSeq: 5, messages: [...swarmStatus().messages, message({ seq: 3, author: 'auth-impl', text: 'Latest' }), message({ seq: 4, author: 'ghost', text: 'Ghost post' }), message({ seq: 5, author: 'auth-impl', text: longText })] }))

    // Open failure leaves views open; unknown seq / missing selection / disabled swarm return completed no-op
    open.mockResolvedValueOnce({ kind: 'failed' as const, message: 'unavailable' } as never)
    leaveViews.mockClear()
    await expect(f.dispatch(selectEvent(SWARM_VIEW_OPEN_AUTHOR_ID, '2'))).resolves.toEqual({ kind: 'failed', message: 'unavailable' })
    expect(leaveViews).not.toHaveBeenCalled()
    await expect(f.dispatch(selectEvent(SWARM_VIEW_OPEN_AUTHOR_ID, '999'))).resolves.toEqual({ kind: 'completed' })
    await expect(f.dispatch({ kind: 'activate', controlId: 'swarm-view-actions', actionId: SWARM_VIEW_COPY_ID, pagePath: [] })).resolves.toEqual({ kind: 'completed' })

    // Copy failure surfaces cleanly
    copy.mockRejectedValueOnce(new Error('clipboard locked'))
    await expect(f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '2'))).resolves.toEqual({ kind: 'failed', message: 'clipboard locked' })

    // Copy resolving or rejecting after dispose returns cancelled
    const lateCopy = Promise.withResolvers<'native'>()
    copy.mockReturnValueOnce(lateCopy.promise)
    const pendingCopy = f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '2'))
    stop()
    stop()
    lateCopy.resolve('native')
    await expect(pendingCopy).resolves.toEqual({ kind: 'cancelled' })

    // Fresh mount for root-switch, disabled-swarm no-op, copy-reject-after-abort, and no-copy seam
    const stop2 = mountSwarmView(options, { swarm: swarm.source, open, copy })
    swarm.emit(swarmStatus({ rootSessionId: 'root-2', headSeq: 1, messages: [message({ seq: 1 })] }))
    expect(JSON.stringify(f.pane(SWARM_VIEW_ID)?.summary)).toContain('+1')
    const abortCopy = new AbortController()
    const rejectCopy = Promise.withResolvers<never>()
    copy.mockReturnValueOnce(rejectCopy.promise)
    const pendingReject = f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '1'), abortCopy.signal)
    abortCopy.abort()
    rejectCopy.reject(new Error('late clipboard error'))
    await expect(pendingReject).resolves.toEqual({ kind: 'cancelled' })

    swarm.emit(swarmStatus({ enabled: false }))
    expect(f.pane(SWARM_VIEW_ID)?.summary).toBeNull()
    expect(f.pane(SWARM_VIEW_ID)?.node).toBeNull()
    await expect(f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '1'))).resolves.toEqual({ kind: 'completed' })
    const handler = f.registration.mock.calls.at(-1)![0].onEvent!.action!
    stop2()
    expect(f.pane(SWARM_VIEW_ID)).toBeUndefined()
    expect(swarm.listeners.size).toBe(0)
    await expect(handler(selectEvent(SWARM_VIEW_COPY_ID, '1'), eventCtx())).resolves.toEqual({ kind: 'cancelled' })

    // No-op & copy-unavailable paths on a fresh mount without copy seam
    const stopNoCopy = mountSwarmView(options, { swarm: swarm.source, open })
    swarm.emit(swarmStatus({ headSeq: 2 }))
    await expect(f.dispatch(selectEvent(SWARM_VIEW_COPY_ID, '2'))).resolves.toEqual({ kind: 'failed', message: 'Clipboard copy is unavailable' })
    await expect(f.dispatch({ kind: 'activate', controlId: 'swarm-view-actions', actionId: 'other', pagePath: [] })).resolves.toEqual({ kind: 'completed' })
    await expect(f.dispatch({ kind: 'selection-accept', controlId: SWARM_VIEW_LIST_ID, selectedIds: ['2'], pagePath: [] })).resolves.toEqual({ kind: 'completed' })
    stopNoCopy()
  })

  it('routes Swarm kill and tree polling through unified mountAgentsView', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const f = await taskFixture(true)
    const team = projection(undefined)
    Object.assign(f.state, { agentTeam: team })
    const viewsListeners = new Set<() => void>()
    const viewsState = { isEntered: true, active: 'mayfly.view.agents' as string | undefined }
    const options = {
      ...f.options,
      screen: {
        views: {
          get isEntered() { return viewsState.isEntered },
          get active() { return viewsState.active },
          subscribe: (l: () => void) => { viewsListeners.add(l); return () => { viewsListeners.delete(l) } },
        },
        leaveViews: vi.fn(),
      },
    } as unknown as typeof f.options
    const swarm = fakeSwarmSource(swarmStatus())
    const tree = vi.fn(async () => [])
    const interrupt = vi.fn(async () => ({ kind: 'completed' as const }))
    const stopChild = vi.fn(async () => ({ kind: 'completed' as const }))
    const open = vi.fn(async () => ({ kind: 'completed' as const }))
    const dispose = mountAgentsView(options, {
      tree, interrupt, stop: stopChild, open,
      blocked: () => 'blocked',
      children: () => undefined,
      subscribeChildren: () => () => {},
      swarm: swarm.source,
    })
    cleanups.push(async () => { dispose(); await f.dispose() })

    expect(JSON.stringify(f.pane('mayfly.view.agents')?.summary)).toMatch(/●.*agents.*1\/4/u)

    // Tree polls once per second while entered and Swarm worker is working
    await tick()
    const readsBefore = tree.mock.calls.length
    vi.advanceTimersByTime(1_000)
    await tick()
    expect(tree.mock.calls.length).toBeGreaterThan(readsBefore)

    // x invokes swarm.killWorker for a worker, ignores coordinator & killed worker
    const stopEvent = (id: string): MayflyUiActionEvent => ({
      kind: 'activate',
      controlId: 'agents-view-actions',
      actionId: AGENTS_VIEW_STOP_ID,
      pagePath: [],
      inputs: { actionId: AGENTS_VIEW_STOP_ID, draftRevision: 1, source: [], forms: [], selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID, selectedIds: [id] }] },
    })
    await f.dispatch(stopEvent('root-1'))
    await f.dispatch(stopEvent('worker-4'))
    expect(swarm.killWorker).not.toHaveBeenCalled()

    await expect(f.dispatch(stopEvent('worker-1'))).resolves.toMatchObject({ kind: 'completed' })
    expect(swarm.killWorker).toHaveBeenCalledExactlyOnceWith('auth-impl', expect.any(AbortSignal))
    expect(stopChild).not.toHaveBeenCalled()

    // i interrupts live worker
    const interruptEvent: MayflyUiActionEvent = {
      kind: 'activate',
      controlId: 'agents-view-actions',
      actionId: AGENTS_VIEW_INTERRUPT_ID,
      pagePath: [],
      inputs: { actionId: AGENTS_VIEW_INTERRUPT_ID, draftRevision: 1, source: [], forms: [], selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID, selectedIds: ['worker-1'] }] },
    }
    await expect(f.dispatch(interruptEvent)).resolves.toEqual({ kind: 'completed' })
    expect(interrupt).toHaveBeenCalledWith('worker-1', expect.any(AbortSignal))
  })
})
