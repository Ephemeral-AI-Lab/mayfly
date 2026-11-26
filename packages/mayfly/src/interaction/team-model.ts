/**
 * Renderer-neutral Agent Team facts and the `/team` browser: the saved `agentTeam` projection, the root-only team mode
 * gate, the shared disable confirmation, members joined from the Lead's subagent catalog, and the task/member browser.
 * Every fact comes from native projections; nothing here folds Session events or calls the Host.
 * @module @ephemeral-ai/mayfly/interaction/team-model
 */

import type { Context } from '@deepseek-ai/cordis'
import type { TeamProjection, TeamTaskStatus, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import { browser, panel, ui, type MayflyConfirmation, type MayflyField, type MayflyInlineSpan, type MayflyListItem, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { memoizedLocaleTranslator, type MayflyLocaleCatalog, type MayflyTranslate } from '../frontend/locale.ts'

/** The locale namespace every Agent Team surface translates through. */
export const TEAM_LOCALE_NAMESPACE = 'mayfly.team'

const TEAM_ZH: Readonly<Record<string, string>> = {
  'Agent team': '智能体团队',
  'Agent teamwork': '智能体团队协作',
  'Agent teamwork is on': '智能体团队协作已开启',
  'Agent teamwork is off': '智能体团队协作已关闭',
  'Agent teamwork enabled': '已启用智能体团队协作',
  'Agent teamwork disabled': '已停用智能体团队协作',
  'Agent teamwork on for the next session': '下一个会话将开启智能体团队协作',
  'Agent teamwork off for the next session': '下一个会话将关闭智能体团队协作',
  'Agent teamwork is already on': '智能体团队协作已处于开启状态',
  'Agent teamwork is already off': '智能体团队协作已处于关闭状态',
  'Team mode is unavailable': '团队模式不可用',
  'Disable agent teamwork?': '确认停用智能体团队协作？',
  'Disabling agent teamwork during a conversation stops the use of shared task tools and team coordination instructions. Disabling it may affect cache reuse, increase subsequent token usage and costs, and affect collaboration on the current task.':
    '对话过程中停用智能体团队协作，将停止共享任务工具和团队协调指令。停用后可能影响缓存复用、增加后续 token 用量与开销，并影响当前任务的协作效果。',
  'Disable': '确认停用',
  'Cancel': '取消',
  'Team mode can only be configured on a root session': '只能在根会话中配置团队模式',
  'Team state failed to load: {failure}': '团队状态加载失败：{failure}',
  'Tasks': '任务',
  'Members': '成员',
  'No team tasks yet': '暂无团队任务',
  'Status': '状态',
  'Role': '职责',
  'Owner': '负责人',
  'Ready': '可开始',
  'Blocked by': '依赖于',
  'Write scopes': '写入范围',
  'Scope conflicts': '范围冲突',
  'Active tasks': '进行中的任务',
  'Completed tasks': '已完成的任务',
  'pending': '待处理',
  'in progress': '进行中',
  'completed': '已完成',
  'deleted': '已删除',
  'running': '运行中',
  'idle': '空闲',
  'yes': '是',
  'no': '否',
  'none': '无',
  'unassigned': '未分配',
  'blocked': '受阻',
  'scope conflict': '范围冲突',
  'Turn team mode on': '开启团队模式',
  'Turn team mode off': '关闭团队模式',
  'team mode': '团队模式',
  'Open owner conversation': '打开负责人对话',
  'open owner': '打开负责人',
  'No owner yet': '尚无负责人',
  'no session is live yet': '尚无运行中的会话',
  'team': '团队',
  'Open /team': '打开 /team',
  'open /team': '打开 /team',
  'on': '开',
  'off': '关',
  'Owner subagent conversation is unavailable': '负责人子代理对话不可用',
  'External subagents have no local conversation': '外部子代理没有本地对话',
}

/** The Agent Team catalog: English keys are their own messages. */
export const TEAM_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(TEAM_ZH).map(key => [key, key]))),
  zh: TEAM_ZH,
})

/**
 * Register the Agent Team catalog when the caller provides a Cordis locale service; minimal feature-test stubs omit it.
 * @param ctx - the mounting context.
 * @returns the namespace translator, or undefined when the context has no locale service.
 */
export function registerTeamLocale(ctx: Context): MayflyTranslate | undefined {
  if (typeof ctx?.inject !== 'function' || ctx.get('mayflyLocale') === undefined) return undefined
  return mountTeamLocale(ctx)
}

/**
 * Register the Agent Team catalog under the caller's Fiber and return its translator.
 * @param ctx - the mounting context; unload releases the registration.
 * @returns the namespace translator.
 */
export function mountTeamLocale(ctx: Context): MayflyTranslate {
  const current = ctx.get('mayflyLocale')
  if (current !== undefined) {
    ctx.effect(() => current.register(TEAM_LOCALE_NAMESPACE, TEAM_LOCALE))
  } else {
    ctx.inject(['mayflyLocale'], (localeCtx) => {
      localeCtx.effect(() => localeCtx.mayflyLocale.register(TEAM_LOCALE_NAMESPACE, TEAM_LOCALE))
    })
  }
  return memoizedLocaleTranslator(ctx, TEAM_LOCALE_NAMESPACE).translate
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
const STATUSES: ReadonlySet<string> = new Set<TeamTaskStatus>(['pending', 'in_progress', 'completed', 'deleted'])

function readTask(value: unknown): TeamTaskView | undefined {
  if (!isRecord(value) || typeof value['id'] !== 'string' || typeof value['subject'] !== 'string' || typeof value['status'] !== 'string' || !STATUSES.has(value['status'])) return undefined
  return {
    id: value['id'] as TeamTaskView['id'],
    revision: typeof value['revision'] === 'number' ? value['revision'] : 0,
    subject: value['subject'],
    description: typeof value['description'] === 'string' ? value['description'] : '',
    status: value['status'] as TeamTaskStatus,
    blockedBy: strings(value['blockedBy']) as TeamTaskView['blockedBy'],
    writeScopes: strings(value['writeScopes']),
    ...typeof value['ownerId'] === 'string' ? { ownerId: value['ownerId'] as NonNullable<TeamTaskView['ownerId']> } : {},
    ...typeof value['ownerName'] === 'string' ? { ownerName: value['ownerName'] } : {},
    ready: value['ready'] === true,
    writeScopeWarnings: strings(value['writeScopeWarnings']),
  }
}

/**
 * The saved `agentTeam` projection, read at its wire boundary.
 * @param value - the projection snapshot.
 * @returns the Team view, or undefined for an absent or malformed value.
 */
export function readTeamProjection(value: unknown): TeamProjection | undefined {
  if (!isRecord(value) || typeof value['enabled'] !== 'boolean' || !Array.isArray(value['tasks'])) return undefined
  const tasks = value['tasks'].flatMap(task => readTask(task) ?? []).filter(task => task.status !== 'deleted')
  return { enabled: value['enabled'], tasks, ...typeof value['failure'] === 'string' ? { failure: value['failure'] } : {} }
}

/**
 * Read a `subagent` identity projection at its wire boundary without mistaking unrelated mock objects for a child descriptor.
 * @param value - the projection snapshot.
 * @returns the child descriptor when valid, otherwise null.
 */
export function readSubagentIdentity(value: unknown): unknown {
  if (!isRecord(value)) return null
  return value['mode'] === 'one-shot' || value['mode'] === 'continuable' ? value : null
}

/** Whether the bottom Team view has content to show: tasks, a load failure, or teammates while team mode is on. */
export function teamVisible(team: TeamProjection | undefined, members: readonly TeamMember[] = []): team is TeamProjection {
  if (team === undefined) return false
  return team.tasks.length > 0 || team.failure !== undefined || (team.enabled && members.length > 0)
}

/** The facts the team mode toggle decides from. */
export interface TeamModeInputs {
  /** The displayed view's presentation kind; side views are never root sessions. */
  readonly kind?: 'primary' | 'btw' | 'subagent' | undefined
  /** The `subagent` identity projection: non-null on a descriptor-backed child. */
  readonly subagent: unknown
  /** The Session catalog's origin for the selected Session. */
  readonly origin?: string | undefined
  readonly team: TeamProjection | undefined
  /** The `modelSelection` projection: a `lastUsed` route means a model request was already sent. */
  readonly modelSelection: unknown
}

/** What the team mode toggle may do on the selected Session. */
export interface TeamModeFacts {
  /** Only a root session configures team mode; Web hides the toggle elsewhere. */
  readonly root: boolean
  /** The saved selection, never an optimistic flip. */
  readonly enabled: boolean
  /** Disabling after a model request asks first with the shared confirmation. */
  readonly confirmDisable: boolean
}

/**
 * Decide the team mode toggle exactly as the Web `TeamModeToggle` does.
 * @param inputs - the selected Session's facts.
 * @returns whether the toggle shows, its saved state, and whether disabling confirms.
 */
export function teamModeFacts(inputs: TeamModeInputs): TeamModeFacts {
  const root = inputs.kind !== 'btw' && inputs.kind !== 'subagent' && inputs.subagent == null && inputs.origin !== 'subagent'
  const enabled = inputs.team?.enabled === true
  const lastUsed = isRecord(inputs.modelSelection) ? inputs.modelSelection['lastUsed'] : undefined
  return { root, enabled, confirmDisable: enabled && lastUsed != null }
}

/**
 * The shared disable confirmation with the Web `TeamDisableConfirmation` copy.
 * @param t - the team translator.
 * @returns the confirmation.
 */
export function teamDisableConfirmation(t: MayflyTranslate): Required<Pick<MayflyConfirmation, 'title' | 'detail' | 'confirmLabel' | 'cancelLabel'>> {
  return {
    title: t('Disable agent teamwork?'),
    detail: t('Disabling agent teamwork during a conversation stops the use of shared task tools and team coordination instructions. Disabling it may affect cache reuse, increase subsequent token usage and costs, and affect collaboration on the current task.'),
    confirmLabel: t('Disable'),
    cancelLabel: t('Cancel'),
  }
}

/** Minimal session catalog facts needed to enrich teammates with live status and fallback title. */
export interface TeamMemberSessionFacts {
  readonly running?: boolean | undefined
  readonly displayTitle?: string | undefined
}

/** One teammate: a continuable child of the Lead, or an owner the catalog no longer names. */
export interface TeamMember {
  readonly id: string
  readonly name: string
  /** Optional role/task description from `subagentCatalog.label` or the session title when distinct from `name`. */
  readonly label?: string | undefined
  /** Whether the teammate's subagent session is currently running. */
  readonly running: boolean
  readonly active: number
  readonly completed: number
  readonly total: number
}

const nonEmpty = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * The Team's members: the Lead's continuable children in catalog order, then task owners the catalog does not name.
 * @param team - the Team view.
 * @param catalog - the Lead's `subagentCatalog` projection.
 * @param sessions - optional Host session summaries indexed by session id for live running state and title fallback.
 * @returns the members with role labels, live running status, and task progress counts.
 */
export function teamMembers(
  team: TeamProjection,
  catalog: unknown,
  sessions?: Readonly<Record<string, TeamMemberSessionFacts | undefined>>,
): readonly TeamMember[] {
  const named = new Map<string, { readonly name: string, readonly label?: string | undefined }>()
  for (const entry of Array.isArray(catalog) ? catalog : []) {
    if (!isRecord(entry) || entry['mode'] !== 'continuable' || typeof entry['id'] !== 'string') continue
    const rawName = nonEmpty(entry['name'])
    const rawLabel = nonEmpty(entry['label'])
    const name = rawName ?? rawLabel ?? entry['id']
    const label = rawLabel !== undefined && rawLabel !== name ? rawLabel : undefined
    named.set(entry['id'], { name, ...label === undefined ? {} : { label } })
  }
  for (const task of team.tasks) {
    if (task.ownerId !== undefined && !named.has(task.ownerId)) named.set(task.ownerId, { name: task.ownerName ?? task.ownerId })
  }
  return [...named].map(([id, entry]): TeamMember => {
    const owned = team.tasks.filter(task => task.ownerId === id)
    const session = sessions?.[id]
    const fallbackLabel = nonEmpty(session?.displayTitle)
    const label = entry.label ?? (fallbackLabel !== undefined && fallbackLabel !== entry.name ? fallbackLabel : undefined)
    return {
      id,
      name: entry.name,
      ...label === undefined ? {} : { label },
      running: session?.running === true,
      active: owned.filter(task => task.status === 'in_progress').length,
      completed: owned.filter(task => task.status === 'completed').length,
      total: owned.length,
    }
  })
}

const STATUS_LABEL = { pending: 'pending', in_progress: 'in progress', completed: 'completed', deleted: 'deleted' } as const satisfies Readonly<Record<TeamTaskStatus, string>>

/** The status mark of one task row. */
export function teamTaskMark(task: TeamTaskView): MayflyInlineSpan {
  if (task.status === 'completed') return { text: '✓', tone: 'success' }
  if (task.status === 'in_progress') return { text: '●', tone: 'accent' }
  if (task.blockedBy.length > 0) return { text: '◌', tone: 'muted' }
  return { text: '○', tone: 'muted' }
}

/** The member mark: working while its subagent is running or it owns an active task. */
export function teamMemberMark(member: TeamMember): MayflyInlineSpan {
  return member.running || member.active > 0 ? { text: '●', tone: 'accent' } : { text: '○', tone: 'muted' }
}

/** Short role/activity summary for one member: its catalog label, else an owned task's subject. */
export function teamMemberSummary(member: TeamMember, tasks: readonly TeamTaskView[]): string | undefined {
  if (member.label !== undefined) return member.label
  const owned = tasks.filter(task => task.ownerId === member.id)
  return (owned.find(task => task.status === 'in_progress') ?? owned[0])?.subject
}

/** Concise status string for one member, avoiding noisy `0/0` counts when no board tasks are owned. */
export function teamMemberStatus(member: TeamMember, t: MayflyTranslate): string {
  const activity = t(member.running || member.active > 0 ? 'running' : 'idle')
  return member.total > 0 ? `${activity} · ${String(member.completed)}/${String(member.total)}` : activity
}

/** The owner a task row names: its saved name, else its id. */
export function teamTaskOwner(task: TeamTaskView): string | undefined {
  return task.ownerName ?? task.ownerId
}

/** The `[blocked]` / `[scope conflict]` badges of one task, translated. */
export function teamTaskBadges(task: TeamTaskView, t: MayflyTranslate): readonly string[] {
  return [
    ...task.blockedBy.length > 0 && task.status !== 'completed' ? [`[${t('blocked')}]`] : [],
    ...task.writeScopeWarnings.length > 0 ? [`[${t('scope conflict')}]`] : [],
  ]
}

/** Row id prefixes shared by the browser and the view. */
export const TEAM_TASK_PREFIX = 'task:'
export const TEAM_MEMBER_PREFIX = 'member:'
/** The `/team` list controls (wide and narrow). */
export const TEAM_LIST_ID = 'team'
export const TEAM_LIST_NARROW_ID = 'team-narrow'
/** The `/team` actions. */
export const TEAM_TOGGLE_ACTION = 'team-toggle'
export const TEAM_OPEN_ACTION = 'team-open'

/** What the `/team` browser shows. */
export interface TeamBrowserFacts {
  readonly team: TeamProjection
  readonly members: readonly TeamMember[]
  readonly mode: TeamModeFacts
  readonly nextSession?: boolean | undefined
}

/** The `/team` browser's local state: which row the detail follows, and the narrow detail page. */
export interface TeamBrowserState {
  readonly focused?: string | undefined
  readonly detailMode?: boolean | undefined
}

/** The owner a row opens: a task's owner or the member itself. */
export function teamRowOwner(facts: Pick<TeamBrowserFacts, 'team'>, rowId: string): string | undefined {
  if (rowId.startsWith(TEAM_MEMBER_PREFIX)) return rowId.slice(TEAM_MEMBER_PREFIX.length)
  if (!rowId.startsWith(TEAM_TASK_PREFIX)) return undefined
  const id = rowId.slice(TEAM_TASK_PREFIX.length)
  return facts.team.tasks.find(task => task.id === id)?.ownerId
}

/** Every row id of the browser in list order. */
export function teamRowIds(facts: Pick<TeamBrowserFacts, 'team' | 'members'>): readonly string[] {
  return [...facts.team.tasks.map(task => `${TEAM_TASK_PREFIX}${task.id}`), ...facts.members.map(member => `${TEAM_MEMBER_PREFIX}${member.id}`)]
}

function taskItem(task: TeamTaskView, t: MayflyTranslate): MayflyListItem {
  const owner = teamTaskOwner(task)
  const badges = teamTaskBadges(task, t)
  return {
    id: `${TEAM_TASK_PREFIX}${task.id}`, label: task.subject, group: t('Tasks'),
    labelSpans: [teamTaskMark(task), { text: ' ' }, { text: task.subject }],
    detail: owner ?? t('unassigned'),
    ...badges.length === 0 ? {} : { badge: badges.join(' ') },
    searchText: [task.subject, task.id, owner ?? ''].join(' '),
    ...task.ownerId === undefined ? { unavailableActions: { [TEAM_OPEN_ACTION]: t('No owner yet') } } : {},
  }
}

function memberItem(member: TeamMember, tasks: readonly TeamTaskView[], t: MayflyTranslate): MayflyListItem {
  const summary = teamMemberSummary(member, tasks)
  const status = teamMemberStatus(member, t)
  return {
    id: `${TEAM_MEMBER_PREFIX}${member.id}`, label: member.name, group: t('Members'),
    labelSpans: [teamMemberMark(member), { text: ' ' }, { text: member.name }],
    detail: summary === undefined ? status : `${summary} · ${status}`,
    searchText: [member.name, summary ?? '', member.id].join(' '),
  }
}

const value = (text: string, tone?: MayflyInlineSpan['tone']): readonly MayflyInlineSpan[] => [{ text, ...tone === undefined ? {} : { tone } }]

function taskDetail(task: TeamTaskView, team: TeamProjection, t: MayflyTranslate): MayflyUiNode {
  const subject = (id: string): string => {
    const blocker = team.tasks.find(candidate => candidate.id === id)
    return blocker === undefined ? id : `${blocker.subject} (${id})`
  }
  const fields: MayflyField[] = [
    { label: t('Status'), value: value(t(STATUS_LABEL[task.status])) },
    { label: t('Owner'), value: value(teamTaskOwner(task) ?? t('unassigned'), task.ownerId === undefined ? 'muted' : undefined) },
    { label: t('Ready'), value: value(t(task.ready ? 'yes' : 'no')) },
    { label: t('Blocked by'), value: value(task.blockedBy.length === 0 ? t('none') : task.blockedBy.map(subject).join(', '), task.blockedBy.length === 0 ? 'muted' : 'warning') },
    { label: t('Write scopes'), value: value(task.writeScopes.length === 0 ? t('none') : task.writeScopes.join(', '), task.writeScopes.length === 0 ? 'muted' : undefined) },
  ]
  return ui.scroll(ui.stack.column([
    ui.text(task.subject, { tone: 'primary', overflow: 'wrap' }),
    ui.fields(fields),
    ...task.writeScopeWarnings.length === 0 ? [] : [ui.text(t('Scope conflicts'), { tone: 'warning' }), ...task.writeScopeWarnings.map(warning => ui.text(`⚠ ${warning}`, { tone: 'warning', overflow: 'wrap' }))],
    ...task.description === '' ? [] : [ui.text(task.description, { overflow: 'wrap' })],
  ], { gap: 1 }), { scrollbar: true })
}

function memberDetail(member: TeamMember, tasks: readonly TeamTaskView[], t: MayflyTranslate): MayflyUiNode {
  const summary = teamMemberSummary(member, tasks)
  const working = member.running || member.active > 0
  return ui.stack.column([
    ui.text(member.name, { tone: 'primary', overflow: 'wrap' }),
    ui.fields([
      { label: t('Status'), value: value(t(working ? 'running' : 'idle'), working ? 'accent' : 'muted') },
      ...summary === undefined ? [] : [{ label: t('Role'), value: value(summary) }],
      { label: t('Active tasks'), value: value(String(member.active)) },
      { label: t('Completed tasks'), value: value(`${String(member.completed)}/${String(member.total)}`) },
    ]),
    ui.text(member.id, { tone: 'muted', overflow: 'truncate' }),
  ], { gap: 1 })
}

function detailOf(facts: TeamBrowserFacts, focused: string | undefined, t: MayflyTranslate): MayflyUiNode {
  if (focused?.startsWith(TEAM_TASK_PREFIX) === true) {
    const task = facts.team.tasks.find(candidate => `${TEAM_TASK_PREFIX}${candidate.id}` === focused)
    if (task !== undefined) return taskDetail(task, facts.team, t)
  }
  const member = facts.members.find(candidate => `${TEAM_MEMBER_PREFIX}${candidate.id}` === focused)
  return member === undefined ? ui.text(t('No team tasks yet'), { tone: 'muted' }) : memberDetail(member, facts.team.tasks, t)
}

/**
 * The `/team` overlay: tasks and members in a responsive browser with a detail that follows the cursor. `t` toggles team
 * mode on a root session (confirming a disable after a model request); `Enter` and `o` open the owner's conversation.
 * @param facts - the Team, its members, and the toggle facts.
 * @param t - the team translator.
 * @param state - the focused row and the narrow detail page.
 * @returns the overlay surface.
 */
export function teamPanelModel(facts: TeamBrowserFacts, t: MayflyTranslate, state: TeamBrowserState = {}): MayflyUiNode {
  const ids = teamRowIds(facts)
  const focused = state.focused !== undefined && ids.includes(state.focused) ? state.focused : ids[0]
  const detailMode = state.detailMode === true && focused !== undefined
  const items = [...facts.team.tasks.map(task => taskItem(task, t)), ...facts.members.map(member => memberItem(member, facts.team.tasks, t))]
  const list = (id: string) => ui.list({
    id, role: 'browse', filterable: true, filterMode: 'slash', marker: 'selection', acceptVerb: 'open', selectedIds: [], items,
    empty: ui.empty({ title: t('No team tasks yet') }),
  })
  const mode = facts.mode
  return panel({
    title: t('Agent team'),
    subtitle: t(facts.nextSession === true
      ? (mode.enabled ? 'Agent teamwork on for the next session' : 'Agent teamwork off for the next session')
      : (mode.enabled ? 'Agent teamwork is on' : 'Agent teamwork is off')),
    escapeLabel: detailMode ? 'back' : 'close',
    body: ui.stack.column([
      ...facts.team.failure === undefined ? [] : [ui.text(t('Team state failed to load: {failure}', { failure: facts.team.failure }), { tone: 'warning', overflow: 'wrap' })],
      ...mode.root ? [] : [ui.text(t('Team mode can only be configured on a root session'), { tone: 'muted', overflow: 'wrap' })],
      browser({ list: list(TEAM_LIST_ID), listNarrow: list(TEAM_LIST_NARROW_ID), detail: detailOf(facts, focused, t), narrow: detailMode ? 'detail' : 'list' }),
      ui.actions({ id: 'team-actions', items: [
        ...mode.root ? [{
          id: TEAM_TOGGLE_ACTION, label: t(mode.enabled ? 'Turn team mode off' : 'Turn team mode on'), hintLabel: t('team mode'), key: 't', hidden: true,
          ...mode.enabled && mode.confirmDisable ? { confirm: teamDisableConfirmation(t) } : {},
        }] : [],
        { id: TEAM_OPEN_ACTION, label: t('Open owner conversation'), hintLabel: t('open owner'), key: 'o', hidden: true, selections: [{ pagePath: [], controlId: TEAM_LIST_ID }, { pagePath: [], controlId: TEAM_LIST_NARROW_ID }] },
      ] }),
    ]),
  })
}
