/** Web provider pickers, friendly official namespaces, and the coupled subagent model allowlist.
 * @module @ephemeral-ai/mayfly/tests/interaction/settings-model-alignments
 */
import Schema from '@deepseek-ai/schemastery'
import { describe, expect, it } from 'vitest'
import type { SettingsDescriptor } from '@deepseek-ai/dsh-settings'
import type { MayflyFormField, MayflySubmittedForm } from '@ephemeral-ai/mayfly-ui'
import { interpolateLocaleMessage } from '../../src/frontend/locale.ts'
import {
  SETTINGS_MODEL_LOCALE, settingsNamespaceLabel, settingsOperations, settingsProjection, SubagentModelsRequiredError, type SettingsChoices,
} from '../../src/interaction/settings-model.ts'

const t = (key: string, values?: Readonly<Record<string, string | number>>) => interpolateLocaleMessage(key, values)
const id = (...path: string[]) => JSON.stringify(path)
const route = (provider: string, model: string) => JSON.stringify({ provider, model })
const project = (ns: string, schema: Schema, value: unknown, choices: SettingsChoices = {}, options: Partial<SettingsDescriptor> = {}, writable = true) =>
  settingsProjection({ ns: ns as never, revision: 0, applies: 'live', autoGenerate: false, schema: schema.toJSON(), value, ...options }, writable, choices, t)
const field = (projection: ReturnType<typeof project>, ...path: string[]): MayflyFormField => projection.bindings.get(id(...path))!.field
const form = (fields: MayflySubmittedForm['fields']): MayflySubmittedForm => ({ pagePath: [], formId: 'settings-form', draftRevision: 1, fields })

const WEB = Schema.object({ searchProvider: Schema.string(), fetchProvider: Schema.string(), other: Schema.string() })
const PROVIDERS: SettingsChoices = {
  webProviders: {
    search: [
      { id: 'deepseek-search', title: 'DeepSeek Search', description: { en: 'Official DeepSeek search', zh: '官方 DeepSeek 搜索' } },
      { id: 'plugin', description: 'Plugin search' },
      { id: 'empty-desc', description: '' },
    ],
    fetch: [{ id: 'local', description: { en: 'Local HTTP fetch', 'zh-CN': '本地 HTTP 抓取' } }],
  },
}
const SUBAGENT = Schema.object({
  enabled: Schema.boolean().default(false),
  allowedModels: Schema.array(Schema.object({ provider: Schema.string(), model: Schema.string() })).default([]),
})
const MODELS: SettingsChoices = { subagentModels: [
  { provider: 'deepseek', model: 'chat', providerName: 'DeepSeek', modelName: 'Chat' },
  { provider: 'deepseek', model: 'reasoner', providerName: 'DeepSeek', modelName: 'Reasoner' },
] }

describe('settings model alignments', () => {
  it('keeps its catalog symmetric, placeholder-exact, banned-term free, and labels only declared namespaces', () => {
    expect(Object.keys(SETTINGS_MODEL_LOCALE.en).sort()).toEqual(Object.keys(SETTINGS_MODEL_LOCALE.zh).sort())
    const banned = ['子 Agent', '思考强度', '思考级别', '提供方']
    for (const [key, value] of Object.entries(SETTINGS_MODEL_LOCALE.zh)) {
      const tokens = (text: string) => [...text.matchAll(/\{([A-Za-z][A-Za-z0-9_]*)\}/gu)].map(match => match[1]!).sort()
      expect(tokens(value)).toEqual(tokens(key))
      for (const term of banned) expect(value).not.toContain(term)
    }
    expect(settingsNamespaceLabel('session-log-deepseek', t)).toBe('Session log upload')
    expect(settingsNamespaceLabel('subagent-model-selection-settings', t)).toBe('Subagent models')
    expect(settingsNamespaceLabel('shell', t)).toBe('shell')
  })

  it('offers Auto plus registered providers, resolves localized descriptions, keeps unregistered ids selectable, and unsets on Auto', () => {
    const projection = project('web', WEB, { searchProvider: 'gone' }, PROVIDERS, { user: { searchProvider: 'gone' } })
    expect(field(projection, 'searchProvider')).toMatchObject({
      kind: 'select', label: 'Web search provider', value: '"gone"', origin: 'explicit', resetValue: '""', help: 'Auto lets the Host pick a registered provider for each search.',
      options: [
        { id: '""', label: 'Auto' },
        { id: '"deepseek-search"', label: 'DeepSeek Search', body: 'Official DeepSeek search' },
        { id: '"plugin"', label: 'plugin', body: 'Plugin search' },
        { id: '"empty-desc"', label: 'empty-desc' },
        { id: '"gone"', label: 'gone (not registered)' },
      ],
    })
    expect(field(projection, 'fetchProvider')).toMatchObject({ kind: 'select', value: '""', options: [{ id: '""' }, { id: '"local"', label: 'local', body: 'Local HTTP fetch' }] })
    expect(field(projection, 'other')).toMatchObject({ kind: 'input' })
    const selectedZh = project('web', WEB, { searchProvider: 'deepseek-search', fetchProvider: 'local' }, { ...PROVIDERS, locale: 'zh' })
    expect(field(selectedZh, 'searchProvider')).toMatchObject({ help: '官方 DeepSeek 搜索' })
    expect(field(selectedZh, 'fetchProvider')).toMatchObject({ help: '本地 HTTP 抓取' })
    const fallbackEn = project('web', WEB, { searchProvider: 'only-en' }, { locale: 'zh', webProviders: { search: [{ id: 'only-en', description: { en: 'English fallback' } }], fetch: [] } })
    expect(field(fallbackEn, 'searchProvider')).toMatchObject({ help: 'English fallback' })
    expect(settingsOperations(projection, form([
      { id: id('searchProvider'), change: 'set', value: '""' },
      { id: id('fetchProvider'), change: 'set', value: '"local"' },
    ]))).toEqual([{ op: 'unset', path: ['searchProvider'] }, { op: 'set', path: ['fetchProvider'], value: 'local' }])
    expect(field(project('web', WEB, {}, PROVIDERS, { base: { fetchProvider: 'local' } }), 'fetchProvider')).toMatchObject({ value: '""', resetValue: '"local"' })
  })

  it('degrades provider fields to plain text until the Host reports providers', () => {
    expect(field(project('web', WEB, { searchProvider: 'x' }), 'searchProvider')).toMatchObject({ kind: 'input', value: 'x' })
    expect(field(project('other', WEB, {}, PROVIDERS), 'searchProvider')).toMatchObject({ kind: 'input' })
  })

  it('labels the session log namespace with its consent note', () => {
    const projection = project('session-log-deepseek', Schema.object({ enabled: Schema.boolean().default(true), maxBytes: Schema.number().default(8) }), {})
    expect(field(projection, 'enabled')).toMatchObject({ kind: 'toggle', label: 'Upload session logs to DeepSeek', help: expect.stringContaining('consent') })
    expect(field(projection, 'maxBytes')).toMatchObject({ kind: 'number', label: 'Maximum upload size (bytes)' })
  })

  it('projects allowed routes from the catalog, keeps stored routes the catalog dropped, and disables without a catalog', () => {
    const stored = { enabled: true, allowedModels: [{ model: 'chat', provider: 'deepseek' }, { provider: 'old', model: 'm' }, 'junk'] }
    const projection = project('subagent-model-selection-settings', SUBAGENT, stored, MODELS)
    expect(field(projection, 'allowedModels')).toMatchObject({
      kind: 'multiselect', label: 'Allowed subagent models', disabled: false, value: [route('deepseek', 'chat'), route('old', 'm')], resetValue: [],
      options: [{ id: route('deepseek', 'chat'), label: 'DeepSeek · Chat' }, { id: route('deepseek', 'reasoner'), label: 'DeepSeek · Reasoner' }, { id: route('old', 'm'), label: 'old/m (unavailable)' }],
    })
    expect(field(projection, 'enabled')).toMatchObject({ label: 'Let agents choose subagent models' })
    const offline = field(project('subagent-model-selection-settings', SUBAGENT, { enabled: false, allowedModels: [{ provider: 'p', model: 'm' }, { provider: 'p', model: 'm' }] }), 'allowedModels')
    expect(offline).toMatchObject({ disabled: true, disabledReason: 'Model catalog unavailable', value: [route('p', 'm'), route('p', 'm')], options: [{ id: route('p', 'm') }] })
    expect(field(project('subagent-model-selection-settings', SUBAGENT, { allowedModels: 'bad' }, MODELS), 'allowedModels')).toMatchObject({ value: [] })
  })

  it('writes the switch and routes together and refuses enabling with no route', () => {
    const projection = project('subagent-model-selection-settings', SUBAGENT, { enabled: false, allowedModels: [] }, MODELS)
    expect(() => settingsOperations(projection, form([{ id: id('enabled'), change: 'set', value: true }]))).toThrow(SubagentModelsRequiredError)
    expect(settingsOperations(projection, form([
      { id: id('enabled'), change: 'set', value: true },
      { id: id('allowedModels'), change: 'set', value: [route('deepseek', 'chat')] },
    ]))).toEqual([{ op: 'set', path: ['enabled'], value: true }, { op: 'set', path: ['allowedModels'], value: [{ provider: 'deepseek', model: 'chat' }] }])
    const enabled = project('subagent-model-selection-settings', SUBAGENT, { enabled: true, allowedModels: [{ provider: 'deepseek', model: 'chat' }] }, MODELS)
    expect(settingsOperations(enabled, form([{ id: id('allowedModels'), change: 'set', value: [route('deepseek', 'reasoner')] }])))
      .toEqual([{ op: 'set', path: ['enabled'], value: true }, { op: 'set', path: ['allowedModels'], value: [{ provider: 'deepseek', model: 'reasoner' }] }])
    expect(() => settingsOperations(enabled, form([{ id: id('allowedModels'), change: 'set', value: [] }]))).toThrow('Choose at least one subagent model')
    expect(() => settingsOperations(enabled, form([{ id: id('allowedModels'), change: 'reset' }]))).toThrow(SubagentModelsRequiredError)
    expect(settingsOperations(enabled, form([{ id: id('enabled'), change: 'reset' }, { id: id('allowedModels'), change: 'unchanged' }])))
      .toEqual([{ op: 'set', path: ['enabled'], value: false }, { op: 'set', path: ['allowedModels'], value: [{ provider: 'deepseek', model: 'chat' }] }])
    expect(settingsOperations(enabled, form([{ id: id('allowedModels'), change: 'unchanged' }]))).toEqual([])
  })

  it('leaves partial or foreign allowlist namespaces as ordinary fields', () => {
    const partial = project('subagent-model-selection-settings', Schema.object({ enabled: Schema.boolean() }), {})
    expect(settingsOperations(partial, form([{ id: id('enabled'), change: 'set', value: true }]))).toEqual([{ op: 'set', path: ['enabled'], value: true }])
    const foreign = project('other', SUBAGENT, { allowedModels: [] }, MODELS)
    expect(foreign.bindings.has(id('allowedModels'))).toBe(false)
  })
})
