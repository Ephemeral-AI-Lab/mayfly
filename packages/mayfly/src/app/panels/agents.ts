/**
 * The Agents view: one member per spawn call of the displayed conversation, what the status item counts, and the rows of
 * its panel. The members come from the parent's own facts and child states, so the item needs no read of the tree; the
 * tree only adds the figures of a row while the view is open.
 * @module @ephemeral-ai/mayfly/app/panels/agents
 */

import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import type { ConversationAgentCall } from '@ephemeral-ai/mayfly-host/types'
import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflySubagentTreeEntry } from '../../hosts/host-contract.ts'
import { TEAM_TASK_PREFIX, teamTaskBadges, teamTaskMark, teamTaskOwner } from '../../interaction/team-model.ts'
import { compactElapsedMs } from '../../transcript/agent-presentation.ts'
import { partialStrings } from '../../transcript/partial-json.ts'
import { formatTokens } from '../../transcript/status-context-model.ts'
import type { SpawnedChildren } from '../../transcript/tool-calls.ts'
import { remoteOutputRate } from '../status/activity.ts'
import { remoteItemSummary, remoteViewList } from './view-items.ts'

/** The list control of the panel. */
export const AGENTS_VIEW_LIST_ID = 'agents-view'
/** The interrupt action of the panel. */
export const AGENTS_VIEW_INTERRUPT_ID = 'agents-view-interrupt'
/** The stop action of the panel. */
export const AGENTS_VIEW_STOP_ID = 'agents-view-stop'
/** The open `/team` action of the panel, shown while team mode is enabled or shared tasks exist. */
export const AGENTS_VIEW_TEAM_ID = 'agents-view-team'
/** How long the settled Agents summary and panel linger before leaving the status row. */
export const AGENTS_DONE_LINGER_MS = 5_000

type ChildEntry = Extract<MayflySubagentTreeEntry, { readonly kind: 'child' }>

/** One subagent of the conversation. */
export interface AgentMember {
  /** The spawn call's id, which names the row until the child is known. */
  readonly callId: string
  readonly childId?: string
  readonly label: string
  readonly state: 'running' | 'completed' | 'failed' | 'stopped'
  readonly startedAt: number
  readonly endedAt?: number
}

/** The first non-empty task a spawn call gave, else the tool's own name. */
function labelOf(call: ConversationAgentCall): string {
  const fields = partialStrings(call.arguments).fields
  return fields['description'] ?? fields['label'] ?? call.name
}

/**
 * The subagents of a conversation, in spawn order.
 * @param calls - the parent's spawn calls.
 * @param children - the states of the children the parent's catalog names.
 * @returns the members.
 */
export function agentMembers(calls: readonly ConversationAgentCall[], children: SpawnedChildren | undefined): readonly AgentMember[] {
  return calls.map((call): AgentMember => {
    const childId = children?.byCall.get(call.callId)
    const child = childId === undefined ? undefined : children?.byId.get(childId)
    const base = { callId: call.callId, ...childId === undefined ? {} : { childId }, label: labelOf(call), startedAt: call.startedAt }
    if (call.result === undefined) return { ...base, state: 'running' }
    if (call.result.isError) return { ...base, state: 'failed', endedAt: call.result.endedAt }
    if (child?.state === 'running') return { ...base, state: 'running' }
    if (child?.state !== 'settled') return { ...base, state: 'completed', endedAt: call.result.endedAt }
    return { ...base, state: child.stopped === true ? 'stopped' : child.failed ? 'failed' : 'completed', endedAt: child.endedAt ?? call.result.endedAt }
  })
}

const isLive = (member: AgentMember): boolean => member.state === 'running'

/** Whether any member still works. */
export function agentsLive(members: readonly AgentMember[]): boolean {
  return members.some(isLive)
}

/** Whether the Agents view still has live subagents, unfinished Team tasks, or a Team load failure. */
export function agentsActive(members: readonly AgentMember[], team?: TeamProjection | undefined): boolean {
  return agentsLive(members)
    || team?.failure !== undefined
    || team?.tasks.some(task => task.status !== 'completed') === true
}

function summaryMark(members: readonly AgentMember[], team: TeamProjection | undefined): MayflyInlineSpan {
  if (team?.failure !== undefined || team?.tasks.some(task => task.writeScopeWarnings.length > 0) === true) {
    return { text: '⚠', tone: 'warning' }
  }
  if (agentsLive(members) || team?.tasks.some(task => task.status === 'in_progress') === true) {
    return { text: '●', tone: 'accent' }
  }
  if (members.some(member => member.state === 'failed')) {
    return { text: '✕', tone: 'danger' }
  }
  if (team?.tasks.some(task => task.status !== 'completed') === true) {
    return { text: '○', tone: 'muted' }
  }
  return { text: '✓', tone: 'success' }
}

/**
 * The item in the status row: `● agents 1/3`, or `● agents` / `○ agents` / `⚠ agents` before any subagent is spawned.
 * @param members - the subagent members.
 * @param t - the agents translator.
 * @param team - optional saved `agentTeam` projection.
 * @returns the summary, absent with no members, tasks, or load failure.
 */
export function agentsSummary(
  members: readonly AgentMember[],
  t: MayflyTranslate,
  team?: TeamProjection | undefined,
): MayflyPaneSummary | null {
  const hasTasks = (team?.tasks.length ?? 0) > 0
  const hasFailure = team?.failure !== undefined
  if (members.length === 0 && !hasTasks && !hasFailure) return null
  const mark = summaryMark(members, team)
  if (members.length > 0) {
    const settled = members.filter(member => !isLive(member)).length
    return { node: remoteItemSummary(mark, t('agents'), settled, members.length) }
  }
  return { node: ui.richText([mark, { text: ' ' }, { text: t('agents'), tone: 'muted' }]) }
}

const MARKS: Readonly<Record<AgentMember['state'], MayflyInlineSpan>> = {
  running: { text: '●', tone: 'accent' },
  completed: { text: '✓', tone: 'success' },
  failed: { text: '✕', tone: 'danger' },
  stopped: { text: '⊘', tone: 'muted' },
}

/** What a row says it does: its live activity, or how it ended when that is not plain from the mark. */
function activityOf(member: AgentMember, entry: ChildEntry | undefined, t: MayflyTranslate): string {
  if (member.state === 'failed') return t('failed')
  if (member.state === 'stopped') return t('stopped')
  if (member.state === 'completed') return ''
  if (entry?.currentTool !== undefined) return t('Using {tool}', { tool: entry.currentTool })
  return t(entry?.streamPhase === 'composing' ? 'Writing…' : 'Thinking…')
}

/** The figures at the right edge: in, out, the rate while it streams, and the time last. A figure not there yet is left out. */
function figuresOf(
  member: AgentMember,
  entry: ChildEntry | undefined,
  now: number,
  receivedAt?: number,
): readonly MayflyInlineSpan[] {
  const estimate = Math.floor((entry?.liveChars ?? 0) / 4)
  const out = (entry?.outputTokens ?? 0) + (isLive(member) ? estimate : 0)
  const rate = isLive(member) ? remoteOutputRate(entry?.outputProgress, now, receivedAt) : ''
  const counts = [
    entry?.inputTokens === undefined || entry.inputTokens === 0 ? undefined : `↑${formatTokens(entry.inputTokens)}`,
    out === 0 ? undefined : `↓${formatTokens(out)}`,
    rate === '' ? undefined : rate,
  ].filter((part): part is string => part !== undefined)
  const time = compactElapsedMs(Math.max(0, (member.endedAt ?? now) - member.startedAt))
  return [{ text: [...counts.length === 0 ? [] : [counts.join('  ')], time].join(' · '), tone: 'muted' }]
}

function rowOf(
  member: AgentMember,
  entry: ChildEntry | undefined,
  blocked: string | undefined,
  now: number,
  t: MayflyTranslate,
  group?: string | undefined,
  receivedAt?: number,
): MayflyListItem {
  const activity = activityOf(member, entry, t)
  const unavailableActions = {
    ...(isLive(member) ? {} : { [AGENTS_VIEW_INTERRUPT_ID]: t('Not running; there is nothing to interrupt') }),
    ...(blocked === undefined ? {} : { [AGENTS_VIEW_STOP_ID]: blocked }),
  }
  return {
    id: member.childId ?? member.callId,
    label: member.label,
    ...group === undefined ? {} : { group },
    labelSpans: [MARKS[member.state], { text: ' ' }],
    cells: [
      { spans: [{ text: member.label }], max: 32 },
      { spans: activity === '' ? [] : [{ text: activity, tone: member.state === 'failed' ? 'danger' : 'muted' }], shed: 1 },
    ],
    right: figuresOf(member, entry, now, receivedAt),
    ...member.childId === undefined ? { disabled: true } : {},
    ...(Object.keys(unavailableActions).length === 0 ? {} : { unavailableActions }),
  }
}

function taskRow(task: TeamTaskView, t: MayflyTranslate, teamT: MayflyTranslate): MayflyListItem {
  const owner = teamTaskOwner(task)
  const badges = teamTaskBadges(task, teamT)
  const subagentOnly = t('Select a subagent first')
  return {
    id: `${TEAM_TASK_PREFIX}${task.id}`,
    label: task.subject,
    group: teamT('Tasks'),
    labelSpans: [teamTaskMark(task), { text: ' ' }],
    cells: [
      { spans: [{ text: task.subject, tone: task.status === 'completed' ? 'muted' : 'default' }], max: 32 },
      { spans: badges.length === 0 ? [] : [{ text: badges.join(' '), tone: 'warning' }], shed: 1 },
    ],
    right: [{ text: owner === undefined ? teamT('unassigned') : `@${owner}`, tone: 'muted' }],
    unavailableActions: {
      [AGENTS_VIEW_INTERRUPT_ID]: subagentOnly,
      [AGENTS_VIEW_STOP_ID]: subagentOnly,
    },
  }
}

function taskPriority(task: TeamTaskView): number {
  if (task.status === 'in_progress') return 0
  if (task.status === 'pending') return task.ready && task.blockedBy.length === 0 ? 1 : 2
  return 3
}

/**
 * The unified Agents/Team panel: shared team tasks prioritized on top (`in_progress`, then `pending` ready before
 * blocked, then `completed`), followed by subagents below (live first, then finished, each in spawn order). Without
 * shared tasks, subagents render ungrouped just as before.
 * @param members - the subagent members.
 * @param tree - the last read of the native tree, for the figures.
 * @param blockedText - why the native stop would refuse a row, translated.
 * @param now - the time.
 * @param t - the agents translator.
 * @param team - optional saved `agentTeam` projection.
 * @param teamT - optional team translator (defaults to `t`).
 * @returns the panel, absent with no members, tasks, or load failure.
 */
export function agentsPanel(
  members: readonly AgentMember[],
  tree: readonly MayflySubagentTreeEntry[],
  blockedText: (entry: ChildEntry | undefined, member: AgentMember) => string | undefined,
  now: number,
  t: MayflyTranslate,
  team?: TeamProjection | undefined,
  teamT: MayflyTranslate = t,
  progressReceivedAt?: ReadonlyMap<string, number>,
): MayflyUiNode | null {
  const tasks = team?.tasks ?? []
  const hasTasks = tasks.length > 0
  const hasFailure = team?.failure !== undefined
  if (members.length === 0 && !hasTasks && !hasFailure) return null
  const byId = new Map(tree.flatMap(entry => entry.kind === 'child' ? [[String(entry.id), entry] as const] : []))
  const entryOf = (member: AgentMember): ChildEntry | undefined => member.childId === undefined ? undefined : byId.get(member.childId)
  const orderedTasks = [...tasks].sort((left, right) => taskPriority(left) - taskPriority(right))
  const ordered = [...members.filter(isLive), ...members.filter(member => !isLive(member))]
  const agentGroup = hasTasks ? t('Subagents') : undefined
  const items: MayflyListItem[] = [
    ...orderedTasks.map(task => taskRow(task, t, teamT)),
    ...ordered.map(member => rowOf(member, entryOf(member), blockedText(entryOf(member), member), now, t, agentGroup, member.childId === undefined ? undefined : progressReceivedAt?.get(member.childId))),
  ]
  const showTeamAction = team !== undefined && (team.enabled || hasTasks || hasFailure)
  const actions = ui.actions({
    id: 'agents-view-actions',
    items: [
      {
        id: AGENTS_VIEW_INTERRUPT_ID,
        key: 'i',
        label: t('interrupt'),
        hidden: true,
        hintLabel: t('interrupt'),
        selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID }],
      },
      {
        id: AGENTS_VIEW_STOP_ID,
        label: t('stop'),
        hidden: true,
        semantic: 'delete',
        hintLabel: t('stop'),
        selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID }],
        confirm: { title: t('Stop selected subagent?'), detail: t('Its live Agent shuts down; the stored conversation stays browsable.'), confirmLabel: t('Stop'), tone: 'danger' },
      },
      ...showTeamAction ? [{
        id: AGENTS_VIEW_TEAM_ID,
        key: 'o',
        label: teamT('Open /team'),
        hintLabel: teamT('open /team'),
        hidden: true,
      }] : [],
    ],
  })
  const header = hasFailure
    ? [ui.text(teamT('Team state failed to load: {failure}', { failure: team.failure! }), { tone: 'warning', overflow: 'wrap' })]
    : []
  if (items.length === 0) {
    return ui.stack.column([...header, actions])
  }
  return remoteViewList(AGENTS_VIEW_LIST_ID, items, actions, header)
}
