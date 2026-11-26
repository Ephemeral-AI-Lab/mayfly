/** Settings rail wiring for web provider pickers, the model catalog, and coupled allowlist writes.
 * @module @ephemeral-ai/mayfly/tests/app/settings-alignments
 */
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteAccessFrame } from '@deepseek-ai/dsh-api-remote-access/types'
import Schema from '@deepseek-ai/schemastery'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-api-remotes/client'
import { RemoteSettingsController } from '../../src/app/features/settings.ts'
import type { SettingsLocalizedText } from '../../src/interaction/settings-model.ts'
import { configurationFixture, deferred, namespace, schemaJson } from './configuration-fixture.ts'

const mocks = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: mocks.open }))
const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup() })

const route = (provider: string, model: string) => JSON.stringify({ provider, model })
const web = namespace('web', { schema: schemaJson(Schema.object({ searchProvider: Schema.string(), fetchProvider: Schema.string() })), value: { searchProvider: 'deepseek-search' } })
const subagent = (value: SettingsNamespaceView['value'] = { enabled: false, allowedModels: [] }) => namespace('subagent-model-selection-settings', {
  schema: schemaJson(Schema.object({ enabled: Schema.boolean().default(false), allowedModels: Schema.array(Schema.object({ provider: Schema.string(), model: Schema.string() })).default([]) })),
  value,
})
const providers = (search: readonly { id: string, title?: string, description?: SettingsLocalizedText }[] = [
  { id: 'deepseek-search', title: 'DeepSeek Search', description: { en: 'Official DeepSeek search', zh: '官方 DeepSeek 搜索' } },
]) => ({ ok: true, value: { search, fetch: [{ id: 'local' }] } })
const catalog = (models = [{ id: 'chat', name: 'Chat' }]) => ({ ok: true, value: { default: { provider: 'deepseek', model: 'chat' }, routableProviders: ['deepseek'], groups: [{ id: 'deepseek', name: 'DeepSeek', models }], failures: [] } })

function fixture(namespaces = [web, subagent()], mounted = true) {
  const test = configurationFixture(mocks.open, { namespaces })
  const listProviders = vi.fn(async (): Promise<unknown> => providers())
  const modelCatalog = vi.fn(async (): Promise<unknown> => catalog())
  if (mounted) Object.assign(test.client.remote as object, { web: { listProviders }, session: { modelCatalog } })
  const controller = new RemoteSettingsController(test.context)
  cleanups.push(() => { controller.dispose(); test.dispose() })
  const submit = (ns: string, fields: readonly unknown[], source = test.browser().source!()) => test.act({
    kind: 'submit', submission: { source, forms: [{ pagePath: [{ controlId: 'namespaces', itemId: ns }], formId: 'settings-form', draftRevision: 1, fields }] },
  })
  return { ...test, controller, listProviders, modelCatalog, submit }
}

describe('settings rail official alignments', () => {
  it('shows registered web providers, localized descriptions, and friendly namespace labels in both locales', async () => {
    const test = fixture([web, subagent(), namespace('session-log-deepseek', { schema: schemaJson(Schema.object({ enabled: Schema.boolean().default(true) })), value: {} })])
    await test.controller.open()
    const wire = test.render()
    expect(wire).toContain('DeepSeek Search')
    expect(wire).toContain('Official DeepSeek search')
    expect(wire).toContain('Web search provider')
    expect(wire).toContain('"label":"Session log upload"')
    expect(wire).toContain('"label":"Subagent models"')
    expect(wire).toContain('DeepSeek · Chat')
    test.locale.setPreference('zh')
    const zhWire = test.render()
    expect(zhWire).toContain('会话日志上传')
    expect(zhWire).toContain('网页搜索提供商')
    expect(zhWire).toContain('官方 DeepSeek 搜索')
    expect(zhWire).toContain('自动')
  })

  it('clears a provider override when Auto is chosen', async () => {
    const test = fixture()
    await test.controller.open()
    expect(await test.submit('web', [{ id: '["searchProvider"]', change: 'set', value: '""' }, { id: '["fetchProvider"]', change: 'set', value: '"local"' }])).toMatchObject({ kind: 'accepted' })
    expect(test.mutate).toHaveBeenCalledExactlyOnceWith('web', [{ op: 'unset', path: ['searchProvider'] }, { op: 'set', path: ['fetchProvider'], value: 'local' }], 7)
  })

  it('refetches providers on web/providers-changed, fences stale reads, and cleans up on close, reconnect, or dispose', async () => {
    const test = fixture()
    await test.controller.open()
    const stale = deferred<unknown>()
    test.listProviders.mockReturnValueOnce(stale.promise)
    test.emit('web/providers-changed')
    test.listProviders.mockResolvedValueOnce(providers([{ id: 'fresh', title: 'Fresh Search' }]))
    test.emit('web/providers-changed')
    await vi.waitFor(() => { expect(test.render()).toContain('Fresh Search') })
    stale.resolve(providers([{ id: 'stale', title: 'Stale Search' }]))
    await Promise.resolve(); await Promise.resolve()
    expect(test.render()).not.toContain('Stale Search')
    expect(test.opened[0]!.refresh).toHaveBeenCalled()
    expect(test.modelCatalog).toHaveBeenCalledOnce()
    test.reconnect()
    expect(test.events.get('web/providers-changed')?.size).toBe(0)
    await test.controller.open()
    expect(test.events.get('web/providers-changed')?.size).toBe(1)
    test.controller.dispose()
    expect(test.events.get('web/providers-changed')?.size).toBe(0)
  })

  it('reloads the model catalog only on an explicit refresh', async () => {
    const test = fixture()
    await test.controller.open()
    test.modelCatalog.mockResolvedValueOnce(catalog([{ id: 'chat', name: 'Chat' }, { id: 'reasoner', name: 'Reasoner' }]))
    await test.submit('web', [])
    expect(test.modelCatalog).toHaveBeenCalledOnce()
    expect(await test.act({ kind: 'activate', actionId: 'refresh' })).toEqual({ kind: 'completed' })
    expect(test.modelCatalog).toHaveBeenCalledTimes(2)
    expect(test.render()).toContain('DeepSeek · Reasoner')
  })

  it('degrades to plain fields and a disabled allowlist when web and the model catalog are unavailable', async () => {
    for (const mounted of [false, true]) {
      const test = fixture([web, subagent({ enabled: true, allowedModels: [{ provider: 'p', model: 'm' }] })], mounted)
      if (mounted) {
        test.listProviders.mockResolvedValueOnce({ ok: false, error: { code: 'remote/unavailable', message: 'no web' } })
        test.modelCatalog.mockResolvedValueOnce({ ok: false, error: { code: 'remote/unavailable', message: 'no catalog' } })
      }
      await test.controller.open()
      const wire = test.render()
      expect(wire).toContain('Model catalog unavailable')
      expect(wire).toContain('p/m (unavailable)')
      expect(wire).toContain('"kind":"input"')
      expect(wire).not.toContain('"label":"Auto"')
      expect(test.notice.set).not.toHaveBeenCalled()
    }
  })

  it('saves the switch and routes in one mutation and refuses enabling with no model', async () => {
    const test = fixture()
    await test.controller.open()
    const refused = await test.submit('subagent-model-selection-settings', [{ id: '["enabled"]', change: 'set', value: true }])
    expect(refused).toMatchObject({ kind: 'failed', message: 'Choose at least one subagent model before turning on model selection' })
    expect(test.mutate).not.toHaveBeenCalled()
    expect(await test.submit('subagent-model-selection-settings', [
      { id: '["enabled"]', change: 'set', value: true }, { id: '["allowedModels"]', change: 'set', value: [route('deepseek', 'chat')] },
    ])).toMatchObject({ kind: 'accepted' })
    expect(test.mutate).toHaveBeenCalledExactlyOnceWith('subagent-model-selection-settings', [
      { op: 'set', path: ['enabled'], value: true }, { op: 'set', path: ['allowedModels'], value: [{ provider: 'deepseek', model: 'chat' }] },
    ], 7)
  })

  it('gates settings writes and renders read-only title when remoteAccess denies settings/mutate', async () => {
    const test = configurationFixture(mocks.open, { namespaces: [web] })
    let emitFrame!: (frame: RemoteAccessFrame) => void
    Object.assign(test.client.remote as object, {
      web: { listProviders: vi.fn(async () => providers()) },
      session: { modelCatalog: vi.fn(async () => catalog()) },
      remoteAccess: {
        follow: (signal: AbortSignal) => ({
          async *[Symbol.asyncIterator]() {
            const queue: RemoteAccessFrame[] = []
            let wake = (): void => {}
            emitFrame = frame => { queue.push(frame); wake() }
            signal.addEventListener('abort', () => { wake() }, { once: true })
            while (!signal.aborted) {
              if (queue.length === 0) await new Promise<void>(resolve => { wake = resolve })
              if (signal.aborted) return
              while (queue.length > 0) yield queue.shift()!
            }
          },
        }),
      },
      $stream: (options: RemoteStreamOptions<RemoteAccessFrame>) =>
        new RemoteStream<RemoteAccessFrame>({ generation: { getSnapshot: () => 1 } } as never, options),
    })
    const controller = new RemoteSettingsController(test.context)
    cleanups.push(() => { controller.dispose(); test.dispose() })
    await new Promise<void>(resolve => setImmediate(resolve))
    emitFrame({ type: 'baseline', owner: false, grants: [{ resource: { kind: 'global' }, actions: ['settings/describe'] }] })
    await new Promise<void>(resolve => setImmediate(resolve))

    await controller.open()
    expect(test.render()).toContain('Settings (read-only)')

    emitFrame({ type: 'upsert', grant: { resource: { kind: 'global' }, actions: ['settings/describe', 'settings/mutate'] } })
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(test.render()).toContain('"title":"Settings"')
  })
})
