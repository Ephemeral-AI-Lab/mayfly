/**
 * Component tests for the unified `/plugin` surfaces: main tabs (`discover`,
 * `installed`, `updates`, `loaded`), `PluginDetail` markdown, `Sources`,
 * `ChildPlugins`, single-field forms, live install log & cancel, and placeholders.
 */

import { describe, expect, it } from 'vitest'
import {
  PluginDetail,
  PluginMarketplace,
  PluginMarketplaceChildPlugins,
  PluginMarketplaceForm,
  PluginMarketplaceLiveInstall,
  PluginMarketplaceLoading,
  PluginMarketplaceOffline,
  PluginMarketplaceSources,
  PluginMarketplaceUnavailable,
  type MarketplaceFacts,
  type MarketplaceKeys,
  type MarketplaceRow,
  type MarketplaceTab,
  type PluginDetailFacts,
} from '../../src/components/marketplace.ts'

const KEYS: MarketplaceKeys = {
  install: 'install',
  installSpec: 'install spec',
  update: 'update',
  remove: 'remove',
  source: 'source',
  toggleBundle: 'enable/disable',
  plugins: 'child plugins',
  exemption: 'version exemption',
  sources: 'sources',
  group: 'group: category',
  refresh: 'refresh',
  updateAll: 'update all',
  removeConfirm: { title: 'Remove the selected plugin?', detail: 'It applies after restart.', confirmLabel: 'Remove', tone: 'danger' },
  updateAllConfirm: { title: 'Update every plugin?', detail: 'It applies after restart.', confirmLabel: 'Update' },
  exemptionConfirm: { title: 'Grant exemption?', detail: 'Risk of crash.', confirmLabel: 'Exempt', tone: 'danger' },
}

function row(id: string, overrides: Partial<MarketplaceRow> = {}): MarketplaceRow {
  return { id, name: id, glyph: '', glyphTone: 'muted', searchText: id, ...overrides }
}

function tab(id: string, rows: readonly MarketplaceRow[], overrides: Partial<MarketplaceTab> = {}): MarketplaceTab {
  return { id, label: id, count: rows.length, rows, legend: [], emptyTitle: `No ${id} plugins`, ...overrides }
}

function facts(tabs: readonly MarketplaceTab[], overrides: Partial<MarketplaceFacts> = {}): MarketplaceFacts {
  return { title: 'Plugin marketplace', subtitle: '1 entry', tabs, activeTab: tabs[0]!.id, noDetail: 'No plugin selected', keys: KEYS, ...overrides }
}

function detail(rows: PluginDetailFacts['rows'] = [], markdown?: string): PluginDetailFacts {
  return {
    title: 'Loop', tagline: [{ text: 'official · Tools' }], notes: [{ text: 'Needs a restart', tone: 'warning' }],
    description: 'Recurring prompts and alarms.', ...(markdown === undefined ? {} : { markdown }), rows,
  }
}

describe('PluginMarketplace', () => {
  it('lays out wide, grouped, dimmed, and unavailable rows across discover, installed, updates, and loaded tabs', () => {
    const wide = '\u1100\u2e80\uac00\uf900\ufe30\uff00\uffe0a'
    const tabs = [
      tab('discover', [
        row('loop', {
          name: 'Loop', glyph: '✓', glyphTone: 'success', group: 'Tools · 2', source: wide, version: '版本一',
          surfaces: [{ letter: 'T', label: 'TUI', on: true }, { letter: 'W', label: 'WEB', on: false }],
          dim: true, unavailable: { install: 'needs a source' },
        }),
        row('plain', { name: 'Plain', glyph: '', source: undefined, version: undefined, dim: false, unavailable: {} }),
      ], {
        attention: true, legend: [{ glyph: '✓', tone: 'success', text: 'installed' }, { glyph: '↑', tone: 'warning', text: 'update' }],
        emptyDescription: 'Nothing here yet', focus: { id: 'loop', rev: 2 },
      }),
      tab('installed', [
        row('inst', { name: 'InstalledOne', glyph: '✓', glyphTone: 'success', unavailable: {} }),
      ]),
      tab('updates', [
        row('up', { name: 'Updatable', glyph: '↑', glyphTone: 'warning' }),
      ]),
      tab('loaded', [
        row('runtime', { name: 'RuntimeEntry', glyph: '✓', glyphTone: 'success', source: 'host', version: 'active' }),
      ]),
    ]
    const surface = PluginMarketplace(facts(tabs, {
      subtitle: 'index updated 2h ago · 2 entries',
      detail: detail([{ label: 'Source', value: [{ text: 'official' }] }], '# Readme\n\nFull docs.'),
      restartBanner: '↻ 1 change applies after you restart Mayfly and start a new session',
    }))
    const json = JSON.stringify(surface)
    expect(json).toContain('Plugin marketplace')
    expect(json).toContain('Loop')
    expect(json).toContain('InstalledOne')
    expect(json).toContain('RuntimeEntry')
    expect(json).toContain('Full docs.')
    expect(json).toContain('needs a source')
    expect(json).toContain('1 change applies')
    expect(json).toContain('install-spec')
    expect(json).toContain('toggle-bundle')
    expect(json).not.toContain('No plugin selected')
  })

  it('drops optional keys and columns when absent or on empty tabs', () => {
    const minimalKeys: MarketplaceKeys = {
      install: 'install', update: 'update', remove: 'remove', source: 'source',
      group: 'group: category', refresh: 'refresh', updateAll: 'update all',
      removeConfirm: KEYS.removeConfirm, updateAllConfirm: KEYS.updateAllConfirm,
    }
    const emptyTabs = [
      tab('discover', [], { emptyTitle: 'No plugins found', emptyDescription: 'Try another filter' }),
      tab('installed', []),
      tab('updates', []),
      tab('loaded', []),
    ]
    expect(JSON.stringify(PluginMarketplace(facts(emptyTabs, { keys: minimalKeys })))).toContain('No plugins found')

    const bare = tab('installed', [
      row('loop', { name: 'Loop', surfaces: undefined, unavailable: { update: 'up to date' } }),
    ])
    const surface = PluginMarketplace(facts([bare], { detail: undefined, keys: minimalKeys, focusedRowId: 'loop', narrow: 'detail', escapeLabel: 'back' }))
    const json = JSON.stringify(surface)
    expect(json).toContain('No plugin selected')
    expect(json).toContain('Loop')
    expect(json).not.toContain('official')
  })

  it('renders PluginDetail with and without fields, markdown, and title', () => {
    const empty = JSON.stringify(PluginDetail(detail([])))
    const filled = JSON.stringify(PluginDetail(detail([{ label: 'Source', value: [{ text: 'official' }] }], '  # Doc  ')))
    expect(empty).toContain('Recurring prompts and alarms.')
    expect(empty).not.toContain('"fields"')
    expect(empty).not.toContain('"markdown"')
    expect(filled).toContain('"fields"')
    expect(filled).toContain('"markdown"')
    expect(JSON.stringify(PluginDetail(detail([], '   '), 10, false))).not.toContain('"Loop","styles":["strong"]')
  })
})

describe('subpages and live install surfaces', () => {
  it('renders Manage Sources subpage with and without rows and detail', () => {
    const populated = PluginMarketplaceSources({
      title: 'Manage market sources',
      subtitle: '2 entries',
      rows: [row('source:mayfly', { name: 'Mayfly Market', glyph: '✓', glyphTone: 'success', unavailable: { 'remove-source': 'protected' } })],
      detail: detail(),
      noDetail: 'No source selected',
      emptyTitle: 'No market sources',
      focusedRowId: 'source:mayfly',
      keys: {
        editMayfly: 'edit Mayfly URL',
        resetMayfly: 'reset default',
        addNative: 'add native index',
        removeSource: 'remove source',
        refresh: 'refresh',
        removeConfirm: { title: 'Remove source?', tone: 'danger' },
      },
    })
    expect(JSON.stringify(populated)).toContain('Manage market sources')
    expect(JSON.stringify(populated)).toContain('edit-mayfly')
    expect(JSON.stringify(populated)).toContain('remove-source')

    const empty = PluginMarketplaceSources({
      title: 'Manage market sources',
      subtitle: '0 entries',
      rows: [],
      noDetail: 'No source selected',
      emptyTitle: 'No market sources',
      keys: {
        editMayfly: 'edit Mayfly URL',
        resetMayfly: 'reset default',
        addNative: 'add native index',
        removeSource: 'remove source',
        refresh: 'refresh',
        removeConfirm: { title: 'Remove source?' },
      },
    })
    expect(JSON.stringify(empty)).toContain('No source selected')
  })

  it('renders Child Plugins subpage, single-field Form subpage, and Live Install view', () => {
    const children = PluginMarketplaceChildPlugins({
      title: 'Child plugins · @scope/alpha',
      subtitle: '1 entry',
      rows: [row('entry-1', { name: 'Alpha Main', glyph: '✓', glyphTone: 'success', unavailable: { 'toggle-plugin': 'read-only' } })],
      detail: detail(),
      noDetail: 'No child selected',
      emptyTitle: 'No child plugins',
      focusedRowId: 'entry-1',
      keys: { togglePlugin: 'toggle enabled', refresh: 'refresh' },
    })
    expect(JSON.stringify(children)).toContain('toggle-plugin')

    const emptyChildren = PluginMarketplaceChildPlugins({
      title: 'Child plugins',
      subtitle: '0 entries',
      rows: [],
      noDetail: 'No child selected',
      emptyTitle: 'No child plugins',
      keys: { togglePlugin: 'toggle enabled', refresh: 'refresh' },
    })
    expect(JSON.stringify(emptyChildren)).toContain('No child selected')

    const form = PluginMarketplaceForm({
      title: 'Add native DSH market index',
      subtitle: 'Format 1',
      note: { text: 'HTTP(S) required', tone: 'muted' },
      formId: 'native-form',
      fieldId: 'url',
      fieldLabel: 'Native index URL',
      fieldValue: 'https://example.com/index.json',
      placeholder: 'https://...',
      help: 'Enter URL',
      submitActionId: 'submit-add-native',
      submitLabel: 'Add',
    })
    expect(JSON.stringify(form)).toContain('submit-add-native')
    expect(JSON.stringify(PluginMarketplaceForm({
      title: 'Bare form', formId: 'bare', fieldId: 'spec', fieldLabel: 'Spec', fieldValue: '', submitActionId: 'go', submitLabel: 'Go',
    }))).toContain('Bare form')

    const liveWithLog = PluginMarketplaceLiveInstall({
      title: 'Plugin marketplace',
      subtitle: '@scope/alpha@2.0.0',
      phaseText: 'Installing Alpha...',
      cancelLabel: 'Cancel',
      notes: [{ text: 'Registry attempt 1/2', tone: 'muted' }],
      logText: 'Resolving packages...\nDownloaded @scope/alpha@2.0.0',
      logHeight: 12,
    })
    expect(JSON.stringify(liveWithLog)).toContain('cancel-install')
    expect(JSON.stringify(liveWithLog)).toContain('Downloaded @scope/alpha@2.0.0')

    const liveNoLog = PluginMarketplaceLiveInstall({
      title: 'Plugin marketplace',
      phaseText: 'Applying...',
      cancelLabel: 'Cancel',
      logText: '   ',
    })
    expect(JSON.stringify(liveNoLog)).not.toContain('plugin-install-log')
  })
})

describe('marketplace placeholders', () => {
  it('renders the loader, the unavailable manager, and the offline catalog states', () => {
    expect(JSON.stringify(PluginMarketplaceLoading('Plugin marketplace', 'loading catalog...'))).toContain('loading catalog...')
    const unavailable = JSON.stringify(PluginMarketplaceUnavailable('Plugin marketplace', 'plugin manager is unavailable'))
    expect(unavailable).toContain('plugin manager is unavailable')
    const offline = JSON.stringify(PluginMarketplaceOffline('Plugin marketplace', 'marketplace is offline', 'refresh', 'sources'))
    expect(offline).toContain('marketplace is offline')
    expect(offline).toContain('"refresh"')
    expect(offline).toContain('"sources"')
    expect(JSON.stringify(PluginMarketplaceOffline('Plugin marketplace', 'offline', 'refresh'))).not.toContain('"sources"')
  })
})
