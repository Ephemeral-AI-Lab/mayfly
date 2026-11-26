/** Real Cordis overlay replacement, acknowledgement, width scans, live install/cancel, and reconnect `waitForInstall`. @module */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { MayflyOverlayEntry, MayflyUiActionEvent, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { PluginInstallRequestId } from '@deepseek-ai/dsh-plugin-manager/types'
import { mountRemoteMarketplace } from '../../src/app/operations/plugin-marketplace.ts'
import { RemotePresentSlot, type RemoteOperationsContext } from '../../src/app/operations/support.ts'
import { activated, good, taskFixture, tick } from './task-feature-fixture.ts'

const mocks = vi.hoisted(() => ({ catalog: vi.fn() }))
vi.mock('../../src/interaction/plugin-market/catalog.ts', async importOriginal => ({ ...await importOriginal<object>(), loadMarketCatalog: mocks.catalog }))
const cleanups: Array<() => Promise<void>> = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); vi.restoreAllMocks() })

async function fixture(withWaitForInstall = false) {
  const f = await taskFixture()
  const entry = {
    id: 'alpha', displayName: 'Native Alpha', description: 'Reads project files.', source: 'community',
    author: { name: 'Example' }, category: 'tools', status: 'stable', surfaces: { server: {} },
    install: { rows: [{ name: '@scope/alpha', npm: { spec: '@scope/alpha@2.0.0' } }] },
  }
  mocks.catalog.mockReset()
  mocks.catalog.mockResolvedValue({ status: 'fresh', index: { schemaVersion: 1, entries: [entry] } })
  const nativeBundle = {
    name: '@scope/alpha', version: '2.0.0', enabled: true, installed: true, removable: true,
    official: false, availability: 'profile', optional: false, update: 'registry', rows: [], overrides: [],
  }
  let installed = false
  const manager = {
    listBundles: vi.fn(async () => good(installed ? [nativeBundle] : [])),
    installBundle: vi.fn(async (..._args: unknown[]) => { installed = true; return good({ application: 'restart-required' }) }),
    removeBundle: vi.fn(async (..._args: unknown[]) => { installed = false; return good({ application: 'restart-required' }) }),
    setBundleEnabled: vi.fn(async (..._args: unknown[]) => good({ application: 'applied' })),
    cancelInstall: vi.fn(async (..._args: unknown[]) => good({ status: 'cancelled' })),
    ...(withWaitForInstall ? {
      waitForInstall: vi.fn(async (_id: PluginInstallRequestId) => {
        installed = true
        return good({ application: 'restart-required' })
      }),
    } : {}),
  }
  Object.assign(f.client.remote, { pluginManager: manager })
  const options = { localCwd: '/work' } as RemoteOperationsContext['options']
  const presentSlot = new RemotePresentSlot(options)
  const stop = mountRemoteMarketplace({ base: f.options, options, presentSlot })
  cleanups.push(async () => { stop(); presentSlot.dispose(); await f.dispose() })
  const panel = () => f.ctx.mayflyOverlays.list().find(row => row.id === 'mayfly.plugin-market')!
  const context = (row: MayflyOverlayEntry, signal: AbortSignal): MayflyUiEventContext => ({ surfaceId: row.id, source: row.source, revision: row.revision, operationId: 'market-action', signal, report: vi.fn() })
  const act = async (event: MayflyUiActionEvent, signal = new AbortController().signal, row = panel()) => {
    const prepared = await row.events.prepare(event, context(row, signal))
    prepared.publish()
    return prepared.reply
  }
  const open = async (input = '', signal = new AbortController().signal) => { await f.run('plugin', input, signal); await tick(); return panel() }
  return { ...f, manager, stop, panel, act, open }
}

describe('real marketplace command and ordinary overlay boundary', () => {
  it.each(['remove', 'abort'] as const)('retires a marketplace closed during its initial publication without starting later reads: %s', async reason => {
    const f = await fixture()
    const abort = new AbortController()
    const off = f.ctx.mayflyOverlays.subscribe(delta => {
      if (delta.kind !== 'upsert' || delta.entry.id !== 'mayfly.plugin-market') return
      if (reason === 'remove') f.ctx.mayflyOverlays.close(delta.entry.id)
      else abort.abort()
    })
    try {
      await expect(f.run('plugin', '', abort.signal)).resolves.toBe(true)
      await tick()
      expect(f.ctx.mayflyOverlays.list()).toEqual([])
      expect(f.manager.listBundles).not.toHaveBeenCalled()
      expect(mocks.catalog).not.toHaveBeenCalled()
      expect(f.options.notice.set).not.toHaveBeenCalled()
    } finally { off() }
    await f.open()
    expect(JSON.stringify(f.panel().node)).toContain('Native Alpha')
    expect(f.manager.listBundles).toHaveBeenCalledOnce()
    expect(mocks.catalog).toHaveBeenCalledOnce()
  })

  it('replaces the browser on repeated commands, passes width scans across subpages, and preserves native restart feedback', async () => {
    const f = await fixture()
    const old = await f.open()
    const loadingId = old.id
    expect(JSON.stringify(old.node)).toContain('Native Alpha')
    for (const input of ['list', 'updates', 'loaded', 'sources', '', 'info alpha']) {
      await f.open(input)
      expect(f.ctx.mayflyOverlays.list().filter(row => row.id === loadingId)).toHaveLength(1)
      for (const width of [1, 8, 20, 40, 80, 99, 100, 120]) {
        expect(f.render(f.panel().node, width).every(row => visibleWidth(row) <= width)).toBe(true)
      }
    }
    expect(await f.act(activated('install'), new AbortController().signal, old)).toBeUndefined()
    expect(f.manager.installBundle).not.toHaveBeenCalled()
    expect(await f.act(activated('install'))).toMatchObject({ kind: 'accepted', feedback: { severity: 'success', message: 'installed; restart Mayfly and start a new session to apply' } })
    expect(f.manager.installBundle).toHaveBeenCalledWith('@scope/alpha@2.0.0', { enabled: true, requestId: expect.any(String) })
    expect(f.ctx.mayflyStatus.list().find(row => row.id === 'mayfly.plugin-restart')).toBeDefined()
    expect(JSON.stringify(f.panel().node)).toContain('1 change applies after you restart Mayfly')
    for (const width of [1, 8, 20, 40, 80, 99, 100, 120]) expect(f.render(f.panel().node, width).every(row => visibleWidth(row) <= width)).toBe(true)
    await f.open('list')
    expect(await f.act(activated('remove'))).toMatchObject({ kind: 'accepted', feedback: { severity: 'success', message: 'removed; restart Mayfly and start a new session to apply' } })
    expect(f.manager.removeBundle).toHaveBeenCalledWith('@scope/alpha')
    f.stop(); f.stop(); expect(f.ctx.mayflyOverlays.list()).toEqual([])
    expect(f.ctx.mayflyStatus.list()).toEqual([]); expect(await f.run('plugin')).toBe(false)
  })

  it('closes only the local browser on caller cancellation/reconnect without waitForInstall and fences pending acknowledgement', async () => {
    const f = await fixture(false)
    const abort = new AbortController()
    await f.open('', abort.signal); abort.abort()
    expect(f.ctx.mayflyOverlays.list()).toEqual([])
    await f.open('info alpha')
    const pending = Promise.withResolvers<ReturnType<typeof good<{ application: 'restart-required' }>>>()
    f.manager.installBundle.mockReturnValueOnce(pending.promise)
    const operation = f.act(activated('install'))
    await tick(); f.reconnect()
    pending.resolve(good({ application: 'restart-required' }))
    expect(await operation).toBeUndefined()
    await tick()
    expect(f.ctx.mayflyOverlays.list()).toEqual([])
    expect(f.ctx.mayflyStatus.list()).toEqual([])
    expect(f.manager.installBundle).toHaveBeenCalledOnce()
  })

  it('streams bounded live install logs, cancels via cancelInstall(requestId), and recovers via waitForInstall(requestId) on reconnect', async () => {
    const f = await fixture(true)
    await f.open('info alpha')
    const pending = Promise.withResolvers<ReturnType<typeof good<{ application: 'restart-required' }>>>()
    f.manager.installBundle.mockReturnValueOnce(pending.promise)
    const installOp = f.act(activated('install'))
    await tick()
    const reqId = (f.manager.installBundle.mock.calls[0]![1] as { requestId: PluginInstallRequestId }).requestId
    expect(reqId).toEqual(expect.any(String))

    // Foreign requestId events are ignored; matching requestId updates phase & bounded 80-line log tail.
    f.event('plugin-manager/install-state', { requestId: 'foreign-id', phase: 'applying' })
    f.event('plugin-manager/install-state', { requestId: reqId, phase: 'installing', attempt: { registry: 'https://registry.npmjs.org', index: 1, total: 2 } })
    const ninetyLines = Array.from({ length: 90 }, (_, i) => `\x1b[32mline-${String(i)}\x1b[0m`).join('\n')
    f.event('plugin-manager/install-log', { requestId: reqId, jobId: 'j1', argv: ['pnpm'], cwd: '/p', stream: 'stdout', text: ninetyLines })
    const liveJson = JSON.stringify(f.panel().node)
    expect(liveJson).toContain('Registry attempt 1/2')
    expect(liveJson).toContain('line-89')
    expect(liveJson).not.toContain('"line-0\\n')
    for (const width of [1, 8, 20, 40, 80, 120]) {
      expect(f.render(f.panel().node, width).every(row => visibleWidth(row) <= width)).toBe(true)
    }

    // Explicit Cancel invokes cancelInstall(requestId).
    await f.act(activated('cancel-install'))
    expect(f.manager.cancelInstall).toHaveBeenCalledWith(reqId)

    // Reconnect mid-flight joins via waitForInstall(requestId) and settles cleanly!
    f.reconnect()
    await tick()
    expect(f.manager.waitForInstall).toHaveBeenCalledWith(reqId)
    expect(await installOp).toMatchObject({ kind: 'accepted', feedback: { severity: 'success' } })
  })
})
