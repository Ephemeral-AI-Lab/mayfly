/** Pure workspace labels, rail tabs, Manage Workspaces page, and Rename Workspace form. @module */
import { panel, ui, type MayflyListItem, type MayflyTabItem, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyTranslate } from '../frontend/locale.ts'
import { displayPath, homeRelative } from '../internal/paths.ts'

/** Only display data needed by workspace labels, without native branded identities. */
export interface SessionWorkspaceLabelFacts {
  readonly id: string
  readonly cwd: string | undefined
  readonly count: number
  readonly title?: string
  readonly label?: string
  readonly current?: boolean
}

/** Readonly facts for one row on the Manage Workspaces secondary page. */
export interface WorkspaceManagerRowFacts {
  readonly workspaceId: string
  readonly title: string
  readonly path: string
  readonly count: number
  readonly current: boolean
}

/** Readonly facts for the Manage Workspaces secondary page. */
export interface WorkspaceManagerFacts {
  readonly items: readonly WorkspaceManagerRowFacts[]
  readonly home: string
  readonly busy: boolean
  readonly loading: boolean
  readonly message: string
  readonly focusItem?: { readonly id: string, readonly rev: number } | undefined
}

/** Readonly facts for the Rename Workspace subpage. */
export interface WorkspaceRenameFacts {
  readonly workspaceId: string
  readonly currentTitle: string
  readonly path: string
  readonly home: string
  readonly busy: boolean
  readonly error: string
}

/** Keep the complete workspace path distinct; only abbreviate the home prefix. */
export function sessionWorkspaceLabel(cwd: string | undefined, home: string, t: MayflyTranslate, platform: NodeJS.Platform = process.platform): string {
  if (cwd === undefined) return t('No working directory')
  return homeRelative(cwd, home, platform) ?? displayPath(cwd, platform)
}

/**
 * One rail label for the sessions panel: the workspace label, its session count,
 * and a `current` suffix on the workspace holding the displayed conversation.
 * @param workspace - the row.
 * @param currentCwd - the displayed conversation's cwd, a display-only fallback for the current flag.
 * @param home - the home directory for path shortening.
 * @param t - interaction translator.
 * @returns the rail tab item.
 */
export function sessionWorkspaceTab(workspace: SessionWorkspaceLabelFacts, currentCwd: string | undefined, home: string, t: MayflyTranslate): MayflyTabItem {
  const label = workspace.label === undefined
    ? workspace.title ?? sessionWorkspaceLabel(workspace.cwd, home, t)
    : t(workspace.label)
  const current = workspace.current ?? (workspace.cwd !== undefined && workspace.cwd === currentCwd)
  return {
    id: workspace.id,
    label: current ? `${label} · ${t('current')}` : label,
    count: workspace.count,
  }
}

/** Build one row of the Manage Workspaces list with top/bottom reorder availability. */
export function workspaceManagerItem(
  row: WorkspaceManagerRowFacts,
  index: number,
  total: number,
  home: string,
  t: MayflyTranslate,
): MayflyListItem {
  const unavailable: Record<string, string> = {}
  if (index === 0) unavailable['workspace-move-up'] = t('Already at the top')
  if (index === total - 1) unavailable['workspace-move-down'] = t('Already at the bottom')
  const countText = row.count === 1 ? t('1 session') : t('{count} sessions', { count: row.count })
  return {
    id: row.workspaceId,
    label: row.title,
    ...(row.current ? { current: true } : {}),
    cells: [
      { spans: [{ text: countText, tone: 'muted' }], align: 'right', shed: 1 },
      { spans: [{ text: sessionWorkspaceLabel(row.path, home, t), tone: 'muted' }], max: 56, shed: 2 },
    ],
    searchText: `${row.title} ${row.path} ${row.workspaceId}`,
    ...(Object.keys(unavailable).length === 0 ? {} : { unavailableActions: unavailable }),
  }
}

/** Secondary page inside `/sessions` (`w` → Manage Workspaces; `Esc` returns to `/sessions`). */
export function workspaceManagerNode(facts: WorkspaceManagerFacts, t: MayflyTranslate): MayflyUiNode {
  const items = facts.items.map((row, index) => workspaceManagerItem(row, index, facts.items.length, facts.home, t))
  const noItems = items.length === 0
  return panel({
    title: t('Manage workspaces'),
    escapeLabel: 'back',
    body: ui.stack.column([
      ...(facts.message === '' ? [] : [ui.text(facts.message, { tone: 'warning', overflow: 'wrap' })]),
      ...(facts.loading ? [ui.loader({ message: t('Loading workspaces…') })] : []),
      ui.list({
        id: 'workspaces',
        role: 'browse',
        filterable: true,
        filterMode: 'slash',
        selectedIds: [],
        autofocus: true,
        acceptVerb: 'open',
        ...(facts.focusItem === undefined ? {} : { focusItem: facts.focusItem }),
        items,
        empty: ui.empty({
          title: t(facts.loading ? 'Loading workspaces…' : 'No workspaces registered'),
          ...(facts.loading ? {} : { description: t('Press n to add a workspace folder.') }),
        }),
      }),
      ui.actions({
        id: 'workspace-actions',
        items: [
          {
            id: 'workspace-create',
            label: t('Create workspace'),
            hintLabel: t('new workspace'),
            key: 'n',
            hidden: true,
            disabled: facts.busy,
          },
          {
            id: 'workspace-rename',
            label: t('Rename workspace'),
            hintLabel: t('rename'),
            key: 'r',
            hidden: true,
            disabled: facts.busy || noItems,
            selections: [{ pagePath: [], controlId: 'workspaces' }],
          },
          {
            id: 'workspace-move-up',
            label: t('Move workspace up'),
            hintLabel: t('move up'),
            key: 'u',
            hidden: true,
            disabled: facts.busy || noItems,
            selections: [{ pagePath: [], controlId: 'workspaces' }],
          },
          {
            id: 'workspace-move-down',
            label: t('Move workspace down'),
            hintLabel: t('move down'),
            key: 'd',
            hidden: true,
            disabled: facts.busy || noItems,
            selections: [{ pagePath: [], controlId: 'workspaces' }],
          },
          {
            id: 'workspace-delete',
            label: t('Delete workspace'),
            hintLabel: t('delete'),
            semantic: 'delete',
            intent: 'danger',
            hidden: true,
            disabled: facts.busy || noItems,
            selections: [{ pagePath: [], controlId: 'workspaces' }],
            confirm: {
              title: t('Delete selected workspace?'),
              detail: t('Removes this workspace from the list. Folder files and session history are kept; its sessions stay accessible under Other sessions.'),
              confirmLabel: t('Delete'),
              tone: 'danger',
            },
          },
        ],
      }),
    ]),
  })
}

/** Rename Workspace form subpage (`Esc` returns to Manage Workspaces). */
export function workspaceRenameNode(facts: WorkspaceRenameFacts, t: MayflyTranslate): MayflyUiNode {
  return panel({
    title: t('Rename workspace'),
    subtitle: sessionWorkspaceLabel(facts.path, facts.home, t),
    escapeLabel: 'back',
    body: ui.stack.column([
      ...(facts.error === '' ? [] : [ui.text(facts.error, { tone: 'danger', overflow: 'wrap' })]),
      ui.form({
        id: 'workspace-rename-form',
        enterSubmits: 'workspace-rename-save',
        autofocus: true,
        fields: [{
          kind: 'input',
          id: 'title',
          label: t('Workspace name'),
          value: facts.currentTitle,
          maxLength: 200,
        }],
      }),
      ui.actions({
        id: 'workspace-rename-actions',
        items: [{
          id: 'workspace-rename-save',
          label: t('Rename'),
          hintLabel: t('rename'),
          hidden: true,
          disabled: facts.busy,
          read: [{ pagePath: [], formId: 'workspace-rename-form' }],
        }],
      }),
    ]),
  })
}
