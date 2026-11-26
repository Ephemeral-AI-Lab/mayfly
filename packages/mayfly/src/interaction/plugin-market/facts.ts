/**
 * Unified marketplace facts: turns read-only `MarketRow`, `InventoryRow`, `BundleChildPlugin`, and `MarketSourceRow`
 * models into translated facts for `components/marketplace.ts`.
 *
 * @module @ephemeral-ai/mayfly/interaction/plugin-market/facts
 */

import type { MayflyInlineSpan, MayflyTone, MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import type { MarketplaceRow, MarketplaceTab, PluginDetailFacts } from '../../components/marketplace.ts'
import {
  currentProfileInstallBlock,
  declaredEngines,
  defaultInstallSource,
  entrySupportsSource,
  findNativeTargetVersion,
  groupKey,
  groupRows,
  indexSourceTitle,
  marketEntryInstallBlock,
  nativeEntryInstallBlock,
  resolveLocalizedText,
  rowName,
  rowSearchText,
  tabRows,
  UNLISTED_GROUP,
  usefulInTui,
  usefulOnWeb,
  type GroupMode,
  type InstallSource,
  type MarketRow,
  type MarketTab,
} from './model.ts'
import {
  resolveBundleExemption,
  type BundleChildPlugin,
  type BundleExemptionState,
  type InventoryRow,
  type MarketSourceRow,
} from './submodels.ts'
import type { MarketEntry } from './types.ts'

/** Extra detail context for a focused row (lazy markdown docs, child plugins, exemptions). */
export interface RowDetailExtras {
  readonly markdown?: string | undefined
  readonly loadingDoc?: boolean | undefined
  readonly childPlugins?: readonly BundleChildPlugin[] | undefined
  readonly exemptions?: Readonly<Record<string, readonly string[]>> | undefined
  readonly exemptionWarnings?: readonly string[] | undefined
}

/** What the facts need besides the rows. */
export interface FactsEnv {
  readonly t: MayflyTranslate
  readonly locale: 'zh' | 'en'
}

const CATEGORY_LABELS: Readonly<Record<string, (t: MayflyTranslate) => string>> = {
  tools: t => t('Tools'), ui: t => t('UI'), provider: t => t('Providers'), workflow: t => t('Workflow'),
  testing: t => t('Testing'), integration: t => t('Integration'),
}

/** A category's display name; an unknown one shows its own name capitalized. */
export function categoryLabel(t: MayflyTranslate, key: string): string {
  if (key === UNLISTED_GROUP) return t('Custom')
  return CATEGORY_LABELS[key]?.(t) ?? `${key.slice(0, 1).toUpperCase()}${key.slice(1)}`
}

/** A source tier's word. */
export function sourceLabel(t: MayflyTranslate, source: MarketEntry['source']): string {
  switch (source) {
    case 'official': return t('official')
    case 'dsh': return t('dsh')
    case 'community': return t('community')
  }
}

/** The grouping's name, as the `g` hint shows it. */
export function groupModeLabel(t: MayflyTranslate, mode: GroupMode): string {
  switch (mode) {
    case 'category': return t('category')
    case 'source': return t('source')
    case 'none': return t('none')
  }
}

function groupHeading(env: FactsEnv, row: MarketRow, key: string, mode: GroupMode, count: number): string {
  const { t, locale } = env
  let name: string
  if (key === UNLISTED_GROUP) {
    name = t('Custom')
  } else if (mode === 'category') {
    const nativeCat = row.nativeEntry?.categories[key]?.title
    name = resolveLocalizedText(nativeCat, locale) ?? categoryLabel(t, key)
  } else if (key.startsWith('native:')) {
    const native = row.nativeEntry
    name = native === undefined ? key.slice('native:'.length) : indexSourceTitle(native.indexUrl, native.indexTitle, locale)
  } else {
    name = `${t('Mayfly')} · ${sourceLabel(t, key as MarketEntry['source'])}`
  }
  return t('{group} · {count}', { group: name, count })
}

/** The description of a Mayfly market entry in the active language. */
export function describeEntry(entry: MarketEntry, locale: 'zh' | 'en'): string {
  return locale === 'zh' && entry.descriptionZh !== undefined ? entry.descriptionZh : entry.description
}

/** Why the native manager will not remove or toggle the row's bundle. */
function nativeReadOnlyReason(row: MarketRow, fallback: string): string {
  return row.bundle?.readOnlyReason === 'management-required'
    ? 'the plugin manager protects this bundle'
    : fallback
}

/**
 * Why a key cannot run on a row (absent keys can). Feeds `unavailableActions` across Discover, Installed, and Updates.
 */
export function unavailableKeys(
  t: MayflyTranslate,
  row: MarketRow,
  options: {
    readonly childPluginsCount?: number | undefined
    readonly exemption?: BundleExemptionState | undefined
  } = {},
): Readonly<Record<string, string>> {
  const entry = row.entry
  const native = row.nativeEntry
  const blocked = entry !== undefined
    ? marketEntryInstallBlock(entry)
    : native !== undefined
      ? nativeEntryInstallBlock(native.listing)
      : undefined
  const reasons: Record<string, string> = {}
  if ((entry === undefined && native === undefined) || row.state === 'installed') {
    reasons.install = t('Already installed in this profile')
  } else if (blocked !== undefined) {
    reasons.install = t(blocked)
  }
  if (!row.installed) reasons.remove = t('Not installed in this profile')
  else if (row.removable === false) reasons.remove = nativeReadOnlyReason(row, 'the plugin manager does not allow removing this bundle')

  const canRegistryUpdate = row.bundle !== undefined && row.bundle.installed && row.bundle.update !== undefined
  if (row.state !== 'update' && row.state !== 'repair' && !(entry === undefined && native === undefined && canRegistryUpdate)) {
    reasons.update = row.installed ? t('Nothing to update') : t('Not installed in this profile')
  } else if (blocked !== undefined) {
    reasons.update = t(blocked)
  }
  if (row.installed || entry === undefined || !(entrySupportsSource(entry, 'npm') && entrySupportsSource(entry, 'github'))) {
    reasons.source = t('Only one install source')
  }
  if (row.bundle === undefined || !row.bundle.installed) {
    reasons['toggle-bundle'] = t('Not installed in this profile')
  } else if (row.bundle.readOnlyReason !== undefined && !row.bundle.optional) {
    reasons['toggle-bundle'] = nativeReadOnlyReason(row, t('This bundle cannot be toggled'))
  }
  if ((options.childPluginsCount ?? 0) === 0) {
    reasons.plugins = t('No child plugins declared by this bundle')
  }
  if ((options.exemption?.kind ?? 'none') === 'none') {
    reasons.exemption = t('No version incompatibility or exemption on this plugin')
  }
  return reasons
}

/** Row state icon & tone. */
const GLYPHS: Readonly<Record<MarketRow['state'], readonly [string, MayflyTone]>> = {
  installed: ['✓', 'success'], update: ['↑', 'warning'], repair: ['↑', 'warning'], deprecated: ['!', 'warning'],
  removed: ['✗', 'danger'], available: ['', 'muted'], unlisted: ['?', 'muted'],
}

/** The state of a row in words, for the detail's first line. */
function stateWords(t: MayflyTranslate, row: MarketRow): string {
  switch (row.state) {
    case 'installed': return row.bundle?.enabled === false ? t('Disabled') : t('Installed')
    case 'update': return t('Update available')
    case 'repair': return t('Incomplete; update to repair')
    case 'deprecated': return t('Deprecated')
    case 'removed': return t('Removed from the market')
    case 'available': return ''
    case 'unlisted': return t('Custom')
  }
}

/** The icons of the rows in a tab with their meanings, in a fixed order. */
function legendOf(t: MayflyTranslate, rows: readonly MarketRow[]): MarketplaceTab['legend'] {
  const present = new Set(rows.map(row => (row.incompatible === true && row.state === 'available' ? '!' : GLYPHS[row.state][0])))
  const entries: readonly (readonly [string, MayflyTone, string])[] = [
    ['✓', 'success', t('installed')], ['↑', 'warning', t('update')], ['!', 'warning', t('deprecated')],
    ['✗', 'danger', t('removed')], ['?', 'muted', t('custom')],
  ]
  return entries.filter(([glyph]) => present.has(glyph)).map(([glyph, tone, text]) => ({ glyph, tone, text }))
}

/** Source badge shown in list cells: `Mayfly · <tier>` for Mayfly catalog entries, index title for native market entries. */
export function rowSourceBadge(env: FactsEnv, row: MarketRow): string | undefined {
  if (row.entry !== undefined) return `${env.t('Mayfly')} · ${sourceLabel(env.t, row.entry.source)}`
  if (row.nativeEntry !== undefined) {
    return indexSourceTitle(row.nativeEntry.indexUrl, row.nativeEntry.indexTitle, env.locale)
  }
  return undefined
}

/** One row of a marketplace list. */
export function rowFacts(
  env: FactsEnv,
  row: MarketRow,
  group: string | undefined,
  options: {
    readonly childPluginsCount?: number | undefined
    readonly exemption?: BundleExemptionState | undefined
  } = {},
): MarketplaceRow {
  const { t, locale } = env
  const entry = row.entry
  const version = row.state === 'update' && row.version !== undefined && row.updateVersion !== undefined
    ? `${row.version}→${row.updateVersion}`
    : row.version ?? entry?.verified?.packages[0]?.version
  const glyph = row.incompatible === true && row.state === 'available' ? '!' : GLYPHS[row.state][0]
  const glyphTone = row.incompatible === true && row.state === 'available' ? 'warning' : GLYPHS[row.state][1]
  return {
    id: row.id,
    name: rowName(row, locale),
    group,
    glyph,
    glyphTone,
    source: rowSourceBadge(env, row),
    surfaces: entry === undefined
      ? undefined
      : [{ letter: 'T', label: 'TUI', on: usefulInTui(entry) }, { letter: 'W', label: 'WEB', on: usefulOnWeb(entry) }],
    version,
    dim: row.state === 'deprecated' || row.state === 'removed',
    searchText: rowSearchText(row, locale),
    unavailable: unavailableKeys(t, row, options),
  }
}

/**
 * Build one marketplace tab (`discover`, `installed`, or `updates`).
 */
export function tabFacts(
  env: FactsEnv,
  all: readonly MarketRow[],
  tab: Exclude<MarketTab, 'loaded'>,
  mode: GroupMode,
  focus: { readonly id: string, readonly rev: number } | undefined,
  rowExtras?: (row: MarketRow) => { readonly childPluginsCount?: number, readonly exemption?: BundleExemptionState },
): MarketplaceTab {
  const { t, locale } = env
  const rows = groupRows(tabRows(all, tab), mode, locale)
  const counts = new Map<string, number>()
  for (const row of rows) {
    const key = groupKey(row, mode)
    if (key !== undefined) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const label = tab === 'installed' ? t('Installed') : tab === 'updates' ? t('Updates') : t('Discover')
  return {
    id: tab, label, count: rows.length, legend: legendOf(t, rows), attention: tab === 'updates' && rows.length > 0,
    rows: rows.map(row => {
      const key = groupKey(row, mode)
      const heading = key === undefined ? undefined : groupHeading(env, row, key, mode, counts.get(key)!)
      return rowFacts(env, row, heading, rowExtras?.(row))
    }),
    emptyDescription: tab === 'installed' ? t('Switch to Discover with [ to add one.') : undefined,
    emptyTitle: tab === 'installed' ? t('no plugins installed') : tab === 'updates' ? t('everything is up to date') : t('no plugins available'),
    focus,
  }
}

const span = (text: string, tone?: MayflyTone): MayflyInlineSpan => tone === undefined ? { text } : { text, tone }

function childPluginSummarySpans(t: MayflyTranslate, plugins: readonly BundleChildPlugin[]): readonly MayflyInlineSpan[] {
  return plugins.flatMap((plugin, index): MayflyInlineSpan[] => {
    const state = !plugin.enabled ? t('disabled') : plugin.fiberPhase === 'failed' ? t('failed') : plugin.fiberPhase === 'active' ? t('active') : (plugin.fiberPhase ?? t('enabled'))
    const tone: MayflyTone = !plugin.enabled ? 'muted' : plugin.fiberPhase === 'failed' ? 'danger' : plugin.fiberPhase === 'active' ? 'success' : 'warning'
    return [
      ...index === 0 ? [] : [span(' · ', 'muted')],
      span(`${plugin.enabled ? '✓' : '○'} ${plugin.title} (${state})`, tone),
    ]
  })
}

function appendExemptionFacts(
  t: MayflyTranslate,
  exemption: BundleExemptionState,
  warnings: readonly string[],
  notes: { text: string, tone: MayflyTone }[],
  rows: { label: string, value: readonly MayflyInlineSpan[] }[],
): void {
  if (exemption.kind === 'incompatible') {
    const reqs = Object.entries(exemption.requirements).map(([k, v]) => `${k}: ${v}`).join(', ')
    notes.push({
      text: t('Incompatible with DSH {runtime} ({requirements}); press v to grant a version exemption', {
        runtime: exemption.runtimeVersion,
        requirements: reqs || exemption.packageVersion,
      }),
      tone: 'warning',
    })
  } else if (exemption.kind === 'exempted') {
    rows.push({
      label: t('Exemption'),
      value: [span(t('Exempted on DSH {runtime} (press v to revoke)', { runtime: exemption.runtimeVersion }), 'warning')],
    })
  }
  for (const warning of warnings) {
    notes.push({ text: warning, tone: 'warning' })
  }
}

/**
 * Build detail facts for a focused `MarketRow` (Mayfly entry, native DSH market entry, or unlisted bundle).
 */
export function detailFacts(
  env: FactsEnv,
  row: MarketRow,
  source: InstallSource | undefined,
  extras: RowDetailExtras = {},
): PluginDetailFacts {
  const { t, locale } = env
  const exemption = resolveBundleExemption(row.bundle, row.nativeEntry, extras.exemptions ?? {})
  const warnings = extras.exemptionWarnings ?? []
  const children = extras.childPlugins ?? []

  if (row.entry !== undefined) {
    const entry = row.entry
    const block = currentProfileInstallBlock(entry)
    const notes: { text: string, tone: MayflyTone }[] = []
    if (entry.statusNote !== undefined && (entry.status === 'removed' || entry.status === 'deprecated')) {
      notes.push({ text: entry.statusNote, tone: entry.status === 'removed' ? 'danger' : 'warning' })
    }
    if (block !== undefined) notes.push({ text: t(block), tone: 'warning' })
    else if (!usefulInTui(entry)) notes.push({ text: t('web-only plugin: it contributes nothing in this terminal frontend'), tone: 'warning' })
    if (extras.loadingDoc === true) notes.push({ text: t('Loading documentation...'), tone: 'muted' })

    const tools = entry.provides?.tools ?? []
    const commands = entry.provides?.commands ?? []
    const engines = declaredEngines(entry)
    const needs = entry.capabilities ?? []
    const supports = [
      entrySupportsSource(entry, 'npm') ? 'npm' : undefined,
      entrySupportsSource(entry, 'github') ? 'github' : undefined,
    ].filter((value): value is InstallSource => value !== undefined)
    const via = source ?? defaultInstallSource(entry)
    const fields: { label: string, value: readonly MayflyInlineSpan[] }[] = [
      { label: t('Source'), value: [span(`${t('Mayfly Market')} · ${sourceLabel(t, entry.source)}`, 'accent')] },
      ...tools.length === 0 ? [] : [{ label: t('Tools'), value: [span(tools.join(' · '))] }],
      ...commands.length === 0 ? [] : [{ label: t('Commands'), value: [span(commands.join(' · '))] }],
      ...needs.length === 0 ? [] : [{ label: t('Needs'), value: [span(needs.join(' · '))] }],
      ...engines.length === 0 ? [] : [{ label: t('Engines'), value: engines.flatMap((declared, index): MayflyInlineSpan[] => [
        ...index === 0 ? [] : [span(' · ')],
        span(t('{engine} {range}', { engine: declared.engine, range: declared.range })),
      ]) }],
      ...supports.length < 2 || row.installed || via === undefined ? [] : [{ label: t('Install via'), value: [span(via, 'accent'), span(` · ${t('press s for {other}', { other: supports.find(item => item !== via)! })}`, 'muted')] }],
      ...children.length === 0 ? [] : [{ label: t('Child plugins'), value: childPluginSummarySpans(t, children) }],
      { label: t('Author'), value: [span(entry.license === undefined ? entry.author.name : `${entry.author.name} · ${entry.license}`)] },
      ...entry.links?.repo === undefined ? [] : [{ label: t('Links'), value: [span(entry.links.repo, 'accent')] }],
    ]
    appendExemptionFacts(t, exemption, warnings, notes, fields)
    const words = stateWords(t, row)
    const markdown = extras.markdown ?? (entry.readmeExcerpt ?? undefined)
    return {
      title: entry.displayName,
      tagline: [
        ...words === '' ? [] : [span(`${GLYPHS[row.state][0]} ${words}`.trim(), GLYPHS[row.state][1]), span(' · ')],
        span(categoryLabel(t, entry.category.toLowerCase())),
      ],
      notes,
      description: describeEntry(entry, locale),
      ...(markdown === undefined ? {} : { markdown }),
      rows: fields,
    }
  }

  if (row.nativeEntry !== undefined) {
    const { listing, indexUrl, indexTitle, categories } = row.nativeEntry
    const target = findNativeTargetVersion(listing)
    const block = nativeEntryInstallBlock(listing)
    const notes: { text: string, tone: MayflyTone }[] = []
    if (block !== undefined) notes.push({ text: t(block), tone: 'warning' })
    if (extras.loadingDoc === true) notes.push({ text: t('Loading documentation...'), tone: 'muted' })
    const catKey = listing.metadata.category
    const catName = catKey === undefined
      ? t('Plugin')
      : resolveLocalizedText(categories[catKey]?.title, locale) ?? categoryLabel(t, catKey.toLowerCase())
    const srcTitle = indexSourceTitle(indexUrl, indexTitle, locale)
    const fields: { label: string, value: readonly MayflyInlineSpan[] }[] = [
      { label: t('Source'), value: [span(srcTitle, 'accent'), span(` (${indexUrl})`, 'muted')] },
      { label: t('Package'), value: [span(target?.install.spec ?? listing.name, 'accent')] },
      ...target?.engines.dsh === undefined ? [] : [{ label: t('Engines'), value: [span(t('{engine} {range}', { engine: 'dsh', range: target.engines.dsh }))] }],
      ...listing.metadata.labels.length === 0 ? [] : [{ label: t('Labels'), value: [span(listing.metadata.labels.join(' · '))] }],
      ...children.length === 0 ? [] : [{ label: t('Child plugins'), value: childPluginSummarySpans(t, children) }],
      ...listing.author === undefined ? [] : [{ label: t('Author'), value: [span(listing.author)] }],
      ...(listing.homepage ?? listing.repository?.url) === undefined ? [] : [{ label: t('Links'), value: [span((listing.homepage ?? listing.repository?.url)!, 'accent')] }],
    ]
    appendExemptionFacts(t, exemption, warnings, notes, fields)
    const words = stateWords(t, row)
    return {
      title: rowName(row, locale),
      tagline: [
        ...words === '' ? [] : [span(`${GLYPHS[row.state][0]} ${words}`.trim(), GLYPHS[row.state][1]), span(' · ')],
        span(catName),
      ],
      notes,
      description: resolveLocalizedText(listing.description, locale) ?? listing.name,
      ...(extras.markdown === undefined ? {} : { markdown: extras.markdown }),
      rows: fields,
    }
  }

  const bundle = row.bundle!
  const packageSpec = bundle.source ?? bundle.installTarget?.spec ?? bundle.name
  const notes: { text: string, tone: MayflyTone }[] = []
  if (extras.loadingDoc === true) notes.push({ text: t('Loading documentation...'), tone: 'muted' })
  const fields: { label: string, value: readonly MayflyInlineSpan[] }[] = [
    { label: t('Package'), value: [span(packageSpec, 'accent')] },
    { label: t('Status'), value: [span(bundle.enabled ? t('Enabled') : t('Disabled'), bundle.enabled ? 'success' : 'muted')] },
    ...children.length === 0 ? [] : [{ label: t('Child plugins'), value: childPluginSummarySpans(t, children) }],
  ]
  appendExemptionFacts(t, exemption, warnings, notes, fields)
  const desc = resolveLocalizedText(bundle.meta?.description, locale) ?? bundle.description ?? t('Installed in this profile but not listed in the marketplace index.')
  return {
    title: resolveLocalizedText(bundle.meta?.title, locale) ?? rowName(row, locale),
    tagline: [span(`${GLYPHS.unlisted[0]} ${stateWords(t, row)}`, GLYPHS.unlisted[1])],
    notes,
    description: desc,
    ...(extras.markdown === undefined ? {} : { markdown: extras.markdown }),
    rows: fields,
  }
}

/** Build the read-only `Loaded` tab from normalized `InventoryRow`s. */
export function loadedTabFacts(
  env: FactsEnv,
  rows: readonly InventoryRow[],
  unavailableReason: string | undefined,
): MarketplaceTab {
  const { t } = env
  const hostCount = rows.filter(row => row.scope === 'host').length
  const presetCounts = new Map<string, number>()
  for (const row of rows) {
    if (row.scope === 'preset' && row.presetId !== undefined) {
      presetCounts.set(row.presetId, (presetCounts.get(row.presetId) ?? 0) + 1)
    }
  }
  const mapped = rows.map((row): MarketplaceRow => {
    const glyphInfo: readonly [string, MayflyTone, string] = row.enabled === 'conditional'
      ? ['◐', 'warning', t('conditional')]
      : !row.enabled
        ? ['○', 'muted', t('disabled')]
        : row.fiberPhase === 'active'
          ? ['✓', 'success', t('active')]
          : row.fiberPhase === 'failed'
            ? ['✗', 'danger', t('failed')]
            : row.fiberPhase === 'loading' || row.fiberPhase === 'pending'
              ? ['◐', 'warning', t('loading')]
              : ['○', 'muted', t('idle')]
    const group = row.scope === 'host'
      ? t('{group} · {count}', { group: t('Runtime entries'), count: hostCount })
      : t('{group} · {count}', {
        group: row.presetIsDefault === true ? `${row.presetName ?? row.presetId!} (${t('default')})` : (row.presetName ?? row.presetId!),
        count: presetCounts.get(row.presetId!) ?? 1,
      })
    return {
      id: row.id,
      name: row.name,
      group,
      glyph: glyphInfo[0],
      glyphTone: glyphInfo[1],
      source: row.scope === 'host' ? t('host') : t('preset'),
      version: glyphInfo[2],
      dim: row.enabled === false,
      searchText: row.searchText,
    }
  })
  const presentGlyphs = new Set(mapped.map(item => item.glyph))
  const legendCandidates: readonly (readonly [string, MayflyTone, string])[] = [
    ['✓', 'success', t('active')],
    ['◐', 'warning', t('conditional')],
    ['✗', 'danger', t('failed')],
    ['○', 'muted', t('disabled')],
  ]
  return {
    id: 'loaded',
    label: t('Loaded'),
    count: mapped.length,
    rows: mapped,
    legend: legendCandidates.filter(([g]) => presentGlyphs.has(g)).map(([glyph, tone, text]) => ({ glyph, tone, text })),
    emptyTitle: unavailableReason ?? t('no runtime plugins reported'),
  }
}

/** Detail pane for a focused `InventoryRow` in the `Loaded` tab. */
export function inventoryDetailFacts(env: FactsEnv, row: InventoryRow, managementAvailable?: boolean): PluginDetailFacts {
  const { t } = env
  const notes: { text: string, tone: MayflyTone }[] = []
  if (row.diagnostic !== undefined) notes.push({ text: row.diagnostic, tone: 'danger' })
  if (row.metaError !== undefined) notes.push({ text: row.metaError, tone: 'warning' })
  if (managementAvailable === false) notes.push({ text: t('Host composition is read-only'), tone: 'muted' })
  const stateLabel = row.enabled === 'conditional'
    ? t('Conditional')
    : !row.enabled
      ? t('Disabled')
      : row.fiberPhase === 'active'
        ? t('Active')
        : row.fiberPhase === 'failed'
          ? t('Failed')
          : (row.fiberPhase ?? t('Idle'))
  const scopeLabel = row.scope === 'host'
    ? t('Host runtime')
    : `${t('Agent preset')}: ${row.presetName ?? row.presetId ?? ''}`
  return {
    title: row.name,
    tagline: [span(scopeLabel, 'accent'), span(' · '), span(stateLabel, row.fiberPhase === 'failed' ? 'danger' : row.fiberPhase === 'active' ? 'success' : 'muted')],
    notes,
    description: row.description ?? row.moduleName,
    rows: [
      { label: t('Module'), value: [span(row.moduleName, 'accent')] },
      ...row.entryId === null ? [] : [{ label: t('Entry ID'), value: [span(row.entryId)] }],
      { label: t('Status'), value: [span(stateLabel)] },
      ...row.condition === undefined ? [] : [{ label: t('Condition'), value: [span(row.condition, 'muted')] }],
    ],
  }
}

/** Build list & detail facts for a `MarketSourceRow` on the `m` Manage Sources subpage. */
export function sourceRowFacts(
  env: FactsEnv,
  row: MarketSourceRow,
  nativeMounted: boolean,
  mayflyCount: number,
  nativeCount: number,
): MarketplaceRow {
  const { t } = env
  const glyphInfo: readonly [string, MayflyTone, string] = row.status === 'ready'
    ? ['✓', 'success', row.pluginCount === undefined ? t('ready') : t('{count} entries', { count: row.pluginCount })]
    : row.status === 'stale'
      ? ['↑', 'warning', row.pluginCount === undefined ? t('cached') : t('cached · {count}', { count: row.pluginCount })]
      : row.status === 'failed'
        ? ['✗', 'danger', t('failed')]
        : ['○', 'muted', t('idle')]
  const unavailable: Record<string, string> = {}
  if (row.kind === 'mayfly') {
    if (row.isDefaultMayfly) unavailable['reset-mayfly'] = t('Already using the default Mayfly Market URL')
    unavailable['remove-source'] = t('Mayfly Market cannot be deleted; press d to reset to default')
  } else {
    unavailable['reset-mayfly'] = t('Select Mayfly Market to reset its URL')
  }
  if (!nativeMounted) {
    unavailable['add-native'] = t('Native plugin market service is not mounted on this Host')
    if (row.kind === 'native') unavailable['remove-source'] = t('Native plugin market service is not mounted on this Host')
  }
  const group = row.kind === 'mayfly'
    ? t('{group} · {count}', { group: t('Mayfly Market'), count: mayflyCount })
    : t('{group} · {count}', { group: t('Native DSH Markets'), count: nativeCount })
  return {
    id: row.id,
    name: row.title,
    group,
    glyph: glyphInfo[0],
    glyphTone: glyphInfo[1],
    source: row.kind === 'mayfly' ? (row.isDefaultMayfly ? t('default') : t('custom')) : t('dsh'),
    version: glyphInfo[2],
    searchText: `${row.title} ${row.url} ${row.error ?? ''} ${row.kind}`,
    unavailable,
  }
}

/** Detail pane for a focused `MarketSourceRow` on the `m` Manage Sources subpage. */
export function sourceDetailFacts(env: FactsEnv, row: MarketSourceRow, nativeMounted: boolean): PluginDetailFacts {
  const { t } = env
  const notes: { text: string, tone: MayflyTone }[] = []
  if (row.error !== undefined) notes.push({ text: row.error, tone: row.status === 'stale' ? 'warning' : 'danger' })
  if (!nativeMounted && row.kind === 'mayfly') {
    notes.push({ text: t('Native plugin market service is not mounted on this Host; showing Mayfly Market only.'), tone: 'muted' })
  }
  return {
    title: row.title,
    tagline: [
      span(row.kind === 'mayfly' ? t('Mayfly schemaVersion 1') : t('DSH format 1'), 'accent'),
      span(' · '),
      span(row.status === 'ready' ? t('ready') : row.status === 'stale' ? t('cached') : row.status === 'failed' ? t('failed') : t('idle')),
    ],
    notes,
    description: row.description ?? (row.kind === 'mayfly'
      ? t('Official Mayfly plugin index with automatic jsDelivr mirror fallback when set to default.')
      : t('Configured native DSH plugin market index source.')),
    rows: [
      { label: t('Links'), value: [span(row.url, 'accent')] },
      ...row.pluginCount === undefined ? [] : [{ label: t('Plugins'), value: [span(String(row.pluginCount))] }],
    ],
  }
}

/** Build list row for a `BundleChildPlugin` on the `p` Child Plugins subpage. */
export function childPluginRowFacts(env: FactsEnv, plugin: BundleChildPlugin): MarketplaceRow {
  const { t } = env
  const state = !plugin.enabled
    ? t('disabled')
    : plugin.fiberPhase === 'failed'
      ? t('failed')
      : plugin.fiberPhase === 'active'
        ? t('active')
        : (plugin.fiberPhase ?? t('enabled'))
  const glyph = !plugin.enabled ? '○' : plugin.fiberPhase === 'failed' ? '✗' : '✓'
  const glyphTone: MayflyTone = !plugin.enabled ? 'muted' : plugin.fiberPhase === 'failed' ? 'danger' : 'success'
  const unavailable: Record<string, string> = {}
  if (!plugin.editable) {
    unavailable['toggle-plugin'] = plugin.readOnlyReason === 'management-required'
      ? 'the plugin manager protects this bundle'
      : t('This child plugin is read-only')
  }
  return {
    id: plugin.id,
    name: plugin.title,
    glyph,
    glyphTone,
    source: plugin.rowId,
    version: state,
    dim: !plugin.enabled,
    searchText: `${plugin.title} ${plugin.moduleName} ${plugin.rowId} ${state}`,
    unavailable,
  }
}

/** Detail pane for a `BundleChildPlugin` on the `p` Child Plugins subpage. */
export function childPluginDetailFacts(env: FactsEnv, plugin: BundleChildPlugin): PluginDetailFacts {
  const { t } = env
  const notes: { text: string, tone: MayflyTone }[] = []
  if (plugin.diagnostic !== undefined) notes.push({ text: plugin.diagnostic, tone: 'danger' })
  return {
    title: plugin.title,
    tagline: [span(plugin.enabled ? t('Enabled') : t('Disabled'), plugin.enabled ? 'success' : 'muted')],
    notes,
    description: plugin.description ?? plugin.moduleName,
    rows: [
      { label: t('Module'), value: [span(plugin.moduleName, 'accent')] },
      ...plugin.entryId === undefined ? [] : [{ label: t('Entry ID'), value: [span(plugin.entryId)] }],
    ],
  }
}
