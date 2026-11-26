/** Reference workspace/session browser over authoritative native Client snapshots. @module */
import type { SessionSummary, SessionSearchResultItem } from '@deepseek-ai/dsh-api-session-controller/client'
import type { DirectoryListing, WorkspaceId, WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import {
  DIRECTORY_PARENT_ID,
  directoryPickerNode,
  validateDirectoryName,
  visibleDirectoryEntries,
  type DirectoryPickerMode,
} from '../../interaction/directory-picker-model.ts'
import { SessionBrowser, type SessionBrowserFacts } from '../../interaction/session-browser-model.ts'
import { sessionListItem, type SessionListFacts } from '../../interaction/session-list-model.ts'
import {
  sessionWorkspaceTab,
  workspaceManagerNode,
  workspaceRenameNode,
  type SessionWorkspaceLabelFacts,
} from '../../interaction/session-workspaces-model.ts'
import { memoizedLocaleTranslator, type MayflyTranslate } from '../../frontend/locale.ts'
import { interactionTranslator, mountInteractionLocale } from '../../interaction/locale.ts'
import type { MayflyUiActionEvent, MayflyUiActionReply, MayflyUiEventContext, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { HostClient, SessionRef } from '../../client/types.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { RemoteFeatureOperation, remoteErrorMessage, remoteProperty, remoteValue } from './official.ts'

/** Self-contained Chinese translations for `/sessions` pinning, reordering, workspace management, and directory browsing. */
const SESSIONS_WORKSPACES_ZH = {
  'pinned': '已置顶',
  'Pin or unpin session': '置顶或取消置顶会话',
  'Pin session': '置顶会话',
  'Unpin session': '取消置顶会话',
  'pin': '置顶',
  'unpin': '取消置顶',
  'Unarchive session first': '请先取消归档该会话',
  'Move session up': '上移会话',
  'Move session down': '下移会话',
  'move up': '上移',
  'move down': '下移',
  'Already at the top': '已在最顶部',
  'Already at the bottom': '已在最底部',
  'Clear search to reorder sessions': '请先清除搜索再调整顺序',
  'Subagent sessions follow their parent': '子代理会话跟随其父会话',
  'Session is not in a registered workspace': '该会话不在已注册的工作区中',
  'Manage workspaces': '管理工作区',
  'Loading workspaces…': '正在加载工作区…',
  'No workspaces registered': '暂无已注册的工作区',
  'Press n to add a workspace folder.': '按 n 添加工作区文件夹。',
  '1 session': '1 个会话',
  '{count} sessions': '{count} 个会话',
  'Create workspace': '新建工作区',
  'new workspace': '新建工作区',
  'Rename workspace': '重命名工作区',
  'rename': '重命名',
  'Move workspace up': '上移工作区',
  'Move workspace down': '下移工作区',
  'Delete workspace': '删除工作区',
  'Delete selected workspace?': '删除所选工作区？',
  'Removes this workspace from the list. Folder files and session history are kept; its sessions stay accessible under Other sessions.': '将从工作区列表中移除该项。文件夹内容与会话记录均会保留，其会话仍可在“其他会话”中访问。',
  'Delete': '删除',
  'Workspace name': '工作区名称',
  'Enter a workspace name': '请输入工作区名称',
  'Workspace "{title}" ready': '工作区“{title}”已就绪',
  'Select workspace folder': '选择工作区文件夹',
  'Current folder': '当前文件夹',
  'Breadcrumb': '路径层级',
  'Loading directories…': '正在加载目录…',
  'Showing the first {count} directories; press / to filter or g to jump to a path.': '仅显示前 {count} 个目录；按 / 筛选或按 g 跳转到指定路径。',
  'No subdirectories': '没有子目录',
  'Press s to select this folder or n to create a subfolder.': '按 s 选择当前文件夹，或按 n 新建子文件夹。',
  'Select current folder': '选择当前文件夹',
  'select folder': '选择文件夹',
  'Wait for directory listing': '等待目录列表加载完成',
  'New folder': '新建文件夹',
  'new folder': '新建文件夹',
  'Folder name': '文件夹名称',
  'Create folder': '创建文件夹',
  'create': '创建',
  'Enter a folder name': '请输入文件夹名称',
  'Folder name cannot be "." or ".."': '文件夹名称不能为“.”或“..”',
  'Folder name cannot contain path separators': '文件夹名称不能包含路径分隔符',
  'A folder named "{name}" already exists.': '已存在名为“{name}”的文件夹。',
  'Go to folder': '跳转到文件夹',
  'go to path': '跳转路径',
  'Host directory path': 'Host 目录路径',
  'Open folder': '打开文件夹',
  'open': '打开',
  'Add workspace by path': '按路径添加工作区',
  'Remote directory browsing is unavailable on this Host. Enter an existing absolute Host path to add a workspace.': '当前 Host 不支持远程目录浏览。请输入已存在的 Host 绝对路径以添加工作区。',
  'Workspace directory path': '工作区目录路径',
  'Enter a directory path': '请输入目录路径',
  'Hide hidden folders': '隐藏隐藏文件夹',
  'Show hidden folders': '显示隐藏文件夹',
  'hide hidden': '隐藏点目录',
  'show hidden': '显示点目录',
  'hidden': '隐藏',
} as const

const SESSIONS_WORKSPACES_CATALOG = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(SESSIONS_WORKSPACES_ZH).map(key => [key, key]))),
  zh: SESSIONS_WORKSPACES_ZH,
})

/** Final application dependency: the router owns selection, the browser owns only presentation. */
export interface RemoteSessionsBrowser {
  open(client: HostClient, current: SessionRef | undefined, select: (sessionId: string) => void, signal?: AbortSignal): void
}

/** Host paths and the integrator's independent child-conversation presentation. */
interface RemoteSessionsBrowserOptions {
  readonly home?: (client: HostClient) => string
  readonly directory?: () => string
  readonly openChild?: (client: HostClient, address: SubagentAddress, signal: AbortSignal) => Promise<void>
}

interface BrowserProjectionValues {
  readonly title?: string
  readonly sessionListMetadata?: { readonly lastPromptAt?: number }
  readonly tokenUsage?: { readonly uncachedInputTokens: number, readonly cacheReadTokens: number, readonly cacheWriteTokens: number, readonly outputTokens: number }
  readonly sessionStats?: SessionListFacts['stats']
  readonly modelSelection?: { readonly lastUsed?: SessionListFacts['model'], readonly next?: SessionListFacts['model'] }
  readonly agentPreset?: string
}

type SessionsSubpage =
  | { readonly kind: 'workspaces', readonly focusItem?: { readonly id: string, readonly rev: number } | undefined }
  | { readonly kind: 'workspace-rename', readonly workspaceId: WorkspaceId, readonly currentTitle: string, readonly path: string, readonly error: string }
  | {
      readonly kind: 'directory-picker'
      readonly mode: DirectoryPickerMode
      readonly listing?: DirectoryListing | undefined
      readonly loading: boolean
      readonly showHidden: boolean
      readonly unavailable: boolean
      readonly error: string
      readonly draftPath: string
      readonly draftFolderName: string
      readonly focusItem?: { readonly id: string, readonly rev: number } | undefined
    }

/** Adapt one Client summary's readonly facts; listing never retains a Session or opens history. */
export function remoteSessionListFacts(
  summary: SessionSummary,
  options: {
    readonly current: boolean
    readonly archived: boolean
    readonly pinned?: boolean
    readonly reminders: ReadonlySet<string>
    readonly now: number
    readonly values?: Readonly<Record<string, unknown>>
  },
): SessionListFacts {
  const values = { ...summary.projectionValues, ...options.values } as BrowserProjectionValues
  const title = (values.title ?? summary.title)?.trim()
  const stats = values.sessionStats
  const promptedAt = values.sessionListMetadata?.lastPromptAt ?? (stats !== undefined && stats.turns > 0 ? summary.updatedAt : undefined)
  const lastActiveAt = summary.running ? options.now : promptedAt
  const usage = values.tokenUsage
  const model = values.modelSelection?.lastUsed ?? values.modelSelection?.next
  const pinned = options.pinned === true && !options.archived
  return {
    id: summary.id, running: summary.running, archived: options.archived, current: options.current,
    reminders: options.reminders.has(summary.id), migrationRequired: summary.formatStatus === 'migration-required',
    ...pinned ? { pinned: true } : {},
    ...title === undefined || title === '' ? {} : { title },
    ...summary.cwd === undefined ? {} : { cwd: summary.cwd },
    ...lastActiveAt === undefined ? {} : { lastActiveAt },
    ...summary.parentId === undefined ? {} : { parentId: summary.parentId },
    ...summary.origin === undefined ? {} : { origin: summary.origin },
    ...values.agentPreset === undefined ? {} : { preset: values.agentPreset },
    ...usage === undefined ? {} : { tokens: { input: usage.uncachedInputTokens, cacheRead: usage.cacheReadTokens, cacheWrite: usage.cacheWriteTokens, output: usage.outputTokens } },
    ...stats === undefined ? {} : { stats },
    ...model === undefined ? {} : { model },
  }
}

const SEARCH_ID = 'search:all'
const OTHER_ID = 'workspace:unregistered'
type SessionsContext = Pick<RemoteFeatureContext, 'ctx' | 'hosts' | 'notice' | 'subscribeLocale'>

/** Extract a concise single-line message from a Workspace or Remote failure. */
function workspaceFailureText(error: unknown): string {
  const rpcError = remoteProperty(error, 'rpcError')
  if (rpcError !== undefined) return remoteErrorMessage(rpcError)
  return remoteErrorMessage(error)
}

type ActivateActionEvent = Extract<MayflyUiActionEvent, { readonly kind: 'activate' }>

/** Read a submitted or read single-field value, preserving prefilled text when unchanged. */
function readSubmittedText(event: ActivateActionEvent, fieldId: string, fallback = ''): string {
  const field = event.inputs?.forms[0]?.fields.find(entry => entry.id === fieldId)
  if (field === undefined || field.change === 'unchanged') return fallback
  return typeof field.value === 'string' ? field.value : ''
}

/** Read the selected row id from a list-targeted action event. */
function selectedRowId(event: ActivateActionEvent): string | undefined {
  return event.inputs?.selections?.[0]?.selectedIds[0] ?? event.itemId
}

/** Native Client browsing with generation-owned reads, confirmations, and unload cleanup. */
export class RemoteSessionsBrowserController implements RemoteSessionsBrowser {
  private readonly t: MayflyTranslate
  private readonly offTopology: () => void
  private operation: RemoteFeatureOperation | undefined
  private browser: RemoteBrowserPanel | undefined
  private disposed = false

  constructor(private readonly context: SessionsContext, private readonly options: RemoteSessionsBrowserOptions = {}) {
    mountInteractionLocale(context.ctx)
    context.ctx.inject(['mayflyLocale'], (localeCtx) => {
      localeCtx.effect(() => localeCtx.mayflyLocale.register('remote-workspaces', SESSIONS_WORKSPACES_CATALOG))
    })
    const interactionT = interactionTranslator(context.ctx)
    const workspacesT = memoizedLocaleTranslator(context.ctx, 'remote-workspaces').translate
    this.t = (key, values) => Object.hasOwn(SESSIONS_WORKSPACES_ZH, key) ? workspacesT(key, values) : interactionT(key, values)
    this.offTopology = context.hosts.subscribe(() => {
      if (this.operation?.valid() === false) this.operation.dispose()
    })
  }

  /** Open one exact Host catalog, or focus its existing browser and original invocation. */
  open(client: HostClient, current: SessionRef | undefined, select: (sessionId: string) => void, signal?: AbortSignal): void {
    if (signal?.aborted === true || this.context.ctx.mayflyOverlays.focus('mayfly.sessions')) return
    this.operation?.dispose()
    if (this.disposed || !this.context.hosts.list().includes(client)) return
    const selected = this.context.hosts.current()
    // Native snapshot getters are synchronous; this exact attached Client is still admitted here.
    const operation = new RemoteFeatureOperation(this.context, client, selected?.client === client ? selected : undefined, signal)
    this.operation = operation
    const t = this.t
    const home = this.options.home?.(client) ?? ''
    let scope: string | undefined
    let detailId: string | undefined
    let subpage: SessionsSubpage | undefined
    let focusSession: { readonly id: string, readonly rev: number } | undefined
    let focusRev = 0
    let activity = ''
    let message = ''
    let loading = true
    let mutating = false
    let loadingReminders = true
    let reminders: ReadonlySet<string> = new Set()
    let searchItems: readonly SessionSearchResultItem[] | undefined
    let readGeneration = 0
    let detailGeneration = 0
    let pickerGeneration = 0
    let searchLifetime: AbortController | undefined
    let pickerLifetime: AbortController | undefined
    let panel!: RemoteBrowserPanel

    const valid = (): boolean => operation.valid()
    const catalog = (): readonly SessionSummary[] => {
      const value = client.sessions.list.getSnapshot()
      return value.ids.flatMap(id => value.byId[id] === undefined ? [] : [value.byId[id]!])
    }
    const workspaceSnapshot = () => client.workspaces.list.getSnapshot()
    const directory = (): string => catalog().find(row => row.id === current?.sessionId)?.cwd ?? this.options.directory?.() ?? ''
    const membership = (): ReadonlyMap<string, string> => {
      const workspaces = workspaceSnapshot().items
      const result = new Map<string, string>()
      for (const workspace of workspaces) for (const id of workspace.sessionIds) result.set(id, workspace.workspaceId)
      for (const summary of catalog()) {
        if (result.has(summary.id)) continue
        const workspace = workspaces.find(item => item.path === summary.cwd)
        if (workspace !== undefined) result.set(summary.id, workspace.workspaceId)
      }
      return result
    }
    const groups = (): readonly SessionWorkspaceLabelFacts[] => {
      const rows = catalog()
      const placed = membership()
      const currentId = current === undefined ? undefined : placed.get(current.sessionId)
      const workspaces: SessionWorkspaceLabelFacts[] = workspaceSnapshot().items.map(workspace => ({
        id: `workspace:${workspace.workspaceId}`, cwd: workspace.path, title: workspace.title,
        count: rows.filter(row => placed.get(row.id) === workspace.workspaceId).length,
        current: currentId === undefined ? workspace.path === directory() : workspace.workspaceId === currentId,
      }))
      const others = rows.filter(row => !placed.has(row.id))
      if (others.length > 0) workspaces.push({ id: OTHER_ID, cwd: undefined, count: others.length, label: 'Other sessions' })
      return workspaces
    }
    const activeWorkspace = (): WorkspaceView | undefined =>
      scope === undefined || !scope.startsWith('workspace:') || scope === OTHER_ID
        ? undefined
        : workspaceSnapshot().items.find(item => `workspace:${item.workspaceId}` === scope)

    const isPinnedActive = (id: string): boolean => {
      const ws = workspaceSnapshot()
      return ws.pinnedSessionIds.includes(id as SessionId) && !ws.archivedSessionIds.includes(id as SessionId)
    }

    const resetPage = (): void => {
      detailGeneration += 1
      detailId = undefined
      focusSession = undefined
      activity = ''
      searchItems = undefined
      searchLifetime?.abort()
    }
    const abortPicker = (): void => {
      pickerGeneration += 1
      pickerLifetime?.abort()
      pickerLifetime = undefined
    }
    const ensureScope = (): void => {
      const workspaces = groups()
      if (scope === SEARCH_ID || workspaces.some(item => item.id === scope)) return
      scope = (workspaces.find(item => item.current) ?? workspaces.find(item => item.count > 0) ?? workspaces[0])?.id ?? SEARCH_ID
      resetPage()
    }
    const inScope = (): readonly SessionSummary[] => {
      const placed = membership()
      const filtered = catalog().filter(row => scope === SEARCH_ID || (scope === OTHER_ID ? !placed.has(row.id) : `workspace:${placed.get(row.id) ?? ''}` === scope))
      const workspace = activeWorkspace()
      const baseOrder: readonly SessionSummary[] = (() => {
        if (workspace === undefined) {
          const pinRank = new Map<string, number>(workspaceSnapshot().pinnedSessionIds.map((id, index) => [id as string, index]))
          const pinnedRows = filtered
            .filter(row => isPinnedActive(row.id))
            .toSorted((left, right) => (pinRank.get(left.id) ?? 0) - (pinRank.get(right.id) ?? 0))
          const restRows = filtered.filter(row => !isPinnedActive(row.id))
          return [...pinnedRows, ...restRows]
        }
        const byId = new Map(filtered.map(row => [row.id as string, row]))
        const accountedSet = new Set<string>(workspace.sessionIds)
        const accounted = workspace.sessionIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : [])
        const extras = filtered.filter(row => !accountedSet.has(row.id))
        const combined = [...accounted, ...extras]
        return [
          ...combined.filter(row => isPinnedActive(row.id)),
          ...combined.filter(row => !isPinnedActive(row.id)),
        ]
      })()
      return baseOrder
    }
    const reorderPeers = (workspace: WorkspaceView, byId: ReadonlyMap<string, SessionSummary>, pinned: boolean): readonly SessionId[] =>
      workspace.sessionIds.filter((id) => {
        const row = byId.get(id)
        if (row === undefined) return false
        if (row.parentId !== undefined && byId.has(row.parentId)) return false
        return isPinnedActive(id) === pinned
      })

    const sessionUnavailable = (
      summary: SessionSummary,
      byId: ReadonlyMap<string, SessionSummary>,
      workspace: WorkspaceView | undefined,
    ): Readonly<Record<string, string>> => {
      const unavailable: Record<string, string> = {}
      if (workspaceSnapshot().archivedSessionIds.includes(summary.id)) {
        unavailable['pin-toggle'] = t('Unarchive session first')
      }
      if (searchItems !== undefined || scope === SEARCH_ID) {
        const reason = t('Clear search to reorder sessions')
        unavailable['session-move-up'] = reason
        unavailable['session-move-down'] = reason
        return unavailable
      }
      const isChild = summary.parentId !== undefined && byId.has(summary.parentId)
      if (isChild || summary.origin === 'subagent') {
        const reason = t('Subagent sessions follow their parent')
        unavailable['session-move-up'] = reason
        unavailable['session-move-down'] = reason
        return unavailable
      }
      if (workspace === undefined || !workspace.sessionIds.includes(summary.id)) {
        const reason = t('Session is not in a registered workspace')
        unavailable['session-move-up'] = reason
        unavailable['session-move-down'] = reason
        return unavailable
      }
      const peers = reorderPeers(workspace, byId, isPinnedActive(summary.id))
      const index = peers.indexOf(summary.id)
      if (index <= 0) unavailable['session-move-up'] = t('Already at the top')
      if (index < 0 || index >= peers.length - 1) unavailable['session-move-down'] = t('Already at the bottom')
      return unavailable
    }

    const factsOf = (summary: SessionSummary, exact = false): SessionListFacts => {
      const ws = workspaceSnapshot()
      const archived = ws.archivedSessionIds.includes(summary.id)
      const pinned = !archived && ws.pinnedSessionIds.includes(summary.id)
      return remoteSessionListFacts(summary, {
        current: current?.host === client.key && current.sessionId === summary.id,
        archived,
        pinned,
        reminders,
        now: Date.now(),
        ...exact ? { values: client.sessions.list.getSnapshot().projectionsBySession[summary.id]?.values ?? {} } : {},
      })
    }

    const view = (): MayflyUiNode => {
      ensureScope()
      if (subpage?.kind === 'directory-picker') {
        return directoryPickerNode({
          mode: subpage.mode,
          listing: subpage.listing,
          loading: subpage.loading,
          busy: mutating,
          showHidden: subpage.showHidden,
          unavailable: subpage.unavailable,
          error: subpage.error,
          draftPath: subpage.draftPath,
          draftFolderName: subpage.draftFolderName,
          focusItem: subpage.focusItem,
        }, t)
      }
      if (subpage?.kind === 'workspace-rename') {
        const renamePage = subpage
        const ws = workspaceSnapshot().items.find(item => item.workspaceId === renamePage.workspaceId)
        return workspaceRenameNode({
          workspaceId: renamePage.workspaceId,
          currentTitle: ws?.title ?? renamePage.currentTitle,
          path: ws?.path ?? renamePage.path,
          home,
          busy: mutating,
          error: renamePage.error,
        }, t)
      }
      if (subpage?.kind === 'workspaces') {
        const placed = membership()
        const rows = catalog()
        const wsSnapshot = workspaceSnapshot()
        return workspaceManagerNode({
          items: wsSnapshot.items.map(workspace => ({
            workspaceId: workspace.workspaceId,
            title: workspace.title,
            path: workspace.path,
            count: rows.filter(row => placed.get(row.id) === workspace.workspaceId).length,
            current: scope === `workspace:${workspace.workspaceId}`,
          })),
          home,
          busy: loading || mutating,
          loading: loading || wsSnapshot.phase === 'pending',
          message,
          focusItem: subpage.focusItem,
        }, t)
      }
      const allGroups = groups()
      const rows = inScope()
      const byId = new Map(rows.map(row => [row.id as string, row]))
      const workspace = activeWorkspace()
      const items = searchItems === undefined ? scope === SEARCH_ID ? [] : rows.map(summary => {
        const unavailable = sessionUnavailable(summary, byId, workspace)
        const { parentId, ...item } = sessionListItem(factsOf(summary), Date.now(), home, t, scope === OTHER_ID, unavailable)
        return parentId !== undefined && byId.has(parentId) ? { ...item, parentId } : item
      }) : searchItems.flatMap(hit => {
        const summary = byId.get(hit.sessionId)
        if (summary === undefined) return []
        const unavailable = sessionUnavailable(summary, byId, workspace)
        const item = sessionListItem(factsOf(summary), Date.now(), home, t, scope === OTHER_ID || scope === SEARCH_ID, unavailable)
        return [{ ...item, detail: hit.snippet, searchText: `${item.label} ${hit.sessionId} ${summary.cwd ?? ''} ${hit.snippet}` }]
      })
      const summary = detailId === undefined ? undefined : byId.get(detailId)
      if (summary === undefined) detailId = undefined
      // ensureScope admitted a current workspace, whose native WorkspaceView always carries its title.
      const title = scope === SEARCH_ID ? t('All workspaces') : scope === OTHER_ID ? t('Other sessions') : allGroups.find(item => item.id === scope)!.title!
      const detailProjection = summary === undefined ? undefined : client.sessions.list.getSnapshot().projectionsBySession[summary.id]
      const state: SessionBrowserFacts = {
        title, tabs: [...allGroups.map(group => sessionWorkspaceTab(group, directory(), home, t)), { id: SEARCH_ID, label: t('All workspaces') }],
        activeTab: scope!, items, now: Date.now(), globalSearch: scope === SEARCH_ID, awaitingSearch: searchItems === undefined,
        busy: loading || mutating, loading: loading || loadingReminders || workspaceSnapshot().phase === 'pending', message,
        ...(focusSession === undefined ? {} : { focusSession }),
        ...summary === undefined ? {} : { detail: {
          facts: factsOf(summary, true), activity,
          notice: detailProjection?.state === 'migration-required'
            ? t('This session uses an older saved format; its details show the last saved values. Open it to finish the migration.') : '',
        } },
      }
      return SessionBrowser(state, t)
    }

    const publish = (): void => { if (valid()) panel?.refresh() }
    const refresh = async (signal: AbortSignal = operation.signal): Promise<void> => {
      const generation = ++readGeneration
      loading = true
      publish()
      try {
        await client.sessions.refresh()
        if (!valid() || signal.aborted || generation !== readGeneration) return
        message = workspaceSnapshot().state === 'error' ? remoteErrorMessage(workspaceSnapshot().error) : ''
      } catch (error) {
        if (!valid() || signal.aborted || generation !== readGeneration) return
        message = t('Could not load workspaces: {error}', { error: remoteErrorMessage(error) })
      } finally {
        if (valid() && !signal.aborted && generation === readGeneration) { loading = false; publish() }
      }
    }

    const loadDirectory = async (
      targetPath: string | undefined,
      parentSignal: AbortSignal = operation.signal,
      focusCreatedPath?: string,
    ): Promise<MayflyUiActionReply> => {
      if (subpage?.kind !== 'directory-picker') return { kind: 'cancelled' }
      pickerLifetime?.abort()
      pickerLifetime = new AbortController()
      const generation = ++pickerGeneration
      const scanSignal = AbortSignal.any([operation.signal, parentSignal, pickerLifetime.signal])
      subpage = { ...subpage, loading: true, error: '' }
      publish()
      let result: Awaited<ReturnType<HostClient['remote']['directoryPicker']['list']>>
      try {
        result = await client.remote.directoryPicker.list(targetPath, scanSignal)
      } catch (error) {
        if (!valid() || scanSignal.aborted || generation !== pickerGeneration || subpage?.kind !== 'directory-picker') {
          return { kind: 'cancelled' }
        }
        const errorText = remoteErrorMessage(error)
        subpage = { ...subpage, loading: false, error: errorText }
        publish()
        return { kind: 'failed', message: errorText }
      }
      if (!valid() || scanSignal.aborted || generation !== pickerGeneration || subpage?.kind !== 'directory-picker') {
        return { kind: 'cancelled' }
      }
      if (!result.ok) {
        if (result.error.code === 'directory-picker/unavailable') {
          subpage = {
            ...subpage,
            mode: 'manual-path',
            unavailable: true,
            loading: false,
            error: '',
            draftPath: targetPath ?? directory(),
          }
          publish()
          return { kind: 'completed' }
        }
        const errorText = remoteErrorMessage(result.error)
        subpage = { ...subpage, loading: false, error: errorText }
        publish()
        return { kind: 'failed', message: errorText }
      }
      const listing = result.value
      const visible = visibleDirectoryEntries(listing, subpage.showHidden)
      const matchedFocus = focusCreatedPath === undefined ? undefined : visible.find(item => item.path === focusCreatedPath)
      subpage = {
        ...subpage,
        mode: 'browse',
        listing,
        loading: false,
        unavailable: false,
        error: '',
        draftPath: listing.path,
        draftFolderName: '',
        focusItem: matchedFocus === undefined ? undefined : { id: matchedFocus.id, rev: ++focusRev },
      }
      publish()
      return { kind: 'completed' }
    }

    const createWorkspaceAt = async (
      targetPath: string,
      signal: AbortSignal,
      eventContext: MayflyUiEventContext,
    ): Promise<MayflyUiActionReply> => {
      const trimmed = targetPath.trim()
      if (trimmed === '') return { kind: 'failed', message: t('Enter a directory path') }
      mutating = true
      publish()
      try {
        const created = await client.workspaces.create({ path: trimmed })
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        abortPicker()
        scope = `workspace:${created.workspaceId}`
        resetPage()
        subpage = { kind: 'workspaces', focusItem: { id: created.workspaceId, rev: ++focusRev } }
        eventContext.report({ message: t('Workspace "{title}" ready', { title: created.title }), severity: 'success' })
        publish()
        return { kind: 'completed' }
      } catch (error) {
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        const errorText = workspaceFailureText(error)
        if (subpage?.kind === 'directory-picker') subpage = { ...subpage, error: errorText }
        publish()
        return { kind: 'failed', message: errorText }
      } finally {
        if (valid()) { mutating = false; publish() }
      }
    }

    const readDetails = async (event: MayflyUiActionEvent, eventContext: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
      if (event.kind !== 'selection-accept') return { kind: 'completed' }
      if (event.controlId === 'workspaces' && subpage?.kind === 'workspaces') {
        const targetId = event.selectedIds[0]
        const target = workspaceSnapshot().items.find(item => item.workspaceId === targetId)
        if (target === undefined) return { kind: 'failed', message: 'Workspace is no longer listed.' }
        scope = `workspace:${target.workspaceId}`
        subpage = undefined
        resetPage()
        publish()
        return { kind: 'completed' }
      }
      if (event.controlId === 'directories' && subpage?.kind === 'directory-picker') {
        const listing = subpage.listing
        if (listing === undefined) return { kind: 'completed' }
        const chosenId = event.selectedIds[0]
        if (chosenId === DIRECTORY_PARENT_ID) {
          const parentCrumb = listing.crumbs.length >= 2 ? listing.crumbs.at(-2) : undefined
          if (parentCrumb === undefined) return { kind: 'completed' }
          return await loadDirectory(parentCrumb.path, eventContext.signal)
        }
        const entry = visibleDirectoryEntries(listing, subpage.showHidden).find(item => item.id === chosenId)
        if (entry === undefined) return { kind: 'completed' }
        return await loadDirectory(entry.path, eventContext.signal)
      }
      if (event.controlId !== 'sessions') return { kind: 'completed' }
      const summary = inScope().find(row => row.id === event.selectedIds[0])
      if (summary === undefined) return { kind: 'failed', message: 'Session is no longer listed; refresh the catalog.' }
      const generation = ++detailGeneration
      const signal = AbortSignal.any([operation.signal, eventContext.signal])
      try { await client.sessions.refreshProjections(summary.id) }
      catch (error) {
        return !valid() || signal.aborted || generation !== detailGeneration ? { kind: 'cancelled' } : { kind: 'failed', message: `Could not read session details: ${remoteErrorMessage(error)}` }
      }
      if (!valid() || signal.aborted || generation !== detailGeneration) return { kind: 'cancelled' }
      const projection = client.sessions.list.getSnapshot().projectionsBySession[summary.id]
      if (!catalog().some(row => row.id === summary.id)) return { kind: 'failed', message: 'Session is no longer available; refresh the catalog.' }
      if (projection?.state === 'error') return { kind: 'failed', message: `Could not read session details: ${remoteErrorMessage(projection.error)}` }
      detailId = summary.id
      activity = ''
      publish()
      return { kind: 'completed' }
    }

    const actSubpage = async (
      event: Extract<MayflyUiActionEvent, { readonly kind: 'activate' }>,
      signal: AbortSignal,
      eventContext: MayflyUiEventContext,
    ): Promise<MayflyUiActionReply> => {
      if (subpage?.kind === 'directory-picker') {
        if (event.actionId === 'dir-select') {
          if (subpage.listing === undefined) return { kind: 'failed', message: t('Wait for directory listing') }
          return await createWorkspaceAt(subpage.listing.path, signal, eventContext)
        }
        if (event.actionId === 'dir-new-folder') {
          if (subpage.listing === undefined) return { kind: 'failed', message: t('Wait for directory listing') }
          subpage = { ...subpage, mode: 'new-folder', error: '', draftFolderName: '' }
          publish()
          return { kind: 'completed' }
        }
        if (event.actionId === 'dir-create-submit') {
          const listing = subpage.listing
          if (listing === undefined) return { kind: 'failed', message: t('Wait for directory listing') }
          const rawName = readSubmittedText(event, 'name', subpage.draftFolderName)
          const problem = validateDirectoryName(rawName, t)
          if (problem !== undefined) {
            return { kind: 'invalid', errors: [{ pagePath: [], formId: 'dir-new-folder-form', fieldId: 'name', message: problem }] }
          }
          const generation = pickerGeneration
          mutating = true
          publish()
          let created: Awaited<ReturnType<HostClient['remote']['directoryPicker']['createDirectory']>>
          try {
            created = await client.remote.directoryPicker.createDirectory(listing.path, rawName)
          } catch (error) {
            if (!valid() || signal.aborted || generation !== pickerGeneration || subpage?.kind !== 'directory-picker') return { kind: 'cancelled' }
            const errorText = remoteErrorMessage(error)
            subpage = { ...subpage, error: errorText, draftFolderName: rawName }
            return { kind: 'failed', message: errorText }
          } finally {
            if (valid()) { mutating = false; publish() }
          }
          if (!valid() || signal.aborted || generation !== pickerGeneration || subpage?.kind !== 'directory-picker') return { kind: 'cancelled' }
          if (!created.ok) {
            if (created.error.code === 'directory-picker/unavailable') {
              subpage = { ...subpage, mode: 'manual-path', unavailable: true, error: '', draftPath: listing.path }
              publish()
              return { kind: 'completed' }
            }
            const errorText = created.error.code === 'directory-picker/exists'
              ? t('A folder named "{name}" already exists.', { name: rawName })
              : remoteErrorMessage(created.error)
            subpage = { ...subpage, error: errorText, draftFolderName: rawName }
            publish()
            return { kind: 'failed', message: errorText }
          }
          return await loadDirectory(created.value, signal)
        }
        if (event.actionId === 'dir-go-path') {
          subpage = { ...subpage, mode: subpage.unavailable ? 'manual-path' : 'go-path', error: '', draftPath: subpage.listing?.path ?? subpage.draftPath }
          publish()
          return { kind: 'completed' }
        }
        if (event.actionId === 'dir-path-submit') {
          const rawPath = readSubmittedText(event, 'path', subpage.draftPath).trim()
          if (rawPath === '') {
            return { kind: 'invalid', errors: [{ pagePath: [], formId: 'dir-path-form', fieldId: 'path', message: t('Enter a directory path') }] }
          }
          subpage = { ...subpage, draftPath: rawPath }
          return await loadDirectory(rawPath, signal)
        }
        if (event.actionId === 'dir-manual-create') {
          const rawPath = readSubmittedText(event, 'path', subpage.draftPath).trim()
          if (rawPath === '') {
            return { kind: 'invalid', errors: [{ pagePath: [], formId: 'dir-manual-form', fieldId: 'path', message: t('Enter a directory path') }] }
          }
          subpage = { ...subpage, draftPath: rawPath }
          return await createWorkspaceAt(rawPath, signal, eventContext)
        }
        if (event.actionId === 'dir-toggle-hidden') {
          subpage = { ...subpage, showHidden: !subpage.showHidden, focusItem: undefined }
          publish()
          return { kind: 'completed' }
        }
        if (event.actionId === 'dir-refresh') {
          return await loadDirectory(subpage.listing?.path, signal)
        }
        return { kind: 'completed' }
      }

      if (subpage?.kind === 'workspace-rename') {
        if (event.actionId !== 'workspace-rename-save') return { kind: 'completed' }
        const rawTitle = readSubmittedText(event, 'title', subpage.currentTitle).trim()
        if (rawTitle === '') {
          return { kind: 'invalid', errors: [{ pagePath: [], formId: 'workspace-rename-form', fieldId: 'title', message: t('Enter a workspace name') }] }
        }
        const targetId = subpage.workspaceId
        mutating = true
        publish()
        try {
          await client.workspaces.rename(targetId, rawTitle)
          if (!valid() || signal.aborted) return { kind: 'cancelled' }
          subpage = { kind: 'workspaces', focusItem: { id: targetId, rev: ++focusRev } }
          publish()
          return { kind: 'completed' }
        } catch (error) {
          if (!valid() || signal.aborted) return { kind: 'cancelled' }
          const errorText = workspaceFailureText(error)
          if (subpage?.kind === 'workspace-rename' && subpage.workspaceId === targetId) {
            subpage = { ...subpage, currentTitle: rawTitle, error: errorText }
          }
          publish()
          return { kind: 'failed', message: errorText }
        } finally {
          if (valid()) { mutating = false; publish() }
        }
      }

      if (subpage?.kind === 'workspaces') {
        if (event.actionId === 'workspace-create') {
          subpage = {
            kind: 'directory-picker',
            mode: 'browse',
            listing: undefined,
            loading: true,
            showHidden: false,
            unavailable: false,
            error: '',
            draftPath: directory(),
            draftFolderName: '',
          }
          publish()
          void loadDirectory(undefined, operation.signal)
          return { kind: 'completed' }
        }
        const selectedId = selectedRowId(event)
        const items = workspaceSnapshot().items
        const index = items.findIndex(item => item.workspaceId === selectedId)
        const target = index >= 0 ? items[index] : undefined
        if (target === undefined) return { kind: 'completed' }
        if (event.actionId === 'workspace-rename') {
          subpage = { kind: 'workspace-rename', workspaceId: target.workspaceId, currentTitle: target.title, path: target.path, error: '' }
          publish()
          return { kind: 'completed' }
        }
        if (event.actionId === 'workspace-move-up' || event.actionId === 'workspace-move-down') {
          const up = event.actionId === 'workspace-move-up'
          if (up && index === 0) return { kind: 'failed', message: t('Already at the top') }
          if (!up && index >= items.length - 1) return { kind: 'failed', message: t('Already at the bottom') }
          const beforeId = up ? items[index - 1]!.workspaceId : items[index + 2]?.workspaceId
          mutating = true
          publish()
          try {
            await client.workspaces.insertBefore(target.workspaceId, beforeId)
            if (!valid() || signal.aborted) return { kind: 'cancelled' }
            subpage = { kind: 'workspaces', focusItem: { id: target.workspaceId, rev: ++focusRev } }
            publish()
            return { kind: 'completed' }
          } catch (error) {
            if (!valid() || signal.aborted) return { kind: 'cancelled' }
            return { kind: 'failed', message: workspaceFailureText(error) }
          } finally {
            if (valid()) { mutating = false; publish() }
          }
        }
        if (event.actionId === 'workspace-delete') {
          mutating = true
          publish()
          try {
            await client.workspaces.delete(target.workspaceId)
            if (!valid() || signal.aborted) return { kind: 'cancelled' }
            ensureScope()
            subpage = { kind: 'workspaces' }
            publish()
            return { kind: 'completed' }
          } catch (error) {
            if (!valid() || signal.aborted) return { kind: 'cancelled' }
            return { kind: 'failed', message: workspaceFailureText(error) }
          } finally {
            if (valid()) { mutating = false; publish() }
          }
        }
      }
      return { kind: 'completed' }
    }

    const actSessionPin = async (sessionId: SessionId, signal: AbortSignal): Promise<MayflyUiActionReply> => {
      const ws = workspaceSnapshot()
      if (ws.archivedSessionIds.includes(sessionId)) return { kind: 'failed', message: t('Unarchive session first') }
      const currentlyPinned = ws.pinnedSessionIds.includes(sessionId)
      mutating = true
      publish()
      try {
        if (currentlyPinned) await client.workspaces.unpinSession(sessionId)
        else await client.workspaces.pinSession(sessionId)
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        focusSession = { id: sessionId, rev: ++focusRev }
        publish()
        return { kind: 'completed' }
      } catch (error) {
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        return { kind: 'failed', message: workspaceFailureText(error) }
      } finally {
        if (valid()) { mutating = false; publish() }
      }
    }

    const actSessionMove = async (
      sessionId: SessionId,
      direction: 'up' | 'down',
      signal: AbortSignal,
    ): Promise<MayflyUiActionReply> => {
      const rows = inScope()
      const byId = new Map(rows.map(row => [row.id as string, row]))
      const summary = byId.get(sessionId)
      if (summary === undefined) return { kind: 'completed' }
      const workspace = activeWorkspace()
      const unavailable = sessionUnavailable(summary, byId, workspace)
      const actionKey = direction === 'up' ? 'session-move-up' : 'session-move-down'
      if (unavailable[actionKey] !== undefined) return { kind: 'failed', message: unavailable[actionKey]! }
      const peers = reorderPeers(workspace!, byId, isPinnedActive(summary.id))
      const peerIndex = peers.indexOf(summary.id)
      const beforeSessionId = direction === 'up'
        ? peers[peerIndex - 1]!
        : (() => {
            const nextPeer = peers[peerIndex + 1]!
            const nextIdx = workspace!.sessionIds.indexOf(nextPeer)
            return workspace!.sessionIds[nextIdx + 1]
          })()
      mutating = true
      publish()
      try {
        await client.workspaces.insertSessionBefore(workspace!.workspaceId, summary.id, beforeSessionId)
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        focusSession = { id: summary.id, rev: ++focusRev }
        publish()
        return { kind: 'completed' }
      } catch (error) {
        if (!valid() || signal.aborted) return { kind: 'cancelled' }
        return { kind: 'failed', message: workspaceFailureText(error) }
      } finally {
        if (valid()) { mutating = false; publish() }
      }
    }

    const act = async (event: MayflyUiActionEvent, eventContext: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
      // openRemoteBrowser checks exact ownership and caller cancellation before entering this handler.
      if (event.kind === 'selection-accept') return await readDetails(event, eventContext)
      if (event.kind !== 'activate') return { kind: 'completed' }
      const signal = AbortSignal.any([operation.signal, eventContext.signal])
      if (subpage !== undefined) return await actSubpage(event, signal, eventContext)
      if (event.actionId === 'manage-workspaces') {
        resetPage()
        subpage = { kind: 'workspaces' }
        publish()
        return { kind: 'completed' }
      }
      if (event.actionId === 'pin-toggle') {
        const rowId = selectedRowId(event)
        const target = inScope().find(row => row.id === rowId)
        if (target === undefined) return { kind: 'completed' }
        return await actSessionPin(target.id, signal)
      }
      if (event.actionId === 'session-move-up' || event.actionId === 'session-move-down') {
        const rowId = selectedRowId(event)
        const target = inScope().find(row => row.id === rowId)
        if (target === undefined) return { kind: 'completed' }
        return await actSessionMove(target.id, event.actionId === 'session-move-up' ? 'up' : 'down', signal)
      }
      if (event.actionId === 'search') {
        const query = event.inputs?.forms[0]?.fields.find(field => field.id === 'query')?.value
        if (typeof query !== 'string' || query.trim() === '') return { kind: 'failed', message: 'Enter search text' }
        searchLifetime?.abort()
        searchLifetime = new AbortController()
        const searchSignal = AbortSignal.any([signal, searchLifetime.signal])
        eventContext.report({ message: t('Searching conversations…'), severity: 'info' })
        let result: Awaited<ReturnType<HostClient['sessions']['search']>>
        try { result = await client.sessions.search(query.trim(), searchSignal) }
        catch (error) {
          if (!valid() || searchSignal.aborted) return { kind: 'cancelled' }
          throw error
        }
        if (!valid() || searchSignal.aborted) return { kind: 'cancelled' }
        if (!result.ok) return { kind: 'failed', message: remoteErrorMessage(result.error) }
        if (result.value.items.some(item => !catalog().some(row => row.id === item.sessionId))) await refresh(searchSignal)
        if (!valid() || searchSignal.aborted) return { kind: 'cancelled' }
        searchItems = result.value.items
        message = result.value.hasMore ? 'More matches exist; narrow the search.' : ''
        publish()
        return { kind: 'completed' }
      }
      if (event.actionId === 'reload') {
        eventContext.report({ message: t('Loading workspace sessions…'), severity: 'info' })
        resetPage()
        await refresh(signal)
        return signal.aborted || !valid() ? { kind: 'cancelled' } : { kind: 'completed' }
      }
      if (event.actionId === 'refresh' || event.actionId === 'search-all') {
        scope = SEARCH_ID
        resetPage()
        publish()
        return { kind: 'completed' }
      }
      const summary = inScope().find(row => row.id === detailId)
      if (summary === undefined) return { kind: 'completed' }
      const generation = detailGeneration
      if (event.actionId === 'pin-detail') {
        return await actSessionPin(summary.id, signal)
      }
      if (event.actionId === 'open') {
        if (workspaceSnapshot().archivedSessionIds.includes(summary.id)) return { kind: 'failed', message: 'Restore the session first' }
        if (summary.origin === 'subagent' && summary.parentId !== undefined) {
          if (current === undefined) return { kind: 'failed', message: 'Open the lead session first' }
          const address = client.sessions.subagentAddress(summary.id)
          const ancestors = new Set<string>()
          let parent: string | undefined = summary.parentId
          while (parent !== undefined && parent !== current.sessionId && !ancestors.has(parent)) {
            ancestors.add(parent)
            parent = catalog().find(row => row.id === parent)?.parentId
          }
          if (address === undefined || parent !== current.sessionId) return { kind: 'failed', message: 'Open this child’s lead session first' }
          if (this.options.openChild === undefined) return { kind: 'failed', message: 'Opening child conversations is unavailable in this composition' }
          await this.options.openChild(client, address, signal)
          if (!valid() || signal.aborted || generation !== detailGeneration) return { kind: 'cancelled' }
        } else select(summary.id)
        panel.close()
        return { kind: 'completed' }
      }
      try {
        if (event.actionId === 'restore') await client.workspaces.unarchiveSession(summary.id)
        else if (event.actionId === 'archive' || event.actionId === 'stop-archive') await client.workspaces.archiveSession(summary.id, { stopActivity: event.actionId === 'stop-archive' })
        else return { kind: 'completed' }
      } catch (error) {
        if (!valid() || signal.aborted || generation !== detailGeneration) return { kind: 'cancelled' }
        const failure = remoteProperty(error, 'rpcError')
        const details = remoteProperty(failure, 'details')
        const entries = remoteProperty(details, 'activity')
        if (remoteProperty(failure, 'code') !== 'workspace/session-active' || !Array.isArray(entries)) throw error
        activity = entries.map(entry => `${String(remoteProperty(entry, 'kind'))}: ${JSON.stringify(remoteProperty(entry, 'items') ?? [])}`).join('\n')
        return { kind: 'accepted', node: view(), source: [] }
      }
      if (!valid() || signal.aborted || generation !== detailGeneration) return { kind: 'cancelled' }
      resetPage()
      await refresh(signal)
      return signal.aborted || !valid() ? { kind: 'cancelled' } : { kind: 'completed' }
    }

    panel = openRemoteBrowser(this.context, {
      id: 'mayfly.sessions', scope: { kind: 'app', targetId: `sessions:${client.key}` }, signal: operation.signal,
      isCurrent: valid, view,
      observe: event => {
        if (subpage !== undefined || event.kind !== 'tab-change' || event.controlId !== 'session-rail') return
        if (event.tabId !== SEARCH_ID && !groups().some(group => group.id === event.tabId)) return
        scope = event.tabId
        resetPage()
        publish()
      },
      action: act,
      back: () => {
        if (subpage?.kind === 'directory-picker') {
          if (!subpage.unavailable && (subpage.mode === 'new-folder' || subpage.mode === 'go-path')) {
            abortPicker()
            subpage = { ...subpage, mode: 'browse', loading: false, error: '' }
            publish()
            return true
          }
          abortPicker()
          subpage = { kind: 'workspaces' }
          publish()
          return true
        }
        if (subpage?.kind === 'workspace-rename') {
          subpage = { kind: 'workspaces', focusItem: { id: subpage.workspaceId, rev: ++focusRev } }
          publish()
          return true
        }
        if (subpage?.kind === 'workspaces') {
          subpage = undefined
          publish()
          return true
        }
        if (detailId === undefined) return false
        detailGeneration += 1
        detailId = undefined
        activity = ''
        publish()
        return true
      },
      onClosed: () => operation.dispose(),
    })
    this.browser = panel
    operation.onDispose(() => {
      searchLifetime?.abort()
      abortPicker()
      panel.close()
      if (this.operation === operation) { this.operation = undefined; this.browser = undefined }
    })
    operation.onDispose(client.sessions.list.subscribe(publish))
    operation.onDispose(client.workspaces.list.subscribe(publish))
    operation.onDispose(client.state.subscribe(() => { if (!valid()) operation.dispose() }))
    void refresh()
    void (async () => {
      try {
        const entries = await remoteValue(client.remote.schedule.catalog())
        if (valid()) reminders = new Set(entries.filter(entry => entry.status === 'active').flatMap(entry => entry.involvedSessionIds))
      } catch { /* Schedule is optional; the catalog row still works without reminder badges. */ }
      finally { if (valid()) { loadingReminders = false; publish() } }
    })()
  }

  /** Release Frontend observations and pending reads; Host work continues. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.offTopology()
    this.operation?.dispose()
    this.browser?.close()
  }
}
