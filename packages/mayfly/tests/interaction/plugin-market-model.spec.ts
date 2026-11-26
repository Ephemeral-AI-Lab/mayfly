/**
 * The unified marketplace's read-only facts and submodels: install state, native DSH market merge,
 * rows, tabs, grouping, filter text, runtime inventory, child plugins, exemptions, sources, and install logs.
 *
 * @module @ephemeral-ai/mayfly/tests/interaction/plugin-market-model
 */
import { describe, expect, it } from 'vitest'
import type { PluginEntryId, PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type { BundleInfo, PluginInfo } from '@deepseek-ai/dsh-plugin-manager/types'
import type { MarketListingEntry } from '@deepseek-ai/dsh-plugin-market/types'
import {
  buildRows,
  currentProfileInstallBlock,
  declaredEngines,
  defaultInstallSource,
  entryInstallStates,
  entrySupportsSource,
  findNativeTargetVersion,
  groupKey,
  groupRows,
  indexSourceTitle,
  inTab,
  isMayflyProductPackage,
  MARKET_TABS,
  marketEntryInstallBlock,
  MAYFLY_PACKAGE,
  nativeEntryInstallBlock,
  newerVersion,
  packageInstallBlock,
  resolveLocalizedText,
  rowName,
  rowSearchText,
  rowSpec,
  surfaceFlags,
  tabRows,
  UNLISTED_GROUP,
  usefulInTui,
  usefulOnWeb,
  type MarketRow,
  type NativeMarketSource,
} from '../../src/interaction/plugin-market/model.ts'
import {
  appendInstallLogChunk,
  buildBundleChildPlugins,
  buildInventoryRows,
  buildSourceRows,
  resolveBundleExemption,
} from '../../src/interaction/plugin-market/submodels.ts'
import type { MarketEntry, MarketInstallRow } from '../../src/interaction/plugin-market/types.ts'

function entry(over: Partial<MarketEntry> = {}): MarketEntry {
  return {
    id: 'loop', source: 'official', displayName: 'Loop', description: 'Runs loops', author: { name: 'Dev' },
    category: 'tools', status: 'stable', surfaces: { server: {} },
    install: { rows: [{ name: 'dsh-loop', npm: { spec: 'dsh-loop' } }] },
    ...over,
  }
}

function installRow(over: Partial<MarketInstallRow> & { readonly name: string }): MarketInstallRow {
  return over
}

function bundle(name: string, over: Partial<BundleInfo> = {}): BundleInfo {
  return {
    name, official: false, availability: 'profile', enabled: true, installed: true,
    optional: false, removable: true, rows: [], overrides: [], ...over,
  } as BundleInfo
}

function nativeListing(name: string, over: Partial<MarketListingEntry> = {}): MarketListingEntry {
  return {
    name,
    title: { en: `Title ${name}`, zh: `标题 ${name}` },
    description: { en: `Desc ${name}`, zh: `描述 ${name}` },
    author: 'NativeDev',
    metadata: { category: 'tools', keywords: ['kw'], labels: ['verified'], sortKeys: {} },
    defaultVersion: '1.2.0',
    installation: { status: 'not-installed' },
    versions: [{
      version: '1.2.0',
      publishTimestamp: 1_700_000_000_000,
      source: { type: 'npm' },
      engines: { dsh: '^0.2.2' },
      install: { spec: `${name}@1.2.0` },
      compatibility: { compatible: true },
      update: false,
    }],
    ...over,
  }
}

function row(over: Partial<MarketRow> = {}): MarketRow {
  return { id: 'row', state: 'available', installed: false, partial: false, ...over }
}

describe('rowSpec, localized helpers, and install sources', () => {
  it('resolves localized text and index source titles cleanly', () => {
    expect(resolveLocalizedText(undefined, 'en')).toBeUndefined()
    expect(resolveLocalizedText('Plain', 'zh')).toBe('Plain')
    expect(resolveLocalizedText({ en: 'English', zh: '中文' }, 'zh')).toBe('中文')
    expect(resolveLocalizedText({ en: 'English', 'zh-CN': '简体' }, 'zh')).toBe('简体')
    expect(resolveLocalizedText({ en: 'English' }, 'zh')).toBe('English')
    expect(resolveLocalizedText({ en: 'English' }, 'en')).toBe('English')
    expect(indexSourceTitle('https://market.example.com/index.json', { en: 'My Market' }, 'en')).toBe('My Market')
    expect(indexSourceTitle('https://market.example.com/index.json', '   ', 'en')).toBe('market.example.com')
    expect(indexSourceTitle('not a url', undefined, 'en')).toBe('not a url')
  })

  it('composes npm and GitHub specs, with an optional monorepo path', () => {
    expect(rowSpec(installRow({ name: 'a', npm: { spec: 'a@1' } }), 'npm')).toBe('a@1')
    expect(rowSpec(installRow({ name: 'a' }), 'npm')).toBeUndefined()
    expect(rowSpec(installRow({ name: 'a', github: { repo: 'o/r', ref: 'main' } }), 'github')).toBe('github:o/r#main')
    expect(rowSpec(installRow({ name: 'a', github: { repo: 'o/r', ref: 'v1', subdir: 'packages/a' } }), 'github')).toBe('github:o/r#v1&path:packages/a')
    expect(rowSpec(installRow({ name: 'a' }), 'github')).toBeUndefined()
  })

  it('requires every row to support a source and prefers npm first', () => {
    expect(entrySupportsSource(entry({ install: { rows: [] } }), 'npm')).toBe(false)
    expect(entrySupportsSource(entry(), 'npm')).toBe(true)
    expect(entrySupportsSource(entry(), 'github')).toBe(false)
    const mixed = entry({ install: { rows: [{ name: 'a', npm: { spec: 'a' } }, { name: 'b', github: { repo: 'o/r', ref: 'main' } }] } })
    expect(entrySupportsSource(mixed, 'npm')).toBe(false)
    expect(entrySupportsSource(mixed, 'github')).toBe(false)
    const both = entry({ install: { rows: [{ name: 'a', npm: { spec: 'a' }, github: { repo: 'o/r', ref: 'main' } }] } })
    expect(defaultInstallSource(both)).toBe('npm')
    const github = entry({ install: { rows: [{ name: 'a', github: { repo: 'o/r', ref: 'main' } }] } })
    expect(defaultInstallSource(github)).toBe('github')
    expect(defaultInstallSource(entry({ install: { rows: [] } }))).toBeUndefined()
  })
})

describe('install blocks and native target versions', () => {
  it('explains ACP, product packages, removed entries, and empty native version lists', () => {
    expect(packageInstallBlock('@deepseek-ai/dsh-acp')).toContain('automation-only ACP server')
    expect(packageInstallBlock(MAYFLY_PACKAGE)).toBe('Manage Mayfly packages with /update')
    expect(packageInstallBlock('@scope/ok')).toBeUndefined()
    const acp = entry({ install: { rows: [{ name: '@deepseek-ai/dsh-acp', npm: { spec: 'acp' } }] } })
    expect(currentProfileInstallBlock(acp)).toContain('automation-only ACP server')
    expect(currentProfileInstallBlock(entry())).toBeUndefined()
    expect(marketEntryInstallBlock(entry({ status: 'removed', displayName: 'Gone' }))).toBe('"Gone" was removed from the marketplace')
    expect(marketEntryInstallBlock(entry({ status: 'removed', displayName: 'Gone', statusNote: 'moved away' }))).toBe('"Gone" was removed from the marketplace: moved away')

    expect(findNativeTargetVersion(nativeListing('pkg', { defaultVersion: '9.9.9' }))?.version).toBe('1.2.0')
    const withoutDefault = (({ defaultVersion: _omitted, ...rest }) => rest)(nativeListing('pkg'))
    expect(findNativeTargetVersion(withoutDefault)?.version).toBe('1.2.0')
    expect(nativeEntryInstallBlock(nativeListing('@deepseek-ai/dsh-acp'))).toContain('automation-only ACP')
    expect(nativeEntryInstallBlock({ ...withoutDefault, versions: [] })).toContain('no installable version')
    expect(nativeEntryInstallBlock(nativeListing('pkg'))).toBeUndefined()
  })
})

describe('newerVersion and entryInstallStates', () => {
  it('compares valid catalog and on-demand versions against the installed one', () => {
    const npmEntry = entry({ npm: { 'dsh-loop': { latestVersion: '2.0.0' } } })
    expect(newerVersion(installRow({ name: 'dsh-loop' }), bundle('dsh-loop', { version: '1.0.0' }), npmEntry)).toBe('2.0.0')
    expect(newerVersion(installRow({ name: 'dsh-loop' }), bundle('dsh-loop', { version: '2.0.0' }), npmEntry)).toBeUndefined()
    expect(newerVersion(installRow({ name: 'dsh-loop' }), bundle('dsh-loop', { version: '1.0.0' }), entry({ npm: { 'dsh-loop': { latestVersion: null } } }))).toBeUndefined()
    const target = bundle('dsh-loop', { version: '1.0.0', installTarget: { spec: 'dsh-loop', version: '4.0.0' } })
    expect(newerVersion(installRow({ name: 'dsh-loop' }), target, entry())).toBe('4.0.0')
    expect(newerVersion(installRow({ name: 'dsh-loop' }), undefined, entry())).toBeUndefined()
    expect(newerVersion(installRow({ name: 'dsh-loop' }), bundle('dsh-loop', { version: 'banana' }), npmEntry)).toBeUndefined()
  })

  it('matches every row package and merges enablement, removal, and partial state', () => {
    expect(entryInstallStates([entry()], [])).toEqual({
      loop: { installed: false, version: undefined, updateAvailable: false, updateVersion: undefined, enabled: undefined, removable: false },
    })
    const multi = entry({ install: { rows: [{ name: 'a', npm: { spec: 'a' } }, { name: 'b', npm: { spec: 'b' } }] }, npm: { b: { latestVersion: '2.0.0' } } })
    expect(entryInstallStates([multi], [bundle('a', { version: '1.0.0' }), bundle('b', { version: '1.2.0', enabled: false, removable: false })]).loop)
      .toEqual({ installed: true, version: '1.0.0', updateAvailable: true, updateVersion: '2.0.0', enabled: false, removable: false })
    expect(entryInstallStates([multi], [bundle('a', { enabled: false, removable: true })]).loop)
      .toMatchObject({ installed: false, removable: true })
  })
})

describe('buildRows (Mayfly + Native DSH Market + Unlisted)', () => {
  it('merges Mayfly entries, native DSH market listings, and unlisted bundles without duplicating claimed packages', () => {
    const sourceA: NativeMarketSource = {
      url: 'https://dsh.example/market.json',
      status: 'ready',
      title: { en: 'Official DSH', zh: '官方 DSH' },
      entries: [
        nativeListing('dsh-loop'), // overlaps Mayfly `loop` -> enriches `loop` instead of duplicating!
        nativeListing('@native/avail'),
        nativeListing('@native/up', { installation: { status: 'update-available', installedVersion: '1.0.0' } }),
        nativeListing('@native/incompat', {
          versions: [{
            version: '1.2.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '^9.0.0' },
            install: { spec: '@native/incompat@1.2.0' },
            compatibility: { compatible: false, runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '^9.0.0' }, exempted: false },
            update: false,
          }],
        }),
        nativeListing(MAYFLY_PACKAGE),
      ],
    }
    const sourceB: NativeMarketSource = {
      url: 'https://second.example/market.json',
      status: 'ready',
      entries: [
        nativeListing('@native/avail'), // duplicate across native sources -> skipped
        nativeListing('@native/repair', { installation: { status: 'installed', installedVersion: '1.2.0' } }),
      ],
    }
    const rows = buildRows(
      [entry(), entry({ id: 'gone', status: 'removed' })],
      [
        bundle('@native/repair', { version: '1.2.0', enabled: false }),
        bundle('@scope/extra', { version: '3.1.0', error: { code: 'incompatible-version', incompatible: [] } }),
        bundle(MAYFLY_PACKAGE),
        bundle('@deepseek-ai/dsh-base'),
      ],
      [sourceA, sourceB],
    )
    expect(rows.map(item => [item.id, item.state])).toEqual([
      ['loop', 'available'],
      ['native:https://dsh.example/market.json:@native/avail', 'available'],
      ['native:https://dsh.example/market.json:@native/up', 'update'],
      ['native:https://dsh.example/market.json:@native/incompat', 'available'],
      ['native:https://second.example/market.json:@native/repair', 'repair'],
      ['unlisted:@scope/extra', 'unlisted'],
    ])
    expect(rows[0]?.nativeEntry?.listing.name).toBe('dsh-loop')
    expect(rows[2]).toMatchObject({ installed: true, version: '1.0.0', updateVersion: '1.2.0' })
    expect(rows[3]?.incompatible).toBe(true)
    expect(rows[5]?.incompatible).toBe(true)
  })

  it('protects the exact product release set and handles partial/deselected Mayfly rows', () => {
    expect(isMayflyProductPackage(MAYFLY_PACKAGE)).toBe(true)
    expect(isMayflyProductPackage('@scope/mayfly-host')).toBe(false)
    const multi = entry({ install: { rows: [{ name: 'a', npm: { spec: 'a' } }, { name: 'b', npm: { spec: 'b' } }] } })
    expect(buildRows([multi], [bundle('a')])[0]).toMatchObject({ state: 'repair', installed: true, partial: true })
    expect(buildRows([entry({ id: 'gone', status: 'removed' })], [bundle('dsh-loop')])[0]).toMatchObject({ id: 'gone', state: 'removed', installed: true })
  })
})

describe('tabs, names, grouping, surfaces, engines, and search text', () => {
  it('assigns rows to discover, installed, updates, and loaded tabs', () => {
    expect(MARKET_TABS).toEqual(['discover', 'installed', 'updates', 'loaded'])
    const mayflyInstalled = row({ entry: entry(), installed: true, state: 'installed' })
    const nativeAvail = row({ nativeEntry: { indexUrl: 'https://m.test', categories: {}, labels: {}, listing: nativeListing('n') } })
    const unlistedRow = row({ bundle: bundle('x'), installed: true, state: 'unlisted' })
    expect(inTab(mayflyInstalled, 'discover')).toBe(true)
    expect(inTab(nativeAvail, 'discover')).toBe(true)
    expect(inTab(unlistedRow, 'discover')).toBe(false)
    expect(inTab(row({ entry: entry({ status: 'removed' }), state: 'removed', installed: true }), 'discover')).toBe(false)
    expect(inTab(mayflyInstalled, 'installed')).toBe(true)
    expect(inTab(nativeAvail, 'installed')).toBe(false)
    expect(inTab(row({ installed: true, state: 'update' }), 'updates')).toBe(true)
    expect(inTab(mayflyInstalled, 'updates')).toBe(false)
    expect(inTab(mayflyInstalled, 'loaded')).toBe(false)
    expect(tabRows([row({ installed: true, state: 'update' }), nativeAvail], 'updates')).toHaveLength(1)
  })

  it('names, groups, and sorts Mayfly, native, and unlisted rows', () => {
    const nat = row({ id: 'n', nativeEntry: { indexUrl: 'https://m.test', indexTitle: { en: 'M', zh: '市场' }, categories: {}, labels: {}, listing: nativeListing('pkg') } })
    expect(rowName(nat, 'zh')).toBe('标题 pkg')
    expect(rowName(row({ entry: entry({ displayName: 'Loop' }) }))).toBe('Loop')
    expect(rowName(row({ bundle: bundle('pkg') }))).toBe('pkg')
    expect(rowName(row())).toBe('')

    expect(groupKey(nat, 'category')).toBe('tools')
    expect(groupKey(nat, 'source')).toBe('native:https://m.test')
    expect(groupKey(nat, 'none')).toBeUndefined()
    expect(groupKey(row(), 'category')).toBe(UNLISTED_GROUP)

    const official = row({ id: 'o', entry: entry({ displayName: 'Alpha', source: 'official' }) })
    const community = row({ id: 'c', entry: entry({ displayName: 'Beta', source: 'community' }) })
    const unlisted = row({ id: 'u', bundle: bundle('Zulu'), state: 'unlisted', installed: true })
    expect(groupRows([unlisted, nat, community, official], 'source').map(item => item.id)).toEqual(['o', 'c', 'n', 'u'])
  })

  it('evaluates surfaces, engines, and search text across Mayfly, native, and unlisted rows', () => {
    expect(surfaceFlags(entry({ surfaces: { tui: { contributions: ['pane'] }, web: { clientModule: true }, server: {} } })))
      .toEqual({ tui: true, web: true, server: true, automation: false })
    expect(usefulInTui(entry({ surfaces: { web: { clientModule: true } } }))).toBe(false)
    expect(usefulOnWeb(entry({ surfaces: { tui: { contributions: [] } } }))).toBe(false)
    expect(declaredEngines(entry({ engines: { node: '>=22', dsh: '*', mayfly: '^1' } }))).toHaveLength(3)

    const mayflySearch = rowSearchText(row({
      entry: entry({ provides: { tools: ['run'], commands: ['loop'] }, capabilities: ['shell'] }),
      state: 'installed', installed: true,
    }))
    expect(mayflySearch).toContain('mayfly source:official')
    expect(mayflySearch).toContain('kind:tool kind:command installed')

    const nativeSearch = rowSearchText(row({
      nativeEntry: { indexUrl: 'https://m.test', indexTitle: 'NativeHub', categories: {}, labels: {}, listing: nativeListing('@n/one') },
      state: 'installed', installed: true,
    }))
    expect(nativeSearch).toContain('@n/one Title @n/one 标题 @n/one')
    expect(nativeSearch).toContain('NativeHub https://m.test state:installed installed')

    expect(rowSearchText(row({ bundle: bundle('@scope/extra', { meta: { title: 'Extra', description: 'More' } }), state: 'unlisted', installed: true })))
      .toContain('@scope/extra')
  })
})

describe('submodels: inventory, child plugins, exemptions, sources, and install logs', () => {
  it('builds runtime inventory rows for host entries and agent presets including broken and conditional ones', () => {
    expect(buildInventoryRows(undefined, 'en')).toEqual([])
    const snapshot: PluginInventorySnapshot = {
      managementAvailable: false,
      entries: [
        { entryId: 'e1' as PluginEntryId, moduleName: '@scope/mod-a', meta: { title: { en: 'Mod A', zh: '模块 A' }, description: 'Desc A', error: 'bad icon' }, enabled: true, fiberPhase: 'active' },
        { entryId: 'e2' as PluginEntryId, moduleName: '@scope/mod-b', enabled: false, fiberPhase: null, diagnostic: 'boom' },
      ],
      agentPresets: [
        {
          id: 'coder', name: 'Coder', isDefault: true,
          rows: [
            { entryId: 'p1', moduleName: '@scope/preset-mod', enabled: 'conditional', condition: '!ctx.x', fiberPhase: null },
            { entryId: null, moduleName: '@scope/disabled-mod', enabled: false, fiberPhase: null },
          ],
        },
        { id: 'broken-preset', isDefault: false, broken: 'yaml syntax error', rows: [] },
      ],
    }
    const rows = buildInventoryRows(snapshot, 'zh')
    expect(rows).toHaveLength(5)
    expect(rows[0]).toMatchObject({ id: 'entry:e1', name: '模块 A', scope: 'host', fiberPhase: 'active', metaError: 'bad icon' })
    expect(rows[1]).toMatchObject({ id: 'entry:e2', enabled: false, diagnostic: 'boom' })
    expect(rows[2]).toMatchObject({ scope: 'preset', presetIsDefault: true, enabled: 'conditional', condition: '!ctx.x' })
    expect(rows[4]).toMatchObject({ id: 'preset:broken-preset:broken', fiberPhase: 'failed', diagnostic: 'yaml syntax error' })
  })

  it('matches bundle child plugins from declared rows and package-prefixed PluginInfo entries', () => {
    const b = bundle('@scope/pack', {
      rows: [
        { rowId: 'r1', moduleName: '@scope/pack', entryId: 'id-1' as PluginEntryId },
        { rowId: 'r2', moduleName: '@scope/pack/sub' },
        { rowId: 'r3', moduleName: '@scope/pack/unmatched', meta: { description: 'Row desc' } },
      ],
    })
    const pluginList: PluginInfo[] = [
      { entryId: 'id-1' as PluginEntryId, moduleName: '@scope/pack', meta: { title: 'Main', description: 'Main desc' }, enabled: true, fiberPhase: 'active', diagnostic: 'warn', patchId: 'p1' },
      { entryId: 'id-2' as PluginEntryId, moduleName: '@scope/pack/sub', enabled: false, fiberPhase: null, readOnlyReason: 'management-required' },
      { entryId: 'id-3' as PluginEntryId, moduleName: '@scope/pack/extra', meta: { description: 'Extra desc' }, enabled: true, fiberPhase: 'failed', diagnostic: 'err', patchId: 'p1' },
      { entryId: 'id-4' as PluginEntryId, moduleName: '@scope/pack/ro', enabled: false, fiberPhase: null, readOnlyReason: 'unaddressable' },
      { entryId: 'id-other' as PluginEntryId, moduleName: '@other/pkg', enabled: true, fiberPhase: 'active', patchId: 'p2' },
    ]
    const children = buildBundleChildPlugins(b, pluginList, 'en')
    expect(children.map(item => [item.id, item.editable])).toEqual([
      ['id-1', true],
      ['id-2', false],
      ['row:r3:@scope/pack/unmatched', false],
      ['id-3', true],
      ['id-4', false],
    ])
  })

  it('resolves incompatible and exempted states across bundles and native market listings', () => {
    const incompatBundle = bundle('@s/p', {
      version: '1.0.0',
      error: { code: 'incompatible-version', incompatible: [{ name: '@s/p', version: '1.0.0', runtimeVersion: '0.2.2-rc.5', requirements: { dsh: '^0.1.0' } }] },
    })
    expect(resolveBundleExemption(incompatBundle, undefined, {})).toEqual({
      kind: 'incompatible', packageVersion: '@s/p@1.0.0', runtimeVersion: '0.2.2-rc.5', requirements: { dsh: '^0.1.0' },
    })
    expect(resolveBundleExemption(incompatBundle, undefined, { '@s/p@1.0.0': ['0.2.2-rc.5'] })).toEqual({
      kind: 'exempted', packageVersion: '@s/p@1.0.0', runtimeVersion: '0.2.2-rc.5',
    })
    expect(resolveBundleExemption(bundle('@s/p', { version: '1.0.0' }), undefined, { '@s/p@1.0.0': ['0.2.2-rc.5'] })).toEqual({
      kind: 'exempted', packageVersion: '@s/p@1.0.0', runtimeVersion: '0.2.2-rc.5',
    })
    const natItem = {
      indexUrl: 'https://m.test', categories: {}, labels: {},
      listing: nativeListing('@n/p', {
        versions: [{
          version: '2.0.0', publishTimestamp: 1, source: { type: 'npm' }, engines: { dsh: '^9.0.0' },
          install: { spec: '@n/p@2.0.0' },
          compatibility: { compatible: false, runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '^9.0.0' }, exempted: false },
          update: false,
        }],
        defaultVersion: '2.0.0',
      }),
    }
    expect(resolveBundleExemption(undefined, natItem, {})).toMatchObject({ kind: 'incompatible', packageVersion: '@n/p@2.0.0' })
    expect(resolveBundleExemption(undefined, natItem, { '@n/p@2.0.0': ['0.2.2-rc.5'] })).toMatchObject({ kind: 'exempted' })
    expect(resolveBundleExemption(undefined, undefined, {})).toEqual({ kind: 'none' })
  })

  it('builds market source rows and caps streaming install logs to maxLines', () => {
    const idleSources = buildSourceRows({ configuredUrl: '', catalog: undefined }, [], 'en')
    expect(idleSources[0]).toMatchObject({ kind: 'mayfly', isDefaultMayfly: true, status: 'idle' })

    const activeSources = buildSourceRows(
      { configuredUrl: 'https://custom.test/index.json', catalog: { status: 'stale', index: { schemaVersion: 1, entries: [entry()] }, message: 'cached err' } },
      [{ url: 'https://dsh.test/i.json', status: 'ready', title: 'DSH Hub', description: 'Hub desc', entries: [], total: 12 }],
      'en',
    )
    expect(activeSources[0]).toMatchObject({ isDefaultMayfly: false, status: 'stale', pluginCount: 1, error: 'cached err' })
    expect(activeSources[1]).toMatchObject({ kind: 'native', title: 'DSH Hub', status: 'ready', pluginCount: 12 })

    const offlineSources = buildSourceRows({ configuredUrl: '', catalog: { status: 'offline', message: 'down' } }, [{ url: 'https://bad.test', status: 'idle', entries: [], error: 'boom' }], 'en')
    expect(offlineSources[0]?.status).toBe('failed')
    expect(offlineSources[1]?.status).toBe('failed')

    expect(appendInstallLogChunk(['line-1'], 'stdout', '  \r\n  ')).toEqual(['line-1'])
    expect(appendInstallLogChunk([], 'stderr', 'warn 1\r\nwarn 2\n')).toEqual(['[stderr] warn 1', '[stderr] warn 2'])
    const many = Array.from({ length: 90 }, (_, i) => `row-${String(i)}`).join('\n')
    const capped = appendInstallLogChunk(['old'], 'stdout', many, 80)
    expect(capped).toHaveLength(80)
    expect(capped[0]).toBe('row-10')
    expect(capped.at(-1)).toBe('row-89')
  })
})
