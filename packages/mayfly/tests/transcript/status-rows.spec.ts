/**
 * The footer: one status row on the footer node slot. Covers the order of its entries (priority, then id), what it leaves out
 * (an entry with nothing to show), the heavy line under the entered item, the publication that happens only when an entry, an item
 * of the views lane, or the entered state changes, the lease released with the Fiber, and the narrower forms a status node sheds to
 * (`shedNode`).
 * @module transcript-status-rows
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { ui, type MayflyStatusEntry, type MayflyStatusRegistry, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { MayflyStatusService } from '../../../ui/src/provider.ts'
import { buildStatusFooter, mountStatusFooter } from '../../src/transcript/status-rows.ts'
import { shedNode, SHED } from '../../src/transcript/status-shed.ts'
import { buildCwdStatusNode } from '../../src/transcript/status-cwd-model.ts'
import { fakeMayflyComponents } from './helpers.ts'
import { footerRows } from './footer-fakes.ts'
import { COLORS } from './status-fakes.ts'

const ANSI = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|.)/gu
const components = fakeMayflyComponents()
const entry = (id: string, text: string | null, extra: { readonly priority?: number, readonly band?: 'left' | 'center' | 'right' } = {}): MayflyStatusEntry => ({
  id, definition: { id, ...extra }, node: text === null ? null : { kind: 'text', content: text }, revision: 1,
})
const rows = (entries: readonly MayflyStatusEntry[], width = 60, state: { readonly active?: string, readonly viewChip?: string, readonly compact?: boolean } = {}): string[] =>
  footerRows(entries, width, components, COLORS, state).map(row => row.replace(ANSI, '').replace(/^ /u, '').trimEnd())  // the surface's one column of padding at the left

describe('buildStatusFooter', () => {
  it('has no footer when no entry has anything to show', () => {
    expect(buildStatusFooter([], {})).toBeNull()
    expect(buildStatusFooter([entry('a', null)], {})).toBeNull()
  })

  it('orders the entries by priority, then by id, and leaves out the ones with nothing to show', () => {
    expect(rows([entry('z', 'last', { priority: 10 }), entry('b', 'tie-b', { priority: 5 }), entry('a', 'tie-a', { priority: 5 }), entry('mid', null, { priority: 7 }), entry('first', 'first', { priority: 0 })]))
      .toEqual(['first  tie-a  tie-b  last'])
    // No priority means priority zero, ahead of the ranked ones.
    expect(rows([entry('ranked', 'ranked', { priority: 1 }), entry('plain', 'plain')])).toEqual(['plain  ranked'])
    expect(rows([entry('b', 'beta'), entry('a', 'alpha')])).toEqual(['alpha  beta'])
  })

  it('puts an entry in its band: the left cluster first, the right one at the edge', () => {
    expect(rows([entry('model', 'model', { priority: 0 }), entry('ctx', 'ctx 18%', { priority: 6, band: 'right' })], 30)).toEqual([`model${' '.repeat(30 - 2 - 'model'.length - 'ctx 18%'.length)}ctx 18%`])
  })

  it('keeps a truncated rich-text item beside the others: a cut row declares its own width, not the probe\'s', () => {
    const cut = { id: 'views/gallery', definition: { id: 'views/gallery', priority: 100 }, node: { kind: 'rich-text', overflow: 'truncate', spans: [{ text: '● ', tone: 'accent' }, { text: 'gallery 2 runs' }] }, revision: 1 } as unknown as MayflyStatusEntry
    expect(rows([entry('model', 'model', { priority: 0 }), cut], 60)).toEqual(['model', '● gallery 2 runs'])
    expect(rows([cut, entry('views/jobs', '● jobs 1', { priority: 12 })], 60)).toEqual(['● jobs 1  ● gallery 2 runs'])
  })

  it('draws a heavy line on the row below the views row, under the entered item only, and anchors the view chip on the right without shifting left views', () => {
    const entries = [entry('model', 'model', { priority: 0 }), entry('views/jobs', '● jobs 2', { priority: 12 }), entry('views/goal', '● goal 2/8', { priority: 13 })]
    const unentered = rows(entries, 60)
    expect(unentered).toEqual(['model', '● jobs 2  ● goal 2/8'])
    const enteredJobs = rows(entries, 60, { active: 'views/jobs', viewChip: 'view' })
    expect(enteredJobs).toHaveLength(3)
    expect(enteredJobs[0]).toBe('model')
    expect(enteredJobs[1]!.startsWith('● jobs 2  ● goal 2/8')).toBe(true)
    expect(enteredJobs[1]!.endsWith(' view')).toBe(true)
    expect(enteredJobs[2]).toBe('━'.repeat('● jobs 2'.length))
    expect(rows(entries, 60, { active: 'views/goal' })[2]).toBe(`${' '.repeat('● jobs 2  '.length)}${'━'.repeat('● goal 2/8'.length)}`)
    expect(rows(entries, 60, { active: 'views/missing' })).toHaveLength(2)
  })

  it('collapses unentered env + views into one views-first row under compact mode, and expands back to two rows when entered', () => {
    const entries: MayflyStatusEntry[] = [
      { id: 'model', definition: { id: 'model', priority: 0, overflow: 'truncate' }, node: { kind: 'text', content: 'model' }, revision: 1 },
      { id: 'ctx', definition: { id: 'ctx', priority: 6, band: 'right', overflow: 'hide' }, node: { kind: 'text', content: 'ctx 40%' }, revision: 1 },
      { id: 'views/agents', definition: { id: 'views/agents', priority: 11, overflow: 'truncate' }, node: { kind: 'text', content: '● agents 1/2' }, revision: 1 },
    ]
    const compactIdle = rows(entries, 60, { compact: true })
    expect(compactIdle).toHaveLength(1)
    expect(compactIdle[0]!.startsWith('● agents 1/2  model')).toBe(true)
    expect(compactIdle[0]!.endsWith('ctx 40%')).toBe(true)
    const compactEntered = rows(entries, 60, { compact: true, active: 'views/agents', viewChip: 'view' })
    expect(compactEntered).toHaveLength(3)
    expect(compactEntered[0]!.startsWith('model')).toBe(true)
    expect(compactEntered[1]!.startsWith('● agents 1/2')).toBe(true)
    expect(compactEntered[2]).toBe('━'.repeat('● agents 1/2'.length))
    // Empty viewChip omits the right-band chip; view-only rows render as a single row.
    expect(rows([entries[2]!], 60, { active: 'views/agents', viewChip: '' })).toHaveLength(2)
    expect(rows([entry('plain-env', 'env'), entry('views/plain', '● view')], 60, { compact: true })).toEqual(['● view  env'])
  })

  it('is one surface with no chrome, padded one column', () => {
    expect(buildStatusFooter([entry('a', 'a')], {})).toMatchObject({ kind: 'surface', chrome: 'none', padding: 1 })
  })
})

describe('shedNode', () => {
  it('gives up the directory last, so the views in the row always fit', () => {
    const deep = buildCwdStatusNode('~/work/mayfly') as unknown as { readonly narrower: readonly unknown[] }
    expect(deep.narrower).toEqual([{ rank: SHED.cwd, node: { kind: 'text', content: 'mayfly', tone: 'muted' } }, { rank: SHED.directory, node: null }])
    const flat = buildCwdStatusNode('mayfly') as unknown as { readonly narrower: readonly unknown[] }
    expect(flat.narrower).toEqual([{ rank: SHED.directory, node: null }])
    expect(buildCwdStatusNode('')).toBeNull()
  })

  it('is the node itself when it has no narrower form, and a shed node with its forms when it has', () => {
    const full = ui.richText([{ text: 'cwd' }])
    expect(shedNode(full, [])).toBe(full)
    const forms = [{ rank: SHED.cwd, node: ui.richText([{ text: 'c' }]) }]
    expect(shedNode(full, forms)).toEqual({ kind: 'shed', node: full, narrower: forms })
  })

  it('ranks what the row gives up in the order the owner chose', () => {
    expect(SHED).toEqual({ provider: 10, effort: 20, cache: 30, git: 40, cwd: 50, bar: 55, directory: 60, context: 70, model: 80 })
    const ranks = Object.values(SHED)
    expect([...ranks].sort((a, b) => a - b)).toEqual(ranks)
  })
})

describe('mountStatusFooter', () => {
  /** A screen with the footer slot and the views lane's read-only window, driven by hand. */
  function screen() {
    const published: (MayflyUiNode | null)[] = []
    let disposed = false
    const lane = { items: [] as MayflyStatusEntry[], isEntered: false, active: undefined as string | undefined, listeners: new Set<() => void>() }
    const windowOnLane = {
      statusEntries: () => lane.items,
      get isEntered() { return lane.isEntered },
      get active() { return lane.active },
      subscribe(listener: () => void) { lane.listeners.add(listener); return () => { lane.listeners.delete(listener) } },
    }
    const slot = { id: 'status.footer', set: (node: MayflyUiNode | null) => { published.push(node) }, dispose: () => { disposed = true } }
    const mountNodeSlot = vi.fn(() => slot)
    const change = (): void => { for (const listener of [...lane.listeners]) listener() }
    return { published, lane, change, mountNodeSlot, views: windowOnLane, isDisposed: () => disposed, screen: { mountNodeSlot, views: windowOnLane } as never }
  }

  async function mount() {
    const ctx = new Context()
    const status = new MayflyStatusService(ctx)
    const fake = screen()
    const fiber = await ctx.plugin({ name: 'footer-owner', apply: (owner: Context) => { mountStatusFooter(owner, fake.screen) } })
    return { ctx, status, fake, fiber }
  }

  it('leases the footer slot and publishes the row, then again only when something it shows changed', async () => {
    const { status, fake, fiber } = await mount()
    expect(fake.mountNodeSlot).toHaveBeenCalledWith('status.footer', { region: 'footer' })
    // Nothing registered: nothing to show.
    expect(fake.published).toEqual([null])
    const model = status.register({ id: 'model', priority: 0 }, { kind: 'text', content: 'model' })
    expect(fake.published).toHaveLength(2)
    expect(rows(status.list())).toEqual(['model'])
    // The same node at the same revision is not a change.
    fake.change()
    expect(fake.published).toHaveLength(2)
    model.set({ kind: 'text', content: 'other model' })
    expect(fake.published).toHaveLength(3)
    // An item of the lane joins the row, and the entered state moves the heavy line.
    fake.lane.items = [entry('views/jobs', '● jobs 1', { priority: 12 })]
    fake.change()
    expect(fake.published).toHaveLength(4)
    fake.lane.isEntered = true
    fake.lane.active = 'jobs'
    fake.change()
    expect(fake.published).toHaveLength(5)
    expect(JSON.stringify(fake.published.at(-1))).toContain('"mark":"underline"')
    // An active view that is not entered draws no line.
    fake.lane.isEntered = false
    fake.change()
    expect(JSON.stringify(fake.published.at(-1))).not.toContain('underline')
    await fiber.dispose()
  })

  it('releases the lease and the listeners with its Fiber', async () => {
    const { status, fake, fiber } = await mount()
    await fiber.dispose()
    expect(fake.isDisposed()).toBe(true)
    expect(fake.lane.listeners.size).toBe(0)
    const before = fake.published.length
    status.register({ id: 'late', priority: 0 }, { kind: 'text', content: 'late' })
    fake.change()
    expect(fake.published).toHaveLength(before)
  })

  it('supports a minimal non-Cordis owner and collapses on tight terminal rows', async () => {
    const fake = screen()
    type Listener = Parameters<MayflyStatusRegistry['subscribe']>[0]
    const statusListeners = new Set<Listener>()
    const statusList = [entry('model', 'model', { priority: 0 })]
    let teardown: (() => void) | undefined
    const owner = {
      mayflyStatus: {
        list: () => statusList,
        subscribe: (listener: Listener) => { statusListeners.add(listener); return () => { statusListeners.delete(listener) } },
      },
      effect: (execute: () => () => void) => {
        teardown = execute()
        return async () => { teardown?.() }
      },
    }
    const shortScreen = { ...fake.screen as object, rows: 14 } as never
    const stop = mountStatusFooter(owner, shortScreen)
    fake.lane.items = [entry('views/jobs', '● jobs 1', { priority: 12 })]
    fake.change()
    // Compact unentered footer renders a single row
    expect(JSON.stringify(fake.published.at(-1))).not.toContain('"direction":"column"')
    // Entering a view uses the fallback English 'view' chip and expands to two rows
    fake.lane.isEntered = true
    fake.lane.active = 'jobs'
    fake.change()
    expect(JSON.stringify(fake.published.at(-1))).toContain(' view ')
    await stop()
    expect(statusListeners.size).toBe(0)
  })
})
