/** End-to-end controller tests for `/sessions` pinning, reordering, Manage Workspaces, and Remote Directory Picker. @module */
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionProjectionSnapshot, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DirectoryListing, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { MayflyOverlayService } from '@ephemeral-ai/mayfly-ui/provider'
import type { MayflyUiEvent } from '@ephemeral-ai/mayfly-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostKey, type HostClient } from '../../src/client/types.ts'
import type { RemoteFeatureSelection } from '../../src/app/features.ts'
import { RemoteSessionsBrowserController, remoteSessionListFacts } from '../../src/app/features/sessions.ts'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import { MayflyLocaleService } from '../../src/frontend/locale.ts'
import { DIRECTORY_PARENT_ID } from '../../src/interaction/directory-picker-model.ts'
import { fakeMayflyComponents, plainColors } from './render-fixture.ts'

const contexts: Context[] = []
afterEach(async () => { for (const ctx of contexts.splice(0)) await ctx.fiber.dispose() })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const wsId = (id: string): WorkspaceId => id as WorkspaceId

function summary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: SessionId(id),
    displayTitle: id,
    title: id,
    cwd: '/host/repo',
    running: false,
    retainedBy: {},
    blank: false,
    updatedAt: 1000,
    ...overrides,
  }
}

function makeListing(path: string, children: readonly { name: string, hidden?: boolean }[] = [], truncated = false): DirectoryListing {
  const parts = path.split('/').filter(Boolean)
  const crumbs = [
    { name: '/', path: '/', hidden: false },
    ...parts.map((part, idx) => ({
      name: part,
      path: `/${parts.slice(0, idx + 1).join('/')}`,
      hidden: false,
    })),
  ]
  return {
    path,
    home: '/host',
    crumbs,
    entries: children.map(child => ({
      name: child.name,
      path: `${path === '/' ? '' : path}/${child.name}`,
      hidden: child.hidden === true,
    })),
    truncated,
  }
}

const activateListAction = (controlId: string, actionId: string, selectedId: string): MayflyUiEvent => ({
  kind: 'activate',
  pagePath: [],
  controlId: actionId,
  actionId,
  inputs: {
    actionId,
    draftRevision: 0,
    source: [],
    forms: [],
    selections: [{ pagePath: [], controlId, selectedIds: [selectedId] }],
  },
})

const activatePlain = (controlId: string, actionId: string): MayflyUiEvent => ({
  kind: 'activate',
  pagePath: [],
  controlId,
  actionId,
})

const activateForm = (actionId: string, formId: string, fieldId: string, value: string | undefined, change: 'set' | 'unchanged' = 'set'): MayflyUiEvent => ({
  kind: 'activate',
  pagePath: [],
  controlId: actionId,
  actionId,
  inputs: {
    actionId,
    draftRevision: 1,
    source: [],
    forms: [{
      pagePath: [],
      formId,
      draftRevision: 1,
      fields: [change === 'unchanged' ? { id: fieldId, change: 'unchanged' } : { id: fieldId, change: 'set', value: value ?? '' }],
    }],
  },
})

const acceptRow = (controlId: string, selectedId: string): MayflyUiEvent => ({
  kind: 'selection-accept',
  pagePath: [],
  controlId,
  selectedIds: [selectedId],
})

async function createWorkspacesFixture() {
  const ctx = new Context()
  contexts.push(ctx)
  const overlays = new MayflyOverlayService(ctx)
  const locale = new MayflyLocaleService(ctx as never, { preference: 'en' })
  const sessionListeners = new Set<() => void>()
  const workspaceListeners = new Set<() => void>()
  const connectionListeners = new Set<() => void>()
  const topologyListeners = new Set<() => void>()
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  const emit = (listeners: Set<() => void>) => { for (const listener of listeners) listener() }

  const s1 = SessionId('s1')
  const s2 = SessionId('s2')
  const s3 = SessionId('s3')
  const ref = { host: HostKey('one'), sessionId: s1 }

  let rows: SessionSummary[] = [
    summary('s1', { title: 'First' }),
    summary('s2', { title: 'Second' }),
    summary('s3', { title: 'Third' }),
    summary('child', { title: 'Child', parentId: s1, origin: 'subagent' }),
    summary('loose1', { title: 'Loose One', cwd: '/host/loose' }),
    summary('loose2', { title: 'Loose Two', cwd: '/host/loose' }),
  ]
  let workspaceRows: WorkspaceView[] = [
    { workspaceId: wsId('ws-repo'), path: '/host/repo', title: 'Repo', sessionIds: [s1, s2, s3], createdAt: '', updatedAt: '' },
    { workspaceId: wsId('ws-docs'), path: '/host/docs', title: 'Docs', sessionIds: [], createdAt: '', updatedAt: '' },
    { workspaceId: wsId('ws-api'), path: '/host/api', title: 'API', sessionIds: [], createdAt: '', updatedAt: '' },
  ]
  let archived: SessionId[] = []
  let pinned: SessionId[] = []
  const projections: Record<string, SessionProjectionSnapshot> = {}
  let generation = 1
  const workspacePhase: 'pending' | 'ready' = 'ready'

  const sessions = {
    list: {
      getSnapshot: (): SessionListState => ({
        ids: rows.map(r => r.id),
        byId: Object.fromEntries(rows.map(r => [r.id, r])),
        phase: 'ready',
        projectionsBySession: projections,
      }),
      subscribe: subscribe(sessionListeners),
    },
    refresh: vi.fn(async () => {}),
    refreshProjections: vi.fn(async (_id: SessionId) => {}),
    retain: vi.fn(),
    search: vi.fn(async (_query: string, _signal: AbortSignal): Promise<Awaited<ReturnType<HostClient['sessions']['search']>>> => ({ ok: true, value: { items: [], hasMore: false } })),
    subagentAddress: vi.fn(),
  }

  const workspaces = {
    list: {
      getSnapshot: () => ({
        items: workspaceRows,
        archivedSessionIds: archived,
        pinnedSessionIds: pinned,
        state: 'idle' as const,
        phase: workspacePhase,
        error: null,
      }),
      subscribe: subscribe(workspaceListeners),
    },
    create: vi.fn(async (input: { path: string }): Promise<WorkspaceView> => {
      const existing = workspaceRows.find(item => item.path === input.path)
      if (existing !== undefined) return existing
      const created: WorkspaceView = {
        workspaceId: wsId(`ws-${input.path.split('/').at(-1) ?? 'new'}`),
        path: input.path,
        title: input.path.split('/').at(-1) || input.path,
        sessionIds: [],
        createdAt: '',
        updatedAt: '',
      }
      workspaceRows = [created, ...workspaceRows]
      emit(workspaceListeners)
      return created
    }),
    rename: vi.fn(async (workspaceId: WorkspaceId, title: string): Promise<WorkspaceView> => {
      workspaceRows = workspaceRows.map(item => item.workspaceId === workspaceId ? { ...item, title } : item)
      emit(workspaceListeners)
      return workspaceRows.find(item => item.workspaceId === workspaceId)!
    }),
    delete: vi.fn(async (workspaceId: WorkspaceId): Promise<void> => {
      workspaceRows = workspaceRows.filter(item => item.workspaceId !== workspaceId)
      emit(workspaceListeners)
    }),
    insertBefore: vi.fn(async (workspaceId: WorkspaceId, beforeWorkspaceId?: WorkspaceId): Promise<void> => {
      const moving = workspaceRows.find(item => item.workspaceId === workspaceId)!
      const without = workspaceRows.filter(item => item.workspaceId !== workspaceId)
      const at = beforeWorkspaceId === undefined ? without.length : without.findIndex(item => item.workspaceId === beforeWorkspaceId)
      workspaceRows = [...without.slice(0, at), moving, ...without.slice(at)]
      emit(workspaceListeners)
    }),
    archiveSession: vi.fn(async (id: SessionId) => {
      archived = [...archived, id]
      pinned = pinned.filter(entry => entry !== id)
      emit(workspaceListeners)
    }),
    unarchiveSession: vi.fn(async (id: SessionId) => {
      archived = archived.filter(entry => entry !== id)
      emit(workspaceListeners)
    }),
    pinSession: vi.fn(async (id: SessionId) => {
      if (!pinned.includes(id)) pinned = [id, ...pinned]
      emit(workspaceListeners)
    }),
    unpinSession: vi.fn(async (id: SessionId) => {
      pinned = pinned.filter(entry => entry !== id)
      emit(workspaceListeners)
    }),
    insertSessionBefore: vi.fn(async (workspaceId: WorkspaceId, sessionId: SessionId, beforeSessionId?: SessionId): Promise<WorkspaceView> => {
      workspaceRows = workspaceRows.map((ws) => {
        if (ws.workspaceId !== workspaceId) return ws
        const without = ws.sessionIds.filter(id => id !== sessionId)
        const at = beforeSessionId === undefined ? without.length : without.indexOf(beforeSessionId)
        return { ...ws, sessionIds: [...without.slice(0, at), sessionId, ...without.slice(at)] }
      })
      emit(workspaceListeners)
      return workspaceRows.find(ws => ws.workspaceId === workspaceId)!
    }),
  }

  const directoryPicker = {
    list: vi.fn(async (path?: string, _signal?: AbortSignal) => ({
      ok: true as const,
      value: makeListing(path ?? '/host', [
        { name: '.config', hidden: true },
        { name: 'projects' },
        { name: 'sandbox' },
      ]),
    })),
    createDirectory: vi.fn(async (path: string, name: string) => ({
      ok: true as const,
      value: `${path === '/' ? '' : path}/${name}`,
    })),
    pick: vi.fn(),
  }

  const client = {
    key: ref.host,
    sessions,
    workspaces,
    state: { getSnapshot: () => ({ status: 'connected', generation }), subscribe: subscribe(connectionListeners) },
    remote: {
      schedule: { catalog: vi.fn(async () => ({ ok: true as const, value: [] })) },
      directoryPicker,
    },
  } as unknown as HostClient

  const selection: RemoteFeatureSelection = { ref, client, binding: {} as never }
  const hosts = {
    current: () => selection,
    active: () => client,
    list: () => [client],
    subscribe: subscribe(topologyListeners),
  }
  const notice = { set: vi.fn() }
  let controller!: RemoteSessionsBrowserController
  await ctx.plugin({
    name: 'sessions-workspaces-test-owner',
    apply(owner: Context) {
      controller = new RemoteSessionsBrowserController(
        { ctx: owner, hosts, notice, subscribeLocale: listener => locale.subscribe(listener) },
        { home: () => '/host', directory: () => '/host/repo' },
      )
      owner.effect(() => () => { controller.dispose() })
    },
  })

  const onSelect = vi.fn()
  const report = vi.fn()
  const open = (signal?: AbortSignal) => { controller.open(client, ref, onSelect, signal) }
  const latest = () => overlays.list().find(entry => entry.id === 'mayfly.sessions')!
  const text = () => JSON.stringify(latest()?.node)
  const event = async (ev: MayflyUiEvent, signal = new AbortController().signal) => {
    const entry = latest()
    const prepared = await entry.events.prepare(ev, {
      surfaceId: entry.id,
      source: entry.source,
      revision: entry.revision,
      operationId: 'ws-test',
      signal,
      report,
    })
    prepared.publish()
    return prepared.reply
  }
  const flush = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise<void>(resolve => { setImmediate(resolve) })
  }

  const expectFitsAllWidths = () => {
    const components = fakeMayflyComponents()
    for (const width of [1, 2, 8, 12, 30, 60, 100, 160]) {
      const compiled = compileMayflyUiNode(latest().node, {
        components,
        colors: plainColors(),
        getViewport: () => ({ columns: width, rows: 30 }),
        screenMode: 'alternate',
        emit() {},
      })
      expect(compiled.ok).toBe(true)
      const rendered = (compiled.ok ? compiled.value.component : compiled.errorComponent).render(width)
      for (const row of rendered) expect(components.visibleWidth(row), `${width}: ${row}`).toBeLessThanOrEqual(width)
    }
  }

  return {
    ctx,
    overlays,
    locale,
    client,
    controller,
    sessions,
    workspaces,
    directoryPicker,
    report,
    open,
    latest,
    text,
    event,
    flush,
    expectFitsAllWidths,
    setArchived(ids: string[]) { archived = ids.map(SessionId); emit(workspaceListeners) },
    setPinned(ids: string[]) { pinned = ids.map(SessionId); emit(workspaceListeners) },
    setRows(next: SessionSummary[]) { rows = next; emit(sessionListeners) },
    reconnect() { generation += 1; emit(connectionListeners) },
  }
}

describe('Sessions Pin/Unpin & Reorder', () => {
  it('pins and unpins sessions on list and detail, orders pinned rows first, and blocks archived pins', async () => {
    const f = await createWorkspacesFixture()
    f.open()
    await f.flush()

    // Initially s1 (First), s2 (Second), s3 (Third) in workspace order.
    expect(f.text().indexOf('"label":"First"')).toBeLessThan(f.text().indexOf('"label":"Second"'))
    expect(f.text().indexOf('"label":"Second"')).toBeLessThan(f.text().indexOf('"label":"Third"'))

    // Pin s3 from the list -> s3 moves to top with pinned badge and star.
    expect(await f.event(activateListAction('sessions', 'pin-toggle', 's3'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.pinSession).toHaveBeenCalledWith('s3')
    expect(f.text().indexOf('"label":"Third"')).toBeLessThan(f.text().indexOf('"label":"First"'))
    expect(f.text()).toContain('pinned')
    expect(f.text()).toContain('★ ')

    // Open s3 detail and unpin from detail page.
    expect(await f.event(acceptRow('sessions', 's3'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('Unpin session')
    expect(await f.event(activatePlain('session-detail-actions', 'pin-detail'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.unpinSession).toHaveBeenCalledWith('s3')
    expect(f.text()).toContain('Pin session')
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text().indexOf('"label":"First"')).toBeLessThan(f.text().indexOf('"label":"Third"'))

    // Archived sessions report unavailableActions on list and refuse direct pin calls.
    f.setArchived(['s2'])
    expect(f.text()).toContain('Unarchive session first')
    expect(await f.event(activateListAction('sessions', 'pin-toggle', 's2'))).toEqual({
      kind: 'failed',
      message: 'Unarchive session first',
    })

    // Pinning in Other sessions orders by pinnedSessionIds rank.
    await f.event({ kind: 'tab-change', pagePath: [], controlId: 'session-rail', tabId: 'workspace:unregistered' })
    f.setPinned(['loose2', 'loose1'])
    expect(f.text().indexOf('"id":"loose2"')).toBeLessThan(f.text().indexOf('"id":"loose1"'))

    // Surface pin failure cleanly.
    f.workspaces.unpinSession.mockRejectedValueOnce(new Error('pin store locked'))
    expect(await f.event(activateListAction('sessions', 'pin-toggle', 'loose2'))).toEqual({
      kind: 'failed',
      message: 'pin store locked',
    })
    // Unknown row id is a no-op.
    expect(await f.event(activateListAction('sessions', 'pin-toggle', 'missing'))).toEqual({ kind: 'completed' })
    expect(remoteSessionListFacts(summary('p'), { current: false, archived: false, pinned: true, reminders: new Set(), now: 1000 }).pinned).toBe(true)
    expect(remoteSessionListFacts(summary('p'), { current: false, archived: true, pinned: true, reminders: new Set(), now: 1000 }).pinned).toBeUndefined()
  })

  it('reorders sessions within pinned and unpinned partitions and enforces availability reasons', async () => {
    const f = await createWorkspacesFixture()
    f.open()
    await f.flush()

    // Move s1 down (before s3), then down again (to the end: undefined).
    expect(await f.event(activateListAction('sessions', 'session-move-down', 's1'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertSessionBefore).toHaveBeenLastCalledWith('ws-repo', 's1', 's3')
    expect(await f.event(activateListAction('sessions', 'session-move-down', 's1'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertSessionBefore).toHaveBeenLastCalledWith('ws-repo', 's1', undefined)

    // Move s1 back up (before s3).
    expect(await f.event(activateListAction('sessions', 'session-move-up', 's1'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertSessionBefore).toHaveBeenLastCalledWith('ws-repo', 's1', 's3')

    // Top/bottom bounds refuse move.
    expect(await f.event(activateListAction('sessions', 'session-move-up', 's2'))).toEqual({
      kind: 'failed',
      message: 'Already at the top',
    })
    expect(await f.event(activateListAction('sessions', 'session-move-down', 's3'))).toEqual({
      kind: 'failed',
      message: 'Already at the bottom',
    })

    // Subagent child cannot be reordered independently.
    expect(await f.event(activateListAction('sessions', 'session-move-up', 'child'))).toEqual({
      kind: 'failed',
      message: 'Subagent sessions follow their parent',
    })

    // Pinned partition reorders independently of unpinned partition.
    f.setPinned(['s3', 's2'])
    // Current workspace sessionIds is [s2, s1, s3], so pinned order in workspace is [s2, s3].
    expect(await f.event(activateListAction('sessions', 'session-move-up', 's3'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertSessionBefore).toHaveBeenLastCalledWith('ws-repo', 's3', 's2')

    // Failure during reorder is reported cleanly.
    f.workspaces.insertSessionBefore.mockRejectedValueOnce(new Error('move conflict'))
    expect(await f.event(activateListAction('sessions', 'session-move-down', 's3'))).toEqual({
      kind: 'failed',
      message: 'move conflict',
    })

    // Search results disable reordering.
    f.sessions.search.mockResolvedValueOnce({ ok: true, value: { items: [{ sessionId: SessionId('s1'), snippet: 'hit' }], hasMore: false } })
    await f.event(activateForm('search', 'content-search', 'query', 'hit'))
    expect(await f.event(activateListAction('sessions', 'session-move-up', 's1'))).toEqual({
      kind: 'failed',
      message: 'Clear search to reorder sessions',
    })

    // Other sessions disable reordering.
    await f.event({ kind: 'tab-change', pagePath: [], controlId: 'session-rail', tabId: 'workspace:unregistered' })
    expect(await f.event(activateListAction('sessions', 'session-move-up', 'loose1'))).toEqual({
      kind: 'failed',
      message: 'Session is not in a registered workspace',
    })
    expect(await f.event(activateListAction('sessions', 'session-move-up', 'missing'))).toEqual({ kind: 'completed' })
  })
})

describe('Manage Workspaces secondary page & Remote Directory Picker', () => {
  it('switches workspace scope, renames, reorders, confirms delete, and returns via Escape', async () => {
    const f = await createWorkspacesFixture()
    f.open()
    await f.flush()

    // Press `w` -> Manage Workspaces.
    expect(await f.event(activatePlain('session-actions', 'manage-workspaces'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('Manage workspaces')
    expect(f.text()).toContain('~/repo')
    expect(f.text()).toContain('~/docs')
    f.expectFitsAllWidths()

    // Tab-change observations from the background rail are ignored while on a subpage.
    await f.event({ kind: 'tab-change', pagePath: [], controlId: 'session-rail', tabId: 'search:all' })
    expect(f.text()).toContain('Manage workspaces')

    // Reorder workspaces: move Docs up before Repo, then move API down refusal, then move Docs down to middle and end.
    expect(await f.event(activateListAction('workspaces', 'workspace-move-up', 'ws-repo'))).toEqual({
      kind: 'failed',
      message: 'Already at the top',
    })
    expect(await f.event(activateListAction('workspaces', 'workspace-move-down', 'ws-api'))).toEqual({
      kind: 'failed',
      message: 'Already at the bottom',
    })
    expect(await f.event(activateListAction('workspaces', 'workspace-move-up', 'ws-docs'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertBefore).toHaveBeenLastCalledWith('ws-docs', 'ws-repo')
    expect(await f.event(activateListAction('workspaces', 'workspace-move-down', 'ws-docs'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertBefore).toHaveBeenLastCalledWith('ws-docs', 'ws-api')
    expect(await f.event(activateListAction('workspaces', 'workspace-move-down', 'ws-docs'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.insertBefore).toHaveBeenLastCalledWith('ws-docs', undefined)

    f.workspaces.insertBefore.mockRejectedValueOnce(new Error('reorder failed'))
    expect(await f.event(activateListAction('workspaces', 'workspace-move-up', 'ws-docs'))).toEqual({
      kind: 'failed',
      message: 'reorder failed',
    })

    // Rename workspace: validate blank, handle failure, handle unchanged prefill, and rename cleanly.
    expect(await f.event(activateListAction('workspaces', 'workspace-rename', 'ws-docs'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('Rename workspace')
    f.expectFitsAllWidths()
    expect(await f.event(activateForm('workspace-rename-save', 'workspace-rename-form', 'title', '   '))).toMatchObject({
      kind: 'invalid',
    })
    f.workspaces.rename.mockRejectedValueOnce({ rpcError: { code: 'workspace/name-conflict', message: 'Duplicate name' } })
    expect(await f.event(activateForm('workspace-rename-save', 'workspace-rename-form', 'title', 'Repo'))).toEqual({
      kind: 'failed',
      message: 'Duplicate name',
    })
    expect(f.text()).toContain('Duplicate name')
    // Escape from rename returns to Manage Workspaces.
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text()).toContain('Manage workspaces')

    // Reopen rename and save new title; also verify unchanged prefill works.
    await f.event(activateListAction('workspaces', 'workspace-rename', 'ws-docs'))
    expect(await f.event(activateForm('workspace-rename-save', 'workspace-rename-form', 'title', undefined, 'unchanged'))).toEqual({
      kind: 'completed',
    })
    expect(f.workspaces.rename).toHaveBeenLastCalledWith('ws-docs', 'Docs')
    await f.event(activateListAction('workspaces', 'workspace-rename', 'ws-docs'))
    expect(await f.event(activateForm('workspace-rename-save', 'workspace-rename-form', 'title', '  Documentation  '))).toEqual({
      kind: 'completed',
    })
    expect(f.workspaces.rename).toHaveBeenLastCalledWith('ws-docs', 'Documentation')
    expect(f.text()).toContain('Documentation')

    // Delete workspace: failure + success (including deleting the currently scoped workspace).
    f.workspaces.delete.mockRejectedValueOnce(new Error('delete blocked'))
    expect(await f.event(activateListAction('workspaces', 'workspace-delete', 'ws-api'))).toEqual({
      kind: 'failed',
      message: 'delete blocked',
    })
    expect(await f.event(activateListAction('workspaces', 'workspace-delete', 'ws-repo'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.delete).toHaveBeenCalledWith('ws-repo')

    // Enter on Documentation switches `/sessions` scope to ws-docs and returns to `/sessions`.
    expect(await f.event(acceptRow('workspaces', 'missing'))).toEqual({
      kind: 'failed',
      message: 'Workspace is no longer listed.',
    })
    expect(await f.event(acceptRow('workspaces', 'ws-docs'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('"activeId":"workspace:ws-docs"')

    // Reopen Manage Workspaces, press Esc -> back to `/sessions`, press Esc -> closes overlay.
    await f.event(activatePlain('session-actions', 'manage-workspaces'))
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text()).toContain('content-search')
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.overlays.list()).toEqual([])
  })

  it('browses remote directories, toggles hidden folders, creates folders, jumps to paths, and adopts workspaces', async () => {
    const f = await createWorkspacesFixture()
    f.open()
    await f.flush()
    await f.event(activatePlain('session-actions', 'manage-workspaces'))

    // Press `n` -> opens Remote Directory Picker and lists Host home (`/host`).
    await f.event(activatePlain('workspace-actions', 'workspace-create'))
    await f.flush()
    expect(f.directoryPicker.list).toHaveBeenCalledWith(undefined, expect.any(AbortSignal))
    expect(f.text()).toContain('Select workspace folder')
    expect(f.text()).toContain('projects/')
    expect(f.text()).not.toContain('.config/')
    f.expectFitsAllWidths()

    // Toggle hidden folders (`h`) and refresh (`r`).
    await f.event(activatePlain('directory-picker-actions', 'dir-toggle-hidden'))
    expect(f.text()).toContain('.config/')
    await f.event(activatePlain('directory-picker-actions', 'dir-toggle-hidden'))
    expect(f.text()).not.toContain('.config/')
    await f.event(activatePlain('directory-picker-actions', 'dir-refresh'))
    expect(f.directoryPicker.list).toHaveBeenLastCalledWith('/host', expect.any(AbortSignal))

    // Descend into `projects` (`dir:0`), then ascend via `..` (`DIRECTORY_PARENT_ID`).
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: true,
      value: makeListing('/host/projects', [{ name: 'alpha' }], true),
    })
    expect(await f.event(acceptRow('directories', 'dir:0'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('/host/projects')
    expect(f.text()).toContain('Showing the first 1 directories')
    expect(await f.event(acceptRow('directories', DIRECTORY_PARENT_ID))).toEqual({ kind: 'completed' })
    expect(f.directoryPicker.list).toHaveBeenLastCalledWith('/host', expect.any(AbortSignal))

    // Go to path (`g`): validate blank, handle unreadable error, Escape back to browse, and jump to valid path.
    await f.event(activatePlain('directory-picker-actions', 'dir-go-path'))
    expect(f.text()).toContain('Go to folder')
    f.expectFitsAllWidths()
    expect(await f.event(activateForm('dir-path-submit', 'dir-path-form', 'path', '  '))).toMatchObject({ kind: 'invalid' })
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: false,
      error: { code: 'directory-picker/unreadable', message: 'No such directory' },
    } as never)
    expect(await f.event(activateForm('dir-path-submit', 'dir-path-form', 'path', '/missing'))).toEqual({
      kind: 'failed',
      message: 'No such directory',
    })
    // Escape from go-path returns to browse mode.
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text()).toContain('Select workspace folder')

    await f.event(activatePlain('directory-picker-actions', 'dir-go-path'))
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: true,
      value: makeListing('/host/custom', []),
    })
    expect(await f.event(activateForm('dir-path-submit', 'dir-path-form', 'path', '/host/custom'))).toEqual({ kind: 'completed' })
    expect(f.text()).toContain('/host/custom')

    // New folder (`n`): validate invalid names, handle exists error, Escape back, and create + descend into new folder.
    await f.event(activatePlain('directory-picker-actions', 'dir-new-folder'))
    expect(f.text()).toContain('New folder')
    f.expectFitsAllWidths()
    expect(await f.event(activateForm('dir-create-submit', 'dir-new-folder-form', 'name', '../bad'))).toMatchObject({
      kind: 'invalid',
    })
    f.directoryPicker.createDirectory.mockResolvedValueOnce({
      ok: false,
      error: { code: 'directory-picker/exists', message: 'exists' },
    } as never)
    expect(await f.event(activateForm('dir-create-submit', 'dir-new-folder-form', 'name', 'dup'))).toEqual({
      kind: 'failed',
      message: 'A folder named "dup" already exists.',
    })
    f.directoryPicker.createDirectory.mockRejectedValueOnce(new Error('disk full'))
    expect(await f.event(activateForm('dir-create-submit', 'dir-new-folder-form', 'name', 'boom'))).toEqual({
      kind: 'failed',
      message: 'disk full',
    })
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text()).toContain('Select workspace folder')

    await f.event(activatePlain('directory-picker-actions', 'dir-new-folder'))
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: true,
      value: makeListing('/host/custom/fresh-app', []),
    })
    expect(await f.event(activateForm('dir-create-submit', 'dir-new-folder-form', 'name', 'fresh-app'))).toEqual({
      kind: 'completed',
    })
    expect(f.directoryPicker.createDirectory).toHaveBeenLastCalledWith('/host/custom', 'fresh-app')
    expect(f.text()).toContain('/host/custom/fresh-app')

    // Select current folder (`s`): handle create failure, then succeed and return to Manage Workspaces focused on new workspace.
    f.workspaces.create.mockRejectedValueOnce({ rpcError: { code: 'workspace/invalid-path', message: 'Not a directory' } })
    expect(await f.event(activatePlain('directory-picker-actions', 'dir-select'))).toEqual({
      kind: 'failed',
      message: 'Not a directory',
    })
    expect(await f.event(activatePlain('directory-picker-actions', 'dir-select'))).toEqual({ kind: 'completed' })
    expect(f.workspaces.create).toHaveBeenLastCalledWith({ path: '/host/custom/fresh-app' })
    expect(f.report).toHaveBeenCalledWith({ message: 'Workspace "fresh-app" ready', severity: 'success' })
    expect(f.text()).toContain('Manage workspaces')
    expect(f.text()).toContain('fresh-app')
  })

  it('falls back to manual path entry when directory-picker/unavailable is returned and translates to zh', async () => {
    const f = await createWorkspacesFixture()
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: false,
      error: { code: 'directory-picker/unavailable', message: 'native picker only' },
    } as never)

    f.open()
    await f.flush()
    f.locale.setPreference('zh')
    expect(f.text()).toContain('管理工作区')
    await f.event(activatePlain('session-actions', 'manage-workspaces'))
    expect(f.text()).toContain('新建工作区')

    await f.event(activatePlain('workspace-actions', 'workspace-create'))
    await f.flush()
    expect(f.text()).toContain('按路径添加工作区')
    expect(f.text()).toContain('当前 Host 不支持远程目录浏览')
    f.expectFitsAllWidths()

    expect(await f.event(activateForm('dir-manual-create', 'dir-manual-form', 'path', '   '))).toMatchObject({
      kind: 'invalid',
    })
    expect(await f.event(activateForm('dir-manual-create', 'dir-manual-form', 'path', '/host/external-proj'))).toEqual({
      kind: 'completed',
    })
    expect(f.workspaces.create).toHaveBeenCalledWith({ path: '/host/external-proj' })
    expect(f.text()).toContain('external-proj')

    // Escape in manual-path mode pops directly back to Manage Workspaces in one step.
    f.directoryPicker.list.mockResolvedValueOnce({
      ok: false,
      error: { code: 'directory-picker/unavailable', message: 'native picker only' },
    } as never)
    await f.event(activatePlain('workspace-actions', 'workspace-create'))
    await f.flush()
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(f.text()).toContain('external-proj')
    expect(f.text()).not.toContain('dir-manual-form')
  })

  it('fences superseded directory scans, createDirectory unavailable, caller aborts, and reconnects', async () => {
    const f = await createWorkspacesFixture()
    const caller = new AbortController()
    f.open(caller.signal)
    await f.flush()
    await f.event(activatePlain('session-actions', 'manage-workspaces'))

    const slowScan = deferred<Awaited<ReturnType<typeof f.directoryPicker.list>>>()
    let capturedSignal: AbortSignal | undefined
    f.directoryPicker.list.mockImplementationOnce((_path, sig) => {
      capturedSignal = sig
      return slowScan.promise
    })
    await f.event(activatePlain('workspace-actions', 'workspace-create'))
    expect(capturedSignal?.aborted).toBe(false)

    // Guard actions while listing is still undefined.
    expect(await f.event(activatePlain('directory-picker-actions', 'dir-select'))).toMatchObject({ kind: 'failed' })
    expect(await f.event(activatePlain('directory-picker-actions', 'dir-new-folder'))).toMatchObject({ kind: 'failed' })

    // Escaping out of the picker aborts the in-flight Host directory scan!
    await f.event({ kind: 'dismiss', pagePath: [] })
    expect(capturedSignal?.aborted).toBe(true)
    slowScan.resolve({ ok: true, value: makeListing('/host', []) })
    await f.flush()
    expect(f.text()).toContain('Manage workspaces')

    // Reopen picker, test thrown list error & createDirectory returning directory-picker/unavailable.
    f.directoryPicker.list.mockRejectedValueOnce(new Error('network reset'))
    await f.event(activatePlain('workspace-actions', 'workspace-create'))
    await f.flush()
    expect(f.text()).toContain('network reset')

    await f.event(activatePlain('directory-picker-actions', 'dir-refresh'))
    await f.flush()
    await f.event(activatePlain('directory-picker-actions', 'dir-new-folder'))
    f.directoryPicker.createDirectory.mockResolvedValueOnce({
      ok: false,
      error: { code: 'directory-picker/unavailable', message: 'switched to native' },
    } as never)
    expect(await f.event(activateForm('dir-create-submit', 'dir-new-folder-form', 'name', 'sub'))).toEqual({
      kind: 'completed',
    })
    expect(f.text()).toContain('dir-manual-form')

    // Reconnect mid-createWorkspace fences late settlement cleanly.
    const pendingCreate = deferred<WorkspaceView>()
    f.workspaces.create.mockReturnValueOnce(pendingCreate.promise)
    const inflight = f.event(activateForm('dir-manual-create', 'dir-manual-form', 'path', '/host/late'))
    await f.flush()
    f.reconnect()
    pendingCreate.resolve({ workspaceId: wsId('late'), path: '/host/late', title: 'late', sessionIds: [], createdAt: '', updatedAt: '' })
    expect(await inflight).toBeUndefined()
    expect(f.overlays.list()).toEqual([])
  })
})
