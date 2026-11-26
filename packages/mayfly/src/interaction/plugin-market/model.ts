/**
 * The unified marketplace's read-only facts: how each Mayfly market entry, native DSH market entry, and unlisted
 * installed bundle relates to the profile, which tab holds it, how rows are grouped, and what a filter can match.
 * Installation state comes from `pluginManager.listBundles()`; market indexes supply discovery and display metadata.
 * Pure functions of the indexes and the native bundle list: no service, no UI node, and no profile write.
 *
 * @module @ephemeral-ai/mayfly/interaction/plugin-market/model
 */

import semver from 'semver'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import type {
  MarketIndexSummary,
  MarketListingEntry,
  MarketListingVersion,
  MarketSearchResult,
} from '@deepseek-ai/dsh-plugin-market/types'
import type { MarketEntry, MarketInstallRow } from './types.ts'

/** Localized string or locale-keyed map used by DSH manifests and market indexes. */
export type MarketLocalizedText = NonNullable<MarketIndexSummary['title']>

/** Category / label map from a format-1 DSH market index. */
export type NativeMarketDeclarations = MarketSearchResult['metadata']['categories']

/** The panel's tabs: unified market discovery, installed bundles, pending updates, and live runtime inventory. */
export type MarketTab = 'discover' | 'installed' | 'updates' | 'loaded'
export const MARKET_TABS: readonly MarketTab[] = ['discover', 'installed', 'updates', 'loaded']

/** How a tab's rows are grouped under headings (`g` cycles them). */
export type GroupMode = 'category' | 'source' | 'none'
export const GROUP_MODES: readonly GroupMode[] = ['category', 'source', 'none']

/** The one word that says what a row asks of the user. */
export type RowState = 'installed' | 'update' | 'repair' | 'available' | 'deprecated' | 'removed' | 'unlisted'

/** The group an installed bundle no market index lists sits in. */
export const UNLISTED_GROUP = 'unlisted'

/** Which remote a Mayfly catalog row installs from. */
export type InstallSource = 'npm' | 'github'

/** One native DSH market index and the entries fetched from it. */
export interface NativeMarketSource {
  readonly url: string
  readonly status: 'idle' | 'ready' | 'failed'
  readonly title?: MarketLocalizedText
  readonly description?: MarketLocalizedText
  readonly categories?: NativeMarketDeclarations
  readonly labels?: NativeMarketDeclarations
  readonly entries: readonly MarketListingEntry[]
  readonly total?: number
  readonly fetchedAt?: number
  readonly error?: string
}

/** One native DSH market entry paired with the index metadata it came from. */
export interface NativeMarketItem {
  readonly indexUrl: string
  readonly indexTitle?: MarketLocalizedText
  readonly categories: NativeMarketDeclarations
  readonly labels: NativeMarketDeclarations
  readonly listing: MarketListingEntry
}

/** Resolve a DSH `LocalizedText` value in the active language, falling back to `en` or the first entry. */
export function resolveLocalizedText(value: MarketLocalizedText | undefined, locale: 'zh' | 'en'): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value
  const exact = locale === 'zh' ? (value.zh ?? value['zh-CN'] ?? value['zh-Hans']) : value.en
  return exact ?? value.en
}

/** Short display label for a native market index URL when it carries no localized title. */
export function indexSourceTitle(url: string, title: MarketLocalizedText | undefined, locale: 'zh' | 'en'): string {
  const resolved = resolveLocalizedText(title, locale)?.trim()
  if (resolved !== undefined && resolved !== '') return resolved
  try {
    return new URL(url).host || url
  } catch {
    return url
  }
}

/**
 * The pnpm spec for one catalog row from one source. GitHub rows compose the
 * `github:<repo>#<ref>[&path:<subdir>]` grammar the marketplace verified.
 * A row without the requested source has no spec.
 */
export function rowSpec(row: MarketInstallRow, source: InstallSource): string | undefined {
  if (source === 'npm') return row.npm?.spec
  const github = row.github
  if (github === undefined) return undefined
  return `github:${github.repo}#${github.ref}${github.subdir === undefined ? '' : `&path:${github.subdir}`}`
}

/** Whether every row of an entry is installable from the given source. */
export function entrySupportsSource(entry: MarketEntry, source: InstallSource): boolean {
  return entry.install.rows.length > 0 && entry.install.rows.every(row => rowSpec(row, source) !== undefined)
}

/** The preferred source that can install every row, npm first. */
export function defaultInstallSource(entry: MarketEntry): InstallSource | undefined {
  if (entrySupportsSource(entry, 'npm')) return 'npm'
  if (entrySupportsSource(entry, 'github')) return 'github'
  return undefined
}

/** Packages that own a whole automation profile rather than joining a TUI. */
const DEDICATED_PROFILE_PACKAGES = new Set(['@deepseek-ai/dsh-acp'])

/** Why a package name cannot be activated inside the current Mayfly profile. */
export function packageInstallBlock(name: string): string | undefined {
  if (isMayflyProductPackage(name)) return 'Manage Mayfly packages with /update'
  if (DEDICATED_PROFILE_PACKAGES.has(name)) {
    return 'automation-only ACP server owns stdio; install it in a dedicated non-Mayfly profile'
  }
  return undefined
}

/** Why an entry cannot be activated inside the current Mayfly profile. */
export function currentProfileInstallBlock(entry: MarketEntry): string | undefined {
  for (const row of entry.install.rows) {
    const reason = packageInstallBlock(row.name)
    if (reason !== undefined) return reason
  }
  return undefined
}

/** Why the marketplace entry cannot be installed from the current catalog. */
export function marketEntryInstallBlock(entry: MarketEntry): string | undefined {
  if (entry.status === 'removed') {
    return `"${entry.displayName}" was removed from the marketplace${entry.statusNote === undefined ? '' : `: ${entry.statusNote}`}`
  }
  return currentProfileInstallBlock(entry)
}

/** Pick the version a native market listing installs or updates to by default. */
export function findNativeTargetVersion(listing: MarketListingEntry): MarketListingVersion | undefined {
  if (listing.defaultVersion !== undefined) {
    const matched = listing.versions.find(version => version.version === listing.defaultVersion)
    if (matched !== undefined) return matched
  }
  return listing.versions[0]
}

/** Why a native market listing cannot be installed into this profile. */
export function nativeEntryInstallBlock(listing: MarketListingEntry): string | undefined {
  const blocked = packageInstallBlock(listing.name)
  if (blocked !== undefined) return blocked
  const target = findNativeTargetVersion(listing)
  if (target === undefined) return 'no installable version is listed in the marketplace index'
  return undefined
}

/** The bundle that ships Mayfly itself; `/plugin` never lists or manages it. */
export const MAYFLY_PACKAGE = '@ephemeral-ai/mayfly-host'

export interface MarketRow {
  /** The entry id, `native:<indexUrl>:<package>`, or `unlisted:<package>`. */
  readonly id: string
  readonly entry?: MarketEntry
  /** Native DSH market metadata when listed in a `pluginMarket` index. */
  readonly nativeEntry?: NativeMarketItem
  /** The native bundle a package row resolved to, when the manager lists one. */
  readonly bundle?: BundleInfo
  readonly state: RowState
  /** At least one package of the entry is installed in the profile. */
  readonly installed: boolean
  /** Some but not all packages are installed, or an installed bundle is deselected. */
  readonly partial: boolean
  readonly version?: string
  readonly updateVersion?: string
  /** Native selection state of the row's bundle. */
  readonly enabled?: boolean
  /** Native removal availability; false when the manager protects or does not own the bundle. */
  readonly removable?: boolean
  /** Target or installed bundle fails the running DSH version check without an exemption. */
  readonly incompatible?: boolean
}

/** Packages the profile needs to run at all; `/plugin` never lists them as plugins. */
const PRODUCT_PACKAGES: readonly string[] = Object.freeze([MAYFLY_PACKAGE, '@ephemeral-ai/mayfly', '@ephemeral-ai/mayfly-ui', '@ephemeral-ai/mayfly-cli'])

/** Exact Mayfly release packages use the coordinated product updater. */
export function isMayflyProductPackage(name: string): boolean {
  return PRODUCT_PACKAGES.includes(name)
}

const SOURCE_ORDER = ['official', 'dsh', 'community'] as const

/** How one marketplace entry relates to the profile's native bundles. */
interface EntryInstallState {
  /** Every row package is a profile dependency. */
  readonly installed: boolean
  /** Installed version of the first row (display only). */
  readonly version: string | undefined
  /** A newer version is on the registry than the one installed. */
  readonly updateAvailable: boolean
  /** First row version that is newer than its installed counterpart. */
  readonly updateVersion: string | undefined
  /** Every installed row bundle is selected; absent when nothing is installed. */
  readonly enabled: boolean | undefined
  /** Every installed row bundle allows removal. */
  readonly removable: boolean
}

/** The native bundle a package name resolved to, if any. */
function bundleOf(bundles: readonly BundleInfo[], name: string): BundleInfo | undefined {
  return bundles.find(bundle => bundle.name === name)
}

/** The newer version a row can move to: the catalog's registry enrichment, else the native on-demand target. */
export function newerVersion(row: MarketInstallRow, bundle: BundleInfo | undefined, entry: MarketEntry): string | undefined {
  const current = bundle?.version
  const latest = entry.npm?.[row.name]?.latestVersion ?? bundle?.installTarget?.version
  if (current === undefined || latest == null) return undefined
  return semver.valid(latest) !== null && semver.valid(current) !== null && semver.gt(latest, current) ? latest : undefined
}

/**
 * Derive each entry's install state by matching row package names against the native bundles.
 * @param entries - the index entries.
 * @param bundles - the manager's current bundle list.
 * @returns the state per entry id.
 */
export function entryInstallStates(
  entries: readonly MarketEntry[],
  bundles: readonly BundleInfo[],
): Readonly<Record<string, EntryInstallState>> {
  const states: Record<string, EntryInstallState> = {}
  for (const entry of entries) {
    const matched = entry.install.rows.map(row => bundleOf(bundles, row.name))
    const present = matched.filter((bundle): bundle is BundleInfo => bundle?.installed === true)
    const installed = present.length === entry.install.rows.length && present.length > 0
    const version = installed
      ? matched.map(bundle => bundle?.version).find(candidate => candidate !== undefined)
      : undefined
    const updateVersion = installed
      ? entry.install.rows.map((row, index) => newerVersion(row, matched[index], entry)).find((candidate): candidate is string => candidate !== undefined)
      : undefined
    states[entry.id] = {
      installed, version, updateAvailable: updateVersion !== undefined, updateVersion,
      enabled: installed ? present.every(bundle => bundle.enabled) : undefined,
      // A partial install may remove the rows it already carries.
      removable: present.length > 0 && present.every(bundle => bundle.removable),
    }
  }
  return states
}

/** Index first-seen native listings by package name for cross-source enrichment and deduplication. */
function nativeListingsByPackage(sources: readonly NativeMarketSource[]): ReadonlyMap<string, NativeMarketItem> {
  const map = new Map<string, NativeMarketItem>()
  for (const source of sources) {
    for (const listing of source.entries) {
      if (map.has(listing.name)) continue
      map.set(listing.name, {
        indexUrl: source.url,
        ...(source.title === undefined ? {} : { indexTitle: source.title }),
        categories: source.categories ?? {},
        labels: source.labels ?? {},
        listing,
      })
    }
  }
  return map
}

/** Build one row from a native `pluginMarket` listing that Mayfly's catalog did not already claim. */
function buildNativeRow(item: NativeMarketItem, bundle: BundleInfo | undefined): MarketRow {
  const { listing } = item
  const target = findNativeTargetVersion(listing)
  const installedByManager = bundle?.installed === true
  const installedByMarket = listing.installation.status === 'installed'
    || listing.installation.status === 'update-available'
    || listing.installation.status === 'different-version'
    || listing.installation.status === 'provided'
  const installed = installedByManager || installedByMarket
  const currentVersion = bundle?.version ?? listing.installation.installedVersion
  const semverNewer = currentVersion !== undefined && target !== undefined
    && semver.valid(target.version) !== null && semver.valid(currentVersion) !== null
    && semver.gt(target.version, currentVersion)
    ? target.version
    : undefined
  const updateVersion = installed && (listing.installation.status === 'update-available' || semverNewer !== undefined)
    ? (semverNewer ?? target?.version)
    : undefined
  const deselected = installedByManager && bundle.enabled === false
  const rowState: RowState = !installed ? 'available'
    : deselected ? 'repair'
    : updateVersion !== undefined ? 'update'
    : 'installed'
  const incompatible = (bundle?.error?.code === 'incompatible-version')
    || (target !== undefined && !target.compatibility.compatible && !target.compatibility.exempted)
  return {
    id: `native:${item.indexUrl}:${listing.name}`,
    nativeEntry: item,
    ...(bundle === undefined ? {} : { bundle }),
    state: rowState,
    installed,
    partial: false,
    ...(currentVersion !== undefined ? { version: currentVersion } : target === undefined ? {} : { version: target.version }),
    ...(updateVersion === undefined ? {} : { updateVersion }),
    ...(bundle === undefined ? {} : { enabled: bundle.enabled }),
    removable: installedByManager ? bundle.removable : false,
    ...(incompatible ? { incompatible: true } : {}),
  }
}

/**
 * Derive the unified rows from Mayfly's catalog, native `pluginMarket` indexes, and `pluginManager.listBundles()`.
 * Mayfly's own catalog entries remain first-class; native entries enrich matching packages (for lazy detail markdown)
 * and contribute additional rows with their own source badges; unlisted installed bundles appear last.
 */
export function buildRows(
  entries: readonly MarketEntry[],
  bundles: readonly BundleInfo[],
  nativeSources: readonly NativeMarketSource[] = [],
): readonly MarketRow[] {
  const states = entryInstallStates(entries, bundles)
  const names = new Set(bundles.filter(bundle => bundle.installed).map(bundle => bundle.name))
  const nativeByPkg = nativeListingsByPackage(nativeSources)
  const rows: MarketRow[] = []
  const claimed = new Set<string>()
  for (const entry of entries) {
    if (entry.install.rows.some(row => isMayflyProductPackage(row.name))) continue
    for (const row of entry.install.rows) claimed.add(row.name)
    const present = entry.install.rows.filter(row => names.has(row.name)).length
    const any = present > 0
    if (entry.status === 'removed' && !any) continue
    const state = states[entry.id]!
    const partial = any && !state.installed
    const deselected = state.installed && state.enabled === false
    const rowState: RowState = entry.status === 'removed' ? 'removed'
      : entry.status === 'deprecated' ? 'deprecated'
      : !any ? 'available'
      : partial || deselected ? 'repair'
      : state.updateAvailable ? 'update'
      : 'installed'
    const bundle = entry.install.rows.map(row => bundleOf(bundles, row.name)).find(candidate => candidate !== undefined)
    const nativeEntry = entry.install.rows.map(row => nativeByPkg.get(row.name)).find(candidate => candidate !== undefined)
    const incompatible = bundle?.error?.code === 'incompatible-version'
    rows.push({
      id: entry.id, entry,
      ...(nativeEntry === undefined ? {} : { nativeEntry }),
      ...(bundle === undefined ? {} : { bundle }),
      state: rowState, installed: any, partial,
      ...(state.version === undefined ? {} : { version: state.version }),
      ...(state.updateVersion === undefined ? {} : { updateVersion: state.updateVersion }),
      ...(state.enabled === undefined ? {} : { enabled: state.enabled }),
      removable: state.removable,
      ...(incompatible ? { incompatible: true } : {}),
    })
  }
  for (const item of nativeByPkg.values()) {
    const pkg = item.listing.name
    if (claimed.has(pkg) || isMayflyProductPackage(pkg) || pkg === '@deepseek-ai/dsh-base') continue
    claimed.add(pkg)
    rows.push(buildNativeRow(item, bundleOf(bundles, pkg)))
  }
  for (const bundle of bundles) {
    if (claimed.has(bundle.name) || isMayflyProductPackage(bundle.name) || bundle.name === '@deepseek-ai/dsh-base' || !bundle.installed) continue
    rows.push({
      id: `${UNLISTED_GROUP}:${bundle.name}`, bundle, state: 'unlisted', installed: true, partial: false,
      ...(bundle.version === undefined ? {} : { version: bundle.version }),
      enabled: bundle.enabled, removable: bundle.removable,
      ...(bundle.error?.code === 'incompatible-version' ? { incompatible: true } : {}),
    })
  }
  return rows
}

/**
 * Whether a row belongs to a tab.
 * - `discover`: every marketplace listing (Mayfly or native DSH market), including already-installed ones.
 * - `installed`: every bundle installed in the profile (marketplace or unlisted).
 * - `updates`: installed marketplace rows asking for an update, repair, or deprecation/removal notice.
 * - `loaded`: populated separately from `pluginInventory.list()`.
 */
export function inTab(row: MarketRow, tab: MarketTab): boolean {
  if (tab === 'discover') return (row.entry !== undefined && row.state !== 'removed') || row.nativeEntry !== undefined
  if (tab === 'installed') return row.installed
  if (tab === 'updates') return row.installed && row.state !== 'installed' && row.state !== 'unlisted'
  return false
}

/** The rows of one tab. */
export function tabRows(rows: readonly MarketRow[], tab: MarketTab): readonly MarketRow[] {
  return rows.filter(row => inTab(row, tab))
}

/** The display name of a row in the requested locale (defaulting to English). */
export function rowName(row: MarketRow, locale: 'zh' | 'en' = 'en'): string {
  if (row.entry !== undefined) return row.entry.displayName
  if (row.nativeEntry !== undefined) {
    return resolveLocalizedText(row.nativeEntry.listing.title, locale) ?? row.nativeEntry.listing.name
  }
  return row.bundle?.name ?? ''
}

/**
 * The group key of a row under a mode, or `undefined` for `none`. Unlisted rows always sit in their own last group.
 */
export function groupKey(row: MarketRow, mode: GroupMode): string | undefined {
  if (row.entry === undefined && row.nativeEntry === undefined) return UNLISTED_GROUP
  if (mode === 'none') return undefined
  if (row.entry !== undefined) {
    return mode === 'category' ? row.entry.category.toLowerCase() : row.entry.source
  }
  const native = row.nativeEntry!
  if (mode === 'category') return (native.listing.metadata.category ?? 'other').toLowerCase()
  return `native:${native.indexUrl}`
}

function groupRank(key: string | undefined, mode: GroupMode): number {
  if (key === undefined) return 0
  if (key === UNLISTED_GROUP) return Number.MAX_SAFE_INTEGER
  if (mode === 'source') {
    const tier = SOURCE_ORDER.indexOf(key as typeof SOURCE_ORDER[number])
    return tier >= 0 ? tier : SOURCE_ORDER.length
  }
  return 0
}

/**
 * Order rows so that rows of one group are contiguous (a list heading appears when the group changes): groups by rank
 * and then by key, rows by name inside.
 */
export function groupRows(rows: readonly MarketRow[], mode: GroupMode, locale: 'zh' | 'en' = 'en'): readonly MarketRow[] {
  return [...rows].sort((a, b) => {
    const ka = groupKey(a, mode)
    const kb = groupKey(b, mode)
    const byRank = groupRank(ka, mode) - groupRank(kb, mode)
    if (byRank !== 0) return byRank
    if (ka !== kb) return ka! < kb! ? -1 : 1
    return rowName(a, locale).localeCompare(rowName(b, locale))
  })
}

/** Which frontends the entry contributes to. */
interface SurfaceFlags {
  readonly tui: boolean
  readonly web: boolean
  readonly server: boolean
  /** An automation-only entry: it owns stdio and cannot join a Mayfly profile. */
  readonly automation: boolean
}

/** The surfaces an entry declares. */
export function surfaceFlags(entry: MarketEntry): SurfaceFlags {
  return {
    tui: entry.surfaces.tui !== undefined,
    web: entry.surfaces.web !== undefined,
    server: entry.surfaces.server !== undefined,
    automation: currentProfileInstallBlock(entry) !== undefined,
  }
}

/** Whether the entry contributes anything to this terminal frontend. */
export function usefulInTui(entry: MarketEntry): boolean {
  return currentProfileInstallBlock(entry) === undefined && (entry.surfaces.server !== undefined || entry.surfaces.tui !== undefined)
}

/** Whether the entry contributes anything to dsh Web. */
export function usefulOnWeb(entry: MarketEntry): boolean {
  return currentProfileInstallBlock(entry) === undefined && (entry.surfaces.web !== undefined || entry.surfaces.server !== undefined)
}

/** One declared engine range, as the catalog supplies it; the native manager owns compatibility, not this display. */
interface DeclaredEngine {
  readonly engine: 'dsh' | 'mayfly' | 'node'
  readonly range: string
}

/** The entry's declared engine ranges, in display order. */
export function declaredEngines(entry: MarketEntry): readonly DeclaredEngine[] {
  const engines = entry.engines
  if (engines === undefined) return []
  const declared: DeclaredEngine[] = []
  if (engines.dsh !== undefined) declared.push({ engine: 'dsh', range: engines.dsh })
  if (engines.mayfly !== undefined) declared.push({ engine: 'mayfly', range: engines.mayfly })
  if (engines.node !== undefined) declared.push({ engine: 'node', range: engines.node })
  return declared
}

/** The text a filter matches for a row. */
export function rowSearchText(row: MarketRow, locale: 'zh' | 'en' = 'en'): string {
  const entry = row.entry
  if (entry !== undefined) {
    const surfaces = surfaceFlags(entry)
    const tokens = [
      'mayfly', `source:${entry.source}`, `cat:${entry.category}`, `status:${entry.status}`, `state:${row.state}`,
      ...usefulInTui(entry) ? ['surface:tui'] : [],
      ...usefulOnWeb(entry) ? ['surface:web'] : [],
      ...surfaces.server ? ['surface:server'] : [],
      ...entry.capabilities?.map(need => `needs:${need}`) ?? [],
      ...(entry.provides?.tools?.length ?? 0) > 0 ? ['kind:tool'] : [],
      ...(entry.provides?.commands?.length ?? 0) > 0 ? ['kind:command'] : [],
      ...row.installed ? ['installed'] : [],
    ]
    return [
      entry.displayName, entry.id, entry.description, entry.descriptionZh ?? '', entry.author.name, entry.category,
      ...entry.provides?.tools ?? [], ...entry.provides?.commands ?? [], ...tokens,
    ].join(' ')
  }
  if (row.nativeEntry !== undefined) {
    const { listing, indexUrl, indexTitle } = row.nativeEntry
    const titleEn = resolveLocalizedText(listing.title, 'en') ?? ''
    const titleZh = resolveLocalizedText(listing.title, 'zh') ?? ''
    const descEn = resolveLocalizedText(listing.description, 'en') ?? ''
    const descZh = resolveLocalizedText(listing.description, 'zh') ?? ''
    const srcTitle = indexSourceTitle(indexUrl, indexTitle, locale)
    return [
      listing.name, titleEn, titleZh, descEn, descZh, listing.author ?? '',
      listing.metadata.category ?? '', ...listing.metadata.keywords, ...listing.metadata.labels,
      srcTitle, indexUrl, `state:${row.state}`, ...row.installed ? ['installed'] : [],
    ].join(' ')
  }
  const bundle = row.bundle
  return [
    bundle?.name ?? '', bundle?.source ?? '', bundle?.description ?? '',
    ...typeof bundle?.meta?.title === 'string' ? [bundle.meta.title] : [],
    ...typeof bundle?.meta?.description === 'string' ? [bundle.meta.description] : [],
    'state:custom installed',
  ].join(' ')
}
