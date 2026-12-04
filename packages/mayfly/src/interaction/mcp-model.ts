/**
 * Readonly MCP manager, configuration, probe, and setup wizard presentation models.
 * Pure data-to-node builders with a self-contained locale catalog; owns no Host
 * services, transport handles, or secrets.
 *
 * @module @ephemeral-ai/mayfly/interaction/mcp-model
 */

import type { Context } from '@deepseek-ai/cordis'
import {
  panel,
  tabs,
  ui,
  type MayflyActionItem,
  type MayflyField,
  type MayflyFormAddress,
  type MayflyFormField,
  type MayflyListItem,
  type MayflyPagePath,
  type MayflyTone,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import { memoizedLocaleTranslator, type MayflyLocaleCatalog, type MayflyTranslate } from '../frontend/locale.ts'

/** Renderer-neutral native tool schema, including an actually absent parameters field. */
export interface ToolSchemaFacts {
  readonly name: string
  readonly description: string
  readonly parameters?: unknown
}

/** Live connection phase reported by `mcpManager.watch` (or `unknown` when unavailable). */
export type McpConnectionPhase =
  | 'connected'
  | 'connecting'
  | 'reconnecting'
  | 'waiting-credentials'
  | 'waiting-authorization'
  | 'failed'
  | 'disabled'
  | 'closed'
  | 'unknown'

/** Sanitized connection status facts for one MCP server. */
export interface McpServerConnectionFacts {
  readonly phase: McpConnectionPhase
  readonly toolCount?: number | undefined
  readonly attempt?: number | undefined
  readonly maxAttempts?: number | undefined
  readonly nextRetryAtMs?: number | undefined
  readonly reason?: 'gave-up' | 'reconnect-disabled' | 'unclosed-generation' | 'load' | 'cleanup' | undefined
  readonly error?: string | undefined
  readonly closeConfirmed?: boolean | undefined
  readonly cleanupError?: string | undefined
}

/**
 * Redacted named entry in `env` or `headers`: exposes the key and any
 * `${credential:REF}` template reference names, never literal values.
 */
export interface McpRedactedKeyEntry {
  readonly key: string
  readonly templateRefs: readonly string[]
}

/** Redacted configuration summary derived from `'mcp-manager'` settings. */
export interface McpServerConfigSummary {
  readonly transport: 'stdio' | 'streamable-http'
  readonly enabled: boolean
  readonly command?: string | undefined
  readonly argsCount?: number | undefined
  readonly argsPreview?: string | undefined
  readonly cwd?: string | undefined
  readonly url?: string | undefined
  readonly envEntries: readonly McpRedactedKeyEntry[]
  readonly headerEntries: readonly McpRedactedKeyEntry[]
  readonly startupTimeoutMs?: number | undefined
  readonly toolCallTimeoutMs?: number | undefined
  readonly closeTimeoutMs?: number | undefined
  readonly reconnectEnabled?: boolean | undefined
}

/** Latest `mcpManager.probe` result formatted for display. */
export interface McpProbeOutcomeFacts {
  readonly ok: boolean
  readonly durationMs: number
  readonly serverInfo?: { readonly name: string, readonly version: string } | undefined
  readonly toolNames?: readonly string[] | undefined
  readonly truncated?: boolean | undefined
  readonly stage?: 'connect' | 'list' | undefined
  readonly error?: string | undefined
  readonly closeConfirmed: boolean
  readonly cleanupError?: string | undefined
}

/** Readonly merged MCP server facts across `mcpManager`, settings, and Session visibility. */
export interface McpServerFacts {
  readonly entryId: string
  readonly serverName: string
  readonly origin: 'configured' | 'plugin' | 'session'
  readonly managed: boolean
  readonly configured: boolean
  readonly connection: McpServerConnectionFacts
  readonly visibility?: 'synced' | 'restricted' | undefined
  readonly registeredCount: number
  readonly toolsVisible: readonly ToolSchemaFacts[]
  readonly config?: McpServerConfigSummary | undefined
  readonly probe?: McpProbeOutcomeFacts | undefined
  readonly unavailableActions?: Readonly<Record<string, string>> | undefined
}

/** Whole MCP manager + Session visibility snapshot rendered by `/mcp`. */
export interface McpCatalogFacts {
  readonly servers: readonly McpServerFacts[]
  readonly orphanCount: number
  readonly mcpManagerAvailable: boolean
  readonly writable: boolean
  readonly sessionActive: boolean
  readonly sessionCatalogAvailable: boolean
  readonly sessionCatalogError?: string | undefined
}

/** The per-server page state: the active tab and, once read, the resource catalog. */
export interface ResourceState {
  readonly templates: boolean
  readonly items: readonly Record<string, unknown>[]
  readonly cursor: string | undefined
  readonly loading: boolean
  readonly loaded: boolean
  readonly error: string | undefined
}

/** Draft state rendered by the `/provider`-styled MCP setup wizard. */
export interface McpWizardDraft {
  readonly name: string
  readonly transport: 'stdio' | 'streamable-http'
  readonly enabled: boolean
  readonly command: string
  readonly args: string
  readonly cwd: string
  readonly env: string
  readonly url: string
  readonly headers: string
  readonly startupTimeoutMs: number | null
  readonly toolCallTimeoutMs: number | null
  readonly closeTimeoutMs: number | null
  readonly reconnectEnabled: boolean
}

/** Known credential reference description displayed in the wizard helper. */
export interface McpWizardCredentialEntry {
  readonly ref: string
  readonly configured: boolean
  readonly writable: boolean
  readonly source?: string | undefined
  readonly masked?: string | undefined
}

/** Inputs rendered by the `/provider`-styled Add / Edit MCP server wizard. */
export interface McpWizardViewFacts {
  readonly mode: 'add' | 'edit'
  readonly titleName: string
  readonly writable: boolean
  readonly mcpManagerAvailable: boolean
  readonly savedName?: string | undefined
  readonly connectionFormId: string
  readonly createCredentialFormId?: string | undefined
  readonly draft: McpWizardDraft
  readonly credentials: readonly McpWizardCredentialEntry[]
  readonly probing: boolean
  readonly probeResult?: McpProbeOutcomeFacts | undefined
}

const SERVER_TABS = ['tools', 'config', 'resources'] as const
export type ServerTab = typeof SERVER_TABS[number]

const PHASE_ORDER: readonly McpConnectionPhase[] = [
  'failed',
  'waiting-credentials',
  'waiting-authorization',
  'reconnecting',
  'connecting',
  'connected',
  'disabled',
  'closed',
  'unknown',
]

const PHASE_TONE: Readonly<Record<McpConnectionPhase, MayflyTone>> = {
  connected: 'success',
  connecting: 'warning',
  reconnecting: 'warning',
  'waiting-credentials': 'danger',
  'waiting-authorization': 'warning',
  failed: 'danger',
  disabled: 'muted',
  closed: 'muted',
  unknown: 'muted',
}

const MCP_ZH: Readonly<Record<string, string>> = {
  'MCP servers': 'MCP 服务器',
  'Tools': '工具',
  'Configuration': '配置',
  'Resources': '资源',
  'Templates': '模板',
  'Resource URI': '资源 URI',
  'Read': '读取',
  'More': '更多',
  'more': '更多',
  'Refresh': '刷新',
  'refresh': '刷新',
  'resources': '资源',
  'templates': '模板',
  'No resources': '没有资源',
  'No MCP servers are declared': '未声明 MCP 服务器',
  'Press a to add an MCP server': '按 a 添加 MCP 服务器',
  '{count} registered MCP tools have no declared server': '{count} 个已注册 MCP 工具没有对应服务器声明',
  '{visible}/{registered} tools': '{visible}/{registered} 个工具',
  '{count} tools': '{count} 个工具',
  'MCP catalog unavailable; showing the last snapshot': 'MCP 目录不可用；显示上次快照',
  'Host does not expose mcpManager; showing session tool visibility only': 'Host 未提供 mcpManager；仅显示当前会话的工具可见性',
  'Session tool visibility unavailable: {error}': '会话工具可见性不可用：{error}',
  'Select or start a session to inspect per-session tool visibility and resources.': '选择或开始会话以查看会话级工具可见性与资源。',
  'Select or start a session to browse MCP resources': '选择或开始会话以浏览 MCP 资源',
  'connected': '已连接',
  'connecting': '连接中',
  'reconnecting': '重连中',
  'waiting-credentials': '等待凭据',
  'waiting-authorization': '等待授权',
  'failed': '失败',
  'disabled': '已禁用',
  'closed': '已关闭',
  'unknown': '未知',
  'synced': '已同步',
  'restricted': '受限',
  'Status': '状态',
  'Origin': '来源',
  'Configured in settings': '配置文件托管',
  'Registered by plugin': '插件注册（只读）',
  'Discovered in session': '会话中发现',
  'Session visibility': '会话可见性',
  'No active session': '无活动会话',
  'Registered tools': '已注册工具',
  'Visible tools': '可见工具',
  'Tools are registered but restricted for this Agent': '工具已注册，但对当前 Agent 受限',
  'Connection': '连接',
  'Transport': '传输方式',
  'Endpoint': '端点',
  'Command': '命令',
  'Arguments': '参数列表',
  'Working directory': '工作目录',
  'Environment': '环境变量',
  'Headers': '请求头',
  'Enabled': '已启用',
  'Yes': '是',
  'No': '否',
  '(not resolved)': '（未解析）',
  '(none)': '（无）',
  'Startup timeout': '启动超时',
  'Tool call timeout': '工具调用超时',
  'Close timeout': '关闭超时',
  'Auto-reconnect': '自动重连',
  '{ms} ms': '{ms} 毫秒',
  'default': '默认',
  'Failure reason': '失败原因',
  'Error': '错误',
  'Cleanup': '清理',
  'Cleanup incomplete': '清理未完成',
  'Attempt': '重试次数',
  'No tools visible to this session': '当前会话没有可见工具',
  'No tools registered': '未注册工具',
  'Name': '名称',
  'Description': '描述',
  'Parameters': '参数',
  '(no description)': '（无描述）',
  '(no parameters)': '（无参数）',
  '(no output)': '（无输出）',
  'Add server': '添加服务器',
  'add': '添加',
  'Edit': '编辑',
  'edit': '编辑',
  'Enable / Disable': '启用 / 禁用',
  'toggle': '切换启用',
  'Restart': '重启',
  'restart': '重启',
  'Probe': '探测',
  'probe': '探测',
  'Delete': '删除',
  'delete': '删除',
  'Delete selected MCP server?': '删除所选 MCP 服务器？',
  'Delete MCP server "{name}"?': '删除 MCP 服务器“{name}”？',
  'Removes the server configuration from mcp-manager settings. Any referenced credentials remain stored.': '将从 mcp-manager 设置中移除该服务器配置。引用的凭据仍会保留。',
  'Probing {name}…': '正在探测 {name}……',
  'Last probe': '最近一次探测',
  'Probe succeeded': '探测成功',
  'Probe failed': '探测失败',
  'Stage': '阶段',
  'Duration': '耗时',
  'Server info': '服务器信息',
  'Discovered tools': '发现的工具',
  '(list truncated)': '（列表已截断）',
  'connect': '连接',
  'list': '列举工具',
  'Close confirmed': '关闭已确认',
  'Close unconfirmed': '关闭未确认',
  'Add MCP server': '添加 MCP 服务器',
  'Configure MCP "{name}"': '配置 MCP“{name}”',
  'General & Transport': '常规与传输',
  'Timeouts': '超时设置',
  'Credentials': '凭据',
  'Server Name': '服务器名称',
  'Use 1–32 letters, digits, underscores, or hyphens': '请使用 1–32 位字母、数字、下划线或连字符',
  'Executable command (supports ${credential:REF})': '可执行命令（支持 ${credential:REF}）',
  'One argument per line (supports ${credential:REF})': '每行一个参数（支持 ${credential:REF}）',
  'Optional working directory': '可选工作目录',
  'Environment variables': '环境变量',
  'KEY=value per line (use ${credential:REF} for secrets)': '每行一项 KEY=value（密钥请使用 ${credential:REF}）',
  'Endpoint URL': '端点地址',
  'HTTP/HTTPS MCP endpoint (supports ${credential:REF})': 'HTTP/HTTPS MCP 端点（支持 ${credential:REF}）',
  'Header-Name: value per line (use ${credential:REF} for secrets)': '每行一项 Header-Name: value（密钥请使用 ${credential:REF}）',
  'Save': '保存',
  'save': '保存',
  'Save & Probe': '保存并探测',
  'save & probe': '保存并探测',
  'Known credential keys': '已知凭据键',
  'No credential references discovered yet — create one below': '尚未发现凭据引用，可在下方新建',
  'Configured': '已配置',
  'Not configured': '未配置',
  'Read-only': '只读',
  'Insert ${credential:REF}': '插入 ${credential:REF}',
  'insert': '插入',
  'Target field': '目标字段',
  'Variable / Header name': '变量名 / 请求头名',
  'Value prefix': '值前缀',
  'Create new secret credential': '新建密钥凭据',
  'Credential key': '凭据键名',
  'Use letters, digits, and underscores (not starting with a digit)': '请使用字母、数字和下划线（不能以数字开头）',
  'Secret value': '密钥值',
  'Save secret & insert': '保存密钥并插入',
  'create & insert': '新建并插入',
  'Environment variable': '环境变量',
  'HTTP header': 'HTTP 请求头',
  'MCP server "{name}" failed to load: {error}': 'MCP 服务器“{name}”加载失败：{error}',
  'MCP server "{name}" disconnected: {error}': 'MCP 服务器“{name}”已断开连接：{error}',
  'MCP server "{name}" is waiting for credentials: {error}': 'MCP 服务器“{name}”正在等待凭据：{error}',
  'MCP server "{name}" cleanup failed: {error}': 'MCP 服务器“{name}”清理失败：{error}',
  'The MCP server is no longer available': 'MCP 服务器已不可用',
  'The tool is no longer available': '工具已不可用',
  'Managed by a plugin (read-only)': '由插件注册管理（只读）',
  'Host does not expose mcp-manager settings': 'Host 未提供 mcp-manager 设置',
  'Settings are read-only': '设置为只读',
  'MCP manager is unavailable on this Host': '当前 Host 未启用 MCP 管理器',
  'Server is awaiting cleanup; restart Host': '服务器等待清理；请重启 Host',
  'Server is not active in MCP manager': '服务器未在 MCP 管理器中激活',
  'A server named "{name}" already exists': '名为“{name}”的服务器已存在',
  'MCP server "{name}" saved': '已保存 MCP 服务器“{name}”',
  'MCP server "{name}" deleted': '已删除 MCP 服务器“{name}”',
  'MCP server "{name}" enabled': '已启用 MCP 服务器“{name}”',
  'MCP server "{name}" disabled': '已禁用 MCP 服务器“{name}”',
  'Restarted MCP server "{name}"': '已重启 MCP 服务器“{name}”',
  'MCP settings changed elsewhere; review before saving': 'MCP 设置已在别处修改；请检查后再保存',
  'MCP settings are unavailable': 'MCP 设置不可用',
  'Enter a command for stdio transport': '请输入 stdio 传输命令',
  'Enter an HTTP or HTTPS URL': '请输入 HTTP 或 HTTPS 地址',
  'Each env line must use KEY=value': '每行环境变量必须使用 KEY=value 格式',
  'Each header line must use Name: value': '每行请求头必须使用 Name: value 格式',
  'Malformed template {token}; use ${credential:REF}': '模板 {token} 格式错误；请使用 ${credential:REF}',
  'Timeout must be a positive integer up to 2147483647 ms': '超时必须是不超过 2147483647 毫秒的正整数',
  'Select a credential key first': '请先选择一个凭据键',
  'Enter a credential key': '请输入凭据键名',
  'Enter a secret value': '请输入密钥值',
  'The credential source is read-only': '凭据来源为只读',
  'Inserted ${credential:{ref}}': '已插入 ${credential:{ref}}',
  'Saved secret and inserted ${credential:{ref}}': '已保存密钥并插入 ${credential:{ref}}',
  'Probe of "{name}" succeeded ({count} tools, {ms} ms)': '“{name}”探测成功（{count} 个工具，{ms} 毫秒）',
  'Probe of "{name}" failed at {stage}: {error}': '“{name}”在 {stage} 阶段探测失败：{error}',
  'MCP settings could not be saved': '无法保存 MCP 设置',
  'Credential could not be saved': '无法保存凭据',
}

const MCP_EN = Object.freeze(Object.fromEntries(Object.keys(MCP_ZH).map(key => [key, key])))

/** Self-contained English/Chinese locale catalog for the MCP Manager and Wizard. */
export const MCP_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: MCP_EN,
  zh: Object.freeze(MCP_ZH),
})

export const MCP_LOCALE_NAMESPACE = 'mayfly.mcp'

/** Register the self-contained MCP locale catalog on the active frontend Fiber. */
export function mountMcpLocale(ctx: Context): void {
  ctx.inject(['mayflyLocale'], (localeCtx) => {
    localeCtx.effect(() => localeCtx.mayflyLocale.register(MCP_LOCALE_NAMESPACE, MCP_LOCALE))
  })
}

/** Memoized translator bound to the self-contained MCP catalog. */
export function mcpTranslator(ctx: Context): MayflyTranslate {
  return memoizedLocaleTranslator(ctx, MCP_LOCALE_NAMESPACE).translate
}

/** A textual summary, independent of terminal geometry. */
export function firstSentence(description: string): string {
  const line = description.split(/\r?\n/u).map(entry => entry.trim()).find(entry => entry.length > 0) ?? ''
  const end = /(?<=[.!?])\s|(?<=[。！？])(?=.)/u.exec(line)
  return end === null ? line : line.slice(0, end.index)
}

function field(label: string, text: string, tone: MayflyTone = 'default'): MayflyField {
  return { label, value: [{ text, tone }] }
}

function formatConnectionText(connection: McpServerConnectionFacts, t: MayflyTranslate): string {
  if (connection.phase === 'reconnecting' && connection.attempt !== undefined && connection.maxAttempts !== undefined) {
    return `${t('reconnecting')} (${connection.attempt}/${connection.maxAttempts})`
  }
  return t(connection.phase)
}

function formatToolCount(server: McpServerFacts, sessionActive: boolean, t: MayflyTranslate): string {
  if (sessionActive) {
    return t('{visible}/{registered} tools', { visible: server.toolsVisible.length, registered: server.registeredCount })
  }
  const count = server.connection.toolCount ?? server.registeredCount
  return t('{count} tools', { count })
}

function formatServerDetail(server: McpServerFacts, t: MayflyTranslate): string | undefined {
  const parts: string[] = []
  if (server.origin === 'plugin') parts.push(t('Registered by plugin'))
  if (server.config !== undefined) {
    if (server.config.transport === 'stdio') {
      const cmd = server.config.command ?? ''
      parts.push(cmd === '' ? 'stdio' : `stdio · ${cmd}`)
    } else {
      const url = server.config.url ?? ''
      parts.push(url === '' ? 'streamable-http' : `streamable-http · ${url}`)
    }
  }
  if (server.connection.error !== undefined && server.connection.error !== '') parts.push(server.connection.error)
  else if (server.connection.cleanupError !== undefined && server.connection.cleanupError !== '') parts.push(server.connection.cleanupError)
  return parts.length === 0 ? undefined : parts.join(' · ')
}

function formatRedactedEntries(entries: readonly McpRedactedKeyEntry[], t: MayflyTranslate): string {
  if (entries.length === 0) return t('(none)')
  return entries.map(entry => entry.templateRefs.length > 0
    ? `${entry.key} (${entry.templateRefs.map(ref => `\${credential:${ref}}`).join(', ')})`
    : entry.key).join(', ')
}

/** List items for `/mcp` server roster, sorted by attention priority then server name. */
export function serverItems(catalog: McpCatalogFacts, t: MayflyTranslate): readonly MayflyListItem[] {
  return catalog.servers
    .toSorted((left, right) =>
      PHASE_ORDER.indexOf(left.connection.phase) - PHASE_ORDER.indexOf(right.connection.phase)
      || left.serverName.localeCompare(right.serverName))
    .map((server): MayflyListItem => {
      const statusText = formatConnectionText(server.connection, t)
      const visibilitySuffix = server.visibility === 'restricted' ? ` · ${t('restricted')}` : ''
      const detail = formatServerDetail(server, t)
      return {
        id: server.entryId,
        label: server.serverName,
        cells: [
          {
            spans: [
              { text: statusText, tone: PHASE_TONE[server.connection.phase] },
              ...(visibilitySuffix === '' ? [] : [{ text: visibilitySuffix, tone: 'warning' as const }]),
            ],
            min: 10,
            shed: 2,
          },
          {
            spans: [{ text: formatToolCount(server, catalog.sessionActive, t) }],
            align: 'right',
            min: 10,
            shed: 1,
          },
        ],
        ...(detail === undefined ? {} : { detail }),
        searchText: [server.serverName, server.connection.phase, server.config?.transport ?? '', server.origin].join(' '),
        ...(server.unavailableActions === undefined || Object.keys(server.unavailableActions).length === 0
          ? {}
          : { unavailableActions: server.unavailableActions }),
      }
    })
}

/** Pure probe outcome block shared by the server detail view and setup wizard. */
export function probeOutcomeNode(probe: McpProbeOutcomeFacts, t: MayflyTranslate): MayflyUiNode {
  const rows: MayflyField[] = [
    field(t('Status'), t(probe.ok ? 'Probe succeeded' : 'Probe failed'), probe.ok ? 'success' : 'danger'),
    field(t('Duration'), t('{ms} ms', { ms: probe.durationMs })),
  ]
  if (probe.serverInfo !== undefined) {
    rows.push(field(t('Server info'), `${probe.serverInfo.name} ${probe.serverInfo.version}`.trim()))
  }
  if (probe.ok) {
    const names = probe.toolNames ?? []
    const preview = names.length === 0
      ? t('No tools registered')
      : `${names.slice(0, 8).join(', ')}${names.length > 8 || probe.truncated ? ` ${t('(list truncated)')}` : ''}`
    rows.push(field(t('Discovered tools'), `${names.length} · ${preview}`))
  } else if (probe.stage !== undefined) {
    rows.push(field(t('Stage'), t(probe.stage), 'danger'))
  }
  rows.push(field(
    t('Cleanup'),
    t(probe.closeConfirmed ? 'Close confirmed' : 'Close unconfirmed'),
    probe.closeConfirmed && probe.cleanupError === undefined ? 'muted' : 'warning',
  ))
  return ui.stack.column([
    ui.divider({ label: t('Last probe') }),
    ui.fields(rows),
    ...(probe.error === undefined || probe.error === '' ? [] : [ui.text(probe.error, { tone: 'danger', overflow: 'wrap' })]),
    ...(probe.cleanupError === undefined || probe.cleanupError === '' ? [] : [ui.text(probe.cleanupError, { tone: 'warning', overflow: 'wrap' })]),
  ])
}

/** Redacted configuration, live connection state, and Session visibility detail view. */
export function serverConfigNode(server: McpServerFacts, t: MayflyTranslate): MayflyUiNode {
  const originText = server.origin === 'configured'
    ? t('Configured in settings')
    : server.origin === 'plugin'
      ? t('Registered by plugin')
      : t('Discovered in session')
  const visibilityText = server.visibility === undefined ? t('No active session') : t(server.visibility)
  const visibilityTone: MayflyTone = server.visibility === 'synced' ? 'success' : server.visibility === 'restricted' ? 'warning' : 'muted'

  const statusRows: MayflyField[] = [
    field(t('Connection'), formatConnectionText(server.connection, t), PHASE_TONE[server.connection.phase]),
    field(t('Origin'), originText),
    field(t('Session visibility'), visibilityText, visibilityTone),
    field(t('Registered tools'), String(server.registeredCount)),
    field(t('Visible tools'), String(server.toolsVisible.length)),
  ]
  if (server.connection.reason !== undefined) {
    statusRows.push(field(t('Failure reason'), server.connection.reason, 'danger'))
  }
  if (server.connection.attempt !== undefined && server.connection.maxAttempts !== undefined) {
    statusRows.push(field(t('Attempt'), `${server.connection.attempt}/${server.connection.maxAttempts}`))
  }

  const configRows: MayflyField[] = server.config === undefined
    ? [
        field(t('Transport'), t('(not resolved)')),
        field(t('Endpoint'), t('(not resolved)')),
      ]
    : [
        field(t('Transport'), server.config.transport),
        field(t('Enabled'), t(server.config.enabled ? 'Yes' : 'No'), server.config.enabled ? 'success' : 'muted'),
        ...(server.config.transport === 'stdio'
          ? [
              field(t('Command'), server.config.command || t('(none)')),
              field(t('Arguments'), server.config.argsPreview || t('(none)')),
              field(t('Working directory'), server.config.cwd || t('(none)')),
              field(t('Environment'), formatRedactedEntries(server.config.envEntries, t)),
            ]
          : [
              field(t('Endpoint'), server.config.url || t('(none)')),
              field(t('Headers'), formatRedactedEntries(server.config.headerEntries, t)),
            ]),
        field(t('Startup timeout'), server.config.startupTimeoutMs === undefined ? t('default') : t('{ms} ms', { ms: server.config.startupTimeoutMs })),
        field(t('Tool call timeout'), server.config.toolCallTimeoutMs === undefined ? t('default') : t('{ms} ms', { ms: server.config.toolCallTimeoutMs })),
        field(t('Close timeout'), server.config.closeTimeoutMs === undefined ? t('default') : t('{ms} ms', { ms: server.config.closeTimeoutMs })),
        field(t('Auto-reconnect'), server.config.reconnectEnabled === false ? t('No') : t('Yes')),
      ]

  return ui.stack.column([
    ui.divider({ label: t('Status') }),
    ui.fields(statusRows),
    ...(server.connection.error === undefined || server.connection.error === '' ? [] : [ui.text(`${t('Error')}: ${server.connection.error}`, { tone: 'danger', overflow: 'wrap' })]),
    ...(server.connection.cleanupError === undefined || server.connection.cleanupError === '' ? [] : [ui.text(`${t('Cleanup incomplete')}: ${server.connection.cleanupError}`, { tone: 'warning', overflow: 'wrap' })]),
    ...(server.visibility === 'restricted' ? [ui.text(t('Tools are registered but restricted for this Agent'), { tone: 'muted' })] : []),
    ui.divider({ label: t('Configuration') }),
    ui.fields(configRows),
    ...(server.probe === undefined ? [] : [probeOutcomeNode(server.probe, t)]),
  ])
}

/** Root `/mcp` server list overlay panel with CRUD, toggle, restart, and probe actions. */
export function listPanel(
  catalog: McpCatalogFacts,
  available: boolean,
  t: MayflyTranslate,
  options: { readonly probingName?: string | undefined, readonly lastProbe?: { readonly serverName: string, readonly result: McpProbeOutcomeFacts } | undefined } = {},
): MayflyUiNode {
  const emptyList = catalog.servers.length === 0
  const items: MayflyActionItem[] = [
    {
      id: 'add',
      label: t('Add server'),
      hintLabel: t('add'),
      key: 'a',
      intent: 'primary',
      disabled: !catalog.writable || !catalog.mcpManagerAvailable,
      ...(!catalog.mcpManagerAvailable
        ? { disabledReason: t('MCP manager is unavailable on this Host') }
        : !catalog.writable
          ? { disabledReason: t('Settings are read-only') }
          : {}),
    },
    { id: 'edit', label: t('Edit'), hintLabel: t('edit'), key: 'e', hidden: true, disabled: emptyList, selections: [{ pagePath: [], controlId: 'servers' }] },
    { id: 'toggle', label: t('Enable / Disable'), hintLabel: t('toggle'), key: 't', hidden: true, disabled: emptyList, selections: [{ pagePath: [], controlId: 'servers' }] },
    { id: 'restart', label: t('Restart'), hintLabel: t('restart'), key: 'r', hidden: true, disabled: emptyList, selections: [{ pagePath: [], controlId: 'servers' }] },
    { id: 'probe', label: t('Probe'), hintLabel: t('probe'), key: 'p', hidden: true, disabled: emptyList, selections: [{ pagePath: [], controlId: 'servers' }] },
    {
      id: 'delete',
      label: t('Delete'),
      hintLabel: t('delete'),
      semantic: 'delete',
      hidden: true,
      intent: 'danger',
      disabled: emptyList,
      selections: [{ pagePath: [], controlId: 'servers' }],
      confirm: {
        title: t('Delete selected MCP server?'),
        detail: t('Removes the server configuration from mcp-manager settings. Any referenced credentials remain stored.'),
        confirmLabel: t('Delete'),
        tone: 'danger',
      },
    },
    { id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), key: 'shift+r', hidden: true },
  ]
  return panel({
    title: t('MCP servers'),
    escapeLabel: 'close',
    body: ui.stack.column([
      ...(available ? [] : [ui.text(t('MCP catalog unavailable; showing the last snapshot'), { tone: 'danger', overflow: 'wrap' })]),
      ...(!catalog.mcpManagerAvailable ? [ui.text(t('Host does not expose mcpManager; showing session tool visibility only'), { tone: 'muted', overflow: 'wrap' })] : []),
      ...(catalog.sessionCatalogError !== undefined && catalog.sessionActive
        ? [ui.text(t('Session tool visibility unavailable: {error}', { error: catalog.sessionCatalogError }), { tone: 'warning', overflow: 'wrap' })]
        : []),
      ...(!catalog.sessionActive ? [ui.text(t('Select or start a session to inspect per-session tool visibility and resources.'), { tone: 'muted', overflow: 'wrap' })] : []),
      ...(options.probingName !== undefined ? [ui.loader({ message: t('Probing {name}…', { name: options.probingName }) })] : []),
      ...(options.probingName === undefined && options.lastProbe !== undefined
        ? [ui.text(
            options.lastProbe.result.ok
              ? t('Probe of "{name}" succeeded ({count} tools, {ms} ms)', {
                  name: options.lastProbe.serverName,
                  count: options.lastProbe.result.toolNames?.length ?? 0,
                  ms: options.lastProbe.result.durationMs,
                })
              : t('Probe of "{name}" failed at {stage}: {error}', {
                  name: options.lastProbe.serverName,
                  stage: t(options.lastProbe.result.stage ?? 'connect'),
                  error: options.lastProbe.result.error ?? '',
                }),
            { tone: options.lastProbe.result.ok ? 'success' : 'danger', overflow: 'wrap' },
          )]
        : []),
      ui.list({
        id: 'servers',
        role: 'browse',
        selectedIds: [],
        filterable: true,
        filterMode: 'slash',
        items: serverItems(catalog, t),
        empty: ui.empty({
          title: t('No MCP servers are declared'),
          ...(catalog.mcpManagerAvailable && catalog.writable ? { description: t('Press a to add an MCP server') } : {}),
        }),
      }),
      ...(catalog.orphanCount === 0 ? [] : [ui.text(t('{count} registered MCP tools have no declared server', { count: catalog.orphanCount }), { tone: 'muted' })]),
      ui.actions({ id: 'mcp-actions', items }),
    ]),
  })
}

/** Per-server detail panel with `Tools`, `Configuration`, and `Resources` tabs. */
export function serverPage(
  server: McpServerFacts,
  tab: ServerTab,
  resources: ResourceState | undefined,
  t: MayflyTranslate,
  options: {
    readonly sessionActive?: boolean | undefined
    readonly writable?: boolean | undefined
    readonly mcpManagerAvailable?: boolean | undefined
    readonly probing?: boolean | undefined
  } = {},
): MayflyUiNode {
  const sessionActive = options.sessionActive ?? true
  const writable = options.writable ?? true
  const mcpManagerAvailable = options.mcpManagerAvailable ?? true
  const prefix = `mcp__${server.serverName}__`
  const tools = server.toolsVisible.map(schema => ({
    id: schema.name,
    label: schema.name.startsWith(prefix) ? schema.name.slice(prefix.length) : schema.name,
    detail: firstSentence(schema.description),
  }))
  const toolPage = ui.list({
    id: 'tools',
    role: 'browse',
    filterable: true,
    filterMode: 'slash',
    selectedIds: [],
    items: tools,
    empty: ui.empty({
      title: t(!sessionActive ? 'Select or start a session to inspect per-session tool visibility and resources.' : server.registeredCount > 0 ? 'No tools visible to this session' : 'No tools registered'),
    }),
  })
  const configBody = ui.stack.column([
    ...(options.probing === true ? [ui.loader({ message: t('Probing {name}…', { name: server.serverName }) })] : []),
    serverConfigNode(server, t),
  ])
  const configPage = ui.scroll(configBody, { scrollbar: true })
  let resourcesPage: MayflyUiNode
  if (!sessionActive) {
    resourcesPage = ui.empty({ title: t('Select or start a session to browse MCP resources') })
  } else if (resources === undefined || (resources.loading && resources.items.length === 0)) {
    resourcesPage = ui.loader({})
  } else if (resources.error !== undefined) {
    resourcesPage = ui.text(resources.error, { tone: 'danger', overflow: 'wrap' })
  } else {
    resourcesPage = ui.stack.column([
      ui.text(resources.templates ? t('Templates') : t('Resources'), { tone: 'muted' }),
      ui.list({
        id: 'resources',
        role: 'browse',
        filterable: true,
        filterMode: 'slash',
        selectedIds: [],
        items: resourceItems(resources.items),
        empty: ui.empty({ title: t('No resources') }),
      }),
      ...(resources.loading ? [ui.loader({})] : []),
    ])
  }

  const actions: MayflyActionItem[] = [
    ...(tab === 'resources'
      ? [
          { id: 'resources', label: t('Resources'), hintLabel: t('resources'), key: 'v', hidden: true, disabled: resources !== undefined && !resources.templates },
          { id: 'templates', label: t('Templates'), hintLabel: t('templates'), key: 't', hidden: true, disabled: resources?.templates === true },
          ...(resources?.cursor !== undefined && !resources.loading ? [{ id: 'more', label: t('More'), hintLabel: t('more'), key: 'm', hidden: true }] : []),
          { id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh' as const, hidden: true },
        ]
      : [
          { id: 'toggle', label: t('Enable / Disable'), hintLabel: t('toggle'), key: 't', hidden: true, disabled: !server.managed || !writable, ...(!server.managed ? { disabledReason: server.unavailableActions?.toggle ?? t('Managed by a plugin (read-only)') } : !writable ? { disabledReason: t('Settings are read-only') } : {}) },
          { id: 'restart', label: t('Restart'), hintLabel: t('restart'), key: 'r', hidden: true, disabled: !mcpManagerAvailable || !server.configured, ...(!mcpManagerAvailable ? { disabledReason: t('MCP manager is unavailable on this Host') } : !server.configured ? { disabledReason: t('Server is not active in MCP manager') } : {}) },
          { id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), key: 'shift+r', hidden: true },
        ]),
    { id: 'edit', label: t('Edit'), hintLabel: t('edit'), key: 'e', hidden: true, disabled: !server.managed || !writable },
    { id: 'probe', label: t('Probe'), hintLabel: t('probe'), key: 'p', hidden: true, disabled: !mcpManagerAvailable || !server.configured },
    {
      id: 'delete',
      label: t('Delete'),
      hintLabel: t('delete'),
      semantic: 'delete',
      hidden: true,
      intent: 'danger',
      disabled: !server.managed || !writable,
      confirm: {
        title: t('Delete MCP server "{name}"?', { name: server.serverName }),
        detail: t('Removes the server configuration from mcp-manager settings. Any referenced credentials remain stored.'),
        confirmLabel: t('Delete'),
        tone: 'danger',
      },
    },
  ]

  return panel({
    title: server.serverName,
    escapeLabel: 'back',
    body: ui.stack.column([
      ui.tabs({
        id: 'server-pages',
        activeId: tab,
        items: [
          { id: 'tools', label: t('Tools'), count: server.toolsVisible.length },
          { id: 'config', label: t('Configuration') },
          { id: 'resources', label: t('Resources') },
        ],
      }),
      ui.child(toolPage, { tab: { controlId: 'server-pages', itemId: 'tools' }, grow: 1, minSize: 1 }),
      ui.child(configPage, { tab: { controlId: 'server-pages', itemId: 'config' }, grow: 1, minSize: 1 }),
      ui.child(resourcesPage, { tab: { controlId: 'server-pages', itemId: 'resources' }, grow: 1, minSize: 1 }),
      ui.actions({ id: 'server-actions', items: actions }),
    ]),
  })
}

export function toolPanel(server: McpServerFacts, schema: ToolSchemaFacts, t: MayflyTranslate): MayflyUiNode {
  return panel({
    title: schema.name,
    subtitle: server.serverName,
    escapeLabel: 'back',
    body: ui.stack.column([
      ui.child(ui.scroll(ui.stack.column([
        ui.fields([{ label: t('Name'), value: [{ text: schema.name }] }]),
        ui.divider({ label: t('Description') }),
        schema.description.length === 0 ? ui.text(t('(no description)'), { tone: 'muted' }) : ui.markdown(schema.description),
        ui.divider({ label: t('Parameters') }),
        schema.parameters === undefined ? ui.text(t('(no parameters)'), { tone: 'muted' }) : ui.code(JSON.stringify(schema.parameters, null, 2), { language: 'json' }),
      ]), { scrollbar: true }), { basis: 0, grow: 1, minSize: 1 }),
      ui.actions({ id: 'tool-actions', items: [{ id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh', hidden: true }] }),
    ]),
  })
}

export function resourcePanel(server: McpServerFacts, resource: ResourceState, index: number, t: MayflyTranslate): MayflyUiNode {
  const item = resource.items[index]!
  const initial = String(item.uri ?? item.uriTemplate ?? '')
  return panel({
    title: String(item.name ?? initial),
    subtitle: server.serverName,
    escapeLabel: 'back',
    body: ui.stack.column([
      ...(typeof item.description === 'string' && item.description !== '' ? [ui.text(item.description, { tone: 'muted', overflow: 'wrap' })] : []),
      ui.form({ id: 'resource-uri', enterSubmits: 'read', fields: [{ kind: 'input', id: 'uri', label: t('Resource URI'), value: initial }] }),
      ui.actions({ id: 'resource-actions', items: [{ id: 'read', label: t('Read'), hintLabel: t('read'), hidden: true, read: [{ pagePath: [], formId: 'resource-uri' }] }] }),
    ]),
  })
}

export function resourceBodyPanel(server: McpServerFacts, state: { readonly bodyText?: string | undefined, readonly bodyLabel?: string | undefined }, t: MayflyTranslate): MayflyUiNode {
  const text = state.bodyText ?? ''
  return panel({
    title: state.bodyLabel ?? t('Resources'),
    subtitle: server.serverName,
    escapeLabel: 'back',
    body: ui.stack.column([ui.child(ui.scroll(ui.text(text === '' ? t('(no output)') : text, { overflow: 'wrap' }), { id: 'resource-body', scrollbar: true }), { basis: 0, grow: 1, minSize: 1 })]),
  })
}

function resourceItems(items: readonly Record<string, unknown>[]): readonly MayflyListItem[] {
  return items.map((item, index) => ({
    id: String(index),
    label: String(item.name ?? item.uri ?? item.uriTemplate ?? index),
    detail: String(item.description ?? item.uri ?? item.uriTemplate ?? ''),
    searchText: [item.name, item.uri, item.uriTemplate, item.description].filter(value => typeof value === 'string').join(' '),
  }))
}

/** `/provider`-styled Add / Edit MCP server wizard panel. */
export function mcpWizardNode(facts: McpWizardViewFacts, t: MayflyTranslate): MayflyUiNode {
  const { draft, writable, mcpManagerAvailable, connectionFormId } = facts
  const address = (formId: string, itemId: string): MayflyFormAddress => ({
    pagePath: [{ controlId: 'mcp-wizard-tabs', itemId }],
    formId,
  })
  const credentialsPath: MayflyPagePath = [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }]

  const transportFields: MayflyFormField[] = draft.transport === 'stdio'
    ? [
        { kind: 'input', id: 'command', label: t('Command'), value: draft.command, required: true, placeholder: 'npx', help: t('Executable command (supports ${credential:REF})'), disabled: !writable },
        { kind: 'textarea', id: 'args', label: t('Arguments'), value: draft.args, placeholder: '-y\n@modelcontextprotocol/server-filesystem', help: t('One argument per line (supports ${credential:REF})'), disabled: !writable },
        { kind: 'input', id: 'cwd', label: t('Working directory'), value: draft.cwd, placeholder: t('Optional working directory'), disabled: !writable },
        { kind: 'textarea', id: 'env', label: t('Environment variables'), value: draft.env, placeholder: 'GITHUB_TOKEN=${credential:GITHUB_TOKEN}', help: t('KEY=value per line (use ${credential:REF} for secrets)'), disabled: !writable },
      ]
    : [
        { kind: 'input', id: 'url', label: t('Endpoint URL'), value: draft.url, required: true, placeholder: 'https://example.com/mcp', help: t('HTTP/HTTPS MCP endpoint (supports ${credential:REF})'), disabled: !writable },
        { kind: 'textarea', id: 'headers', label: t('Headers'), value: draft.headers, placeholder: 'Authorization: Bearer ${credential:API_KEY}', help: t('Header-Name: value per line (use ${credential:REF} for secrets)'), disabled: !writable },
      ]

  const targetOptions: readonly MayflyListItem[] = draft.transport === 'stdio'
    ? [
        { id: 'env', label: t('Environment variable') },
        { id: 'command', label: t('Command') },
        { id: 'args', label: t('Arguments') },
        { id: 'cwd', label: t('Working directory') },
      ]
    : [
        { id: 'headers', label: t('HTTP header') },
        { id: 'url', label: t('Endpoint URL') },
      ]

  const defaultTarget = draft.transport === 'stdio' ? 'env' : 'headers'

  const createCredentialFormId = facts.createCredentialFormId ?? 'new-credential'
  const credentialItems: readonly MayflyListItem[] = facts.credentials.map(entry => ({
    id: entry.ref,
    label: entry.ref,
    badge: t(entry.configured ? 'Configured' : 'Not configured'),
    detail: [
      entry.masked,
      entry.source,
      entry.writable ? undefined : t('Read-only'),
    ].filter((part): part is string => part !== undefined && part !== '').join(' · '),
  }))

  const connectionPage = ui.stack.column([
    ui.scroll(ui.stack.column([
      ui.form({
        id: connectionFormId,
        fields: [
          {
            kind: 'input',
            id: 'name',
            label: t('Server Name'),
            value: draft.name,
            required: true,
            pattern: '^[A-Za-z0-9_-]{1,32}$',
            patternMessage: t('Use 1–32 letters, digits, underscores, or hyphens'),
            disabled: !writable,
          },
          {
            kind: 'select',
            id: 'transport',
            label: t('Transport'),
            value: draft.transport,
            options: [
              { id: 'stdio', label: 'stdio' },
              { id: 'streamable-http', label: 'streamable-http' },
            ],
            disabled: !writable,
          },
          { kind: 'toggle', id: 'enabled', label: t('Enabled'), value: draft.enabled, disabled: !writable },
          ...transportFields,
        ],
      }),
      ...(facts.probing ? [ui.loader({ message: t('Probing {name}…', { name: facts.savedName ?? (draft.name || facts.titleName) }) })] : []),
      ...(facts.probeResult !== undefined && !facts.probing ? [probeOutcomeNode(facts.probeResult, t)] : []),
    ]), { scrollbar: true }),
  ], { gap: 1 })

  const timeoutsPage = ui.scroll(ui.form({
    id: 'timeouts',
    fields: [
      { kind: 'number', id: 'startupTimeoutMs', label: t('Startup timeout'), value: draft.startupTimeoutMs, min: 1, max: 2_147_483_647, step: 1_000, unit: 'ms', disabled: !writable },
      { kind: 'number', id: 'toolCallTimeoutMs', label: t('Tool call timeout'), value: draft.toolCallTimeoutMs, min: 1, max: 2_147_483_647, step: 1_000, unit: 'ms', disabled: !writable },
      { kind: 'number', id: 'closeTimeoutMs', label: t('Close timeout'), value: draft.closeTimeoutMs, min: 1, max: 2_147_483_647, step: 1_000, unit: 'ms', disabled: !writable },
      { kind: 'toggle', id: 'reconnectEnabled', label: t('Auto-reconnect'), value: draft.reconnectEnabled, disabled: !writable },
    ],
  }), { scrollbar: true })

  const credentialsPage = ui.scroll(ui.stack.column([
    ui.divider({ label: t('Known credential keys') }),
    ui.list({
      id: 'known-credentials',
      role: 'choose',
      mode: 'single',
      acceptVerb: 'none',
      filterable: true,
      filterMode: 'slash',
      selectedIds: credentialItems.length > 0 ? [credentialItems[0]!.id] : [],
      items: credentialItems,
      empty: ui.empty({ title: t('No credential references discovered yet — create one below') }),
    }),
    ui.form({
      id: 'insert-credential',
      fields: [
        { kind: 'select', id: 'insertTarget', label: t('Target field'), value: defaultTarget, options: targetOptions, disabled: !writable },
        { kind: 'input', id: 'insertEntryKey', label: t('Variable / Header name'), value: '', placeholder: draft.transport === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization', disabled: !writable },
        { kind: 'input', id: 'insertPrefix', label: t('Value prefix'), value: '', placeholder: draft.transport === 'stdio' ? '' : 'Bearer ', disabled: !writable },
      ],
    }),
    ui.actions({
      id: 'credential-insert-actions',
      items: [{
        id: 'insert-ref',
        label: t('Insert ${credential:REF}'),
        hintLabel: t('insert'),
        key: 'i',
        disabled: !writable || credentialItems.length === 0,
        submit: [address('insert-credential', 'credentials')],
        selections: [{ pagePath: credentialsPath, controlId: 'known-credentials' }],
      }],
    }),
    ui.divider({ label: t('Create new secret credential') }),
    ui.form({
      id: createCredentialFormId,
      fields: [
        {
          kind: 'input',
          id: 'newKey',
          label: t('Credential key'),
          value: '',
          required: true,
          pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
          patternMessage: t('Use letters, digits, and underscores (not starting with a digit)'),
          disabled: !writable,
        },
        { kind: 'secret', id: 'newSecret', label: t('Secret value'), value: '', required: true, disabled: !writable },
        { kind: 'select', id: 'newTarget', label: t('Target field'), value: defaultTarget, options: targetOptions, disabled: !writable },
        { kind: 'input', id: 'newEntryKey', label: t('Variable / Header name'), value: '', placeholder: draft.transport === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization', disabled: !writable },
        { kind: 'input', id: 'newPrefix', label: t('Value prefix'), value: '', placeholder: draft.transport === 'stdio' ? '' : 'Bearer ', disabled: !writable },
      ],
    }),
    ui.actions({
      id: 'credential-create-actions',
      items: [{
        id: 'create-credential',
        label: t('Save secret & insert'),
        hintLabel: t('create & insert'),
        key: 'c',
        disabled: !writable,
        submit: [address(createCredentialFormId, 'credentials')],
      }],
    }),
  ], { gap: 1 }), { scrollbar: true })

  const footerItems: MayflyActionItem[] = [
    {
      id: 'save',
      label: t('Save'),
      hintLabel: t('save'),
      semantic: 'save',
      intent: 'primary',
      submit: [address(connectionFormId, 'connection'), address('timeouts', 'timeouts')],
      disabled: !writable,
    },
    writable
      ? {
          id: 'save-probe',
          label: t('Save & Probe'),
          hintLabel: t('save & probe'),
          key: 'p',
          busy: facts.probing,
          submit: [address(connectionFormId, 'connection'), address('timeouts', 'timeouts')],
          disabled: !mcpManagerAvailable,
          ...(!mcpManagerAvailable ? { disabledReason: t('MCP manager is unavailable on this Host') } : {}),
        }
      : {
          id: 'probe-saved',
          label: t('Probe'),
          hintLabel: t('probe'),
          key: 'p',
          busy: facts.probing,
          disabled: facts.savedName === undefined || !mcpManagerAvailable,
        },
  ]

  return panel({
    title: facts.mode === 'add' ? t('Add MCP server') : t('Configure MCP "{name}"', { name: facts.titleName }),
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ui.child(tabs({
        tabs: {
          id: 'mcp-wizard-tabs',
          activeId: 'connection',
          items: [
            { id: 'connection', label: t('General & Transport') },
            { id: 'timeouts', label: t('Timeouts') },
            { id: 'credentials', label: t('Credentials') },
          ],
        },
        pages: {
          connection: connectionPage,
          timeouts: timeoutsPage,
          credentials: credentialsPage,
        },
        pageGrow: true,
      }), { grow: 1, minSize: 1 }),
      ui.actions({ id: 'mcp-wizard-actions', items: footerItems }),
    ], { gap: 1 }),
  })
}
