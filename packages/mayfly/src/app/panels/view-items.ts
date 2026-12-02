/**
 * Current Mayfly summary and expanded-view builders for Remote-owned panes.
 * @module @ephemeral-ai/mayfly/app/panels/view-items
 */

import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyStatusNode, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

/** Maximum visible rows of an expanded status view before its list windows. */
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

/** Build the shared selectable list view with hidden actions; header rows take from the list's visible row window. */
export function remoteViewList(
  id: string,
  items: readonly MayflyListItem[],
  actions: MayflyUiNode,
  header: readonly MayflyUiNode[] = [],
  acceptVerb: 'open' | 'choose' | 'expand' | 'edit' | 'restore' | 'none' = 'open',
): MayflyUiNode {
  const maxRows = Math.max(1, REMOTE_VIEW_PANEL_ROWS - header.length)
  return ui.stack.column([
    ...header,
    ui.list({ id, role: 'browse', items, maxRows, acceptVerb, autofocus: true }),
    actions,
  ])
}
