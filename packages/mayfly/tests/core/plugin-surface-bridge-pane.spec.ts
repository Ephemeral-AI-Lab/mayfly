/** Direct pane registry renderer lifecycle and event tests.
 * @module @ephemeral-ai/mayfly/core/tests/surface-renderer-pane
 */

import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { Context } from '@deepseek-ai/cordis'
import { getLayoutNode } from '@earendil-works/pi-tui/dist/layout-node.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as applyApi } from '../../../ui/src/provider.ts'
import type {
  MayflyPaneDefinition,
  MayflyPaneRegistration,
  MayflyUiEventContext,
  MayflyUiNode,
} from '../../../ui/src/contracts.ts'
import { ui } from '../../../ui/src/index.ts'
import * as frontend from '../../src/frontend/index.ts'
import { mountMayflySurfaceRenderer } from '../../src/core/surface-renderer.ts'
import type { MayflyContextHints } from '../../src/core/context-hint-locale.ts'
import { MayflyScreenService } from '../../src/core/screen.ts'
import { untranslated } from '../../src/frontend/locale.ts'
import { renderSurfaceLane, SurfaceManager, type SurfaceLaneEntry, type SurfaceLayout } from '../../src/core/surface-manager.ts'
import type { MayflyComponent, MayflyComponents, MayflyFocusable, MayflyKeyAction } from '../../src/core/types.ts'
import type { MayflyTerminalRuntime } from '../../src/core/terminal.ts'
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../src/core/width.ts'
import { createWorkCounters, type MayflyWorkCounters } from '../../src/core/ui-work-counters.ts'
import { createFakeEditor } from './fake-editor.ts'
import { flush, plainColors, plainText } from '../helpers.ts'

const colors = plainColors()
const components = { visibleWidth, wrapText: wrapTextWithAnsi, truncateToWidth, createEditor: createFakeEditor } as MayflyComponents
const placements = ['header', 'left', 'right', 'bottom'] as const

class Scope {
  private readonly cleanups: Array<() => void> = []

  effect(callback: () => void | (() => void)): () => void {
    const cleanup = callback()
    if (typeof cleanup !== 'function') return () => {}
    let live = true
    const dispose = (): void => {
      if (!live) return
      live = false
      cleanup()
    }
    this.cleanups.push(dispose)
    return dispose
  }

  dispose(): void {
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup()
  }
}

class KeymapHarness {
  readonly actions = new Map<string, MayflyKeyAction>()

  register(actions: MayflyKeyAction[]): () => void {
    for (const action of actions) this.actions.set(action.id, action)
    return () => { for (const action of actions) this.actions.delete(action.id) }
  }

  invoke(id: string): void {
    const handler = this.actions.get(id)?.handler
    if (handler === undefined) throw new Error(`missing key handler: ${id}`)
    handler()
  }
}

interface RuntimeHarness {
  readonly runtime: MayflyTerminalRuntime
  readonly surfaces: SurfaceManager
  readonly editor: MayflyFocusable
  readonly focused: () => MayflyComponent | null
  setCapturing(value: boolean): void
  resize(columns: number, rows: number): void
}

function createRuntime(mode: 'main' | 'alternate' = 'alternate', initialColumns = 120, initialRows = 20): RuntimeHarness {
  const editor: MayflyFocusable = { focused: true, render: () => ['editor'], invalidate: () => {} }
  let focused: MayflyComponent | null = editor
  let columns = initialColumns
  let rows = initialRows
  let capturing = false
  const assignFocus = (component: MayflyComponent | null): void => {
    if (focused !== null && 'focused' in focused) (focused as MayflyFocusable).focused = false
    focused = component
    if (component !== null && 'focused' in component) (component as MayflyFocusable).focused = true
  }
  const surfaces = new SurfaceManager({
    onSurfaceFocusTransition: (previous, next) => {
      if (focused === previous) assignFocus(next ?? editor)
    },
  })
  const layout = (): SurfaceLayout => mode === 'main'
    ? surfaces.linearLayout(columns, rows)
    : surfaces.layout(columns, rows)
  const runtime = {
    mode,
    get columns() { return columns },
    get rows() { return rows },
    background: undefined,
    kittyKeyboard: false,
    tui: {},
    surfaces,
    surfaceViewport(id: string) {
      const current = layout()
      const lane = placements.map(placement => current[placement])
        .find(candidate => candidate?.entries.some(entry => entry.id === id))
      const paneColumns = lane?.placement === 'left' || lane?.placement === 'right'
        ? lane.width ?? columns
        : columns
      return { columns: Math.max(1, paneColumns), rows: Math.max(1, rows) }
    },
    releaseSurfaceFocus(id: string) {
      if (surfaces.focusedId !== undefined && surfaces.focusedId !== id) return
      surfaces.setFocused(undefined)
      assignFocus(editor)
    },
    hasCapturingOverlay: () => capturing,
    setFocus(component: MayflyComponent | null) {
      surfaces.setFocusedComponent(component)
      assignFocus(component)
    },
    showOverlay() { throw new Error('pane test opened an overlay') },
    contentTail: () => undefined,
    setContentScrollbarColors() {},
    addChild() {},
    addBottomChild() {},
    requestRender() {},
  } as unknown as MayflyTerminalRuntime
  return {
    runtime,
    surfaces,
    editor,
    focused: () => focused,
    setCapturing: value => { capturing = value },
    resize: (nextColumns, nextRows) => { columns = nextColumns; rows = nextRows },
  }
}

interface Fixture {
  readonly root: Context
  readonly runtime: RuntimeHarness
  readonly owner: Scope
  readonly keymap: KeymapHarness
  mount(): Scope
  register(contribution: TestPaneContribution): TestPaneRegistration
  dispose(): Promise<void>
}

type TestPaneContribution = Omit<MayflyPaneDefinition, 'placement' | 'onEvent'> & {
  readonly placement?: MayflyPaneDefinition['placement']
  readonly render: () => MayflyUiNode | null
  readonly onEvent?: MayflyPaneDefinition['onEvent']
}
type TestPaneRegistration = MayflyPaneRegistration & { refresh(): void, setHidden(hidden: boolean): void }

async function fixture(runtime = createRuntime(), compilerComponents: MayflyComponents = components, contextHints?: MayflyContextHints, counters?: MayflyWorkCounters): Promise<Fixture> {
  const root = new Context()
  await root.plugin({ name: 'test-mayfly-ui-provider', apply: applyApi })
  await root.plugin(frontend)
  await root.plugin(MayflyScreenService, runtime.runtime)
  const keymap = new KeymapHarness()
  const owners: Scope[] = []
  const mount = (): Scope => {
    const owner = new Scope()
    Object.assign(owner, {
      mayflyPanes: root.mayflyPanes,
      mayflyOverlays: root.mayflyOverlays,
      mayflyUiInteraction: root.mayflyUiInteraction,
      mayflyScreen: root.mayflyScreen,
      mayflyComponents: compilerComponents,
      mayflyTheme: { colors },
      mayflyKeymap: keymap,
      emit: () => {},
    })
    mountMayflySurfaceRenderer(owner as never, runtime.runtime, contextHints, root.get('mayflyUiImages'), counters)
    owners.push(owner)
    return owner
  }
  const owner = mount()
  return {
    root,
    runtime,
    owner,
    keymap,
    mount,
    register: contribution => {
      const { render, onEvent, ...definition } = contribution
      const handle = root.mayflyPanes.register({
        placement: 'bottom',
        ...definition,
        ...(onEvent === undefined ? {} : { onEvent }),
      }, render())
      return Object.assign(handle, {
        refresh: () => handle.set(render()),
        setHidden: (hidden: boolean) => handle.set(hidden ? null : render()),
      })
    },
    async dispose() {
      for (const mounted of owners.splice(0).reverse()) mounted.dispose()
      await root.fiber.dispose()
    },
  }
}


function entries(surfaces: SurfaceManager, columns = 120, rows = 20): SurfaceLaneEntry[] {
  const layout = surfaces.linearLayout(columns, rows)
  return placements.flatMap(placement => layout[placement]?.entries ?? [])
}

function entry(surfaces: SurfaceManager, id: string): SurfaceLaneEntry {
  const found = entries(surfaces).find(candidate => candidate.id === id)
  if (found === undefined) throw new Error(`missing surface: ${id}`)
  return found
}

function deferred<T>(): { readonly promise: Promise<T>, resolve(value?: T): void, reject(error: unknown): void } {
  const result = Promise.withResolvers<T>()
  return { promise: result.promise, resolve: result.resolve as (value?: T) => void, reject: result.reject }
}

afterEach(() => { vi.useRealTimers() })

describe('direct pane surface renderer', () => {
  it('routes pane actions through the live model and contains a visible deferred failure', async () => {
    const f = await fixture(createRuntime(), components, { translate: key => `translated:${key}`, revision: () => 0 })
    try {
      const action = vi.fn(() => ({ kind: 'completed' as const }))
      const handle = f.register({ id: 'event-pane', render: () => ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }), onEvent: { action } })
      await flush(8)
      let target = entry(f.runtime.surfaces, 'event-pane').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('\r')
      await flush(8)
      expect(action).toHaveBeenCalledOnce()
      expect(entry(f.runtime.surfaces, 'event-pane').component.render(80).join('\n'))
        .toContain('translated:run')
      handle.set(ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run again' }] }))
      await flush(8)
      target = entry(f.runtime.surfaces, 'event-pane').focusTarget!
      target.handleInput?.('\r')
      await flush(8)
      expect(action).toHaveBeenCalledTimes(2)

      f.register({
        id: 'invalid-deferred',
        render: () => ({ kind: 'stack', direction: 'column', children: [{ when: { minWidth: 1 }, node: { kind: 'unknown' } }] }) as never,
      })
      await flush(8)
      expect(entry(f.runtime.surfaces, 'invalid-deferred').component.render(80).join(' ')).toContain('unknown Mayfly UI kind')
    } finally {
      await f.dispose()
    }
  })

  it('repaints a translated filter count when the hint revision moves, without a publish', async () => {
    let revision = 0
    const f = await fixture(createRuntime(), components, {
      translate: (key, values) => revision === 0 ? untranslated(key, values) : `[zh] ${untranslated(key, values)}`,
      revision: () => revision,
    })
    try {
      f.register({ id: 'people', render: () => ui.list({ id: 'roster', role: 'browse', filterable: true, selectedIds: [], items: [{ id: 'lead', label: 'Lead' }, { id: 'reviewer', label: 'Reviewer' }] }) })
      await flush()
      f.root.mayflyUiInteraction.get('pane', 'people')!.updateChoice({ pagePath: [], controlId: 'roster' }, { kind: 'query', query: 'Lead' })
      await flush()
      const english = entry(f.runtime.surfaces, 'people').component.render(60).join('\n')
      expect(english).toContain('1 match')
      revision += 1
      expect(entry(f.runtime.surfaces, 'people').component.render(60).join('\n')).toContain('[zh] 1 match')
    } finally {
      await f.dispose()
    }
  })

  it('paints a pane\'s image node as its alt until the host tree\'s loader has the bytes, and repaints when they arrive', async () => {
    const drawn = { ...components, imageProtocol: () => true, createImage: () => ({ render: () => ['<image>'], invalidate: () => {} }) } as MayflyComponents
    const f = await fixture(createRuntime(), drawn)
    try {
      const bytes = deferred<{ data: Uint8Array, mediaType: string } | undefined>()
      const loader = vi.fn(() => bytes.promise)
      const release = f.root.mayflyUiImages.provide(loader)
      f.register({ id: 'photo', render: () => ui.stack.column([ui.text('caption'), ui.image({ attachmentId: 'att-1', alt: '[Image #1 84 KB]' })]) })
      await flush(8)
      const pane = entry(f.runtime.surfaces, 'photo').component
      // R2: the unified loader stands in for the image until its bytes arrive; the alt is the picture's text fallback.
      expect(pane.render(40).join('\n')).toContain('Loading image…')
      expect(loader).toHaveBeenCalledOnce()
      bytes.resolve({ data: new Uint8Array([1]), mediaType: 'image/png' })
      await flush(8)
      const rows = pane.render(40).join('\n')
      expect(rows).toContain('<image>')
      expect(rows).not.toContain('Loading image…')
      release()
    } finally {
      await f.dispose()
    }
  })

  it('contains compiler failures from renderer-owned editor construction', async () => {
    const broken = { ...components, createEditor: () => { throw new Error('editor construction failed') } } as MayflyComponents
    const f = await fixture(createRuntime(), broken)
    try {
      f.register({ id: 'broken-editor', render: () => ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }) })
      await flush(8)
      // The editor is built when the field is first focused or typed into.
      const surface = entry(f.runtime.surfaces, 'broken-editor')
      f.runtime.runtime.setFocus(surface.focusTarget!)
      expect(surface.component.render(80).join(' ')).toContain('Mayfly UI rejected')
    } finally {
      await f.dispose()
    }
  })

  it('replays direct registry state across renderer gaps', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'owned', placement: 'right', render: () => ui.text('owned pane') })
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).toEqual(['owned'])
      f.owner.dispose()
      expect(entries(f.runtime.surfaces)).toEqual([])
      expect(f.root.mayflyPanes.list().map(item => item.id)).toEqual(['owned'])
      f.mount()
      await flush(8)
      expect(entry(f.runtime.surfaces, 'owned').component.render(40)).toEqual(['owned pane'])
    } finally {
      await f.dispose()
    }
  })

  it('frames and wraps panes that arrive together', async () => {
    const f = await fixture(createRuntime('alternate', 40, 20))
    try {
      const queued = 'queued / step: Agent sent a message: Subagent result (read-only; nothing modified). Files read:'
      f.register({ id: 'queued', title: 'Queued messages', render: () => ui.text(queued) })
      f.register({ id: 'todo', title: 'Todo', render: () => ui.text('○ Compose rich stream (mermaid, markdown, tables)') })
      await flush(8)

      const lane = f.runtime.surfaces.layout(40, 20).bottom!
      const rows = renderSurfaceLane(lane, 40)
      expect(rows.some(row => row.includes('Queued messages'))).toBe(true)
      expect(rows.some(row => row.includes('Todo'))).toBe(true)
      expect(rows.some(row => row.includes('read-only; nothing'))).toBe(true)
      expect(rows.every(row => visibleWidth(row) <= 40)).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('keeps an intentionally unframed pane bare across placeholder/live updates', async () => {
    const f = await fixture(createRuntime('alternate', 40, 20))
    try {
      let active = false
      const handle = f.register({
        id: 'activity',
        render: () => active ? ui.text('working') : ui.spacer(),
      })
      await flush(8)
      expect(entry(f.runtime.surfaces, 'activity').component.render(40)).toEqual([''])

      active = true
      handle.refresh()
      await flush(8)
      const rows = entry(f.runtime.surfaces, 'activity').component.render(40)
      expect(rows).toEqual(['working'])
    } finally {
      await f.dispose()
    }
  })

  it('classifies pane tails when deciding the fold-affordance clamp', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'row-stack', render: () => ui.stack.row([ui.text('a')]) })
      f.register({ id: 'gapped-stack', render: () => ui.stack.column([ui.text('a')], { gap: 1 }) })
      f.register({ id: 'empty-stack', render: () => ui.stack.column([]) })
      f.register({ id: 'plain-tail', render: () => ui.stack.column([ui.text('a')]) })
      f.register({ id: 'muted-tail', render: () => ui.stack.column([ui.text('a', { tone: 'muted' })]) })
      f.register({ id: 'conditional-tail', render: () => ui.stack.column([ui.child(ui.text('a', { tone: 'muted' }), { when: { minWidth: 1 } })]) })
      f.register({ id: 'tabbed-tail', render: () => ui.stack.column([ui.child(ui.text('a', { tone: 'muted' }), { tab: { controlId: 'tabs', itemId: 'one' } })]) })
      await flush(8)
      const keepsTail = (id: string): boolean =>
        (entry(f.runtime.surfaces, id).component as MayflyComponent & { overflowKeepsTail: boolean }).overflowKeepsTail
      expect(entries(f.runtime.surfaces).map(item => item.id)).toEqual(expect.arrayContaining([
        'row-stack', 'gapped-stack', 'empty-stack', 'plain-tail', 'muted-tail', 'conditional-tail', 'tabbed-tail',
      ]))
      // A single trailing unconditional muted text row is the fold affordance.
      expect(keepsTail('muted-tail')).toBe(true)
      // Row stacks, gapped stacks, empty stacks, plain tails, and conditional
      // or tab-scoped tails are pane content, not an unconditional affordance.
      for (const id of ['row-stack', 'gapped-stack', 'empty-stack', 'plain-tail', 'conditional-tail', 'tabbed-tail']) {
        expect(keepsTail(id)).toBe(false)
      }
    } finally {
      await f.dispose()
    }
  })

  it('contains null, hostile, and over-wide snapshot output', async () => {
    const f = await fixture()
    try {
      let nullable = false
      const nullableHandle = f.register({ id: 'nullable', render: () => nullable ? null : ui.text('visible') })
      f.register({ id: 'invalid', render: () => ({ kind: 'unknown' }) as never })
      await flush(8)
      const invalid = entry(f.runtime.surfaces, 'invalid').component.render(12)
      expect(invalid.join(' ')).toContain('This surface')
      expect(invalid.every(row => visibleWidth(row) <= 12)).toBe(true)
      const nullableComponent = entry(f.runtime.surfaces, 'nullable').component
      const layout = getLayoutNode(nullableComponent)
      expect(layout !== undefined && 'entries' in layout ? layout.entries.length : 0).toBeGreaterThan(0)
      expect((nullableComponent as MayflyFocusable).focused).toBe(false)
      nullableComponent.invalidate()
      nullable = true
      nullableHandle.refresh()
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).not.toContain('nullable')
      expect(nullableComponent).toMatchObject({ live: false, targetValue: null })
      expect(nullableComponent.render(20)).toEqual([])
      expect(getLayoutNode(nullableComponent)).toMatchObject({ type: 'vstack', entries: [] })
      nullable = false
      nullableHandle.refresh()
      await flush(8)
      expect(entry(f.runtime.surfaces, 'nullable').component.render(20)).toEqual(['visible'])
    } finally {
      await f.dispose()
    }
  })

  it('keeps component identity and drafts across data refreshes, then resets on replace', async () => {
    const f = await fixture()
    try {
      let renders = 0
      const handle = f.register({
        id: 'profile',
        render: () => {
          renders += 1
          return ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: 'A' }] })
        },
      })
      await flush(8)
      const surface = entry(f.runtime.surfaces, 'profile')
      f.runtime.runtime.setFocus(surface.focusTarget!)
      surface.focusTarget!.handleInput?.('\x1b')
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      f.runtime.runtime.setFocus(surface.focusTarget!)
      surface.focusTarget!.handleInput?.('B')
      await flush(8)
      expect(renders).toBe(1)
      expect(entry(f.runtime.surfaces, 'profile').component).toBe(surface.component)
      expect(stripTerminalSequences(surface.component.render(80).join('\n'))).toContain('Name: AB')

      surface.focusTarget!.handleInput?.('C')
      handle.refresh()
      await flush(8)
      expect(stripTerminalSequences(surface.component.render(80).join('\n'))).toContain('Name: ABC')
      expect(entry(f.runtime.surfaces, 'profile').focusTarget).toBe(surface.focusTarget)

      handle.set(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: 'A' }] }), { reason: 'replace' })
      await flush(8)
      const replacement = entry(f.runtime.surfaces, 'profile')
      expect(replacement.component).not.toBe(surface.component)
      expect(stripTerminalSequences(replacement.component.render(80).join('\n'))).toContain('Name: A')
      expect(stripTerminalSequences(replacement.component.render(80).join('\n'))).not.toContain('Name: ABC')
    } finally {
      await f.dispose()
    }
  })

  it('releases pane state while hidden and restores without stealing focus', async () => {
    const f = await fixture()
    try {
      let renders = 0
      const handle = f.register({ id: 'toggle', render: () => { renders += 1; return ui.actions({ id: 'a', items: [{ id: 'go', label: 'Go' }] }) } })
      await flush(8)
      const surface = entry(f.runtime.surfaces, 'toggle')
      f.runtime.runtime.setFocus(surface.focusTarget!)
      handle.setHidden(true)
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).not.toContain('toggle')
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      handle.setHidden(false)
      await flush(8)
      expect(entry(f.runtime.surfaces, 'toggle').component).not.toBe(surface.component)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(renders).toBe(2)
    } finally {
      await f.dispose()
    }
  })

  it('aborts stale field observations while a data refresh preserves the current result', async () => {
    const f = await fixture()
    try {
      const calls: Array<{ context: MayflyUiEventContext, result: ReturnType<typeof deferred<void>> }> = []
      let renders = 0
      const handle = f.register({
        id: 'latest',
        render: () => { renders += 1; return ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }) },
        onEvent: { observe: (_event, context) => {
          const result = deferred<void>()
          calls.push({ context, result })
          return result.promise
        } },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'latest').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('a')
      await flush(8)
      target.handleInput?.('b')
      await flush(8)
      expect(calls).toHaveLength(2)
      expect(calls[0]!.context.signal.aborted).toBe(true)
      calls[0]!.result.resolve()
      calls[1]!.result.resolve()
      await flush(8)
      expect(renders).toBe(1)

      target.handleInput?.('c')
      await flush(8)
      handle.refresh()
      await flush(8)
      expect(calls[2]!.context.signal.aborted).toBe(false)
      calls[2]!.result.resolve()
      await flush(8)
      expect(renders).toBe(2)
    } finally {
      await f.dispose()
    }
  })

  it('accepts an event-owned snapshot without aborting its own handler', async () => {
    const f = await fixture()
    try {
      let handle!: TestPaneRegistration
      let context: MayflyUiEventContext | undefined
      let label = 'Run'
      let pending = deferred<void>()
      handle = f.register({
        id: 'event-owned',
        render: () => ui.actions({ id: 'actions', items: [{ id: 'run', label }] }),
        onEvent: { action: async (_event, nextContext) => {
          context = nextContext
          label = 'Updated'
          await pending.promise
          return {
            kind: 'accepted',
            source: [],
            node: ui.actions({ id: 'actions', items: [{ id: 'run', label }] }),
          }
        } },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'event-owned').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('\r')
      await flush(2)
      expect(context?.signal.aborted).toBe(false)
      pending.resolve()
      await flush(8)
      expect(entry(f.runtime.surfaces, 'event-owned').component.render(80).join('\n')).toContain('Updated')

      pending = deferred<void>()
      entry(f.runtime.surfaces, 'event-owned').focusTarget!.handleInput?.('\r')
      await flush(2)
      handle.set(ui.text('external'), { reason: 'replace' })
      await flush(8)
      expect(context?.signal.aborted).toBe(true)
      pending.resolve()
    } finally {
      await f.dispose()
    }
  })

  it('coalesces a scheduled pane replacement and drops a removed pending frame', async () => {
    const f = await fixture()
    try {
      const handle = f.register({ id: 'scheduled-pane', render: () => ui.text('initial') })
      await flush(8)
      const tasks: VoidFunction[] = []
      const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(task => { tasks.push(task) })

      handle.set(ui.text('second'))
      tasks.shift()!()
      expect(tasks).toHaveLength(1)
      handle.set(ui.text('third'))
      expect(tasks).toHaveLength(2)
      tasks.splice(1, 1)[0]!()
      tasks.shift()!()
      tasks.shift()!()
      expect(entry(f.runtime.surfaces, 'scheduled-pane').component.render(80)).toEqual(['third'])

      handle.set(ui.text('retained-a'))
      tasks.shift()!()
      handle.set(ui.text('retained-b'))
      while (tasks.length > 0) tasks.shift()!()
      expect(entry(f.runtime.surfaces, 'scheduled-pane').component.render(80)).toEqual(['retained-b'])

      handle.set(ui.text('removed'))
      tasks.shift()!()
      handle.dispose()
      while (tasks.length > 0) tasks.shift()!()
      expect(entries(f.runtime.surfaces).map(item => item.id)).not.toContain('scheduled-pane')
      queue.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('keeps an already-scheduled internal pane refresh across a second event', async () => {
    const f = await fixture()
    try {
      const onEvent = vi.fn()
      f.register({
        id: 'internal-pane',
        render: () => ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }),
        onEvent: { action: (event, context) => {
          onEvent(event, context)
          return { kind: 'accepted' as const, source: [], node: ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }) }
        } },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'internal-pane').focusTarget!
      f.runtime.runtime.setFocus(target)
      const tasks: VoidFunction[] = []
      const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(task => { tasks.push(task) })
      target.handleInput?.('\r')
      await flush(8)
      expect(tasks).toHaveLength(1)
      tasks.shift()!()
      target.handleInput?.('\r')
      await flush(8)
      expect(tasks).toHaveLength(2)
      tasks.splice(1, 1)[0]!()
      tasks.shift()!()
      expect(onEvent).toHaveBeenCalledTimes(2)
      queue.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('keeps actions single-flight and contains handler rejection', async () => {
    const f = await fixture()
    try {
      const calls: Array<ReturnType<typeof deferred<void>>> = []
      let renders = 0
      f.register({
        id: 'fifo',
        render: () => { renders += 1; return ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }) },
        onEvent: { action: () => {
          const result = deferred<void>()
          calls.push(result)
          return result.promise.then(() => ({ kind: 'completed' as const }))
        } },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'fifo').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('\r')
      target.handleInput?.('\r')
      await flush(8)
      expect(calls).toHaveLength(1)
      calls[0]!.resolve()
      await flush(8)
      expect(calls).toHaveLength(1)
      expect(renders).toBe(1)
      target.handleInput?.('\r')
      await flush(8)
      expect(calls).toHaveLength(2)
      calls[1]!.reject(new Error('rejected'))
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).toContain('fifo')
      expect(renders).toBe(1)
      target.handleInput?.('\r')
      await flush(8)
      calls[2]!.resolve()
      await flush(8)
      expect(renders).toBe(1)
    } finally {
      await f.dispose()
    }
  })

  it('coalesces independent latest-wins pane events into one internal render', async () => {
    const f = await fixture()
    try {
      let renders = 0
      const release = deferred<void>()
      f.register({
        id: 'coalesced',
        render: () => {
          renders += 1
          return ui.stack.column([
            ui.tabs({ id: 'views', activeId: 'summary', items: [
              { id: 'summary', label: 'Summary' },
              { id: 'details', label: 'Details' },
            ] }),
            ui.form({ id: 'profile', fields: [{ kind: 'toggle', id: 'enabled', label: 'Enabled', value: false }] }),
          ])
        },
        onEvent: {
          observe: () => release.promise.then(() => ({ kind: 'completed' as const })),
          action: () => release.promise.then(() => ({ kind: 'completed' as const })),
        },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'coalesced').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('\x1b[C')
      target.handleInput?.('\t')
      target.handleInput?.('\r')
      await flush(8)
      expect(renders).toBe(1)
      release.resolve()
      await flush(8)
      expect(renders).toBe(1)
    } finally {
      await f.dispose()
    }
  })

  it('keeps or drops a queued pane render against the pending registry snapshot', async () => {
    const f = await fixture()
    try {
      let renders = 0
      const handle = f.register({
        id: 'pending',
        render: () => { renders += 1; return ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }) },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'pending').focusTarget!
      f.runtime.runtime.setFocus(target)

      const retainedTasks: VoidFunction[] = []
      const retainedQueue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(task => { retainedTasks.push(task) })
      target.handleInput?.('\r')
      await flush(8)
      target.handleInput?.('\r')
      await flush(8)
      f.register({ id: 'sibling', render: () => ui.text('sibling') })
      expect(retainedTasks.length).toBeGreaterThanOrEqual(1)
      while (retainedTasks.length > 0) retainedTasks.shift()!()
      retainedQueue.mockRestore()
      await flush(8)
      expect(renders).toBe(1)

      const droppedTasks: VoidFunction[] = []
      const droppedQueue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(task => { droppedTasks.push(task) })
      target.handleInput?.('\r')
      await flush(8)
      handle.dispose()
      expect(droppedTasks.length).toBeGreaterThanOrEqual(1)
      while (droppedTasks.length > 0) droppedTasks.shift()!()
      droppedQueue.mockRestore()
      await flush(8)
      expect(renders).toBe(1)
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('aborts queued work and atomically replaces a disposed same-id pane', async () => {
    const f = await fixture()
    try {
      const calls: Array<{ context: MayflyUiEventContext, result: ReturnType<typeof deferred<void>> }> = []
      const original = f.register({
        id: 'replace',
        render: () => ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }),
        onEvent: { action: (_event, context) => {
          const result = deferred<void>()
          calls.push({ context, result })
          return result.promise.then(() => ({ kind: 'completed' as const }))
        } },
      })
      await flush(8)
      const oldComponent = entry(f.runtime.surfaces, 'replace').component as MayflyFocusable
      f.runtime.runtime.setFocus(oldComponent)
      oldComponent.handleInput?.('\r')
      oldComponent.handleInput?.('\r')
      await flush(8)
      expect(calls).toHaveLength(1)
      original.refresh()
      await flush(8)
      expect(calls[0]!.context.signal.aborted).toBe(false)
      calls[0]!.result.resolve()
      await flush(8)

      const refreshed = entry(f.runtime.surfaces, 'replace').focusTarget!
      f.runtime.runtime.setFocus(refreshed)
      refreshed.handleInput?.('\r')
      refreshed.handleInput?.('\r')
      await flush(8)
      expect(calls).toHaveLength(2)
      original.dispose()
      f.register({
        id: 'replace',
        title: 'Replacement',
        priority: 9,
        size: { preferred: 8 },
        narrow: 'hidden',
        render: () => ui.text('new pane'),
      })
      await flush(8)
      expect(calls[1]!.context.signal.aborted).toBe(true)
      calls[1]!.result.resolve()
      await flush(8)
      const replacementRows = entry(f.runtime.surfaces, 'replace').component.render(30)
      const replacementText = replacementRows.map(plainText).join('\n')
      expect(replacementText).toContain('Replacement')
      expect(replacementText).toContain('new pane')
      expect((oldComponent as MayflyFocusable).focused).toBe(false)
      expect(oldComponent.render(30)).toEqual([])
      expect(getLayoutNode(oldComponent)).toMatchObject({ type: 'vstack', entries: [] })
      oldComponent.invalidate()
      oldComponent.handleInput?.('\r')
    } finally {
      await f.dispose()
    }
  })

  it('does not impose a generic timeout and aborts unloaded pane work', async () => {
    vi.useFakeTimers()
    const f = await fixture()
    try {
      const contexts: MayflyUiEventContext[] = []
      const results: Array<ReturnType<typeof deferred<void>>> = []
      let renders = 0
      const handle = f.register({
        id: 'abort',
        render: () => { renders += 1; return ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }) },
        onEvent: { action: (_event, context) => {
          contexts.push(context)
          const result = deferred<void>()
          results.push(result)
          return result.promise.then(() => ({ kind: 'completed' as const }))
        } },
      })
      await flush(8)
      const target = entry(f.runtime.surfaces, 'abort').focusTarget!
      f.runtime.runtime.setFocus(target)
      target.handleInput?.('\r')
      await flush(8)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(contexts[0]!.signal.aborted).toBe(false)
      expect(entries(f.runtime.surfaces).map(item => item.id)).toContain('abort')
      results[0]!.resolve()
      await flush(8)
      expect(renders).toBe(1)

      target.handleInput?.('\r')
      await flush(8)
      handle.dispose()
      await flush(8)
      expect(contexts[1]!.signal.aborted).toBe(true)
      results[1]!.resolve()
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).not.toContain('abort')
    } finally {
      await f.dispose()
    }
  })

  it('routes surface cycling across direct panes and respects capturing overlays', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'header', placement: 'header', render: () => ui.actions({ id: 'h', items: [{ id: 'go', label: 'Header' }] }) })
      f.register({ id: 'left-passive', placement: 'left', render: () => ui.text('passive') })
      f.register({ id: 'bottom', render: () => ui.actions({ id: 'b', items: [{ id: 'go', label: 'Bottom' }] }) })
      await flush(8)

      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('header')
      const firstFocus = f.runtime.focused()
      f.runtime.setCapturing(true)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(false)
      expect(f.runtime.focused()).toBe(firstFocus)
      f.runtime.setCapturing(false)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('bottom')
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(f.root.mayflyScreen.cycleSurface(-1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('bottom')
    } finally {
      await f.dispose()
    }
  })

  it('steps off the last surface without a release when the reader already left it', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'only', placement: 'left', render: () => ui.actions({ id: 'o', items: [{ id: 'go', label: 'Only' }] }) })
      await flush(8)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('only')
      // Esc leaves the surface; the walk still stands on it, so one more step runs off the end.
      f.runtime.runtime.releaseSurfaceFocus('only')
      expect(f.runtime.surfaces.focusedId).toBeUndefined()
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBeUndefined()
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      // The walk starts over from the first stop.
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('only')
    } finally {
      await f.dispose()
    }
  })

  it('counts the compile work of its panes in the sink it was given', async () => {
    const counters = createWorkCounters()
    const f = await fixture(createRuntime(), components, undefined, counters)
    try {
      f.register({ id: 'counted', placement: 'left', render: () => ui.text('counted') })
      await flush(8)
      expect(counters.unitsCompiled).toBeGreaterThan(0)
    } finally {
      await f.dispose()
    }
  })

  it('navigates main-layout components without explicit focus targets and handles an empty surface set', async () => {
    const f = await fixture(createRuntime('main'))
    try {
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)

      const focusable: MayflyFocusable = { focused: false, render: () => ['focusable'], invalidate: () => {} }
      const passive: MayflyComponent = { render: () => ['passive'], invalidate: () => {} }
      const focusableRegistration = f.runtime.surfaces.register({ id: 'direct-focusable', placement: 'header', component: focusable })
      const passiveRegistration = f.runtime.surfaces.register({ id: 'direct-passive', placement: 'bottom', component: passive })
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.focused()).toBe(focusable)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.focused()).toBe(focusable)
      passiveRegistration.dispose()
      focusableRegistration.dispose()
    } finally {
      await f.dispose()
    }
  })

  it('retains navigation placement while the active pane is removed', async () => {
    const f = await fixture()
    try {
      const first = f.register({ id: 'a-remove', placement: 'left', render: () => ui.actions({ id: 'a', items: [{ id: 'go', label: 'A' }] }) })
      const second = f.register({ id: 'b-remove', placement: 'left', render: () => ui.actions({ id: 'b', items: [{ id: 'go', label: 'B' }] }) })
      await flush(8)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('a-remove')
      first.dispose()
      await flush(8)
      expect(entries(f.runtime.surfaces).map(item => item.id)).toEqual(['b-remove'])
      second.dispose()
      await flush(8)
      expect(entries(f.runtime.surfaces)).toEqual([])
    } finally {
      await f.dispose()
    }
  })

  it('falls back from navigation state when a hidden pane is removed', async () => {
    const f = await fixture()
    try {
      const handle = f.register({ id: 'hidden-remove', placement: 'left', render: () => ui.actions({ id: 'a', items: [{ id: 'go', label: 'A' }] }) })
      await flush(8)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      handle.setHidden(true)
      await flush(8)
      handle.dispose()
      await flush(8)
      expect(entries(f.runtime.surfaces)).toEqual([])
    } finally {
      await f.dispose()
    }
  })

  it('skips a pending pane whose interaction model retired before the drain', async () => {
    const f = await fixture()
    try {
      let disarm = false
      f.root.mayflyUiInteraction.subscribe(() => {
        if (disarm) return
        disarm = true
        f.root.mayflyUiInteraction.remove('pane', 'stale-pane')
      })
      f.register({ id: 'stale-pane', render: () => ui.text('stale') })
      await flush(8)
      expect(entries(f.runtime.surfaces).some(candidate => candidate.id === 'stale-pane')).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('disposes a rendered pane whose interaction model retires mid-flush', async () => {
    const f = await fixture()
    try {
      const handle = f.register({ id: 'retired-pane', render: () => ui.text('retired') })
      await flush(8)
      expect(entries(f.runtime.surfaces).some(candidate => candidate.id === 'retired-pane')).toBe(true)
      let disarm = false
      f.root.mayflyUiInteraction.subscribe(() => {
        if (disarm) return
        disarm = true
        f.root.mayflyUiInteraction.remove('pane', 'retired-pane')
      })
      handle.set(ui.text('updated'))
      await flush(8)
      expect(entries(f.runtime.surfaces).some(candidate => candidate.id === 'retired-pane')).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('drops a queued drain when the renderer disposes mid-notification', async () => {
    const f = await fixture()
    try {
      let disarm = false
      f.root.mayflyUiInteraction.subscribe(() => {
        if (disarm) return
        disarm = true
        f.owner.dispose()
      })
      f.register({ id: 'late-pane', render: () => ui.text('late') })
      await flush(8)
      expect(entries(f.runtime.surfaces)).toHaveLength(0)
    } finally {
      await f.dispose()
    }
  })

  it('drops a queued pane render once a newer pending snapshot removes the pane', async () => {
    const f = await fixture()
    try {
      const handle = f.register({ id: 'stale-render-pane', render: () => ui.text('initial') })
      await flush(8)
      const tasks: VoidFunction[] = []
      const queue = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(task => { tasks.push(task) })

      handle.set(ui.text('second'))
      tasks.shift()!()
      tasks.shift()!()
      // A second update re-schedules while the first render is still queued.
      handle.set(ui.text('third'))
      const render = tasks.shift()!
      tasks.shift()!()
      tasks.shift()!()
      handle.dispose()
      // The removal publish lands inside the notify task; once it runs, the
      // still-queued render sees a pending snapshot that no longer lists it.
      tasks.shift()!()
      render()
      while (tasks.length > 0) tasks.shift()!()
      expect(entries(f.runtime.surfaces).map(item => item.id)).not.toContain('stale-render-pane')
      queue.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await f.dispose()
    }
  })

  it('shares one leading rule among stacked passive panes and paints themed overflow rows', async () => {
    const f = await fixture()
    try {
      const ruled = (title: string, ...rows: string[]): MayflyUiNode => ui.stack.column([ui.divider(), ui.text(title), ...rows.map(row => ui.text(row))], { gap: 0 })
      f.register({ id: 'agents', priority: 50, render: () => ruled('Agents', 'a1', 'a2', 'a3') })
      f.register({ id: 'todo', priority: 30, render: () => ruled('Todo', 't1') })
      const others = [
        f.register({ id: 'row', priority: 20, render: () => ui.stack.row([ui.divider(), ui.text('row')]) }),
        f.register({ id: 'gapped', priority: 19, render: () => ui.stack.column([ui.divider(), ui.text('gap')], { gap: 1 }) }),
        f.register({ id: 'labelled', priority: 18, render: () => ui.stack.column([ui.divider({ label: 'Label' }), ui.text('label')]) }),
        f.register({ id: 'scoped', priority: 17, render: () => ({ kind: 'stack', direction: 'column', children: [{ node: ui.divider(), when: { minWidth: 1 } }, { node: ui.text('scoped') }] }) }),
        f.register({ id: 'plain', priority: 16, render: () => ui.text('plain') }),
      ]
      await flush(8)
      const leading = (id: string): unknown => (entry(f.runtime.surfaces, id).component as { leadingRule?: boolean }).leadingRule
      expect(['agents', 'todo', 'row', 'gapped', 'labelled', 'scoped', 'plain'].map(leading))
        .toEqual([true, true, false, false, false, false, false])
      for (const other of others) other.setHidden(true)
      await flush(8)
      const lane = f.runtime.surfaces.layout(120, 20).bottom!
      expect(renderSurfaceLane(lane, 40)).toHaveLength(7)
      const rows = renderSurfaceLane(lane, 40, 5)
      expect(rows).toHaveLength(5)
      // One shared rule, then each pane's head; the agents tail folds into a themed row.
      expect(rows[0]).toMatch(/^─+$/u)
      expect(rows.filter(row => /^─+$/u.test(row))).toHaveLength(1)
      expect(rows).toContain('Agents')
      expect(rows).toContain('Todo')
      expect(rows.some(row => row.includes('more rows'))).toBe(true)
    } finally {
      await f.dispose()
    }
  })

  it('passes the live allocated viewport to responsive pane nodes', async () => {
    const runtime = createRuntime('alternate', 100, 20)
    const f = await fixture(runtime)
    try {
      const handle = f.register({
        id: 'responsive',
        placement: 'left',
        size: { preferred: 30 },
        render: () => ui.stack.column([
          ui.child(ui.text('wide'), { when: { minWidth: 20 } }),
          ui.child(ui.text('narrow'), { when: { maxWidth: 19 } }),
        ]),
      })
      await flush(8)
      expect(entry(runtime.surfaces, 'responsive').component.render(30)).toContain('wide')
      runtime.resize(18, 20)
      handle.refresh()
      await flush(8)
      const rows = entry(runtime.surfaces, 'responsive').component.render(18)
      expect(rows).toContain('narrow')
      expect(rows.every(row => visibleWidth(row) <= 18)).toBe(true)
    } finally {
      await f.dispose()
    }
  })
})

it('requests independent frames for pane loaders and releases their clock on removal', async () => {
  const bench = await fixture()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const repaint = vi.spyOn(bench.runtime.runtime, 'requestRender')
    const handle = bench.register({ id: 'loading-pane', placement: 'bottom', render: () => ui.loader({ message: 'Loading' }) })
    const header = bench.register({ id: 'header-loader', placement: 'header', render: () => ui.loader({ message: 'Header' }) })
    const covered = bench.root.mayflyOverlays.open({ id: 'lane-covered', presentation: 'editor', capturing: true }, ui.surface({ chrome: 'lane', coverStatus: true, child: ui.text('covered') }))
    await flush(8)
    const component = entry(bench.runtime.surfaces, 'loading-pane').component
    const headerComponent = entry(bench.runtime.surfaces, 'header-loader').component
    expect(component.render(40).join('\n')).toContain('⣾ Loading')
    expect(headerComponent.render(40).join('\n')).toContain('⣾ Header')
    repaint.mockClear()
    vi.advanceTimersByTime(100)
    expect(repaint).toHaveBeenCalled()
    expect(component.render(40).join('\n')).toContain('⣽ Loading')
    expect(headerComponent.render(40).join('\n')).toContain('⣽ Header')
    covered.dispose(); header.dispose(); handle.dispose(); await flush(8)
    repaint.mockClear()
    vi.advanceTimersByTime(800)
    expect(repaint).not.toHaveBeenCalled()
  } finally { await bench.dispose(); vi.useRealTimers() }
})

describe('direct pane surface renderer: disposed records', () => {
  it('ignores replacement and a second dispose after the pane was disposed', async () => {
    const f = await fixture()
    try {
      const handle = f.register({ id: 'dead-pane', render: () => ui.text('pane text') })
      await flush(8)
      const component = entry(f.runtime.surfaces, 'dead-pane').component as unknown as {
        replace(compiled: null): void
        dispose(): void
        render(width: number): string[]
      }
      handle.dispose()
      await flush(8)
      // A record that already left the lane cannot be replaced or disposed twice.
      component.replace(null)
      component.dispose()
      expect(component.render(40)).toEqual([])
    } finally {
      await f.dispose()
    }
  })
})
