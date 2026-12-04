import { beforeEach, describe, expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { HostKey, type HostClient, type HostConnectionState } from '../../src/client/types.ts'
import type { RemoteFeatureContext, RemoteFeatureSelection } from '../../src/app/features.ts'
import { mountPlanFeature } from '../../src/app/features/plan.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'
import { MODE_LIST_ID } from '../../src/interaction/mode-model.ts'
import type { MayflyUiActionEvent, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import { flush, submissionFixture, wire } from './editor-feature-fixture.ts'

const browserMock = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: browserMock.open }))

interface CommandDefinition {
  readonly name: string
  readonly description: string
  readonly scope?: 'sessionless' | 'session'
  readonly input?: { readonly hint?: string }
  execute(rawInput: string, signal?: AbortSignal): Promise<void>
}

interface KeymapBinding {
  readonly id: string
  readonly keys: readonly string[]
  readonly scope: string
  readonly description: string
  handler(): void
}

function fixture(options: {
  readonly session?: boolean
  readonly plan?: unknown
  readonly access?: 'interactive' | 'resumable' | 'readonly'
  readonly kind?: 'primary' | 'subagent' | 'btw'
  readonly origin?: 'subagent'
  readonly withEnsure?: boolean
  readonly withOpenPermissions?: boolean
} = {}) {
  let snapshot: unknown = options.plan
  const projectionListeners = new Set<() => void>()
  const unsubscribeProjection = vi.fn()
  const subscribeProjection = vi.fn((listener: () => void) => {
    projectionListeners.add(listener)
    return () => {
      projectionListeners.delete(listener)
      unsubscribeProjection()
    }
  })
  const projection = {
    getSnapshot: vi.fn(() => snapshot),
    subscribe: subscribeProjection,
  }
  const makeExtraProjection = (initial: unknown) => {
    let val = initial
    const listeners = new Set<() => void>()
    return {
      getSnapshot: () => val,
      subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      set: (next: unknown) => { val = next; for (const listener of listeners) listener() },
      listeners,
    }
  }
  const permissionsProjection = makeExtraProjection({ currentValue: 'default' })
  const agentTeamProjection = makeExtraProjection({ enabled: false, tasks: [] })
  const subagentProjection = makeExtraProjection(null)
  const modelSelectionProjection = makeExtraProjection({ next: { provider: 'deepseek', model: 'chat' }, lastUsed: null })
  const events = new Map<string, Set<(...args: unknown[]) => void>>()
  const stateListeners = new Set<() => void>()
  let connection = 1
  let statusKind: HostConnectionState['status'] = 'connected'
  const permissionDetails = vi.fn(async (_request: unknown, _signal?: AbortSignal): Promise<unknown> => ({ ok: true, value: { yolo: false, specs: {} } }))
  const permissionCatalog = vi.fn(async (): Promise<unknown> => ({
    ok: true,
    value: {
      defaultPreset: 'default',
      defaultOptions: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }],
      options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }],
    },
  }))
  const setTeamEnabled = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ ok: true, value: undefined }))
  const executeNative = vi.fn(async (_id: unknown, _line: string, _attachments: readonly unknown[], _signal: AbortSignal): Promise<unknown> => ({ ok: true, value: { result: { kind: 'success' } } }))
  const client = {
    key: HostKey('local'),
    sessions: options.origin === undefined ? undefined : {
      list: {
        getSnapshot: () => ({ byId: { 'session-1': { origin: options.origin } } }),
        subscribe: () => () => {},
      },
    },
    state: { getSnapshot: () => ({ status: statusKind, generation: connection }), subscribe: vi.fn((listener: () => void) => { stateListeners.add(listener); return () => { stateListeners.delete(listener) } }) },
    remote: {
      commands: { execute: executeNative },
      agentTeams: { setEnabled: setTeamEnabled },
      permissionPresets: { catalog: permissionCatalog },
      mayflyHost: { capabilities: async () => ({ ok: true, value: { features: ['permissionCatalogDetails'] } }), permissionCatalogDetails: permissionDetails },
      $on: (event: string, listener: (...args: unknown[]) => void) => {
        const listeners = events.get(event) ?? new Set<(...args: unknown[]) => void>()
        events.set(event, listeners)
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    },
  } as unknown as HostClient
  const faceOf = vi.fn((key: string) => {
    if (key === 'permissions') return permissionsProjection
    if (key === 'agentTeam') return agentTeamProjection
    if (key === 'subagent') return subagentProjection
    if (key === 'modelSelection') return modelSelectionProjection
    return projection
  })
  const selection: RemoteFeatureSelection = {
    access: options.access,
    ...options.kind === undefined ? {} : { kind: options.kind },
    ref: { host: HostKey('local'), sessionId: SessionId('session-1') },
    client,
    binding: { session: { command: executeNative, projections: { faceOf } } },
  } as unknown as RemoteFeatureSelection
  let selected: RemoteFeatureSelection | undefined = options.session === false ? undefined : selection
  const topologyListeners = new Set<() => void>()
  let clients: readonly HostClient[] = [client]
  let active: HostClient | undefined = client
  const hosts = {
    list: vi.fn((): readonly HostClient[] => clients),
    active: () => active,
    current: vi.fn((): RemoteFeatureSelection | undefined => selected),
    subscribe: vi.fn((listener: () => void) => {
      topologyListeners.add(listener)
      return () => { topologyListeners.delete(listener) }
    }),
  }
  const fireTopology = (): void => { for (const listener of [...topologyListeners]) listener() }
  const notice = { set: vi.fn() }
  const entries = new Map<string, CommandDefinition>()
  const unregisterCommand = vi.fn()
  const registerCommand = vi.fn((definition: CommandDefinition) => {
    entries.set(definition.name, definition)
    return () => {
      entries.delete(definition.name)
      unregisterCommand()
    }
  })
  const status = { set: vi.fn(), dispose: vi.fn() }
  const registerStatus = vi.fn(() => status)
  const unregisterKey = vi.fn()
  const registerKeymap = vi.fn((_bindings: readonly KeymapBinding[]) => unregisterKey)
  const locale = {
    register: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    translate: vi.fn((_namespace: string, key: string) => key),
  }
  const effect = vi.fn((callback: () => unknown) => {
    const dispose = callback()
    return () => { if (typeof dispose === 'function') dispose() }
  })
  const focusOverlay = vi.fn(() => false)
  const panels: Array<{ options: RemoteBrowserOptions, refresh: ReturnType<typeof vi.fn<() => void>>, close: ReturnType<typeof vi.fn<() => void>>, closed: boolean }> = []
  browserMock.open.mockImplementation((_ctx: unknown, browserOptions: RemoteBrowserOptions) => {
    const panel = {
      options: browserOptions,
      refresh: vi.fn(),
      closed: false,
      close: vi.fn(() => {
        if (panel.closed) return
        panel.closed = true
        browserOptions.onClosed?.()
      }),
    }
    panels.push(panel)
    return panel
  })
  const emit = vi.fn()
  const ctx = {
    effect,
    emit,
    inject: vi.fn((_dependencies: readonly string[], callback: (scope: { mayflyLocale: typeof locale, effect: typeof effect }) => void) => {
      callback({ mayflyLocale: locale, effect })
    }),
    get: vi.fn(() => undefined),
    mayflyLocale: locale,
    mayflyOverlays: { focus: focusOverlay },
    mayflyStatus: { register: registerStatus },
    mayflyKeymap: { register: registerKeymap },
  }
  const localeListeners = new Set<() => void>()
  let pendingPlan: boolean | undefined = false
  let pendingTeam = false
  const startupPlan = { pending: () => pendingPlan, set: vi.fn((active: boolean) => { pendingPlan = active; fireTopology() }) }
  const startupTeam = { pending: () => pendingTeam, set: vi.fn((enabled: boolean) => { pendingTeam = enabled; fireTopology() }) }
  const ensureSession = vi.fn(async () => {
    selected = selection
    fireTopology()
    return selection
  })
  const preparePrompt = vi.fn(async () => {})
  const openPermissions = vi.fn(async () => {})
  const context = {
    startupPlan,
    startupTeam,
    ...options.withEnsure === false ? {} : { ensureSession, preparePrompt },
    ...options.withOpenPermissions === false ? {} : { openPermissions },
    ctx,
    hosts,
    notice,
    commands: { register: registerCommand },
    t: vi.fn((key: string) => key),
    subscribeLocale: vi.fn((listener: () => void) => { localeListeners.add(listener); return () => { localeListeners.delete(listener) } }),
  } as unknown as RemoteFeatureContext
  /** Resolve the single command registered under `name`. */
  const command = (name: string): CommandDefinition => {
    const registered = entries.get(name)
    if (registered === undefined) throw new Error(`${name} was not registered`)
    return registered
  }
  /** Publish a new plan snapshot through the projection subscription. */
  const emitPlan = (next: unknown): void => {
    snapshot = next
    for (const listener of projectionListeners) listener()
  }
  /** Detach the selected Session, leaving the Host attached. */
  const detach = (): void => {
    selected = undefined
    fireTopology()
  }
  /** Attach the selected Session again after a detach. */
  const attach = (): void => {
    selected = selection
    fireTopology()
  }
  const keymapBinding = (): KeymapBinding => registerKeymap.mock.calls[0]![0][0]!
  const modeEventContext = (signal = new AbortController().signal): MayflyUiEventContext => ({
    surfaceId: 'mayfly.mode', source: [], signal, revision: 1, operationId: 'action', report: vi.fn(),
  })
  const actMode = (selectedId: string, signal = new AbortController().signal) => {
    const event: MayflyUiActionEvent = { kind: 'selection-accept', controlId: MODE_LIST_ID, selectedIds: [selectedId], pagePath: [] }
    return panels.at(-1)!.options.action!(event, modeEventContext(signal))
  }
  return {
    context,
    client,
    permissionDetails,
    permissionCatalog,
    permissionsProjection,
    permissionsListeners: permissionsProjection.listeners,
    agentTeamProjection,
    subagentProjection,
    modelSelectionProjection,
    setTeamEnabled,
    events,
    stateListeners,
    localeListeners,
    emitLocale: () => { for (const listener of localeListeners) listener() },
    emitPermissions: () => { permissionsProjection.set(permissionsProjection.getSnapshot()) },
    event: (name: string, ...args: unknown[]) => { for (const listener of events.get(name) ?? []) listener(...args) },
    reconnect: () => { connection += 1; statusKind = 'connected'; for (const listener of stateListeners) listener() },
    setConnection: (next: HostConnectionState['status'], bumpGeneration = false) => {
      if (bumpGeneration) connection += 1
      statusKind = next
      for (const listener of stateListeners) listener()
    },
    select: (next: RemoteFeatureSelection | undefined) => { selected = next; fireTopology() },
    hosts: (next: readonly HostClient[], nextActive?: HostClient) => { clients = next; active = nextActive; fireTopology() },
    startupPlan,
    startupTeam,
    ensureSession,
    preparePrompt,
    openPermissions,
    focusOverlay,
    panels,
    actMode,
    modeEventContext,
    clearPending: () => { pendingPlan = undefined; fireTopology() },
    command,
    keymapBinding,
    executeNative,
    notice,
    emit,
    status,
    registerStatus,
    registerKeymap,
    unregisterKey,
    registerCommand,
    unregisterCommand,
    locale,
    projection,
    subscribeProjection,
    unsubscribeProjection,
    emitPlan,
    fireTopology,
    detach,
    attach,
    entries,
    selection,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('mountPlanFeature', () => {
  it('publishes independent plan and yolo status badges immediately for readonly custom permissions without opening a picker', async () => {
    const f = fixture({ plan: { active: true, pending: false }, access: 'readonly' })
    f.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: true, specs: {} } })
    const dispose = mountPlanFeature(f.context)
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-1' }, expect.any(AbortSignal))
    expect(f.status.set).toHaveBeenLastCalledWith({
      kind: 'stack',
      direction: 'row',
      gap: 1,
      children: [
        { node: { kind: 'text', content: 'plan', tone: 'accent' } },
        { node: { kind: 'text', content: 'yolo', tone: 'warning' } },
      ],
    })
    f.emitPlan({ active: false, pending: false })
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'yolo', tone: 'warning' })
    f.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: false, specs: {} } })
    f.emitPermissions()
    await flush()
    expect(f.status.set).toHaveBeenLastCalledWith(null)
    expect(f.executeNative).not.toHaveBeenCalled()
    dispose()
    expect(f.status.dispose).toHaveBeenCalledOnce()
    expect(f.permissionsListeners.size + f.stateListeners.size + f.localeListeners.size).toBe(0)
    expect([...f.events.values()].every(listeners => listeners.size === 0)).toBe(true)
  })

  it('reads sessionless native defaults and refreshes mode status for catalog, default settings, and locale updates', async () => {
    const f = fixture({ session: false })
    f.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: true, specs: {} } })
    const dispose = mountPlanFeature(f.context)
    await flush()
    expect(f.permissionDetails).toHaveBeenLastCalledWith({}, expect.any(AbortSignal))
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'yolo', tone: 'warning' })
    await f.command('plan').execute('')
    await flush()
    expect(f.status.set).toHaveBeenLastCalledWith({
      kind: 'stack',
      direction: 'row',
      gap: 1,
      children: [
        { node: { kind: 'text', content: 'plan…', tone: 'accent' } },
        { node: { kind: 'text', content: 'yolo', tone: 'warning' } },
      ],
    })
    f.locale.translate.mockImplementation((_ns: string, key: string) => key === 'plan…' ? '计划…' : key)
    f.emitLocale()
    expect(f.status.set).toHaveBeenLastCalledWith({
      kind: 'stack',
      direction: 'row',
      gap: 1,
      children: [
        { node: { kind: 'text', content: '计划…', tone: 'accent' } },
        { node: { kind: 'text', content: 'yolo', tone: 'warning' } },
      ],
    })
    const count = f.permissionDetails.mock.calls.length
    for (const ns of ['other', 'permission', 'shell', 'approval']) f.event('settings/document-updated', ns, 2)
    f.event('permission-presets/catalog-changed')
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledTimes(count + 4)
    dispose()
    expect(f.status.dispose).toHaveBeenCalledOnce()
  })

  it('uses newest confirmed permission facts across projection and withdrawn-catalog refreshes', async () => {
    const f = fixture()
    const first = Promise.withResolvers<unknown>()
    f.permissionDetails.mockReturnValueOnce(first.promise)
    const dispose = mountPlanFeature(f.context)
    await flush()
    f.permissionDetails.mockResolvedValueOnce({ ok: true, value: { yolo: false, specs: {} } })
    f.event('permission-presets/catalog-changed')
    await flush()
    const sets = f.status.set.mock.calls.length
    first.resolve({ ok: true, value: { yolo: true, specs: {} } })
    await flush()
    expect(f.status.set).toHaveBeenCalledTimes(sets)
    dispose()
  })

  it.each(['session', 'host', 'connection', 'unload'] as const)('retires old permission reads and queued observers after %s replacement', async change => {
    const f = fixture({ plan: { active: false, pending: false } })
    const answer = Promise.withResolvers<unknown>()
    f.permissionDetails.mockReturnValueOnce(answer.promise)
    const dispose = mountPlanFeature(f.context)
    await flush()
    const projection = [...f.permissionsListeners][0]!
    const catalog = [...f.events.get('permission-presets/catalog-changed')!][0]!
    const signal = f.permissionDetails.mock.calls[0]![1]!
    if (change === 'session') f.select({ ...f.selection, ref: { ...f.selection.ref, sessionId: SessionId('second') } })
    if (change === 'host') { f.select(undefined); f.hosts([], undefined) }
    if (change === 'connection') f.reconnect()
    if (change === 'unload') dispose()
    expect(signal.aborted).toBe(true)
    await flush()
    const sets = f.status.set.mock.calls.length
    const reads = f.permissionDetails.mock.calls.length
    answer.resolve({ ok: true, value: { yolo: true, specs: {} } })
    projection(); catalog()
    await flush()
    expect(f.status.set).toHaveBeenCalledTimes(sets)
    expect(f.permissionDetails).toHaveBeenCalledTimes(reads)
    expect(f.notice.set).not.toHaveBeenCalled()
    dispose()
  })

  it('reads the newly selected Host rather than retaining another Host yolo value', async () => {
    const f = fixture()
    const other = fixture()
    Object.assign(other.client, { key: HostKey('other') })
    other.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: true, specs: {} } })
    const dispose = mountPlanFeature(f.context)
    await flush()
    f.select({ ...other.selection, client: other.client, ref: { host: other.client.key, sessionId: SessionId('other-session') } })
    f.hosts([f.client, other.client], other.client)
    await flush()
    expect(other.permissionDetails).toHaveBeenLastCalledWith({ sessionId: 'other-session' }, expect.any(AbortSignal))
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'yolo', tone: 'warning' })
    dispose()
  })

  it('refuses readonly /plan and Shift+Tab writes and opens readonly /mode without changing startup intent', async () => {
    const f = fixture({ access: 'readonly', plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    await f.command('plan').execute('')
    await f.command('plan').execute('off')
    await f.command('plan').execute('message')
    f.keymapBinding().handler()
    await flush()
    expect(f.executeNative).not.toHaveBeenCalled()
    expect(f.startupPlan.set).not.toHaveBeenCalled()
    expect(f.notice.set).toHaveBeenLastCalledWith('This conversation is read-only', 'error')
    await f.command('mode').execute('')
    expect(f.panels).toHaveLength(1)
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('This conversation is read-only')
    expect(await f.actMode('plan')).toEqual({ kind: 'failed', message: 'This conversation is read-only' })
    dispose()
  })

  it.each(['investigate', 'OFF', 'off extra'])('auto-creates a session on sessionless /plan %s via ensureSession while refusing when un-wired', async input => {
    const unwired = fixture({ session: false, withEnsure: false })
    const disposeUnwired = mountPlanFeature(unwired.context)
    await expect(unwired.command('plan').execute(input)).rejects.toThrow('Send a message first: /plan with a message needs a session')
    disposeUnwired()

    const f = fixture({ session: false })
    const dispose = mountPlanFeature(f.context)
    await f.command('plan').execute(input)
    expect(f.ensureSession).toHaveBeenCalledOnce()
    expect(f.preparePrompt).toHaveBeenCalledExactlyOnceWith(f.selection, expect.any(AbortSignal), 'plan')
    expect(f.executeNative).toHaveBeenCalledExactlyOnceWith(f.selection.ref.sessionId, `/plan ${input}`, [], expect.any(AbortSignal))
    dispose()

    // Editor submit keeps bare /plan and /plan off sessionless
    const f2 = fixture({ session: false })
    const dispose2 = mountPlanFeature(f2.context)
    const create = vi.fn(async () => wire().selected)
    const editor = submissionFixture(undefined, create)
    editor.local.list = () => [{ name: 'plan', description: f2.command('plan').description }]
    editor.local.execute = async invocation => { await f2.command('plan').execute(invocation.rawInput, invocation.signal); return { kind: 'success' } }
    editor.enter('/plan'); await flush()
    editor.enter('/plan off'); await flush()
    expect(create).not.toHaveBeenCalled()
    expect(f2.executeNative).not.toHaveBeenCalled()
    expect(f2.startupPlan.pending()).toBe(false)
    dispose2()
  })

  it('reports the actual native Shift+Tab and /plan returned outcomes with their reference feedback paths', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    for (const kind of ['success', 'error'] as const) {
      f.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind, text: 'native plan outcome' } } })
      await f.command('plan').execute('')
      expect(f.notice.set).toHaveBeenLastCalledWith('native plan outcome', kind === 'error' ? 'error' : 'info')
      f.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind, text: 'native key outcome' } } })
      f.keymapBinding().handler()
      await flush()
      expect(f.notice.set).toHaveBeenLastCalledWith('native key outcome', kind === 'error' ? 'error' : 'success')
    }
    f.executeNative.mockResolvedValueOnce({ ok: true, value: undefined })
    await f.command('plan').execute('')
    expect(f.notice.set).toHaveBeenLastCalledWith('plan mode is unavailable', 'error')
    f.executeNative.mockResolvedValueOnce({ ok: true, value: undefined })
    f.keymapBinding().handler()
    await flush()
    expect(f.notice.set).toHaveBeenLastCalledWith('mode command is unavailable: /plan', 'error')
    dispose()
  })

  it('enables plan intent via Shift+Tab when App has not supplied a previous choice', async () => {
    const f = fixture({ session: false })
    f.clearPending()
    const dispose = mountPlanFeature(f.context)
    f.keymapBinding().handler()
    await flush()
    expect(f.startupPlan.pending()).toBe(true)
    dispose()
  })

  it('retires projection callbacks and queued mode keys before reading or writing state', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    const update = f.subscribeProjection.mock.calls[0]![0]
    const mode = f.command('mode')
    const plan = f.command('plan')
    const key = f.keymapBinding()
    f.detach()
    f.status.set.mockClear()
    update()
    expect(f.status.set).not.toHaveBeenCalled()
    await plan.execute('', AbortSignal.abort())
    dispose()
    await mode.execute('')
    await plan.execute('', AbortSignal.abort())
    key.handler()
    expect(f.startupPlan.set).not.toHaveBeenCalled()
    expect(f.executeNative).not.toHaveBeenCalled()
  })

  it.each(['retire', 'abort'] as const)('contains a rejected native command after %s', async reason => {
    const f = fixture({ plan: { active: false, pending: false } })
    let reject!: (error: unknown) => void
    f.executeNative.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail }))
    const dispose = mountPlanFeature(f.context)
    const abort = new AbortController()
    const pending = f.command('plan').execute('', abort.signal)
    if (reason === 'retire') f.detach()
    else abort.abort()
    reject(new Error('retired native command'))
    await pending
    expect(f.notice.set).not.toHaveBeenCalled()
    dispose()
  })

  it('preserves a string transport rejection as command feedback', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    f.executeNative.mockRejectedValueOnce('transport unavailable')
    await f.command('plan').execute('')
    expect(f.notice.set).toHaveBeenLastCalledWith('transport unavailable', 'error')
    dispose()
  })

  it('registers reference sessionless command metadata and one shared key/status owner', () => {
    const f = fixture()
    const dispose = mountPlanFeature(f.context)
    expect([...f.entries.keys()]).toEqual(['plan', 'mode'])
    expect(f.command('plan')).toMatchObject({ description: 'Enter or leave plan mode for the next session', scope: 'sessionless', input: { hint: '[off|message]' } })
    expect(f.command('mode')).toMatchObject({ description: 'Switch plan mode, swarm mode, tool modules, or permissions', scope: 'sessionless' })
    expect(f.command('mode').input).toBeUndefined()
    expect(f.registerKeymap).toHaveBeenCalledOnce()
    expect(f.keymapBinding()).toMatchObject({ id: 'mayfly.interaction.cycle-mode', keys: ['shift+tab'], scope: 'editor', description: 'Toggle plan mode' })
    expect(f.registerStatus).toHaveBeenCalledExactlyOnceWith({ id: 'mayfly.status.mode', priority: 1 }, null)
    const [namespace, catalog] = (f.locale.register.mock.calls as unknown as [string, { readonly en: Readonly<Record<string, string>>, readonly zh: Readonly<Record<string, string>> }][]).find(([ns]) => ns === 'remote-plan')!
    expect(namespace).toBe('remote-plan')
    expect(Object.keys(catalog.en).sort()).toEqual(Object.keys(catalog.zh).sort())
    expect(catalog.zh['Plan mode on for the next session']).toBe('下一个会话将进入计划模式')
    dispose(); dispose()
    expect(f.entries.size).toBe(0)
    expect(f.unregisterCommand).toHaveBeenCalledTimes(2)
    expect(f.unregisterKey).toHaveBeenCalledOnce()
    expect(f.unsubscribeProjection).toHaveBeenCalledOnce()
  })

  it('admits /plan idempotently and /plan off explicitly through the exact native Session', async () => {
    const f = fixture({ plan: { active: true, pending: false } })
    const dispose = mountPlanFeature(f.context)
    await f.command('plan').execute('')
    await f.command('plan').execute('off')
    await f.command('plan').execute('focus on the parser')
    expect(f.executeNative.mock.calls.map(call => call[1])).toEqual(['/plan', '/plan off', '/plan focus on the parser'])
    expect(f.executeNative.mock.calls.every(call => call[0] === f.selection.ref.sessionId && call[2].length === 0 && call[3] instanceof AbortSignal)).toBe(true)
    expect(f.notice.set).not.toHaveBeenCalled()
    dispose()
  })

  it('cycles Shift+Tab from native active/pending facts', async () => {
    const f = fixture({ plan: { active: true, pending: false } })
    const dispose = mountPlanFeature(f.context)
    f.keymapBinding().handler()
    await flush()
    f.emitPlan({ active: true, pending: true })
    f.keymapBinding().handler()
    await flush()
    f.emitPlan({ active: false, pending: false })
    f.keymapBinding().handler()
    await vi.waitFor(() => { expect(f.executeNative).toHaveBeenCalledTimes(3) })
    expect(f.executeNative.mock.calls.map(call => call[1])).toEqual(['/plan off', '/plan', '/plan'])
    dispose()
  })

  it('stores startup selection only in the App seam and keeps repeated /plan enabled', async () => {
    const f = fixture({ session: false })
    const dispose = mountPlanFeature(f.context)
    await f.command('plan').execute('')
    await f.command('plan').execute('')
    expect(f.startupPlan.pending()).toBe(true)
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'plan…', tone: 'accent' })
    expect(f.notice.set).toHaveBeenLastCalledWith('Plan mode on for the next session', 'info')
    f.keymapBinding().handler()
    await flush()
    expect(f.startupPlan.pending()).toBe(false)
    expect(f.status.set).toHaveBeenLastCalledWith(null)
    f.keymapBinding().handler()
    await flush()
    expect(f.startupPlan.pending()).toBe(true)
    await f.command('plan').execute('off')
    expect(f.startupPlan.pending()).toBe(false)
    expect(f.notice.set).toHaveBeenLastCalledWith('Plan mode off for the next session', 'info')
    dispose()
  })

  it('leaves startup admission to App preparePrompt and never races selection with an async write', async () => {
    const f = fixture({ session: false, plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    await f.command('plan').execute('')
    f.attach(); f.fireTopology()
    expect(f.executeNative).not.toHaveBeenCalled()
    expect(f.startupPlan.pending()).toBe(true)
    f.clearPending()
    f.emitPlan({ active: true, pending: false })
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'plan', tone: 'accent' })
    dispose()
  })

  it('reports absent startup coordination and absent native projection without writing', async () => {
    const startup = fixture({ session: false })
    const context = { ...startup.context }; delete context.startupPlan
    const releaseStartup = mountPlanFeature(context)
    await startup.command('plan').execute('')
    expect(startup.notice.set).toHaveBeenLastCalledWith('plan mode is unavailable', 'error')
    releaseStartup()
    const f = fixture()
    const dispose = mountPlanFeature(f.context)
    f.keymapBinding().handler()
    await flush()
    expect(f.notice.set).toHaveBeenCalledWith('plan mode is unavailable', 'error')
    expect(f.executeNative).not.toHaveBeenCalled()
    dispose()
  })

  it('publishes settled/pending native plan status, hides pending exit, and clears it on detach', () => {
    const f = fixture({ plan: { active: false, pending: true } })
    const dispose = mountPlanFeature(f.context)
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'plan…', tone: 'accent' })
    f.emitPlan({ active: true, pending: false })
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'plan', tone: 'accent' })
    f.emitPlan({ active: true, pending: true })
    expect(f.status.set).toHaveBeenLastCalledWith(null)
    f.emitPlan({ active: false, pending: false })
    expect(f.status.set).toHaveBeenLastCalledWith(null)
    f.emitPlan({ active: true, pending: false })
    f.detach()
    expect(f.status.set).toHaveBeenLastCalledWith(null)
    dispose()
  })

  it('reports native failure/unmatched admissions without replaying command result text', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    f.executeNative.mockResolvedValueOnce({ ok: false, error: { message: 'Host refused' } })
    await f.command('plan').execute('')
    expect(f.notice.set).toHaveBeenLastCalledWith('Host refused', 'error')
    f.executeNative.mockResolvedValueOnce({ ok: true, value: undefined })
    await f.command('plan').execute('')
    expect(f.notice.set).toHaveBeenLastCalledWith('plan mode is unavailable', 'error')
    f.executeNative.mockRejectedValueOnce(new Error('offline'))
    await f.command('plan').execute('')
    expect(f.notice.set).toHaveBeenLastCalledWith('offline', 'error')
    dispose()
  })

  it('fences late native failures after Host selection retirement or caller cancellation', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    let release!: (result: unknown) => void
    f.executeNative.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const dispose = mountPlanFeature(f.context)
    const pending = f.command('plan').execute('')
    f.detach()
    release({ ok: false, error: { message: 'old Host' } })
    await pending
    expect(f.notice.set).not.toHaveBeenCalled()
    f.attach()
    f.executeNative.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const abort = new AbortController()
    const cancelled = f.command('plan').execute('', abort.signal)
    abort.abort()
    release({ ok: false, error: { message: 'cancelled Host' } })
    await cancelled
    expect(f.notice.set).not.toHaveBeenCalled()
    const count = f.executeNative.mock.calls.length
    await f.command('mode').execute('', abort.signal)
    expect(f.executeNative).toHaveBeenCalledTimes(count)
    dispose()
  })

  it('ignores held commands and native completions after unload', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    let release!: (result: unknown) => void
    f.executeNative.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const dispose = mountPlanFeature(f.context)
    const command = f.command('plan')
    const pending = command.execute('')
    dispose()
    release({ ok: false, error: { message: 'unloaded' } })
    await pending
    await command.execute('')
    expect(f.executeNative).toHaveBeenCalledOnce()
    expect(f.notice.set).not.toHaveBeenCalled()
  })

  it('skips automatic permission catalog probes while disconnected and restores yolo on reconnect', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledTimes(1)
    f.setConnection('disconnected', true)
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledTimes(1)
    f.setConnection('connecting', false)
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledTimes(1)
    f.permissionDetails.mockResolvedValueOnce({ ok: true, value: { yolo: true, specs: {} } })
    f.setConnection('connected', false)
    await flush()
    expect(f.permissionDetails).toHaveBeenCalledTimes(2)
    expect(f.status.set).toHaveBeenLastCalledWith({ kind: 'text', content: 'yolo', tone: 'warning' })
    dispose()
  })

  it('opens sessionless /mode quick-switcher for Plan, startupTeam, and Permissions picker', async () => {
    const f = fixture({ session: false })
    f.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: true, specs: {} } })
    const dispose = mountPlanFeature(f.context)
    await f.command('mode').execute('')
    await flush()
    expect(f.panels).toHaveLength(1)
    expect(f.panels[0]!.options.id).toBe('mayfly.mode')
    expect(f.panels[0]!.options.scope).toEqual({ kind: 'app', targetId: 'mayfly.mode' })
    const view1 = JSON.stringify(f.panels[0]!.options.view())
    expect(view1).toContain('Next session modes')
    expect(view1).toContain('Default · yolo')
    expect(view1).not.toContain('Disable agent teamwork?')

    // Focuses existing open panel instead of opening a duplicate
    f.focusOverlay.mockReturnValueOnce(true)
    await f.command('mode').execute('')
    expect(f.panels).toHaveLength(1)

    // Toggle Plan mode (startupPlan)
    expect(await f.actMode('plan')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Plan mode on for the next session' },
    })
    expect(f.startupPlan.pending()).toBe(true)
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('pending')

    // Toggle Agent team (startupTeam)
    expect(await f.actMode('team')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Agent teamwork on for the next session' },
    })
    expect(f.startupTeam.pending()).toBe(true)

    // Open Permissions closes /mode first and opens /permissions
    expect(await f.actMode('permissions')).toEqual({ kind: 'completed' })
    expect(f.panels[0]!.closed).toBe(true)
    expect(f.openPermissions).toHaveBeenCalledOnce()

    // Reopening sessionlessly and attaching a Session closes stale sessionless overlay
    await f.command('mode').execute('')
    expect(f.panels).toHaveLength(2)
    f.attach()
    expect(f.panels[1]!.closed).toBe(true)
    dispose()
  })

  it('opens active-session /mode with Plan, root-only Team with Web confirm, and error/stale fences', async () => {
    const f = fixture({ plan: { active: false, pending: false } })
    const dispose = mountPlanFeature(f.context)
    await f.command('mode').execute('')
    await flush()
    expect(f.panels[0]!.options.scope).toEqual({ kind: 'session', sessionId: 'session-1' })

    // Plan native toggle + fallback success text + refusal + transport rejection
    f.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'success' } } })
    expect(await f.actMode('plan')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Plan mode enabled' },
    })
    f.executeNative.mockResolvedValueOnce({ ok: false, error: { message: 'plan denied' } })
    expect(await f.actMode('plan')).toEqual({ kind: 'failed', message: 'plan denied' })
    f.executeNative.mockResolvedValueOnce({ ok: true, value: undefined })
    expect(await f.actMode('plan')).toEqual({ kind: 'failed', message: 'mode command is unavailable: /plan' })
    f.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'error', text: 'bad state' } } })
    expect(await f.actMode('plan')).toEqual({ kind: 'failed', message: 'bad state' })
    f.executeNative.mockRejectedValueOnce(new Error('offline'))
    expect(await f.actMode('plan')).toEqual({ kind: 'failed', message: 'offline' })

    // Team toggle on root session + confirmDisable when lastUsed != null + error handling
    expect(await f.actMode('team')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Agent teamwork enabled' },
    })
    expect(f.setTeamEnabled).toHaveBeenCalledWith(f.selection.ref.sessionId, true, expect.any(AbortSignal))
    f.agentTeamProjection.set({ enabled: true, tasks: [] })
    f.modelSelectionProjection.set({ next: { provider: 'deepseek', model: 'chat' }, lastUsed: { provider: 'deepseek', model: 'chat' } })
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('Disable agent teamwork?')
    f.setTeamEnabled.mockRejectedValueOnce(new Error('team write failed'))
    expect(await f.actMode('team')).toEqual({ kind: 'failed', message: 'team write failed' })

    // Non-root session disables Agent team and refuses forged accept
    f.subagentProjection.set({ mode: 'continuable', seq: 1 })
    expect(JSON.stringify(f.panels[0]!.options.view())).toContain('Team mode can only be configured on a root session')
    expect(await f.actMode('team')).toEqual({ kind: 'failed', message: 'Team mode can only be configured on a root session' })

    // Reconnect/stale fences in-flight mode write and closes /mode cleanly
    f.subagentProjection.set(null)
    const gate = Promise.withResolvers<unknown>()
    f.setTeamEnabled.mockReturnValueOnce(gate.promise)
    const pending = f.actMode('team')
    f.reconnect()
    gate.resolve({ ok: true, value: undefined })
    expect(await pending).toEqual({ kind: 'cancelled', dismiss: true })
    expect(f.panels[0]!.closed).toBe(true)

    // Pre-aborted caller signal never opens
    await f.command('mode').execute('', AbortSignal.abort())
    expect(f.panels).toHaveLength(1)
    dispose()

    // Handles custom preset, absent startup seams, absent permissions opener, and openPermissions failure
    const bare = fixture({ session: false, withOpenPermissions: false })
    delete (bare.context as { startupPlan?: unknown }).startupPlan
    delete (bare.context as { startupTeam?: unknown }).startupTeam
    const stopBare = mountPlanFeature(bare.context)
    await bare.command('mode').execute('')
    await flush()
    expect(await bare.actMode('plan')).toEqual({ kind: 'failed', message: 'plan mode is unavailable' })
    expect(await bare.actMode('team')).toEqual({ kind: 'failed', message: 'Team mode is unavailable' })
    expect(await bare.actMode('permissions')).toEqual({ kind: 'failed', message: 'Permissions picker is unavailable' })
    stopBare()

    const failing = fixture({ plan: { active: false, pending: false } })
    failing.permissionsProjection.set({ currentValue: 'custom' })
    failing.openPermissions.mockRejectedValueOnce(new Error('permissions unavailable'))
    const stopFailing = mountPlanFeature(failing.context)
    await failing.command('mode').execute('')
    await flush()
    expect(JSON.stringify(failing.panels[0]!.options.view())).toContain('Custom')
    expect(await failing.actMode('permissions')).toEqual({ kind: 'completed' })
    expect(failing.notice.set).toHaveBeenLastCalledWith('permissions unavailable', 'error')
    stopFailing()

    // Live /mode subscription updates, non-selection / empty / unknown actions, aborted plan write,
    // and ensureSession selection race in /plan <message>
    const sub = fixture({ plan: { active: false, pending: false } })
    Object.assign(sub.client, { sessions: { list: { getSnapshot: () => ({ byId: { 'session-1': {} } }), subscribe: (fn: () => void) => { sub.stateListeners.add(fn); return () => { sub.stateListeners.delete(fn) } } } } })
    const stopSub = mountPlanFeature(sub.context)
    await sub.command('mode').execute('')
    await flush()
    sub.emitLocale()
    sub.event('permission-presets/catalog-changed')
    for (const ns of ['other', 'permission', 'shell', 'approval']) sub.event('settings/document-updated', ns, 2)
    sub.permissionsProjection.set({ currentValue: 'custom-unknown' })
    sub.permissionDetails.mockResolvedValue({ ok: true, value: { yolo: true, specs: {} } })
    Object.assign(sub.client.remote, { permissionPresets: {} })
    sub.setConnection('connected', false)
    await flush()
    expect(JSON.stringify(sub.panels[0]!.options.view())).toContain('custom-unknown')
    sub.emitPlan({ active: true, pending: false })
    sub.agentTeamProjection.set({ enabled: true, tasks: [] })
    sub.modelSelectionProjection.set({ next: { provider: 'deepseek', model: 'chat' }, lastUsed: null })
    expect(sub.panels[0]!.refresh).toHaveBeenCalled()

    // No-op events inside mode panel + error without text + pending plan off + team abort reject
    expect(await sub.panels[0]!.options.action!({ kind: 'completion-dismiss', controlId: MODE_LIST_ID, pagePath: [] }, sub.modeEventContext())).toEqual({ kind: 'completed' })
    expect(await sub.panels[0]!.options.action!({ kind: 'selection-accept', controlId: MODE_LIST_ID, selectedIds: [], pagePath: [] }, sub.modeEventContext())).toEqual({ kind: 'completed' })
    expect(await sub.actMode('unknown')).toEqual({ kind: 'completed' })

    sub.emitPlan({ active: false, pending: true })
    sub.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'error' } } })
    expect(await sub.actMode('plan')).toEqual({ kind: 'failed', message: 'plan mode is unavailable' })
    expect(sub.executeNative).toHaveBeenLastCalledWith(sub.selection.ref.sessionId, '/plan off', [], expect.any(AbortSignal))
    sub.executeNative.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'success' } } })
    expect(await sub.actMode('plan')).toEqual({ kind: 'completed', feedback: { severity: 'success', message: 'Plan mode disabled' } })

    // Aborted plan and team actions during await -> cancelled
    const planGate = Promise.withResolvers<unknown>()
    sub.executeNative.mockReturnValueOnce(planGate.promise)
    const abortPlan = sub.actMode('plan')
    sub.reconnect()
    planGate.reject(new Error('late error'))
    expect(await abortPlan).toEqual({ kind: 'cancelled', dismiss: true })
    stopSub()

    // Readonly, missing plan snapshot, rejected team after reconnect, and synchronous close on open
    const ro = fixture({ access: 'readonly', plan: undefined })
    const stopRo = mountPlanFeature(ro.context)
    await ro.command('mode').execute('')
    await flush()
    expect(await ro.actMode('plan')).toEqual({ kind: 'failed', message: 'This conversation is read-only' })
    stopRo()

    const noPlan = fixture({ plan: undefined })
    noPlan.setConnection('connecting', false)
    const stopNoPlan = mountPlanFeature(noPlan.context)
    await noPlan.command('mode').execute('')
    await flush()
    expect(await noPlan.actMode('plan')).toEqual({ kind: 'failed', message: 'plan mode is unavailable' })
    const teamGate = Promise.withResolvers<unknown>()
    noPlan.setTeamEnabled.mockReturnValueOnce(teamGate.promise)
    const abortTeam = noPlan.actMode('team')
    noPlan.reconnect()
    teamGate.reject(new Error('late team err'))
    expect(await abortTeam).toEqual({ kind: 'cancelled', dismiss: true })
    stopNoPlan()

    // Synchronous close inside openRemoteBrowser returns cleanly without subscribing
    const syncClose = fixture({ plan: { active: false, pending: false } })
    const origOpen = browserMock.open.getMockImplementation()!
    browserMock.open.mockImplementationOnce((ctxArg: unknown, opts: RemoteBrowserOptions) => {
      const p = origOpen(ctxArg, opts)
      p.close()
      return p
    })
    const stopSync = mountPlanFeature(syncClose.context)
    await syncClose.command('mode').execute('')
    expect(syncClose.panels[0]!.closed).toBe(true)
    stopSync()

    // Cancelled ensureSession on sessionless /plan <message> returns early before preparePrompt / executeNative
    const raced = fixture({ session: false })
    const raceGate = Promise.withResolvers<RemoteFeatureSelection>()
    raced.ensureSession.mockReturnValueOnce(raceGate.promise)
    const stopRace = mountPlanFeature(raced.context)
    const pendingCmd = raced.command('plan').execute('build')
    raceGate.resolve(raced.selection)
    await pendingCmd
    expect(raced.preparePrompt).not.toHaveBeenCalled()
    expect(raced.executeNative).not.toHaveBeenCalled()
    stopRace()
  })

  it('supports Swarm mode, mayfly-standard team hiding, and mayfly.tools toggles inside /mode', async () => {
    // 1. Sessionless Swarm toggle + default preset hides team + read-only/unavailable settings errors
    const s = fixture({ session: false })
    let pendingSwarm = false
    const startupSwarm = {
      pending: () => pendingSwarm,
      set: vi.fn((enabled: boolean) => { pendingSwarm = enabled }),
    }
    Object.assign(s.context, { startupSwarm })
    let writableSettings = true
    let settingsRevision = 4
    let toolsValue = { todo: true, schedule: true, web: true, goal: true, swarm: false }
    const settingsDescribe = vi.fn(async () => ({
      ok: true,
      value: {
        writable: writableSettings,
        namespaces: [{ ns: 'mayfly', revision: settingsRevision, value: { tools: { ...toolsValue } } }],
      },
    }))
    const settingsMutate = vi.fn(async (_ns: string, ops: ReadonlyArray<{ path: readonly string[], value: unknown }>) => {
      for (const op of ops) {
        const k = op.path[1] as keyof typeof toolsValue
        toolsValue = { ...toolsValue, [k]: Boolean(op.value) }
      }
      settingsRevision += 1
      return { ok: true, value: { revision: settingsRevision } }
    })
    const agentPresetsList = vi.fn(async () => ({
      ok: true,
      value: { presets: [{ id: 'mayfly-standard', isDefault: true }] },
    }))
    Object.assign(s.client.remote, {
      settings: { describe: settingsDescribe, mutate: settingsMutate },
      agentPresets: { list: agentPresetsList },
    })

    const stopS = mountPlanFeature(s.context)
    await s.command('mode').execute('')
    await flush()
    const viewJson = JSON.stringify(s.panels[0]!.options.view())
    expect(viewJson).toContain('"id":"swarm"')
    expect(viewJson).not.toContain('"id":"team"')
    expect(viewJson).toContain('"id":"tool:todo"')
    expect(viewJson).toContain('"id":"tool:web"')

    // Sessionless swarm on & off
    expect(await s.actMode('swarm')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Swarm mode on for the next session' },
    })
    expect(pendingSwarm).toBe(true)
    expect(await s.actMode('swarm')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Swarm mode off for the next session' },
    })
    expect(pendingSwarm).toBe(false)

    // Tool toggles via settings.mutate
    expect(await s.actMode('tool:todo')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: '{label} disabled' },
    })
    expect(settingsMutate).toHaveBeenCalledWith('mayfly', [{ op: 'set', path: ['tools', 'todo'], value: false }], 4)
    expect(await s.actMode('tool:todo')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: '{label} enabled' },
    })

    // Settings mutate error + stale scope cancel + read-only settings + missing mutate
    settingsMutate.mockResolvedValueOnce({ ok: false, error: { message: 'settings conflict' } } as never)
    expect(await s.actMode('tool:web')).toEqual({ kind: 'failed', message: 'settings conflict' })

    const mutateGate = Promise.withResolvers<unknown>()
    settingsMutate.mockReturnValueOnce(mutateGate.promise as never)
    const pendingTool = s.actMode('tool:schedule')
    s.reconnect()
    mutateGate.reject(new Error('late tool err'))
    expect(await pendingTool).toEqual({ kind: 'cancelled', dismiss: true })

    // Reopen with readonly settings
    writableSettings = false
    await s.command('mode').execute('')
    await flush()
    expect(await s.actMode('tool:goal')).toEqual({ kind: 'failed', message: 'Settings are read-only' })

    // Missing settings.mutate returns Settings unavailable
    Object.assign(s.client.remote, { settings: { describe: settingsDescribe } })
    expect(await s.actMode('tool:goal')).toEqual({ kind: 'failed', message: 'Settings unavailable' })

    // Missing startupSwarm returns Swarm mode is unavailable
    delete (s.context as { startupSwarm?: unknown }).startupSwarm
    expect(await s.actMode('swarm')).toEqual({ kind: 'failed', message: 'Swarm mode is unavailable' })
    stopS()

    // 2. Active session Swarm toggle, team refusal when Swarm active, non-root Swarm refusal, and live event refresh
    const a = fixture({ plan: { active: false, pending: false } })
    let swarmEnabled = false
    const sandboxStatus = vi.fn(async () => ({ ok: true, value: { swarmEnabled } }))
    const sandboxAction = vi.fn(async (req: { swarmEnabled?: boolean }) => {
      swarmEnabled = req.swarmEnabled === true
      return { ok: true, value: { action: 'configure-swarm', status: { swarmEnabled }, message: 'ok' } }
    })
    const agentPresetFace = {
      getSnapshot: () => 'standard',
      subscribe: () => () => {},
    }
    const origFaceOf = a.selection.binding.session.projections.faceOf
    a.selection.binding.session.projections.faceOf = vi.fn((key: string) =>
      key === 'agentPreset' ? agentPresetFace : origFaceOf(key as never),
    ) as typeof origFaceOf
    Object.assign(a.client.remote, {
      mayflyHost: {
        capabilities: async () => ({ ok: true, value: { features: ['permissionCatalogDetails', 'sandbox'] } }),
        permissionCatalogDetails: a.permissionDetails,
        sandboxStatus,
        sandboxAction,
      },
      settings: { describe: settingsDescribe, mutate: settingsMutate },
    })
    const swarmListeners = new Set<() => void>()
    Object.assign(a.context.ctx, {
      on: (name: string, fn: () => void) => {
        if (name === 'mayfly/swarm-state-changed') swarmListeners.add(fn)
        return () => { swarmListeners.delete(fn) }
      },
    })
    const stopA = mountPlanFeature(a.context)
    await a.command('mode').execute('')
    await flush()
    expect(await a.actMode('swarm')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Swarm mode enabled' },
    })
    expect(sandboxAction).toHaveBeenCalledWith(
      { sessionId: a.selection.ref.sessionId, action: 'configure-swarm', swarmEnabled: true },
      expect.any(AbortSignal),
    )
    // With Swarm active, enabling Agent team inside /mode is refused
    expect(await a.actMode('team')).toEqual({
      kind: 'failed',
      message: 'Swarm mode is active; run /swarm off first',
    })
    // Disable swarm -> success
    expect(await a.actMode('swarm')).toEqual({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Swarm mode disabled' },
    })
    // Swarm action error & stale reconnect cancel
    sandboxAction.mockRejectedValueOnce(new Error('swarm denied'))
    expect(await a.actMode('swarm')).toEqual({ kind: 'failed', message: 'swarm denied' })
    const swarmGate = Promise.withResolvers<unknown>()
    sandboxAction.mockReturnValueOnce(swarmGate.promise as never)
    const pendingSwarmAct = a.actMode('swarm')
    a.reconnect()
    swarmGate.reject(new Error('late swarm err'))
    expect(await pendingSwarmAct).toEqual({ kind: 'cancelled', dismiss: true })

    // Live mayfly settings/document-updated and mayfly/swarm-state-changed refresh metadata
    await a.command('mode').execute('')
    await flush()
    a.event('settings/document-updated', 'mayfly', 10)
    for (const fn of swarmListeners) fn()
    await flush()
    stopA()

    // Active mayfly-cloud session also hides Agent team inside /mode
    const cloudMode = fixture({ plan: { active: false, pending: false } })
    const cloudPresetFace = {
      getSnapshot: () => 'mayfly-cloud',
      subscribe: () => () => {},
    }
    const origCloudFaceOf = cloudMode.selection.binding.session.projections.faceOf
    cloudMode.selection.binding.session.projections.faceOf = vi.fn((key: string) =>
      key === 'agentPreset' ? cloudPresetFace : origCloudFaceOf(key as never),
    ) as typeof origCloudFaceOf
    Object.assign(cloudMode.client.remote, {
      mayflyHost: {
        capabilities: async () => ({ ok: true, value: { features: ['permissionCatalogDetails', 'sandbox'] } }),
        permissionCatalogDetails: cloudMode.permissionDetails,
        sandboxStatus: async () => ({ ok: true, value: { swarmEnabled: true } }),
        sandboxAction,
      },
      settings: { describe: settingsDescribe, mutate: settingsMutate },
    })
    const stopCloudMode = mountPlanFeature(cloudMode.context)
    await cloudMode.command('mode').execute('')
    await flush()
    const cloudViewJson = JSON.stringify(cloudMode.panels[0]!.options.view())
    expect(cloudViewJson).toContain('"id":"swarm"')
    expect(cloudViewJson).not.toContain('"id":"team"')
    expect(cloudViewJson).toContain('"id":"tool:schedule"')
    expect(cloudViewJson).toContain('"id":"tool:goal"')
    stopCloudMode()

    // Non-root session refuses Swarm toggle
    const sub = fixture({ kind: 'subagent', plan: { active: false, pending: false } })
    Object.assign(sub.client.remote, {
      mayflyHost: {
        capabilities: async () => ({ ok: true, value: { features: ['sandbox'] } }),
        sandboxStatus: async () => ({ ok: true, value: { swarmEnabled: false } }),
        sandboxAction,
      },
    })
    const stopSub2 = mountPlanFeature(sub.context)
    await sub.command('mode').execute('')
    await flush()
    expect(await sub.actMode('swarm')).toEqual({
      kind: 'failed',
      message: 'Swarm mode can only be configured on a root session',
    })
    stopSub2()

    // Metadata probe failures degrade gracefully without breaking /mode
    const degraded = fixture({ plan: { active: false, pending: false } })
    Object.assign(degraded.client.remote, {
      settings: { describe: vi.fn(async () => { throw new Error('settings probe failed') }) },
      agentPresets: { list: vi.fn(async () => { throw new Error('presets probe failed') }) },
      permissionPresets: { catalog: vi.fn(async () => { throw new Error('catalog probe failed') }) },
      mayflyHost: {
        capabilities: vi.fn(async () => { throw new Error('capabilities probe failed') }),
        permissionCatalogDetails: degraded.permissionDetails,
        sandboxStatus: vi.fn(async () => { throw new Error('status probe failed') }),
      },
    })
    const stopDegraded = mountPlanFeature(degraded.context)
    await degraded.command('mode').execute('')
    await flush()
    expect(JSON.stringify(degraded.panels[0]!.options.view())).not.toContain('"id":"swarm"')
    stopDegraded()

    // Sandbox status rejection after capable probe keeps /mode usable
    const statusFail = fixture({ plan: { active: false, pending: false } })
    Object.assign(statusFail.client.remote, {
      mayflyHost: {
        capabilities: vi.fn(async () => ({ ok: true, value: { features: ['sandbox'] } })),
        permissionCatalogDetails: statusFail.permissionDetails,
        sandboxStatus: vi.fn(async () => { throw new Error('status read failed') }),
      },
    })
    const stopStatusFail = mountPlanFeature(statusFail.context)
    await statusFail.command('mode').execute('')
    await flush()
    expect(JSON.stringify(statusFail.panels[0]!.options.view())).toContain('"id":"swarm"')
    stopStatusFail()
  })
})
