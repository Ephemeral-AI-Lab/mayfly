/**
 * Translated facts for the unified `/plugin` overlay: Mayfly & native DSH market rows,
 * tabs, source badges, markdown detail docs, exemptions, child plugins, sources, and runtime inventory.
 *
 * @module @ephemeral-ai/mayfly/tests/interaction/plugin-market-facts
 */
import { describe, expect, it } from 'vitest'
import type { PluginEntryId } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type { BundleInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import type { MarketListingEntry } from '@deepseek-ai/dsh-plugin-market/types'
import type { MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import {
  categoryLabel,
  childPluginDetailFacts,
  childPluginRowFacts,
  describeEntry,
  detailFacts,
  groupModeLabel,
  inventoryDetailFacts,
  loadedTabFacts,
  rowFacts,
  rowSourceBadge,
  sourceDetailFacts,
  sourceLabel,
  sourceRowFacts,
  tabFacts,
  unavailableKeys,
  type FactsEnv,
} from '../../src/interaction/plugin-market/facts.ts'
import type { MarketRow, NativeMarketItem } from '../../src/interaction/plugin-market/model.ts'
import type { BundleChildPlugin, InventoryRow, MarketSourceRow } from '../../src/interaction/plugin-market/submodels.ts'
import type { MarketEntry } from '../../src/interaction/plugin-market/types.ts'

const t: MayflyTranslate = (key, values) => key.replace(/\{(\w+)\}/gu, (_match, name: string) => String(values?.[name] ?? `{${name}}`))
const env: FactsEnv = { t, locale: 'en' }

function entry(over: Partial<MarketEntry> = {}): MarketEntry {
  return {
    id: 'loop', source: 'official', displayName: 'Loop', description: 'Runs loops', author: { name: 'Dev' },
    category: 'tools', status: 'stable', surfaces: { server: {} },
    install: { rows: [{ name: 'dsh-loop', npm: { spec: 'dsh-loop' } }] },
    ...over,
  }
}

function bundle(name: string, over: Partial<BundleInfo> = {}): BundleInfo {
  return { name, official: false, availability: 'profile', enabled: true, installed: true, optional: false, removable: true, rows: [], overrides: [], ...over } as BundleInfo
}

function nativeItem(over: Partial<MarketListingEntry> = {}): NativeMarketItem {
  return {
    indexUrl: 'https://dsh.example/index.json',
    indexTitle: { en: 'DSH Hub', zh: 'DSH 市场' },
    categories: { coding: { title: { en: 'Coding', zh: '编程' } } },
    labels: {},
    listing: {
      name: '@dsh/coder',
      title: { en: 'DSH Coder', zh: '编码助手' },
      description: { en: 'Writes code', zh: '编写代码' },
      author: 'DeepSeek',
      homepage: 'https://dsh.example/coder',
      metadata: { category: 'coding', keywords: [], labels: ['featured'], sortKeys: {} },
      defaultVersion: '1.1.0',
      installation: { status: 'not-installed' },
      versions: [{
        version: '1.1.0',
        publishTimestamp: 1,
        source: { type: 'npm' },
        engines: { dsh: '^0.2.2' },
        install: { spec: '@dsh/coder@1.1.0' },
        compatibility: { compatible: true },
        update: false,
      }],
      ...over,
    },
  }
}

function row(over: Partial<MarketRow> = {}): MarketRow {
  return { id: 'row', state: 'available', installed: false, partial: false, ...over }
}

const bothSources = () => entry({
  install: { rows: [{ name: 'dsh-loop', npm: { spec: 'dsh-loop' }, github: { repo: 'o/r', ref: 'main' } }] },
})

describe('labels and source badges', () => {
  it('maps categories, sources, grouping modes, and localized descriptions', () => {
    for (const [key, label] of [['tools', 'Tools'], ['ui', 'UI'], ['provider', 'Providers'], ['workflow', 'Workflow'], ['testing', 'Testing'], ['integration', 'Integration']] as const) {
      expect(categoryLabel(t, key)).toBe(label)
    }
    expect(categoryLabel(t, 'unlisted')).toBe('Custom')
    expect(categoryLabel(t, 'weird')).toBe('Weird')
    expect(categoryLabel(t, '')).toBe('')
    expect(sourceLabel(t, 'official')).toBe('official')
    expect(sourceLabel(t, 'dsh')).toBe('dsh')
    expect(sourceLabel(t, 'community')).toBe('community')
    expect(groupModeLabel(t, 'category')).toBe('category')
    expect(groupModeLabel(t, 'source')).toBe('source')
    expect(groupModeLabel(t, 'none')).toBe('none')
    expect(describeEntry(entry({ description: 'English', descriptionZh: '中文' }), 'zh')).toBe('中文')
    expect(describeEntry(entry({ description: 'English' }), 'zh')).toBe('English')
    expect(rowFacts(env, row({ entry: entry(), version: '1.0.0' }), undefined).version).toBe('1.0.0')
    expect(rowSourceBadge(env, row({ entry: entry() }))).toBe('Mayfly · official')
    expect(rowSourceBadge(env, row({ nativeEntry: nativeItem() }))).toBe('DSH Hub')
    expect(rowSourceBadge(env, row())).toBeUndefined()
  })
})

describe('unavailableKeys', () => {
  it('computes availability for install, remove, update, source, toggle-bundle, plugins, and exemption', () => {
    expect(unavailableKeys(t, row({ bundle: bundle('@scope/extra', { readOnlyReason: 'unaddressable' }) }))).toMatchObject({
      install: 'Already installed in this profile',
      remove: 'Not installed in this profile',
      update: 'Not installed in this profile',
      source: 'Only one install source',
      'toggle-bundle': 'This bundle cannot be toggled',
      plugins: 'No child plugins declared by this bundle',
      exemption: 'No version incompatibility or exemption on this plugin',
    })

    const protectedRow = row({
      entry: bothSources(),
      state: 'installed',
      installed: true,
      removable: false,
      bundle: bundle('dsh-loop', { readOnlyReason: 'management-required' }),
    })
    expect(unavailableKeys(t, protectedRow, {
      childPluginsCount: 2,
      exemption: { kind: 'incompatible', packageVersion: 'dsh-loop@1.0.0', runtimeVersion: '0.2.2-rc.5', requirements: { dsh: '^0.1' } },
    })).toEqual({
      install: 'Already installed in this profile',
      remove: 'the plugin manager protects this bundle',
      update: 'Nothing to update',
      source: 'Only one install source',
      'toggle-bundle': 'the plugin manager protects this bundle',
    })

    const removed = entry({ status: 'removed', displayName: 'Gone', statusNote: 'moved away', install: { rows: [{ name: 'dsh-loop', npm: { spec: 'a' }, github: { repo: 'o/r', ref: 'main' } }] } })
    expect(unavailableKeys(t, row({ entry: removed, state: 'update', installed: true }))).toMatchObject({
      install: '"Gone" was removed from the marketplace: moved away',
      update: '"Gone" was removed from the marketplace: moved away',
    })

    const blockedNative = nativeItem({ name: '@deepseek-ai/dsh-acp' })
    expect(unavailableKeys(t, row({ nativeEntry: blockedNative })).install).toContain('automation-only ACP server')
  })
})

describe('rowFacts and tabFacts', () => {
  it('renders rows and builds discover, installed, and updates tabs with source headings', () => {
    const rows = [
      row({ id: 'i', entry: entry({ displayName: 'Installed' }), state: 'installed', installed: true }),
      row({ id: 'u', entry: entry({ displayName: 'Update', source: 'dsh' }), state: 'update', installed: true, version: '1.0.0', updateVersion: '2.0.0' }),
      row({ id: 'n', nativeEntry: nativeItem(), state: 'available', incompatible: true }),
      row({ id: 'x', bundle: bundle('extra'), state: 'unlisted', installed: true }),
    ]
    const discover = tabFacts(env, rows, 'discover', 'source', { id: 'i', rev: 1 })
    expect(discover).toMatchObject({ id: 'discover', label: 'Discover', count: 3, focus: { id: 'i', rev: 1 } })
    expect(discover.rows.find(item => item.id === 'n')).toMatchObject({ glyph: '!', glyphTone: 'warning', source: 'DSH Hub', group: 'DSH Hub · 1' })
    expect(discover.rows.find(item => item.id === 'i')?.group).toBe('Mayfly · official · 1')

    const byCat = tabFacts(env, [row({ id: 'n', nativeEntry: nativeItem(), state: 'available' })], 'discover', 'category', undefined)
    expect(byCat.rows[0]?.group).toBe('Coding · 1')

    const installed = tabFacts(env, rows, 'installed', 'category', undefined)
    expect(installed.emptyDescription).toBe('Switch to Discover with [ to add one.')
    expect(installed.count).toBe(3)

    const updates = tabFacts(env, rows, 'updates', 'none', undefined)
    expect(updates).toMatchObject({ id: 'updates', label: 'Updates', count: 1, attention: true })
  })
})

describe('detailFacts across Mayfly, native market, and unlisted rows', () => {
  const sampleChild: BundleChildPlugin = {
    id: 'c1', rowId: 'r1', moduleName: 'dsh-loop', title: 'Loop Main', enabled: true, fiberPhase: 'active', editable: true,
  }

  it('renders Mayfly entry details with markdown, child plugins, exemptions, and warnings', () => {
    const detail = detailFacts(env, row({
      entry: entry({
        displayName: 'Loop', category: 'tools', license: 'MIT',
        surfaces: { tui: { contributions: [] }, web: { clientModule: true }, server: {} },
        provides: { tools: ['run'], commands: ['loop'] },
        capabilities: ['shell'],
        engines: { node: '>=22', dsh: '*', mayfly: '^1' },
        links: { repo: 'https://example.test/loop' },
        install: { rows: [{ name: 'dsh-loop', npm: { spec: 'dsh-loop' }, github: { repo: 'o/r', ref: 'main' } }] },
      }),
      bundle: bundle('dsh-loop', { version: '1.0.0', enabled: false }),
      state: 'installed', installed: true,
    }), 'github', {
      markdown: '# Loop Readme',
      loadingDoc: true,
      childPlugins: [sampleChild, { ...sampleChild, id: 'c2', enabled: false, fiberPhase: null }, { ...sampleChild, id: 'c3', fiberPhase: 'failed' }],
      exemptions: { 'dsh-loop@1.0.0': ['0.2.2-rc.5'] },
      exemptionWarnings: ['Corrupt record ignored'],
    })
    expect(detail.title).toBe('Loop')
    expect(detail.markdown).toBe('# Loop Readme')
    expect(detail.tagline[0]).toEqual({ text: '✓ Disabled', tone: 'success' })
    expect(detail.notes.map(item => item.text)).toContain('Loading documentation...')
    expect(detail.notes.map(item => item.text)).toContain('Corrupt record ignored')
    expect(detail.rows.map(item => item.label)).toContain('Child plugins')
    expect(detail.rows.map(item => item.label)).toContain('Exemption')

    for (const st of ['repair', 'deprecated', 'removed'] as const) {
      const d = detailFacts(env, row({ entry: entry({ status: st === 'repair' ? 'stable' : st, statusNote: 'note', surfaces: { web: { clientModule: true } } }), state: st }), undefined)
      expect(d.tagline.length).toBeGreaterThan(0)
    }
    const acpDetail = detailFacts(env, row({ entry: entry({ install: { rows: [{ name: '@deepseek-ai/dsh-acp', npm: { spec: 'acp' } }] } }) }), undefined)
    expect(acpDetail.notes[0]?.text).toContain('automation-only ACP')
  })

  it('renders native market entry details and unlisted bundle details', () => {
    const blockedNative = nativeItem({ name: '@deepseek-ai/dsh-acp', metadata: { keywords: [], labels: [], sortKeys: {} }, repository: { url: 'https://git.example/acp' } })
    const blockedDetail = detailFacts(env, row({ nativeEntry: blockedNative, state: 'available' }), undefined)
    expect(blockedDetail.notes[0]?.text).toContain('automation-only ACP')
    expect(blockedDetail.tagline[0]?.text).toBe('Plugin')
    const incompatNative = nativeItem({
      versions: [{
        version: '1.1.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '^9.0.0' },
        install: { spec: '@dsh/coder@1.1.0' },
        compatibility: { compatible: false, runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '^9.0.0' }, exempted: false },
        update: false,
      }],
    })
    const natDetail = detailFacts({ t, locale: 'zh' }, row({ nativeEntry: incompatNative, state: 'available' }), undefined, {
      markdown: '## 详情文档',
      loadingDoc: true,
      childPlugins: [sampleChild],
    })
    expect(natDetail.title).toBe('编码助手')
    expect(natDetail.description).toBe('编写代码')
    expect(natDetail.markdown).toBe('## 详情文档')
    expect(natDetail.notes.some(n => n.text.includes('Incompatible with DSH'))).toBe(true)
    expect(natDetail.rows.map(item => item.label)).toEqual(['Source', 'Package', 'Engines', 'Labels', 'Child plugins', 'Author', 'Links'])

    const unlistedDetail = detailFacts(env, row({ bundle: bundle('extra', { source: 'file:/tmp/extra' }), state: 'unlisted', installed: true }), undefined, {
      markdown: '# Local',
      loadingDoc: true,
      childPlugins: [sampleChild],
    })
    expect(unlistedDetail.title).toBe('extra')
    expect(unlistedDetail.markdown).toBe('# Local')
    expect(unlistedDetail.rows.map(item => item.label)).toEqual(['Package', 'Status', 'Child plugins'])
  })
})

describe('inventory, sources, and child plugin facts', () => {
  it('builds loadedTabFacts and inventoryDetailFacts for runtime entries and presets', () => {
    const invRows: InventoryRow[] = [
      { id: 'e1', name: 'Active Mod', moduleName: '@m/a', entryId: 'e1' as PluginEntryId, scope: 'host', enabled: true, fiberPhase: 'active', metaError: 'icon err', searchText: 'a' },
      { id: 'e2', name: 'Cond Mod', moduleName: '@m/c', entryId: 'p1', scope: 'preset', presetId: 'coder', presetName: 'Coder', presetIsDefault: true, enabled: 'conditional', condition: '!ctx.x', fiberPhase: null, searchText: 'c' },
      { id: 'e3', name: 'Failed Mod', moduleName: '@m/f', entryId: null, scope: 'host', enabled: true, fiberPhase: 'failed', diagnostic: 'crash', searchText: 'f' },
      { id: 'e4', name: 'Disabled Mod', moduleName: '@m/d', entryId: null, scope: 'host', enabled: false, fiberPhase: null, searchText: 'd' },
      { id: 'e5', name: 'Loading Mod', moduleName: '@m/l', entryId: null, scope: 'host', enabled: true, fiberPhase: 'loading', searchText: 'l' },
      { id: 'e6', name: 'Idle Mod', moduleName: '@m/i', entryId: null, scope: 'host', enabled: true, fiberPhase: null, searchText: 'i' },
    ]
    const tab = loadedTabFacts(env, invRows, undefined)
    expect(tab.count).toBe(6)
    expect(tab.legend.map(item => item.glyph)).toEqual(['✓', '◐', '✗', '○'])

    expect(inventoryDetailFacts(env, invRows[0]!, false).notes.map(n => n.text)).toContain('Host composition is read-only')
    expect(inventoryDetailFacts(env, invRows[1]!, true).rows.map(r => r.label)).toContain('Condition')
    expect(inventoryDetailFacts(env, invRows[2]!, true).notes[0]?.tone).toBe('danger')
    expect(inventoryDetailFacts(env, invRows[3]!).tagline[2]?.text).toBe('Disabled')
    expect(inventoryDetailFacts(env, invRows[5]!).tagline[2]?.text).toBe('Idle')
  })

  it('builds sourceRowFacts, sourceDetailFacts, childPluginRowFacts, and childPluginDetailFacts', () => {
    const mayflySrc: MarketSourceRow = { id: 'source:mayfly', kind: 'mayfly', title: 'Mayfly Market', url: 'https://m.test', isDefaultMayfly: true, status: 'ready', pluginCount: 5 }
    const staleSrc: MarketSourceRow = { id: 'source:mayfly', kind: 'mayfly', title: 'Mayfly Market', url: 'https://c.test', isDefaultMayfly: false, status: 'stale', pluginCount: 2, error: 'cached' }
    const failedNative: MarketSourceRow = { id: 'source:native:1', kind: 'native', title: 'Nat', url: 'https://n.test', isDefaultMayfly: false, status: 'failed', error: '404' }
    const idleNative: MarketSourceRow = { id: 'source:native:2', kind: 'native', title: 'IdleNat', url: 'https://i.test', isDefaultMayfly: false, status: 'idle' }

    expect(sourceRowFacts(env, mayflySrc, false, 1, 0).unavailable).toHaveProperty('add-native')
    expect(sourceRowFacts(env, staleSrc, true, 1, 2).version).toBe('cached · 2')
    expect(sourceRowFacts(env, failedNative, false, 1, 1).unavailable).toHaveProperty('remove-source')
    expect(sourceRowFacts(env, idleNative, true, 1, 1).glyph).toBe('○')

    expect(sourceDetailFacts(env, mayflySrc, false).notes).toHaveLength(1)
    expect(sourceDetailFacts(env, staleSrc, true).notes[0]?.tone).toBe('warning')
    expect(sourceDetailFacts(env, failedNative, true).notes[0]?.tone).toBe('danger')

    const editableChild: BundleChildPlugin = { id: 'c1', rowId: 'r1', moduleName: 'm1', title: 'Child 1', entryId: 'e1' as PluginEntryId, enabled: true, fiberPhase: 'active', editable: true }
    const protectedChild: BundleChildPlugin = { id: 'c2', rowId: 'r2', moduleName: 'm2', title: 'Child 2', enabled: false, fiberPhase: null, readOnlyReason: 'management-required', editable: false }
    const failedChild: BundleChildPlugin = { id: 'c3', rowId: 'r3', moduleName: 'm3', title: 'Child 3', enabled: true, fiberPhase: 'failed', diagnostic: 'broken', editable: false }
    expect(childPluginRowFacts(env, editableChild).unavailable).toEqual({})
    expect(childPluginRowFacts(env, protectedChild).unavailable?.['toggle-plugin']).toContain('protects this bundle')
    expect(childPluginRowFacts(env, failedChild).glyph).toBe('✗')
    expect(childPluginDetailFacts(env, failedChild).notes[0]?.text).toBe('broken')
    expect(childPluginDetailFacts(env, editableChild).rows.map(r => r.label)).toEqual(['Module', 'Entry ID'])
  })
})
