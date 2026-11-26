/**
 * /provider-styled Add / Edit MCP server wizard over official settings, credentials,
 * and `mcpManager.probe`.
 *
 * @module @ephemeral-ai/mayfly/app/features/mcp-wizard
 */

import { isDeepStrictEqual } from 'node:util'
import type { SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { McpManagedServerEntry } from '@deepseek-ai/dsh-mcp-manager'
import type {
  MayflyFieldError,
  MayflyFormAddress,
  MayflyPagePath,
  MayflySourceStamp,
  MayflySubmission,
  MayflyUiActionEvent,
  MayflyUiActionReply,
  MayflyUiObservationEvent,
} from '@ephemeral-ai/mayfly-ui'
import type { HostClient } from '../../client/types.ts'
import {
  mcpTranslator,
  mcpWizardNode,
  mountMcpLocale,
  type McpProbeOutcomeFacts,
  type McpRedactedKeyEntry,
  type McpServerConfigSummary,
  type McpWizardCredentialEntry,
  type McpWizardDraft,
} from '../../interaction/mcp-model.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import type { RemoteFeatureContext } from '../features.ts'
import {
  onRemoteSettingsDocumentUpdated,
  RemoteCallError,
  type RemoteFeatureOperation,
  remoteErrorMessage,
  remoteValue,
} from './official.ts'

export const MCP_MANAGER_NAMESPACE = 'mcp-manager'
export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,32}$/u
export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u
export const MAX_TIMEOUT_MS = 2_147_483_647
export const MAX_DESCRIBE_REFS = 64

const TEMPLATE_CANDIDATE_PATTERN = /\$\{[^}]*\}/gu
const CREDENTIAL_TEMPLATE_EXACT_PATTERN = /^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/u
const CREDENTIAL_TEMPLATE_GLOBAL_PATTERN = /\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}/gu

type SettingValue = Extract<SettingsPathOpView, { op: 'set' }>['value']
type WizardTab = 'connection' | 'timeouts' | 'credentials'
type WizardContext = Pick<RemoteFeatureContext, 'ctx' | 'subscribeLocale' | 'hosts' | 'notice' | 't'>

/** Raw probe payload returned by `client.remote.mcpManager.probe`. */
export type McpProbeResult = Extract<Awaited<ReturnType<HostClient['remote']['mcpManager']['probe']>>, { readonly ok: true }>['value']

/** Settings representation of one configured MCP server entry (before manager defaults hydrate). */
export type McpManagedServerSetting = Partial<McpManagedServerEntry> & Pick<McpManagedServerEntry, 'transport'>

/** Options for opening the `/provider`-styled Add or Edit MCP server wizard. */
export interface RemoteMcpWizardOptions {
  readonly operation: RemoteFeatureOperation
  readonly descriptor: SettingsNamespaceView
  readonly writable: boolean
  readonly mcpManagerAvailable: boolean
  readonly mode: 'add' | 'edit'
  readonly serverName?: string
  readonly initialEntry?: McpManagedServerSetting
  readonly initialProbe?: McpProbeOutcomeFacts
  readonly onSaved?: (savedName: string, probe?: McpProbeOutcomeFacts) => Promise<void> | void
}

/** Return the first malformed `${...}` template token, or `undefined` when all tokens are valid. */
export function validateMcpTemplateSyntax(text: string): string | undefined {
  for (const match of text.matchAll(TEMPLATE_CANDIDATE_PATTERN)) {
    const token = match[0]
    if (!CREDENTIAL_TEMPLATE_EXACT_PATTERN.test(token)) return token
  }
  return undefined
}

/** Extract deduplicated valid `${credential:REF}` reference names from text. */
export function extractCredentialRefs(text: string): readonly string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(CREDENTIAL_TEMPLATE_GLOBAL_PATTERN)) {
    const ref = match[1]!
    if (!seen.has(ref)) {
      seen.add(ref)
      found.push(ref)
    }
  }
  return found
}

/** Collect every `${credential:REF}` name referenced by a server settings entry. */
export function extractServerEntryCredentialRefs(entry: McpManagedServerSetting): readonly string[] {
  const parts: string[] = []
  if (entry.transport === 'stdio') {
    if (typeof entry.command === 'string') parts.push(entry.command)
    if (Array.isArray(entry.args)) parts.push(...entry.args.filter((item): item is string => typeof item === 'string'))
    if (typeof entry.cwd === 'string') parts.push(entry.cwd)
    if (isRecord(entry.env)) {
      for (const value of Object.values(entry.env)) {
        if (typeof value === 'string') parts.push(value)
      }
    }
  } else {
    if (typeof entry.url === 'string') parts.push(entry.url)
    if (isRecord(entry.headers)) {
      for (const value of Object.values(entry.headers)) {
        if (typeof value === 'string') parts.push(value)
      }
    }
  }
  const seen = new Set<string>()
  for (const part of parts) {
    for (const ref of extractCredentialRefs(part)) seen.add(ref)
  }
  return [...seen]
}

/** Collect every `${credential:REF}` name referenced across current wizard draft fields. */
function extractDraftCredentialRefs(draft: McpWizardDraft): readonly string[] {
  const parts = draft.transport === 'stdio'
    ? [draft.command, draft.args, draft.cwd, draft.env]
    : [draft.url, draft.headers]
  const seen = new Set<string>()
  for (const part of parts) {
    for (const ref of extractCredentialRefs(part)) seen.add(ref)
  }
  return [...seen]
}

/** Split multiline CLI arguments into non-empty trimmed entries. */
export function parseArgsLines(text: string): string[] {
  return text.split(/\r?\n/u).map(line => line.trim()).filter(line => line.length > 0)
}

/** Parse multiline `KEY=value` (env) or `Name: value` (headers) text into a record. */
export function parseKeyValueLines(
  text: string,
  delimiter: '=' | ':',
): { readonly ok: true, readonly record: Record<string, string> } | { readonly ok: false } {
  const record: Record<string, string> = {}
  for (const rawLine of text.split(/\r?\n/u)) {
    if (rawLine.trim() === '') continue
    const index = rawLine.indexOf(delimiter)
    if (index <= 0) return { ok: false }
    const key = rawLine.slice(0, index).trim()
    if (key === '' || /\s/u.test(key)) return { ok: false }
    record[key] = rawLine.slice(index + 1).trim()
  }
  return { ok: true, record }
}

/** Validate an HTTP/HTTPS endpoint URL while allowing `${credential:REF}` substitutions. */
export function validateMcpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed === '' || validateMcpTemplateSyntax(trimmed) !== undefined) return false
  const normalized = trimmed.replace(CREDENTIAL_TEMPLATE_GLOBAL_PATTERN, 'credential-placeholder')
  try {
    const parsed = new URL(normalized)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isManagedEntry(value: unknown): value is McpManagedServerSetting {
  if (!isRecord(value)) return false
  return value.transport === 'stdio' || value.transport === 'streamable-http'
}

/** Extract configured server entries from the redacted `'mcp-manager'` namespace value. */
export function readConfiguredMcpServers(value: unknown): Readonly<Record<string, McpManagedServerSetting>> {
  if (!isRecord(value) || !isRecord(value.servers)) return {}
  const entries: Record<string, McpManagedServerSetting> = {}
  for (const [name, entry] of Object.entries(value.servers)) {
    if (isManagedEntry(entry)) entries[name] = entry
  }
  return entries
}

function redactMapEntries(record: Readonly<Record<string, string>> | undefined): readonly McpRedactedKeyEntry[] {
  if (!isRecord(record)) return []
  return Object.entries(record)
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([key, value]) => ({ key, templateRefs: typeof value === 'string' ? extractCredentialRefs(value) : [] }))
}

/** Summarize an MCP entry without copying raw `env` or `headers` literal values. */
export function redactMcpConfigSummary(entry: McpManagedServerSetting): McpServerConfigSummary {
  const common = {
    enabled: entry.enabled !== false,
    envEntries: entry.transport === 'stdio' ? redactMapEntries(entry.env) : [],
    headerEntries: entry.transport === 'streamable-http' ? redactMapEntries(entry.headers) : [],
    ...(entry.startupTimeoutMs === undefined ? {} : { startupTimeoutMs: entry.startupTimeoutMs }),
    ...(entry.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: entry.toolCallTimeoutMs }),
    ...(entry.closeTimeoutMs === undefined ? {} : { closeTimeoutMs: entry.closeTimeoutMs }),
    ...(entry.reconnect?.enabled === undefined ? {} : { reconnectEnabled: entry.reconnect.enabled }),
  }
  if (entry.transport === 'stdio') {
    const args = Array.isArray(entry.args) ? entry.args : []
    return {
      transport: 'stdio',
      ...common,
      command: entry.command ?? '',
      ...(args.length === 0 ? {} : { argsCount: args.length, argsPreview: args.join(' ') }),
      ...(entry.cwd === undefined || entry.cwd === '' ? {} : { cwd: entry.cwd }),
    }
  }
  return {
    transport: 'streamable-http',
    ...common,
    url: entry.url ?? '',
  }
}

/** Map native `McpProbeResult` into readonly view facts. */
export function toProbeOutcomeFacts(result: McpProbeResult): McpProbeOutcomeFacts {
  const base = {
    durationMs: result.durationMs,
    closeConfirmed: result.closeConfirmed,
    ...(result.cleanupError === undefined ? {} : { cleanupError: result.cleanupError }),
  }
  if (result.ok) {
    return {
      ok: true,
      ...base,
      ...(result.serverInfo === undefined ? {} : { serverInfo: result.serverInfo }),
      toolNames: [...result.toolNames],
      truncated: result.truncated,
    }
  }
  return {
    ok: false,
    ...base,
    stage: result.stage,
    error: result.message,
  }
}

/** Seed an editable wizard draft from an optional existing MCP server entry. */
export function draftFromMcpEntry(name = '', entry?: McpManagedServerSetting): McpWizardDraft {
  if (entry === undefined) {
    return {
      name,
      transport: 'stdio',
      enabled: true,
      command: '',
      args: '',
      cwd: '',
      env: '',
      url: '',
      headers: '',
      startupTimeoutMs: null,
      toolCallTimeoutMs: null,
      closeTimeoutMs: null,
      reconnectEnabled: true,
    }
  }
  const common = {
    name,
    enabled: entry.enabled !== false,
    startupTimeoutMs: entry.startupTimeoutMs ?? null,
    toolCallTimeoutMs: entry.toolCallTimeoutMs ?? null,
    closeTimeoutMs: entry.closeTimeoutMs ?? null,
    reconnectEnabled: entry.reconnect?.enabled !== false,
  }
  if (entry.transport === 'stdio') {
    return {
      ...common,
      transport: 'stdio',
      command: entry.command ?? '',
      args: (entry.args ?? []).join('\n'),
      cwd: entry.cwd ?? '',
      env: Object.entries(entry.env ?? {}).map(([key, value]) => `${key}=${value}`).join('\n'),
      url: '',
      headers: '',
    }
  }
  return {
    ...common,
    transport: 'streamable-http',
    command: '',
    args: '',
    cwd: '',
    env: '',
    url: entry.url ?? '',
    headers: Object.entries(entry.headers ?? {}).map(([key, value]) => `${key}: ${value}`).join('\n'),
  }
}

function collectApiKeyEnvs(value: unknown, refs: Set<string>, depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    for (const ref of extractCredentialRefs(value)) refs.add(ref)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectApiKeyEnvs(item, refs, depth + 1)
    return
  }
  if (!isRecord(value)) return
  for (const [key, nested] of Object.entries(value)) {
    if (key === 'apiKeyEnv' && typeof nested === 'string' && CREDENTIAL_REF_PATTERN.test(nested)) {
      refs.add(nested)
    } else {
      collectApiKeyEnvs(nested, refs, depth + 1)
    }
  }
}

/** Discover valid credential reference names known across described settings and drafts (max 64). */
export function discoverCandidateCredentialRefs(
  settings: SettingsDescribeValue | undefined,
  extra: readonly string[] = [],
): readonly string[] {
  const refs = new Set<string>()
  for (const candidate of extra) {
    if (CREDENTIAL_REF_PATTERN.test(candidate)) refs.add(candidate)
  }
  if (settings !== undefined) {
    for (const namespace of settings.namespaces) {
      if (namespace.ns === MCP_MANAGER_NAMESPACE) {
        for (const entry of Object.values(readConfiguredMcpServers(namespace.value))) {
          for (const ref of extractServerEntryCredentialRefs(entry)) refs.add(ref)
        }
      } else {
        collectApiKeyEnvs(namespace.value, refs)
      }
    }
  }
  return [...refs].toSorted((left, right) => left.localeCompare(right)).slice(0, MAX_DESCRIBE_REFS)
}

function formValues(submission: MayflySubmission, formId: string): Readonly<Record<string, unknown>> {
  return Object.fromEntries(submission.forms.find(form => form.formId === formId)?.fields.map(field => [field.id, field.value]) ?? [])
}

function parseTimeoutField(raw: unknown): { readonly ok: true, readonly value: number | undefined } | { readonly ok: false } {
  if (raw === null || raw === undefined || raw === '') return { ok: true, value: undefined }
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_TIMEOUT_MS) return { ok: false }
  return { ok: true, value: raw }
}

function upsertKeyValueLine(text: string, delimiter: '=' | ':', key: string, value: string): string {
  const lines = text.split(/\r?\n/u).filter(line => line.trim() !== '')
  const formatted = delimiter === '=' ? `${key}=${value}` : `${key}: ${value}`
  const index = lines.findIndex(line => {
    const pos = line.indexOf(delimiter)
    return pos > 0 && line.slice(0, pos).trim() === key
  })
  if (index >= 0) lines[index] = formatted
  else lines.push(formatted)
  return lines.join('\n')
}

function insertCredentialIntoDraft(
  draft: McpWizardDraft,
  target: string,
  ref: string,
  entryKey: string,
  prefix: string,
): McpWizardDraft {
  const token = `${prefix}\${credential:${ref}}`
  if (target === 'env') {
    const key = entryKey.trim() === '' ? ref : entryKey.trim()
    return { ...draft, env: upsertKeyValueLine(draft.env, '=', key, token) }
  }
  if (target === 'headers') {
    const key = entryKey.trim() === '' ? 'Authorization' : entryKey.trim()
    return { ...draft, headers: upsertKeyValueLine(draft.headers, ':', key, token) }
  }
  if (target === 'args') {
    const lines = parseArgsLines(draft.args)
    lines.push(token)
    return { ...draft, args: lines.join('\n') }
  }
  if (target === 'command') {
    return { ...draft, command: draft.command === '' ? token : `${draft.command} ${token}` }
  }
  if (target === 'cwd') {
    return { ...draft, cwd: draft.cwd === '' ? token : `${draft.cwd}${token}` }
  }
  if (target === 'url') {
    return { ...draft, url: draft.url === '' ? token : `${draft.url}${token}` }
  }
  return draft
}

function onRemoteCredentialUpdated(
  client: HostClient,
  listener: (ref: string) => void,
): () => void {
  const remote = client.remote as HostClient['remote'] & {
    $on?(event: 'credentials/reference-updated', cb: (ref: string) => void): () => void
  }
  return typeof remote.$on === 'function' ? remote.$on('credentials/reference-updated', listener) : () => {}
}

/** Open the `/provider`-styled Add or Edit MCP server wizard for the current Host. */
export function mountRemoteMcpWizard(context: WizardContext, options: RemoteMcpWizardOptions): RemoteBrowserPanel {
  mountMcpLocale(context.ctx)
  const t = mcpTranslator(context.ctx)
  const { operation } = options
  const client = operation.client
  let descriptor = options.descriptor
  let writable = options.writable
  let savedName = options.mode === 'edit' ? options.serverName : undefined
  let currentEntry = options.initialEntry
  let draft = draftFromMcpEntry(savedName ?? '', options.initialEntry)
  let connectionFormVersion = 1
  let createCredFormVersion = 1
  let probing = false
  let probeResult = options.initialProbe
  let credentials: readonly McpWizardCredentialEntry[] = []
  const sessionCredentialRefs = new Set<string>(extractDraftCredentialRefs(draft))
  let refreshGeneration = 0
  let credGeneration = 0
  let mounted: RemoteBrowserPanel | undefined

  const tabPath = (itemId: WizardTab): MayflyPagePath => [{ controlId: 'mcp-wizard-tabs', itemId }]
  const formAddress = (formId: string, itemId: WizardTab): MayflyFormAddress => ({ pagePath: tabPath(itemId), formId })
  const connectionFormId = (): string => `mcp-connection-${connectionFormVersion}`
  const createCredentialFormId = (): string => `new-credential-${createCredFormVersion}`
  const source = (): readonly MayflySourceStamp[] => [{ resourceId: MCP_MANAGER_NAMESPACE, revision: descriptor.revision }]

  const view = () => mcpWizardNode(
    {
      mode: options.mode,
      titleName: savedName ?? options.serverName ?? '',
      writable,
      mcpManagerAvailable: options.mcpManagerAvailable,
      savedName,
      connectionFormId: connectionFormId(),
      createCredentialFormId: createCredentialFormId(),
      draft,
      credentials,
      probing,
      probeResult,
    },
    t,
  )

  const snapshot = () => ({ node: view(), source: source() })

  const describeCredentials = async (settings?: SettingsDescribeValue): Promise<void> => {
    if (typeof client.remote.credentials?.describe !== 'function') return
    const generation = ++credGeneration
    const refs = discoverCandidateCredentialRefs(settings, [...sessionCredentialRefs, ...extractDraftCredentialRefs(draft)])
    if (refs.length === 0) {
      credentials = []
      mounted?.refresh()
      return
    }
    try {
      const described = await remoteValue(client.remote.credentials.describe([...refs]))
      if (!operation.valid() || generation !== credGeneration) return
      credentials = refs.map((ref): McpWizardCredentialEntry => {
        const info = described[ref]
        return {
          ref,
          configured: info?.configured ?? false,
          writable: info?.writable ?? writable,
          ...(info?.source === undefined ? {} : { source: info.source }),
          ...(info?.masked === undefined ? {} : { masked: info.masked }),
        }
      })
      mounted?.refresh()
    } catch {
      // Keep prior credential list when a background describe call fails.
    }
  }

  const refreshSettings = async (): Promise<void> => {
    const generation = ++refreshGeneration
    try {
      const settings = await remoteValue(client.remote.settings.describe())
      if (!operation.valid() || generation !== refreshGeneration) return
      const next = settings.namespaces.find(item => item.ns === MCP_MANAGER_NAMESPACE)
      if (next === undefined || next.revision < descriptor.revision) return
      descriptor = next
      writable = settings.writable
      await describeCredentials(settings)
      mounted?.refresh()
    } catch {
      // Preserve local wizard drafts when a background settings refresh fails.
    }
  }

const DRAFT_STRING_FIELDS = new Set<keyof McpWizardDraft>(['name', 'command', 'args', 'cwd', 'env', 'url', 'headers'])
const DRAFT_TIMEOUT_FIELDS = new Set<keyof McpWizardDraft>(['startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs'])

  const syncDraftFromObservation = (event: Extract<MayflyUiObservationEvent, { readonly kind: 'value-change' }>): void => {
    const field = event.controlId as keyof McpWizardDraft
    if (event.formId === connectionFormId()) {
      if (field === 'transport' && (event.value === 'stdio' || event.value === 'streamable-http') && event.value !== draft.transport) {
        draft = { ...draft, transport: event.value }
        mounted?.refresh()
      } else if (field === 'enabled' && typeof event.value === 'boolean') {
        draft = { ...draft, enabled: event.value }
      } else if (DRAFT_STRING_FIELDS.has(field) && typeof event.value === 'string') {
        draft = { ...draft, [field]: event.value }
      }
    } else if (event.formId === 'timeouts') {
      if (field === 'reconnectEnabled' && typeof event.value === 'boolean') {
        draft = { ...draft, reconnectEnabled: event.value }
      } else if (DRAFT_TIMEOUT_FIELDS.has(field) && (event.value === null || typeof event.value === 'number')) {
        draft = { ...draft, [field]: event.value }
      }
    }
  }

  const validateAndBuild = (submission: MayflySubmission):
    | { readonly ok: true, readonly name: string, readonly entry: McpManagedServerSetting }
    | { readonly ok: false, readonly reply: Extract<MayflyUiActionReply, { readonly kind: 'invalid' }> } => {
    const connValues = formValues(submission, connectionFormId())
    const timeoutValues = formValues(submission, 'timeouts')
    const connAddr = formAddress(connectionFormId(), 'connection')
    const timeoutAddr = formAddress('timeouts', 'timeouts')

    const name = String(connValues.name ?? draft.name).trim()
    const transport = connValues.transport === 'streamable-http' ? 'streamable-http' : connValues.transport === 'stdio' ? 'stdio' : draft.transport
    const enabled = typeof connValues.enabled === 'boolean' ? connValues.enabled : draft.enabled
    const command = typeof connValues.command === 'string' ? connValues.command : draft.command
    const argsText = typeof connValues.args === 'string' ? connValues.args : draft.args
    const cwd = typeof connValues.cwd === 'string' ? connValues.cwd : draft.cwd
    const envText = typeof connValues.env === 'string' ? connValues.env : draft.env
    const url = typeof connValues.url === 'string' ? connValues.url : draft.url
    const headersText = typeof connValues.headers === 'string' ? connValues.headers : draft.headers

    const rawStartup = 'startupTimeoutMs' in timeoutValues ? timeoutValues.startupTimeoutMs : draft.startupTimeoutMs
    const rawToolCall = 'toolCallTimeoutMs' in timeoutValues ? timeoutValues.toolCallTimeoutMs : draft.toolCallTimeoutMs
    const rawClose = 'closeTimeoutMs' in timeoutValues ? timeoutValues.closeTimeoutMs : draft.closeTimeoutMs
    const reconnectEnabled = typeof timeoutValues.reconnectEnabled === 'boolean' ? timeoutValues.reconnectEnabled : draft.reconnectEnabled

    draft = {
      name,
      transport,
      enabled,
      command,
      args: argsText,
      cwd,
      env: envText,
      url,
      headers: headersText,
      startupTimeoutMs: typeof rawStartup === 'number' ? rawStartup : null,
      toolCallTimeoutMs: typeof rawToolCall === 'number' ? rawToolCall : null,
      closeTimeoutMs: typeof rawClose === 'number' ? rawClose : null,
      reconnectEnabled,
    }

    const connErrors: MayflyFieldError[] = []
    if (!MCP_SERVER_NAME_PATTERN.test(name)) {
      connErrors.push({ ...connAddr, fieldId: 'name', message: t('Use 1–32 letters, digits, underscores, or hyphens') })
    }

    let builtTransport: McpManagedServerSetting
    if (transport === 'stdio') {
      const trimmedCommand = command.trim()
      if (trimmedCommand === '') {
        connErrors.push({ ...connAddr, fieldId: 'command', message: t('Enter a command for stdio transport') })
      } else {
        const badCmd = validateMcpTemplateSyntax(trimmedCommand)
        if (badCmd !== undefined) connErrors.push({ ...connAddr, fieldId: 'command', message: t('Malformed template {token}; use ${credential:REF}', { token: badCmd }) })
      }
      const badArgs = validateMcpTemplateSyntax(argsText)
      if (badArgs !== undefined) connErrors.push({ ...connAddr, fieldId: 'args', message: t('Malformed template {token}; use ${credential:REF}', { token: badArgs }) })
      const trimmedCwd = cwd.trim()
      if (trimmedCwd !== '') {
        const badCwd = validateMcpTemplateSyntax(trimmedCwd)
        if (badCwd !== undefined) connErrors.push({ ...connAddr, fieldId: 'cwd', message: t('Malformed template {token}; use ${credential:REF}', { token: badCwd }) })
      }
      const badEnvTemplate = validateMcpTemplateSyntax(envText)
      const parsedEnv = parseKeyValueLines(envText, '=')
      if (badEnvTemplate !== undefined) {
        connErrors.push({ ...connAddr, fieldId: 'env', message: t('Malformed template {token}; use ${credential:REF}', { token: badEnvTemplate }) })
      } else if (!parsedEnv.ok) {
        connErrors.push({ ...connAddr, fieldId: 'env', message: t('Each env line must use KEY=value') })
      }
      const parsedArgs = parseArgsLines(argsText)
      builtTransport = {
        transport: 'stdio',
        command: trimmedCommand,
        ...(parsedArgs.length === 0 ? {} : { args: parsedArgs }),
        ...(trimmedCwd === '' ? {} : { cwd: trimmedCwd }),
        ...(parsedEnv.ok && Object.keys(parsedEnv.record).length > 0 ? { env: parsedEnv.record } : {}),
      }
    } else {
      const trimmedUrl = url.trim()
      const badUrlTemplate = validateMcpTemplateSyntax(trimmedUrl)
      if (badUrlTemplate !== undefined) {
        connErrors.push({ ...connAddr, fieldId: 'url', message: t('Malformed template {token}; use ${credential:REF}', { token: badUrlTemplate }) })
      } else if (!validateMcpUrl(trimmedUrl)) {
        connErrors.push({ ...connAddr, fieldId: 'url', message: t('Enter an HTTP or HTTPS URL') })
      }
      const badHeaderTemplate = validateMcpTemplateSyntax(headersText)
      const parsedHeaders = parseKeyValueLines(headersText, ':')
      if (badHeaderTemplate !== undefined) {
        connErrors.push({ ...connAddr, fieldId: 'headers', message: t('Malformed template {token}; use ${credential:REF}', { token: badHeaderTemplate }) })
      } else if (!parsedHeaders.ok) {
        connErrors.push({ ...connAddr, fieldId: 'headers', message: t('Each header line must use Name: value') })
      }
      builtTransport = {
        transport: 'streamable-http',
        url: trimmedUrl,
        ...(parsedHeaders.ok && Object.keys(parsedHeaders.record).length > 0 ? { headers: parsedHeaders.record } : {}),
      }
    }

    if (connErrors.length > 0) {
      return { ok: false, reply: { kind: 'invalid', navigate: tabPath('connection'), errors: connErrors } }
    }

    const startup = parseTimeoutField(rawStartup)
    const toolCall = parseTimeoutField(rawToolCall)
    const closeTimeout = parseTimeoutField(rawClose)
    const timeoutErrors: MayflyFieldError[] = []
    if (!startup.ok) timeoutErrors.push({ ...timeoutAddr, fieldId: 'startupTimeoutMs', message: t('Timeout must be a positive integer up to 2147483647 ms') })
    if (!toolCall.ok) timeoutErrors.push({ ...timeoutAddr, fieldId: 'toolCallTimeoutMs', message: t('Timeout must be a positive integer up to 2147483647 ms') })
    if (!closeTimeout.ok) timeoutErrors.push({ ...timeoutAddr, fieldId: 'closeTimeoutMs', message: t('Timeout must be a positive integer up to 2147483647 ms') })
    if (timeoutErrors.length > 0 || !startup.ok || !toolCall.ok || !closeTimeout.ok) {
      return { ok: false, reply: { kind: 'invalid', navigate: tabPath('timeouts'), errors: timeoutErrors } }
    }

    const existingReconnect = currentEntry?.reconnect
    const reconnect = !reconnectEnabled
      ? { ...existingReconnect, enabled: false }
      : existingReconnect !== undefined
        ? { ...existingReconnect, enabled: true }
        : undefined

    const entry: McpManagedServerSetting = {
      ...builtTransport,
      enabled,
      ...(startup.value === undefined ? {} : { startupTimeoutMs: startup.value }),
      ...(toolCall.value === undefined ? {} : { toolCallTimeoutMs: toolCall.value }),
      ...(closeTimeout.value === undefined ? {} : { closeTimeoutMs: closeTimeout.value }),
      ...(reconnect === undefined ? {} : { reconnect }),
    }

    return { ok: true, name, entry }
  }

  const handleInsertRef = (submission: MayflySubmission): MayflyUiActionReply => {
    if (!writable) return { kind: 'failed', message: t('Settings are read-only') }
    const ref = submission.selections?.find(item => item.controlId === 'known-credentials')?.selectedIds[0]
    if (ref === undefined || ref === '') return { kind: 'failed', message: t('Select a credential key first') }
    const inputs = formValues(submission, 'insert-credential')
    const defaultTarget = draft.transport === 'stdio' ? 'env' : 'headers'
    const target = typeof inputs.insertTarget === 'string' && inputs.insertTarget !== '' ? inputs.insertTarget : defaultTarget
    const entryKey = typeof inputs.insertEntryKey === 'string' ? inputs.insertEntryKey : ''
    const prefix = typeof inputs.insertPrefix === 'string' ? inputs.insertPrefix : ''
    draft = insertCredentialIntoDraft(draft, target, ref, entryKey, prefix)
    sessionCredentialRefs.add(ref)
    connectionFormVersion += 1
    return {
      kind: 'accepted',
      ...snapshot(),
      navigate: tabPath('connection'),
      feedback: { severity: 'success', message: t('Inserted ${credential:{ref}}', { ref }) },
    }
  }

  const handleCreateCredential = async (submission: MayflySubmission, signal: AbortSignal): Promise<MayflyUiActionReply> => {
    if (!writable) return { kind: 'failed', message: t('Settings are read-only') }
    const credAddr = formAddress(createCredentialFormId(), 'credentials')
    const inputs = formValues(submission, createCredentialFormId())
    const key = String(inputs.newKey ?? '').trim()
    const secret = String(inputs.newSecret ?? '')
    const defaultTarget = draft.transport === 'stdio' ? 'env' : 'headers'
    const target = typeof inputs.newTarget === 'string' && inputs.newTarget !== '' ? inputs.newTarget : defaultTarget
    const entryKey = typeof inputs.newEntryKey === 'string' ? inputs.newEntryKey : ''
    const prefix = typeof inputs.newPrefix === 'string' ? inputs.newPrefix : ''

    if (key === '') return { kind: 'invalid', errors: [{ ...credAddr, fieldId: 'newKey', message: t('Enter a credential key') }] }
    if (!CREDENTIAL_REF_PATTERN.test(key)) {
      return { kind: 'invalid', errors: [{ ...credAddr, fieldId: 'newKey', message: t('Use letters, digits, and underscores (not starting with a digit)') }] }
    }
    if (secret.length === 0) {
      return { kind: 'invalid', errors: [{ ...credAddr, fieldId: 'newSecret', message: t('Enter a secret value') }] }
    }
    try {
      const described = await remoteValue(client.remote.credentials.describe([key]))
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      if (described[key]?.writable === false) return { kind: 'failed', message: t('The credential source is read-only') }
      await remoteValue(client.remote.credentials.set(key, secret))
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
    } catch (error) {
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      return {
        kind: 'failed',
        message: remoteErrorMessage(error, [secret], t('Credential could not be saved')),
      }
    }

    sessionCredentialRefs.add(key)
    draft = insertCredentialIntoDraft(draft, target, key, entryKey, prefix)
    connectionFormVersion += 1
    createCredFormVersion += 1
    await describeCredentials()
    if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
    return {
      kind: 'accepted',
      ...snapshot(),
      navigate: tabPath('connection'),
      feedback: { severity: 'success', message: t('Saved secret and inserted ${credential:{ref}}', { ref: key }) },
    }
  }

  const runProbeOnly = async (targetName: string, signal: AbortSignal): Promise<MayflyUiActionReply> => {
    if (!options.mcpManagerAvailable || typeof client.remote.mcpManager?.probe !== 'function') {
      return { kind: 'failed', ...snapshot(), message: t('MCP manager is unavailable on this Host') }
    }
    probing = true
    probeResult = undefined
    mounted?.refresh()
    try {
      const raw = await remoteValue(client.remote.mcpManager.probe(targetName, AbortSignal.any([operation.signal, signal])))
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      probing = false
      const outcome = toProbeOutcomeFacts(raw)
      probeResult = outcome
      await options.onSaved?.(targetName, outcome)
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      const feedback = outcome.ok
        ? {
            severity: 'success' as const,
            message: t('Probe of "{name}" succeeded ({count} tools, {ms} ms)', {
              name: targetName,
              count: outcome.toolNames?.length ?? 0,
              ms: outcome.durationMs,
            }),
          }
        : {
            severity: 'error' as const,
            message: t('Probe of "{name}" failed at {stage}: {error}', {
              name: targetName,
              stage: t(outcome.stage ?? 'connect'),
              error: outcome.error ?? '',
            }),
          }
      return { kind: 'accepted', ...snapshot(), navigate: tabPath('connection'), feedback }
    } catch (error) {
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      probing = false
      return {
        kind: 'failed',
        ...snapshot(),
        message: remoteErrorMessage(error, [], t('MCP settings could not be saved')),
      }
    }
  }

  const saveAndMaybeProbe = async (submission: MayflySubmission, alsoProbe: boolean, signal: AbortSignal): Promise<MayflyUiActionReply> => {
    const validated = validateAndBuild(submission)
    if (!validated.ok) return validated.reply
    const { name, entry } = validated

    let latestSettings: SettingsDescribeValue
    try {
      latestSettings = await remoteValue(client.remote.settings.describe())
    } catch (error) {
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
      return { kind: 'failed', ...snapshot(), message: remoteErrorMessage(error, [], t('MCP settings are unavailable')) }
    }
    if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }

    const latestDescriptor = latestSettings.namespaces.find(item => item.ns === MCP_MANAGER_NAMESPACE)
    if (latestDescriptor === undefined) return { kind: 'failed', message: t('MCP settings are unavailable') }
    descriptor = latestDescriptor
    writable = latestSettings.writable

    const expected = submission.source.find(stamp => stamp.resourceId === MCP_MANAGER_NAMESPACE)?.revision
    if (typeof expected !== 'number' || expected !== descriptor.revision) {
      return { kind: 'conflict', ...snapshot(), message: t('MCP settings changed elsewhere; review before saving') }
    }
    if (!writable) return { kind: 'failed', message: t('Settings are read-only') }

    const existingServers = readConfiguredMcpServers(descriptor.value)
    if ((savedName === undefined || name !== savedName) && existingServers[name] !== undefined) {
      return {
        kind: 'invalid',
        navigate: tabPath('connection'),
        errors: [{ ...formAddress(connectionFormId(), 'connection'), fieldId: 'name', message: t('A server named "{name}" already exists', { name }) }],
      }
    }

    const previousSaved = savedName
    const ops: SettingsPathOpView[] = previousSaved !== undefined && previousSaved !== name
      ? [
          { op: 'unset', path: ['servers', previousSaved] },
          { op: 'set', path: ['servers', name], value: entry as unknown as SettingValue },
        ]
      : [{ op: 'set', path: ['servers', name], value: entry as unknown as SettingValue }]

    const unchanged = previousSaved === name && isDeepStrictEqual(existingServers[name], entry)
    if (!unchanged) {
      try {
        descriptor = await remoteValue(client.remote.settings.mutate(MCP_MANAGER_NAMESPACE, ops, expected))
      } catch (error) {
        if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
        if (error instanceof RemoteCallError && error.code === 'settings/conflict') {
          return { kind: 'conflict', ...snapshot(), message: t('MCP settings changed elsewhere; review before saving') }
        }
        return { kind: 'failed', ...snapshot(), message: remoteErrorMessage(error, [], t('MCP settings could not be saved')) }
      }
      if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
    }

    savedName = name
    currentEntry = entry
    for (const ref of extractServerEntryCredentialRefs(entry)) sessionCredentialRefs.add(ref)

    if (alsoProbe) {
      return runProbeOnly(name, signal)
    }

    await options.onSaved?.(name)
    if (!operation.valid() || signal.aborted) return { kind: 'cancelled' }
    return {
      kind: 'accepted',
      ...snapshot(),
      dismiss: true,
      feedback: { severity: 'success', message: t('MCP server "{name}" saved', { name }) },
    }
  }

  mounted = openRemoteBrowser(context, {
    id: options.mode === 'add' ? 'mayfly.mcp.wizard.add' : `mayfly.mcp.wizard.edit.${Buffer.from(options.serverName ?? '').toString('hex')}`,
    scope: { kind: 'app', targetId: 'mcp-wizard' },
    signal: operation.signal,
    dismissal: 'confirm-dirty',
    isCurrent: () => operation.valid(),
    view,
    source,
    observe: (event) => {
      if (!operation.valid() || event.kind !== 'value-change') return
      syncDraftFromObservation(event)
    },
    action: async (event: MayflyUiActionEvent, eventContext): Promise<MayflyUiActionReply> => {
      if (!operation.valid() || eventContext.signal.aborted) return { kind: 'cancelled' }
      if (event.kind === 'submit') {
        if (event.submission.actionId === 'insert-ref') return handleInsertRef(event.submission)
        if (event.submission.actionId === 'create-credential') return handleCreateCredential(event.submission, eventContext.signal)
        if (event.submission.actionId === 'save') return saveAndMaybeProbe(event.submission, false, eventContext.signal)
        if (event.submission.actionId === 'save-probe') return saveAndMaybeProbe(event.submission, true, eventContext.signal)
      }
      if (event.kind === 'activate' && event.actionId === 'probe-saved' && savedName !== undefined) {
        return runProbeOnly(savedName, eventContext.signal)
      }
      return { kind: 'completed' }
    },
    onClosed: () => operation.dispose(),
  })

  operation.onDispose(() => mounted?.close())
  operation.onDispose(onRemoteSettingsDocumentUpdated(client, (changed) => {
    if (changed === MCP_MANAGER_NAMESPACE) void refreshSettings()
  }))
  operation.onDispose(onRemoteCredentialUpdated(client, () => {
    void describeCredentials()
  }))
  void describeCredentials({ writable, hasDocument: true, namespaces: [descriptor] })
  void refreshSettings()

  return mounted
}
