/** Native schema projection and path-addressed writes for settings forms.
 * @module @ephemeral-ai/mayfly/interaction/settings-model
 */
import Schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import type { SettingsDescriptor, SettingsPathOp } from '@deepseek-ai/dsh-settings'
import { ui, type MayflyFieldValue, type MayflyFormField, type MayflyPagePath, type MayflySubmittedForm, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyLocaleCatalog, MayflyLocaleId, MayflyTranslate } from '../frontend/locale.ts'
import { themeLabel } from './theme-names.ts'

const LABELS: Readonly<Record<string, string>> = {
  'locale.preference': 'Language', 'mayfly.updateCheck': 'Update check', 'mayfly.updateChannel': 'Update channel',
  'mayfly.language': 'Language', 'mayfly.theme': 'Theme',
  'mayfly.transcriptView': 'Work details',
  'mayfly.windowTurns': 'Transcript window (turns)',
  'mayfly.expandTurns': 'Ctrl+O range (turns)', 'mayfly.userFoldLines': 'User fold lines', 'mayfly.userFoldChars': 'User fold chars',
  'mayfly.editorCommand': 'External editor', 'mayfly.pasteImageBackend': 'Paste backend', 'mayfly.marketIndexUrl': 'Plugin market index',
  'mayfly.glyphs': 'Glyphs', 'mayfly.monochrome': 'Monochrome', 'mayfly.reducedMotion': 'Reduced motion', 'mayfly.quietHints': 'Quiet hints', 'mayfly.viewHistory': 'View history', 'mayfly.startup': 'On start', 'mayfly.mouse': 'Mouse',
  'shell.timeoutMs': 'Shell timeout (ms)', 'shell.maxTimeoutMs': 'Shell max timeout (ms)', 'shell.maxOutputBytes': 'Shell max output (bytes)',
  'shell.maxSpillBytes': 'Shell spill budget (bytes)', 'shell.graceMs': 'Shell grace (ms)',
  'agent-loop.maxParallelToolCalls': 'Max parallel tool calls', 'agent-default-model.reasoningEffort': 'Default reasoning effort',
  'llm-deepseek.thinking': 'DeepSeek thinking', 'web-search-deepseek.maxUses': 'Web search max uses',
  'web-search-deepseek.maxTokens': 'Web search max tokens', 'permission.defaultPreset': 'Default permission preset',
  'agent-preset-registry.default': 'Default agent preset', 'agent-preset-registry.selectedDefault': 'Default agent preset',
  'mayfly.keybindings': 'Key bindings',
  'mayfly.prices': 'Token prices', 'mayfly.usdCnyRate': 'CNY per USD', 'mayfly.lowBalanceCny': 'Low balance (CNY)', 'mayfly.lowBalanceUsd': 'Low balance (USD)',
  'web.searchProvider': 'Web search provider', 'web.fetchProvider': 'Web fetch provider',
  'session-log-deepseek.enabled': 'Upload session logs to DeepSeek', 'session-log-deepseek.maxBytes': 'Maximum upload size (bytes)',
  'subagent-model-selection-settings.enabled': 'Let agents choose subagent models', 'subagent-model-selection-settings.allowedModels': 'Allowed subagent models',
}

/** Rail labels of namespaces whose raw id reads poorly; other namespaces show their id. */
const NAMESPACE_LABELS: Readonly<Record<string, string>> = {
  'session-log-deepseek': 'Session log upload',
  'subagent-model-selection-settings': 'Subagent models',
}

/** One muted line under a focused field, by setting path. */
const HELP: Readonly<Record<string, string>> = {
  'session-log-deepseek.enabled': 'Sends this Host\'s session event logs with official DeepSeek API requests. Keep it on only if you consent to sharing conversation logs with DeepSeek.',
  'session-log-deepseek.maxBytes': 'Largest session log portion one DeepSeek request carries; later requests continue the upload.',
  'subagent-model-selection-settings.enabled': 'New top-level sessions may start subagents on the allowed models below. Choose at least one model before turning it on.',
  'subagent-model-selection-settings.allowedModels': 'Exact provider and model routes new sessions may give to subagents.',
  'web.searchProvider': 'Auto lets the Host pick a registered provider for each search.',
  'web.fetchProvider': 'Auto lets the Host pick a registered provider for each fetch.',
  'mayfly.mouse': 'Mouse wheel and click handling; Off disables terminal mouse capture so native selection works without Shift.',
}

/** Strings this module adds beyond the shared interaction catalog. */
const SETTINGS_MODEL_ZH = Object.freeze({
  'Web search provider': '网页搜索提供商',
  'Web fetch provider': '网页抓取提供商',
  'Upload session logs to DeepSeek': '向 DeepSeek 上传会话日志',
  'Maximum upload size (bytes)': '单次上传上限（字节）',
  'Let agents choose subagent models': '允许代理选择子代理模型',
  'Allowed subagent models': '允许的子代理模型',
  'Session log upload': '会话日志上传',
  'Subagent models': '子代理模型',
  'Sends this Host\'s session event logs with official DeepSeek API requests. Keep it on only if you consent to sharing conversation logs with DeepSeek.': '随官方 DeepSeek API 请求发送此 Host 的会话事件日志。仅在你同意与 DeepSeek 共享对话日志时保持开启。',
  'Largest session log portion one DeepSeek request carries; later requests continue the upload.': '单个 DeepSeek 请求携带的最大会话日志片段；后续请求会继续上传。',
  'New top-level sessions may start subagents on the allowed models below. Choose at least one model before turning it on.': '新的顶层会话可以用下方允许的模型启动子代理。开启前请至少选择一个模型。',
  'Exact provider and model routes new sessions may give to subagents.': '新会话可以分配给子代理的具体提供商与模型路由。',
  'Auto lets the Host pick a registered provider for each search.': '自动：由 Host 为每次搜索选择已注册的提供商。',
  'Auto lets the Host pick a registered provider for each fetch.': '自动：由 Host 为每次抓取选择已注册的提供商。',
  '{value} (not registered)': '{value}（未注册）',
  '{value} (unavailable)': '{value}（不可用）',
  'Model catalog unavailable': '模型目录不可用',
  'Choose at least one subagent model before turning on model selection': '开启模型选择前请至少选择一个子代理模型',
  'Settings (read-only)': '设置（只读）',
  'Mouse': '鼠标',
  'Mouse wheel and click handling; Off disables terminal mouse capture so native selection works without Shift.': '终端鼠标滚轮与点击支持；关闭后停止终端鼠标捕获，无需按住 Shift 即可原生选中文本。',
  'On': '开启',
  'Scroll only': '仅滚轮',
  'Off': '关闭',
})

/** Namespace of {@link SETTINGS_MODEL_LOCALE}, registered by the settings rail owner. */
export const SETTINGS_MODEL_LOCALE_NAMESPACE = 'mayfly.settings'

/** Catalog for the labels, help lines, and options this projection adds. */
export const SETTINGS_MODEL_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(SETTINGS_MODEL_ZH).map(key => [key, key]))),
  zh: SETTINGS_MODEL_ZH,
})

/** Namespace holding the Host-owned subagent model allowlist. */
export const SUBAGENT_MODEL_SELECTION_NS = 'subagent-model-selection-settings'
const ENABLED_FIELD = JSON.stringify(['enabled'])
const ALLOWED_FIELD = JSON.stringify(['allowedModels'])

/** A submission that would enable subagent model selection with no allowed model. */
export class SubagentModelsRequiredError extends Error {
  constructor() { super('Choose at least one subagent model before turning on model selection') }
}

/** Display labels of select options by setting path; other options show their value. */
const OPTION_LABELS: Readonly<Record<string, (value: string, t: MayflyTranslate) => string>> = {
  'mayfly.theme': themeLabel,
  'mayfly.startup': (value, t) => t(value === 'splash' ? 'Splash' : 'Conversation'),
  'mayfly.language': (value, t) => value === 'en' ? 'English' : value === 'zh' ? '简体中文' : value === 'system' ? t('Auto') : value,
  'mayfly.mouse': (value, t) => value === 'on' ? t('On') : value === 'scroll' ? t('Scroll only') : value === 'off' ? t('Off') : value,
}

interface SettingBinding {
  readonly path: readonly string[]
  readonly field: MayflyFormField
  readonly encoded: boolean
  /** An empty string selection clears the override instead of storing `''`. */
  readonly emptyUnsets?: boolean
}
export interface SettingsProjection { readonly ns: string, readonly node: MayflyUiNode, readonly bindings: ReadonlyMap<string, SettingBinding>, readonly revision: string }
/** Localized text returned by official Host provider descriptors. */
export type SettingsLocalizedText = string | { readonly en: string, readonly [locale: string]: string | undefined }
/** One registered web provider offered by a provider picker. */
export interface SettingsWebProvider { readonly id: string, readonly title?: string, readonly description?: SettingsLocalizedText }
/** One exact model route the subagent allowlist can authorize. */
export interface SettingsModelRoute { readonly provider: string, readonly model: string, readonly providerName: string, readonly modelName: string }
export interface SettingsChoices {
  readonly locale?: MayflyLocaleId
  readonly permission?: readonly string[]
  readonly agentPresets?: readonly string[]
  /** Registered web providers by capability; absent while the Host does not report them. */
  readonly webProviders?: { readonly search: readonly SettingsWebProvider[], readonly fetch: readonly SettingsWebProvider[] }
  /** Current adapter model routes; absent while the catalog is unavailable. */
  readonly subagentModels?: readonly SettingsModelRoute[]
}

function localizedDescription(text: SettingsLocalizedText | undefined, locale: MayflyLocaleId = 'en'): string | undefined {
  if (text === undefined) return undefined
  const resolved = typeof text === 'string' ? text : locale === 'zh' ? text.zh ?? text['zh-CN'] ?? text.en : text.en
  return resolved === '' ? undefined : resolved
}

/** Stable option id of one exact route, independent of stored key order. */
function routeId(route: { readonly provider: string, readonly model: string }): string {
  return JSON.stringify({ provider: route.provider, model: route.model })
}

function storedRoutes(value: unknown): { provider: string, model: string }[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(item => {
    const provider = property(item, 'provider')
    const model = property(item, 'model')
    return typeof provider === 'string' && typeof model === 'string' ? [{ provider, model }] : []
  })
}

/**
 * Rail label of one settings namespace.
 * @param ns - namespace id.
 * @param t - translator resolving this module's catalog.
 * @returns the friendly label, or the id when none is declared.
 */
export function settingsNamespaceLabel(ns: string, t: MayflyTranslate): string {
  const label = NAMESPACE_LABELS[ns]
  return label === undefined ? ns : t(label)
}

function property(value: unknown, key: string): unknown {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined
}

function scalar(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)
}

function candidates(schema: Schema): readonly (string | number | boolean | null)[] | undefined {
  if (schema.type === 'const') return scalar(schema.value) ? [schema.value] : undefined
  if (schema.type !== 'union' || schema.list === undefined) return undefined
  // A transform branch reads values that are not options (a stored value since removed), so it offers none.
  const values = schema.list.filter(item => item.type !== 'transform').map(item => item.type === 'const' && scalar(item.value) ? { value: item.value } : undefined)
  return values.every(item => item !== undefined) ? values.map(item => item!.value) : undefined
}

/**
 * Candidate options plus any stored off-list scalar, so a drifted value stays
 * readable and selectable instead of surfacing its raw `JSON.stringify` id and
 * failing save validation for a selection the user cannot see.
 */
function optionEntries(options: readonly (string | number | boolean | null)[], stored: readonly unknown[], label: (value: string | number | boolean | null) => string = String): readonly { readonly id: string, readonly label: string }[] {
  const entries: { id: string, label: string }[] = options.map(value => ({ id: JSON.stringify(value), label: label(value) }))
  const seen = new Set(entries.map(entry => entry.id))
  for (const value of stored) {
    if (!scalar(value)) continue
    const id = JSON.stringify(value)
    if (seen.has(id)) continue
    seen.add(id)
    entries.push({ id, label: String(value) })
  }
  return entries
}

/** Project only declared scalar fields; unsupported containers never expose raw values or secrets. */
export function settingsProjection(descriptor: SettingsDescriptor, writable: boolean, choices: SettingsChoices, t: MayflyTranslate, pagePath: MayflyPagePath = []): SettingsProjection {
  const root = new Schema(descriptor.schema as Partial<Schema>)
  const bindings = new Map<string, SettingBinding>()
  const readonly: MayflyUiNode[] = []
  const active = new Set<Schema>()
  const visit = (schema: Schema, path: readonly string[], value: unknown, user: unknown, inherited: unknown, parentDisabled = false): void => {
    if (schema.meta.hidden) return
    const disabled = parentDisabled || schema.meta.disabled === true || !writable
    let fallback: unknown
    let resettable = true
    try { fallback = schema(inherited) } catch { fallback = inherited ?? schema.meta.default; resettable = false }
    const key = [...path].join('.')
    const label = t(LABELS[`${descriptor.ns}.${key}`] ?? key)
    const helpKey = HELP[`${descriptor.ns}.${key}`]
    const help = helpKey === undefined ? {} : { help: t(helpKey) }
    if (schema.type === 'object' && schema.meta.role !== 'secret' && !active.has(schema) && path.length < 16) {
      active.add(schema)
      for (const [key, child] of Object.entries(schema.dict ?? {})) visit(child, [...path, key], property(value, key), property(user, key), property(fallback, key), disabled)
      active.delete(schema)
      return
    }
    const id = JSON.stringify(path)
    const origin = user === undefined ? 'inherited' as const : 'explicit' as const
    const base = { id, label, origin, disabled, required: schema.meta.required === true, ...help }
    let field: MayflyFormField | undefined
    let encoded = false
    let emptyUnsets = false
    const webCapability = descriptor.ns !== 'web' ? undefined : key === 'searchProvider' ? 'search' as const : key === 'fetchProvider' ? 'fetch' as const : undefined
    const webProviders = webCapability === undefined ? undefined : choices.webProviders?.[webCapability]
    const dynamicKind = descriptor.ns === 'permission' && key === 'defaultPreset' ? 'permission' : descriptor.ns === 'agent-preset-registry' && (key === 'default' || key === 'selectedDefault') ? 'agentPresets' : undefined
    const dynamic = dynamicKind === undefined ? undefined : choices[dynamicKind] ?? []
    const options = dynamic ?? candidates(schema)
    const labelOf = OPTION_LABELS[`${descriptor.ns}.${key}`]
    const optionLabel = (value: string | number | boolean | null): string => labelOf === undefined ? String(value) : labelOf(String(value), t)
    if (webProviders !== undefined && schema.type === 'string' && schema.meta.role !== 'secret') {
      /* `''` stands for Auto: selecting it clears the override so the Host picks a provider. */
      encoded = true
      emptyUnsets = true
      const stored = typeof value === 'string' ? value : ''
      const options = [{ id: '""', label: t('Auto') }, ...webProviders.map(provider => {
        const description = localizedDescription(provider.description, choices.locale)
        return { id: JSON.stringify(provider.id), label: provider.title ?? provider.id, ...description === undefined ? {} : { body: description } }
      })]
      if (!options.some(option => option.id === JSON.stringify(stored))) options.push({ id: JSON.stringify(stored), label: t('{value} (not registered)', { value: stored }) })
      const selectedDescription = stored === '' ? undefined : localizedDescription(webProviders.find(provider => provider.id === stored)?.description, choices.locale)
      field = {
        ...base, ...selectedDescription === undefined ? {} : { help: selectedDescription },
        kind: 'select', value: JSON.stringify(stored), options, ...resettable ? { resetValue: JSON.stringify(typeof fallback === 'string' ? fallback : '') } : {},
      }
    } else if (descriptor.ns === SUBAGENT_MODEL_SELECTION_NS && key === 'allowedModels' && schema.type === 'array') {
      encoded = true
      const catalog = choices.subagentModels
      const selected = storedRoutes(value)
      const options = (catalog ?? []).map(route => ({ id: routeId(route), label: `${route.providerName} · ${route.modelName}` }))
      const known = new Set(options.map(option => option.id))
      for (const route of selected) {
        if (known.has(routeId(route))) continue
        known.add(routeId(route))
        options.push({ id: routeId(route), label: t('{value} (unavailable)', { value: `${route.provider}/${route.model}` }) })
      }
      field = {
        ...base, kind: 'multiselect', disabled: disabled || catalog === undefined, ...catalog === undefined ? { disabledReason: t('Model catalog unavailable') } : {},
        value: selected.map(routeId), options, ...resettable ? { resetValue: storedRoutes(fallback).map(routeId) } : {},
      }
    } else if (schema.meta.role === 'secret') {
      if (schema.type === 'string') field = { kind: 'secret', id, label, disabled, value: '', resetValue: '', placeholder: t(descriptor.secrets?.some(secret => secret.set && JSON.stringify(secret.path) === id) ? 'Configured; leave unchanged' : 'Not configured') }
    } else if (options !== undefined) {
      encoded = true
      field = { ...base, disabled: disabled || dynamicKind !== undefined && choices[dynamicKind] === undefined, kind: 'select', value: value === undefined || !scalar(value) ? null : JSON.stringify(value), options: optionEntries(options, value === undefined ? [] : [value], optionLabel), ...resettable ? { resetValue: fallback === undefined ? null : JSON.stringify(fallback) } : {} }
    } else if (schema.type === 'array' && schema.inner !== undefined && candidates(schema.inner) !== undefined) {
      encoded = true
      field = { ...base, kind: 'multiselect', value: Array.isArray(value) ? value.filter(scalar).map(value => JSON.stringify(value)) : [], options: optionEntries(candidates(schema.inner)!, Array.isArray(value) ? value : []), ...resettable ? { resetValue: (fallback as unknown[]).filter(scalar).map(value => JSON.stringify(value)) } : {}, ...schema.meta.min === undefined ? {} : { minSelected: schema.meta.min }, ...schema.meta.max === undefined ? {} : { maxSelected: schema.meta.max } }
    } else if (schema.type === 'string') {
      field = { ...base, kind: schema.meta.role === 'textarea' ? 'textarea' : 'input', value: typeof value === 'string' ? value : '', ...resettable ? { resetValue: typeof fallback === 'string' ? fallback : '' } : {}, ...schema.meta.min === undefined ? {} : { minLength: schema.meta.min }, ...schema.meta.max === undefined ? {} : { maxLength: schema.meta.max } }
    } else if (schema.type === 'number') {
      field = { ...base, kind: 'number', value: typeof value === 'number' ? value : null, ...resettable ? { resetValue: typeof fallback === 'number' ? fallback : null } : {}, ...schema.meta.min === undefined ? {} : { min: schema.meta.min }, ...schema.meta.max === undefined ? {} : { max: schema.meta.max }, ...schema.meta.step === undefined ? {} : { step: schema.meta.step } }
    } else if (schema.type === 'boolean') {
      /* A toggle carries the unset state itself: an absent value reads `[not set]` until it is switched. */
      field = { ...base, kind: 'toggle', value: typeof value === 'boolean' ? value : schema.meta.required === true ? false : null, ...resettable ? { resetValue: typeof fallback === 'boolean' ? fallback : null } : {} }
    }
    if (field === undefined) {
      readonly.push(ui.fields([{ label: label || String(descriptor.ns), value: [{ text: t('Managed in settings file'), tone: 'muted' }] }]))
      return
    }
    bindings.set(id, { path, field, encoded, ...emptyUnsets ? { emptyUnsets } : {} })
  }
  visit(root, [], descriptor.value, descriptor.user, descriptor.base)
  // A raw section revision does not cover a new schema or composition base.
  const revision = createHash('sha256').update(JSON.stringify([...bindings.values()].map(({ field }) => [
    field.id, field.kind, field.value, field.origin, field.disabled, field.required, field.resetValue,
    'options' in field ? field.options.map(option => option.id) : undefined,
    field.kind === 'number' ? [field.min, field.max, field.step] : field.kind === 'multiselect' ? [field.minSelected, field.maxSelected] : 'minLength' in field || 'maxLength' in field ? [field.minLength, field.maxLength] : undefined,
  ]))).digest('hex')
  return { ns: descriptor.ns, bindings, revision, node: ui.stack.column([
    ui.form({ id: 'settings-form', fields: [...bindings.values()].map(binding => binding.field), enterSubmits: 'save', submitOnLastField: true }),
    ...readonly,
    ui.actions({ id: 'settings-actions', items: [
      { id: 'save', label: t('Save'), hintLabel: t('save'), semantic: 'save', hidden: true, intent: 'primary', submit: [{ pagePath, formId: 'settings-form' }], disabled: !writable || bindings.size === 0 },
      { id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh', hidden: true },
    ] }),
  ]) }
}

export function settingsOperations(projection: SettingsProjection, form: MayflySubmittedForm): SettingsPathOp[] {
  const operations: SettingsPathOp[] = []
  for (const field of form.fields) {
    if (field.change === 'unchanged') continue
    const binding = projection.bindings.get(field.id)
    if (binding === undefined || binding.field.disabled) throw new Error('The setting is no longer editable')
    if (field.change === 'reset') {
      if (binding.field.resetValue === undefined) throw new Error('The setting cannot be reset')
      operations.push({ op: 'unset', path: [...binding.path] })
      continue
    }
    const raw: MayflyFieldValue | undefined = field.value
    if (raw === undefined) throw new Error('The submitted value is missing')
    const value: unknown = binding.encoded ? Array.isArray(raw) ? raw.map(item => JSON.parse(item)) : raw === null ? null : JSON.parse(String(raw)) : raw
    operations.push(binding.emptyUnsets === true && value === '' ? { op: 'unset', path: [...binding.path] } : { op: 'set', path: [...binding.path], value })
  }
  return projection.ns === SUBAGENT_MODEL_SELECTION_NS ? subagentModelOperations(projection, operations) : operations
}

/** The value a field holds after `operations`: its submitted set, its reset value, or its current value. */
function submittedValue(binding: SettingBinding, operations: readonly SettingsPathOp[]): unknown {
  const key = JSON.stringify(binding.path)
  const op = operations.find(candidate => JSON.stringify(candidate.path) === key)
  if (op?.op === 'set') return op.value
  const raw = op === undefined ? binding.field.value : binding.field.resetValue
  return Array.isArray(raw) ? raw.map(item => JSON.parse(item) as unknown) : raw
}

/**
 * Write the subagent switch and its exact routes together, as the Web card
 * does, and refuse a submission that would enable selection with no route.
 */
function subagentModelOperations(projection: SettingsProjection, operations: SettingsPathOp[]): SettingsPathOp[] {
  const enabled = projection.bindings.get(ENABLED_FIELD)
  const allowed = projection.bindings.get(ALLOWED_FIELD)
  if (enabled === undefined || allowed === undefined) return operations
  const coupled = new Set([ENABLED_FIELD, ALLOWED_FIELD])
  if (!operations.some(op => coupled.has(JSON.stringify(op.path)))) return operations
  const desiredEnabled = submittedValue(enabled, operations) === true
  const desiredRoutes = storedRoutes(submittedValue(allowed, operations))
  if (desiredEnabled && desiredRoutes.length === 0) throw new SubagentModelsRequiredError()
  return [
    ...operations.filter(op => !coupled.has(JSON.stringify(op.path))),
    { op: 'set', path: ['enabled'], value: desiredEnabled },
    { op: 'set', path: ['allowedModels'], value: desiredRoutes },
  ]
}
