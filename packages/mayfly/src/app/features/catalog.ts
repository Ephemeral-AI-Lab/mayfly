/**
 * Construction-frozen Host MCP/tool catalogs, live `mcpManager.watch` status &
 * non-blocking disconnect/load notices, CRUD + probe/restart controls, and
 * resource browsers.
 *
 * @module @ephemeral-ai/mayfly/app/features/catalog
 */

import { RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import type { SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { McpManagedServerStatus, McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { MayflyMcpCatalog, MayflyMcpServer, MayflyToolCatalog, MayflyToolSchema } from '@ephemeral-ai/mayfly-host/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MayflyTranslate, MayflyUiActionEvent, MayflyUiActionReply, MayflyUiObservationEvent, MayflySubmission } from '@ephemeral-ai/mayfly-ui'
import type { HostClient, SessionRef } from '../../client/types.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import { interactionTranslator, mountInteractionLocale } from '../../interaction/locale.ts'
import {
  listPanel as mcpListNode,
  serverPage as mcpServerPageNode,
  toolPanel as mcpToolNode,
  resourcePanel as mcpResourceNode,
  resourceBodyPanel as mcpResourceBodyNode,
  toolsBrowserNode,
  type ResourceState as McpResourceFacts,
  type ServerTab as McpServerTab,
} from '../../interaction/catalog-model.ts'
import {
  mcpTranslator,
  mountMcpLocale,
  type McpCatalogFacts,
  type McpProbeOutcomeFacts,
  type McpServerConnectionFacts,
  type McpServerFacts,
} from '../../interaction/mcp-model.ts'
import { isRemoteFeatureSelection } from '../interactions/selection.ts'
import { unavailableCapability } from './capabilities.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from './lifecycle.ts'
import {
  onRemoteSettingsDocumentUpdated,
  RemoteCallError,
  RemoteFeatureOperation,
  remoteErrorMessage,
  remoteValue,
} from './official.ts'
import { loadRemoteMcpResources, readRemoteMcpResource, type RemoteMcpResourceItem } from './mcp-resources.ts'
import {
  MCP_MANAGER_NAMESPACE,
  mountRemoteMcpWizard,
  readConfiguredMcpServers,
  redactMcpConfigSummary,
  toProbeOutcomeFacts,
  type McpManagedServerSetting,
} from './mcp-wizard.ts'

type McpPage = 'list' | 'server' | 'tool' | 'resource' | 'body'
type SettingValue = Extract<SettingsPathOpView, { op: 'set' }>['value']

interface NotificationOwnerLike {
  report(id: string, scope: { readonly kind: 'app', readonly targetId: string }, feedback: { readonly severity: 'warning' | 'error', readonly message: string, readonly detail?: string }, key?: string): void
  clear(id: string): void
  dispose(): void
}

interface NoticeEntry {
  readonly severity: 'warning' | 'error'
  readonly message: string
  readonly detail?: string
}

interface HostMcpState {
  views: Map<string, McpManagedServerView> | undefined
  available: boolean
  readonly probes: Map<string, McpProbeOutcomeFacts>
  readonly activeNotices: Map<string, NoticeEntry>
}

interface McpOpenTarget {
  readonly client: HostClient
  readonly sessionRef?: SessionRef
}

function isMcpManagerUnavailableError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code)
    : undefined
  if (code === 'not_found' || code === 'method_not_found' || code === 'unavailable' || code === 'NOT_FOUND' || code === 'METHOD_NOT_FOUND' || code === 'UNAVAILABLE') {
    return true
  }
  const message = error instanceof Error
    ? error.message
    : typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message?: unknown }).message)
      : ''
  return /mcpManager|unknown namespace|not mounted|not found|not supported|unavailable/iu.test(message)
}

function mapConnectionStatus(status: McpManagedServerStatus): McpServerConnectionFacts {
  switch (status.state) {
    case 'connected':
      return { phase: 'connected', toolCount: status.toolCount }
    case 'connecting':
      return { phase: 'connecting', attempt: status.attempt }
    case 'reconnecting':
      return {
        phase: 'reconnecting',
        attempt: status.attempt,
        maxAttempts: status.maxAttempts,
        nextRetryAtMs: status.nextRetryAtMs,
        error: status.lastError,
      }
    case 'waiting-credentials':
    case 'waiting-authorization':
      return { phase: status.state, error: status.lastError }
    case 'failed':
      if (status.reason === 'cleanup') {
        return {
          phase: 'failed',
          reason: 'cleanup',
          closeConfirmed: status.result.closeConfirmed,
          ...(status.result.cleanupError === undefined ? {} : { cleanupError: status.result.cleanupError }),
        }
      }
      return {
        phase: 'failed',
        reason: status.reason,
        ...(status.lastError === undefined ? {} : { error: status.lastError }),
      }
    case 'disabled':
      return { phase: 'disabled' }
    case 'closed':
      return {
        phase: 'closed',
        closeConfirmed: status.result.closeConfirmed,
        ...(status.result.cleanupError === undefined ? {} : { cleanupError: status.result.cleanupError }),
      }
  }
}

function noticeForManagedView(
  view: McpManagedServerView,
  t: MayflyTranslate,
): NoticeEntry | undefined {
  const { status, name, configured } = view
  if (status.state === 'failed') {
    if (status.reason === 'cleanup') {
      const error = status.result.cleanupError ?? 'close unconfirmed'
      return {
        severity: 'warning',
        message: t('MCP server "{name}" cleanup failed: {error}', { name, error }),
        detail: error,
      }
    }
    if (!configured) return undefined
    const error = status.lastError || status.reason
    return {
      severity: 'error',
      message: status.reason === 'load'
        ? t('MCP server "{name}" failed to load: {error}', { name, error })
        : t('MCP server "{name}" disconnected: {error}', { name, error }),
      detail: error,
    }
  }
  if (!configured) return undefined
  if (status.state === 'waiting-credentials') {
    return {
      severity: 'warning',
      message: t('MCP server "{name}" is waiting for credentials: {error}', { name, error: status.lastError }),
      detail: status.lastError,
    }
  }
  if (status.state === 'reconnecting') {
    const error = status.lastError || `${status.attempt}/${status.maxAttempts}`
    return {
      severity: 'warning',
      message: t('MCP server "{name}" disconnected: {error}', { name, error }),
      detail: error,
    }
  }
  return undefined
}

function selectedServerIdFromEvent(event: MayflyUiActionEvent): string | undefined {
  if (event.kind === 'activate') {
    const selected = event.inputs?.selections?.find(item => item.controlId === 'servers')?.selectedIds[0]
    return selected ?? event.itemId
  }
  if (event.kind === 'selection-accept') return event.selectedIds[0]
  return undefined
}

class RemoteCatalogController {
  private readonly options: RemoteFeatureContext
  private readonly t: MayflyTranslate
  private readonly mcpT: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly hostCleanups = new Map<HostClient, () => void>()
  private readonly hostStates = new Map<HostClient, HostMcpState>()
  private readonly hostIds = new Map<HostClient, string>()
  private readonly offTopology: () => void
  private readonly notifications: NotificationOwnerLike | undefined
  private readonly fallbackNotices = new Map<string, NoticeEntry>()
  private hostSerial = 0
  private activeClient: HostClient | undefined
  private mcp: MayflyMcpCatalog | undefined
  private mcpSettings: SettingsNamespaceView | undefined
  private mcpSettingsAvailable = false
  private settingsWritable = false
  private tools: MayflyToolCatalog | undefined
  private mcpError: string | undefined
  private toolsError: string | undefined
  private features: readonly string[] | undefined
  private ticket = 0
  private operationLifetime = new AbortController()
  private mcpPanel: RemoteBrowserPanel | undefined
  private mcpOpenedWithSession = false
  private toolsPanel: RemoteBrowserPanel | undefined
  private wizardPanel: RemoteBrowserPanel | undefined
  private mcpPage: McpPage = 'list'
  private serverId: string | undefined
  private serverTab: McpServerTab = 'tools'
  private mcpToolName: string | undefined
  private focusedTool: string | undefined
  private toolDetailMode = false
  private probingName: string | undefined
  private lastProbe: { readonly serverName: string, readonly result: McpProbeOutcomeFacts } | undefined
  private resourceKind: 'resources' | 'templates' = 'resources'
  private resourceItems: readonly RemoteMcpResourceItem[] = []
  private resourceCursor: string | undefined
  private resourceLoaded = false
  private resourceLoading = false
  private resourceError: string | undefined
  private resourceIndex: number | undefined
  private resourceDetail: { readonly bodyText: string, readonly bodyLabel: string } | undefined
  private disposed = false

  constructor(options: RemoteFeatureContext) {
    this.options = options
    mountInteractionLocale(options.ctx)
    mountMcpLocale(options.ctx)
    this.t = interactionTranslator(options.ctx)
    this.mcpT = mcpTranslator(options.ctx)
    this.notifications = options.ctx.get?.('mayflyUiInteraction')?.createNotificationOwner?.('mayfly.remote.mcp') as NotificationOwnerLike | undefined
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.offTopology = options.hosts.subscribe(this.reconcileHosts)
    this.reconcileHosts()
    this.lifecycle.start()
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.ticket += 1
    this.lifecycle.dispose()
    this.operationLifetime.abort()
    this.offTopology()
    for (const [client] of this.hostCleanups) this.clearHostNotices(client)
    for (const dispose of this.hostCleanups.values()) dispose()
    this.hostCleanups.clear()
    this.hostStates.clear()
    this.notifications?.dispose()
    this.wizardPanel?.close()
    this.mcpPanel?.close()
    this.toolsPanel?.close()
  }

  private resolveActiveHost(): HostClient | undefined {
    return this.options.hosts.current()?.client ?? this.options.hosts.active?.() ?? this.options.hosts.list()[0]
  }

  private hostId(client: HostClient): string {
    let id = this.hostIds.get(client)
    if (id === undefined) {
      id = `${client.key}/${++this.hostSerial}`
      this.hostIds.set(client, id)
    }
    return id
  }

  private hostState(client: HostClient): HostMcpState {
    let state = this.hostStates.get(client)
    if (state === undefined) {
      state = {
        views: undefined,
        available: typeof client.remote.mcpManager?.watch === 'function',
        probes: new Map(),
        activeNotices: new Map(),
      }
      this.hostStates.set(client, state)
    }
    return state
  }

  private emitNotice(client: HostClient, serverName: string, entry: NoticeEntry): void {
    const state = this.hostState(client)
    const previous = state.activeNotices.get(serverName)
    if (previous?.severity === entry.severity && previous.message === entry.message && previous.detail === entry.detail) {
      return
    }
    state.activeNotices.set(serverName, entry)
    const noticeId = `${this.hostId(client)}:${serverName}`
    if (this.notifications !== undefined) {
      this.notifications.report(
        noticeId,
        { kind: 'app', targetId: 'mcp' },
        { severity: entry.severity, message: entry.message, ...(entry.detail === undefined ? {} : { detail: entry.detail }) },
        noticeId,
      )
      return
    }
    this.fallbackNotices.set(noticeId, entry)
    this.options.notice?.set(entry.message, entry.severity, entry.detail)
  }

  private clearNotice(client: HostClient, serverName: string): void {
    const state = this.hostStates.get(client)
    if (state === undefined || !state.activeNotices.delete(serverName)) return
    const noticeId = `${this.hostId(client)}:${serverName}`
    if (this.notifications !== undefined) {
      this.notifications.clear(noticeId)
      return
    }
    if (this.fallbackNotices.delete(noticeId) && this.fallbackNotices.size === 0) {
      this.options.notice?.set('')
    }
  }

  private clearHostNotices(client: HostClient): void {
    const state = this.hostStates.get(client)
    if (state === undefined) return
    for (const serverName of [...state.activeNotices.keys()]) {
      this.clearNotice(client, serverName)
    }
  }

  private applyWatchFrame(client: HostClient, state: HostMcpState, frame: readonly McpManagedServerView[]): void {
    state.available = true
    const nextViews = new Map<string, McpManagedServerView>()
    for (const view of frame) nextViews.set(view.name, view)

    for (const existingName of [...state.activeNotices.keys()]) {
      if (!nextViews.has(existingName)) this.clearNotice(client, existingName)
    }
    for (const existingProbe of [...state.probes.keys()]) {
      if (!nextViews.has(existingProbe)) state.probes.delete(existingProbe)
    }

    for (const view of frame) {
      const notice = noticeForManagedView(view, this.mcpT)
      if (notice !== undefined) {
        this.emitNotice(client, view.name, notice)
      } else if (view.status.state === 'connected' || view.status.state === 'disabled' || view.status.state === 'closed') {
        this.clearNotice(client, view.name)
      }
    }

    state.views = nextViews
    if (this.mcpPanel?.closed === false && this.activeClient === client) {
      this.mcpPanel.refresh()
    }
  }

  private readonly reconcileHosts = (): void => {
    if (this.disposed) return
    const attached = new Set(this.options.hosts.list())
    for (const [client, dispose] of this.hostCleanups) {
      if (attached.has(client)) continue
      this.clearHostNotices(client)
      dispose()
      this.hostCleanups.delete(client)
      this.hostStates.delete(client)
    }
    for (const client of attached) {
      if (this.hostCleanups.has(client)) continue
      this.mountHostWatcher(client)
    }
  }

  private mountHostWatcher(client: HostClient): void {
    const state = this.hostState(client)
    let active = true
    let watchAbort: AbortController | undefined
    let watchGeneration = 0

    const stopWatch = (): void => {
      watchGeneration += 1
      watchAbort?.abort()
      watchAbort = undefined
    }

    const handleWatchError = (error: unknown): void => {
      if (!isMcpManagerUnavailableError(error)) return
      state.available = false
      state.views = undefined
      this.clearHostNotices(client)
      if (this.mcpPanel?.closed === false && this.activeClient === client) {
        this.mcpPanel.refresh()
      }
    }

    const startWatch = (): void => {
      stopWatch()
      if (!active || this.disposed || typeof client.remote.mcpManager?.watch !== 'function') {
        if (typeof client.remote.mcpManager?.watch !== 'function') state.available = false
        return
      }
      state.available = true
      const controller = new AbortController()
      watchAbort = controller
      const currentGen = ++watchGeneration
      const watchFn = client.remote.mcpManager.watch.bind(client.remote.mcpManager)
      const streamName = `mayfly mcpManager ${String(client.key)}`
      let supervisedStream: { dispose(): Promise<void> } | undefined

      const onAbort = (): void => {
        void supervisedStream?.dispose()
      }
      controller.signal.addEventListener('abort', onAbort, { once: true })

      void (async () => {
        if (typeof client.remote.$stream === 'function') {
          const stream = client.remote.$stream<McpManagedServerView[]>({
            name: streamName,
            open: signal => watchFn(signal),
            ended: accepted => accepted
              ? new RemoteStreamCarrierError(`${streamName} ended before release`)
              : new Error(`${streamName} ended before its first frame`),
          })
          supervisedStream = stream
          try {
            for await (const item of stream) {
              if (!active || this.disposed || controller.signal.aborted || currentGen !== watchGeneration) break
              this.applyWatchFrame(client, state, item.value)
              item.accept()
            }
          } catch (error) {
            if (active && !this.disposed && !controller.signal.aborted && currentGen === watchGeneration) handleWatchError(error)
          } finally {
            controller.signal.removeEventListener('abort', onAbort)
            await stream.dispose()
          }
          return
        }

        const rawStream = watchFn(controller.signal)
        try {
          for await (const frame of rawStream) {
            if (!active || this.disposed || controller.signal.aborted || currentGen !== watchGeneration) break
            this.applyWatchFrame(client, state, frame)
          }
        } catch (error) {
          if (active && !this.disposed && !controller.signal.aborted && currentGen === watchGeneration) handleWatchError(error)
        } finally {
          controller.signal.removeEventListener('abort', onAbort)
          if ('dispose' in rawStream && typeof rawStream.dispose === 'function') rawStream.dispose()
        }
      })()
    }

    const offPreset = client.remote.$on('agent-preset/selected', (sessionId: SessionId) => {
      const current = this.options.hosts.current()
      if (current?.client === client && current.ref.sessionId === sessionId) {
        void this.refresh(this.lifecycle.currentGeneration())
      }
    })

    const offSettings = onRemoteSettingsDocumentUpdated(client, (ns) => {
      if (ns === MCP_MANAGER_NAMESPACE && this.activeClient === client) {
        void this.refresh(this.lifecycle.currentGeneration())
      }
    })

    let prevConnected = client.state === undefined || isRemoteHostConnected(client)
    let prevConnGen = client.state?.getSnapshot().generation
    const offState = client.state?.subscribe(() => {
      if (!active || this.disposed) return
      const snapshot = client.state.getSnapshot()
      const connected = snapshot.status === 'connected'
      if (snapshot.generation !== prevConnGen) {
        prevConnGen = snapshot.generation
        prevConnected = connected
        state.views = undefined
        state.probes.clear()
        this.clearHostNotices(client)
        if (connected) startWatch()
        else stopWatch()
        return
      }
      if (connected !== prevConnected) {
        prevConnected = connected
        if (connected) startWatch()
        else stopWatch()
      }
    }) ?? (() => {})

    if (prevConnected) startWatch()

    this.hostCleanups.set(client, () => {
      active = false
      stopWatch()
      offState()
      offSettings()
      offPreset()
    })
  }

  private readonly attach = (generation: number): void => {
    this.ticket += 1
    this.operationLifetime.abort()
    this.operationLifetime = new AbortController()
    this.mcp = undefined
    this.mcpSettings = undefined
    this.mcpSettingsAvailable = false
    this.settingsWritable = false
    this.tools = undefined
    this.mcpError = undefined
    this.toolsError = undefined
    this.features = undefined
    this.probingName = undefined
    this.lastProbe = undefined
    this.wizardPanel?.close()
    this.mcpPanel?.close()
    this.toolsPanel?.close()
    this.wizardPanel = undefined
    this.mcpPanel = undefined
    this.toolsPanel = undefined
    this.mcpPage = 'list'
    this.serverId = undefined
    this.serverTab = 'tools'
    this.mcpToolName = undefined
    this.focusedTool = undefined
    this.toolDetailMode = false
    this.resetResourceState()

    const selection = this.lifecycle.selection(generation)
    const activeHost = selection?.client ?? this.resolveActiveHost()
    this.activeClient = activeHost
    if (activeHost !== undefined && isRemoteHostConnected(activeHost)) {
      void this.refresh(generation)
    }
  }

  private async refresh(generation: number, parent?: AbortSignal): Promise<void> {
    if (!this.lifecycle.owns(generation)) return
    const current = this.lifecycle.selection(generation)
    const client = current?.client ?? this.resolveActiveHost()
    if (client === undefined) return
    this.activeClient = client

    const ticket = ++this.ticket
    const signal = parent === undefined ? this.operationLifetime.signal : AbortSignal.any([this.operationLifetime.signal, parent])
    if (signal.aborted) return

    const settingsPromise = typeof client.remote.settings?.describe === 'function'
      ? client.remote.settings.describe().catch(() => undefined)
      : undefined

    try {
      const capabilities = await client.remote.mayflyHost.capabilities()
      if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return

      this.features = capabilities.ok ? [...capabilities.value.features] : undefined
      const settingsResult = settingsPromise === undefined ? undefined : await settingsPromise
      if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return
      if (settingsResult !== undefined && settingsResult.ok) {
        const descriptor = settingsResult.value.namespaces.find(ns => ns.ns === MCP_MANAGER_NAMESPACE)
        this.mcpSettings = descriptor
        this.mcpSettingsAvailable = descriptor !== undefined
        this.settingsWritable = settingsResult.value.writable && descriptor !== undefined
      } else {
        this.mcpSettings = undefined
        this.mcpSettingsAvailable = false
        this.settingsWritable = false
      }

      if (current !== undefined) {
        const [mcp, tools] = await Promise.all([
          capabilities.ok && capabilities.value.features.includes('mcpCatalog')
            ? client.remote.mayflyHost.mcpCatalog({ sessionId: current.ref.sessionId }, signal)
            : Promise.resolve(undefined),
          capabilities.ok && capabilities.value.features.includes('toolCatalog')
            ? client.remote.mayflyHost.toolCatalog({ sessionId: current.ref.sessionId }, signal)
            : Promise.resolve(undefined),
        ])
        if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return

        if (!capabilities.ok) {
          this.mcpError = capabilities.error.message
          this.toolsError = capabilities.error.message
          this.tools = undefined
        } else {
          if (mcp === undefined) {
            this.mcp = undefined
            this.mcpError = unavailableCapability('mcpCatalog')
          } else if (mcp.ok) {
            this.mcp = mcp.value
            this.mcpError = undefined
          } else {
            this.mcpError = mcp.error.message
          }
          if (tools === undefined) {
            this.tools = undefined
            this.toolsError = unavailableCapability('toolCatalog')
          } else if (tools.ok) {
            this.tools = tools.value
            this.toolsError = undefined
          } else {
            this.tools = undefined
            this.toolsError = tools.error.message
          }
        }
      } else {
        this.mcp = undefined
        this.tools = undefined
        this.mcpError = capabilities.ok ? undefined : capabilities.error.message
        this.toolsError = undefined
      }
    } catch (error) {
      if (!this.lifecycle.owns(generation) || ticket !== this.ticket || signal.aborted) return
      const message = remoteErrorMessage(error)
      this.mcpError = message
      this.toolsError = message
    }
    this.mcpPanel?.refresh()
    this.toolsPanel?.refresh()
  }

  private mcpManagerAvailableFor(client: HostClient | undefined): boolean {
    if (client === undefined) return false
    const state = this.hostStates.get(client)
    return state !== undefined ? state.available : typeof client.remote.mcpManager?.watch === 'function'
  }

  private buildCatalogFacts(client = this.activeClient): McpCatalogFacts {
    const current = this.options.hosts.current()
    const sessionActive = current !== undefined
    const configuredEntries = readConfiguredMcpServers(this.mcpSettings?.value)
    const state = client === undefined ? undefined : this.hostStates.get(client)
    const mcpManagerAvailable = this.mcpManagerAvailableFor(client)
    const views = state?.views

    const sessionByName = new Map<string, MayflyMcpServer>()
    for (const server of this.mcp?.servers ?? []) {
      sessionByName.set(server.serverName, server)
    }

    const orderedNames = new Set<string>([
      ...Object.keys(configuredEntries),
      ...(views ? views.keys() : []),
      ...sessionByName.keys(),
    ])

    const servers: McpServerFacts[] = []
    for (const name of orderedNames) {
      const entry = configuredEntries[name]
      const view = views?.get(name)
      const sessionServer = sessionByName.get(name)
      const managed = entry !== undefined
      const configured = view !== undefined ? view.configured : managed
      const origin: McpServerFacts['origin'] = managed ? 'configured' : view !== undefined ? 'plugin' : 'session'
      const connection: McpServerConnectionFacts = view !== undefined
        ? mapConnectionStatus(view.status)
        : entry?.enabled === false
          ? { phase: 'disabled' }
          : { phase: 'unknown' }

      const unavailableActions: Record<string, string> = {}
      if (!managed) {
        const reason = !this.mcpSettingsAvailable
          ? this.mcpT('Host does not expose mcp-manager settings')
          : this.mcpT('Managed by a plugin (read-only)')
        unavailableActions.edit = reason
        unavailableActions.toggle = reason
        unavailableActions.delete = reason
      } else if (!this.settingsWritable) {
        const reason = this.mcpT('Settings are read-only')
        unavailableActions.edit = reason
        unavailableActions.toggle = reason
        unavailableActions.delete = reason
      }

      if (!mcpManagerAvailable) {
        const reason = this.mcpT('MCP manager is unavailable on this Host')
        unavailableActions.restart = reason
        unavailableActions.probe = reason
      } else if (!configured) {
        const reason = connection.phase === 'failed' && connection.reason === 'cleanup'
          ? this.mcpT('Server is awaiting cleanup; restart Host')
          : this.mcpT('Server is not active in MCP manager')
        unavailableActions.restart = reason
        unavailableActions.probe = reason
      }

      const probe = state?.probes.get(name)
      servers.push({
        entryId: sessionServer?.entryId ?? name,
        serverName: name,
        origin,
        managed,
        configured,
        connection,
        ...(sessionServer === undefined ? {} : { visibility: sessionServer.status }),
        registeredCount: sessionServer?.registeredCount ?? (connection.toolCount ?? 0),
        toolsVisible: sessionServer?.toolsVisible ?? [],
        ...(entry === undefined ? {} : { config: redactMcpConfigSummary(entry) }),
        ...(probe === undefined ? {} : { probe }),
        ...(Object.keys(unavailableActions).length === 0 ? {} : { unavailableActions }),
      })
    }

    const sessionCatalogError = sessionActive && this.mcpError !== undefined && this.mcp === undefined ? this.mcpError : undefined
    return {
      servers,
      orphanCount: this.mcp?.orphanCount ?? 0,
      mcpManagerAvailable,
      writable: this.settingsWritable,
      sessionActive,
      sessionCatalogAvailable: !sessionActive || this.mcpError === undefined,
      ...(sessionCatalogError === undefined ? {} : { sessionCatalogError }),
    }
  }

  private selectedServer(facts = this.buildCatalogFacts()): McpServerFacts | undefined {
    return facts.servers.find(server => server.entryId === this.serverId || server.serverName === this.serverId)
  }

  /** Clear every Resources-tab fact without touching the shared operation fence. */
  private resetResourceState(): void {
    this.resourceKind = 'resources'
    this.resourceItems = []
    this.resourceCursor = undefined
    this.resourceLoaded = false
    this.resourceLoading = false
    this.resourceError = undefined
    this.resourceIndex = undefined
    this.resourceDetail = undefined
  }

  private resourcesEnabled(): boolean {
    return this.options.hosts.current() !== undefined && this.features?.includes('mcpResources') === true
  }

  private resourcesState(): McpResourceFacts | undefined {
    if (this.options.hosts.current() === undefined) return undefined
    if (!this.resourcesEnabled()) {
      if (this.features === undefined) return undefined
      return { templates: false, items: [], cursor: undefined, loaded: true, loading: false, error: unavailableCapability('mcpResources') }
    }
    if (!this.resourceLoaded && !this.resourceLoading && this.resourceError === undefined) return undefined
    return {
      templates: this.resourceKind === 'templates',
      items: this.resourceItems,
      cursor: this.resourceCursor,
      loading: this.resourceLoading,
      loaded: this.resourceLoaded,
      error: this.resourceError,
    }
  }

  /** Load the first page of the current kind, replacing whatever was listed. */
  private async reloadResources(parent: AbortSignal): Promise<void> {
    this.resourceItems = []
    this.resourceCursor = undefined
    this.resourceLoaded = false
    this.resourceError = undefined
    this.resourceDetail = undefined
    await this.loadResources(parent)
  }

  /** Load one page through the Host adapter with the controller's operation fence. */
  private async loadResources(parent: AbortSignal): Promise<void> {
    const generation = this.lifecycle.currentGeneration()
    const current = this.lifecycle.selection(generation)
    const server = this.selectedServer()
    if (current === undefined || server === undefined || !this.resourcesEnabled()) return
    if (this.resourceLoaded && this.resourceCursor === undefined) return
    const ticket = ++this.ticket
    const signal = AbortSignal.any([this.operationLifetime.signal, parent])
    this.resourceLoading = true
    this.resourceError = undefined
    this.mcpPanel?.refresh()
    try {
      const cursor = this.resourceLoaded ? this.resourceCursor : undefined
      const page = await loadRemoteMcpResources(current.client, current.ref.sessionId, {
        serverName: server.serverName,
        templates: this.resourceKind === 'templates',
        ...(cursor === undefined ? {} : { cursor }),
      }, signal)
      if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return
      this.resourceItems = this.resourceLoaded ? [...this.resourceItems, ...page.items] : page.items
      this.resourceCursor = page.nextCursor
      this.resourceLoaded = true
    } catch (error) {
      if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return
      this.resourceError = remoteErrorMessage(error)
    } finally {
      if (ticket === this.ticket) this.resourceLoading = false
      if (!signal.aborted) this.mcpPanel?.refresh()
    }
  }

  /** Read the explicitly accepted URI; a template row is not itself a read target. */
  private async readResource(submission: MayflySubmission | undefined, parent: AbortSignal): Promise<MayflyUiActionReply> {
    const generation = this.lifecycle.currentGeneration()
    const current = this.lifecycle.selection(generation)
    const server = this.selectedServer()
    const item = this.resourceIndex === undefined ? undefined : this.resourceItems[this.resourceIndex]
    if (current === undefined || server === undefined || item === undefined || !this.resourcesEnabled()) {
      return { kind: 'failed', message: this.mcpT('The MCP server is no longer available') }
    }
    const submitted = submission?.forms[0]?.fields.find(field => field.id === 'uri')?.value
    const uri = submission !== undefined
      ? (typeof submitted === 'string' ? submitted.trim() : '')
      : String(item.uri ?? item.uriTemplate ?? '').trim()
    if (uri === '') {
      return { kind: 'invalid', errors: [{ pagePath: [], formId: 'resource-uri', fieldId: 'uri', message: 'Enter a resource URI' }] }
    }
    if (/\{[^{}]*\}/u.test(uri)) {
      return { kind: 'invalid', errors: [{ pagePath: [], formId: 'resource-uri', fieldId: 'uri', message: 'Expand {…} placeholders in the resource URI' }] }
    }
    const ticket = ++this.ticket
    const signal = AbortSignal.any([this.operationLifetime.signal, parent])
    try {
      const body = await readRemoteMcpResource(current.client, current.ref.sessionId, server.serverName, uri, signal)
      if (signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return { kind: 'cancelled' }
      this.resourceDetail = { bodyText: body.text, bodyLabel: String(item.name ?? uri) }
      this.mcpPage = 'body'
      this.mcpPanel?.refresh()
      return { kind: 'completed' }
    } catch (error) {
      return signal.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket
        ? { kind: 'cancelled' }
        : { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private mcpView(): ReturnType<typeof mcpListNode> {
    const facts = this.buildCatalogFacts()
    const server = this.selectedServer(facts)
    if (this.mcpPage !== 'list' && server !== undefined) {
      if (this.mcpPage === 'tool') {
        const schema = server.toolsVisible.find(candidate => candidate.name === this.mcpToolName)
        if (schema !== undefined) return mcpToolNode(server, schema, this.mcpT)
      }
      const resources = this.resourcesState()
      if (this.mcpPage === 'resource' && resources !== undefined && this.resourceIndex !== undefined && this.resourceItems[this.resourceIndex] !== undefined) {
        return mcpResourceNode(server, resources, this.resourceIndex, this.mcpT)
      }
      if (this.mcpPage === 'body') return mcpResourceBodyNode(server, this.resourceDetail!, this.mcpT)
      return mcpServerPageNode(server, this.serverTab, resources, this.mcpT, {
        sessionActive: facts.sessionActive,
        writable: facts.writable,
        mcpManagerAvailable: facts.mcpManagerAvailable,
        probing: this.probingName === server.serverName,
      })
    }
    this.mcpPage = 'list'
    const listAvailable = this.mcpError === undefined
    return mcpListNode(facts, listAvailable, this.mcpT, {
      probingName: this.probingName,
      lastProbe: this.lastProbe,
    })
  }

  private openResources(templates: boolean, signal: AbortSignal): void {
    const facts = this.buildCatalogFacts()
    if (!facts.sessionActive || this.selectedServer(facts) === undefined) return
    this.mcpPage = 'server'
    this.serverTab = 'resources'
    this.mcpToolName = undefined
    const kind = templates ? 'templates' : 'resources'
    if (this.resourceKind === kind && (this.resourceLoaded || this.resourceLoading)) {
      this.mcpPanel?.refresh()
      return
    }
    this.resetResourceState()
    this.resourceKind = kind
    this.mcpPanel?.refresh()
    void this.loadResources(signal)
  }

  private resolveMcpTarget(): McpOpenTarget | undefined {
    const current = this.options.hosts.current()
    if (current !== undefined) return { client: current.client, sessionRef: current.ref }
    const active = this.resolveActiveHost()
    return active === undefined ? undefined : { client: active }
  }

  private openMcp(parent: AbortSignal): void {
    const target = this.resolveMcpTarget()
    if (target === undefined) return
    if (this.mcpPanel?.closed === false) {
      this.options.ctx.mayflyOverlays?.focus('remote.mcp')
      return
    }
    const openGeneration = this.lifecycle.currentGeneration()
    this.activeClient = target.client
    this.mcpOpenedWithSession = target.sessionRef !== undefined
    this.mcpPage = 'list'
    this.serverId = undefined
    this.serverTab = 'tools'
    this.mcpToolName = undefined
    this.resetResourceState()
    const lifetime = new AbortController()
    const signal = AbortSignal.any([this.operationLifetime.signal, lifetime.signal, parent])
    this.mcpPanel = openRemoteBrowser(this.options, {
      id: 'remote.mcp',
      scope: target.sessionRef !== undefined
        ? { kind: 'session', sessionId: target.sessionRef.sessionId }
        : { kind: 'app', targetId: 'mcp' },
      signal,
      isCurrent: () => {
        if (signal.aborted || !this.lifecycle.owns(openGeneration)) return false
        if (target.sessionRef !== undefined) {
          return isRemoteFeatureSelection(this.options.hosts.current(), target.client, target.sessionRef)
        }
        return this.options.hosts.current() === undefined && this.resolveActiveHost() === target.client
      },
      view: () => this.mcpView(),
      observe: event => this.observeMcp(event, signal),
      action: (event, context) => this.mcpAction(event, AbortSignal.any([signal, context.signal])),
      back: () => {
        if (this.mcpPage === 'body') this.mcpPage = 'resource'
        else if (this.mcpPage === 'resource') { this.mcpPage = 'server'; this.serverTab = 'resources'; this.resourceIndex = undefined }
        else if (this.mcpPage === 'tool') { this.mcpPage = 'server'; this.serverTab = 'tools'; this.mcpToolName = undefined }
        else if (this.mcpPage === 'server') {
          this.resetResourceState()
          this.mcpPage = 'list'
          this.serverId = undefined
          this.serverTab = 'tools'
        } else return false
        this.mcpPanel?.refresh()
        return true
      },
      onClosed: () => { lifetime.abort(); this.mcpPanel = undefined },
    })
    void this.refresh(openGeneration, signal)
  }

  private observeMcp(event: MayflyUiObservationEvent, signal: AbortSignal): void {
    if (signal.aborted || event.kind !== 'tab-change' || event.controlId !== 'server-pages' || this.mcpPage !== 'server') return
    if (event.tabId !== 'tools' && event.tabId !== 'config' && event.tabId !== 'resources') return
    if (event.tabId === 'resources') {
      if (this.options.hosts.current() !== undefined) {
        this.openResources(this.resourceKind === 'templates', signal)
      } else {
        this.serverTab = 'resources'
        this.mcpPanel?.refresh()
      }
      return
    }
    this.serverTab = event.tabId
    this.mcpPanel?.refresh()
  }

  private targetServer(event: MayflyUiActionEvent, facts: McpCatalogFacts): McpServerFacts | undefined {
    if (this.mcpPage === 'server') return this.selectedServer(facts)
    const id = selectedServerIdFromEvent(event)
    if (id === undefined) return undefined
    return facts.servers.find(server => server.entryId === id || server.serverName === id)
  }

  private async openWizard(
    mode: 'add' | 'edit',
    server: McpServerFacts | undefined,
    parent: AbortSignal,
  ): Promise<MayflyUiActionReply> {
    const generation = this.lifecycle.currentGeneration()
    const client = this.activeClient ?? this.resolveActiveHost()
    if (client === undefined || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
    if (!this.mcpSettingsAvailable || this.mcpSettings === undefined) {
      return { kind: 'failed', message: this.mcpT('Host does not expose mcp-manager settings') }
    }
    if (!this.settingsWritable) {
      return { kind: 'failed', message: this.mcpT('Settings are read-only') }
    }
    let initialEntry: McpManagedServerSetting | undefined
    if (mode === 'edit') {
      if (server === undefined) return { kind: 'failed', message: this.mcpT('The MCP server is no longer available') }
      const entry = readConfiguredMcpServers(this.mcpSettings.value)[server.serverName]
      if (!server.managed || entry === undefined) {
        return { kind: 'failed', message: this.mcpT('Managed by a plugin (read-only)') }
      }
      initialEntry = entry
    }

    const operation = new RemoteFeatureOperation(this.options, client, undefined, AbortSignal.any([this.operationLifetime.signal, parent]))
    this.wizardPanel?.close()
    this.wizardPanel = mountRemoteMcpWizard(this.options, {
      operation,
      descriptor: this.mcpSettings,
      writable: this.settingsWritable,
      mcpManagerAvailable: this.mcpManagerAvailableFor(client),
      mode,
      ...(server === undefined ? {} : { serverName: server.serverName }),
      ...(server?.probe === undefined ? {} : { initialProbe: server.probe }),
      ...(initialEntry === undefined ? {} : { initialEntry }),
      onSaved: async (savedName, probe) => {
        if (probe !== undefined) {
          this.hostState(client).probes.set(savedName, probe)
          this.lastProbe = { serverName: savedName, result: probe }
        }
        await this.refresh(generation)
      },
    })
    return { kind: 'completed' }
  }

  private async mutateManagedServer(
    server: McpServerFacts,
    parent: AbortSignal,
    ops: (existing: McpManagedServerSetting) => readonly SettingsPathOpView[],
    onCommitted: (client: HostClient) => string,
  ): Promise<MayflyUiActionReply> {
    const generation = this.lifecycle.currentGeneration()
    const client = this.activeClient ?? this.resolveActiveHost()
    if (client === undefined || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
    if (!this.mcpSettingsAvailable || this.mcpSettings === undefined) {
      return { kind: 'failed', message: this.mcpT('Host does not expose mcp-manager settings') }
    }
    if (!this.settingsWritable) return { kind: 'failed', message: this.mcpT('Settings are read-only') }
    const existing = readConfiguredMcpServers(this.mcpSettings.value)[server.serverName]
    if (!server.managed || existing === undefined) {
      return { kind: 'failed', message: this.mcpT('Managed by a plugin (read-only)') }
    }
    try {
      const nextDescriptor = await remoteValue(client.remote.settings.mutate(
        MCP_MANAGER_NAMESPACE,
        [...ops(existing)],
        this.mcpSettings.revision,
      ))
      if (parent.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      this.mcpSettings = nextDescriptor
      const message = onCommitted(client)
      this.mcpPanel?.refresh()
      void this.refresh(generation, parent)
      return { kind: 'completed', feedback: { severity: 'success', message } }
    } catch (error) {
      if (parent.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      if (error instanceof RemoteCallError && error.code === 'settings/conflict') {
        void this.refresh(generation, parent)
        return { kind: 'failed', message: this.mcpT('MCP settings changed elsewhere; review before saving') }
      }
      return { kind: 'failed', message: remoteErrorMessage(error, [], this.mcpT('MCP settings are unavailable')) }
    }
  }

  private toggleServer(server: McpServerFacts, parent: AbortSignal): Promise<MayflyUiActionReply> {
    let nextEnabled = true
    return this.mutateManagedServer(
      server,
      parent,
      (existing) => {
        nextEnabled = existing.enabled === false
        return [{ op: 'set', path: ['servers', server.serverName], value: { ...existing, enabled: nextEnabled } as unknown as SettingValue }]
      },
      () => this.mcpT(nextEnabled ? 'MCP server "{name}" enabled' : 'MCP server "{name}" disabled', { name: server.serverName }),
    )
  }

  private deleteServer(server: McpServerFacts, parent: AbortSignal): Promise<MayflyUiActionReply> {
    return this.mutateManagedServer(
      server,
      parent,
      () => [{ op: 'unset', path: ['servers', server.serverName] }],
      (client) => {
        this.hostState(client).probes.delete(server.serverName)
        if (this.lastProbe?.serverName === server.serverName) this.lastProbe = undefined
        if (this.mcpPage === 'server' && this.selectedServer()?.serverName === server.serverName) {
          this.resetResourceState()
          this.mcpPage = 'list'
          this.serverId = undefined
          this.serverTab = 'tools'
        }
        return this.mcpT('MCP server "{name}" deleted', { name: server.serverName })
      },
    )
  }

  private async restartServer(server: McpServerFacts, parent: AbortSignal): Promise<MayflyUiActionReply> {
    const generation = this.lifecycle.currentGeneration()
    const client = this.activeClient ?? this.resolveActiveHost()
    if (client === undefined || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
    if (!this.mcpManagerAvailableFor(client) || typeof client.remote.mcpManager?.restart !== 'function') {
      return { kind: 'failed', message: this.mcpT('MCP manager is unavailable on this Host') }
    }
    if (!server.configured) {
      return { kind: 'failed', message: server.unavailableActions?.restart ?? this.mcpT('Server is not active in MCP manager') }
    }
    try {
      await remoteValue(client.remote.mcpManager.restart(server.serverName))
      if (parent.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      void this.refresh(generation, parent)
      return {
        kind: 'completed',
        feedback: {
          severity: 'success',
          message: this.mcpT('Restarted MCP server "{name}"', { name: server.serverName }),
        },
      }
    } catch (error) {
      if (parent.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      return { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private async probeServer(server: McpServerFacts, parent: AbortSignal): Promise<MayflyUiActionReply> {
    const generation = this.lifecycle.currentGeneration()
    const client = this.activeClient ?? this.resolveActiveHost()
    if (client === undefined || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
    if (!this.mcpManagerAvailableFor(client) || typeof client.remote.mcpManager?.probe !== 'function') {
      return { kind: 'failed', message: this.mcpT('MCP manager is unavailable on this Host') }
    }
    if (!server.configured) {
      return { kind: 'failed', message: server.unavailableActions?.probe ?? this.mcpT('Server is not active in MCP manager') }
    }
    const signal = AbortSignal.any([this.operationLifetime.signal, parent])
    this.probingName = server.serverName
    this.mcpPanel?.refresh()
    try {
      const result = await remoteValue(client.remote.mcpManager.probe(server.serverName, signal))
      if (signal.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      const outcome = toProbeOutcomeFacts(result)
      this.hostState(client).probes.set(server.serverName, outcome)
      this.lastProbe = { serverName: server.serverName, result: outcome }
      this.probingName = undefined
      this.mcpPanel?.refresh()
      void this.refresh(generation, parent)
      return {
        kind: 'completed',
        feedback: outcome.ok
          ? {
              severity: 'success',
              message: this.mcpT('Probe of "{name}" succeeded ({count} tools, {ms} ms)', {
                name: server.serverName,
                count: outcome.toolNames?.length ?? 0,
                ms: outcome.durationMs,
              }),
            }
          : {
              severity: 'error',
              message: this.mcpT('Probe of "{name}" failed at {stage}: {error}', {
                name: server.serverName,
                stage: this.mcpT(outcome.stage ?? 'connect'),
                error: outcome.error ?? '',
              }),
            },
      }
    } catch (error) {
      if (signal.aborted || !this.lifecycle.owns(generation)) return { kind: 'cancelled' }
      this.probingName = undefined
      this.mcpPanel?.refresh()
      return { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private async mcpAction(event: MayflyUiActionEvent, parent: AbortSignal): Promise<MayflyUiActionReply> {
    if (parent.aborted) return { kind: 'cancelled' }
    if (this.mcpOpenedWithSession && this.options.hosts.current() === undefined && event.kind === 'activate' && event.actionId === 'refresh') {
      return { kind: 'cancelled' }
    }
    if (event.kind === 'activate' && event.actionId === 'refresh') {
      await this.refresh(this.lifecycle.currentGeneration(), parent)
      if (parent.aborted) return { kind: 'cancelled' }
      if (this.mcpPage === 'server' && this.serverTab === 'resources' && this.resourcesEnabled()) await this.reloadResources(parent)
      return { kind: parent.aborted ? 'cancelled' : 'completed' }
    }
    if (event.kind === 'activate' && event.actionId === 'more' && this.mcpPage === 'server' && this.serverTab === 'resources') {
      await this.loadResources(parent)
      return { kind: parent.aborted ? 'cancelled' : 'completed' }
    }
    if (event.kind === 'activate' && event.actionId === 'add') {
      return this.openWizard('add', undefined, parent)
    }
    if (event.kind === 'activate' && (event.actionId === 'edit' || event.actionId === 'toggle' || event.actionId === 'restart' || event.actionId === 'probe' || event.actionId === 'delete')) {
      const facts = this.buildCatalogFacts()
      const server = this.targetServer(event, facts)
      if (server === undefined) return { kind: 'failed', message: this.mcpT('The MCP server is no longer available') }
      if (event.actionId === 'edit') return this.openWizard('edit', server, parent)
      if (event.actionId === 'toggle') return this.toggleServer(server, parent)
      if (event.actionId === 'restart') return this.restartServer(server, parent)
      if (event.actionId === 'probe') return this.probeServer(server, parent)
      return this.deleteServer(server, parent)
    }
    if (event.kind === 'selection-accept' && event.controlId === 'servers') {
      await this.refresh(this.lifecycle.currentGeneration(), parent)
      if (parent.aborted) return { kind: 'cancelled' }
      const id = event.selectedIds[0]
      const facts = this.buildCatalogFacts()
      const server = facts.servers.find(candidate => candidate.entryId === id || candidate.serverName === id)
      if (server === undefined) return { kind: 'failed', message: this.mcpT('The MCP server is no longer available') }
      this.serverId = server.entryId
      this.mcpPage = 'server'
      this.serverTab = 'tools'
      this.mcpToolName = undefined
      this.resetResourceState()
      this.mcpPanel?.refresh()
      return { kind: 'completed' }
    }
    if (event.kind === 'selection-accept' && event.controlId === 'tools' && this.mcpPanel !== undefined) {
      const server = this.selectedServer()
      const schema = server?.toolsVisible.find(candidate => candidate.name === event.selectedIds[0])
      if (server === undefined || schema === undefined) return { kind: 'failed', message: this.mcpT('The tool is no longer available') }
      this.mcpToolName = schema.name
      this.mcpPage = 'tool'
      this.mcpPanel.refresh()
      return { kind: 'completed' }
    }
    if (event.kind === 'activate' && (event.actionId === 'resources' || event.actionId === 'templates')) {
      this.openResources(event.actionId === 'templates', parent)
      return { kind: 'completed' }
    }
    if (event.kind === 'activate' && event.actionId === 'read') return this.readResource(event.inputs, parent)
    if (event.kind === 'selection-accept' && event.controlId === 'resources') {
      const index = Number(event.selectedIds[0])
      if (!Number.isInteger(index) || this.resourceItems[index] === undefined) return { kind: 'cancelled' }
      this.resourceIndex = index
      this.mcpPage = 'resource'
      this.mcpPanel?.refresh()
      return { kind: 'completed' }
    }
    return { kind: 'completed' }
  }

  private openTools(parent: AbortSignal): void {
    const current = this.options.hosts.current()
    if (current === undefined) return
    if (this.toolsPanel?.closed === false) { this.options.ctx.mayflyOverlays.focus('remote.tools'); return }
    this.focusedTool = undefined
    this.toolDetailMode = false
    const lifetime = new AbortController()
    const signal = AbortSignal.any([this.operationLifetime.signal, lifetime.signal, parent])
    this.toolsPanel = openRemoteBrowser(this.options, {
      id: 'remote.tools',
      scope: { kind: 'session', sessionId: current.ref.sessionId }, signal,
      isCurrent: () => !signal.aborted && isRemoteFeatureSelection(this.options.hosts.current(), current.client, current.ref),
      view: () => toolsBrowserNode(this.tools?.tools ?? [], this.focusedTool, this.toolDetailMode, this.toolsError === undefined, this.t),
      observe: event => this.observeTools(event, signal),
      action: (event, context) => this.toolsAction(event, AbortSignal.any([signal, context.signal])),
      back: () => {
        if (!this.toolDetailMode) return false
        this.toolDetailMode = false
        this.toolsPanel?.refresh()
        return true
      },
      onClosed: () => { lifetime.abort(); this.toolsPanel = undefined },
    })
    void this.refresh(this.lifecycle.currentGeneration(), signal)
  }

  private observeTools(event: MayflyUiObservationEvent, signal: AbortSignal): void {
    if (signal.aborted || event.kind !== 'focus-change') return
    if (event.controlId !== 'tools' && event.controlId !== 'tools-narrow') return
    if (event.itemId === undefined || event.itemId === this.focusedTool) return
    if (this.tools?.tools.some(schema => schema.name === event.itemId) !== true) return
    this.focusedTool = event.itemId
    this.toolsPanel?.refresh()
  }

  private async toolsAction(event: MayflyUiActionEvent, parent: AbortSignal): Promise<MayflyUiActionReply> {
    if (parent.aborted) return { kind: 'cancelled' }
    if (event.kind === 'activate' && event.actionId === 'refresh') {
      await this.refresh(this.lifecycle.currentGeneration(), parent)
      if (parent.aborted) return { kind: 'cancelled' }
      return { kind: 'completed' }
    }
    if (event.kind !== 'selection-accept' || (event.controlId !== 'tools' && event.controlId !== 'tools-narrow')) return { kind: 'completed' }
    const name = event.selectedIds[0]
    if (!this.tools?.tools.some((schema: MayflyToolSchema) => schema.name === name)) return { kind: 'failed', message: this.t('The tool is no longer available') }
    this.focusedTool = name
    if (event.controlId === 'tools-narrow') this.toolDetailMode = true
    this.toolsPanel?.refresh()
    return { kind: 'completed' }
  }

  readonly executeMcp = async (_rawInput: string, parent: AbortSignal): Promise<void> => {
    if (this.disposed || parent.aborted) return
    this.openMcp(parent)
  }

  readonly executeTools = async (_rawInput: string, parent: AbortSignal): Promise<void> => {
    if (this.disposed || parent.aborted) return
    this.openTools(parent)
  }
}

/** Mount one refresh and live-watch owner for Host MCP and tool catalogs. */
export function mountCatalogFeature(options: RemoteFeatureContext): () => void {
  const controller = new RemoteCatalogController(options)
  const unregisterMcp = options.commands.register({
    name: 'mcp',
    description: 'List the MCP servers the host connects to',
    scope: 'sessionless',
    execute: controller.executeMcp,
  })
  const unregisterTools = options.commands.register({
    name: 'tools',
    description: 'List the tools visible to the current session',
    execute: controller.executeTools,
  })
  return () => {
    unregisterTools()
    unregisterMcp()
    controller.dispose()
  }
}
