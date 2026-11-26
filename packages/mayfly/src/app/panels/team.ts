/**
 * The Team view: summary badge and expandable task/member list from the `agentTeam` and `subagentCatalog` projections.
 * Hidden when team mode is off and no tasks exist on the board.
 * @module @ephemeral-ai/mayfly/app/panels/team
 */

import type { TeamProjection, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import {
  TEAM_MEMBER_PREFIX,
  TEAM_TASK_PREFIX,
  teamMemberMark,
  teamMemberStatus,
  teamMemberSummary,
  teamTaskBadges,
  teamTaskMark,
  teamTaskOwner,
  teamVisible,
  type TeamMember,
} from '../../interaction/team-model.ts'
import { remoteItemSummary, remoteViewList } from './view-items.ts'

/** The list control of the Team view pane. */
export const TEAM_VIEW_LIST_ID = 'team-view'
/** The hidden accelerator that opens the full `/team` overlay. */
export const TEAM_VIEW_OPEN_ACTION = 'team-view-open'
/** Fallback row id shown when team mode is on with zero tasks and zero members. */
export const TEAM_VIEW_OPEN_ROW_ID = 'team-open-overlay'

function summaryMark(team: TeamProjection, members: readonly TeamMember[], completed: number): MayflyInlineSpan {
  if (team.failure !== undefined || team.tasks.some(task => task.writeScopeWarnings.length > 0)) {
    return { text: '⚠', tone: 'warning' }
  }
  if (team.tasks.some(task => task.status === 'in_progress') || members.some(member => member.running || member.active > 0)) {
    return { text: '●', tone: 'accent' }
  }
  if (team.tasks.length > 0 && completed === team.tasks.length) {
    return { text: '✓', tone: 'success' }
  }
  if (team.tasks.length === 0) return { text: '●', tone: 'accent' }
  return { text: '○', tone: 'muted' }
}

/**
 * The summary item in the bottom views strip (`● team X/Y`, or `● team` when enabled with zero tasks).
 * @param team - the saved `agentTeam` projection.
 * @param members - teammates resolved from `subagentCatalog`.
 * @param t - the team translator.
 * @returns the summary node, or null when team mode is off and the task board is empty.
 */
export function teamSummary(team: TeamProjection | undefined, members: readonly TeamMember[], t: MayflyTranslate): MayflyPaneSummary | null {
  if (!teamVisible(team)) return null
  const total = team.tasks.length
  const completed = team.tasks.filter(task => task.status === 'completed').length
  const mark = summaryMark(team, members, completed)
  if (total === 0) {
    return { node: ui.richText([mark, { text: ' ' }, { text: t('team'), tone: 'muted' }]) }
  }
  return { node: remoteItemSummary(mark, t('team'), completed, total) }
}

function taskRow(task: TeamTaskView, t: MayflyTranslate): MayflyListItem {
  const owner = teamTaskOwner(task)
  const badges = teamTaskBadges(task, t)
  return {
    id: `${TEAM_TASK_PREFIX}${task.id}`,
    label: task.subject,
    group: t('Tasks'),
    labelSpans: [teamTaskMark(task), { text: ' ' }],
    cells: [
      { spans: [{ text: task.subject, tone: task.status === 'completed' ? 'muted' : 'default' }], max: 36 },
      { spans: badges.length === 0 ? [] : [{ text: badges.join(' '), tone: 'warning' }], shed: 1 },
    ],
    right: [{ text: owner === undefined ? t('unassigned') : `@${owner}`, tone: 'muted' }],
  }
}

function memberRow(member: TeamMember, tasks: readonly TeamTaskView[], t: MayflyTranslate): MayflyListItem {
  const summary = teamMemberSummary(member, tasks)
  const working = member.running || member.active > 0
  return {
    id: `${TEAM_MEMBER_PREFIX}${member.id}`,
    label: member.name,
    group: t('Members'),
    labelSpans: [teamMemberMark(member), { text: ' ' }],
    cells: [
      { spans: [{ text: member.name }], max: 36 },
      { spans: summary === undefined ? [] : [{ text: summary, tone: 'muted' }], max: 36, shed: 1 },
    ],
    right: [{ text: teamMemberStatus(member, t), tone: working ? 'accent' : 'muted' }],
  }
}

/**
 * The expanded Team view pane listing tasks and members in native `ui.list` groups.
 * @param team - the saved `agentTeam` projection.
 * @param members - teammates resolved from `subagentCatalog`.
 * @param t - the team translator.
 * @returns the panel node, or null when team mode is off and no tasks exist.
 */
export function teamPanel(team: TeamProjection | undefined, members: readonly TeamMember[], t: MayflyTranslate): MayflyUiNode | null {
  if (!teamVisible(team)) return null
  const items: MayflyListItem[] = [
    ...team.tasks.map(task => taskRow(task, t)),
    ...members.map(member => memberRow(member, team.tasks, t)),
  ]
  if (items.length === 0) {
    items.push({
      id: TEAM_VIEW_OPEN_ROW_ID,
      label: t('Open /team'),
      labelSpans: [{ text: '●', tone: 'accent' }, { text: ' ' }],
      cells: [
        { spans: [{ text: t('Open /team') }], max: 24 },
        { spans: [{ text: t('No team tasks yet'), tone: 'muted' }], shed: 1 },
      ],
    })
  }
  const header = team.failure === undefined
    ? []
    : [ui.text(t('Team state failed to load: {failure}', { failure: team.failure }), { tone: 'warning', overflow: 'wrap' })]
  return remoteViewList(
    TEAM_VIEW_LIST_ID,
    items,
    ui.actions({
      id: 'team-view-actions',
      items: [{ id: TEAM_VIEW_OPEN_ACTION, label: t('Open /team'), hintLabel: t('open /team'), key: 'o', hidden: true }],
    }),
    header,
  )
}
