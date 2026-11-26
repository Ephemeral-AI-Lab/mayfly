/** Pure remote directory browser and manual-path fallback presentation model. @module */
import type { DirectoryListing } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { panel, ui, type MayflyListItem, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyTranslate } from '../frontend/locale.ts'

/** Sentinel row id representing the parent (`..`) directory entry. */
export const DIRECTORY_PARENT_ID = '__parent__'

/** Active sub-mode inside the directory picker subpage. */
export type DirectoryPickerMode = 'browse' | 'new-folder' | 'go-path' | 'manual-path'

/** Indexed directory row decoupling wire control IDs from arbitrary path lengths. */
export interface DirectoryPickerEntryItem {
  readonly id: string
  readonly name: string
  readonly path: string
  readonly hidden: boolean
}

/** Readonly facts consumed by {@link directoryPickerNode}. */
export interface DirectoryPickerFacts {
  readonly mode: DirectoryPickerMode
  readonly listing?: DirectoryListing | undefined
  readonly loading: boolean
  readonly busy: boolean
  readonly showHidden: boolean
  readonly unavailable: boolean
  readonly error: string
  readonly draftPath: string
  readonly draftFolderName: string
  readonly focusItem?: { readonly id: string, readonly rev: number } | undefined
}

/** Stable bounded wire item id for a child directory index. */
export function directoryItemId(index: number): string {
  return `dir:${String(index)}`
}

/** Shorten a Host directory path against the Host's own reported home directory. */
export function shortenHostDirectory(path: string, home: string): string {
  if (home === '') return path
  const normalizedHome = home.replace(/[\\/]+$/u, '')
  if (normalizedHome === '') return path
  if (path === normalizedHome) return '~'
  const sep = home.includes('\\') ? '\\' : '/'
  if (path.startsWith(`${normalizedHome}${sep}`)) {
    return `~/${path.slice(normalizedHome.length + 1).replaceAll('\\', '/')}`
  }
  return sep === '\\' ? path.replaceAll('\\', '/') : path
}

/** Format the Host's ancestor chain, collapsing the Host home prefix to `~`. */
export function formatDirectoryCrumbs(listing: DirectoryListing): string {
  const homeIndex = listing.crumbs.findIndex(crumb => crumb.path === listing.home)
  const visible = homeIndex === -1
    ? listing.crumbs.map(crumb => crumb.name)
    : ['~', ...listing.crumbs.slice(homeIndex + 1).map(crumb => crumb.name)]
  return visible.join(' · ')
}

/** Filter and index child directories according to the hidden-files toggle. */
export function visibleDirectoryEntries(
  listing: DirectoryListing | undefined,
  showHidden: boolean,
): readonly DirectoryPickerEntryItem[] {
  if (listing === undefined) return []
  const filtered = showHidden ? listing.entries : listing.entries.filter(entry => !entry.hidden)
  return filtered.map((entry, index) => ({
    id: directoryItemId(index),
    name: entry.name,
    path: entry.path,
    hidden: entry.hidden,
  }))
}

/** Validate a single child directory segment before calling `directoryPicker.createDirectory`. */
export function validateDirectoryName(raw: string, t: MayflyTranslate): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return t('Enter a folder name')
  if (raw === '.' || raw === '..' || trimmed === '.' || trimmed === '..') return t('Folder name cannot be "." or ".."')
  if (/[/\\]/u.test(raw)) return t('Folder name cannot contain path separators')
  return undefined
}

/** Build the pure UI surface for remote directory browsing, folder creation, or manual-path fallback. */
export function directoryPickerNode(facts: DirectoryPickerFacts, t: MayflyTranslate): MayflyUiNode {
  const listing = facts.listing
  const parentCrumb = listing !== undefined && listing.crumbs.length >= 2 ? listing.crumbs.at(-2) : undefined

  if (facts.mode === 'new-folder') {
    return panel({
      title: t('New folder'),
      ...(listing === undefined ? {} : { subtitle: shortenHostDirectory(listing.path, listing.home) }),
      escapeLabel: 'back',
      body: ui.stack.column([
        ...(listing === undefined ? [] : [ui.fields([{ label: t('Current folder'), value: [{ text: listing.path }] }])]),
        ...(facts.error === '' ? [] : [ui.text(facts.error, { tone: 'danger', overflow: 'wrap' })]),
        ui.form({
          id: 'dir-new-folder-form',
          enterSubmits: 'dir-create-submit',
          autofocus: true,
          fields: [{
            kind: 'input',
            id: 'name',
            label: t('Folder name'),
            value: facts.draftFolderName,
            maxLength: 255,
          }],
        }),
        ui.actions({
          id: 'dir-new-folder-actions',
          items: [{
            id: 'dir-create-submit',
            label: t('Create folder'),
            hintLabel: t('create'),
            hidden: true,
            disabled: facts.busy,
            read: [{ pagePath: [], formId: 'dir-new-folder-form' }],
          }],
        }),
      ]),
    })
  }

  if (facts.mode === 'go-path' || facts.mode === 'manual-path') {
    const manual = facts.mode === 'manual-path' || facts.unavailable
    const formId = manual ? 'dir-manual-form' : 'dir-path-form'
    const actionId = manual ? 'dir-manual-create' : 'dir-path-submit'
    return panel({
      title: manual ? t('Add workspace by path') : t('Go to folder'),
      escapeLabel: 'back',
      body: ui.stack.column([
        ...(manual ? [ui.text(
          t('Remote directory browsing is unavailable on this Host. Enter an existing absolute Host path to add a workspace.'),
          { tone: 'warning', overflow: 'wrap' },
        )] : []),
        ...(facts.error === '' ? [] : [ui.text(facts.error, { tone: 'danger', overflow: 'wrap' })]),
        ui.form({
          id: formId,
          enterSubmits: actionId,
          autofocus: true,
          fields: [{
            kind: 'input',
            id: 'path',
            label: manual ? t('Workspace directory path') : t('Host directory path'),
            placeholder: '/path/to/workspace',
            value: facts.draftPath,
            maxLength: 1024,
          }],
        }),
        ui.actions({
          id: manual ? 'dir-manual-actions' : 'dir-path-actions',
          items: [{
            id: actionId,
            label: manual ? t('Create workspace') : t('Open folder'),
            hintLabel: manual ? t('create') : t('open'),
            hidden: true,
            disabled: facts.busy,
            read: [{ pagePath: [], formId }],
          }],
        }),
      ]),
    })
  }

  const entries = visibleDirectoryEntries(listing, facts.showHidden)
  const items: MayflyListItem[] = [
    ...(parentCrumb === undefined || listing === undefined ? [] : [{
      id: DIRECTORY_PARENT_ID,
      label: '..',
      detail: shortenHostDirectory(parentCrumb.path, listing.home),
      searchText: `.. ${parentCrumb.name} ${parentCrumb.path}`,
    }]),
    ...entries.map((entry): MayflyListItem => ({
      id: entry.id,
      label: `${entry.name}/`,
      ...(entry.hidden ? { badge: t('hidden') } : {}),
      searchText: `${entry.name} ${entry.path}`,
    })),
  ]

  return panel({
    title: t('Select workspace folder'),
    ...(listing === undefined ? {} : { subtitle: shortenHostDirectory(listing.path, listing.home) }),
    escapeLabel: 'back',
    body: ui.stack.column([
      ...(listing === undefined ? [] : [ui.fields([
        { label: t('Current folder'), value: [{ text: listing.path }] },
        { label: t('Breadcrumb'), value: [{ text: formatDirectoryCrumbs(listing), tone: 'muted' }] },
      ])]),
      ...(facts.error === '' ? [] : [ui.text(facts.error, { tone: 'danger', overflow: 'wrap' })]),
      ...(facts.loading ? [ui.loader({ message: t('Loading directories…') })] : []),
      ...(listing?.truncated === true ? [ui.text(
        t('Showing the first {count} directories; press / to filter or g to jump to a path.', { count: listing.entries.length }),
        { tone: 'warning', overflow: 'wrap' },
      )] : []),
      ui.list({
        id: 'directories',
        role: 'browse',
        filterable: true,
        filterMode: 'slash',
        selectedIds: [],
        autofocus: true,
        acceptVerb: 'open',
        ...(facts.focusItem === undefined ? {} : { focusItem: facts.focusItem }),
        items,
        empty: ui.empty({
          title: t(facts.loading ? 'Loading directories…' : 'No subdirectories'),
          ...(facts.loading ? {} : { description: t('Press s to select this folder or n to create a subfolder.') }),
        }),
      }),
      ui.actions({
        id: 'directory-picker-actions',
        items: [
          {
            id: 'dir-select',
            label: t('Select current folder'),
            hintLabel: t('select folder'),
            key: 's',
            hidden: true,
            disabled: facts.busy || facts.loading || listing === undefined,
            ...(listing === undefined ? { disabledReason: t('Wait for directory listing') } : {}),
          },
          {
            id: 'dir-new-folder',
            label: t('New folder'),
            hintLabel: t('new folder'),
            key: 'n',
            hidden: true,
            disabled: facts.busy || facts.loading || listing === undefined,
            ...(listing === undefined ? { disabledReason: t('Wait for directory listing') } : {}),
          },
          {
            id: 'dir-go-path',
            label: t('Go to folder'),
            hintLabel: t('go to path'),
            key: 'g',
            hidden: true,
            disabled: facts.busy,
          },
          {
            id: 'dir-toggle-hidden',
            label: facts.showHidden ? t('Hide hidden folders') : t('Show hidden folders'),
            hintLabel: facts.showHidden ? t('hide hidden') : t('show hidden'),
            key: 'h',
            hidden: true,
            disabled: facts.busy || listing === undefined,
          },
          {
            id: 'dir-refresh',
            label: t('Refresh'),
            hintLabel: t('refresh'),
            semantic: 'refresh',
            hidden: true,
            disabled: facts.busy || facts.loading,
          },
        ],
      }),
    ]),
  })
}
