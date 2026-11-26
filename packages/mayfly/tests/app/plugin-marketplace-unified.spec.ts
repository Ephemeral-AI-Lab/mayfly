/**
 * Comprehensive unit coverage for the unified `/plugin` features:
 * - Dual market discovery (Mayfly `schemaVersion: 1` + native `client.remote.pluginMarket`, pagination, lazy `readEntryDetail`, `$on('plugin-market/changed')`, silent degradation)
 * - `m` Manage Sources subpage (`settings.mutate('mayfly', ...)` + `pluginMarket.setIndexes(...)`, strict guardrail refusing Mayfly's URL in `setIndexes`)
 * - `Installed` enhancements (`readBundleDetail`, `toggle-bundle`, `p` child plugins + `setPluginEnabled`, `v` `listVersionExemptions` + `setVersionExemption`, `i` `install-spec`)
 * - Live install (`requestId`, `install-state`, `update-state`, `install-log`, `cancelInstall`, `waitForInstall` on lost reply / reconnect)
 * - Read-only `Loaded` tab (`pluginInventory.list()`)
 * - Self-contained `mayfly.plugins` locale catalog symmetry & Chinese lookup
 *
 * @module @ephemeral-ai/mayfly/tests/app/plugin-marketplace-unified
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MayflyUiActionEvent, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import type { PluginEntryId, PluginInventorySnapshot } from '@deepseek-ai/dsh-host-plugin-inventory/types'
import type { BundleInfo, ChangeResult, PluginInfo, PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'
import type { MarketListingEntry } from '@deepseek-ai/dsh-plugin-market/types'
import * as frontend from '../../src/frontend/index.ts'
import { DEFAULT_SETTINGS } from '../../src/frontend/settings.ts'
import { HostKey, type HostClient, type HostConnectionState } from '../../src/client/types.ts'
import { DEFAULT_MARKET_INDEX_URL } from '../../src/interaction/plugin-market/catalog.ts'
import type { MarketEntry } from '../../src/interaction/plugin-market/types.ts'
import type { RemoteFeatureCommandDefinition } from '../../src/app/features/commands.ts'
import { mountRemoteMarketplace } from '../../src/app/operations/plugin-marketplace.ts'
import { mountPluginLocale, PLUGINS_LOCALE, pluginTranslator } from '../../src/app/operations/plugin-messages.ts'
import type { RemoteOperationsContext } from '../../src/app/operations/support.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'

const cleanup: Array<() => void> = []
afterEach(() => { for (const stop of cleanup.splice(0).reverse()) stop() })

const mocks = vi.hoisted(() => ({ open: vi.fn(), catalog: vi.fn() }))
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: mocks.open }))
vi.mock('../../src/interaction/plugin-market/catalog.ts', async importOriginal => ({
  ...await importOriginal<object>(),
  loadMarketCatalog: mocks.catalog,
}))

const ok = <T>(value: T) => ({ ok: true as const, value })
const fail = (message: string) => ({ ok: false as const, error: { code: 'failed', message } })
const settled = () => new Promise<void>(resolve => setImmediate(resolve))

const mayflyEntry: MarketEntry = {
  id: 'alpha', displayName: 'Alpha plugin', description: 'Reads project files.', descriptionZh: '读取项目文件。',
  source: 'official', author: { name: 'Example' }, category: 'tools', status: 'stable',
  surfaces: { server: {} },
  install: { rows: [{ name: '@scope/alpha', npm: { spec: '@scope/alpha@2.0.0' } }] },
  npm: { '@scope/alpha': { latestVersion: '2.0.0' } },
}

function makeNativeListing(name: string, over: Partial<MarketListingEntry> = {}): MarketListingEntry {
  return {
    name,
    title: { en: `Native ${name}`, zh: `原生 ${name}` },
    description: { en: `Native desc ${name}`, zh: `原生描述 ${name}` },
    author: 'DSH Team',
    metadata: { category: 'tools', keywords: ['dsh'], labels: ['featured'], sortKeys: {} },
    defaultVersion: '1.5.0',
    installation: { status: 'not-installed' },
    versions: [{
      version: '1.5.0',
      publishTimestamp: 1_700_000_000_000,
      source: { type: 'npm' },
      engines: { dsh: '^0.2.2' },
      install: { spec: `${name}@1.5.0`, registry: 'https://registry.npmjs.org' },
      compatibility: { compatible: true },
      update: false,
    }],
    ...over,
  }
}

function makeBundle(name: string, over: Partial<BundleInfo> = {}): BundleInfo {
  return {
    name, version: '1.0.0', enabled: true, installed: true, removable: true,
    official: false, availability: 'profile', optional: true, update: 'registry',
    rows: [{ rowId: 'main', moduleName: name, entryId: `entry:${name}` as PluginEntryId }],
    overrides: [], ...over,
  }
}

function unifiedFixture(options: {
  readonly bundles?: BundleInfo[]
  readonly plugins?: PluginInfo[]
  readonly exemptions?: Record<string, string[]>
  readonly warnings?: string[]
  readonly withMarket?: boolean
  readonly withInventory?: boolean
  readonly withSettings?: boolean
} = {}) {
  const commands: RemoteFeatureCommandDefinition[] = []
  const topology = new Set<() => void>()
  const connections = new Set<() => void>()
  const events = new Map<string, Set<(...args: unknown[]) => void>>()
  const notify = { report: vi.fn(), dispose: vi.fn() }
  const status = { set: vi.fn(), dispose: vi.fn() }
  const connState: { status: HostConnectionState['status'], generation: number } = { status: 'connected', generation: 1 }

  const manager = {
    listBundles: vi.fn(async (): Promise<unknown> => ok(options.bundles ?? [])),
    listPlugins: vi.fn(async (): Promise<unknown> => ok(options.plugins ?? [])),
    listVersionExemptions: vi.fn(async (): Promise<unknown> => ok({
      exemptions: options.exemptions ?? {},
      warnings: options.warnings ?? [],
    })),
    readBundleDetail: vi.fn(async (_name: string, _lang: string): Promise<unknown> => ok({
      status: 'found', origin: 'readme', path: 'README.md', markdown: '# Bundle Docs',
    })),
    installBundle: vi.fn(async (..._args: unknown[]): Promise<unknown> => ok({ application: 'restart-required' } as ChangeResult)),
    removeBundle: vi.fn(async (..._args: unknown[]): Promise<unknown> => ok({ application: 'restart-required' } as ChangeResult)),
    setBundleEnabled: vi.fn(async (..._args: unknown[]): Promise<unknown> => ok({ application: 'applied' } as ChangeResult)),
    setPluginEnabled: vi.fn(async (..._args: unknown[]): Promise<unknown> => ok({ application: 'applied' } as ChangeResult)),
    setVersionExemption: vi.fn(async (..._args: unknown[]): Promise<unknown> => ok({ application: 'applied' } as ChangeResult)),
    cancelInstall: vi.fn(async (_id: PluginInstallRequestId): Promise<unknown> => ok({ status: 'cancelled' })),
    waitForInstall: vi.fn(async (_id: PluginInstallRequestId): Promise<unknown> => ok({ application: 'applied' } as ChangeResult)),
  }

  let configuredIndexes = ['https://dsh.example/market.json']
  const pluginMarket = {
    listIndexes: vi.fn(async (): Promise<unknown> => ok(configuredIndexes.map(url => ({ url, title: { en: 'DSH Official', zh: 'DSH 官方' } })))),
    setIndexes: vi.fn(async (urls: string[]): Promise<unknown> => { configuredIndexes = [...urls]; return ok(undefined) }),
    search: vi.fn(async (url: string, query: { offset: number }): Promise<unknown> => ok({
      url,
      title: { en: 'DSH Official', zh: 'DSH 官方' },
      metadata: { categories: { tools: { title: 'Tools' } }, labels: {}, sortKeys: {} },
      fetchedAt: 100,
      entries: query.offset === 0 ? [makeNativeListing('@dsh/beta')] : [makeNativeListing('@dsh/gamma')],
      total: 2,
      nextOffset: query.offset === 0 ? 1 : null,
    })),
    readEntryDetail: vi.fn(async (): Promise<unknown> => ok({
      status: 'found', origin: 'readme', markdown: '# Native Plugin Markdown', document: 'doc-1',
    })),
  }

  const inventorySnapshot: PluginInventorySnapshot = {
    managementAvailable: true,
    entries: [
      { entryId: 'runtime:1' as PluginEntryId, moduleName: '@dsh/core-tool', meta: { title: 'Core Tool' }, enabled: true, fiberPhase: 'active' },
    ],
    agentPresets: [
      { id: 'default', name: 'Default Agent', isDefault: true, rows: [{ entryId: 'p:1', moduleName: '@dsh/preset-tool', enabled: true, fiberPhase: 'active' }] },
    ],
  }
  const pluginInventory = {
    list: vi.fn(async (): Promise<unknown> => ok(inventorySnapshot)),
  }

  const settingsState = { ...DEFAULT_SETTINGS }
  const settingsRemote = {
    describe: vi.fn(async (): Promise<unknown> => ok({
      writable: true,
      namespaces: [{ ns: 'mayfly', revision: 7 }],
    })),
    mutate: vi.fn(async (_ns: string, ops: Array<{ op: string, value?: string }>): Promise<unknown> => {
      const first = ops[0]
      settingsState.marketIndexUrl = first?.op === 'set' ? (first.value ?? '') : ''
      return ok({ ns: 'mayfly', revision: 8 })
    }),
  }

  const remote: Record<string, unknown> = {
    pluginManager: manager,
    ...(options.withMarket === false ? {} : { pluginMarket }),
    ...(options.withInventory === false ? {} : { pluginInventory }),
    ...(options.withSettings === false ? {} : { settings: settingsRemote }),
    $on: vi.fn((name: string, listener: (...args: unknown[]) => void) => {
      const set = events.get(name) ?? new Set()
      set.add(listener)
      events.set(name, set)
      return () => { set.delete(listener) }
    }),
  }

  const client = {
    key: HostKey('host-u'),
    remote,
    state: {
      getSnapshot: () => connState,
      subscribe: (fn: () => void) => { connections.add(fn); return () => { connections.delete(fn) } },
    },
  } as unknown as HostClient

  const selected = { ref: { host: client.key, sessionId: SessionId('s-1') }, client, binding: {} }
  const hosts = {
    current: vi.fn(() => selected),
    list: vi.fn(() => [client]),
    active: vi.fn((): HostClient | undefined => undefined),
    subscribe: (listener: () => void) => { topology.add(listener); return () => topology.delete(listener) },
  }

  const locale = {
    snapshot: { locale: 'en' as const },
    register: vi.fn(() => vi.fn()),
    subscribe: vi.fn(() => () => {}),
    translate: (_ns: string, key: string, values?: Record<string, string | number>) =>
      key.replace(/\{(\w+)\}/gu, (_m, name: string) => String(values?.[name] ?? name)),
  }
  const screen = { columns: 120, rows: 40 }
  const services: Record<string, unknown> = {
    mayflyLocale: locale,
    mayflyScreen: screen,
    mayflyOverlays: {},
    mayflyStatus: { register: vi.fn(() => status) },
    mayflyUiInteraction: { createNotificationOwner: vi.fn(() => notify) },
    mayflyInteractionState: { settingsSource: () => settingsState },
  }
  const effect = (run: () => unknown) => { const off = run(); return typeof off === 'function' ? off : () => {} }
  const ctx = {
    get: (name: string) => services[name],
    effect,
    mayflyLocale: locale,
    inject: (_deps: unknown, run: (c: unknown) => void) => { run({ mayflyLocale: locale, effect }); return { dispose: vi.fn() } },
  }
  const notice = { set: vi.fn() }
  const base = {
    ctx, screen, hosts, notice,
    commands: { register: (cmd: RemoteFeatureCommandDefinition) => { commands.push(cmd); return vi.fn() } },
    subscribeLocale: () => () => {},
  }
  const stop = mountRemoteMarketplace({ base, options: {}, presentSlot: {} } as unknown as RemoteOperationsContext)
  cleanup.push(stop)

  const emit = (name: string, payload?: unknown) => {
    for (const listener of events.get(name) ?? []) listener(payload)
  }
  const reconnect = (nextStatus: HostConnectionState['status'] = 'connected', bumpGen = true) => {
    if (bumpGen) connState.generation += 1
    connState.status = nextStatus
    for (const fn of connections) fn()
  }
  return {
    execute: (input: string, signal = new AbortController().signal) => commands[0]!.execute(input, signal),
    manager, pluginMarket, pluginInventory, settingsRemote, settingsState,
    notify, notice, status, screen, emit, reconnect, stop, client, remote,
  }
}

const browser = (): RemoteBrowserOptions => mocks.open.mock.calls.at(-1)![1] as RemoteBrowserOptions
const eventCtx = (signal = new AbortController().signal): MayflyUiEventContext => ({ signal, report: vi.fn() }) as unknown as MayflyUiEventContext
const act = (actionId: string, inputs?: Record<string, string>, ctx = eventCtx()) =>
  browser().action!({
    kind: 'activate',
    actionId,
    controlId: 'actions',
    pagePath: [],
    ...(inputs === undefined ? {} : {
      inputs: {
        actionId,
        draftRevision: 1,
        source: [],
        forms: [{ formId: 'f', pagePath: [], draftRevision: 1, fields: Object.entries(inputs).map(([id, value]) => ({ id, value })) }],
      },
    }),
  } as unknown as MayflyUiActionEvent, ctx)

beforeEach(() => {
  mocks.open.mockReset()
  mocks.open.mockImplementation((_base, opts: RemoteBrowserOptions) => {
    const handle = {
      closed: false,
      refresh: vi.fn(() => { if (!handle.closed && opts.isCurrent()) opts.view() }),
      close: vi.fn(() => { if (!handle.closed) { handle.closed = true; opts.onClosed?.() } }),
    }
    opts.view()
    return handle
  })
  mocks.catalog.mockReset()
  mocks.catalog.mockResolvedValue({ status: 'fresh', index: { schemaVersion: 1, entries: [mayflyEntry] } })
})

describe('unified Discover tab & native pluginMarket integration', () => {
  it('merges Mayfly catalog with multi-page native pluginMarket results, lazy-loads readEntryDetail, and reacts to plugin-market/changed', async () => {
    const f = unifiedFixture()
    await f.execute('')
    await settled()
    await vi.waitFor(() => { expect(f.pluginMarket.search).toHaveBeenCalledTimes(2) })
    const viewJson = JSON.stringify(browser().view())
    expect(viewJson).toContain('Alpha plugin')
    expect(viewJson).toContain('Native @dsh/beta')
    expect(viewJson).toContain('Native @dsh/gamma')
    expect(viewJson).toContain('1 Mayfly · 2 native')

    // Focus native entry -> triggers lazy readEntryDetail and publishes markdown!
    browser().observe!({ kind: 'focus-change', controlId: 'plugins-discover', itemId: 'native:https://dsh.example/market.json:@dsh/beta', pagePath: [] })
    await vi.waitFor(() => { expect(f.pluginMarket.readEntryDetail).toHaveBeenCalledWith('https://dsh.example/market.json', '@dsh/beta', '1.5.0', 'en') })
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Native Plugin Markdown')

    // Install native entry via `install` action (passes registry & requestId!)
    expect(await act('install')).toMatchObject({ kind: 'accepted' })
    expect(f.manager.installBundle).toHaveBeenCalledWith('@dsh/beta@1.5.0', {
      enabled: true,
      registry: 'https://registry.npmjs.org',
      requestId: expect.any(String),
    })

    // Forwarded event `plugin-market/changed` clears detail cache & reloads native market
    f.emit('plugin-market/changed')
    await vi.waitFor(() => { expect(f.pluginMarket.listIndexes.mock.calls.length).toBeGreaterThanOrEqual(3) })
  })

  it('handles native repair, already-installed, blocked ACP, and uninstall flows cleanly', async () => {
    const f = unifiedFixture({
      bundles: [makeBundle('@dsh/beta', { version: '1.5.0', enabled: false })],
    })
    f.pluginMarket.search.mockImplementation(async (url: string) => ok({
      url, title: 'DSH', metadata: { categories: {}, labels: {}, sortKeys: {} }, fetchedAt: 1,
      entries: [
        makeNativeListing('@dsh/beta', { installation: { status: 'installed', installedVersion: '1.5.0' } }),
        makeNativeListing('@deepseek-ai/dsh-acp'),
      ],
      total: 2, nextOffset: null,
    }))
    await f.execute('install @dsh/beta')
    expect(f.manager.setBundleEnabled).toHaveBeenCalledWith('@dsh/beta', true)

    await f.execute('install @deepseek-ai/dsh-acp')
    expect(f.notice.set).toHaveBeenLastCalledWith(expect.stringContaining('automation-only ACP server'), 'error')

    // Already up-to-date native entry short-circuits cleanly
    const currentNative = unifiedFixture({ bundles: [makeBundle('@dsh/beta', { version: '1.5.0', enabled: true })] })
    await currentNative.execute('install @dsh/beta')
    expect(currentNative.manager.installBundle).not.toHaveBeenCalled()

    await f.execute('uninstall @dsh/beta')
    expect(f.manager.removeBundle).toHaveBeenCalledWith('@dsh/beta')
  })

  it('degrades silently when pluginMarket is unmounted, returns !res.ok, or throws', async () => {
    const unmounted = unifiedFixture({ withMarket: false })
    await unmounted.execute('')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Alpha plugin')
    expect(unmounted.notice.set).not.toHaveBeenCalled()

    const notOk = unifiedFixture()
    notOk.pluginMarket.listIndexes.mockResolvedValue(fail('service disabled'))
    await notOk.execute('')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Alpha plugin')
    expect(notOk.notice.set).not.toHaveBeenCalled()

    const thrown = unifiedFixture()
    thrown.pluginMarket.listIndexes.mockRejectedValue(new Error('network reset'))
    await thrown.execute('')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Alpha plugin')

    const partialFailed = unifiedFixture()
    partialFailed.pluginMarket.search
      .mockResolvedValueOnce(ok({
        url: 'https://dsh.example/market.json', title: 'DSH', metadata: { categories: {}, labels: {}, sortKeys: {} },
        fetchedAt: 1, entries: [makeNativeListing('@dsh/one')], total: 2, nextOffset: 1,
      }))
      .mockResolvedValueOnce(fail('page 2 failed'))
    await partialFailed.execute('discover')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Native @dsh/one')

    const thrownPage = unifiedFixture()
    thrownPage.pluginMarket.search.mockRejectedValueOnce(new Error('search network down'))
    await thrownPage.execute('sources')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('search network down')
  })
})

describe('Manage Market Sources (`m` / `/plugin sources`)', () => {
  it('edits and resets mayfly.marketIndexUrl via settings.mutate and manages native indexes without ever sending Mayfly URL to setIndexes', async () => {
    const f = unifiedFixture()
    await f.execute('')
    await settled()
    expect(await act('sources')).toMatchObject({ kind: 'accepted' })
    expect(JSON.stringify(browser().view())).toContain('Manage market sources')

    // Edit Mayfly Market URL: invalid URL rejected, valid URL persisted to `mayfly` settings!
    expect(await act('edit-mayfly')).toMatchObject({ kind: 'accepted' })
    expect(browser().back?.()).toBe(true) // back from form -> sources
    expect(await act('edit-mayfly')).toMatchObject({ kind: 'accepted' })
    expect(await act('submit-mayfly-url', { url: 'ftp://bad' })).toMatchObject({ kind: 'failed' })
    expect(await act('submit-mayfly-url', { url: 'https://custom.mayfly.dev/index.json' })).toMatchObject({
      kind: 'accepted',
      feedback: { message: 'Mayfly Market URL updated' },
    })
    expect(f.settingsRemote.mutate).toHaveBeenCalledWith('mayfly', [{ op: 'set', path: ['marketIndexUrl'], value: 'https://custom.mayfly.dev/index.json' }], 7)
    expect(f.pluginMarket.setIndexes).not.toHaveBeenCalled()

    // Reset Mayfly Market URL to default (`d`)
    expect(await act('reset-mayfly')).toMatchObject({ kind: 'accepted', feedback: { message: 'Mayfly Market URL reset to default' } })
    expect(f.settingsRemote.mutate).toHaveBeenLastCalledWith('mayfly', [{ op: 'unset', path: ['marketIndexUrl'] }], 7)

    // Add Native Index: STRICTLY refuses DEFAULT_MARKET_INDEX_URL and jsDelivr mirror!
    expect(await act('add-native')).toMatchObject({ kind: 'accepted' })
    expect(await act('submit-add-native', { url: DEFAULT_MARKET_INDEX_URL })).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('schemaVersion 1'),
    })
    expect(await act('submit-add-native', { url: 'https://cdn.jsdelivr.net/gh/Ephemeral-AI-Lab/dsh-plugins@main/dist/index.json' })).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('schemaVersion 1'),
    })
    expect(await act('submit-add-native', { url: 'https://user:pass@bad.example/i.json' })).toMatchObject({ kind: 'failed' })
    expect(await act('submit-add-native', { url: 'https://dsh.example/market.json' })).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('already configured'),
    })
    expect(f.pluginMarket.setIndexes).not.toHaveBeenCalled()

    // Valid new native DSH market URL -> calls setIndexes!
    expect(await act('submit-add-native', { url: 'https://thirdparty.example/dsh-market.json' })).toMatchObject({
      kind: 'accepted',
      feedback: { message: 'Added market source: https://thirdparty.example/dsh-market.json' },
    })
    expect(f.pluginMarket.setIndexes).toHaveBeenCalledWith([
      'https://dsh.example/market.json',
      'https://thirdparty.example/dsh-market.json',
    ])

    // Focus native source, narrow open/back, and remove it via `remove-source`!
    f.screen.columns = 60
    await browser().action!({ kind: 'selection-accept', controlId: 'plugin-sources', selectedIds: ['source:native:https://thirdparty.example/dsh-market.json'], pagePath: [] }, eventCtx())
    expect(browser().back?.()).toBe(true) // detail -> list on narrow screen
    browser().observe!({ kind: 'focus-change', controlId: 'plugin-sources', itemId: 'source:native:https://thirdparty.example/dsh-market.json', pagePath: [] })
    expect(await act('remove-source')).toMatchObject({
      kind: 'accepted',
      feedback: { message: 'Removed market source: https://thirdparty.example/dsh-market.json' },
    })
    expect(f.pluginMarket.setIndexes).toHaveBeenLastCalledWith(['https://dsh.example/market.json'])
    expect(browser().back?.()).toBe(true) // sources -> main
  })

  it('reports clear errors when settings or pluginMarket are unavailable/read-only', async () => {
    const noSettings = unifiedFixture({ withSettings: false, withMarket: false })
    await noSettings.execute('sources')
    await settled()
    expect(await act('reset-mayfly')).toMatchObject({ kind: 'failed', message: expect.stringContaining('Settings service is unavailable') })
    expect(await act('submit-add-native', { url: 'https://x.example/i.json' })).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('not mounted'),
    })

    const roSettings = unifiedFixture()
    roSettings.settingsRemote.describe.mockResolvedValueOnce(ok({ writable: false, namespaces: [{ ns: 'mayfly', revision: 1 }] }))
    await roSettings.execute('sources')
    await settled()
    expect(await act('reset-mayfly')).toMatchObject({ kind: 'failed', message: expect.stringContaining('read-only') })
    roSettings.settingsRemote.describe.mockRejectedValueOnce(new Error('settings boom'))
    expect(await act('reset-mayfly')).toMatchObject({ kind: 'failed', message: 'settings boom' })
    roSettings.pluginMarket.setIndexes.mockRejectedValueOnce(new Error('setIndexes boom'))
    expect(await act('submit-add-native', { url: 'https://boom.example/i.json' })).toMatchObject({ kind: 'failed', message: 'setIndexes boom' })
  })
})

describe('Installed tab: bundle detail, toggle, child plugins, exemptions, install-spec, and live recovery', () => {
  it('loads readBundleDetail, toggles bundles, toggles child plugins, and manages version exemptions', async () => {
    const childA: PluginInfo = {
      entryId: 'entry:@scope/alpha' as PluginEntryId,
      moduleName: '@scope/alpha',
      meta: { title: 'Alpha Main' },
      enabled: true,
      fiberPhase: 'active',
      patchId: 'patch-1',
    }
    const incompatBundle = makeBundle('@scope/alpha', {
      version: '2.0.0',
      error: {
        code: 'incompatible-version',
        incompatible: [{ name: '@scope/alpha', version: '2.0.0', runtimeVersion: '0.2.2-rc.5', requirements: { dsh: '^0.1.0' } }],
      },
    })
    const f = unifiedFixture({ bundles: [incompatBundle], plugins: [childA], warnings: ['exemption note'] })
    await f.execute('list')
    await settled()
    await vi.waitFor(() => { expect(f.manager.readBundleDetail).toHaveBeenCalledWith('@scope/alpha', 'en') })
    await settled()
    expect(JSON.stringify(browser().view())).toContain('Bundle Docs')
    expect(JSON.stringify(browser().view())).toContain('Grant version exemption')

    // Toggle bundle enabled (`e`)
    expect(await act('toggle-bundle')).toMatchObject({ kind: 'accepted', feedback: { message: 'disabled "Alpha plugin"' } })
    expect(f.manager.setBundleEnabled).toHaveBeenCalledWith('@scope/alpha', false)
    f.manager.setBundleEnabled.mockResolvedValueOnce(ok({ application: 'restart-required' }))
    expect(await act('toggle-bundle')).toMatchObject({ kind: 'accepted' })
    f.manager.setBundleEnabled.mockResolvedValueOnce(ok({ application: 'overridden' }))
    expect(await act('toggle-bundle')).toMatchObject({ kind: 'failed' })

    // Grant version exemption (`v`), then revoke once exempted
    expect(await act('exemption')).toMatchObject({ kind: 'accepted', feedback: { message: 'version exemption granted' } })
    expect(f.manager.setVersionExemption).toHaveBeenCalledWith('@scope/alpha@2.0.0', '0.2.2-rc.5', true, true)
    f.manager.listVersionExemptions.mockResolvedValue(ok({ exemptions: { '@scope/alpha@2.0.0': ['0.2.2-rc.5'] }, warnings: [] }))
    f.emit('plugin-manager/changed')
    await settled()
    f.manager.setVersionExemption.mockResolvedValueOnce(ok({ application: 'restart-required' }))
    expect(await act('exemption')).toMatchObject({ kind: 'accepted', feedback: { message: expect.stringContaining('revoked') } })
    expect(f.manager.setVersionExemption).toHaveBeenLastCalledWith('@scope/alpha@2.0.0', '0.2.2-rc.5', false, undefined)

    // Open Child Plugins subpage (`p`) and toggle via both `e` and `Enter` (`selection-accept`)
    expect(await act('plugins')).toMatchObject({ kind: 'accepted' })
    browser().observe!({ kind: 'focus-change', controlId: 'plugin-children', itemId: 'entry:@scope/alpha', pagePath: [] })
    expect(await act('toggle-plugin')).toMatchObject({ kind: 'accepted', feedback: { message: 'disabled "Alpha Main"' } })
    expect(f.manager.setPluginEnabled).toHaveBeenCalledWith('entry:@scope/alpha', false)
    f.manager.setPluginEnabled.mockResolvedValueOnce(ok({ application: 'restart-required' }))
    expect(await browser().action!({ kind: 'selection-accept', controlId: 'plugin-children', selectedIds: ['entry:@scope/alpha'], pagePath: [] }, eventCtx()))
      .toMatchObject({ kind: 'accepted' })
    expect(browser().back?.()).toBe(true)

    // Install from spec (`i` on Installed)
    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })
    expect(await act('submit-install-spec', { spec: '   ' })).toMatchObject({ kind: 'failed' })
    expect(await act('submit-install-spec', { spec: '@ephemeral-ai/mayfly-host@1.0.0' })).toMatchObject({ kind: 'failed' })
    expect(await act('submit-install-spec', { spec: '@bare' })).toMatchObject({ kind: 'accepted' })
    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })
    f.manager.installBundle.mockRejectedValueOnce(new Error('spec install crash'))
    expect(await act('submit-install-spec', { spec: '@custom/pkg@1.2.3' })).toMatchObject({ kind: 'failed', message: 'install failed: spec install crash' })

    // Exemption no-op on healthy bundle, remove-source no-op on Mayfly source, and waitForInstall !ok/catch fallback
    const clean = unifiedFixture({ bundles: [makeBundle('@scope/alpha')] })
    await clean.execute('list')
    await settled()
    expect(await act('exemption')).toMatchObject({ kind: 'failed' })
    expect(await act('sources')).toMatchObject({ kind: 'accepted' })
    expect(await act('remove-source')).toEqual({ kind: 'completed' })

    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })
    clean.manager.installBundle.mockImplementationOnce(async () => {
      clean.reconnect('connected', true)
      return fail('lost')
    })
    clean.manager.waitForInstall.mockResolvedValueOnce(fail('wait failed'))
    expect(await act('submit-install-spec', { spec: '@custom/x@1.0.0' })).toMatchObject({ kind: 'failed', message: 'install failed: lost' })

    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })
    clean.manager.installBundle.mockImplementationOnce(async () => {
      clean.reconnect('connected', true)
      return fail('lost-2')
    })
    clean.manager.waitForInstall.mockRejectedValueOnce(new Error('wait threw'))
    expect(await act('submit-install-spec', { spec: '@custom/y@1.0.0' })).toMatchObject({ kind: 'failed', message: 'install failed: lost-2' })

    // Failed & rejected direct ChangeResult mutations + idle reconnect refresh
    await clean.execute('list')
    await settled()
    clean.manager.setBundleEnabled.mockResolvedValueOnce(ok({ application: 'failed', error: { code: 'bundle-in-use' } }))
    expect(await act('toggle-bundle')).toMatchObject({ kind: 'failed', message: 'this bundle is still in use' })
    clean.manager.setBundleEnabled.mockRejectedValueOnce(new Error('toggle crash'))
    expect(await act('toggle-bundle')).toMatchObject({ kind: 'failed', message: 'toggle crash' })
    clean.reconnect('disconnected', false)
    clean.reconnect('connected', true)
    await settled()
  })

  it('recovers via waitForInstall when installBundle loses its reply across reconnect or reports unknown when null', async () => {
    const f = unifiedFixture()
    await f.execute('list')
    await settled()
    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })

    // Lost reply (`!res.ok`) after reconnect -> recovers via waitForInstall returning null -> warns & refreshes
    f.manager.installBundle.mockImplementationOnce(async () => {
      f.reconnect('connected', true)
      return fail('socket closed')
    })
    f.manager.waitForInstall.mockResolvedValueOnce(ok(null))
    expect(await act('submit-install-spec', { spec: '@custom/lost@1.0.0' })).toMatchObject({
      kind: 'failed',
      message: expect.stringContaining('unknown after reconnect'),
    })
    expect(f.manager.waitForInstall).toHaveBeenCalledOnce()

    // Esc stepBack during active install cancels once (`too-late` branch covered)
    const pending = Promise.withResolvers<unknown>()
    f.manager.installBundle.mockReturnValueOnce(pending.promise)
    f.manager.cancelInstall.mockResolvedValueOnce(ok({ status: 'too-late' }))
    expect(await act('install-spec')).toMatchObject({ kind: 'accepted' })
    const inflight = act('submit-install-spec', { spec: '@custom/slow@1.0.0' })
    await settled()
    const reqId = (f.manager.installBundle.mock.calls.at(-1)![1] as { requestId: PluginInstallRequestId }).requestId
    f.emit('plugin-manager/update-state', { requestId: reqId })
    expect(browser().back?.()).toBe(true)
    expect(browser().back?.()).toBe(false)
    pending.resolve(ok({ application: 'cancelled' }))
    await inflight
    expect(f.manager.cancelInstall).toHaveBeenCalledWith(reqId)
  })
})

describe('read-only Loaded tab (`pluginInventory.list()`) and `mayfly.plugins` locale catalog', () => {
  it('loads runtime entries and agentPresets on `/plugin loaded` and degrades gracefully when unmounted or failing', async () => {
    const f = unifiedFixture()
    await f.execute('loaded')
    await settled()
    await vi.waitFor(() => { expect(f.pluginInventory.list).toHaveBeenCalledOnce() })
    const json = JSON.stringify(browser().view())
    expect(json).toContain('Core Tool')
    expect(json).toContain('Default Agent')
    f.screen.columns = 60
    await browser().action!({ kind: 'selection-accept', controlId: 'plugins-loaded', selectedIds: ['entry:runtime:1'], pagePath: [] }, eventCtx())
    expect(browser().back?.()).toBe(true)

    const unmounted = unifiedFixture({ withInventory: false })
    await unmounted.execute('loaded')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('not mounted')

    const failed = unifiedFixture()
    failed.pluginInventory.list.mockResolvedValueOnce(fail('inventory error'))
    failed.pluginMarket.readEntryDetail.mockRejectedValueOnce(new Error('detail network err'))
    failed.manager.readBundleDetail.mockRejectedValueOnce(new Error('bundle detail err'))
    await failed.execute('')
    await settled()
    browser().observe!({ kind: 'focus-change', controlId: 'plugins-discover', itemId: 'native:https://dsh.example/market.json:@dsh/beta', pagePath: [] })
    await settled()
    browser().observe!({ kind: 'tab-change', controlId: 'plugin-tabs', tabId: 'loaded', pagePath: [] })
    await settled()
    expect(JSON.stringify(browser().view())).toContain('inventory error')

    const thrownInv = unifiedFixture({ bundles: [makeBundle('@scope/alpha')] })
    thrownInv.pluginInventory.list.mockRejectedValueOnce(new Error('inv crash'))
    thrownInv.manager.readBundleDetail.mockRejectedValueOnce(new Error('bundle doc err'))
    await thrownInv.execute('list')
    await settled()
    await thrownInv.execute('loaded')
    await settled()
    expect(JSON.stringify(browser().view())).toContain('inv crash')
  })

  it('registers symmetric `mayfly.plugins` en/zh catalogs and resolves Chinese translations', async () => {
    expect(Object.keys(PLUGINS_LOCALE.en).sort()).toEqual(Object.keys(PLUGINS_LOCALE.zh).sort())
    const ctx = new Context()
    const front = await ctx.plugin(frontend)
    ctx.mayflyLocale.setPreference('zh')
    mountPluginLocale(ctx)
    await settled()
    const t = pluginTranslator(ctx)
    expect(t('Discover')).toBe('发现')
    expect(t('Loaded')).toBe('已加载')
    expect(t('Installed')).toBe('已安装')
    await front.dispose()
    await ctx.fiber.dispose()
  })

  it('covers offline Mayfly with live native market, invalid URL parse, read-only child plugins, and loaded-tab no-ops', async () => {
    mocks.catalog.mockResolvedValue({ status: 'offline', message: 'github blocked' })
    const roChild: PluginInfo = {
      entryId: 'entry:@scope/alpha' as PluginEntryId,
      moduleName: '@scope/alpha',
      enabled: true,
      fiberPhase: 'active',
      readOnlyReason: 'management-required',
    }
    const f = unifiedFixture({ bundles: [makeBundle('@scope/alpha')], plugins: [roChild] })
    f.manager.listPlugins.mockRejectedValueOnce(new Error('plugins transient'))
    f.manager.listVersionExemptions.mockRejectedValueOnce(new Error('exemptions transient'))
    await f.execute('')
    await settled()
    await vi.waitFor(() => { expect(JSON.stringify(browser().view())).toContain('Native @dsh/beta') })
    expect(JSON.stringify(browser().view())).toContain('2 entries')

    // Failed native install & blocked native install via UI action
    f.pluginMarket.search.mockImplementation(async (url: string) => ok({
      url, title: 'DSH', metadata: { categories: {}, labels: {}, sortKeys: {} }, fetchedAt: 2,
      entries: [makeNativeListing('@deepseek-ai/dsh-acp'), makeNativeListing('@dsh/beta')],
      total: 2, nextOffset: null,
    }))
    expect(await act('refresh')).toMatchObject({ kind: 'accepted' })
    browser().observe!({ kind: 'focus-change', controlId: 'plugins-discover', itemId: 'native:https://dsh.example/market.json:@deepseek-ai/dsh-acp', pagePath: [] })
    expect(await act('install')).toMatchObject({ kind: 'failed' })
    browser().observe!({ kind: 'focus-change', controlId: 'plugins-discover', itemId: 'native:https://dsh.example/market.json:@dsh/beta', pagePath: [] })
    f.manager.installBundle.mockResolvedValueOnce(ok({ application: 'failed', error: { code: 'not-bundle' } }))
    expect(await act('install')).toMatchObject({ kind: 'failed' })

    // Invalid URL parse + source focus-change + failed first page search
    expect(await act('sources')).toMatchObject({ kind: 'accepted' })
    browser().observe!({ kind: 'focus-change', controlId: 'plugin-sources', itemId: 'source:mayfly', pagePath: [] })
    expect(await act('edit-mayfly')).toMatchObject({ kind: 'accepted' })
    expect(await act('submit-mayfly-url', { url: ':::not a url:::' })).toMatchObject({ kind: 'failed' })
    f.pluginMarket.search.mockResolvedValueOnce(fail('503 bad gateway'))
    expect(await act('refresh')).toMatchObject({ kind: 'failed' })

    // Read-only child plugin selection-accept & toggle-plugin no-op
    mocks.catalog.mockResolvedValue({ status: 'fresh', index: { schemaVersion: 1, entries: [mayflyEntry] } })
    const f2 = unifiedFixture({ bundles: [makeBundle('@scope/alpha')], plugins: [roChild] })
    await f2.execute('list')
    await settled()
    expect(await act('plugins')).toMatchObject({ kind: 'accepted' })
    expect(await act('toggle-plugin')).toEqual({ kind: 'completed' })
    expect(await browser().action!({ kind: 'selection-accept', controlId: 'plugin-children', selectedIds: ['entry:@scope/alpha'], pagePath: [] }, eventCtx()))
      .toEqual({ kind: 'completed' })

    // Loaded tab action guards + foreign event filtering + post-stop events
    await f2.execute('loaded')
    await settled()
    for (const id of ['toggle-bundle', 'plugins', 'toggle-plugin', 'exemption']) {
      expect(await act(id)).toEqual({ kind: 'completed' })
    }
    f2.emit('plugin-manager/update-state', { requestId: 'foreign' })
    f2.emit('plugin-manager/install-log', { jobId: 'j', argv: [], cwd: '/', stream: 'stdout', text: 'no reqId' })
    f2.reconnect('connected', false) // identical generation & status -> ignored
    f2.stop()
    f2.reconnect('connected', true)
  })
})
