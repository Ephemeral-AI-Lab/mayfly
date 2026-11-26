/** Pure presentation, validation, and width-scan coverage for the remote directory picker model. @module */
import { describe, expect, it } from 'vitest'
import type { DirectoryListing } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { interpolateLocaleMessage as t } from '../../src/frontend/locale.ts'
import {
  DIRECTORY_PARENT_ID,
  directoryItemId,
  directoryPickerNode,
  formatDirectoryCrumbs,
  shortenHostDirectory,
  validateDirectoryName,
  visibleDirectoryEntries,
} from '../../src/interaction/directory-picker-model.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { ADVERSARIAL, expectLinesFit, SCAN_WIDTHS } from '../core/width-scan.ts'

const LISTING: DirectoryListing = {
  path: '/home/dev/work',
  home: '/home/dev',
  crumbs: [
    { name: '/', path: '/', hidden: false },
    { name: 'home', path: '/home', hidden: false },
    { name: 'dev', path: '/home/dev', hidden: false },
    { name: 'work', path: '/home/dev/work', hidden: false },
  ],
  entries: [
    { name: '.git', path: '/home/dev/work/.git', hidden: true },
    { name: 'mayfly', path: '/home/dev/work/mayfly', hidden: false },
    { name: 'notes', path: '/home/dev/work/notes', hidden: false },
  ],
  truncated: false,
}

describe('directory-picker-model helpers', () => {
  it('shortens Host paths against both POSIX and Windows homes', () => {
    expect(directoryItemId(3)).toBe('dir:3')
    expect(shortenHostDirectory('/home/dev/work', '')).toBe('/home/dev/work')
    expect(shortenHostDirectory('/home/dev/work', '/')).toBe('/home/dev/work')
    expect(shortenHostDirectory('/home/dev', '/home/dev/')).toBe('~')
    expect(shortenHostDirectory('/home/dev/work/app', '/home/dev')).toBe('~/work/app')
    expect(shortenHostDirectory('/opt/data', '/home/dev')).toBe('/opt/data')
    expect(shortenHostDirectory('C:\\Users\\dev\\work', 'C:\\Users\\dev')).toBe('~/work')
    expect(shortenHostDirectory('D:\\work\\repo', 'C:\\Users\\dev')).toBe('D:/work/repo')
  })

  it('formats breadcrumbs inside and outside the Host home subtree', () => {
    expect(formatDirectoryCrumbs(LISTING)).toBe('~ · work')
    const outside: DirectoryListing = {
      path: '/var/log',
      home: '/home/dev',
      crumbs: [
        { name: '/', path: '/', hidden: false },
        { name: 'var', path: '/var', hidden: false },
        { name: 'log', path: '/var/log', hidden: false },
      ],
      entries: [],
      truncated: false,
    }
    expect(formatDirectoryCrumbs(outside)).toBe('/ · var · log')
  })

  it('filters hidden entries unless showHidden is enabled and validates folder names', () => {
    expect(visibleDirectoryEntries(undefined, false)).toEqual([])
    expect(visibleDirectoryEntries(LISTING, false).map(entry => entry.name)).toEqual(['mayfly', 'notes'])
    expect(visibleDirectoryEntries(LISTING, true).map(entry => entry.name)).toEqual(['.git', 'mayfly', 'notes'])

    expect(validateDirectoryName('   ', t)).toBe('Enter a folder name')
    expect(validateDirectoryName('.', t)).toBe('Folder name cannot be "." or ".."')
    expect(validateDirectoryName(' .. ', t)).toBe('Folder name cannot be "." or ".."')
    expect(validateDirectoryName('nested/dir', t)).toBe('Folder name cannot contain path separators')
    expect(validateDirectoryName('nested\\dir', t)).toBe('Folder name cannot contain path separators')
    expect(validateDirectoryName('feature-repo', t)).toBeUndefined()
  })
})

describe('directoryPickerNode', () => {
  it('renders browse, root-level, truncated, loading, new-folder, go-path, and manual-path modes', () => {
    const browse = JSON.stringify(directoryPickerNode({
      mode: 'browse',
      listing: { ...LISTING, truncated: true },
      loading: false,
      busy: false,
      showHidden: true,
      unavailable: false,
      error: 'Permission denied on sibling',
      draftPath: LISTING.path,
      draftFolderName: '',
      focusItem: { id: 'dir:1', rev: 1 },
    }, t))
    expect(browse).toContain(DIRECTORY_PARENT_ID)
    expect(browse).toContain('.git/')
    expect(browse).toContain('hidden')
    expect(browse).toContain('Showing the first 3 directories')
    expect(browse).toContain('Permission denied on sibling')
    expect(browse).toContain('Hide hidden folders')

    const initialLoading = JSON.stringify(directoryPickerNode({
      mode: 'browse',
      listing: undefined,
      loading: true,
      busy: false,
      showHidden: false,
      unavailable: false,
      error: '',
      draftPath: '',
      draftFolderName: '',
    }, t))
    expect(initialLoading).toContain('Loading directories…')
    expect(initialLoading).toContain('Wait for directory listing')
    expect(initialLoading).not.toContain(DIRECTORY_PARENT_ID)

    const rootEmpty = JSON.stringify(directoryPickerNode({
      mode: 'browse',
      listing: { path: '/', home: '/home/dev', crumbs: [{ name: '/', path: '/', hidden: false }], entries: [], truncated: false },
      loading: false,
      busy: false,
      showHidden: false,
      unavailable: false,
      error: '',
      draftPath: '/',
      draftFolderName: '',
    }, t))
    expect(rootEmpty).not.toContain(DIRECTORY_PARENT_ID)
    expect(rootEmpty).toContain('No subdirectories')

    const createFolderWithoutListing = JSON.stringify(directoryPickerNode({
      mode: 'new-folder',
      listing: undefined,
      loading: false,
      busy: true,
      showHidden: false,
      unavailable: false,
      error: 'Folder exists',
      draftPath: '',
      draftFolderName: 'dup',
    }, t))
    expect(createFolderWithoutListing).toContain('dir-new-folder-form')
    expect(createFolderWithoutListing).toContain('Folder exists')

    const goPath = JSON.stringify(directoryPickerNode({
      mode: 'go-path',
      listing: LISTING,
      loading: false,
      busy: false,
      showHidden: false,
      unavailable: false,
      error: '',
      draftPath: '/home/dev/work',
      draftFolderName: '',
    }, t))
    expect(goPath).toContain('Go to folder')
    expect(goPath).toContain('dir-path-form')

    const manualFallback = JSON.stringify(directoryPickerNode({
      mode: 'manual-path',
      listing: undefined,
      loading: false,
      busy: false,
      showHidden: false,
      unavailable: true,
      error: 'Invalid workspace directory',
      draftPath: '/srv/project',
      draftFolderName: '',
    }, t))
    expect(manualFallback).toContain('Add workspace by path')
    expect(manualFallback).toContain('Remote directory browsing is unavailable on this Host')
    expect(manualFallback).toContain('dir-manual-form')
    expect(manualFallback).toContain('Invalid workspace directory')
  })

  for (const { name, text } of ADVERSARIAL) {
    it(`survives ${name} across every mode and scan width`, () => {
      const advListing: DirectoryListing = {
        path: `/home/dev/${text}`,
        home: '/home/dev',
        crumbs: [
          { name: '/', path: '/', hidden: false },
          { name: 'home', path: '/home', hidden: false },
          { name: 'dev', path: '/home/dev', hidden: false },
          { name: text, path: `/home/dev/${text}`, hidden: false },
        ],
        entries: [{ name: text, path: `/home/dev/${text}/child`, hidden: true }],
        truncated: true,
      }
      for (const mode of ['browse', 'new-folder', 'go-path', 'manual-path'] as const) {
        const node = directoryPickerNode({
          mode,
          listing: advListing,
          loading: false,
          busy: false,
          showHidden: true,
          unavailable: mode === 'manual-path',
          error: text,
          draftPath: text,
          draftFolderName: text,
        }, t)
        for (const width of SCAN_WIDTHS) {
          const surface = createRealSurface(node, width, { components: probeComponents() })
          try { expectLinesFit(`dir-picker-${mode}/${name}`, surface.render(), width) } finally { surface.dispose() }
        }
      }
    })
  }
})
