/**
 * Unified `/plugin` overlay and command controller:
 * - `Discover`: merges Mayfly's `schemaVersion: 1` market (`DEFAULT_MARKET_INDEX_URL`, jsDelivr fallback,
 *   `mayfly.marketIndexUrl`) with native `client.remote.pluginMarket` (`listIndexes`, `search`, `readEntryDetail`,
 *   `plugin-market/changed`), degrading silently when `pluginMarket` is unmounted.
 * - `m` Manage Sources: edit/reset `mayfly.marketIndexUrl` via `settings.mutate('mayfly', ...)` and view/add/remove
 *   native DSH market index URLs via `listIndexes` / `setIndexes` (never passing Mayfly's URL to `setIndexes`).
 * - `Installed`: `listBundles`, `readBundleDetail`, `listPlugins` + `setPluginEnabled`, `listVersionExemptions` +
 *   `setVersionExemption`, and live install (`requestId = randomUUID()`, `install-state` + `install-log` 80-line tail,
 *   `cancelInstall`, and `waitForInstall` recovery across reconnect).
 * - `Loaded`: read-only runtime Cordis plugin tree and Agent preset compositions from `pluginInventory.list()`.
 *
 * @module @ephemeral-ai/mayfly/app/operations/plugin-marketplace
 */

import { randomUUID } from 'node:crypto'
import type {
  MayflyStatusRegistration,
  MayflyUiActionEvent,
  MayflyUiActionReply,
  MayflyUiEventContext,
  MayflyUiNode,
  MayflyUiObservationEvent,
} from '@ephemeral-ai/mayfly-ui'
import { ui } from '@ephemeral-ai/mayfly-ui'
import type { PluginEntryId, PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type {
  PluginInfo,
  PluginInstallLogChunk,
  PluginInstallProgress,
  PluginInstallRequestId,
  PluginUpdateProgress,
} from '@deepseek-ai/dsh-plugin-manager/types'
import type { MarketSearchResult } from '@deepseek-ai/dsh-plugin-market/types'
import { sanitizeShellOutput } from '../../core/shell-output.ts'
import { currentMayflySettings } from '../../frontend/settings.ts'
import { DEFAULT_MARKET_INDEX_URL, loadMarketCatalog, type CatalogResult } from '../../interaction/plugin-market/catalog.ts'
import {
  buildRows,
  defaultInstallSource,
  entrySupportsSource,
  findNativeTargetVersion,
  GROUP_MODES,
  groupRows,
  isMayflyProductPackage,
  MARKET_TABS,
  marketEntryInstallBlock,
  nativeEntryInstallBlock,
  newerVersion,
  packageInstallBlock,
  rowName,
  rowSpec,
  tabRows,
  usefulInTui,
  type GroupMode,
  type InstallSource,
  type MarketRow,
  type MarketTab,
  type NativeMarketSource,
} from '../../interaction/plugin-market/model.ts'
import {
  appendInstallLogChunk,
  buildBundleChildPlugins,
  buildInventoryRows,
  buildSourceRows,
  MAX_INSTALL_LOG_LINES,
  resolveBundleExemption,
  type BundleChildPlugin,
} from '../../interaction/plugin-market/submodels.ts'
import {
  childPluginDetailFacts,
  childPluginRowFacts,
  detailFacts,
  groupModeLabel,
  inventoryDetailFacts,
  loadedTabFacts,
  sourceDetailFacts,
  sourceRowFacts,
  tabFacts,
  type FactsEnv,
} from '../../interaction/plugin-market/facts.ts'
import {
  listId,
  MARKET_BREAKPOINT,
  PluginMarketplace,
  PluginMarketplaceChildPlugins,
  PluginMarketplaceForm,
  PluginMarketplaceLiveInstall,
  PluginMarketplaceLoading,
  PluginMarketplaceOffline,
  PluginMarketplaceSources,
  PluginMarketplaceUnavailable,
} from '../../components/marketplace.ts'
import { observeInteractionLocale } from '../../interaction/locale.ts'
import type { MarketEntry, MarketInstallRow } from '../../interaction/plugin-market/types.ts'
import type { BundleInfo, ChangeResult, ClientPluginManager } from '../../client/remote-face.ts'
import type { HostClient } from '../../client/types.ts'
import { remoteErrorMessage, remoteValue } from '../features/official.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import {
  failureText,
  mountPluginLocale,
  pluginTranslator,
  shortenDiagnostic,
} from './plugin-messages.ts'
import type { RemoteOperationsContext } from './support.ts'

interface MarketplaceController {
  execute(rawInput: string, signal: AbortSignal): Promise<CommandOutcome>
  onReconnect(): void
  dispose(): void
}

type CommandOutcome =
  | { readonly kind: 'success', readonly text?: string }
  | { readonly kind: 'error', readonly text: string }

interface OperationStatus {
  readonly text: string
  readonly tone: 'muted' | 'warning' | 'success' | 'danger'
}

type OperationReporter = (status: OperationStatus) => void
type RowAction = 'install' | 'update' | 'remove'

type CachedMarkdown = { readonly status: 'loading' } | { readonly status: 'ready', readonly markdown?: string }

type SubpageState =
  | { readonly kind: 'main' }
  | { readonly kind: 'sources' }
  | { readonly kind: 'form-mayfly-url' }
  | { readonly kind: 'form-add-native' }
  | { readonly kind: 'form-install-spec' }
  | { readonly kind: 'bundle-plugins', readonly bundleName: string }

interface ActiveInstall {
  readonly requestId: PluginInstallRequestId
  readonly name: string
  readonly spec: string
  readonly startGeneration: number
  phase: 'installing' | 'cancelling' | 'applying'
  attempt?: PluginInstallProgress['attempt']
  logLines: readonly string[]
  cancelling: boolean
  reconcileTask?: Promise<ChangeResult | null | undefined> | undefined
  onReconciled?: (result: ChangeResult | null) => void
}

const HOUR_MS = 3_600_000
const MAYFLY_SETTINGS_NS = 'mayfly'
const JSDELIVR_MIRROR_PREFIX = 'https://cdn.jsdelivr.net/gh/Ephemeral-AI-Lab/dsh-plugins'
const MAX_NATIVE_SEARCH_PAGES = 5

/** Extract the bare npm package name from an install spec (`@scope/pkg@1.0.0` → `@scope/pkg`), when recognizable. */
function specPackageName(spec: string): string {
  const trimmed = spec.trim()
  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/')
    if (slash === -1) return trimmed
    const ver = trimmed.indexOf('@', slash + 1)
    return ver === -1 ? trimmed : trimmed.slice(0, ver)
  }
  const at = trimmed.indexOf('@')
  return at > 0 ? trimmed.slice(0, at) : trimmed
}

/** Validate a user-entered HTTP(S) URL without embedded credentials or hash fragments. */
function isValidHttpIndexUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:')
      && parsed.username === '' && parsed.password === '' && parsed.hash === ''
  } catch {
    return false
  }
}

/** Check whether a candidate URL points at Mayfly's own `schemaVersion: 1` market index. */
function isMayflyMarketUrl(url: string, configuredMayflyUrl: string): boolean {
  const trimmed = url.trim()
  if (trimmed === DEFAULT_MARKET_INDEX_URL || trimmed.startsWith(JSDELIVR_MIRROR_PREFIX)) return true
  const custom = configuredMayflyUrl.trim()
  return custom !== '' && trimmed === custom
}

/** Read one string field from either an `activate` (`read`) or `submit` UI event. */
function submittedStringField(event: MayflyUiActionEvent, fieldId: string): string | undefined {
  const submission = event.kind === 'submit' ? event.submission : event.kind === 'activate' ? event.inputs : undefined
  const value = submission?.forms[0]?.fields.find(field => field.id === fieldId)?.value
  return typeof value === 'string' ? value : undefined
}

function resolveCurrentHost(context: RemoteOperationsContext): HostClient | undefined {
  return context.base.hosts.current()?.client ?? context.base.hosts.active?.() ?? context.base.hosts.list()[0]
}

function createMarketplace(context: RemoteOperationsContext, client: HostClient): MarketplaceController {
  const ctx = context.base.ctx
  const t = pluginTranslator(ctx)
  const notifications = ctx.get('mayflyUiInteraction')?.createNotificationOwner('mayfly.remote.market')
  let unloaded = false
  const owner = new AbortController()
  let pinnedGeneration = client.state.getSnapshot().generation
  const supportsReconnectWait = (): boolean => typeof client.remote.pluginManager?.waitForInstall === 'function'

  const isHostAttached = (): boolean => !unloaded && resolveCurrentHost(context) === client
  const isCurrent = (signal: AbortSignal): boolean => isHostAttached() && !signal.aborted
    && (supportsReconnectWait() || client.state.getSnapshot().generation === pinnedGeneration)

  let chip: MayflyStatusRegistration | undefined
  const panels = new Set<RemoteBrowserPanel>()
  const eventDisposers: Array<() => void> = []

  let catalog: CatalogResult | undefined
  let reloadGeneration = 0
  let nativeMarketLoaded = false
  let nativeMarketMounted = false
  let nativeSources: readonly NativeMarketSource[] = []
  let nativeGeneration = 0

  let bundles: readonly BundleInfo[] | undefined
  let bundleError: string | undefined
  let plugins: readonly PluginInfo[] = []
  let exemptions: Readonly<Record<string, readonly string[]>> = {}
  let exemptionWarnings: readonly string[] = []
  let bundleGeneration = 0

  let inventorySnapshot: PluginInventorySnapshot | undefined
  let inventoryUnavailable: string | undefined
  let inventoryLoaded = false
  let inventoryGeneration = 0

  let detailCacheEpoch = 0
  const entryDetails = new Map<string, CachedMarkdown>()
  const bundleDetails = new Map<string, CachedMarkdown>()

  let operationInFlight = false
  let activeInstall: ActiveInstall | undefined
  let pendingChanges = 0
  const sources = new Map<string, InstallSource>()
  const subscribers = new Set<() => void>()

  const publishAll = (): void => {
    if (unloaded) return
    for (const notify of subscribers) notify()
  }

  const dispose = (): void => {
    unloaded = true
    owner.abort()
    for (const off of eventDisposers.splice(0).reverse()) off()
    chip?.dispose()
    chip = undefined
    notifications?.dispose()
    for (const panel of panels) panel.close()
    panels.clear()
    subscribers.clear()
    offLocale()
  }

  const locale = (): 'zh' | 'en' => ctx.mayflyLocale.snapshot.locale
  const env = (): FactsEnv => ({ t, locale: locale() })
  const configuredMayflyUrl = (): string => currentMayflySettings(ctx).marketIndexUrl
  const indexUrl = (): string => configuredMayflyUrl() || DEFAULT_MARKET_INDEX_URL
  const nativeEntryCount = (): number => nativeSources.reduce((acc, s) => acc + s.entries.length, 0)

  /** Own a forwarded Remote event listener disposer when `$on` exists on `client.remote`. */
  const ownRemote = (off: (() => void) | undefined): void => {
    if (off !== undefined) eventDisposers.push(off)
  }

  /** Load (or force-reload) Mayfly's read-only catalog (`schemaVersion: 1`). */
  const reloadMayfly = (force: boolean, signal: AbortSignal): Promise<CatalogResult> => {
    const gen = ++reloadGeneration
    return loadMarketCatalog(indexUrl(), force).then(result => {
      if (!isCurrent(signal) || gen !== reloadGeneration) return result
      catalog = result
      return result
    })
  }

  /** Search all pages (up to `MAX_NATIVE_SEARCH_PAGES`) of one native DSH market index. */
  const fetchNativeIndexPages = async (
    market: NonNullable<HostClient['remote']['pluginMarket']>,
    url: string,
    force: boolean,
  ): Promise<
    | { readonly ok: true, readonly result: MarketSearchResult }
    | { readonly ok: false, readonly error: string }
  > => {
    try {
      const first = await market.search(url, {
        sort: { kind: 'index' },
        offset: 0,
        limit: 100,
        ...(force ? { refresh: true } : {}),
      })
      if (!first.ok) return { ok: false, error: first.error.message }
      const entries = [...first.value.entries]
      let nextOffset = first.value.nextOffset
      let pages = 1
      while (nextOffset !== null && pages < MAX_NATIVE_SEARCH_PAGES) {
        const next = await market.search(url, {
          sort: { kind: 'index' },
          offset: nextOffset,
          limit: 100,
          fetchedAt: first.value.fetchedAt,
        })
        if (!next.ok) break
        entries.push(...next.value.entries)
        nextOffset = next.value.nextOffset
        pages += 1
      }
      return { ok: true, result: { ...first.value, entries } }
    } catch (error) {
      return { ok: false, error: remoteErrorMessage(error) }
    }
  }

  /** Query native `client.remote.pluginMarket` (`listIndexes` + `search`), degrading silently if unmounted. */
  const reloadNativeMarket = async (force: boolean, signal: AbortSignal): Promise<void> => {
    const gen = ++nativeGeneration
    const market = client.remote.pluginMarket
    if (market === undefined) {
      if (isCurrent(signal) && gen === nativeGeneration) {
        nativeMarketMounted = false
        nativeSources = []
        nativeMarketLoaded = true
      }
      return
    }
    try {
      const listed = await market.listIndexes()
      if (!isCurrent(signal) || gen !== nativeGeneration) return
      if (!listed.ok) {
        nativeMarketMounted = false
        nativeSources = []
        nativeMarketLoaded = true
        return
      }
      nativeMarketMounted = true
      const resolved = await Promise.all(listed.value.map(async (summary): Promise<NativeMarketSource> => {
        const searched = await fetchNativeIndexPages(market, summary.url, force)
        if (!searched.ok) {
          return {
            url: summary.url,
            status: 'failed',
            ...(summary.title === undefined ? {} : { title: summary.title }),
            ...(summary.description === undefined ? {} : { description: summary.description }),
            entries: [],
            error: summary.error ?? searched.error,
          }
        }
        const value = searched.result
        return {
          url: summary.url,
          status: 'ready',
          title: value.title,
          ...(value.description === undefined ? {} : { description: value.description }),
          categories: value.metadata.categories,
          labels: value.metadata.labels,
          entries: value.entries,
          total: value.total,
          fetchedAt: value.fetchedAt,
          ...(summary.error === undefined ? {} : { error: summary.error }),
        }
      }))
      if (!isCurrent(signal) || gen !== nativeGeneration) return
      nativeSources = resolved
      nativeMarketLoaded = true
    } catch {
      if (!isCurrent(signal) || gen !== nativeGeneration) return
      nativeMarketMounted = false
      nativeSources = []
      nativeMarketLoaded = true
    }
  }

  /** Reload both Mayfly's market and native DSH markets in parallel. */
  const reloadAllMarkets = async (force: boolean, signal: AbortSignal): Promise<CatalogResult> => {
    if (force) {
      detailCacheEpoch += 1
      entryDetails.clear()
    }
    const [mayflyResult] = await Promise.all([
      reloadMayfly(force, signal),
      reloadNativeMarket(force, signal),
    ])
    return mayflyResult
  }

  /** Read `listBundles` plus optional `listPlugins` and `listVersionExemptions` from `pluginManager`. */
  const refreshBundles = async (manager: ClientPluginManager, signal: AbortSignal): Promise<boolean> => {
    const gen = ++bundleGeneration
    const optionalManager = manager as Partial<ClientPluginManager>
    try {
      const [loadedBundles, pluginsRes, exemptionsRes] = await Promise.all([
        remoteValue(manager.listBundles()),
        typeof optionalManager.listPlugins === 'function'
          ? optionalManager.listPlugins().catch(() => undefined)
          : Promise.resolve(undefined),
        typeof optionalManager.listVersionExemptions === 'function'
          ? optionalManager.listVersionExemptions().catch(() => undefined)
          : Promise.resolve(undefined),
      ])
      if (!isCurrent(signal) || gen !== bundleGeneration) return false
      bundles = loadedBundles
      bundleError = undefined
      if (pluginsRes !== undefined && pluginsRes.ok) plugins = pluginsRes.value
      if (exemptionsRes !== undefined && exemptionsRes.ok) {
        exemptions = exemptionsRes.value.exemptions
        exemptionWarnings = exemptionsRes.value.warnings
      }
      return true
    } catch (error) {
      if (!isCurrent(signal) || gen !== bundleGeneration) return false
      bundleError = error instanceof Error ? error.message : String(error)
      return false
    }
  }

  /** Read live runtime Cordis inventory (`pluginInventory.list()`) for the read-only `Loaded` tab. */
  const refreshInventory = async (signal: AbortSignal): Promise<void> => {
    const gen = ++inventoryGeneration
    const inv = client.remote.pluginInventory
    if (inv === undefined) {
      if (isCurrent(signal) && gen === inventoryGeneration) {
        inventorySnapshot = undefined
        inventoryUnavailable = t('Runtime plugin inventory is not mounted on this Host')
        inventoryLoaded = true
      }
      return
    }
    try {
      const res = await inv.list()
      if (!isCurrent(signal) || gen !== inventoryGeneration) return
      if (!res.ok) {
        inventorySnapshot = undefined
        inventoryUnavailable = res.error.message
        inventoryLoaded = true
        return
      }
      inventorySnapshot = res.value
      inventoryUnavailable = undefined
      inventoryLoaded = true
    } catch (error) {
      if (!isCurrent(signal) || gen !== inventoryGeneration) return
      inventorySnapshot = undefined
      inventoryUnavailable = remoteErrorMessage(error)
      inventoryLoaded = true
    }
  }

  /** Lazy-load markdown detail for a native `pluginMarket` entry. */
  const ensureEntryDetail = (row: MarketRow, signal: AbortSignal): CachedMarkdown | undefined => {
    const native = row.nativeEntry
    const market = client.remote.pluginMarket
    if (native === undefined || market === undefined || typeof market.readEntryDetail !== 'function') return undefined
    const target = findNativeTargetVersion(native.listing)
    if (target === undefined) return undefined
    const lang = locale()
    const key = `${native.indexUrl}\0${native.listing.name}\0${target.version}\0${lang}`
    const cached = entryDetails.get(key)
    if (cached !== undefined) return cached
    const epoch = detailCacheEpoch
    const loading: CachedMarkdown = { status: 'loading' }
    entryDetails.set(key, loading)
    void market.readEntryDetail(native.indexUrl, native.listing.name, target.version, lang)
      .then(res => {
        if (!isCurrent(signal) || epoch !== detailCacheEpoch) return
        entryDetails.set(key, {
          status: 'ready',
          ...(res.ok && res.value.status === 'found' ? { markdown: res.value.markdown } : {}),
        })
        publishAll()
      })
      .catch(() => {
        if (!isCurrent(signal) || epoch !== detailCacheEpoch) return
        entryDetails.set(key, { status: 'ready' })
        publishAll()
      })
    return loading
  }

  /** Lazy-load markdown detail for an installed bundle (`pluginManager.readBundleDetail`). */
  const ensureBundleDetail = (row: MarketRow, signal: AbortSignal): CachedMarkdown | undefined => {
    const bundle = row.bundle
    const manager = client.remote.pluginManager as Partial<ClientPluginManager> | undefined
    if (bundle === undefined || !bundle.installed || typeof manager?.readBundleDetail !== 'function') return undefined
    const lang = locale()
    const key = `${bundle.name}\0${lang}`
    const cached = bundleDetails.get(key)
    if (cached !== undefined) return cached
    const epoch = detailCacheEpoch
    const loading: CachedMarkdown = { status: 'loading' }
    bundleDetails.set(key, loading)
    void manager.readBundleDetail(bundle.name, lang)
      .then(res => {
        if (!isCurrent(signal) || epoch !== detailCacheEpoch) return
        bundleDetails.set(key, {
          status: 'ready',
          ...(res.ok && res.value.status === 'found' ? { markdown: res.value.markdown } : {}),
        })
        publishAll()
      })
      .catch(() => {
        if (!isCurrent(signal) || epoch !== detailCacheEpoch) return
        bundleDetails.set(key, { status: 'ready' })
        publishAll()
      })
    return loading
  }

  const remoteEvents = client.remote as Partial<Pick<HostClient['remote'], '$on'>>

  // Subscribe to Host-forwarded market & manager events (Fiber-owned via `dispose()`).
  ownRemote(remoteEvents.$on?.('plugin-market/changed', () => {
    if (!isHostAttached()) return
    detailCacheEpoch += 1
    entryDetails.clear()
    void reloadNativeMarket(false, owner.signal).then(() => { publishAll() })
  }))

  ownRemote(remoteEvents.$on?.('plugin-manager/changed', () => {
    if (!isHostAttached()) return
    const manager = client.remote.pluginManager
    if (manager === undefined) return
    detailCacheEpoch += 1
    bundleDetails.clear()
    void Promise.all([
      refreshBundles(manager, owner.signal),
      ...(nativeMarketMounted ? [reloadNativeMarket(false, owner.signal)] : []),
      ...(inventoryLoaded ? [refreshInventory(owner.signal)] : []),
    ]).then(() => { publishAll() })
  }))

  ownRemote(remoteEvents.$on?.('plugin-manager/install-state', (progress: PluginInstallProgress) => {
    if (!isHostAttached() || activeInstall?.requestId !== progress.requestId) return
    activeInstall.phase = progress.phase
    activeInstall.attempt = progress.attempt
    publishAll()
  }))

  ownRemote(remoteEvents.$on?.('plugin-manager/update-state', (progress: PluginUpdateProgress) => {
    if (!isHostAttached() || activeInstall?.requestId !== progress.requestId) return
    publishAll()
  }))

  ownRemote(remoteEvents.$on?.('plugin-manager/install-log', (chunk: PluginInstallLogChunk) => {
    if (!isHostAttached() || chunk.requestId === undefined || activeInstall?.requestId !== chunk.requestId) return
    const sanitized = sanitizeShellOutput(chunk.text)
    activeInstall.logLines = appendInstallLogChunk(activeInstall.logLines, chunk.stream, sanitized, MAX_INSTALL_LOG_LINES)
    publishAll()
  }))

  /** Reconcile an in-flight install via `waitForInstall(requestId)` when the same Host reconnects. */
  const reconcileActiveInstall = (install: ActiveInstall): Promise<ChangeResult | null | undefined> => {
    if (install.reconcileTask !== undefined) return install.reconcileTask
    const waitForInstall = client.remote.pluginManager.waitForInstall.bind(client.remote.pluginManager)
    const task = (async (): Promise<ChangeResult | null | undefined> => {
      try {
        const waited = await waitForInstall(install.requestId)
        if (!isHostAttached() || activeInstall !== install || !waited.ok) return undefined
        install.onReconciled?.(waited.value)
        return waited.value
      } catch {
        return undefined
      }
    })()
    install.reconcileTask = task
    return task
  }

  const onReconnect = (): void => {
    if (!isHostAttached()) return
    const snap = client.state.getSnapshot()
    pinnedGeneration = snap.generation
    if (snap.status !== 'connected') return
    if (activeInstall !== undefined && snap.generation !== activeInstall.startGeneration) {
      activeInstall.reconcileTask = undefined
      void reconcileActiveInstall(activeInstall)
    }
    const manager = client.remote.pluginManager
    if (manager !== undefined && bundles !== undefined && activeInstall === undefined) {
      void Promise.all([
        refreshBundles(manager, owner.signal),
        ...(nativeMarketLoaded ? [reloadNativeMarket(false, owner.signal)] : []),
        ...(inventoryLoaded ? [refreshInventory(owner.signal)] : []),
      ]).then(() => { publishAll() })
    }
  }

  const entries = (): readonly MarketEntry[] => {
    if (catalog === undefined || catalog.status === 'offline') return []
    return catalog.index.entries
  }

  const rows = (): readonly MarketRow[] => buildRows(entries(), bundles ?? [], nativeSources)

  const findRow = (id: string): MarketRow | undefined => {
    const visible = rows().find(row =>
      row.id === id
      || row.entry?.id === id
      || row.entry?.install.rows.some(item => item.name === id) === true
      || row.nativeEntry?.listing.name === id
      || row.bundle?.name === id)
    if (visible !== undefined) return visible
    const entry = entries().find(candidate => candidate.id === id || candidate.install.rows.some(item => item.name === id))
    return entry === undefined ? undefined : { id: entry.id, entry, state: 'removed', installed: false, partial: false, removable: false }
  }

  const syncChip = (): void => {
    if (unloaded || pendingChanges === 0) return
    const status = ctx.get('mayflyStatus')
    if (status === undefined) return
    chip ??= status.register({ id: 'mayfly.plugin-restart', priority: 3, overflow: 'hide' }, null)
    chip.set(ui.text(t(pendingChanges === 1 ? '↻ {count} plugin change' : '↻ {count} plugin changes', { count: pendingChanges }), { tone: 'warning' }))
  }
  const offLocale = observeInteractionLocale(ctx, syncChip)

  const notifyInto = (operationId: string, signal: AbortSignal): OperationReporter => status => {
    if (!isCurrent(signal)) return
    notifications?.report(operationId, { kind: 'app', targetId: 'plugin-market' }, {
      message: status.text,
      severity: status.tone === 'danger' ? 'error' : status.tone === 'muted' ? 'info' : status.tone,
      ...(status.tone === 'muted' ? { purpose: 'progress' as const } : {}),
    }, operationId)
  }

  function installCall(row: MarketInstallRow, bundle: BundleInfo | undefined, source: InstallSource): { readonly spec: string, readonly saveExact: boolean } {
    if (source === 'npm' && bundle?.installTarget !== undefined) return { spec: bundle.installTarget.spec, saveExact: true }
    return { spec: rowSpec(row, source)!, saveExact: false }
  }

  function needsEnable(entry: MarketEntry, row: MarketInstallRow, bundle: BundleInfo | undefined): boolean {
    if (bundle === undefined) return false
    if (bundle.availability === 'installation' && !bundle.installed) return true
    return bundle.installed && !bundle.enabled && newerVersion(row, bundle, entry) === undefined
  }

  /** Cancel the active live install on explicit user request (`Esc` / Cancel). */
  const cancelActiveInstall = async (report?: OperationReporter): Promise<void> => {
    const install = activeInstall
    const manager = client.remote.pluginManager as Partial<ClientPluginManager> | undefined
    if (install === undefined || install.cancelling) return
    install.cancelling = true
    install.phase = 'cancelling'
    publishAll()
    report?.({ text: t('cancelling installation...'), tone: 'muted' })
    if (typeof manager?.cancelInstall !== 'function') return
    try {
      const res = await manager.cancelInstall(install.requestId)
      if (!isHostAttached()) return
      if (res.ok && res.value.status === 'too-late') {
        report?.({ text: t('installation already finished before cancellation'), tone: 'warning' })
      }
    } catch {
      // Cancellation outcomes settle through the install/waitForInstall result itself.
    }
  }

  /** Execute one `installBundle(spec, { ..., requestId })` step with live progress, log tail, cancel, and reconnect join. */
  async function executeLiveInstallBundle(
    manager: ClientPluginManager,
    name: string,
    spec: string,
    options: { readonly saveExact?: boolean, readonly registry?: string },
    signal: AbortSignal,
  ): Promise<{ readonly kind: 'settled', readonly result: ChangeResult } | { readonly kind: 'unknown-after-reconnect' }> {
    const requestId = randomUUID() as PluginInstallRequestId
    const startGeneration = client.state.getSnapshot().generation
    let resolveReconciled!: (result: ChangeResult | null) => void
    const reconciledPromise = new Promise<ChangeResult | null>(resolve => { resolveReconciled = resolve })
    const install: ActiveInstall = {
      requestId,
      name,
      spec,
      startGeneration,
      phase: 'installing',
      logLines: [],
      cancelling: false,
      onReconciled: resolveReconciled,
    }
    activeInstall = install
    publishAll()
    try {
      const callPromise = manager.installBundle(spec, {
        enabled: true,
        requestId,
        ...(options.saveExact === true ? { saveExact: true } : {}),
        ...(options.registry === undefined ? {} : { registry: options.registry }),
      })
      const outcome = await Promise.race([
        callPromise.then(res => ({ tag: 'direct' as const, res })),
        reconciledPromise.then(waited => ({ tag: 'reconciled' as const, waited })),
      ])
      if (!isCurrent(signal)) throw new Error('cancelled')
      if (outcome.tag === 'reconciled') {
        return outcome.waited === null ? { kind: 'unknown-after-reconnect' } : { kind: 'settled', result: outcome.waited }
      }
      if (outcome.res.ok) return { kind: 'settled', result: outcome.res.value }
      // If a reconnect occurred while the RPC reply was in flight, attach via `waitForInstall(requestId)` instead of failing blindly.
      if (client.state.getSnapshot().generation !== startGeneration && supportsReconnectWait()) {
        const recovered = await reconcileActiveInstall(install)
        if (recovered !== undefined) {
          return recovered === null ? { kind: 'unknown-after-reconnect' } : { kind: 'settled', result: recovered }
        }
      }
      throw new Error(outcome.res.error.message)
    } finally {
      if (activeInstall === install) {
        activeInstall = undefined
        publishAll()
      }
    }
  }

  /** Apply common `ChangeResult` reporting and state refresh for install/update operations. */
  async function handleInstallOutcome(
    manager: ClientPluginManager,
    outcome: { readonly kind: 'settled', readonly result: ChangeResult } | { readonly kind: 'unknown-after-reconnect' },
    updating: boolean,
    prefixLabel: string,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean, readonly restart: boolean }> {
    if (outcome.kind === 'unknown-after-reconnect') {
      await refreshBundles(manager, signal)
      report({ text: t('installation status unknown after reconnect; refreshed installed plugins'), tone: 'warning' })
      return { ok: false, restart: false }
    }
    const { result } = outcome
    if (result.application === 'failed') {
      await refreshBundles(manager, signal)
      report({
        text: t(updating ? 'update failed: {message}' : 'install failed: {message}', {
          message: shortenDiagnostic(`${prefixLabel}${failureText(result)}`),
        }),
        tone: 'danger',
      })
      return { ok: false, restart: false }
    }
    if (result.application === 'cancelled') {
      await refreshBundles(manager, signal)
      report({ text: 'installation cancelled', tone: 'warning' })
      return { ok: false, restart: false }
    }
    if (result.application === 'overridden') {
      await refreshBundles(manager, signal)
      report({ text: 'change saved but overridden by the composition', tone: 'warning' })
      return { ok: false, restart: false }
    }
    return { ok: true, restart: result.application === 'restart-required' }
  }

  /** Install, update, or enable every present row of one Mayfly catalog entry. */
  async function installMayflyEntry(
    manager: ClientPluginManager,
    row: MarketRow,
    source: InstallSource,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    const entry = row.entry!
    const current = await remoteValue(manager.listBundles())
    if (!isCurrent(signal)) return false
    const updating = entry.install.rows.some(item => current.some(bundle => bundle.name === item.name && bundle.installed))
    report({
      text: t(updating ? 'updating "{name}" via {source}...' : 'installing "{name}" via {source}...', { name: entry.displayName, source }),
      tone: 'muted',
    })
    let restart = false
    for (const item of entry.install.rows) {
      const bundle = current.find(candidate => candidate.name === item.name)
      const prefix = entry.install.rows.length > 1 ? `${item.name}: ` : ''
      if (needsEnable(entry, item, bundle)) {
        const enabledResult = await remoteValue(manager.setBundleEnabled(item.name, true))
        if (!isCurrent(signal)) return false
        const settled = await handleInstallOutcome(manager, { kind: 'settled', result: enabledResult }, updating, prefix, report, signal)
        if (!settled.ok) return false
        if (settled.restart) restart = true
      } else {
        const call = installCall(item, bundle, source)
        const outcome = await executeLiveInstallBundle(manager, entry.displayName, call.spec, { saveExact: call.saveExact }, signal)
        if (!isCurrent(signal)) return false
        const settled = await handleInstallOutcome(manager, outcome, updating, prefix, report, signal)
        if (!settled.ok) return false
        if (settled.restart) restart = true
      }
    }
    await refreshBundles(manager, signal)
    if (!isCurrent(signal)) return false
    if (restart) {
      pendingChanges += 1
      syncChip()
    }
    report({
      text: restart
        ? t(updating ? 'updated; restart Mayfly and start a new session to apply' : 'installed; restart Mayfly and start a new session to apply')
        : updating ? 'updated' : t('installed'),
      tone: 'success',
    })
    return true
  }

  /** Install or update a native `pluginMarket` entry through `pluginManager`. */
  async function installNativeMarketEntry(
    manager: ClientPluginManager,
    row: MarketRow,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    const native = row.nativeEntry!
    const target = findNativeTargetVersion(native.listing)!
    const displayName = rowName(row, locale())
    const current = await remoteValue(manager.listBundles())
    if (!isCurrent(signal)) return false
    const existing = current.find(bundle => bundle.name === native.listing.name)
    const updating = existing?.installed === true
    report({
      text: t(updating ? 'updating "{name}" via {source}...' : 'installing "{name}" via {source}...', {
        name: displayName,
        source: target.source.type,
      }),
      tone: 'muted',
    })
    if (existing !== undefined && existing.installed && !existing.enabled && row.state === 'repair') {
      const enabledResult = await remoteValue(manager.setBundleEnabled(existing.name, true))
      if (!isCurrent(signal)) return false
      const settled = await handleInstallOutcome(manager, { kind: 'settled', result: enabledResult }, false, '', report, signal)
      if (!settled.ok) return false
      await Promise.all([refreshBundles(manager, signal), reloadNativeMarket(false, signal)])
      if (!isCurrent(signal)) return false
      if (settled.restart) { pendingChanges += 1; syncChip() }
      report({ text: settled.restart ? t('installed; restart Mayfly and start a new session to apply') : t('installed'), tone: 'success' })
      return true
    }
    const outcome = await executeLiveInstallBundle(
      manager,
      displayName,
      target.install.spec,
      target.install.registry === undefined ? {} : { registry: target.install.registry },
      signal,
    )
    if (!isCurrent(signal)) return false
    const settled = await handleInstallOutcome(manager, outcome, updating, '', report, signal)
    if (!settled.ok) return false
    await Promise.all([refreshBundles(manager, signal), reloadNativeMarket(false, signal)])
    if (!isCurrent(signal)) return false
    if (settled.restart) {
      pendingChanges += 1
      syncChip()
    }
    report({
      text: settled.restart
        ? t(updating ? 'updated; restart Mayfly and start a new session to apply' : 'installed; restart Mayfly and start a new session to apply')
        : updating ? 'updated' : t('installed'),
      tone: 'success',
    })
    return true
  }

  /** Serialize one `pluginManager` operation (`install`, `update`, `remove`, or arbitrary spec install). */
  async function withManagerOperation(
    failureVerb: RowAction,
    run: (manager: ClientPluginManager) => Promise<boolean>,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (operationInFlight) {
      report({ text: t('a plugin operation is already running'), tone: 'warning' })
      return false
    }
    const manager = client.remote.pluginManager
    if (manager === undefined) {
      report({ text: 'plugin manager is unavailable: the native plugin service is not mounted', tone: 'danger' })
      return false
    }
    operationInFlight = true
    try {
      return await run(manager)
    } catch (error) {
      if (!isCurrent(signal)) return false
      await refreshBundles(manager, signal)
      if (!isCurrent(signal)) return false
      const message = shortenDiagnostic(error instanceof Error ? error.message : String(error))
      report({
        text: t(failureVerb === 'remove' ? 'uninstall failed: {message}' : failureVerb === 'update' ? 'update failed: {message}' : 'install failed: {message}', { message }),
        tone: 'danger',
      })
      return false
    } finally {
      operationInFlight = false
    }
  }

  /** Install an arbitrary user-entered package spec (`i` on `Installed` or `/plugin install <spec>`). */
  function installArbitrarySpec(spec: string, report: OperationReporter, signal: AbortSignal): Promise<boolean> {
    return withManagerOperation('install', async manager => {
      report({ text: t('Installing {name}...', { name: spec }), tone: 'muted' })
      const outcome = await executeLiveInstallBundle(manager, spec, spec, {}, signal)
      if (!isCurrent(signal)) return false
      const settled = await handleInstallOutcome(manager, outcome, false, '', report, signal)
      if (!settled.ok) return false
      detailCacheEpoch += 1
      bundleDetails.clear()
      await refreshBundles(manager, signal)
      if (!isCurrent(signal)) return false
      if (settled.restart) {
        pendingChanges += 1
        syncChip()
      }
      report({
        text: settled.restart ? t('installed; restart Mayfly and start a new session to apply') : t('installed'),
        tone: 'success',
      })
      return true
    }, report, signal)
  }

  /** Remove every installed row of one entry (or one native/unlisted bundle) through `pluginManager`. */
  async function removeEntry(
    manager: ClientPluginManager,
    row: MarketRow,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    const current = await remoteValue(manager.listBundles())
    if (!isCurrent(signal)) return false
    const entry = row.entry
    const names = entry !== undefined
      ? entry.install.rows.map(item => item.name).filter(name => current.some(bundle => bundle.name === name && bundle.installed))
      : row.nativeEntry !== undefined
        ? [row.nativeEntry.listing.name].filter(name => current.some(bundle => bundle.name === name && bundle.installed))
        : [row.bundle!.name]
    if (names.length === 0) {
      report({ text: t('"{name}" is not installed in this profile', { name: rowName(row, locale()) }), tone: 'danger' })
      return false
    }
    const blocked = current.filter(bundle => names.includes(bundle.name) && !bundle.removable)
    if (blocked.length > 0) {
      report({
        text: blocked.map(bundle => `${bundle.name}: ${bundle.readOnlyReason === 'management-required' ? 'the plugin manager protects this bundle' : 'this bundle is not removable'}`).join('; '),
        tone: 'danger',
      })
      return false
    }
    report({ text: t('removing "{name}"...', { name: rowName(row, locale()) }), tone: 'muted' })
    let restart = false
    for (const name of names) {
      const result = await remoteValue(manager.removeBundle(name))
      if (!isCurrent(signal)) return false
      if (result.application === 'failed') {
        await refreshBundles(manager, signal)
        report({ text: t('uninstall failed: {message}', { message: shortenDiagnostic(failureText(result)) }), tone: 'danger' })
        return false
      }
      if (result.application === 'cancelled') {
        await refreshBundles(manager, signal)
        report({ text: 'removal cancelled', tone: 'warning' })
        return false
      }
      if (result.application === 'restart-required') restart = true
    }
    detailCacheEpoch += 1
    bundleDetails.clear()
    await Promise.all([
      refreshBundles(manager, signal),
      ...(nativeMarketMounted ? [reloadNativeMarket(false, signal)] : []),
    ])
    if (!isCurrent(signal)) return false
    if (restart) {
      pendingChanges += 1
      syncChip()
    }
    report({ text: restart ? t('removed; restart Mayfly and start a new session to apply') : 'removed', tone: 'success' })
    return true
  }

  /** Run one row install, update, or removal through the native service, serialized one at a time. */
  function operate(
    row: MarketRow,
    action: RowAction,
    source: InstallSource | undefined,
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    return withManagerOperation(action, manager => {
      if (action === 'remove') return removeEntry(manager, row, report, signal)
      if (row.entry !== undefined) return installMayflyEntry(manager, row, source!, report, signal)
      return installNativeMarketEntry(manager, row, report, signal)
    }, report, signal)
  }

  /** Shared row guards before running an install, update, or removal. */
  async function runOperation(
    row: MarketRow,
    action: RowAction,
    reporter: OperationReporter,
    signal: AbortSignal,
    requestedSource?: InstallSource,
  ): Promise<boolean> {
    if (action === 'remove') {
      if (!row.installed) {
        reporter({ text: t('"{name}" is not installed in this profile', { name: rowName(row, locale()) }), tone: 'danger' })
        return false
      }
      if (row.removable === false) {
        reporter({ text: 'the plugin manager does not allow removing this bundle', tone: 'danger' })
        return false
      }
      return operate(row, 'remove', undefined, reporter, signal)
    }
    if (row.entry !== undefined) {
      const entry = row.entry
      const installBlock = marketEntryInstallBlock(entry)
      if (installBlock !== undefined) {
        reporter({ text: t(installBlock), tone: 'danger' })
        return false
      }
      if (row.state === 'installed') {
        reporter({ text: t('"{name}" is already installed and up to date', { name: entry.displayName }), tone: 'success' })
        return true
      }
      if (usefulInTui(entry) === false) {
        reporter({ text: t('web-only plugin: it contributes nothing in this terminal frontend'), tone: 'warning' })
      }
      const source = requestedSource ?? sources.get(entry.id) ?? defaultInstallSource(entry)
      if (source === undefined) {
        reporter({ text: t('"{name}" has no common install source for every package', { name: entry.displayName }), tone: 'danger' })
        return false
      }
      if (!entrySupportsSource(entry, source)) {
        reporter({ text: t('"{name}" has no {source} install source', { name: entry.displayName, source }), tone: 'danger' })
        return false
      }
      return operate(row, action, source, reporter, signal)
    }
    if (row.nativeEntry !== undefined) {
      const block = nativeEntryInstallBlock(row.nativeEntry.listing)
      if (block !== undefined) {
        reporter({ text: t(block), tone: 'danger' })
        return false
      }
      if (row.state === 'installed') {
        reporter({ text: t('"{name}" is already installed and up to date', { name: rowName(row, locale()) }), tone: 'success' })
        return true
      }
      return operate(row, action, undefined, reporter, signal)
    }
    reporter({ text: 'this bundle is not listed in the marketplace index', tone: 'danger' })
    return false
  }

  /** Serialize one direct `ChangeResult` mutation (`setBundleEnabled`, `setPluginEnabled`, `setVersionExemption`). */
  async function runChangeMutation(
    call: (manager: ClientPluginManager) => Promise<ChangeResult>,
    messages: { readonly applied: string, readonly restartRequired: string, readonly refreshMarket?: boolean },
    report: OperationReporter,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (operationInFlight) {
      report({ text: t('a plugin operation is already running'), tone: 'warning' })
      return false
    }
    const manager = client.remote.pluginManager
    if (manager === undefined) return false
    operationInFlight = true
    try {
      const res = await call(manager)
      if (!isCurrent(signal)) return false
      await Promise.all([
        refreshBundles(manager, signal),
        ...(messages.refreshMarket === true && nativeMarketMounted ? [reloadNativeMarket(false, signal)] : []),
      ])
      if (!isCurrent(signal)) return false
      if (res.application === 'failed') {
        report({ text: shortenDiagnostic(failureText(res)), tone: 'danger' })
        return false
      }
      if (res.application === 'overridden') {
        report({ text: 'change saved but overridden by the composition', tone: 'warning' })
        return false
      }
      if (res.application === 'restart-required') {
        pendingChanges += 1
        syncChip()
        report({ text: messages.restartRequired, tone: 'success' })
        return true
      }
      report({ text: messages.applied, tone: 'success' })
      return true
    } catch (error) {
      if (!isCurrent(signal)) return false
      report({ text: shortenDiagnostic(remoteErrorMessage(error)), tone: 'danger' })
      return false
    } finally {
      operationInFlight = false
    }
  }

  /** Toggle bundle enablement (`setBundleEnabled`). */
  function toggleBundleEnabled(row: MarketRow, report: OperationReporter, signal: AbortSignal): Promise<boolean> {
    const bundle = row.bundle!
    const targetEnabled = !bundle.enabled
    const name = rowName(row, locale())
    return runChangeMutation(
      manager => remoteValue(manager.setBundleEnabled(bundle.name, targetEnabled)),
      {
        applied: t(targetEnabled ? 'enabled "{name}"' : 'disabled "{name}"', { name }),
        restartRequired: t('updated "{name}"; restart Mayfly and start a new session to apply', { name }),
      },
      report,
      signal,
    )
  }

  /** Toggle an individual child plugin (`setPluginEnabled`). */
  function toggleChildPlugin(plugin: BundleChildPlugin, report: OperationReporter, signal: AbortSignal): Promise<boolean> {
    const targetEnabled = !plugin.enabled
    return runChangeMutation(
      manager => remoteValue(manager.setPluginEnabled(plugin.entryId as PluginEntryId, targetEnabled)),
      {
        applied: t(targetEnabled ? 'enabled "{name}"' : 'disabled "{name}"', { name: plugin.title }),
        restartRequired: t('updated "{name}"; restart Mayfly and start a new session to apply', { name: plugin.title }),
      },
      report,
      signal,
    )
  }

  /** Grant or revoke a plugin version exemption (`setVersionExemption`). */
  function toggleVersionExemption(row: MarketRow, report: OperationReporter, signal: AbortSignal): Promise<boolean> {
    const ex = resolveBundleExemption(row.bundle, row.nativeEntry, exemptions)
    if (ex.kind === 'none') return Promise.resolve(false)
    const granting = ex.kind === 'incompatible'
    return runChangeMutation(
      manager => remoteValue(manager.setVersionExemption(ex.packageVersion, ex.runtimeVersion, granting, granting ? true : undefined)),
      {
        applied: t(granting ? 'version exemption granted' : 'version exemption revoked'),
        restartRequired: t(granting
          ? 'version exemption granted; restart Mayfly and start a new session to apply'
          : 'version exemption revoked; restart Mayfly and start a new session to apply'),
        refreshMarket: true,
      },
      report,
      signal,
    )
  }

  /** Mutate `mayfly.marketIndexUrl` in the `mayfly` settings namespace (empty string resets to default). */
  async function saveMayflyIndexUrl(nextUrl: string, signal: AbortSignal): Promise<{ readonly ok: boolean, readonly message: string }> {
    const trimmed = nextUrl.trim()
    if (trimmed !== '' && !isValidHttpIndexUrl(trimmed)) {
      return { ok: false, message: t('Enter a valid http:// or https:// index URL') }
    }
    const settingsService = (client.remote as Partial<Pick<HostClient['remote'], 'settings'>>).settings
    if (settingsService === undefined) {
      return { ok: false, message: t('Settings service is unavailable or read-only on this Host') }
    }
    try {
      const described = await remoteValue(settingsService.describe())
      if (!isCurrent(signal)) return { ok: false, message: '' }
      const descriptor = described.namespaces.find(ns => ns.ns === MAYFLY_SETTINGS_NS)
      if (descriptor === undefined || !described.writable) {
        return { ok: false, message: t('Settings service is unavailable or read-only on this Host') }
      }
      await remoteValue(settingsService.mutate(
        MAYFLY_SETTINGS_NS,
        [trimmed === ''
          ? { op: 'unset', path: ['marketIndexUrl'] }
          : { op: 'set', path: ['marketIndexUrl'], value: trimmed }],
        descriptor.revision,
      ))
      if (!isCurrent(signal)) return { ok: false, message: '' }
      detailCacheEpoch += 1
      await reloadMayfly(true, signal)
      return {
        ok: true,
        message: trimmed === '' ? t('Mayfly Market URL reset to default') : t('Mayfly Market URL updated'),
      }
    } catch (error) {
      return { ok: false, message: shortenDiagnostic(remoteErrorMessage(error)) }
    }
  }

  /** Add or remove a native DSH market index URL via `pluginMarket.setIndexes` (never passing Mayfly's URL). */
  async function mutateNativeIndexUrls(
    mode: { readonly kind: 'add', readonly url: string } | { readonly kind: 'remove', readonly url: string },
    signal: AbortSignal,
  ): Promise<{ readonly ok: boolean, readonly message: string }> {
    const market = client.remote.pluginMarket
    if (market === undefined || !nativeMarketMounted) {
      return { ok: false, message: t('Native plugin market service is not mounted on this Host') }
    }
    let nextUrls: string[]
    let successMessage: string
    if (mode.kind === 'add') {
      const trimmed = mode.url.trim()
      if (!isValidHttpIndexUrl(trimmed)) {
        return { ok: false, message: t('Enter a valid http:// or https:// index URL') }
      }
      if (isMayflyMarketUrl(trimmed, configuredMayflyUrl())) {
        return { ok: false, message: t('Mayfly Market uses schemaVersion 1 and is already active; edit it with e instead') }
      }
      const existing = nativeSources.map(item => item.url)
      if (existing.includes(trimmed)) {
        return { ok: false, message: t('Market source already configured: {url}', { url: trimmed }) }
      }
      nextUrls = [...existing, trimmed]
      successMessage = t('Added market source: {url}', { url: trimmed })
    } else {
      nextUrls = nativeSources.map(item => item.url).filter(url => url !== mode.url)
      successMessage = t('Removed market source: {url}', { url: mode.url })
    }
    try {
      await remoteValue(market.setIndexes(nextUrls))
      if (!isCurrent(signal)) return { ok: false, message: '' }
      detailCacheEpoch += 1
      entryDetails.clear()
      await reloadNativeMarket(true, signal)
      return { ok: true, message: successMessage }
    } catch (error) {
      return { ok: false, message: shortenDiagnostic(remoteErrorMessage(error)) }
    }
  }

  const reportInto = (eventContext: MayflyUiEventContext, remember: (text: string) => void): OperationReporter => status => {
    if (!isCurrent(eventContext.signal)) return
    remember(status.text)
    eventContext.report({
      message: status.text,
      severity: status.tone === 'danger' ? 'error' : status.tone === 'warning' ? 'warning' : status.tone === 'success' ? 'success' : 'info',
      purpose: status.tone === 'muted' ? 'progress' : 'feedback',
    })
  }

  const ageText = (ms: number): string => {
    const hours = Math.max(0, Math.floor(ms / HOUR_MS))
    if (hours < 1) return t('under an hour')
    if (hours < 48) return t('{count}h', { count: hours })
    return t('{count}d', { count: Math.floor(hours / 24) })
  }

  /** Open the unified `/plugin` overlay on a tab or subpage. */
  function openBrowse(
    initialTab: MarketTab,
    signal: AbortSignal,
    options: { readonly focusId?: string, readonly detail?: boolean, readonly initialSubpage?: SubpageState } = {},
  ): CommandOutcome {
    if (ctx.get('mayflyOverlays') === undefined) {
      return { kind: 'error', text: t('plugin browser is unavailable: the Mayfly UI registry is not mounted') }
    }
    const manager = client.remote.pluginManager
    for (const panel of panels) panel.close()
    panels.clear()
    const lifetime = new AbortController()
    const panelSignal = AbortSignal.any([signal, owner.signal, lifetime.signal])
    let activeTab: MarketTab = initialTab
    let subpage: SubpageState = options.initialSubpage ?? { kind: 'main' }
    let groupMode: GroupMode = 'category'
    let namedId = options.focusId
    const focused: Partial<Record<MarketTab, string>> = {}
    if (options.focusId !== undefined) focused[initialTab] = options.focusId
    let focusedSourceId: string | undefined
    let focusedChildId: string | undefined
    let narrow: 'list' | 'detail' = options.detail === true ? 'detail' : 'list'
    let focusRequest: { readonly tab: MarketTab, readonly id: string, readonly rev: number } | undefined
    let focusRev = 0

    const columns = (): number => ctx.get('mayflyScreen')?.columns ?? MARKET_BREAKPOINT
    const detailRows = (): number => {
      const rows = ctx.get('mayflyScreen')?.rows ?? 40
      return Math.max(6, Math.min(rows - 18, Math.floor(rows * 0.7) - 10))
    }

    const subtitle = (): string => {
      const nativeCount = nativeEntryCount()
      if (catalog === undefined || catalog.status === 'offline') {
        return t('{count} entries', { count: nativeCount })
      }
      const generated = catalog.index.generatedAt === undefined ? Number.NaN : Date.parse(catalog.index.generatedAt)
      const age = Number.isNaN(generated) ? undefined : ageText(Date.now() - generated)
      if (catalog.status === 'stale') {
        return age === undefined ? t('⚠ offline · showing cached data') : t('⚠ offline · showing cached data from {age} ago', { age })
      }
      const mayflyCount = catalog.index.entries.length
      if (nativeCount > 0) {
        return t('{mayfly} Mayfly · {native} native', { mayfly: mayflyCount, native: nativeCount })
      }
      return age === undefined ? t('{count} entries', { count: mayflyCount }) : t('index updated {age} ago · {count} entries', { age, count: mayflyCount })
    }

    const node = (): MayflyUiNode => {
      const title = t('Plugin marketplace')
      if (manager === undefined) {
        return PluginMarketplaceUnavailable(title, 'plugin manager is unavailable: the native plugin service is not mounted')
      }

      if (activeInstall !== undefined) {
        const phaseText = activeInstall.phase === 'cancelling' || activeInstall.cancelling
          ? t('Cancelling installation of {name}...', { name: activeInstall.name })
          : activeInstall.phase === 'applying'
            ? t('Applying {name}...', { name: activeInstall.name })
            : t('Installing {name}...', { name: activeInstall.name })
        const attemptNote = activeInstall.attempt === undefined
          ? undefined
          : t('Registry attempt {index}/{total}', { index: activeInstall.attempt.index, total: activeInstall.attempt.total })
        return PluginMarketplaceLiveInstall({
          title,
          subtitle: activeInstall.spec,
          phaseText,
          cancelLabel: t('Cancel'),
          ...(attemptNote === undefined ? {} : { notes: [{ text: attemptNote, tone: 'muted' }] }),
          ...(activeInstall.logLines.length === 0 ? {} : { logText: activeInstall.logLines.join('\n') }),
          logHeight: detailRows(),
        })
      }

      if (subpage.kind === 'form-mayfly-url') {
        return PluginMarketplaceForm({
          title: t('Edit Mayfly Market URL'),
          formId: 'mayfly-market-url-form',
          fieldId: 'url',
          fieldLabel: t('Mayfly Market index URL'),
          fieldValue: configuredMayflyUrl(),
          placeholder: DEFAULT_MARKET_INDEX_URL,
          help: t('Leave empty to use the official index with jsDelivr fallback.'),
          submitActionId: 'submit-mayfly-url',
          submitLabel: t('Save'),
        })
      }

      if (subpage.kind === 'form-add-native') {
        return PluginMarketplaceForm({
          title: t('Add native DSH market index'),
          formId: 'native-market-url-form',
          fieldId: 'url',
          fieldLabel: t('Native index URL'),
          fieldValue: '',
          placeholder: 'https://example.com/dsh-market/index.json',
          help: t('Enter an http(s) URL serving a DSH format-1 plugin market index.'),
          submitActionId: 'submit-add-native',
          submitLabel: t('Add'),
        })
      }

      if (subpage.kind === 'form-install-spec') {
        return PluginMarketplaceForm({
          title: t('Install plugin from spec'),
          formId: 'plugin-install-spec-form',
          fieldId: 'spec',
          fieldLabel: t('Package spec'),
          fieldValue: '',
          placeholder: '@scope/plugin@1.0.0',
          help: t('Enter an npm package spec or github:owner/repo#ref target.'),
          submitActionId: 'submit-install-spec',
          submitLabel: t('Install'),
        })
      }

      if (subpage.kind === 'sources') {
        const e = env()
        const srcRows = buildSourceRows({ configuredUrl: configuredMayflyUrl(), catalog }, nativeSources, e.locale)
        const nativeCount = srcRows.filter(item => item.kind === 'native').length
        const mappedRows = srcRows.map(item => sourceRowFacts(e, item, nativeMarketMounted, 1, nativeCount))
        const focusedSrc = srcRows.find(item => item.id === focusedSourceId) ?? srcRows[0]
        return PluginMarketplaceSources({
          title: t('Manage market sources'),
          subtitle: t('{count} entries', { count: srcRows.length }),
          rows: mappedRows,
          detail: focusedSrc === undefined ? undefined : sourceDetailFacts(e, focusedSrc, nativeMarketMounted),
          noDetail: t('No source selected'),
          emptyTitle: t('No market sources'),
          focusedRowId: focusedSrc?.id,
          narrow,
          detailHeight: detailRows(),
          keys: {
            editMayfly: t('edit Mayfly URL'),
            resetMayfly: t('reset default'),
            addNative: t('add native index'),
            removeSource: t('remove source'),
            refresh: t('refresh'),
            removeConfirm: {
              title: t('Remove this native market index source?'),
              confirmLabel: t('Remove'),
              tone: 'danger',
            },
          },
        })
      }

      if (subpage.kind === 'bundle-plugins') {
        const e = env()
        const bundleName = subpage.bundleName
        const targetBundle = (bundles ?? []).find(item => item.name === bundleName)
        const childList = targetBundle === undefined ? [] : buildBundleChildPlugins(targetBundle, plugins, e.locale)
        const mappedChildren = childList.map(item => childPluginRowFacts(e, item))
        const focusedChild = childList.find(item => item.id === focusedChildId) ?? childList[0]
        return PluginMarketplaceChildPlugins({
          title: t('Child plugins · {name}', { name: bundleName }),
          subtitle: t('{count} entries', { count: childList.length }),
          rows: mappedChildren,
          detail: focusedChild === undefined ? undefined : childPluginDetailFacts(e, focusedChild),
          noDetail: t('No child plugin selected'),
          emptyTitle: t('No child plugins'),
          focusedRowId: focusedChild?.id,
          narrow,
          detailHeight: detailRows(),
          keys: {
            togglePlugin: t('toggle enabled'),
            refresh: t('refresh'),
          },
        })
      }

      if (bundleError !== undefined) {
        return PluginMarketplaceUnavailable(title, `could not read installed plugins: ${bundleError}`)
      }
      if (catalog === undefined || bundles === undefined || !nativeMarketLoaded) {
        return PluginMarketplaceLoading(title, t('loading catalog...'))
      }
      if (catalog.status === 'offline' && nativeEntryCount() === 0 && activeTab === 'discover') {
        return PluginMarketplaceOffline(
          title,
          t('marketplace is offline: {message}', { message: catalog.message }),
          t('refresh'),
          t('sources'),
        )
      }

      const all = rows()
      const e = env()
      const rowExtras = (candidate: MarketRow) => ({
        childPluginsCount: candidate.bundle === undefined ? 0 : buildBundleChildPlugins(candidate.bundle, plugins, e.locale).length,
        exemption: resolveBundleExemption(candidate.bundle, candidate.nativeEntry, exemptions),
      })

      const invRows = buildInventoryRows(inventorySnapshot, e.locale)
      const builtTabs = MARKET_TABS.map(tab => tab === 'loaded'
        ? loadedTabFacts(e, invRows, inventoryLoaded ? inventoryUnavailable : t('loading catalog...'))
        : tabFacts(e, all, tab, groupMode, focusRequest?.tab === tab ? focusRequest : undefined, rowExtras))

      let detail: ReturnType<typeof detailFacts> | undefined
      let focusedRowId: string | undefined
      let shownExemptionKind: 'none' | 'incompatible' | 'exempted' = 'none'

      if (activeTab === 'loaded') {
        const focusedInv = invRows.find(item => item.id === focused.loaded) ?? invRows[0]
        focusedRowId = focusedInv?.id
        detail = focusedInv === undefined ? undefined : inventoryDetailFacts(e, focusedInv, inventorySnapshot?.managementAvailable)
      } else {
        const ordered = groupRows(tabRows(all, activeTab), groupMode, e.locale)
        const row = ordered.find(item => item.id === focused[activeTab]) ?? ordered[0]
        const named = namedId === undefined ? undefined : findRow(namedId)
        const shown = named ?? row
        focusedRowId = named !== undefined ? (ordered.some(item => item.id === named.id) ? named.id : undefined) : row?.id
        if (shown !== undefined) {
          const docState = activeTab === 'discover'
            ? ensureEntryDetail(shown, panelSignal)
            : ensureBundleDetail(shown, panelSignal) ?? ensureEntryDetail(shown, panelSignal)
          const childList = shown.bundle === undefined ? [] : buildBundleChildPlugins(shown.bundle, plugins, e.locale)
          shownExemptionKind = resolveBundleExemption(shown.bundle, shown.nativeEntry, exemptions).kind
          detail = detailFacts(
            e,
            shown,
            shown.entry === undefined ? undefined : sources.get(shown.entry.id),
            {
              markdown: docState?.status === 'ready' ? docState.markdown : undefined,
              loadingDoc: docState?.status === 'loading',
              childPlugins: childList,
              exemptions,
              exemptionWarnings,
            },
          )
        }
      }

      return PluginMarketplace({
        title,
        subtitle: subtitle(),
        tabs: builtTabs,
        activeTab,
        detail,
        noDetail: t('No plugin selected'),
        detailHeight: detailRows(),
        focusedRowId,
        narrow,
        escapeLabel: narrow === 'detail' && columns() < MARKET_BREAKPOINT ? 'back' : 'close',
        keys: {
          install: t('install'),
          installSpec: t('install spec'),
          update: t('update'),
          remove: t('remove'),
          source: t('source'),
          toggleBundle: t('enable/disable'),
          plugins: t('child plugins'),
          exemption: t('version exemption'),
          sources: t('sources'),
          group: t('group: {mode}', { mode: groupModeLabel(t, groupMode) }),
          refresh: t('refresh'),
          updateAll: t('update all'),
          removeConfirm: {
            title: t('Remove the selected plugin?'),
            detail: t('Removal applies after restarting Mayfly and starting a new session.'),
            confirmLabel: t('Remove'),
            tone: 'danger',
          },
          updateAllConfirm: {
            title: t('Update every plugin with a newer version?'),
            detail: t('Updates apply after restarting Mayfly and starting a new session.'),
            confirmLabel: t('Update'),
          },
          exemptionConfirm: shownExemptionKind === 'incompatible'
            ? {
              title: t('Grant version exemption for this incompatible plugin?'),
              detail: t('Running an incompatible plugin on this DSH version may cause runtime errors or data loss.'),
              confirmLabel: t('Exempt'),
              tone: 'danger',
            }
            : undefined,
        },
        restartBanner: pendingChanges === 0 ? undefined : t(pendingChanges === 1
          ? '↻ {count} change applies after you restart Mayfly and start a new session'
          : '↻ {count} changes apply after you restart Mayfly and start a new session', { count: pendingChanges }),
      })
    }

    let handle: RemoteBrowserPanel | undefined
    const publish = (): void => { if (!unloaded && handle?.closed === false) handle.refresh() }
    subscribers.add(publish)

    const refreshMarket = async (reporter: OperationReporter, sig: AbortSignal): Promise<boolean> => {
      if (manager === undefined) {
        reporter({ text: 'plugin manager is unavailable: the native plugin service is not mounted', tone: 'danger' })
        return false
      }
      reporter({ text: t('refreshing plugin catalog...'), tone: 'muted' })
      detailCacheEpoch += 1
      bundleDetails.clear()
      const [result] = await Promise.all([
        reloadAllMarkets(true, sig),
        refreshBundles(manager, sig),
        ...(activeTab === 'loaded' || inventoryLoaded ? [refreshInventory(sig)] : []),
      ])
      if (!isCurrent(sig)) return false
      if ((result.status === 'offline' && nativeEntryCount() === 0) || bundleError !== undefined) {
        reporter({
          text: t('refresh failed: {message}', { message: result.status === 'offline' ? result.message : bundleError! }),
          tone: 'danger',
        })
        return false
      }
      const total = (result.status === 'offline' ? 0 : result.index.entries.length) + nativeEntryCount()
      reporter({ text: t('refreshed {count} entries', { count: String(total) }), tone: 'success' })
      return true
    }

    const updateAll = async (eventContext: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
      const targets = rows().filter(row =>
        (row.state === 'update' || row.state === 'repair')
        && (row.entry !== undefined ? marketEntryInstallBlock(row.entry) === undefined
          : row.nativeEntry !== undefined ? nativeEntryInstallBlock(row.nativeEntry.listing) === undefined
            : false))
      if (targets.length === 0) {
        return { kind: 'accepted', node: node(), source: [], feedback: { severity: 'info', message: t('no plugin updates to apply') } }
      }
      for (const [index, row] of targets.entries()) {
        const prefix = t('{index} of {count}', { index: index + 1, count: targets.length })
        let message = t('plugin operation failed')
        const report = reportInto(eventContext, text => { message = text })
        const ok = await runOperation(
          row,
          'install',
          status => report({ ...status, text: status.tone === 'muted' ? `${prefix} · ${status.text}` : status.text }),
          eventContext.signal,
        )
        if (!isCurrent(eventContext.signal)) return { kind: 'cancelled' }
        if (!ok) {
          return {
            kind: 'failed',
            node: node(),
            source: [],
            message: t('update all stopped at "{name}": {message}', { name: rowName(row, locale()), message }),
          }
        }
      }
      return {
        kind: 'accepted',
        node: node(),
        source: [],
        feedback: {
          severity: 'success',
          message: t('updated {count} plugins; restart Mayfly and start a new session to apply', { count: targets.length }),
        },
      }
    }

    const activeRowId = (): string | undefined => {
      if (activeTab === 'loaded') return undefined
      if (namedId !== undefined) return rows().find(item => item.id === namedId)?.id
      const ordered = groupRows(tabRows(rows(), activeTab), groupMode, locale())
      return ordered.find(item => item.id === focused[activeTab])?.id ?? ordered[0]?.id
    }

    const activeRow = (): MarketRow | undefined => {
      const id = activeRowId()
      return id === undefined ? undefined : rows().find(item => item.id === id)
    }

    const replyFromOperation = async (
      eventContext: MayflyUiEventContext,
      fallback: string,
      run: (report: OperationReporter, sig: AbortSignal) => Promise<boolean>,
      after?: () => void,
    ): Promise<MayflyUiActionReply> => {
      let message = fallback
      const ok = await run(reportInto(eventContext, text => { message = text }), eventContext.signal)
      if (!isCurrent(eventContext.signal)) return { kind: 'cancelled' }
      after?.()
      return ok
        ? { kind: 'accepted', node: node(), source: [], feedback: { severity: 'success', message } }
        : { kind: 'failed', node: node(), source: [], message }
    }

    const replyFromResult = async (
      eventContext: MayflyUiEventContext,
      run: (sig: AbortSignal) => Promise<{ readonly ok: boolean, readonly message: string }>,
      onSuccess?: () => void,
    ): Promise<MayflyUiActionReply> => {
      const res = await run(eventContext.signal)
      if (!isCurrent(eventContext.signal)) return { kind: 'cancelled' }
      if (!res.ok) return { kind: 'failed', node: node(), source: [], message: res.message }
      onSuccess?.()
      return { kind: 'accepted', node: node(), source: [], feedback: { severity: 'success', message: res.message } }
    }

    const stepBack = (): boolean => {
      if (activeInstall !== undefined) {
        if (!activeInstall.cancelling) {
          void cancelActiveInstall()
          return true
        }
        return false
      }
      if (subpage.kind === 'form-mayfly-url' || subpage.kind === 'form-add-native') {
        subpage = { kind: 'sources' }
        publish()
        return true
      }
      if (subpage.kind === 'form-install-spec' || subpage.kind === 'bundle-plugins' || subpage.kind === 'sources') {
        if (narrow === 'detail' && columns() < MARKET_BREAKPOINT) {
          narrow = 'list'
          publish()
          return true
        }
        subpage = { kind: 'main' }
        narrow = 'list'
        publish()
        return true
      }
      if (narrow === 'detail' && columns() < MARKET_BREAKPOINT) {
        narrow = 'list'
        publish()
        return true
      }
      return false
    }

    handle = openRemoteBrowser(context.base, {
      id: 'mayfly.plugin-market',
      scope: { kind: 'app', targetId: 'plugin-market' },
      signal: panelSignal,
      isCurrent: () => isCurrent(panelSignal),
      view: node,
      back: stepBack,
      observe: (event: MayflyUiObservationEvent) => {
        if (event.kind === 'tab-change') {
          const tab = MARKET_TABS.find(id => id === event.tabId)
          if (tab !== undefined && (tab !== activeTab || namedId !== undefined)) {
            namedId = undefined
            activeTab = tab
            narrow = 'list'
            if (tab === 'loaded' && !inventoryLoaded) {
              void refreshInventory(panelSignal).then(() => { publish() })
            }
            publish()
          }
        } else if (event.kind === 'focus-change' && event.itemId !== undefined) {
          if (event.controlId === 'plugin-sources') {
            if (focusedSourceId !== event.itemId) {
              focusedSourceId = event.itemId
              publish()
            }
            return
          }
          if (event.controlId === 'plugin-children') {
            if (focusedChildId !== event.itemId) {
              focusedChildId = event.itemId
              publish()
            }
            return
          }
          const tab = MARKET_TABS.find(id => listId(id) === event.controlId)
          if (tab !== undefined && (focused[tab] !== event.itemId || (tab === activeTab && namedId !== undefined))) {
            focused[tab] = event.itemId
            if (tab === activeTab) {
              namedId = undefined
              publish()
            }
          }
        }
      },
      action: async (event: MayflyUiActionEvent, rawEventContext): Promise<MayflyUiActionReply> => {
        const eventContext = { ...rawEventContext, signal: AbortSignal.any([rawEventContext.signal, panelSignal]) }
        if (!isCurrent(eventContext.signal)) return { kind: 'cancelled' }

        if (event.kind === 'dismiss') {
          if (stepBack()) return { kind: 'completed', dismiss: false }
          return { kind: 'completed' }
        }

        if (event.kind === 'selection-accept') {
          if (event.controlId === 'plugin-children' && subpage.kind === 'bundle-plugins') {
            const { bundleName } = subpage
            const targetBundle = (bundles ?? []).find(item => item.name === bundleName)
            const children = targetBundle === undefined ? [] : buildBundleChildPlugins(targetBundle, plugins, locale())
            const selected = children.find(item => item.id === event.selectedIds[0])
            if (selected === undefined || !selected.editable) return { kind: 'completed' }
            return replyFromOperation(eventContext, t('plugin operation failed'), (report, sig) => toggleChildPlugin(selected, report, sig))
          }
          if (event.controlId === 'plugin-sources') {
            if (event.selectedIds[0] !== undefined) {
              focusedSourceId = event.selectedIds[0]
              narrow = 'detail'
              publish()
            }
            return { kind: 'completed' }
          }
          if (activeTab === 'loaded') {
            if (event.selectedIds[0] !== undefined) {
              focused.loaded = event.selectedIds[0]
              narrow = 'detail'
              publish()
            }
            return { kind: 'completed' }
          }
          const selected = event.selectedIds[0] === undefined ? undefined : findRow(event.selectedIds[0])
          if (selected !== undefined) {
            namedId = undefined
            focused[activeTab] = selected.id
            narrow = 'detail'
            publish()
          }
          return { kind: 'completed' }
        }

        const actionId = event.kind === 'submit' ? event.submission?.actionId : event.kind === 'activate' ? event.actionId : undefined
        if (actionId === undefined) return { kind: 'completed' }

        switch (actionId) {
          case 'cancel-install': {
            let message = t('cancelling installation...')
            await cancelActiveInstall(reportInto(eventContext, text => { message = text }))
            if (!isCurrent(eventContext.signal)) return { kind: 'cancelled' }
            return { kind: 'accepted', node: node(), source: [], feedback: { severity: 'info', message } }
          }
          case 'sources': {
            subpage = { kind: 'sources' }
            narrow = 'list'
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'edit-mayfly': {
            subpage = { kind: 'form-mayfly-url' }
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'reset-mayfly':
            return replyFromResult(eventContext, sig => saveMayflyIndexUrl('', sig))
          case 'submit-mayfly-url': {
            const url = submittedStringField(event, 'url') ?? ''
            return replyFromResult(eventContext, sig => saveMayflyIndexUrl(url, sig), () => { subpage = { kind: 'sources' } })
          }
          case 'add-native': {
            subpage = { kind: 'form-add-native' }
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'submit-add-native': {
            const url = submittedStringField(event, 'url') ?? ''
            return replyFromResult(eventContext, sig => mutateNativeIndexUrls({ kind: 'add', url }, sig), () => { subpage = { kind: 'sources' } })
          }
          case 'remove-source': {
            const srcRows = buildSourceRows({ configuredUrl: configuredMayflyUrl(), catalog }, nativeSources, locale())
            const focusedSrc = srcRows.find(item => item.id === focusedSourceId) ?? srcRows[0]
            if (focusedSrc === undefined || focusedSrc.kind !== 'native') return { kind: 'completed' }
            return replyFromResult(eventContext, sig => mutateNativeIndexUrls({ kind: 'remove', url: focusedSrc.url }, sig), () => { focusedSourceId = undefined })
          }
          case 'install-spec': {
            subpage = { kind: 'form-install-spec' }
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'submit-install-spec': {
            const spec = (submittedStringField(event, 'spec') ?? '').trim()
            if (spec === '') return { kind: 'failed', node: node(), source: [], message: t('Enter a package spec to install') }
            const block = packageInstallBlock(specPackageName(spec))
            if (block !== undefined) return { kind: 'failed', node: node(), source: [], message: t(block) }
            subpage = { kind: 'main' }
            return replyFromOperation(eventContext, t('plugin operation failed'), (report, sig) => installArbitrarySpec(spec, report, sig))
          }
          case 'toggle-bundle': {
            const row = activeRow()
            if (row?.bundle === undefined) return { kind: 'completed' }
            return replyFromOperation(eventContext, t('plugin operation failed'), (report, sig) => toggleBundleEnabled(row, report, sig))
          }
          case 'plugins': {
            const row = activeRow()
            if (row?.bundle === undefined) return { kind: 'completed' }
            focusedChildId = undefined
            narrow = 'list'
            subpage = { kind: 'bundle-plugins', bundleName: row.bundle.name }
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'toggle-plugin': {
            if (subpage.kind !== 'bundle-plugins') return { kind: 'completed' }
            const { bundleName } = subpage
            const targetBundle = (bundles ?? []).find(item => item.name === bundleName)
            const children = targetBundle === undefined ? [] : buildBundleChildPlugins(targetBundle, plugins, locale())
            const target = children.find(item => item.id === focusedChildId) ?? children[0]
            if (target === undefined || !target.editable) return { kind: 'completed' }
            return replyFromOperation(eventContext, t('plugin operation failed'), (report, sig) => toggleChildPlugin(target, report, sig))
          }
          case 'exemption': {
            const row = activeRow()
            if (row === undefined) return { kind: 'completed' }
            return replyFromOperation(eventContext, t('plugin operation failed'), (report, sig) => toggleVersionExemption(row, report, sig))
          }
          case 'install':
          case 'update':
          case 'remove': {
            const id = activeRowId()
            if (id === undefined) return { kind: 'completed' }
            return replyFromOperation(
              eventContext,
              t('plugin operation failed'),
              (report, sig) => runOperation(rows().find(item => item.id === id)!, actionId, report, sig),
              () => { if (!rows().some(item => item.id === id)) narrow = 'list' },
            )
          }
          case 'source': {
            const row = activeRow()
            if (row?.entry === undefined) return { kind: 'completed' }
            const current = sources.get(row.entry.id) ?? defaultInstallSource(row.entry)
            const next: InstallSource = current === 'npm' ? 'github' : 'npm'
            sources.set(row.entry.id, next)
            return { kind: 'accepted', node: node(), source: [], feedback: { severity: 'info', message: t('install source: {source}', { source: next }) } }
          }
          case 'group': {
            groupMode = GROUP_MODES[(GROUP_MODES.indexOf(groupMode) + 1) % GROUP_MODES.length]!
            const keep = focused[activeTab]
            if (keep !== undefined) focusRequest = { tab: activeTab, id: keep, rev: ++focusRev }
            return { kind: 'accepted', node: node(), source: [] }
          }
          case 'update-all':
            return updateAll(eventContext)
          case 'refresh':
            return replyFromOperation(eventContext, t('refresh failed'), refreshMarket)
          default:
            return { kind: 'completed' }
        }
      },
      onClosed: () => {
        lifetime.abort()
        subscribers.delete(publish)
        if (handle !== undefined) panels.delete(handle)
      },
    })
    if (handle.closed) return { kind: 'success' }
    panels.add(handle)
    if (manager !== undefined && bundles === undefined) {
      void refreshBundles(manager, panelSignal).then(() => { publish() })
    }
    if (catalog === undefined || !nativeMarketLoaded) {
      void reloadAllMarkets(false, panelSignal).then(() => { publish() })
    }
    if (initialTab === 'loaded' && !inventoryLoaded) {
      void refreshInventory(panelSignal).then(() => { publish() })
    }
    return { kind: 'success' }
  }

  const handler = async (rawInput: string, signal: AbortSignal): Promise<CommandOutcome> => {
    const raw = rawInput.trim()
    if (raw === '' || raw === 'discover' || raw === 'browse') {
      return openBrowse('discover', signal)
    }
    const tokens = raw.split(/\s+/u)
    const verb = tokens[0]!
    const id = tokens[1]
    if (verb === 'refresh') {
      const manager = client.remote.pluginManager
      if (manager === undefined) return { kind: 'error', text: 'plugin manager is unavailable: the native plugin service is not mounted' }
      const [result] = await Promise.all([reloadAllMarkets(true, signal), refreshBundles(manager, signal)])
      if (!isCurrent(signal)) return { kind: 'success' }
      if ((result.status === 'offline' && nativeEntryCount() === 0) || bundleError !== undefined) {
        return { kind: 'error', text: t('refresh failed: {message}', { message: result.status === 'offline' ? result.message : bundleError! }) }
      }
      const total = (result.status === 'offline' ? 0 : result.index.entries.length) + nativeEntryCount()
      return { kind: 'success', text: t('refreshed {count} entries', { count: String(total) }) }
    }
    if (verb === 'list') return openBrowse('installed', signal)
    if (verb === 'updates') return openBrowse('updates', signal)
    if (verb === 'loaded') return openBrowse('loaded', signal)
    if (verb === 'sources') return openBrowse('discover', signal, { initialSubpage: { kind: 'sources' } })
    if (verb === 'info') {
      if (id === undefined) return { kind: 'error', text: t('usage: /plugin info <id>') }
      if (ctx.get('mayflyOverlays') === undefined) {
        return { kind: 'error', text: t('plugin browser is unavailable: the Mayfly UI registry is not mounted') }
      }
      const manager = client.remote.pluginManager
      if (manager === undefined) return { kind: 'error', text: 'plugin manager is unavailable: the native plugin service is not mounted' }
      if (catalog === undefined || !nativeMarketLoaded) await reloadAllMarkets(false, signal)
      if (!isCurrent(signal)) return { kind: 'success' }
      if (bundles === undefined) await refreshBundles(manager, signal)
      if (!isCurrent(signal)) return { kind: 'success' }
      if (isMayflyProductPackage(id)) return { kind: 'error', text: t('Manage Mayfly packages with /update') }
      const productEntry = entries().find(candidate => candidate.id === id || candidate.install.rows.some(item => item.name === id))
      if (productEntry?.install.rows.some(item => isMayflyProductPackage(item.name)) === true) {
        return { kind: 'error', text: t('Manage Mayfly packages with /update') }
      }
      const row = findRow(id)
      if (row === undefined) return { kind: 'error', text: t('unknown plugin: {id}', { id }) }
      const preferredOrder: readonly MarketTab[] = ['installed', 'updates', 'discover']
      const tab = preferredOrder.find(candidate => tabRows(rows(), candidate).some(item => item.id === row.id)) ?? 'discover'
      return openBrowse(tab, signal, { focusId: row.id, detail: true })
    }
    if (verb === 'install' || verb === 'uninstall') {
      if (id === undefined) {
        return { kind: 'error', text: t('usage: /plugin {verb} <id> [--source npm|github]', { verb }) }
      }
      if (isMayflyProductPackage(specPackageName(id))) return { kind: 'error', text: t('Manage Mayfly packages with /update') }
      const sourceIndex = tokens.indexOf('--source')
      const requestedSource = sourceIndex === -1 ? undefined : tokens[sourceIndex + 1]
      if (sourceIndex !== -1 && requestedSource !== 'npm' && requestedSource !== 'github') {
        return { kind: 'error', text: t('usage: /plugin {verb} <id> [--source npm|github]', { verb }) }
      }
      const manager = client.remote.pluginManager
      if (manager === undefined) return { kind: 'error', text: 'plugin manager is unavailable: the native plugin service is not mounted' }
      if (catalog === undefined || !nativeMarketLoaded) await reloadAllMarkets(false, signal)
      if (!isCurrent(signal)) return { kind: 'success' }
      if (bundles === undefined) await refreshBundles(manager, signal)
      if (!isCurrent(signal)) return { kind: 'success' }
      const productEntry = entries().find(candidate => candidate.id === id || candidate.install.rows.some(item => item.name === id))
      if (productEntry?.install.rows.some(item => isMayflyProductPackage(item.name)) === true) {
        return { kind: 'error', text: t('Manage Mayfly packages with /update') }
      }
      const row = findRow(id)
      if (row === undefined) return { kind: 'error', text: t('unknown plugin: {id}', { id }) }
      if (verb === 'uninstall' && !row.installed) {
        return { kind: 'error', text: t('"{name}" is not installed in this profile', { name: rowName(row, locale()) }) }
      }
      if (verb === 'install') {
        if (row.entry === undefined && row.nativeEntry === undefined) {
          return { kind: 'error', text: 'this bundle is not listed in the marketplace index' }
        }
        const installBlock = row.entry !== undefined
          ? marketEntryInstallBlock(row.entry)
          : nativeEntryInstallBlock(row.nativeEntry!.listing)
        if (installBlock !== undefined) return { kind: 'error', text: t(installBlock) }
        if (row.entry !== undefined && usefulInTui(row.entry) === false) {
          notifications?.report(`plugin/${row.id}/compatibility`, { kind: 'app', targetId: 'plugin-market' }, {
            message: t('web-only plugin: it contributes nothing in this terminal frontend'),
            severity: 'warning',
          })
        }
      }
      const action: RowAction = verb === 'uninstall' ? 'remove' : 'install'
      await runOperation(
        row,
        action,
        notifyInto(`plugin/${row.id}/${action}`, signal),
        signal,
        requestedSource === 'npm' || requestedSource === 'github' ? requestedSource : undefined,
      )
      return { kind: 'success' }
    }
    return { kind: 'error', text: t('usage: /plugin [install <id> | uninstall <id> | info <id> | list | updates | refresh]') }
  }

  return {
    execute: handler,
    onReconnect,
    dispose,
  }
}

/** Mount the unified `/plugin` overlay with exact Host ownership and reconnect recovery. */
export function mountRemoteMarketplace(context: RemoteOperationsContext): () => void {
  mountPluginLocale(context.base.ctx)
  let disposed = false
  let current: {
    readonly client: HostClient
    readonly controller: MarketplaceController
    readonly offState: () => void
  } | undefined

  const detachCurrent = (): void => {
    if (current === undefined) return
    const previous = current
    current = undefined
    previous.offState()
    previous.controller.dispose()
  }

  const syncTopology = (): void => {
    if (disposed) return
    detachCurrent()
  }

  const offTopology = context.base.hosts.subscribe(syncTopology)

  const ensureController = (client: HostClient): MarketplaceController => {
    if (current?.client === client) return current.controller
    detachCurrent()
    const controller = createMarketplace(context, client)
    let seenGeneration = client.state.getSnapshot().generation
    let seenConnected = client.state.getSnapshot().status === 'connected'
    const offState = client.state.subscribe(() => {
      if (disposed || current?.client !== client) return
      const next = client.state.getSnapshot()
      const nextConnected = next.status === 'connected'
      if (next.generation === seenGeneration && nextConnected === seenConnected) return
      seenGeneration = next.generation
      seenConnected = nextConnected
      if (typeof client.remote.pluginManager?.waitForInstall === 'function') {
        controller.onReconnect()
      } else {
        detachCurrent()
      }
    })
    current = { client, controller, offState }
    return controller
  }

  const unregister = context.base.commands.register({
    name: 'plugin', scope: 'sessionless',
    description: 'Browse, install, and remove plugins',
    input: { hint: '[install <id> [--source npm|github] | uninstall <id> | info <id> | list | updates | loaded | sources | refresh]' },
    async execute(rawInput, signal) {
      if (signal.aborted) return
      const client = resolveCurrentHost(context)
      if (client === undefined) {
        context.base.notice.set('Attach a Host before managing plugins', 'error')
        return
      }
      const controller = ensureController(client)
      const outcome = await controller.execute(rawInput, signal)
      if (!signal.aborted && !disposed && current?.controller === controller && outcome.text !== undefined) {
        context.base.notice.set(outcome.text, outcome.kind === 'error' ? 'error' : 'info')
      }
    },
  })

  return () => {
    if (disposed) return
    disposed = true
    unregister()
    offTopology()
    detachCurrent()
  }
}
