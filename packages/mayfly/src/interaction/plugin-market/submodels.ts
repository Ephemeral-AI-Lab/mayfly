/**
 * Pure sub-models for the unified `/plugin` overlay:
 * - Runtime Cordis inventory rows (`pluginInventory.list()` → `Loaded` tab)
 * - Per-bundle child plugin rows (`pluginManager.listPlugins()` → `p` subpage)
 * - Version compatibility & exemption state (`listVersionExemptions()` / `setVersionExemption()`)
 * - Market index source rows (`m` → Manage Sources subpage)
 * - Bounded streaming install log accumulator (`plugin-manager/install-log`)
 *
 * @module @ephemeral-ai/mayfly/interaction/plugin-market/submodels
 */

import type {
  AgentPresetPluginGroup,
  PluginEntryId,
  PluginFiberPhase,
  PluginInventoryEntry,
  PluginInventorySnapshot,
} from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type { BundleInfo, PluginInfo, ReadOnlyReason } from '@deepseek-ai/dsh-plugin-manager/types'
import { DEFAULT_MARKET_INDEX_URL, type CatalogResult } from './catalog.ts'
import {
  findNativeTargetVersion,
  indexSourceTitle,
  resolveLocalizedText,
  type NativeMarketItem,
  type NativeMarketSource,
} from './model.ts'

/** Maximum lines retained in the live install log viewport. */
export const MAX_INSTALL_LOG_LINES = 80

/** Normalized row in the read-only `Loaded` tab (`pluginInventory.list()`). */
export interface InventoryRow {
  readonly id: string
  readonly name: string
  readonly moduleName: string
  readonly entryId: string | null
  readonly scope: 'host' | 'preset'
  readonly presetId?: string
  readonly presetName?: string
  readonly presetIsDefault?: boolean
  readonly presetBroken?: string
  readonly enabled: boolean | 'conditional'
  readonly condition?: string
  readonly fiberPhase: PluginFiberPhase
  readonly diagnostic?: string
  readonly description?: string
  readonly metaError?: string
  readonly searchText: string
}

/** Build normalized `Loaded` tab rows from a `PluginInventorySnapshot`. */
export function buildInventoryRows(
  snapshot: PluginInventorySnapshot | undefined,
  locale: 'zh' | 'en',
): readonly InventoryRow[] {
  if (snapshot === undefined) return []
  const rows: InventoryRow[] = []
  for (const entry of snapshot.entries) {
    rows.push(entryToInventoryRow(entry, locale))
  }
  for (const preset of snapshot.agentPresets ?? []) {
    rows.push(...presetToInventoryRows(preset, locale))
  }
  return rows
}

function entryToInventoryRow(entry: PluginInventoryEntry, locale: 'zh' | 'en'): InventoryRow {
  const title = resolveLocalizedText(entry.meta?.title, locale)
  const description = resolveLocalizedText(entry.meta?.description, locale)
  const name = title ?? entry.moduleName
  const statusToken = !entry.enabled ? 'disabled' : (entry.fiberPhase ?? 'idle')
  return {
    id: `entry:${entry.entryId}`,
    name,
    moduleName: entry.moduleName,
    entryId: entry.entryId,
    scope: 'host',
    enabled: entry.enabled,
    fiberPhase: entry.fiberPhase,
    ...(entry.diagnostic === undefined ? {} : { diagnostic: entry.diagnostic }),
    ...(description === undefined ? {} : { description }),
    ...(entry.meta?.error === undefined ? {} : { metaError: entry.meta.error }),
    searchText: [
      name, entry.moduleName, entry.entryId, description ?? '', entry.diagnostic ?? '',
      'scope:host', `status:${statusToken}`,
    ].join(' '),
  }
}

function presetToInventoryRows(preset: AgentPresetPluginGroup, locale: 'zh' | 'en'): readonly InventoryRow[] {
  const presetLabel = preset.name ?? preset.id
  if (preset.broken !== undefined && preset.rows.length === 0) {
    return [{
      id: `preset:${preset.id}:broken`,
      name: presetLabel,
      moduleName: preset.id,
      entryId: null,
      scope: 'preset',
      presetId: preset.id,
      presetName: presetLabel,
      presetIsDefault: preset.isDefault,
      presetBroken: preset.broken,
      enabled: false,
      fiberPhase: 'failed',
      diagnostic: preset.broken,
      searchText: [presetLabel, preset.id, preset.broken, 'scope:preset status:broken status:failed'].join(' '),
    }]
  }
  return preset.rows.map((row, index): InventoryRow => {
    const title = resolveLocalizedText(row.meta?.title, locale)
    const description = resolveLocalizedText(row.meta?.description, locale)
    const name = title ?? row.moduleName
    const statusToken = row.enabled === 'conditional' ? 'conditional' : !row.enabled ? 'disabled' : (row.fiberPhase ?? 'idle')
    return {
      id: `preset:${preset.id}:${row.entryId ?? String(index)}:${row.moduleName}`,
      name,
      moduleName: row.moduleName,
      entryId: row.entryId,
      scope: 'preset',
      presetId: preset.id,
      presetName: presetLabel,
      presetIsDefault: preset.isDefault,
      ...(preset.broken === undefined ? {} : { presetBroken: preset.broken }),
      enabled: row.enabled,
      ...(row.condition === undefined ? {} : { condition: row.condition }),
      fiberPhase: row.fiberPhase,
      ...(description === undefined ? {} : { description }),
      ...(row.meta?.error === undefined ? {} : { metaError: row.meta.error }),
      searchText: [
        name, row.moduleName, row.entryId ?? '', presetLabel, preset.id,
        description ?? '', row.condition ?? '', 'scope:preset', `status:${statusToken}`,
      ].join(' '),
    }
  })
}

/** Normalized child plugin belonging to an installed bundle (`listPlugins()` + `bundle.rows`). */
export interface BundleChildPlugin {
  readonly id: string
  readonly rowId: string
  readonly moduleName: string
  readonly title: string
  readonly description?: string
  readonly entryId?: PluginEntryId
  readonly enabled: boolean
  readonly fiberPhase: PluginFiberPhase
  readonly diagnostic?: string
  readonly readOnlyReason?: ReadOnlyReason
  readonly editable: boolean
}

function moduleBelongsToBundle(moduleName: string, bundleName: string): boolean {
  return moduleName === bundleName || moduleName.startsWith(`${bundleName}/`)
}

/** Match a bundle's declared patch rows and live `PluginInfo` entries into toggleable child plugin rows. */
export function buildBundleChildPlugins(
  bundle: BundleInfo,
  plugins: readonly PluginInfo[],
  locale: 'zh' | 'en',
): readonly BundleChildPlugin[] {
  const byEntryId = new Map<string, PluginInfo>()
  const byModule = new Map<string, PluginInfo>()
  for (const plugin of plugins) {
    byEntryId.set(plugin.entryId, plugin)
    if (!byModule.has(plugin.moduleName)) byModule.set(plugin.moduleName, plugin)
  }
  const claimedEntries = new Set<string>()
  const result: BundleChildPlugin[] = []
  for (const row of bundle.rows) {
    const matched = (row.entryId === undefined ? undefined : byEntryId.get(row.entryId)) ?? byModule.get(row.moduleName)
    if (matched !== undefined) claimedEntries.add(matched.entryId)
    const entryId = matched?.entryId ?? row.entryId
    const meta = matched?.meta ?? row.meta
    const title = resolveLocalizedText(meta?.title, locale) ?? row.moduleName
    const description = resolveLocalizedText(meta?.description, locale)
    const readOnlyReason = matched?.readOnlyReason ?? bundle.readOnlyReason
    const editable = entryId !== undefined && readOnlyReason === undefined && matched?.patchId !== undefined
    result.push({
      id: entryId ?? `row:${row.rowId}:${row.moduleName}`,
      rowId: row.rowId,
      moduleName: row.moduleName,
      title,
      ...(description === undefined ? {} : { description }),
      ...(entryId === undefined ? {} : { entryId }),
      enabled: matched?.enabled ?? bundle.enabled,
      fiberPhase: matched?.fiberPhase ?? null,
      ...(matched?.diagnostic === undefined ? {} : { diagnostic: matched.diagnostic }),
      ...(readOnlyReason === undefined ? {} : { readOnlyReason }),
      editable,
    })
  }
  for (const plugin of plugins) {
    if (claimedEntries.has(plugin.entryId) || !moduleBelongsToBundle(plugin.moduleName, bundle.name)) continue
    const title = resolveLocalizedText(plugin.meta?.title, locale) ?? plugin.moduleName
    const description = resolveLocalizedText(plugin.meta?.description, locale)
    result.push({
      id: plugin.entryId,
      rowId: plugin.entryId,
      moduleName: plugin.moduleName,
      title,
      ...(description === undefined ? {} : { description }),
      entryId: plugin.entryId,
      enabled: plugin.enabled,
      fiberPhase: plugin.fiberPhase,
      ...(plugin.diagnostic === undefined ? {} : { diagnostic: plugin.diagnostic }),
      ...(plugin.readOnlyReason === undefined ? {} : { readOnlyReason: plugin.readOnlyReason }),
      editable: plugin.readOnlyReason === undefined && plugin.patchId !== undefined,
    })
  }
  return result
}

/** Version compatibility / exemption state for a bundle or native market listing. */
export type BundleExemptionState =
  | { readonly kind: 'none' }
  | {
    readonly kind: 'incompatible'
    readonly packageVersion: string
    readonly runtimeVersion: string
    readonly requirements: Readonly<Record<string, string>>
  }
  | {
    readonly kind: 'exempted'
    readonly packageVersion: string
    readonly runtimeVersion: string
  }

/** Derive whether a row is incompatible with the running DSH or holds a saved version exemption. */
export function resolveBundleExemption(
  bundle: BundleInfo | undefined,
  nativeEntry: NativeMarketItem | undefined,
  exemptions: Readonly<Record<string, readonly string[]>>,
): BundleExemptionState {
  const incompatible = bundle?.error?.code === 'incompatible-version' ? bundle.error.incompatible?.[0] : undefined
  if (incompatible !== undefined) {
    const packageVersion = `${incompatible.name}@${incompatible.version}`
    if (exemptions[packageVersion]?.includes(incompatible.runtimeVersion) === true) {
      return { kind: 'exempted', packageVersion, runtimeVersion: incompatible.runtimeVersion }
    }
    return {
      kind: 'incompatible',
      packageVersion,
      runtimeVersion: incompatible.runtimeVersion,
      requirements: incompatible.requirements,
    }
  }
  if (bundle?.version !== undefined) {
    const packageVersion = `${bundle.name}@${bundle.version}`
    const runtimes = exemptions[packageVersion]
    if (runtimes !== undefined && runtimes.length > 0) {
      return { kind: 'exempted', packageVersion, runtimeVersion: runtimes[0]! }
    }
  }
  if (nativeEntry !== undefined) {
    const target = findNativeTargetVersion(nativeEntry.listing)
    if (target !== undefined && !target.compatibility.compatible) {
      const packageVersion = `${nativeEntry.listing.name}@${target.version}`
      const runtimeVersion = target.compatibility.runtimeVersion
      if (target.compatibility.exempted || exemptions[packageVersion]?.includes(runtimeVersion) === true) {
        return { kind: 'exempted', packageVersion, runtimeVersion }
      }
      return {
        kind: 'incompatible',
        packageVersion,
        runtimeVersion,
        requirements: target.compatibility.requirements,
      }
    }
  }
  return { kind: 'none' }
}

/** Input summary of Mayfly's own market source for the `m` Manage Sources subpage. */
export interface MayflySourceState {
  readonly configuredUrl: string
  readonly catalog: CatalogResult | undefined
}

/** Normalized row in the `m` Manage Market Sources subpage. */
export interface MarketSourceRow {
  readonly id: string
  readonly kind: 'mayfly' | 'native'
  readonly title: string
  readonly url: string
  readonly isDefaultMayfly: boolean
  readonly status: 'idle' | 'ready' | 'stale' | 'failed'
  readonly pluginCount?: number
  readonly error?: string
  readonly description?: string
}

/** Build rows for the `m` Manage Market Sources subpage (Mayfly Market first, then native DSH indexes). */
export function buildSourceRows(
  mayfly: MayflySourceState,
  nativeIndexes: readonly NativeMarketSource[],
  locale: 'zh' | 'en',
): readonly MarketSourceRow[] {
  const isDefault = mayfly.configuredUrl.trim() === ''
  const effectiveUrl = isDefault ? DEFAULT_MARKET_INDEX_URL : mayfly.configuredUrl.trim()
  const cat = mayfly.catalog
  const mayflyStatus: MarketSourceRow['status'] = cat === undefined ? 'idle'
    : cat.status === 'fresh' ? 'ready'
    : cat.status === 'stale' ? 'stale'
    : 'failed'
  const mayflyRow: MarketSourceRow = {
    id: 'source:mayfly',
    kind: 'mayfly',
    title: 'Mayfly Market',
    url: effectiveUrl,
    isDefaultMayfly: isDefault,
    status: mayflyStatus,
    ...(cat === undefined || cat.status === 'offline' ? {} : { pluginCount: cat.index.entries.length }),
    ...(cat !== undefined && (cat.status === 'offline' || cat.status === 'stale') ? { error: cat.message } : {}),
  }
  const nativeRows = nativeIndexes.map((source): MarketSourceRow => {
    const description = resolveLocalizedText(source.description, locale)
    return {
      id: `source:native:${source.url}`,
      kind: 'native',
      title: indexSourceTitle(source.url, source.title, locale),
      url: source.url,
      isDefaultMayfly: false,
      status: source.error !== undefined ? 'failed' : source.status,
      ...(source.total === undefined ? {} : { pluginCount: source.total }),
      ...(source.error === undefined ? {} : { error: source.error }),
      ...(description === undefined ? {} : { description }),
    }
  })
  return [mayflyRow, ...nativeRows]
}

/** Append sanitized install stdout/stderr text into a bounded tail of at most `maxLines` lines. */
export function appendInstallLogChunk(
  existing: readonly string[],
  stream: 'stdout' | 'stderr',
  sanitizedText: string,
  maxLines = MAX_INSTALL_LOG_LINES,
): readonly string[] {
  const normalized = sanitizedText.replace(/\r\n/gu, '\n').replace(/\r/gu, '\n')
  const rawParts = normalized.split('\n')
  const trimmedParts = rawParts.at(-1) === '' ? rawParts.slice(0, -1) : rawParts
  const added = trimmedParts
    .map(line => line.trimEnd())
    .filter(line => line !== '')
    .map(line => (stream === 'stderr' ? `[stderr] ${line}` : line))
  if (added.length === 0) return existing
  const combined = [...existing, ...added]
  return combined.length <= maxLines ? combined : combined.slice(combined.length - maxLines)
}
