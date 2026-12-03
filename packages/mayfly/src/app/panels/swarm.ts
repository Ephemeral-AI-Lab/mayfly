/**
 * Pure builders for the Swarm shared-board status view (`mayfly.view.swarm`)
 * and Swarm workspace/branch display tags shared with the unified Agents view
 * and editor top-rule title.
 * @module @ephemeral-ai/mayfly/app/panels/swarm
 */

import type {
  MayflySwarmBackendKind,
  MayflySwarmBoardMessage,
  MayflySwarmMember,
  MayflySwarmMemberIdentity,
  MayflySwarmStatus,
} from '@ephemeral-ai/mayfly-host/types'
import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { remoteViewList } from './view-items.ts'

/** The board list control id inside the Swarm panel. */
export const SWARM_VIEW_LIST_ID = 'swarm-board'
/** Hidden action that jumps the main stream to the focused post's author. */
export const SWARM_VIEW_OPEN_AUTHOR_ID = 'swarm-open-author'
/** Hidden action that copies the focused board message text. */
export const SWARM_VIEW_COPY_ID = 'swarm-copy'
/** Maximum body lines shown inline inside the bottom Swarm view before offering copy. */
const SWARM_BODY_MAX_LINES = 6

/** Whether a Swarm session has visible activity (workers, board posts, or an explicit title) worth surfacing in bottom views. */
export function isSwarmActiveInUi(swarm: MayflySwarmStatus | undefined): boolean {
  return swarm?.enabled === true && (
    swarm.members.length > 1
    || swarm.messages.length > 0
    || (typeof swarm.title === 'string' && swarm.title.trim() !== '')
  )
}

/** Format a Swarm member's workspace isolation tag (`wt:<branch>`, `clone:<branch>`, cloud branch, or `inherit`). */
export function formatSwarmWorkspace(
  member: Pick<MayflySwarmMember | MayflySwarmMemberIdentity, 'role' | 'workspace' | 'branch'>,
  backend: MayflySwarmBackendKind,
): string | undefined {
  if (member.role === 'coordinator') {
    return backend === 'cloud' && member.branch !== null && member.branch !== '' ? member.branch : undefined
  }
  const shortBranch = member.branch === null || member.branch === ''
    ? undefined
    : member.branch.replace(/^swarm\//u, '')
  if (backend === 'cloud') {
    if (member.workspace === 'inherit') return 'inherit'
    return member.branch !== null && member.branch !== '' ? member.branch : member.workspace
  }
  if (member.workspace === 'share') return shortBranch === undefined ? 'worktree' : `wt:${shortBranch}`
  if (member.workspace === 'branch') return shortBranch === undefined ? 'clone' : `clone:${shortBranch}`
  return 'inherit'
}

/**
 * Status-bar summary for the Swarm shared board:
 * `● swarm #14 +2` when unread posts exist, `○ swarm #14` once read, `○ swarm` before the first post.
 */
export function swarmSummary(
  swarm: MayflySwarmStatus | undefined,
  lastReadSeq: number,
  t: MayflyTranslate,
): MayflyPaneSummary | null {
  if (swarm === undefined || !swarm.enabled) return null
  const label = t('swarm')
  if (swarm.headSeq <= 0) {
    return { node: ui.richText([{ text: '○', tone: 'muted' }, { text: ' ' }, { text: label, tone: 'muted' }]) }
  }
  const unread = Math.max(0, swarm.headSeq - lastReadSeq)
  if (unread > 0) {
    return {
      node: ui.richText([
        { text: '●', tone: 'accent' },
        { text: ' ' },
        { text: `${label} `, tone: 'muted' },
        { text: `#${String(swarm.headSeq)}` },
        { text: ` +${String(unread)}`, tone: 'accent' },
      ]),
    }
  }
  return {
    node: ui.richText([
      { text: '○', tone: 'muted' },
      { text: ' ' },
      { text: `${label} `, tone: 'muted' },
      { text: `#${String(swarm.headSeq)}`, tone: 'muted' },
    ]),
  }
}

function formatClock(timestampMs: number): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return ''
  const date = new Date(timestampMs)
  const hh = String(date.getHours()).padStart(2, '0')
  const mm = String(date.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function previewLine(text: string): string {
  const first = text.split(/\r?\n/u).map(line => line.trim()).find(line => line.length > 0) ?? ''
  return first.replace(/\s+/gu, ' ')
}

function formatMessageBody(text: string, t: MayflyTranslate): string {
  const trimmed = text.replace(/(?:\r?\n)+$/u, '')
  const lines = trimmed.split(/\r?\n/u)
  if (lines.length <= SWARM_BODY_MAX_LINES) return trimmed
  const hidden = lines.length - SWARM_BODY_MAX_LINES
  const overflow = t(hidden === 1 ? '… +{count} more line · c copy' : '… +{count} more lines · c copy', { count: hidden })
  return [...lines.slice(0, SWARM_BODY_MAX_LINES), overflow].join('\n')
}

function headerNode(swarm: MayflySwarmStatus, t: MayflyTranslate): MayflyUiNode {
  const active = swarm.members.filter(member => member.state !== 'killed')
  const working = active.filter(member => member.state === 'working').length
  const waiting = active.filter(member => member.state === 'waiting').length
  const isolated = active.filter(member => member.role === 'worker' && member.workspace !== 'inherit').length
  const spans: MayflyInlineSpan[] = [
    { text: swarm.title ?? t('Swarm'), styles: ['strong'] },
    { text: ` · ${t(swarm.backend === 'cloud' ? 'cloud' : 'local')}`, tone: 'muted' },
    { text: ' · ', tone: 'muted' },
    { text: t('{count} working', { count: working }), tone: working > 0 ? 'accent' : 'muted' },
    { text: ` · ${t('{count} waiting', { count: waiting })}`, tone: 'muted' },
  ]
  if (isolated > 0) {
    const unit = swarm.backend === 'cloud'
      ? (isolated === 1 ? '{count} branch' : '{count} branches')
      : (isolated === 1 ? '{count} worktree' : '{count} worktrees')
    spans.push({ text: ` · ${t(unit, { count: isolated })}`, tone: 'muted' })
  }
  return ui.richText(spans, { overflow: 'truncate' })
}

function messageRow(message: MayflySwarmBoardMessage, authorExists: boolean, t: MayflyTranslate): MayflyListItem {
  const mentions = message.mentions.length === 0 ? '' : ` → ${message.mentions.map(name => `@${name}`).join(' ')}`
  const preview = previewLine(message.text)
  const clock = formatClock(message.createdAt)
  const highlightMention = message.mentions.includes('all') || message.mentions.includes('coordinator')
  return {
    id: String(message.seq),
    label: `#${String(message.seq)} ${message.author}${mentions} ${preview}`,
    labelSpans: [{ text: `#${String(message.seq)} `, tone: 'muted' }],
    cells: [
      {
        spans: [
          { text: message.author, tone: message.author === 'coordinator' ? 'primary' : 'default' },
          ...mentions === '' ? [] : [{ text: mentions, tone: highlightMention ? 'accent' as const : 'muted' as const }],
        ],
        max: 30,
      },
      {
        spans: preview === '' ? [] : [{ text: preview, tone: 'muted' }],
        shed: 1,
      },
    ],
    right: clock === '' ? [] : [{ text: clock, tone: 'muted' }],
    body: formatMessageBody(message.text, t),
    ...(authorExists ? {} : { unavailableActions: { [SWARM_VIEW_OPEN_AUTHOR_ID]: t('Author session is unavailable') } }),
  }
}

/**
 * The expanded Swarm shared-board view: 1-line Swarm metadata header + up to 6-row newest-first
 * expandable message board list with `Enter` inline expand, `g` open author, and `c` copy.
 */
export function swarmPanel(swarm: MayflySwarmStatus | undefined, t: MayflyTranslate): MayflyUiNode | null {
  if (swarm === undefined || !swarm.enabled) return null
  const memberNames = new Set(swarm.members.map(member => member.name))
  const ordered = [...swarm.messages].reverse()
  const items: MayflyListItem[] = ordered.length === 0
    ? [{
        id: 'swarm-board-empty',
        label: t('No board messages yet'),
        labelSpans: [{ text: t('No board messages yet'), tone: 'muted' }],
        disabled: true,
        unavailableActions: {
          [SWARM_VIEW_OPEN_AUTHOR_ID]: t('No board messages yet'),
          [SWARM_VIEW_COPY_ID]: t('No board messages yet'),
        },
      }]
    : ordered.map(message => messageRow(message, memberNames.has(message.author), t))
  const actions = ui.actions({
    id: 'swarm-view-actions',
    items: [
      {
        id: SWARM_VIEW_OPEN_AUTHOR_ID,
        key: 'g',
        label: t('Open author'),
        hintLabel: t('open author'),
        hidden: true,
        selections: [{ pagePath: [], controlId: SWARM_VIEW_LIST_ID }],
      },
      {
        id: SWARM_VIEW_COPY_ID,
        label: t('Copy message'),
        hintLabel: t('copy'),
        semantic: 'copy',
        hidden: true,
        selections: [{ pagePath: [], controlId: SWARM_VIEW_LIST_ID }],
      },
    ],
  })
  return remoteViewList(SWARM_VIEW_LIST_ID, items, actions, [headerNode(swarm, t)], 'expand')
}
