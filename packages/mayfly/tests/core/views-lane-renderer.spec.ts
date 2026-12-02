/** The views lane through the direct pane renderer: registration, F6 order, entering, switching, leaving, and cleanup.
 * @module @ephemeral-ai/mayfly/tests/core/views-lane-renderer
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import { apply as applyApi } from '../../../ui/src/provider.ts'
import type {
  MayflyPaneDefinition,
  MayflyPaneRegistration,
  MayflyUiNode,
} from '../../../ui/src/contracts.ts'
import { ui } from '../../../ui/src/index.ts'
import * as frontend from '../../src/frontend/index.ts'
import { mountMayflySurfaceRenderer } from '../../src/core/surface-renderer.ts'
import type { MayflyContextHints } from '../../src/core/context-hint-locale.ts'
import { MayflyScreenService } from '../../src/core/screen.ts'
import { SurfaceManager, type SurfaceLayout } from '../../src/core/surface-manager.ts'
import type { MayflyComponent, MayflyComponents, MayflyFocusable, MayflyKeyAction } from '../../src/core/types.ts'
import type { MayflyTerminalRuntime } from '../../src/core/terminal.ts'
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../src/core/width.ts'
import { createFakeEditor } from './fake-editor.ts'
import type { ViewsLane } from '../../src/core/views-lane.ts'
import { flush, plain, plainColors } from '../helpers.ts'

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

async function fixture(runtime = createRuntime(), compilerComponents: MayflyComponents = components, contextHints?: MayflyContextHints): Promise<Fixture> {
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
    })
    mountMayflySurfaceRenderer(owner as never, runtime.runtime, contextHints, root.get('mayflyUiImages'))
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



const item = (text: string) => ({ node: ui.richText([{ text }]) })
const press = (f: Fixture, key: string): void => { (f.runtime.focused() as MayflyFocusable).handleInput?.(key) }
const LEFT = '\x1b[D'
const RIGHT = '\x1b[C'

function actions(id: string, label: string) {
  return () => ui.actions({ id, items: [{ id: `${id}-run`, label }] })
}

/** The panel rows of the lane behind the screen's read-only window (the footer reads only its items). */
function lanePanel(views: unknown, width: number): readonly string[] | undefined {
  return (views as ViewsLane).panel(width)
}

describe('views lane through the direct pane renderer', () => {
  it('allows a core-owned view to enter and leave while no Pane record owns its panel', async () => {
    const f = await fixture()
    try {
      const views = f.runtime.surfaces.views
      const handle = views.register({ id: 'core-view', summary: item('Core view') })
      const panel: MayflyFocusable = { focused: false, render: () => ['core-owned panel'], invalidate() {} }
      handle.setPanel(panel, panel)
      expect(views.enter('core-view')).toBe(true)
      await flush(8)
      expect(lanePanel(views, 40)?.join('')).toContain('core-owned panel')
      expect(f.root.mayflyPanes.list()).toEqual([])
      handle.dispose()
      expect(views.isEntered).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
    } finally { await f.dispose() }
  })

  it('takes a views pane into the status row and nowhere else', async () => {
    const f = await fixture()
    try {
      const pane = f.register({ id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents 5 ● 1 waiting'), render: actions('a', 'Open') })
      await flush(8)
      const lane = f.runtime.surfaces.views
      expect(lane.statusEntries().map(entry => entry.id)).toEqual(['views/agents'])
      expect(lane.statusEntries()[0]!.node).toEqual(item('Agents 5 ● 1 waiting').node)
      const layout: SurfaceLayout = f.runtime.surfaces.linearLayout(120, 20)
      expect([layout.header, layout.left, layout.right, layout.bottom]).toEqual([undefined, undefined, undefined, undefined])
      expect(f.runtime.surfaces.empty).toBe(true)
      pane.setSummary(item('Agents 6'))
      await flush(8)
      expect(lane.statusEntries()[0]!.node).toEqual(item('Agents 6').node)
      pane.setSummary(null)
      await flush(8)
      expect(lane.statusEntries()).toEqual([])
      expect(lane.enterable).toBe(false)
      pane.setSummary(item('Agents 7'))
      await flush(8)
      expect(lane.statusEntries()).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('enters the first view when cycling surfaces ahead of the interactive panes, walks on to them, and returns to the prompt', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'agents', placement: 'views', title: 'Agents', summary: item('Agents'), render: actions('a', 'Open') })
      f.register({ id: 'pane', placement: 'bottom', render: actions('p', 'Pane action') })
      await flush(8)
      const lane = f.runtime.surfaces.views
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(lane.isEntered).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('@views')
      expect(f.runtime.focused()).toBe(lane.component)
      expect(f.root.mayflyScreen.cycleSurface(1)).toBe(true)
      expect(lane.isEntered).toBe(false)
      expect(f.runtime.surfaces.focusedId).toBe('pane')
      expect(f.root.mayflyScreen.cycleSurface(-1)).toBe(true)
      expect(lane.isEntered).toBe(true)
      expect(f.root.mayflyScreen.cycleSurface(-1)).toBe(true)
      expect(lane.isEntered).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(f.root.mayflyScreen.cycleSurface(-1)).toBe(true)
      expect(f.runtime.surfaces.focusedId).toBe('pane')
    } finally {
      await f.dispose()
    }
  })

  it('enters from the prompt through the screen, shows the panel and the lane hints, and Esc returns', async () => {
    const f = await fixture(createRuntime(), components, { translate: key => key, revision: () => 0 })
    try {
      f.register({ id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'), render: actions('a', 'Open agent') })
      f.register({ id: 'jobs', placement: 'views', title: 'Jobs', priority: 2, summary: item('Jobs'), render: actions('j', 'Open job') })
      await flush(8)
      expect(lanePanel(f.root.mayflyScreen.views, 80)).toBeUndefined()
      expect(f.root.mayflyScreen.enterViews()).toBe(true)
      const rows = plain(lanePanel(f.root.mayflyScreen.views, 80))
      expect(rows.join('\n')).toContain('Open agent')
      expect(rows.join('\n')).not.toContain('Agents')
      expect(rows.at(-1)).toContain('←/→ items')
      expect(rows.at(-1)).toContain('Esc close')
      press(f, '\x1b')
      await flush(8)
      expect(f.runtime.surfaces.views.isEntered).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(lanePanel(f.root.mayflyScreen.views, 80)).toBeUndefined()
    } finally {
      await f.dispose()
    }
  })

  it('announces leaving before it hands the focus back, so what takes it says last where the focus is', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'), render: actions('a', 'Open agent') })
      await flush(8)
      const lane = f.runtime.surfaces.views
      const order: string[] = []
      const off = lane.onEnteredChange((entered) => { order.push(`entered:${String(entered)}:${String(f.runtime.focused() === f.runtime.editor)}`) })
      f.root.mayflyScreen.enterViews('agents')
      f.root.mayflyScreen.leaveViews()
      off()
      expect(order).toEqual(['entered:true:false', 'entered:false:false'])
      expect(f.runtime.focused()).toBe(f.runtime.editor)
    } finally {
      await f.dispose()
    }
  })

  it('switches views with the arrows and routes each action to the registration of the active view', async () => {
    const f = await fixture()
    try {
      const agent = vi.fn(() => ({ kind: 'completed' as const }))
      const job = vi.fn(() => ({ kind: 'completed' as const }))
      f.register({ id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'), render: actions('a', 'Open agent'), onEvent: { action: agent } })
      f.register({ id: 'jobs', placement: 'views', title: 'Jobs', priority: 2, summary: item('Jobs'), render: actions('j', 'Open job'), onEvent: { action: job } })
      await flush(8)
      f.root.mayflyScreen.enterViews()
      press(f, '\r')
      await flush(8)
      expect([agent.mock.calls.length, job.mock.calls.length]).toEqual([1, 0])
      press(f, RIGHT)
      expect(f.runtime.surfaces.views.active).toBe('jobs')
      expect(plain(lanePanel(f.root.mayflyScreen.views, 80)).join('\n')).toContain('Open job')
      press(f, '\r')
      await flush(8)
      expect([agent.mock.calls.length, job.mock.calls.length]).toEqual([1, 1])
      press(f, LEFT)
      expect(f.runtime.surfaces.views.active).toBe('agents')
    } finally {
      await f.dispose()
    }
  })

  it('keeps a view with no panel yet in the row, enters it once the panel arrives, and leaves when it goes', async () => {
    const f = await fixture()
    try {
      const pane = f.register({ id: 'late', placement: 'views', summary: item('Late'), render: () => null as never })
      await flush(8)
      const lane = f.runtime.surfaces.views
      expect(lane.statusEntries()).toHaveLength(1)
      expect(f.root.mayflyScreen.enterViews()).toBe(false)
      pane.set(ui.text('arrived'))
      // The lane learns a panel by compiling it; a paint is what compiles it.
      lanePanel(f.root.mayflyScreen.views, 40)
      await flush(8)
      expect(f.root.mayflyScreen.enterViews()).toBe(true)
      const rows = plain(lanePanel(f.root.mayflyScreen.views, 40))
      expect(rows[0]).toBe('arrived')
      pane.set(null)
      await flush(8)
      expect(lane.isEntered).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
      expect(lane.statusEntries()).toHaveLength(1)
    } finally {
      await f.dispose()
    }
  })

  it('removes the view with its registration, and with the renderer', async () => {
    const f = await fixture()
    try {
      const pane = f.register({ id: 'agents', placement: 'views', summary: item('Agents'), render: actions('a', 'Open') })
      f.register({ id: 'jobs', placement: 'views', priority: 2, summary: item('Jobs'), render: actions('j', 'Open') })
      await flush(8)
      f.root.mayflyScreen.enterViews()
      pane.dispose()
      await flush(8)
      expect(f.runtime.surfaces.views.active).toBe('jobs')
      expect(f.runtime.surfaces.views.statusEntries().map(entry => entry.id)).toEqual(['views/jobs'])
      f.owner.dispose()
      await flush(8)
      expect(f.runtime.surfaces.views.statusEntries()).toEqual([])
      expect(f.runtime.surfaces.views.enterable).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  it('replaces the content of an entered panel for a pending decision and keeps its view', async () => {
    const f = await fixture()
    try {
      f.register({ id: 'agents', placement: 'views', title: 'Agents', summary: item('Agents'), render: () => ui.actions({ id: 'a', items: [{ id: 'stop', label: 'Stop', confirm: 'Stop this?' }] }) })
      await flush(8)
      f.root.mayflyScreen.enterViews()
      press(f, '\r')
      await flush(8)
      const rows = plain(lanePanel(f.root.mayflyScreen.views, 60))
      expect(rows.join('\n')).toContain('Stop this?')
      expect(f.runtime.surfaces.views.active).toBe('agents')
      // Esc answers the pending Yes/No with No and stays in the view; a bare Esc then leaves it.
      press(f, '\x1b')
      await flush(8)
      expect(f.runtime.surfaces.views.isEntered).toBe(true)
      expect(plain(lanePanel(f.root.mayflyScreen.views, 60)).join('\n')).not.toContain('Stop this?')
      press(f, '\x1b')
      await flush(8)
      expect(f.runtime.surfaces.views.isEntered).toBe(false)
    } finally {
      await f.dispose()
    }
  })

  describe('a hidden list that grew past its last compiled length', () => {
    const rowsOf = (count: number) => Array.from({ length: count }, (_, index) => ({ id: `row-${String(index)}`, label: `Agent ${String(index)}` }))
    const listOf = (count: number) => (): MayflyUiNode => ui.stack.column([
      ui.list({ id: 'members', role: 'browse', items: rowsOf(count), maxRows: 7, acceptVerb: 'open', autofocus: true }),
    ])

    it.each([60, 250])('compiles the current list before entering from the prompt takes focus (%i rows)', async (rows) => {
      const f = await fixture()
      try {
        let count = 7
        const pane = f.register({ id: 'agents', placement: 'views', title: 'Agents', summary: item('Agents'), render: () => listOf(count)() })
        await flush(8)
        for (count = 8; count <= rows; count += 1) pane.refresh()
        await flush(8)
        expect(() => f.root.mayflyScreen.enterViews()).not.toThrow()
        expect(f.runtime.surfaces.views.isEntered).toBe(true)
        await flush(8)
        expect(plain(lanePanel(f.root.mayflyScreen.views, 60)).join('\n')).toContain('Agent 0')
      } finally { await f.dispose() }
    })

    it('follows a list that grew and shrank across earlier visits', async () => {
      const f = await fixture()
      try {
        let count = 25
        const pane = f.register({ id: 'agents', placement: 'views', title: 'Agents', summary: item('Agents'), render: () => listOf(count)() })
        await flush(8)
        for (const size of [25, 60, 3, 120]) {
          for (; count !== size; count += count < size ? 1 : -1) pane.refresh()
          expect(() => f.root.mayflyScreen.enterViews()).not.toThrow()
          await flush(8)
          expect(plain(lanePanel(f.root.mayflyScreen.views, 60)).join('\n')).toContain('Agent 0')
          press(f, '\x1b')
          await flush(8)
          expect(f.runtime.surfaces.views.isEntered).toBe(false)
        }
      } finally { await f.dispose() }
    })

    it.each([60, 250])('compiles the current list before a switch between views focuses it (%i rows)', async (rows) => {
      const f = await fixture()
      try {
        let count = 7
        const agents = f.register({ id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'), render: () => listOf(count)() })
        f.register({ id: 'jobs', placement: 'views', title: 'Jobs', priority: 2, summary: item('Jobs'), render: actions('j', 'Open job') })
        await flush(8)
        expect(f.root.mayflyScreen.enterViews()).toBe(true)
        press(f, RIGHT)
        await flush(8)
        expect(f.runtime.surfaces.views.active).toBe('jobs')
        for (count = 8; count <= rows; count += 1) agents.refresh()
        await flush(8)
        expect(() => press(f, LEFT)).not.toThrow()
        await flush(8)
        expect(f.runtime.surfaces.views.active).toBe('agents')
        expect(plain(lanePanel(f.root.mayflyScreen.views, 60)).join('\n')).toContain('Agent 0')
      } finally { await f.dispose() }
    })
  })

  it('keeps ←/→ switching views directly inside an expandable swarm-shaped list, expands bodies with Enter, and steps ↑ through the view strip to the editor', async () => {
    const f = await fixture(createRuntime(), components, { translate: key => key, revision: () => 0 })
    try {
      f.register({
        id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'),
        render: () => ui.list({ id: 'agents-list', role: 'browse', items: [{ id: 'a1', label: 'coordinator' }, { id: 'a2', label: 'worker-1' }], maxRows: 6, autofocus: true }),
      })
      f.register({
        id: 'swarm', placement: 'views', title: 'Swarm', priority: 2, summary: item('Swarm'),
        render: () => ui.list({
          id: 'swarm-board', role: 'browse', maxRows: 6, autofocus: true,
          items: [
            { id: '2', label: '#2 worker-1', body: 'Detailed body line 1\nDetailed body line 2' },
            { id: '1', label: '#1 coordinator', body: 'Brief' },
          ],
        }),
      })
      f.register({
        id: 'empty-swarm', placement: 'views', title: 'Empty Swarm', priority: 3, summary: item('Empty'),
        render: () => ui.list({
          id: 'empty-board', role: 'browse', maxRows: 6, autofocus: true,
          items: [{ id: 'empty', label: 'No board messages yet', disabled: true }],
        }),
      })
      await flush(8)
      const lane = f.runtime.surfaces.views
      f.root.mayflyScreen.enterViews('swarm')
      expect(lane.focusZone).toBe('panel')
      const swarmRows = plain(lanePanel(f.root.mayflyScreen.views, 80))
      expect(swarmRows.at(-1)).toContain('←/→ items')
      expect(swarmRows.at(-1)).not.toContain('←/→ branch')
      // Enter toggles the inline body without claiming ←/→.
      press(f, '\r')
      expect(plain(lanePanel(f.root.mayflyScreen.views, 80)).join('\n')).toContain('Detailed body line 1')
      press(f, '\r')
      expect(plain(lanePanel(f.root.mayflyScreen.views, 80)).join('\n')).not.toContain('Detailed body line 1')
      // ←/→ switch view panes directly right from inside swarm.
      press(f, LEFT)
      expect(lane.active).toBe('agents')
      expect(lane.focusZone).toBe('panel')
      press(f, RIGHT)
      expect(lane.active).toBe('swarm')
      expect(lane.focusZone).toBe('panel')
      // Move down to row 1, then ↑ returns to row 0 without leaving the panel.
      press(f, '\x1b[B')
      press(f, '\x1b[A')
      expect(lane.focusZone).toBe('panel')
      // Pressing ↑ at row 0 steps up onto the view-pane options strip.
      press(f, '\x1b[A')
      expect(lane.isEntered).toBe(true)
      expect(lane.focusZone).toBe('tabs')
      press(f, RIGHT)
      expect(lane.active).toBe('empty-swarm')
      // Dropping into an empty disabled-only list and pressing ↑ twice leaves cleanly back to the editor.
      press(f, '\x1b[B')
      expect(lane.focusZone).toBe('panel')
      press(f, '\x1b[A')
      expect(lane.focusZone).toBe('tabs')
      press(f, '\x1b[A')
      expect(lane.isEntered).toBe(false)
      expect(f.runtime.focused()).toBe(f.runtime.editor)
    } finally { await f.dispose() }
  })

  it('shrinks cleanly back to compact height after collapsing an expanded list body on a tall terminal', async () => {
    const f = await fixture(createRuntime('alternate', 100, 54), components, { translate: key => key, revision: () => 0 })
    try {
      f.register({
        id: 'agents', placement: 'views', title: 'Agents', priority: 1, summary: item('Agents'),
        render: () => ui.list({ id: 'agents-list', role: 'browse', items: [{ id: 'a1', label: 'coordinator' }, { id: 'a2', label: 'worker-1' }], maxRows: 7, autofocus: true }),
      })
      f.register({
        id: 'swarm', placement: 'views', title: 'Swarm', priority: 2, summary: item('Swarm'),
        render: () => ui.stack.column([
          ui.text('Swarm · local · 1 working'),
          ui.list({
            id: 'swarm-board', role: 'browse', maxRows: 6, acceptVerb: 'expand', autofocus: true,
            items: [
              { id: '2', label: '#2 worker-1', body: ['line 1', 'line 2', 'line 3', 'line 4', 'line 5', 'line 6', '… +4 more lines · c copy'].join('\n') },
              { id: '1', label: '#1 coordinator', body: 'Brief' },
            ],
          }),
        ]),
      })
      f.register({
        id: 'todo', placement: 'views', title: 'Todo', priority: 3, summary: item('Todo'),
        render: () => ui.scroll(ui.stack.column([ui.text('  ● Step 1'), ui.text('  ○ Step 2')]), { id: 'todo-panel', height: 7, fit: true, expandable: false, more: true, scrollbar: false }),
      })
      await flush(8)
      const lane = f.runtime.surfaces.views
      expect(lane.viewport().rows).toBe(12)
      f.root.mayflyScreen.enterViews('swarm')

      // Collapsed swarm renders compactly (1 header + 2 items + 1 hint = 4 rows) with zero trailing blanks.
      const collapsed = plain(lanePanel(lane, 80))
      expect(collapsed).toHaveLength(4)
      expect(collapsed.every(row => row.trim() !== '')).toBe(true)

      // Expanding a 7-line body grows smoothly to 11 rows (<= 12 cap) with zero blank padding rows.
      press(f, '\r')
      const expanded = plain(lanePanel(lane, 80))
      expect(expanded).toHaveLength(11)
      expect(expanded.every(row => row.trim() !== '')).toBe(true)
      expect(expanded.join('\n')).toContain('… +4 more lines · c copy')

      // Collapsing returns immediately to 4 rows with no latched blank tail.
      press(f, '\r')
      const restored = plain(lanePanel(lane, 80))
      expect(restored).toHaveLength(4)
      expect(restored.every(row => row.trim() !== '')).toBe(true)
    } finally { await f.dispose() }
  })
})
