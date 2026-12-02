/**
 * Current Mayfly summary and expanded-view builders for Remote-owned panes.
 * @module @ephemeral-ai/mayfly/app/panels/view-items
 */

import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyStatusNode, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

/** Fixed row count of an expanded status view. */
const REMOTE_VIEW_PANEL_ROWS = 7

/** Build one compact mark/label/progress summary. */
export function remoteItemSummary(mark: MayflyInlineSpan, label: string, done: number, total: number): MayflyStatusNode {
  return remoteSummary(mark, label, `${String(done)}/${String(total)}`)
}

/** Build one compact mark/label/count summary. */
export function remoteCountSummary(mark: MayflyInlineSpan, label: string, count: number): MayflyStatusNode {
  return remoteSummary(mark, label, String(count))
}

function remoteSummary(mark: MayflyInlineSpan, label: string, progress: string): MayflyStatusNode {
  return ui.richText([mark, { text: ' ' }, { text: `${label} `, tone: 'muted' }, { text: progress }])
}

function groupHeadingCount(items: readonly MayflyListItem[]): number {
  let count = 0
  let current: string | undefined
  for (const item of items) {
    if (item.group !== undefined && item.group !== current) {
      count += 1
      current = item.group
    }
  }
  return count
}

/** Build the shared selectable list view with stable padding and hidden actions; header rows take from the list's rows. */
export function remoteViewList(
  id: string,
  items: readonly MayflyListItem[],
  actions: MayflyUiNode,
  header: readonly MayflyUiNode[] = [],
  acceptVerb: 'open' | 'choose' | 'expand' | 'edit' | 'restore' | 'none' = 'open',
): MayflyUiNode {
  const maxRows = REMOTE_VIEW_PANEL_ROWS - header.length
  const occupied = items.length + groupHeadingCount(items)
  const padding = Array.from({ length: Math.max(0, maxRows - occupied) }, (_, index): MayflyListItem => ({
    id: `${id}-pad-${String(index)}`,
    label: '',
    gap: true,
  }))
  return ui.stack.column([
    ...header,
    ui.list({ id, role: 'browse', items: [...items, ...padding], maxRows, acceptVerb, autofocus: true }),
    actions,
  ])
}
