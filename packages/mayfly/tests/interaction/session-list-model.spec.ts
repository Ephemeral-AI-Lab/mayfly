import { describe, expect, it } from 'vitest'
import type { MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyTranslate } from '../../src/frontend/locale.ts'
import { formatAgo, formatDuration, sessionDetailNode, sessionLabel, sessionListItem, type SessionListFacts } from '../../src/interaction/session-list-model.ts'
import { workspaceManagerItem, workspaceManagerNode, workspaceRenameNode } from '../../src/interaction/session-workspaces-model.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { ADVERSARIAL, expectLinesFit, SCAN_WIDTHS } from '../core/width-scan.ts'
import { withOverrides, type Overrides } from '../fixture-fields.ts'

const t: MayflyTranslate = (key, values) => key.replace(/\{(\w+)\}/g, (_match, name: string) => String(values?.[name]))
const text = (node: MayflyUiNode | ReturnType<typeof sessionListItem>): string => JSON.stringify(node)

const NOW = 1_800_000_000_000
const STATS = { turns: 2, steps: 4, llmMs: 1_000, toolMs: 500, ttftMs: 100, ttftSteps: 1, decodeMs: 900, decodeTokens: 50 }

describe('formatDuration', () => {
  it('formats every scale', () => {
    expect(formatDuration(-5)).toBe('0s')
    expect(formatDuration(45_000)).toBe('45s')
    expect(formatDuration(12 * 60_000)).toBe('12m')
    expect(formatDuration(2 * 3_600_000 + 14 * 60_000)).toBe('2h 14m')
    expect(formatDuration(2 * 3_600_000)).toBe('2h')
    expect(formatDuration(3 * 86_400_000 + 4 * 3_600_000)).toBe('3d 4h')
    expect(formatDuration(3 * 86_400_000)).toBe('3d')
  })
})

describe('formatAgo', () => {
  it('formats every scale', () => {
    expect(formatAgo(30_000, t)).toBe('just now')
    expect(formatAgo(5 * 60_000, t)).toBe('5m ago')
    expect(formatAgo(3 * 3_600_000, t)).toBe('3h ago')
    expect(formatAgo(2 * 86_400_000, t)).toBe('2d ago')
  })
})

describe('sessionLabel', () => {
  const facts = (over: Partial<SessionListFacts> = {}): SessionListFacts => ({
    id: 'session-id-abcdef', lastActiveAt: NOW - 60_000, running: false,
    archived: false, current: false, reminders: false, migrationRequired: false, ...over,
  } as SessionListFacts)
  it('labels titled sessions and falls back to Untitled plus a short id', () => {
    expect(sessionLabel(facts({ title: 'Named' }), t)).toBe('Named')
    expect(sessionLabel(facts(), t)).toBe('Untitled · id-abcde')
    expect(sessionLabel({ ...facts(), id: 'custom-id' }, t)).toBe('Untitled · custom-i')
  })
})

describe('sessionListItem', () => {
  const facts = (over: Overrides<SessionListFacts> = {}): SessionListFacts => withOverrides<SessionListFacts>({
    id: 'session-id-abcdef', title: 'Named', cwd: '/home/dev/repo',
    lastActiveAt: NOW - 3_000_000, running: false, archived: false, current: false,
    reminders: false, migrationRequired: false,
    tokens: { input: 1_500, cacheRead: 0, cacheWrite: 0, output: 500 },
  }, over) as SessionListFacts
  it('leads the detail with tokens, then age and path', () => {
    const item = sessionListItem(facts(), NOW, '/home/dev', t)
    expect(item.label).toBe('Named')
    expect(item.cells?.map(cell => cell.spans.map(span => span.text).join('')).filter(Boolean)).toEqual(['2k tok', '50m ago', '~/repo'])
    expect(item.searchText).toContain('session-id-abcdef')
    expect(item.searchText).toContain('/home/dev/repo')
    expect(item.badge).toBeUndefined()
  })
  it('joins status badges, including migration, and keeps the parent id', () => {
    const item = sessionListItem(facts({ current: true, running: true, archived: true, reminders: true, migrationRequired: true, parentId: 'parent' }), NOW, '/home/dev', t)
    expect(item.badge).toBe('running · migration required · archived · reminders')
    expect(item.current).toBe(true)
    expect(item.parentId).toBe('parent')
  })
  it('omits missing tokens, activity, and an absent path', () => {
    const item = sessionListItem(facts({ lastActiveAt: undefined, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, cwd: undefined, title: undefined }), NOW, '/home/dev', t)
    expect(item.label).toBe('Untitled · id-abcde')
    expect(item.cells?.every(cell => cell.spans.length === 0)).toBe(true)
  })
  it('renders pinned badge, accent star, and unavailableActions only for non-archived pinned rows', () => {
    const pinnedItem = sessionListItem(facts({ pinned: true }), NOW, '/home/dev', t, true, { 'session-move-up': 'Already at the top' })
    expect(pinnedItem.badge).toBe('pinned')
    expect(pinnedItem.labelSpans).toEqual([{ text: '★ ', tone: 'accent' }, { text: 'Named' }])
    expect(pinnedItem.searchText).toContain('pinned')
    expect(pinnedItem.unavailableActions).toEqual({ 'session-move-up': 'Already at the top' })

    const archivedPinned = sessionListItem(facts({ pinned: true, archived: true }), NOW, '/home/dev', t, false, {})
    expect(archivedPinned.badge).toBe('archived')
    expect(archivedPinned.labelSpans).toBeUndefined()
    expect(archivedPinned.unavailableActions).toBeUndefined()
  })
})

describe('sessionDetailNode', () => {
  it('renders every field when the facts are complete', () => {
    const detail = text(sessionDetailNode({
      id: 'session-id-abcdef', title: 'Named', cwd: '/repo',
      lastActiveAt: NOW - 60_000, running: true, archived: true, current: true,
      reminders: false, migrationRequired: false, preset: 'standard', parentId: 'parent-id', origin: 'subagent',
      tokens: { input: 1_500, cacheRead: 100, cacheWrite: 50, output: 500 },
      stats: { ...STATS, llmMs: 61_000, toolMs: 2_000 },
      model: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
    }, NOW, t))
    expect(detail).toContain('Named')
    expect(detail).toContain('session-id-abcdef')
    expect(detail).toContain('/repo')
    expect(detail).toContain('running · archived · current')
    expect(detail).toContain('standard')
    expect(detail).toContain('Parent session')
    expect(detail).toContain('parent-id')
    expect(detail).toContain('model 1m · tools 2s')
    expect(detail).toContain('2 turns · 4 steps')
    expect(detail).toContain('cache read 100')
    expect(detail).toContain('deepseek-reasoner (deepseek) · high')
  })
  it('shows migration and pinned in the status and renders placeholders for sparse facts', () => {
    const detail = text(sessionDetailNode({
      id: 'bare', lastActiveAt: NOW, running: false, archived: false, current: false, pinned: true,
      reminders: false, migrationRequired: true, parentId: 'fork-parent',
    }, NOW, t))
    expect(detail).toContain('inactive · pinned · migration required')
    expect(detail).toContain('Untitled')
    expect(detail).toContain('Forked from')
    expect(detail).not.toContain('Parent session')
    expect(detail.match(/—/g)?.length).toBe(5)
    expect(detail).not.toContain('Preset')
    expect(text(sessionDetailNode({ id: 'model-only', running: false, archived: false, current: false, reminders: false, migrationRequired: false, model: { model: 'chat', provider: 'deepseek' } }, NOW, t))).toContain('chat (deepseek)')
  })
})

describe('workspaceManagerNode and workspaceRenameNode', () => {
  it('builds workspace rows, reorder bounds, delete confirmation, rename form, and survives width scans', () => {
    const single = workspaceManagerItem({ workspaceId: 'w1', title: 'Alpha', path: '/home/dev/alpha', count: 1, current: true }, 0, 1, '/home/dev', t)
    expect(single.current).toBe(true)
    expect(single.unavailableActions).toEqual({
      'workspace-move-up': 'Already at the top',
      'workspace-move-down': 'Already at the bottom',
    })
    expect(JSON.stringify(single.cells)).toContain('1 session')
    expect(JSON.stringify(single.cells)).toContain('~/alpha')

    const middle = workspaceManagerItem({ workspaceId: 'w2', title: 'Beta', path: '/home/dev/beta', count: 3, current: false }, 1, 3, '/home/dev', t)
    expect(middle.unavailableActions).toBeUndefined()
    expect(JSON.stringify(middle.cells)).toContain('3 sessions')

    const populated = workspaceManagerNode({
      items: [
        { workspaceId: 'w1', title: 'Alpha', path: '/home/dev/alpha', count: 1, current: true },
        { workspaceId: 'w2', title: 'Beta', path: '/home/dev/beta', count: 3, current: false },
      ],
      home: '/home/dev',
      busy: false,
      loading: true,
      message: 'Catalog warning',
      focusItem: { id: 'w2', rev: 2 },
    }, t)
    expect(text(populated)).toContain('Removes this workspace from the list')
    expect(text(populated)).toContain('Loading workspaces…')
    expect(text(populated)).toContain('Catalog warning')

    const empty = workspaceManagerNode({
      items: [],
      home: '/home/dev',
      busy: false,
      loading: false,
      message: '',
    }, t)
    expect(text(empty)).toContain('No workspaces registered')
    expect(text(empty)).toContain('Press n to add a workspace folder.')

    for (const { name, text: adv } of ADVERSARIAL) {
      const manager = workspaceManagerNode({
        items: [{ workspaceId: 'adv', title: adv, path: `/home/dev/${adv}`, count: 2, current: true }],
        home: '/home/dev',
        busy: false,
        loading: false,
        message: adv,
      }, t)
      const rename = workspaceRenameNode({
        workspaceId: 'adv',
        currentTitle: adv,
        path: `/home/dev/${adv}`,
        home: '/home/dev',
        busy: false,
        error: adv,
      }, t)
      for (const width of SCAN_WIDTHS) {
        for (const [label, node] of [['manager', manager], ['rename', rename]] as const) {
          const surface = createRealSurface(node, width, { components: probeComponents() })
          try { expectLinesFit(`${label}/${name}`, surface.render(), width) } finally { surface.dispose() }
        }
      }
    }
  })
})
