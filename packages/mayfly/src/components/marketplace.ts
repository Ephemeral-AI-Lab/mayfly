/**
 * Pure UI surfaces for the unified `/plugin` overlay:
 * - Main 4-tab marketplace (`Discover`, `Installed`, `Updates`, `Loaded`) over slash-filtered lists
 * - `m` Manage Market Sources subpage (`Mayfly Market` + native DSH market indexes)
 * - `p` Bundle Child Plugins subpage (per-plugin enable/disable)
 * - Single-field form subpage (edit Mayfly URL, add native index URL, install from spec)
 * - Live install progress & bounded streaming log tail with `Esc` cancel
 *
 * Imports only `@ephemeral-ai/mayfly-ui` (`layering.spec.ts`).
 *
 * @module components/marketplace
 */

import {
  browser,
  panel,
  tabs,
  ui,
  type MayflyActionItem,
  type MayflyConfirmation,
  type MayflyInlineSpan,
  type MayflyListCell,
  type MayflyListItem,
  type MayflySurfaceNode,
  type MayflyTone,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'

/** The width from which the list and the detail share the panel; below it they are pages of the same panel. */
export const MARKET_BREAKPOINT = 100

/** One row in any `/plugin` list. */
export interface MarketplaceRow {
  readonly id: string
  readonly name: string
  /** The heading the row sits under (`Tools · 5`); rows of one group are contiguous. */
  readonly group?: string | undefined
  /** State icon (`✓`, `↑`, `!`, `✗`, `?`, `●`, `○`, `◐`). */
  readonly glyph: string
  readonly glyphTone: MayflyTone
  /** Source or scope badge (`Mayfly`, native index title, `host`, `preset`). */
  readonly source?: string | undefined
  /** The surfaces the plugin contributes to, in order (`TUI`, `WEB`). */
  readonly surfaces?: readonly { readonly letter: string, readonly label: string, readonly on: boolean }[] | undefined
  /** Right-aligned status/version cell (`1.4.0`, `1.2.1→1.3.0`, `active`, `ready · 12`). */
  readonly version?: string | undefined
  readonly dim?: boolean | undefined
  readonly searchText: string
  /** Actions the focused row cannot run, with the reason. */
  readonly unavailable?: Readonly<Record<string, string>> | undefined
}

/** One tab of the main `/plugin` overlay. */
export interface MarketplaceTab {
  readonly id: string
  readonly label: string
  readonly count: number
  /** The strip draws a warning `!` in place of the count. */
  readonly attention?: boolean | undefined
  readonly rows: readonly MarketplaceRow[]
  /** What the icons on show mean, in the order of the rows' icons: one muted row under the pane. */
  readonly legend: readonly { readonly glyph: string, readonly tone: MayflyTone, readonly text: string }[]
  readonly emptyTitle: string
  readonly emptyDescription?: string | undefined
  /** Moves the cursor to a row whenever `rev` changes (after a regroup). */
  readonly focus?: { readonly id: string, readonly rev: number } | undefined
}

/** The texts of the keyed actions (their hint labels) on the main tabs. */
export interface MarketplaceKeys {
  readonly install: string
  readonly installSpec?: string | undefined
  readonly update: string
  readonly remove: string
  readonly source: string
  readonly toggleBundle?: string | undefined
  readonly plugins?: string | undefined
  readonly exemption?: string | undefined
  readonly sources?: string | undefined
  /** The grouping on show (`group: category`). */
  readonly group: string
  readonly refresh: string
  readonly updateAll: string
  readonly removeConfirm: MayflyConfirmation
  readonly updateAllConfirm: MayflyConfirmation
  readonly exemptionConfirm?: MayflyConfirmation | undefined
}

/** What a plugin's or resource's detail pane shows. */
export interface PluginDetailFacts {
  readonly title: string
  /** Tagline spans (`Mayfly · official · Tools`). */
  readonly tagline: readonly MayflyInlineSpan[]
  /** Callout lines shown first (warnings, incompatibility, diagnostics). */
  readonly notes: readonly { readonly text: string, readonly tone: MayflyTone }[]
  readonly description: string
  /** Optional rich markdown body (`readEntryDetail` / `readBundleDetail` / `readmeExcerpt`). */
  readonly markdown?: string | undefined
  readonly rows: readonly { readonly label: string, readonly value: readonly MayflyInlineSpan[] }[]
}

/** The facts of the main tabbed marketplace panel. */
export interface MarketplaceFacts {
  readonly title: string
  /** The catalog's age, source summary, or offline notice. */
  readonly subtitle: string
  readonly tabs: readonly MarketplaceTab[]
  readonly activeTab: string
  /** The detail of the focused row of the active tab; absent when the tab is empty. */
  readonly detail?: PluginDetailFacts | undefined
  /** Shown in the detail pane when no row is focused. */
  readonly noDetail: string
  readonly keys: MarketplaceKeys
  /** `↻ 2 changes apply after you restart Mayfly and start a new session`: stays until the restart. */
  readonly restartBanner?: string | undefined
  /** The id of the row the cursor is on; the keyed operations act on it. */
  readonly focusedRowId?: string | undefined
  /** Which page a narrow panel shows (`list` unless the detail was just opened). */
  readonly narrow?: 'list' | 'detail' | undefined
  /** `back` while a narrow detail page is up; `close` at the list and beside the wide detail. */
  readonly escapeLabel?: 'close' | 'back' | undefined
  /** The detail scroll's viewport; the browser fills the panel body with the same height. */
  readonly detailHeight?: number | undefined
}

/** Facts for the `m` Manage Market Sources subpage. */
export interface MarketplaceSourcesFacts {
  readonly title: string
  readonly subtitle: string
  readonly rows: readonly MarketplaceRow[]
  readonly detail?: PluginDetailFacts | undefined
  readonly noDetail: string
  readonly emptyTitle: string
  readonly focusedRowId?: string | undefined
  readonly narrow?: 'list' | 'detail' | undefined
  readonly detailHeight?: number | undefined
  readonly keys: {
    readonly editMayfly: string
    readonly resetMayfly: string
    readonly addNative: string
    readonly removeSource: string
    readonly refresh: string
    readonly removeConfirm: MayflyConfirmation
  }
}

/** Facts for the `p` Bundle Child Plugins subpage. */
export interface MarketplaceChildPluginsFacts {
  readonly title: string
  readonly subtitle: string
  readonly rows: readonly MarketplaceRow[]
  readonly detail?: PluginDetailFacts | undefined
  readonly noDetail: string
  readonly emptyTitle: string
  readonly focusedRowId?: string | undefined
  readonly narrow?: 'list' | 'detail' | undefined
  readonly detailHeight?: number | undefined
  readonly keys: {
    readonly togglePlugin: string
    readonly refresh: string
  }
}

/** Facts for a single-field subpage form (edit Mayfly URL, add native index, install from spec). */
export interface MarketplaceFormFacts {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly note?: { readonly text: string, readonly tone: MayflyTone } | undefined
  readonly formId: string
  readonly fieldId: string
  readonly fieldLabel: string
  readonly fieldValue: string
  readonly placeholder?: string | undefined
  readonly help?: string | undefined
  readonly submitActionId: string
  readonly submitLabel: string
}

/** Facts for the Live Install progress & bounded log tail view. */
export interface MarketplaceLiveInstallFacts {
  readonly title: string
  readonly subtitle?: string | undefined
  readonly phaseText: string
  readonly cancelLabel: string
  readonly notes?: readonly { readonly text: string, readonly tone: MayflyTone }[] | undefined
  readonly logText?: string | undefined
  readonly logHeight?: number | undefined
}

const TABS_ID = 'plugin-tabs'
const DETAIL_ID = 'plugin-detail'
const LIST_WIDTH = 64

/** The list id of a tab. */
export const listId = (tab: string): string => `plugins-${tab}`

/** The columns a list's rows carry; a column absent from every row is not drawn. */
interface RowColumns { readonly source: boolean, readonly surfaces: boolean, readonly version: boolean }

function detectColumns(rows: readonly MarketplaceRow[]): { readonly columns: RowColumns, readonly icons: boolean } {
  return {
    columns: {
      source: rows.some(row => (row.source ?? '') !== ''),
      surfaces: rows.some(row => row.surfaces !== undefined),
      version: rows.some(row => row.version !== undefined),
    },
    icons: rows.some(row => row.glyph !== ''),
  }
}

function surfaceSpans(row: MarketplaceRow): MayflyInlineSpan[] {
  if (row.surfaces === undefined) return []
  return row.surfaces.flatMap((surface, index): MayflyInlineSpan[] => [
    ...index === 0 ? [] : [{ text: ' ' }],
    surface.on ? { text: surface.label, styles: ['strong'] } : { text: surface.label, tone: 'muted' },
  ])
}

function rowItem(row: MarketplaceRow, icons: boolean, columns: RowColumns): MayflyListItem {
  const dim: MayflyTone | undefined = row.dim === true ? 'muted' : undefined
  const cells: MayflyListCell[] = []
  if (columns.source) cells.push({ spans: [{ text: row.source ?? '', tone: 'muted' }], min: 8, shed: 3 })
  if (columns.surfaces) cells.push({ spans: surfaceSpans(row), min: 7, shed: 2 })
  if (columns.version) cells.push({ spans: [{ text: row.version ?? '', ...dim === undefined ? {} : { tone: dim } }], align: 'right', min: 7, shed: 1 })
  return {
    id: row.id, label: row.name,
    labelSpans: [...icons ? [{ text: `${row.glyph === '' ? ' ' : row.glyph} `, tone: row.glyphTone }] : [], { text: row.name, ...dim === undefined ? {} : { tone: dim } }],
    ...row.group === undefined ? {} : { group: row.group },
    cells, searchText: row.searchText,
    ...row.unavailable === undefined || Object.keys(row.unavailable).length === 0 ? {} : { unavailableActions: row.unavailable },
  }
}

/**
 * The detail of one plugin, source, or runtime entry: title, tagline, notes, description, optional markdown docs, and fields.
 */
export function PluginDetail(facts: PluginDetailFacts, height?: number, titled = true): MayflyUiNode {
  const markdown = facts.markdown?.trim()
  return ui.scroll(ui.stack.column([
    ...titled ? [ui.child(ui.richText([{ text: facts.title, styles: ['strong'] }]))] : [],
    ui.child(ui.richText(facts.tagline)),
    ...facts.notes.map(note => ui.child(ui.text(note.text, { tone: note.tone, overflow: 'wrap' }))),
    ui.child(ui.text(facts.description, { tone: 'muted', overflow: 'wrap' })),
    ...facts.rows.length === 0 ? [] : [ui.child(ui.spacer()), ui.child(ui.fields(facts.rows))],
    ...markdown === undefined || markdown === '' ? [] : [ui.child(ui.spacer()), ui.child(ui.markdown(markdown))],
  ]), { id: DETAIL_ID, ...height === undefined ? { scrollbar: true } : { height, fit: true, scrollbar: false } })
}

/** The hidden keys of one tab: contextual to Discover, Installed, Updates, or read-only Loaded. */
function tabActions(tab: MarketplaceTab, keys: MarketplaceKeys, focusedRowId: string | undefined): MayflyUiNode {
  const row = focusedRowId === undefined ? tab.rows[0] : tab.rows.find(item => item.id === focusedRowId)
  const unavailable = row?.unavailable ?? {}
  const blocked = (id: string) => unavailable[id] === undefined ? {} : { disabled: true, disabledReason: unavailable[id]! }
  const items: MayflyActionItem[] = []
  if (tab.id === 'loaded') {
    items.push({ id: 'refresh', label: keys.refresh, semantic: 'refresh', hidden: true })
  } else if (tab.id === 'installed') {
    if (row !== undefined) {
      if (keys.toggleBundle !== undefined) items.push({ id: 'toggle-bundle', label: keys.toggleBundle, key: 'e', hidden: true, ...blocked('toggle-bundle') })
      if (keys.plugins !== undefined) items.push({ id: 'plugins', label: keys.plugins, key: 'p', hidden: true, ...blocked('plugins') })
      items.push({ id: 'update', label: keys.update, key: 'u', hidden: true, ...blocked('update') })
      if (keys.exemption !== undefined) {
        items.push({
          id: 'exemption', label: keys.exemption, key: 'v', hidden: true,
          ...keys.exemptionConfirm === undefined ? {} : { confirm: keys.exemptionConfirm },
          ...blocked('exemption'),
        })
      }
      items.push({ id: 'remove', label: keys.remove, semantic: 'delete', hidden: true, confirm: keys.removeConfirm, ...blocked('remove') })
      items.push({ id: 'group', label: keys.group, key: 'g', hidden: true })
    }
    if (tab.rows.some(item => item.unavailable?.update === undefined) && tab.count > 0) {
      items.push({ id: 'update-all', label: keys.updateAll, key: 'a', hidden: true, confirm: keys.updateAllConfirm })
    }
    items.push({ id: 'install-spec', label: keys.installSpec ?? keys.install, key: 'i', hidden: true })
    if (keys.sources !== undefined) items.push({ id: 'sources', label: keys.sources, key: 'm', hidden: true })
    items.push({ id: 'refresh', label: keys.refresh, semantic: 'refresh', hidden: true })
  } else if (tab.id === 'updates') {
    if (row !== undefined) {
      items.push({ id: 'update', label: keys.update, key: 'u', hidden: true, ...blocked('update') })
      items.push({ id: 'remove', label: keys.remove, semantic: 'delete', hidden: true, confirm: keys.removeConfirm, ...blocked('remove') })
      items.push({ id: 'group', label: keys.group, key: 'g', hidden: true })
    }
    if (tab.count > 0) items.push({ id: 'update-all', label: keys.updateAll, key: 'a', hidden: true, confirm: keys.updateAllConfirm })
    if (keys.sources !== undefined) items.push({ id: 'sources', label: keys.sources, key: 'm', hidden: true })
    items.push({ id: 'refresh', label: keys.refresh, semantic: 'refresh', hidden: true })
  } else {
    if (row !== undefined) {
      items.push({ id: 'install', label: keys.install, key: 'i', hidden: true, ...blocked('install') })
      items.push({ id: 'update', label: keys.update, key: 'u', hidden: true, ...blocked('update') })
      items.push({ id: 'remove', label: keys.remove, semantic: 'delete', hidden: true, confirm: keys.removeConfirm, ...blocked('remove') })
      items.push({ id: 'source', label: keys.source, key: 's', hidden: true, ...blocked('source') })
      if (keys.exemption !== undefined) {
        items.push({
          id: 'exemption', label: keys.exemption, key: 'v', hidden: true,
          ...keys.exemptionConfirm === undefined ? {} : { confirm: keys.exemptionConfirm },
          ...blocked('exemption'),
        })
      }
      items.push({ id: 'group', label: keys.group, key: 'g', hidden: true })
    }
    if (keys.sources !== undefined) items.push({ id: 'sources', label: keys.sources, key: 'm', hidden: true })
    items.push({ id: 'refresh', label: keys.refresh, semantic: 'refresh', hidden: true })
  }
  return ui.actions({ id: `plugin-keys-${tab.id}`, items })
}

function browserPage(options: {
  readonly controlId: string
  readonly role: 'browse' | 'choose'
  readonly acceptVerb: 'open' | 'choose'
  readonly rows: readonly MarketplaceRow[]
  readonly legend: readonly { readonly glyph: string, readonly tone: MayflyTone, readonly text: string }[]
  readonly emptyTitle: string
  readonly emptyDescription?: string | undefined
  readonly focus?: { readonly id: string, readonly rev: number } | undefined
  readonly detail?: PluginDetailFacts | undefined
  readonly noDetail: string
  readonly detailHeight?: number | undefined
  readonly narrow?: 'list' | 'detail' | undefined
  readonly actions: MayflyUiNode
}): MayflyUiNode {
  const { columns, icons } = detectColumns(options.rows)
  const list = ui.list({
    id: options.controlId, role: options.role, acceptVerb: options.acceptVerb,
    filterable: true, filterMode: 'slash', marker: 'selection', groupGap: true,
    selectedIds: [], autofocus: true,
    items: options.rows.map(row => rowItem(row, icons, columns)),
    ...options.focus === undefined ? {} : { focusItem: options.focus },
    empty: ui.empty({ title: options.emptyTitle, ...options.emptyDescription === undefined ? {} : { description: options.emptyDescription } }),
  })
  const legend: MayflyInlineSpan[] = options.legend.flatMap((entry, index): MayflyInlineSpan[] => [
    ...index === 0 ? [] : [{ text: '   ' }],
    { text: entry.glyph, tone: entry.tone }, { text: ` ${entry.text}`, tone: 'muted' },
  ])
  const listPane = ui.stack.column([
    ui.child(list, { grow: 1, minSize: 1 }),
    ...legend.length === 0 ? [] : [ui.child(ui.richText(legend, { overflow: 'truncate' }))],
  ])
  const detailPane = options.detail === undefined
    ? ui.stack.column([ui.child(ui.text(options.noDetail, { tone: 'muted' }), { grow: 1 })])
    : ui.stack.column([ui.child(PluginDetail(options.detail, options.detailHeight), { grow: 1, minSize: 1 })])
  return ui.stack.column([
    ui.child(browser({ list: listPane, detail: detailPane, narrow: options.narrow ?? 'list', listWidth: LIST_WIDTH, breakpoint: MARKET_BREAKPOINT }), { grow: 1, minSize: 4 }),
    ui.child(options.actions),
  ])
}

function tabPage(tab: MarketplaceTab, facts: MarketplaceFacts): MayflyUiNode {
  return browserPage({
    controlId: listId(tab.id),
    role: 'browse',
    acceptVerb: 'open',
    rows: tab.rows,
    legend: tab.legend,
    emptyTitle: tab.emptyTitle,
    emptyDescription: tab.emptyDescription,
    focus: tab.focus,
    detail: facts.detail,
    noDetail: facts.noDetail,
    detailHeight: facts.detailHeight,
    narrow: facts.narrow,
    actions: tabActions(tab, facts.keys, facts.focusedRowId),
  })
}

/**
 * The main tabbed marketplace surface (`Discover`, `Installed`, `Updates`, `Loaded`).
 */
export function PluginMarketplace(facts: MarketplaceFacts): MayflySurfaceNode {
  return panel({
    title: facts.title, subtitle: facts.subtitle, escapeLabel: facts.escapeLabel ?? 'close',
    body: tabs({
      tabs: {
        id: TABS_ID, activeId: facts.activeTab, hintLabel: 'tabs',
        items: facts.tabs.map(tab => ({
          id: tab.id, label: tab.attention === true ? `${tab.label} ${String(tab.count)}` : tab.label,
          ...tab.attention === true ? { attention: true } : { count: tab.count },
        })),
      },
      pages: Object.fromEntries(facts.tabs.map(tab => [tab.id, tabPage(tab, facts)])),
    }),
    ...facts.restartBanner === undefined ? {} : { footer: ui.richText([{ text: facts.restartBanner, tone: 'warning' }]) },
  })
}

/**
 * The `m` Manage Market Sources subpage (`Mayfly Market` + native DSH market indexes).
 */
export function PluginMarketplaceSources(facts: MarketplaceSourcesFacts): MayflySurfaceNode {
  const row = facts.focusedRowId === undefined ? facts.rows[0] : facts.rows.find(item => item.id === facts.focusedRowId)
  const unavailable = row?.unavailable ?? {}
  const blocked = (id: string) => unavailable[id] === undefined ? {} : { disabled: true, disabledReason: unavailable[id]! }
  const actions = ui.actions({
    id: 'plugin-sources-keys',
    items: [
      { id: 'edit-mayfly', label: facts.keys.editMayfly, key: 'e', hidden: true, ...blocked('edit-mayfly') },
      { id: 'reset-mayfly', label: facts.keys.resetMayfly, key: 'd', hidden: true, ...blocked('reset-mayfly') },
      { id: 'add-native', label: facts.keys.addNative, key: 'a', hidden: true, ...blocked('add-native') },
      ...row === undefined ? [] : [
        { id: 'remove-source', label: facts.keys.removeSource, semantic: 'delete' as const, hidden: true, confirm: facts.keys.removeConfirm, ...blocked('remove-source') },
      ],
      { id: 'refresh', label: facts.keys.refresh, semantic: 'refresh', hidden: true },
    ],
  })
  return panel({
    title: facts.title, subtitle: facts.subtitle, escapeLabel: 'back',
    body: browserPage({
      controlId: 'plugin-sources',
      role: 'browse',
      acceptVerb: 'open',
      rows: facts.rows,
      legend: [],
      emptyTitle: facts.emptyTitle,
      detail: facts.detail,
      noDetail: facts.noDetail,
      detailHeight: facts.detailHeight,
      narrow: facts.narrow,
      actions,
    }),
  })
}

/**
 * The `p` Bundle Child Plugins subpage (`setPluginEnabled` per child plugin).
 */
export function PluginMarketplaceChildPlugins(facts: MarketplaceChildPluginsFacts): MayflySurfaceNode {
  const row = facts.focusedRowId === undefined ? facts.rows[0] : facts.rows.find(item => item.id === facts.focusedRowId)
  const unavailable = row?.unavailable ?? {}
  const blocked = (id: string) => unavailable[id] === undefined ? {} : { disabled: true, disabledReason: unavailable[id]! }
  const actions = ui.actions({
    id: 'plugin-children-keys',
    items: [
      ...row === undefined ? [] : [
        { id: 'toggle-plugin', label: facts.keys.togglePlugin, key: 'e', hidden: true, ...blocked('toggle-plugin') },
      ],
      { id: 'refresh', label: facts.keys.refresh, semantic: 'refresh', hidden: true },
    ],
  })
  return panel({
    title: facts.title, subtitle: facts.subtitle, escapeLabel: 'back',
    body: browserPage({
      controlId: 'plugin-children',
      role: 'choose',
      acceptVerb: 'choose',
      rows: facts.rows,
      legend: [],
      emptyTitle: facts.emptyTitle,
      detail: facts.detail,
      noDetail: facts.noDetail,
      detailHeight: facts.detailHeight,
      narrow: facts.narrow,
      actions,
    }),
  })
}

/**
 * Single-field input form subpage (edit Mayfly URL, add native index URL, install bundle from spec).
 */
export function PluginMarketplaceForm(facts: MarketplaceFormFacts): MayflySurfaceNode {
  return panel({
    title: facts.title,
    ...facts.subtitle === undefined ? {} : { subtitle: facts.subtitle },
    escapeLabel: 'back',
    body: ui.stack.column([
      ...facts.note === undefined ? [] : [ui.child(ui.text(facts.note.text, { tone: facts.note.tone, overflow: 'wrap' }))],
      ui.child(ui.form({
        id: facts.formId,
        autofocus: true,
        enterSubmits: facts.submitActionId,
        fields: [{
          kind: 'input',
          id: facts.fieldId,
          label: facts.fieldLabel,
          value: facts.fieldValue,
          ...facts.placeholder === undefined ? {} : { placeholder: facts.placeholder },
          ...facts.help === undefined ? {} : { help: facts.help },
        }],
      })),
    ]),
    footer: ui.actions({
      id: `${facts.formId}-actions`,
      items: [{
        id: facts.submitActionId,
        label: facts.submitLabel,
        hidden: true,
        read: [{ pagePath: [], formId: facts.formId }],
      }],
    }),
  })
}

/**
 * Live install progress & bounded streaming stdout/stderr tail (`Esc` triggers `cancel-install`).
 */
export function PluginMarketplaceLiveInstall(facts: MarketplaceLiveInstallFacts): MayflySurfaceNode {
  const log = facts.logText?.trim()
  return panel({
    title: facts.title,
    ...facts.subtitle === undefined ? {} : { subtitle: facts.subtitle },
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ui.child(ui.loader({
        message: facts.phaseText,
        cancelActionId: 'cancel-install',
        cancelLabel: facts.cancelLabel,
      })),
      ...(facts.notes ?? []).map(note => ui.child(ui.text(note.text, { tone: note.tone, overflow: 'wrap' }))),
      ...log === undefined || log === '' ? [] : [
        ui.child(ui.scroll(ui.code(log), {
          id: 'plugin-install-log',
          ...facts.logHeight === undefined ? { scrollbar: true } : { height: facts.logHeight, fit: true, scrollbar: false },
        }), { grow: 1, minSize: 3 }),
      ],
    ]),
  })
}

/**
 * The marketplace while the initial catalog and bundle reads settle.
 */
export function PluginMarketplaceLoading(title: string, message: string): MayflySurfaceNode {
  return panel({ title, escapeLabel: 'close', body: ui.loader({ message }) })
}

/**
 * The marketplace when the native plugin manager is not mounted.
 */
export function PluginMarketplaceUnavailable(title: string, message: string): MayflySurfaceNode {
  return panel({ title, escapeLabel: 'close', body: ui.text(message, { tone: 'danger', overflow: 'wrap' }) })
}

/**
 * The marketplace when every configured catalog is unreachable and nothing is cached.
 */
export function PluginMarketplaceOffline(title: string, message: string, refresh: string, sources?: string): MayflySurfaceNode {
  return panel({
    title, escapeLabel: 'close',
    body: ui.stack.column([
      ui.text(message, { tone: 'danger', overflow: 'wrap' }),
      ui.actions({
        id: 'plugin-keys-offline',
        items: [
          ...sources === undefined ? [] : [{ id: 'sources', label: sources, key: 'm', hidden: true }],
          { id: 'refresh', label: refresh, semantic: 'refresh', hidden: true },
        ],
      }),
    ]),
  })
}
