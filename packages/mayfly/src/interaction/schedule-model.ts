/**
 * Renderer-neutral Schedule catalog, browser, detail, and delivery history models.
 * @module @ephemeral-ai/mayfly/interaction/schedule-model
 */

import type { Context } from '@deepseek-ai/cordis'
import type {
  ScheduleCatalogEntry,
  ScheduleDeliveryHistoryPage,
  ScheduleDeliveryRecord,
  ScheduleRecord,
} from '@deepseek-ai/dsh-schedule/client'
import {
  browser,
  panel,
  tabs,
  ui,
  type MayflyActionItem,
  type MayflyInlineSpan,
  type MayflyListItem,
  type MayflyTranslate,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import { mountCommonLocale } from '../frontend/common-locale.ts'
import { memoizedLocaleTranslator, type MayflyLocaleCatalog, type MayflyLocaleId } from '../frontend/locale.ts'

export type { ScheduleCatalogEntry, ScheduleDeliveryHistoryPage, ScheduleDeliveryRecord, ScheduleRecord }

/** Self-contained Schedule locale namespace registered directly by the Schedule owner. */
export const SCHEDULE_LOCALE_NAMESPACE = 'mayfly.schedule'

export const SCHEDULE_TABS_ID = 'schedule-tabs'
export const SCHEDULE_LIST_ID = 'schedule-list'
export const SCHEDULE_LIST_NARROW_ID = 'schedule-list-narrow'
export const SCHEDULE_HISTORY_LIST_ID = 'schedule-history-list'

export const SCHEDULE_ACTION_IDS = Object.freeze({
  new: 'schedule-new',
  edit: 'schedule-edit',
  togglePause: 'schedule-toggle-pause',
  run: 'schedule-run',
  history: 'schedule-history',
  delete: 'schedule-delete',
  clearEnded: 'schedule-clear-ended',
  filter: 'schedule-filter',
  refresh: 'schedule-refresh',
  historyMore: 'schedule-history-more',
})

export type ScheduleTab = 'session' | 'all'
export type ScheduleStatusFilter = 'all' | 'active' | 'paused' | 'ended'

/** Top-level UI state for the Host-wide and session-scoped Schedule browser. */
export interface ScheduleBrowserViewState {
  readonly entries: readonly ScheduleCatalogEntry[] | undefined
  readonly currentSessionId: string | undefined
  readonly activeTab: ScheduleTab
  readonly statusFilter: ScheduleStatusFilter
  readonly focusedId: string | undefined
  readonly narrow: 'list' | 'detail'
  readonly focusItem?: { readonly id: string; readonly rev: number }
  readonly now: number
  readonly locale?: MayflyLocaleId
  readonly timeZone?: string
}

/** State for the paginated delivery history view of one task. */
export interface ScheduleHistoryViewState {
  readonly id: string
  readonly title: string
  readonly records: readonly ScheduleDeliveryRecord[]
  readonly nextBefore?: string
  readonly earlierRecordsUnavailable: boolean
  readonly earlierRecordsPruned: boolean
  readonly loading: boolean
  readonly cursorExpired: boolean
  readonly error?: string
  readonly canSelectSession: boolean
  readonly locale?: MayflyLocaleId
  readonly timeZone?: string
}

/** Minimal timing shape shared by full Host catalog entries and standalone timing records. */
export type ScheduleTimingView = {
  readonly id: string
  readonly title: string
  readonly scheduledAt: string
  readonly status?: ScheduleCatalogEntry['status']
} & (
  | { readonly kind: 'every'; readonly everySeconds: number }
  | { readonly kind: 'daily'; readonly time: string; readonly timeZone: string }
  | { readonly kind: 'weekly'; readonly weekdays: readonly number[]; readonly time: string; readonly timeZone: string }
  | { readonly kind: 'cron'; readonly expression: string; readonly timeZone: string }
  | { readonly kind: 'daily' | 'weekly' | 'cron'; readonly timeZone: string }
  | { readonly kind: 'after'; readonly afterSeconds?: number }
  | { readonly kind: 'at' | 'rrule' }
)

const SECOND_MS = 1_000
const SECOND_UNIT = { unit: 'second', seconds: 1 } as const
type TimeUnit = 'day' | 'hour' | 'minute' | 'second'

const UNIT_SECONDS: readonly { readonly unit: TimeUnit; readonly seconds: number }[] = [
  { unit: 'day', seconds: 86_400 },
  { unit: 'hour', seconds: 3_600 },
  { unit: 'minute', seconds: 60 },
  SECOND_UNIT,
]

const WEEKDAY_KEYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const

const SCHEDULE_STATUS_ORDER: Readonly<Record<ScheduleCatalogEntry['status'], number>> = {
  active: 0,
  paused: 1,
  ended: 2,
}

export const SCHEDULE_ZH: Readonly<Record<string, string>> = {
  'Schedule': '定时任务',
  'schedule': '定时任务',
  'This session': '当前会话',
  'All tasks': '全部任务',
  'All': '全部',
  'Active': '运行中',
  'Paused': '已暂停',
  'Ended': '已结束',
  'Filter': '筛选',
  'filter status': '筛选状态',
  'active': '活动中',
  'paused': '已暂停',
  'ended': '已结束',
  'Running': '执行中',
  'this session': '本会话',
  'session': '指定会话',
  'new once': '新建一次',
  'new': '每次新建',
  'Once': '单次',
  'Daily': '每天',
  'Weekly': '每周',
  'Cron': 'Cron',
  'Every {value} {unit}': '每{value}{unit}一次',
  'day': '天',
  'days': '天',
  'hour': '小时',
  'hours': '小时',
  'minute': '分钟',
  'minutes': '分钟',
  'second': '秒',
  'seconds': '秒',
  'Due now': '现在到期',
  'in {value} {unit}': '{value}{unit}后',
  '{value} {unit} overdue': '已逾期 {value}{unit}',
  'Mon': '周一',
  'Tue': '周二',
  'Wed': '周三',
  'Thu': '周四',
  'Fri': '周五',
  'Sat': '周六',
  'Sun': '周日',
  'Status': '状态',
  'Timing': '规则',
  'Next run': '下次触发',
  'Time zone': '时区',
  'Target': '投递目标',
  'Directory': '工作目录',
  'Preset': '代理预设',
  'Host default': '宿主默认',
  'Execution': '执行状态',
  'Running now': '正在执行',
  'Idle': '空闲',
  'Last delivery': '最近投递',
  'Cooldown until': '冷却至',
  'Prompt': '提示词',
  'No scheduled tasks': '没有定时任务',
  'No reminders in this session': '当前会话没有提醒',
  'No tasks match the current filter': '没有符合当前筛选条件的任务',
  'Select a task': '选择一个任务',
  'Schedule unavailable': '定时任务不可用',
  'The Schedule capability is a Host service; enable it in profile files.': 'Schedule 是宿主级能力；请在配置目录中启用。',
  'New task': '新建任务',
  'Edit task': '编辑任务',
  'edit': '编辑',
  'Pause': '暂停',
  'Resume': '恢复',
  'pause': '暂停',
  'resume': '恢复',
  'Run now': '立即运行',
  'run': '立即运行',
  'History': '历史',
  'history': '历史',
  'Delete': '删除',
  'delete': '删除',
  'Clear ended': '清理已结束',
  'clear ended': '清理已结束',
  'Refresh': '刷新',
  'refresh': '刷新',
  'Execution is already in progress': '任务已在执行中',
  'Ended tasks cannot be resumed without editing timing': '已结束的任务需编辑时间规则后才能恢复',
  'No ended tasks to clear': '没有可清理的已结束任务',
  'Delete task "{title}"?': '删除任务“{title}”？',
  'This removes the task and its saved delivery history.': '这将删除该任务及其已保存的投递历史。',
  'Clear {count} ended task(s)?': '清理 {count} 个已结束任务？',
  'Remove all ended tasks from this Host.': '从当前宿主移除所有已结束的任务。',
  'Task "{title}" paused': '任务“{title}”已暂停',
  'Task "{title}" resumed': '任务“{title}"已恢复'.replace('"', '”'),
  'Task "{title}" deleted': '任务“{title}”已删除',
  'Cleared {count} ended task(s)': '已清理 {count} 个已结束任务',
  'No ended tasks remained': '没有剩余的已结束任务',
  'Delivered "{title}" now': '已立即投递“{title}”',
  'Already running; manual run ignored': '任务已在执行中；已忽略本次手动运行',
  'Target session is archived and cannot receive deliveries': '目标会话已归档，无法接收投递',
  'Task no longer exists': '任务已不存在',
  'Task changed elsewhere; reloaded latest state': '任务已在别处修改；已重新加载最新状态',
  'Task "{title}" created': '任务“{title}”已创建',
  'Task "{title}" updated': '任务“{title}”已更新',
  'Create task': '新建任务',
  'Edit: {title}': '编辑：{title}',
  'Save': '保存',
  'save': '保存',
  'Cancel': '取消',
  'cancel': '取消',
  'Basics': '基本信息',
  'Delivery': '投递设置',
  'Title': '标题',
  'Task title': '任务标题',
  'Instruction sent when due': '到期时发送的指令',
  'Kind': '规则类型',
  'One-shot delay': '延迟单次',
  'Specific date & time': '指定日期时间',
  'Fixed interval': '固定间隔',
  'Cron expression': 'Cron 表达式',
  'RRULE recurrence': 'RRULE 重复规则',
  'Delay': '延迟',
  'Interval': '间隔',
  'Unit': '单位',
  'Date': '日期',
  'Time': '时间',
  'Weekdays': '星期',
  'RRULE': 'RRULE',
  'Target type': '目标类型',
  'Existing session': '现有会话',
  'New session (first delivery)': '新会话（首次投递创建）',
  'New session (every delivery)': '新会话（每次投递创建）',
  'Session ID': '会话 ID',
  'Working directory': '工作目录',
  'Default workspace': '默认工作区目录',
  'Agent preset': '代理预设',
  'Default preset': '默认预设',
  'Each delivery creates a new session (minimum interval: {seconds}s)': '每次投递都会创建新会话（最小间隔：{seconds} 秒）',
  'Minimum interval for fixed rate is {seconds} seconds': '固定间隔最短为 {seconds} 秒',
  'Enter a task title': '请输入任务标题',
  'Title must be at most 120 characters': '标题最多 120 个字符',
  'Enter a prompt': '请输入提示词',
  'Enter a positive whole number': '请输入正整数',
  'Interval must be at least {seconds} seconds': '间隔必须不少于 {seconds} 秒',
  'Enter date as YYYY-MM-DD': '请按 YYYY-MM-DD 格式输入日期',
  'Enter time as HH:MM or HH:MM:SS': '请按 HH:MM 或 HH:MM:SS 格式输入时间',
  'Date and time must be in the future': '日期和时间必须晚于当前时间',
  'Enter an IANA time zone (e.g. UTC or Asia/Shanghai)': '请输入有效的 IANA 时区（如 UTC 或 Asia/Shanghai）',
  'Select at least one weekday': '请至少选择一天',
  'Enter a 5-field cron expression': '请输入 5 段式 Cron 表达式',
  'Include DTSTART and RRULE lines': '请包含 DTSTART 与 RRULE 行',
  'Enter a target session ID': '请输入目标会话 ID',
  'Delivery history · {title}': '投递历史 · {title}',
  'No deliveries recorded yet': '尚无投递记录',
  'Load older': '加载更早记录',
  'load older': '加载更早',
  'Loading…': '加载中…',
  'Scheduled for': '计划时间',
  'Earlier deliveries are unavailable': '更早的投递记录不可用',
  'Earlier deliveries were pruned by retention': '更早的投递记录已按保留策略清理',
  'Cursor expired; reloading latest history': '分页游标已失效；正在重新加载最新历史',
}

export const SCHEDULE_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(SCHEDULE_ZH).map(key => [key, key]))),
  zh: Object.freeze(SCHEDULE_ZH),
})

/** Register the self-contained Schedule catalog and return its live translator. */
export function mountScheduleLocale(ctx: Context): MayflyTranslate {
  mountCommonLocale(ctx)
  ctx.effect(() => ctx.mayflyLocale.register(SCHEDULE_LOCALE_NAMESPACE, SCHEDULE_LOCALE))
  return memoizedLocaleTranslator(ctx, SCHEDULE_LOCALE_NAMESPACE).translate
}

/** Localized unit word for one integral magnitude. */
function unitLabel(unit: TimeUnit, value: number, t: MayflyTranslate): string {
  const keys = {
    day: ['day', 'days'],
    hour: ['hour', 'hours'],
    minute: ['minute', 'minutes'],
    second: ['second', 'seconds'],
  } as const
  const pair = keys[unit]
  return t(value === 1 ? pair[0] : pair[1])
}

/** Trim trailing `.000` from normalized Host wall-clock strings for clean presentation. */
export function formatWallClock(time: string | undefined): string {
  if (time === undefined) return ''
  return time.endsWith('.000') ? time.slice(0, -4) : time
}

/** Pick the largest exact whole unit without rounding the durable interval. */
export function formatReminderFrequency(record: ScheduleTimingView, t: MayflyTranslate): string {
  if (record.kind === 'daily') return t('Daily')
  if (record.kind === 'weekly') return t('Weekly')
  if (record.kind === 'cron') return t('Cron')
  if (record.kind === 'rrule') return 'RRULE'
  if (record.kind !== 'every') return t('Once')
  let selected: { readonly unit: TimeUnit; readonly seconds: number } = SECOND_UNIT
  for (const candidate of UNIT_SECONDS) {
    if (record.everySeconds % candidate.seconds !== 0) continue
    selected = candidate
    break
  }
  const value = record.everySeconds / selected.seconds
  return t('Every {value} {unit}', { value, unit: unitLabel(selected.unit, value, t) })
}

/** Format an ISO instant in the current locale and optional explicit zone. */
export function formatReminderLocalTime(scheduledAt: string, locale?: MayflyLocaleId, timeZone?: string): string {
  const timestamp = Date.parse(scheduledAt)
  if (!Number.isFinite(timestamp)) return scheduledAt
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: 'medium',
      timeStyle: 'short',
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(timestamp)
  } catch {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(timestamp)
  }
}

/** Human relative target using the largest natural clock unit. */
export function formatReminderRelative(scheduledAt: string, now: number, t: MayflyTranslate): string {
  const timestamp = Date.parse(scheduledAt)
  if (!Number.isFinite(timestamp)) return scheduledAt
  const difference = timestamp - now
  if (difference === 0) return t('Due now')
  const absoluteSeconds = Math.abs(difference) / SECOND_MS
  const selected = UNIT_SECONDS.find(candidate => absoluteSeconds >= candidate.seconds) ?? SECOND_UNIT
  const value = Math.max(
    1,
    difference > 0 ? Math.ceil(absoluteSeconds / selected.seconds) : Math.floor(absoluteSeconds / selected.seconds),
  )
  const unit = unitLabel(selected.unit, value, t)
  return t(difference > 0 ? 'in {value} {unit}' : '{value} {unit} overdue', { value, unit })
}

/** Order active overdue first, upcoming active ascending, paused next, and ended newest first. */
export function orderScheduleRecords<T extends ScheduleTimingView>(records: readonly T[], now: number): T[] {
  return records.map((record, index) => ({ record, index })).sort((left, right) => {
    const leftStatus = left.record.status ?? 'active'
    const rightStatus = right.record.status ?? 'active'
    const statusDiff = SCHEDULE_STATUS_ORDER[leftStatus] - SCHEDULE_STATUS_ORDER[rightStatus]
    if (statusDiff !== 0) return statusDiff
    const leftTime = Date.parse(left.record.scheduledAt)
    const rightTime = Date.parse(right.record.scheduledAt)
    if (leftStatus === 'active') {
      const leftOverdue = leftTime <= now
      const rightOverdue = rightTime <= now
      if (leftOverdue !== rightOverdue) return Number(rightOverdue) - Number(leftOverdue)
      return leftTime - rightTime || left.index - right.index
    }
    if (leftStatus === 'ended') return rightTime - leftTime || left.index - right.index
    return leftTime - rightTime || left.index - right.index
  }).map(({ record }) => record)
}

/** Partition entries for either `This session` (all statuses involving the session) or Host-wide `All tasks`. */
export function filterScheduleEntries(
  entries: readonly ScheduleCatalogEntry[],
  sessionId: string | undefined,
  tab: ScheduleTab,
  statusFilter: ScheduleStatusFilter,
): readonly ScheduleCatalogEntry[] {
  if (tab === 'session') {
    if (sessionId === undefined) return []
    return entries.filter(entry => entry.involvedSessionIds.includes(sessionId as ScheduleCatalogEntry['involvedSessionIds'][number]))
  }
  return statusFilter === 'all' ? entries : entries.filter(entry => entry.status === statusFilter)
}

/** Compact target badge shown in list rows. */
export function scheduleTargetBadge(entry: ScheduleCatalogEntry, currentSessionId: string | undefined, t: MayflyTranslate): string {
  if (entry.target.kind === 'session') {
    return currentSessionId !== undefined && entry.target.sessionId === currentSessionId ? t('this session') : t('session')
  }
  return entry.target.kind === 'new_once' ? t('new once') : t('new')
}

/** Concise rule summary for narrow & wide browser columns. */
export function scheduleRuleSummary(entry: ScheduleCatalogEntry, t: MayflyTranslate): string {
  if (entry.kind === 'daily') {
    const time = formatWallClock(entry.time)
    return time === '' ? t('Daily') : `${t('Daily')} ${time}`
  }
  if (entry.kind === 'weekly') {
    const days = Array.isArray(entry.weekdays) ? entry.weekdays.map(day => t(WEEKDAY_KEYS[day - 1] ?? 'Mon')).join(',') : ''
    const time = formatWallClock(entry.time)
    return days === '' || time === '' ? t('Weekly') : `${t('Weekly')} ${days} ${time}`
  }
  if (entry.kind === 'cron') {
    return typeof entry.expression === 'string' && entry.expression.length > 0 ? `${t('Cron')} ${entry.expression}` : t('Cron')
  }
  return formatReminderFrequency(entry, t)
}

function statusMark(entry: ScheduleCatalogEntry, now: number): MayflyInlineSpan {
  if (entry.executionActive === true) return { text: '▶', tone: 'accent' }
  if (entry.status === 'paused') return { text: '⏸', tone: 'muted' }
  if (entry.status === 'ended') return { text: '✓', tone: 'muted' }
  return Date.parse(entry.scheduledAt) <= now ? { text: '!', tone: 'warning' } : { text: '○', tone: 'accent' }
}

function rowTiming(entry: ScheduleCatalogEntry, now: number, t: MayflyTranslate): { readonly text: string; readonly tone: NonNullable<MayflyInlineSpan['tone']> } {
  if (entry.executionActive === true) return { text: t('Running'), tone: 'accent' }
  if (entry.status === 'paused') return { text: t('paused'), tone: 'muted' }
  if (entry.status === 'ended') return { text: t('ended'), tone: 'muted' }
  const text = formatReminderRelative(entry.scheduledAt, now, t)
  return { text, tone: Date.parse(entry.scheduledAt) <= now ? 'warning' : 'muted' }
}

function entryTimeZone(entry: ScheduleCatalogEntry): string | undefined {
  if ('timeZone' in entry) return entry.timeZone
  if (entry.kind === 'rrule' && typeof entry.rrule === 'string') {
    const match = /DTSTART;TZID=([^:\r\n]+)/u.exec(entry.rrule)
    return match?.[1]
  }
  return undefined
}

function targetDescription(entry: ScheduleCatalogEntry, currentSessionId: string | undefined, t: MayflyTranslate): string {
  const badge = scheduleTargetBadge(entry, currentSessionId, t)
  if (entry.target.kind === 'session') return `${badge} (${entry.target.sessionId})`
  if (entry.target.kind === 'new_once') return `${badge} (${entry.target.sessionId})`
  return badge
}

function scheduleDetailBody(
  entry: ScheduleCatalogEntry | undefined,
  currentSessionId: string | undefined,
  now: number,
  t: MayflyTranslate,
  locale?: MayflyLocaleId,
  timeZone?: string,
): MayflyUiNode {
  if (entry === undefined) return ui.empty({ title: t('Select a task') })
  const zone = entryTimeZone(entry)
  const statusText = entry.executionActive === true ? `${t(entry.status)} · ${t('Running now')}` : t(entry.status)
  const nextRunText = `${formatReminderLocalTime(entry.scheduledAt, locale, zone ?? timeZone)} · ${formatReminderRelative(entry.scheduledAt, now, t)}`
  const rows: { readonly label: string; readonly value: readonly MayflyInlineSpan[] }[] = [
    { label: t('Status'), value: [{ text: statusText, tone: entry.status === 'active' ? 'accent' : 'muted' }] },
    { label: t('Timing'), value: [{ text: entry.kind === 'rrule' && typeof entry.rrule === 'string' ? entry.rrule.replaceAll('\n', ' · ') : scheduleRuleSummary(entry, t) }] },
    { label: t('Next run'), value: [{ text: nextRunText }] },
    ...(zone === undefined ? [] : [{ label: t('Time zone'), value: [{ text: zone }] }]),
    { label: t('Target'), value: [{ text: targetDescription(entry, currentSessionId, t) }] },
    ...(entry.target.kind !== 'session'
      ? [
          { label: t('Directory'), value: [{ text: entry.target.create?.cwd ?? t('Host default') }] },
          { label: t('Preset'), value: [{ text: entry.target.create?.agentPreset ?? t('Host default') }] },
        ]
      : []),
    { label: t('Execution'), value: [{ text: t(entry.executionActive === true ? 'Running now' : 'Idle'), tone: entry.executionActive === true ? 'accent' : 'muted' }] },
    ...(entry.deliveryFloorEndsAt === undefined
      ? []
      : [{ label: t('Cooldown until'), value: [{ text: formatReminderLocalTime(entry.deliveryFloorEndsAt, locale, timeZone) }] }]),
    ...(entry.lastDelivery === undefined
      ? []
      : [{ label: t('Last delivery'), value: [{ text: `${formatReminderLocalTime(entry.lastDelivery.deliveredAt, locale, timeZone)} · ${entry.lastDelivery.targetSessionId}` }] }]),
  ]
  return ui.stack.column([
    ui.fields(rows),
    ui.divider(),
    ui.text(t('Prompt'), { tone: 'muted' }),
    ui.text(entry.prompt, { overflow: 'wrap' }),
  ], { gap: 1 })
}

function filterStripNode(statusFilter: ScheduleStatusFilter, t: MayflyTranslate): MayflyUiNode {
  const options: readonly { readonly id: ScheduleStatusFilter; readonly label: string }[] = [
    { id: 'all', label: t('All') },
    { id: 'active', label: t('Active') },
    { id: 'paused', label: t('Paused') },
    { id: 'ended', label: t('Ended') },
  ]
  const spans: MayflyInlineSpan[] = [{ text: `[f] ${t('Filter')}: `, tone: 'muted' }]
  for (const [index, option] of options.entries()) {
    if (index > 0) spans.push({ text: ' · ', tone: 'muted' })
    spans.push(option.id === statusFilter
      ? { text: option.label, tone: 'primary', styles: ['strong'] }
      : { text: option.label, tone: 'muted' })
  }
  return ui.richText(spans, { overflow: 'truncate' })
}

/** Build the `/schedule` Host-wide & session-scoped task browser surface. */
export function scheduleBrowserNode(state: ScheduleBrowserViewState, t: MayflyTranslate): MayflyUiNode {
  if (state.entries === undefined) {
    return panel({
      title: t('Schedule'),
      escapeLabel: 'close',
      body: ui.stack.column([
        ui.empty({
          title: t('Schedule unavailable'),
          description: t('The Schedule capability is a Host service; enable it in profile files.'),
        }),
        ui.actions({
          id: 'schedule-actions',
          items: [{ id: SCHEDULE_ACTION_IDS.refresh, label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh', hidden: true }],
        }),
      ], { gap: 1 }),
    })
  }

  const sessionCount = filterScheduleEntries(state.entries, state.currentSessionId, 'session', 'all').length
  const allCount = state.entries.length
  const visible = orderScheduleRecords(
    filterScheduleEntries(state.entries, state.currentSessionId, state.activeTab, state.statusFilter),
    state.now,
  )
  const focused = visible.find(entry => entry.id === state.focusedId) ?? visible[0]
  const detailOpen = state.narrow === 'detail' && focused !== undefined
  const endedCount = state.entries.filter(entry => entry.status === 'ended').length

  const items: readonly MayflyListItem[] = visible.map(entry => {
    const timing = rowTiming(entry, state.now, t)
    const rule = scheduleRuleSummary(entry, t)
    const badge = scheduleTargetBadge(entry, state.currentSessionId, t)
    const zone = entryTimeZone(entry)
    return {
      id: entry.id,
      label: entry.title,
      labelSpans: [statusMark(entry, state.now), { text: ' ' }],
      searchText: `${entry.title} ${rule} ${zone ?? ''} ${badge} ${entry.prompt}`,
      cells: [
        { spans: [{ text: entry.title, tone: entry.status === 'ended' ? 'muted' : 'default' }], max: 32 },
        { spans: [{ text: rule, tone: 'muted' }], max: 22, shed: 2 },
        { spans: [{ text: timing.text, tone: timing.tone }], shed: 1 },
        { spans: [{ text: badge, tone: 'muted' }], shed: 3 },
      ],
    }
  })

  const empty = ui.empty({
    title: t(
      state.activeTab === 'session'
        ? 'No reminders in this session'
        : state.statusFilter === 'all'
          ? 'No scheduled tasks'
          : 'No tasks match the current filter',
    ),
  })

  const makeList = (id: string, acceptVerb: 'open' | 'none') => ui.list({
    id,
    role: 'browse',
    acceptVerb,
    filterable: true,
    filterMode: 'slash',
    marker: 'selection',
    autofocus: true,
    ...(state.focusItem === undefined ? {} : { focusItem: state.focusItem }),
    selectedIds: focused === undefined ? [] : [focused.id],
    items,
    empty,
  })

  const actionItems: MayflyActionItem[] = [
    { id: SCHEDULE_ACTION_IDS.new, label: t('New task'), hintLabel: t('new'), key: 'n' },
    { id: SCHEDULE_ACTION_IDS.edit, label: t('Edit task'), hintLabel: t('edit'), key: 'e', disabled: focused === undefined },
    {
      id: SCHEDULE_ACTION_IDS.togglePause,
      label: t(focused?.status === 'paused' ? 'Resume' : 'Pause'),
      hintLabel: t(focused?.status === 'paused' ? 'resume' : 'pause'),
      key: 'p',
      disabled: focused === undefined || focused.status === 'ended',
      ...(focused?.status === 'ended' ? { disabledReason: t('Ended tasks cannot be resumed without editing timing') } : {}),
    },
    {
      id: SCHEDULE_ACTION_IDS.run,
      label: t('Run now'),
      hintLabel: t('run'),
      key: 'r',
      disabled: focused === undefined || focused.executionActive === true,
      ...(focused?.executionActive === true ? { disabledReason: t('Execution is already in progress') } : {}),
    },
    { id: SCHEDULE_ACTION_IDS.history, label: t('History'), hintLabel: t('history'), key: 'h', disabled: focused === undefined },
    {
      id: SCHEDULE_ACTION_IDS.delete,
      label: t('Delete'),
      hintLabel: t('delete'),
      semantic: 'delete',
      intent: 'danger',
      disabled: focused === undefined,
      ...(focused === undefined
        ? {}
        : {
            confirm: {
              title: t('Delete task "{title}"?', { title: focused.title }),
              detail: t('This removes the task and its saved delivery history.'),
              confirmLabel: t('Delete'),
              tone: 'danger' as const,
            },
          }),
    },
    {
      id: SCHEDULE_ACTION_IDS.clearEnded,
      label: t('Clear ended'),
      hintLabel: t('clear ended'),
      key: 'c',
      disabled: endedCount === 0,
      ...(endedCount === 0
        ? { disabledReason: t('No ended tasks to clear') }
        : {
            confirm: {
              title: t('Clear {count} ended task(s)?', { count: endedCount }),
              detail: t('Remove all ended tasks from this Host.'),
              confirmLabel: t('Clear ended'),
              tone: 'danger' as const,
            },
          }),
    },
    ...(state.activeTab === 'all'
      ? [{ id: SCHEDULE_ACTION_IDS.filter, label: t('Filter'), hintLabel: t('filter status'), key: 'f', hidden: true }]
      : []),
  ]

  const tabContent = ui.stack.column([
    ...(state.activeTab === 'all' ? [filterStripNode(state.statusFilter, t)] : []),
    browser({
      list: makeList(SCHEDULE_LIST_ID, 'none'),
      listNarrow: makeList(SCHEDULE_LIST_NARROW_ID, 'open'),
      detail: scheduleDetailBody(focused, state.currentSessionId, state.now, t, state.locale, state.timeZone),
      narrow: detailOpen ? 'detail' : 'list',
    }),
  ], { gap: 1 })

  return panel({
    title: detailOpen && focused !== undefined ? focused.title : t('Schedule'),
    escapeLabel: detailOpen ? 'back' : 'close',
    body: tabs({
      tabs: {
        id: SCHEDULE_TABS_ID,
        activeId: state.activeTab,
        items: [
          { id: 'session', label: t('This session'), count: sessionCount, disabled: state.currentSessionId === undefined },
          { id: 'all', label: t('All tasks'), count: allCount },
        ],
      },
      pages: {
        [state.activeTab]: tabContent,
      },
    }),
    footer: ui.actions({ id: 'schedule-actions', items: actionItems }),
  })
}

/** Build the paginated delivery history view for a single task. */
export function scheduleHistoryNode(state: ScheduleHistoryViewState, t: MayflyTranslate): MayflyUiNode {
  const seen = new Set<string>()
  const items: readonly MayflyListItem[] = state.records.map((record, index) => {
    const rawId = `${record.messageId}`
    const id = seen.has(rawId) ? `${rawId}:${String(index)}` : rawId
    seen.add(id)
    const delivered = formatReminderLocalTime(record.deliveredAt, state.locale, state.timeZone)
    const scheduled = formatReminderLocalTime(record.scheduledAt, state.locale, state.timeZone)
    return {
      id,
      label: delivered,
      cells: [
        { spans: [{ text: delivered }], max: 24 },
        { spans: [{ text: record.targetSessionId, tone: 'accent' }], max: 28, shed: 1 },
        ...(record.prompt === undefined ? [] : [{ spans: [{ text: record.prompt, tone: 'muted' as const }], max: 36, shed: 2 }]),
      ],
      detail: `${t('Scheduled for')}: ${scheduled}`,
    }
  })

  const notices: MayflyUiNode[] = []
  if (state.error !== undefined) notices.push(ui.text(state.error, { tone: 'danger', overflow: 'wrap' }))
  if (state.cursorExpired) notices.push(ui.text(t('Cursor expired; reloading latest history'), { tone: 'warning', overflow: 'wrap' }))
  if (state.earlierRecordsUnavailable) notices.push(ui.text(t('Earlier deliveries are unavailable'), { tone: 'muted', overflow: 'wrap' }))
  if (state.earlierRecordsPruned) notices.push(ui.text(t('Earlier deliveries were pruned by retention'), { tone: 'muted', overflow: 'wrap' }))

  return panel({
    title: t('Delivery history · {title}', { title: state.title }),
    escapeLabel: 'back',
    body: ui.stack.column([
      ...notices,
      ui.list({
        id: SCHEDULE_HISTORY_LIST_ID,
        role: 'browse',
        acceptVerb: state.canSelectSession ? 'open' : 'none',
        autofocus: true,
        items,
        empty: ui.empty({ title: t('No deliveries recorded yet') }),
      }),
    ], { gap: 1 }),
    footer: ui.actions({
      id: 'schedule-history-actions',
      items: [{
        id: SCHEDULE_ACTION_IDS.historyMore,
        label: state.loading ? t('Loading…') : t('Load older'),
        hintLabel: t('load older'),
        key: 'l',
        disabled: state.nextBefore === undefined || state.loading,
      }],
    }),
  })
}

/** Legacy-shape wrapper preserving direct callers/scans without duplicate catalog drift. */
export function scheduleNode(
  records: readonly ScheduleTimingView[] | undefined,
  now: number,
  t: MayflyTranslate,
  locale?: MayflyLocaleId,
): MayflyUiNode {
  if (records === undefined) {
    return scheduleBrowserNode({ entries: undefined, currentSessionId: undefined, activeTab: 'all', statusFilter: 'all', focusedId: undefined, narrow: 'list', now, ...(locale === undefined ? {} : { locale }) }, t)
  }
  const entries: readonly ScheduleCatalogEntry[] = records.map(record => ({
    ...record,
    title: record.title,
    prompt: record.title,
    status: record.status ?? 'active',
    target: { kind: 'session', sessionId: 'session' as Extract<ScheduleCatalogEntry['target'], { readonly kind: 'session' }>['sessionId'] },
    involvedSessionIds: ['session' as ScheduleCatalogEntry['involvedSessionIds'][number]],
  }) as ScheduleCatalogEntry)
  return scheduleBrowserNode({
    entries,
    currentSessionId: 'session',
    activeTab: 'session',
    statusFilter: 'all',
    focusedId: undefined,
    narrow: 'list',
    now,
    ...(locale === undefined ? {} : { locale }),
  }, t)
}
