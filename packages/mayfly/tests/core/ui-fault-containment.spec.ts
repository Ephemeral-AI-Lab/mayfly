/**
 * A failure while a surface takes focus, handles a key, reads or restores its focus, or lays itself out stays in that
 * surface: the next frame shows it, nothing escapes into the terminal's input callback, and the surface recovers once
 * the cause is gone.
 * @module @ephemeral-ai/mayfly/tests/core/ui-fault-containment
 */
import { getLayoutNode } from '@earendil-works/pi-tui/dist/layout-node.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ui, type MayflyUiNode } from '../../../ui/src/index.ts'
import type { MayflyFocusable } from '../../src/core/types.ts'
import { MayflyUiSurfaceRuntime, compileMayflyUiSurfaceNode } from '../../src/core/ui-compiler.ts'
import { UiSurfaceModel } from '../../src/core/ui-interaction-surface.ts'
import { PROBE_PALETTE, probeComponents } from '../design/probe.ts'

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const list = (): MayflyUiNode => ui.list({ id: 'rows', role: 'browse', selectedIds: [], items: ['a', 'b', 'c'].map(id => ({ id, label: id.toUpperCase() })) })

type Restorable = MayflyFocusable & { restoreFocusIdentity(identity: { readonly pagePath: readonly never[], readonly controlId: string }): boolean, captureFocusIdentity(): unknown }

function open() {
  const model = new UiSurfaceModel('fault', {
    scope: { kind: 'app', targetId: 'fault' }, source: [], revision: 1, update: { reason: 'data' }, node: list() as never,
    events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
    definition: {},
  } as never)
  const runtime = new MayflyUiSurfaceRuntime(model)
  const result = compileMayflyUiSurfaceNode(model.node!, {
    components: probeComponents(), colors: PROBE_PALETTE, getViewport: () => ({ columns: 80, rows: 20 }), screenMode: 'alternate',
    emit: () => {}, contextHints: { enabled: true }, surfaceRuntime: runtime,
  })
  if (!result.ok) throw new Error(result.message)
  const surface = result.value.focusTarget as Restorable
  cleanups.push(() => { runtime.dispose(); model.dispose() })
  const frame = (): string => result.value.component.render(80).join('\n')
  const layout = () => getLayoutNode(result.value.component) as unknown as { entries: { component: { render(width: number): string[] } }[] }
  /** Every later walk of the controls fails, whatever the walk remembers. */
  const breakControls = () => {
    const broken = vi.spyOn(MayflyUiSurfaceRuntime.prototype as unknown as { walkControlsCached(): unknown }, 'walkControlsCached').mockImplementation(() => { throw new Error('boom') })
    return broken
  }
  const invalidate = () => { result.value.component.invalidate() }
  return { surface, frame, layout, breakControls, invalidate }
}

describe('a surface contains focus and input failures', () => {
  it('shows a failed focus on the next frame and recovers on the one after', () => {
    const view = open()
    const broken = view.breakControls()
    expect(() => { view.surface.focused = true }).not.toThrow()
    expect(view.frame()).toContain('boom')
    broken.mockRestore()
    view.invalidate()
    expect(view.frame()).toContain('A')
    expect(view.frame()).not.toContain('boom')
  })

  it('shows a failed key on the next frame instead of throwing it into the terminal', () => {
    const view = open()
    view.surface.focused = true
    view.frame()
    const broken = view.breakControls()
    expect(() => { view.surface.handleInput?.('\x1b[B') }).not.toThrow()
    expect(view.frame()).toContain('boom')
    broken.mockRestore()
    view.surface.handleInput?.('\x1b[B')
    expect(view.frame()).toContain('B')
  })

  it('turns a post-paint focus walk failure into one recoverable error frame', () => {
    const view = open()
    view.surface.focused = true
    view.frame()
    const broken = view.breakControls()
    expect(view.frame()).toContain('A')
    broken.mockRestore()
    expect(view.frame()).toContain('boom')
    view.invalidate()
    expect(view.frame()).toContain('A')
  })

  it('answers no focus identity and no restore when reading the controls fails', () => {
    const view = open()
    view.surface.focused = true
    const identity = view.surface.captureFocusIdentity() as { pagePath: never[], controlId: string }
    expect(identity.controlId).toBe('rows')
    view.breakControls()
    expect(view.surface.captureFocusIdentity()).toBeUndefined()
    expect(view.surface.restoreFocusIdentity(identity)).toBe(false)
  })

  it('lays a failing surface out as its failure rows', () => {
    const view = open()
    view.surface.focused = true
    view.breakControls()
    const rows = view.layout().entries.flatMap(entry => entry.component.render(80)).join('\n')
    expect(rows).toContain('boom')
  })
})
