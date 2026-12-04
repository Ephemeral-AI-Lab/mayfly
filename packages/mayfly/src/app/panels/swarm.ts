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
import { panel, ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { remoteViewList } from './view-items.ts'

/** The board list control id inside the Swarm panel. */
export const SWARM_VIEW_LIST_ID = 'swarm-board'
/** Hidden action that opens the scrollable full-message reader overlay for the focused post. */
export const SWARM_VIEW_READ_ID = 'swarm-read'
/** Hidden action that jumps the main stream to the focused post's author. */
export const SWARM_VIEW_OPEN_AUTHOR_ID = 'swarm-open-author'
/** Hidden action that copies the focused board message text. */
export const SWARM_VIEW_COPY_ID = 'swarm-copy'
/** Hidden action inside the message reader overlay that steps to the previous (newer) board post. */
export const SWARM_READER_PREV_ID = 'swarm-reader-prev'
/** Hidden action inside the message reader overlay that steps to the next (older) board post. */
export const SWARM_READER_NEXT_ID = 'swarm-reader-next'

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

function messageBodyNode(text: string) {
  const trimmed = text.replace(/(?:\r?\n)+$/u, '')
  return trimmed.trim() === '' ? ui.text('', { overflow: 'wrap' }) : ui.markdown(trimmed)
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
    body: messageBodyNode(message.text),
    ...(authorExists ? {} : { unavailableActions: { [SWARM_VIEW_OPEN_AUTHOR_ID]: t('Author session is unavailable') } }),
  }
}

/**
 * The expanded Swarm shared-board view: 1-line Swarm metadata header + newest-first expandable
 * message board list with `Enter` wrapped inline expand, `o` full-message scrollable reader,
 * `g` open author, and `c` copy.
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
          [SWARM_VIEW_READ_ID]: t('No board messages yet'),
          [SWARM_VIEW_OPEN_AUTHOR_ID]: t('No board messages yet'),
          [SWARM_VIEW_COPY_ID]: t('No board messages yet'),
        },
      }]
    : ordered.map(message => messageRow(message, memberNames.has(message.author), t))
  const actions = ui.actions({
    id: 'swarm-view-actions',
    items: [
      {
        id: SWARM_VIEW_READ_ID,
        key: 'o',
        label: t('Read full message'),
        hintLabel: t('read'),
        hidden: true,
        selections: [{ pagePath: [], controlId: SWARM_VIEW_LIST_ID }],
      },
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

/**
 * Full-message scrollable reader overlay for one Swarm board post, supporting Markdown rendering,
 * vertical scrolling and expansion, `p`/`n` prev/next post navigation, `g` open author, and `c` copy.
 */
export function swarmMessagePanel(swarm: MayflySwarmStatus, seq: number, t: MayflyTranslate): MayflyUiNode {
  const ordered = [...swarm.messages].reverse()
  const index = ordered.findIndex(candidate => candidate.seq === seq)
  const message = index >= 0 ? ordered[index]! : undefined
  if (message === undefined) {
    return panel({
      title: t('Board #{seq}', { seq }),
      escapeLabel: 'close',
      body: ui.text(t('Message is no longer available'), { tone: 'muted' }),
    })
  }
  const mentions = message.mentions.length === 0 ? '' : ` → ${message.mentions.map(name => `@${name}`).join(' ')}`
  const clock = formatClock(message.createdAt)
  const metaParts = [
    `@${message.author}${mentions}`,
    ...(clock === '' ? [] : [clock]),
    `${String(index + 1)}/${String(ordered.length)}`,
  ]
  const trimmed = message.text.replace(/(?:\r?\n)+$/u, '')
  const bodyContent = trimmed.trim() === '' ? ui.text(t('(empty message)'), { tone: 'muted' }) : ui.markdown(trimmed)
  const authorExists = swarm.members.some(member => member.name === message.author)
  return panel({
    title: t('Board #{seq}', { seq: message.seq }),
    subtitle: metaParts.join(' · '),
    escapeLabel: 'close',
    body: ui.stack.column([
      // A selected post is a static document. Keep its position as a rendered row within this reader.
      ui.child(ui.scroll(bodyContent, { scrollbar: true }), { basis: 0, grow: 1, minSize: 1 }),
      ui.actions({
        id: 'swarm-reader-actions',
        items: [
          {
            id: SWARM_READER_PREV_ID,
            key: 'p',
            label: t('Newer message'),
            hintLabel: t('prev'),
            hidden: true,
            ...(index <= 0 ? { disabled: true } : {}),
          },
          {
            id: SWARM_READER_NEXT_ID,
            key: 'n',
            label: t('Older message'),
            hintLabel: t('next'),
            hidden: true,
            ...(index >= ordered.length - 1 ? { disabled: true } : {}),
          },
          {
            id: SWARM_VIEW_OPEN_AUTHOR_ID,
            key: 'g',
            label: t('Open author'),
            hintLabel: t('open author'),
            hidden: true,
            ...(authorExists ? {} : { disabled: true, disabledReason: t('Author session is unavailable') }),
          },
          {
            id: SWARM_VIEW_COPY_ID,
            label: t('Copy message'),
            hintLabel: t('copy'),
            semantic: 'copy',
            hidden: true,
          },
        ],
      }),
    ]),
  })
}
