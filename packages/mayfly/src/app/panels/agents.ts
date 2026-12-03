/**
 * The Agents view: one member per spawn call of the displayed conversation, what the status item counts, and the rows of
 * its panel. The members come from the parent's own facts and child states, so the item needs no read of the tree; the
 * tree only adds the figures of a row while the view is open.
 * @module @ephemeral-ai/mayfly/app/panels/agents
 */

import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import type { ConversationAgentCall, MayflySwarmMember, MayflySwarmMemberState, MayflySwarmStatus } from '@ephemeral-ai/mayfly-host/types'
import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflySubagentTreeEntry } from '../../hosts/host-contract.ts'
import { TEAM_TASK_PREFIX, teamTaskBadges, teamTaskMark, teamTaskOwner } from '../../interaction/team-model.ts'
import { compactElapsedMs } from '../../transcript/agent-presentation.ts'
import { partialStrings } from '../../transcript/partial-json.ts'
import { formatTokens } from '../../transcript/status-context-model.ts'
import type { SpawnedChildren } from '../../transcript/tool-calls.ts'
import { remoteOutputRate } from '../status/activity.ts'
import { formatSwarmWorkspace, isSwarmActiveInUi } from './swarm.ts'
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

/** Whether the Agents view still has live subagents, active Swarm mode, unfinished Team tasks, or a Team load failure. */
export function agentsActive(
  members: readonly AgentMember[],
  team?: TeamProjection | undefined,
  swarm?: MayflySwarmStatus | undefined,
): boolean {
  return isSwarmActiveInUi(swarm)
    || agentsLive(members)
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
 * In Swarm Mode, counts `<working>/<active>` across the coordinator and non-killed workers.
 * @param members - the subagent members.
 * @param t - the agents translator.
 * @param team - optional saved `agentTeam` projection.
 * @param swarm - optional passive Swarm snapshot.
 * @returns the summary, absent with no members, tasks, load failure, or enabled Swarm.
 */
export function agentsSummary(
  members: readonly AgentMember[],
  t: MayflyTranslate,
  team?: TeamProjection | undefined,
  swarm?: MayflySwarmStatus | undefined,
): MayflyPaneSummary | null {
  if (isSwarmActiveInUi(swarm)) {
    const active = swarm!.members.filter(member => member.state !== 'killed')
    const working = active.filter(member => member.state === 'working').length
    const mark: MayflyInlineSpan = working > 0 ? { text: '●', tone: 'accent' } : { text: '○', tone: 'muted' }
    return { node: remoteItemSummary(mark, t('agents'), working, active.length) }
  }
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

const SWARM_MARKS: Readonly<Record<MayflySwarmMemberState, MayflyInlineSpan>> = {
  working: { text: '●', tone: 'accent' },
  waiting: { text: '○', tone: 'muted' },
  stopped: { text: '⊘', tone: 'muted' },
  killed: { text: '✕', tone: 'muted' },
}

const SWARM_STATE_RANK: Readonly<Record<MayflySwarmMemberState, number>> = {
  working: 0,
  waiting: 1,
  stopped: 2,
  killed: 3,
}

function swarmStateLabel(state: MayflySwarmMemberState, t: MayflyTranslate): string {
  switch (state) {
    case 'working': return t('working')
    case 'waiting': return t('waiting')
    case 'stopped': return t('stopped')
    case 'killed': return t('killed')
  }
}

function orderSwarmMembers(members: readonly MayflySwarmMember[]): readonly { readonly member: MayflySwarmMember, readonly helper: boolean }[] {
  const coordinator = members.filter(member => member.role === 'coordinator')
  const workers = members.filter(member => member.role === 'worker')
  const byRank = (left: MayflySwarmMember, right: MayflySwarmMember): number => SWARM_STATE_RANK[left.state] - SWARM_STATE_RANK[right.state]
  const topWorkers = workers.filter(worker => worker.addedBy === null || worker.addedBy === 'coordinator').toSorted(byRank)
  const topNames = new Set(topWorkers.map(worker => worker.name))
  const helpersByParent = new Map<string, MayflySwarmMember[]>()
  const orphanHelpers: MayflySwarmMember[] = []
  for (const worker of workers) {
    if (worker.addedBy === null || worker.addedBy === 'coordinator') continue
    if (topNames.has(worker.addedBy)) {
      const bucket = helpersByParent.get(worker.addedBy) ?? []
      bucket.push(worker)
      helpersByParent.set(worker.addedBy, bucket)
    } else {
      orphanHelpers.push(worker)
    }
  }
  const ordered: Array<{ readonly member: MayflySwarmMember, readonly helper: boolean }> = []
  for (const lead of coordinator) ordered.push({ member: lead, helper: false })
  for (const worker of topWorkers) {
    ordered.push({ member: worker, helper: false })
    for (const helper of (helpersByParent.get(worker.name) ?? []).toSorted(byRank)) {
      ordered.push({ member: helper, helper: true })
    }
  }
  for (const helper of orphanHelpers.toSorted(byRank)) {
    ordered.push({ member: helper, helper: true })
  }
  return ordered
}

function swarmActivityOf(member: MayflySwarmMember, entry: ChildEntry | undefined, t: MayflyTranslate): string {
  if (member.state === 'working') {
    if (entry?.currentTool !== undefined) return t('Using {tool}', { tool: entry.currentTool })
    if (entry?.streamPhase !== undefined) return t(entry.streamPhase === 'composing' ? 'Writing…' : 'Thinking…')
  }
  return swarmStateLabel(member.state, t)
}

function swarmRightOf(
  member: MayflySwarmMember,
  coordinatorModel: string | null,
  entry: ChildEntry | undefined,
  now: number,
): readonly MayflyInlineSpan[] {
  const parts: string[] = []
  if (entry !== undefined) {
    const estimate = Math.floor((entry.liveChars ?? 0) / 4)
    const out = (entry.outputTokens ?? 0) + (member.state === 'working' ? estimate : 0)
    const rate = member.state === 'working' ? remoteOutputRate(entry.outputProgress, now) : ''
    if (entry.inputTokens !== undefined && entry.inputTokens > 0) parts.push(`↑${formatTokens(entry.inputTokens)}`)
    if (out > 0) parts.push(`↓${formatTokens(out)}`)
    if (rate !== '') parts.push(rate)
  }
  if (parts.length === 0 && member.model !== null && (member.role === 'coordinator' || member.model !== coordinatorModel)) {
    const shortModel = member.model.split('/').at(-1) ?? member.model
    if (shortModel !== '') parts.push(shortModel)
  }
  return parts.length === 0 ? [] : [{ text: parts.join('  '), tone: 'muted' }]
}

function swarmRowOf(
  member: MayflySwarmMember,
  helper: boolean,
  swarm: MayflySwarmStatus,
  coordinatorModel: string | null,
  entry: ChildEntry | undefined,
  displayedSessionId: string | undefined,
  now: number,
  t: MayflyTranslate,
): MayflyListItem {
  const isCurrent = displayedSessionId !== undefined && member.sessionId === displayedSessionId
  const activity = swarmActivityOf(member, entry, t)
  const workspaceTag = formatSwarmWorkspace(member, swarm.backend)
  const unavailableActions: Record<string, string> = {}
  if (member.role === 'coordinator') {
    unavailableActions[AGENTS_VIEW_INTERRUPT_ID] = t('Use Esc in the prompt to interrupt the coordinator')
    unavailableActions[AGENTS_VIEW_STOP_ID] = t('The coordinator cannot be killed')
  } else {
    if (member.state !== 'working') {
      unavailableActions[AGENTS_VIEW_INTERRUPT_ID] = t('Not running; there is nothing to interrupt')
    }
    if (member.state === 'killed') {
      unavailableActions[AGENTS_VIEW_STOP_ID] = t('Already killed')
    }
  }
  const nameSpans: MayflyInlineSpan[] = [
    ...helper ? [{ text: '↳ ', tone: 'muted' as const }] : [],
    { text: member.name, ...(isCurrent ? { tone: 'primary' as const } : member.state === 'killed' ? { tone: 'muted' as const } : {}) },
    ...member.role === 'coordinator' ? [{ text: ' [lead]', tone: 'muted' as const }] : [],
    ...isCurrent ? [{ text: ' ✓', tone: 'primary' as const }] : [],
  ]
  return {
    id: member.sessionId,
    label: member.name,
    labelSpans: [SWARM_MARKS[member.state], { text: ' ' }],
    cells: [
      { spans: nameSpans, max: 32 },
      { spans: [{ text: activity, tone: member.state === 'working' ? 'default' : 'muted' }], shed: 1 },
      { spans: workspaceTag === undefined ? [] : [{ text: workspaceTag, tone: 'muted' }], shed: 2 },
    ],
    right: swarmRightOf(member, coordinatorModel, entry, now),
    ...(Object.keys(unavailableActions).length === 0 ? {} : { unavailableActions }),
  }
}

/**
 * The unified Agents/Team/Swarm panel:
 * - When Swarm Mode is enabled, lists the coordinator (`[lead]`) and all workers (helpers indented with `↳`),
 *   showing live activity, optional worktree/branch isolation (`shed: 2`), `✓` current marker, `Enter` switch,
 *   `i` interrupt, and `x` kill with danger confirmation.
 * - Otherwise, renders shared Team tasks above subagents (live first, then finished).
 * @param members - the subagent members.
 * @param tree - the last read of the native tree, for the figures.
 * @param blockedText - why the native stop would refuse a row, translated.
 * @param now - the time.
 * @param t - the agents translator.
 * @param team - optional saved `agentTeam` projection.
 * @param teamT - optional team translator (defaults to `t`).
 * @param swarm - optional passive Swarm snapshot.
 * @param displayedSessionId - currently displayed conversation's session id, for the `✓` marker.
 * @returns the panel, absent with no members, tasks, load failure, or enabled Swarm.
 */
export function agentsPanel(
  members: readonly AgentMember[],
  tree: readonly MayflySubagentTreeEntry[],
  blockedText: (entry: ChildEntry | undefined, member: AgentMember) => string | undefined,
  now: number,
  t: MayflyTranslate,
  team?: TeamProjection | undefined,
  teamT: MayflyTranslate = t,
  swarm?: MayflySwarmStatus | undefined,
  displayedSessionId?: string | undefined,
  progressReceivedAt?: ReadonlyMap<string, number>,
): MayflyUiNode | null {
  const byId = new Map(tree.flatMap(entry => entry.kind === 'child' ? [[String(entry.id), entry] as const] : []))
  if (isSwarmActiveInUi(swarm)) {
    const activeSwarm = swarm!
    const coordinatorModel = activeSwarm.members.find(member => member.role === 'coordinator')?.model ?? null
    const items = orderSwarmMembers(activeSwarm.members).map(({ member, helper }) => swarmRowOf(
      member,
      helper,
      activeSwarm,
      coordinatorModel,
      byId.get(member.sessionId),
      displayedSessionId,
      now,
      t,
    ))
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
          label: t('kill'),
          hidden: true,
          semantic: 'delete',
          hintLabel: t('kill'),
          selections: [{ pagePath: [], controlId: AGENTS_VIEW_LIST_ID }],
          confirm: {
            title: t('Kill Swarm worker?'),
            detail: t('The worker terminates permanently and its isolated workspace is deleted. Its conversation history stays readable.'),
            confirmLabel: t('Kill'),
            tone: 'danger',
          },
        },
      ],
    })
    return remoteViewList(AGENTS_VIEW_LIST_ID, items, actions)
  }
  const tasks = team?.tasks ?? []
  const hasTasks = tasks.length > 0
  const hasFailure = team?.failure !== undefined
  if (members.length === 0 && !hasTasks && !hasFailure) return null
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
