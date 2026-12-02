/** Mayfly renderer for the direct pane and overlay Cordis registries.
 * @module @ephemeral-ai/mayfly/core/surface-renderer
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  type MayflyOverlayEntry,
  type MayflyPaneEntry,
  type MayflyUiChild,
  type MayflyUiEvent,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import { renderLayoutFrame } from '@earendil-works/pi-tui/dist/layout.js'
import { getLayoutNode, LAYOUT_NODE, type LayoutNode } from '@earendil-works/pi-tui/dist/layout-node.js'
import { interpolateLocaleMessage, type MayflyTranslate } from '../frontend/locale.ts'
import type { MayflyTerminalRuntime } from './terminal.ts'
import type { SurfaceLaneEntry, SurfaceRegistration } from './surface-manager.ts'
import { UiAnimationClock } from './ui-loader-animation.ts'
import { MayflyContentCache } from './ui-content-cache.ts'
import type { MayflyContextHints } from './context-hint-locale.ts'
import { VIEWS_FOCUS_ID, type ViewHint, type ViewRegistration } from './views-lane.ts'
import { MayflyUiSurfaceRuntime, compileMayflyUiNode, compileMayflyUiSurfaceNode, type MayflyCompiledUi, type MayflyUiViewport } from './ui-compiler.ts'
import { renderOverflowRow } from './ui-patterns.ts'
import { OverlayArm, type OverlayArmHint } from './overlay-arm.ts'
import { ACTION_END, ACTION_PAGE_DOWN, ACTION_PAGE_UP, ACTION_SCROLL_LINE_DOWN, ACTION_SCROLL_LINE_UP, displayKey } from './key-actions.ts'
import { matchesKeyAction } from './key-matching.ts'
import { normalizePointerHit, type MayflyPointerEvent, type MayflyPointerHit, type MayflyPointerTarget, type PointerRect } from './mouse.ts'
import type { MayflyComponents, MayflyFocusable, MayflyFocusIdentity, MayflyKeymap, MayflyOverlayHandle, MayflySemanticColors } from './types.ts'
import type { UiSurfaceModel } from './ui-interaction-surface.ts'
import type { UiInteractionService } from './ui-interaction-state.ts'
import type { MayflyUiImageSource } from './ui-images.ts'
import type { MayflyWorkCounters } from './ui-work-counters.ts'
const OVERLAY_DEFAULT_WIDTH = '70%'
const OVERLAY_DEFAULT_MAX_HEIGHT = '33.333333333333336%'
/** Editor-slot pickers default to half the terminal, never fewer than ten rows when the slot allows it. */
const EDITOR_DEFAULT_MAX_HEIGHT = '70%'
const EDITOR_MIN_ROWS = 10

interface SurfaceSnapshot {
  readonly panes: readonly MayflyPaneEntry[]
  readonly overlays: readonly MayflyOverlayEntry[]
}

type OwnerContext = Context & {
  readonly mayflyComponents: MayflyComponents
  readonly mayflyTheme: { readonly colors: MayflySemanticColors }
  readonly mayflyKeymap: MayflyKeymap
  readonly mayflyUiInteraction: UiInteractionService
}

function safeFailureNode(kind: 'pane' | 'overlay', reason: string): MayflyUiNode {
  return { kind: 'text', tone: 'danger', content: `Plugin ${kind} failed: ${reason}` }
}

function compile(
  node: MayflyUiNode | null,
  kind: 'pane' | 'overlay',
  options: {
    readonly components: MayflyComponents
    readonly colors: MayflySemanticColors
    readonly keymap: MayflyKeymap
    readonly viewport: () => MayflyUiViewport
    readonly mode: 'main' | 'alternate'
    readonly emit: (event: MayflyUiEvent) => void
    readonly onEscape?: () => void
    readonly escapeHint?: 'close' | 'leave'
    readonly contextHints?: MayflyContextHints
    readonly extraHints?: () => readonly OverlayArmHint[]
    readonly interactive: boolean
    readonly runtime: MayflyUiSurfaceRuntime
    readonly title?: string
    /** A view's panel: it always takes focus (it owns Esc and the lane keys) and adds the lane's hints to its key row. */
    readonly viewHints?: () => readonly ViewHint[]
    readonly counters?: MayflyWorkCounters
  },
): MayflyCompiledUi | null {
  /* Failure nodes are plain text; the surface compiler owns the
     chrome-preserving title merge for admitted nodes. */
  const framed = (value: MayflyUiNode): MayflyUiNode => {
    if (options.title === undefined) return value
    return { kind: 'surface', chrome: 'overlay', title: options.title, padding: 1, child: value }
  }
  if (node === null) {
    if (kind === 'pane') return null
    options.runtime.deactivate()
    const fallbackNode = safeFailureNode(kind, 'overlay render returned no node')
    const fallback = compileMayflyUiNode(framed(fallbackNode), {
      components: options.components,
      colors: options.colors,
      getViewport: options.viewport,
      screenMode: options.mode,
      emit: options.emit,
      ...(options.onEscape === undefined ? {} : { onUnhandledEscape: options.onEscape }),
    })
    /* Dependency setup can fail even for constant text; retain the compiler's safe rejection component. */
    return fallback.ok ? fallback.value : { node: fallbackNode, component: fallback.errorComponent, focusTarget: null }
  }
  const compilerOptions = {
    components: options.components,
    colors: options.colors,
    keymap: options.keymap,
    getViewport: options.viewport,
    screenMode: options.mode,
    emit: options.emit,
    contextHints: {
      focusWithoutControls: options.viewHints !== undefined || (kind === 'overlay' && options.interactive && options.onEscape !== undefined),
      ...(options.contextHints === undefined ? {} : { translate: options.contextHints.translate, revision: options.contextHints.revision }),
      ...(options.extraHints === undefined && options.viewHints === undefined ? {} : { extra: () => [...options.extraHints?.() ?? [], ...options.viewHints?.() ?? []] }),
    },
    ...(options.onEscape === undefined ? {} : { onUnhandledEscape: options.onEscape }),
    ...(options.counters === undefined ? {} : { counters: options.counters }),
  }
  const result = compileMayflyUiSurfaceNode(node, {
    ...compilerOptions,
    surfaceRuntime: options.runtime,
    ...(options.title === undefined ? {} : { title: options.title }),
    ...(options.escapeHint === undefined ? {} : { escapeHint: options.escapeHint }),
    ...(options.viewHints === undefined ? {} : { viewsLane: true }),
  })
  /* A non-capturing surface compiles once: the surface compile itself
     reports the interactive controls that disqualify it, so the old
     detection pass (a second full validate+compile) is gone. */
  if (!result.ok) {
    options.runtime.deactivate()
    return { node, component: result.errorComponent, focusTarget: null }
  }
  const compiled = result.value
  if (!options.interactive && compiled.focusTarget !== null) {
    options.runtime.deactivate()
    const fallbackNode = safeFailureNode(kind, 'non-capturing overlays cannot contain interactive controls')
    const fallback = compileMayflyUiNode(framed(fallbackNode), compilerOptions)
    /* Dependency setup can fail even for constant text; retain the compiler's safe rejection component. */
    return fallback.ok ? fallback.value : { node: fallbackNode, component: fallback.errorComponent, focusTarget: null }
  }
  return compiled
}

function setCompiledFocus(compiled: MayflyCompiledUi | null, focused: boolean): void {
  const component = compiled?.component as MayflyFocusable | undefined
  const target = compiled?.focusTarget ?? (typeof component?.focused === 'boolean' ? component : null)
  if (target !== undefined && target !== null) target.focused = focused
}

/**
 * Whether a pane's content opens with a plain full-width rule. Stacked bottom
 * panes share one such rule painted by the lane instead of one per pane.
 */
function leadsWithRule(node: MayflyUiNode): boolean {
  if (node.kind !== 'stack' || node.direction !== 'column' || (node.gap ?? 0) !== 0) return false
  const first = node.children[0]
  // A viewport- or tab-scoped rule may be hidden, so only an unconditional one counts.
  return first?.node.kind === 'divider' && first.node.label === undefined && (first.when ?? first.tab) === undefined
}

/**
 * Whether a pane's content ends with an unconditional muted text row — the
 * fold/expand affordance a bottom lane must keep visible when it clamps.
 *
 * The contract this enforces: a column stack with `gap: 0` whose final child
 * is a `text` node with `tone: 'muted'` and no `when`/`tab`, and whose
 * second-to-last child is not another such row. A run of two or more muted
 * rows is pane content (queued messages), not a single trailing affordance, so
 * it declines; so do row stacks, gapped stacks, and conditional/tab-scoped
 * tails. Panes that end in a fold footer (a fold footer such as the todo panel's) rely
 * on this predicate staying true, so their specs pin it against the real node.
 */
function endsWithAffordance(node: MayflyUiNode): boolean {
  if (node.kind !== 'stack' || node.direction !== 'column' || (node.gap ?? 0) !== 0) return false
  const unconditionalMutedText = (child: MayflyUiChild | undefined): boolean =>
    child?.node.kind === 'text' && child.node.tone === 'muted' && (child.when ?? child.tab) === undefined
  if (!unconditionalMutedText(node.children.at(-1))) return false
  return !unconditionalMutedText(node.children.at(-2))
}

type PointerSurface = MayflyPointerTarget & {
  hitChildId?(localX: number, localY: number, width: number, height: number): string | undefined
  hitChildSpan?(localX: number, localY: number, width: number, height: number): { readonly id: string, readonly rect: PointerRect } | undefined
}

class PaneComponent implements MayflyFocusable, MayflyPointerTarget {
  private targetValue: MayflyCompiledUi | null = null
  private focusedValue = false
  private live = true
  /** The first rendered row is a plain rule the bottom lane may share. */
  leadingRule = false
  /** The final rendered row is a fold affordance the lane must keep visible. */
  overflowKeepsTail = false
  /** A views pane's slot in the views lane; disposing the component removes the view. */
  view: ViewRegistration | undefined

  constructor(private readonly colors: MayflySemanticColors, private readonly translate: MayflyTranslate) {}

  get focused(): boolean { return this.live && this.focusedValue }
  set focused(value: boolean) {
    this.focusedValue = this.live && value
    setCompiledFocus(this.targetValue, this.focusedValue)
  }
  [LAYOUT_NODE](): LayoutNode {
    return !this.live
      ? { type: 'vstack', entries: [], gap: 0, align: 'stretch' }
      : getLayoutNode(this.targetValue!.component)!
  }
  replace(compiled: MayflyCompiledUi | null, leadingRule = false, overflowKeepsTail = false): void {
    /* record/map identity fences prevent replacement after one disposal. */
    if (!this.live) return
    setCompiledFocus(this.targetValue, false)
    this.targetValue = compiled
    this.leadingRule = compiled !== null && leadingRule
    this.overflowKeepsTail = compiled !== null && overflowKeepsTail
    setCompiledFocus(compiled, this.focusedValue)
  }
  dispose(): void {
    /* every record is removed before another cleanup path can observe it. */
    if (!this.live) return
    this.live = false
    this.view?.dispose()
    setCompiledFocus(this.targetValue, false)
    this.targetValue = null
    this.focusedValue = false
  }
  /** The semantic control holding focus, so the views lane can tell an editing field from a browsing one. */
  captureFocusIdentity(): MayflyFocusIdentity | undefined { return this.targetValue?.focusTarget?.captureFocusIdentity?.() }
  /** Whether the panel's last key hit a navigation boundary without changing state. */
  get lastInputIdle(): boolean | undefined { return this.targetValue?.focusTarget?.lastInputIdle }
  /** The muted row the bottom lane paints in place of `hidden` cut rows. */
  renderOverflow(hidden: number): string {
    return this.colors.textMuted(renderOverflowRow(hidden, this.translate))
  }
  hitKind(localX: number, localY: number, width: number, height: number): MayflyPointerHit {
    if (!this.live || this.targetValue === null) return { kind: 'none' }
    return normalizePointerHit((this.targetValue.component as PointerSurface).hitKind?.(localX, localY, width, height))
  }
  handlePointer(event: MayflyPointerEvent, width: number, height: number): boolean {
    if (!this.live || this.targetValue === null) return false
    return (this.targetValue.component as PointerSurface).handlePointer?.(event, width, height) === true
  }
  beginDrag(localX: number, localY: number, width: number, height: number): ((nextLocalX: number, nextLocalY: number) => boolean) | undefined {
    if (!this.live || this.targetValue === null) return undefined
    return (this.targetValue.component as PointerSurface).beginDrag?.(localX, localY, width, height)
  }
  handleWheel(direction: 'up' | 'down', localX: number, localY: number, width: number, height: number): boolean {
    if (!this.live || this.targetValue === null) return false
    return (this.targetValue.component as PointerSurface).handleWheel?.(direction, localX, localY, width, height) === true
  }
  hitChildId(localX: number, localY: number, width: number, height: number): string | undefined {
    if (!this.live || this.targetValue === null) return undefined
    return (this.targetValue.component as PointerSurface).hitChildId?.(localX, localY, width, height)
  }
  hitChildSpan(localX: number, localY: number, width: number, height: number): { readonly id: string, readonly rect: PointerRect } | undefined {
    if (!this.live || this.targetValue === null) return undefined
    return (this.targetValue.component as PointerSurface).hitChildSpan?.(localX, localY, width, height)
  }
  render(width: number): string[] { return this.live ? this.targetValue!.component.render(width) : [] }
  invalidate(): void { if (this.live) this.targetValue?.component.invalidate() }
  handleInput(data: string): void { if (this.live) this.targetValue?.focusTarget?.handleInput?.(data) }
}

/** Pointer-routing metadata for one mounted overlay. */
interface OverlayPointerMetadata {
  readonly capturing: boolean
  readonly dismissible: boolean
  readonly contentScroll: boolean
  readonly onBackdropClose?: () => boolean
}

class OverlayComponent implements MayflyFocusable, MayflyPointerTarget {
  private targetValue: MayflyCompiledUi | null
  private focusedValue = false
  private live = true
  readonly capturing: boolean
  readonly dismissible: boolean
  readonly contentScroll: boolean
  private readonly onBackdropClose: (() => boolean) | undefined

  constructor(
    compiled: MayflyCompiledUi,
    private readonly viewport: () => MayflyUiViewport,
    private readonly requestRender: () => void,
    private readonly scrollKeys?: (data: string) => boolean,
    private readonly arm?: OverlayArm,
    pointer: OverlayPointerMetadata = { capturing: true, dismissible: true, contentScroll: false },
  ) {
    this.targetValue = compiled
    this.capturing = pointer.capturing
    this.dismissible = pointer.dismissible
    this.contentScroll = pointer.contentScroll
    this.onBackdropClose = pointer.onBackdropClose
  }
  get focused(): boolean { return this.live && this.focusedValue }
  set focused(value: boolean) {
    this.focusedValue = this.live && value
    if (this.focusedValue) this.arm?.start()
    setCompiledFocus(this.targetValue, this.focusedValue)
  }
  replace(compiled: MayflyCompiledUi): void {
    /* record/map identity fences prevent replacement after one disposal. */
    if (!this.live) return
    setCompiledFocus(this.targetValue, false)
    this.targetValue = compiled
    setCompiledFocus(compiled, this.focusedValue)
  }
  dispose(): void {
    /* every record is removed before another cleanup path can observe it. */
    if (!this.live) return
    this.live = false
    this.arm?.dispose()
    setCompiledFocus(this.targetValue, false)
    this.targetValue = null
    this.focusedValue = false
  }
  swallowsPointer(): boolean {
    return !this.live || this.arm?.swallowsPointer() === true
  }
  hitKind(localX: number, localY: number, width: number, height: number): MayflyPointerHit {
    if (!this.live || this.targetValue === null) return { kind: 'none' }
    if (this.arm?.swallowsPointer() === true) return { kind: 'chrome', targetKey: 'overlay:armed' }
    return normalizePointerHit((this.targetValue.component as PointerSurface).hitKind?.(localX, localY, width, height))
  }
  handlePointer(event: MayflyPointerEvent, width: number, height: number): boolean {
    if (!this.live || this.targetValue === null) return false
    if (this.arm?.swallowsPointer() === true) return true
    return (this.targetValue.component as PointerSurface).handlePointer?.(event, width, height) === true
  }
  beginDrag(localX: number, localY: number, width: number, height: number): ((nextLocalX: number, nextLocalY: number) => boolean) | undefined {
    if (!this.live || this.targetValue === null || this.arm?.swallowsPointer() === true) return undefined
    return (this.targetValue.component as PointerSurface).beginDrag?.(localX, localY, width, height)
  }
  handleWheel(direction: 'up' | 'down', localX: number, localY: number, width: number, height: number): boolean {
    if (!this.live || this.targetValue === null) return false
    return (this.targetValue.component as PointerSurface).handleWheel?.(direction, localX, localY, width, height) === true
  }
  requestBackdropClose(): boolean {
    if (!this.live || !this.dismissible || this.arm?.swallowsPointer() === true) return false
    const surface = this.targetValue?.component as PointerSurface | undefined
    if (surface?.requestBackdropClose !== undefined) return surface.requestBackdropClose()
    return this.onBackdropClose?.() === true
  }
  render(width: number): string[] {
    if (!this.live || this.targetValue === null) return []
    const rows = this.targetValue.component.render(width)
    const height = this.viewport().rows
    if (rows.length <= height) return rows
    return renderLayoutFrame(this.targetValue.component, width, height, this.requestRender).lines
  }
  invalidate(): void { if (this.live) this.targetValue?.component.invalidate() }
  handleInput(data: string): void {
    if (!this.live || this.arm?.swallows(data) === true) return
    if (this.scrollKeys?.(data) === true) return
    this.targetValue?.component.handleInput?.(data)
  }
}

interface PaneRecord {
  entry: MayflyPaneEntry
  readonly interaction: UiSurfaceModel
  readonly runtime: MayflyUiSurfaceRuntime
  readonly component: PaneComponent
  registration: SurfaceRegistration | undefined
  renderScheduled?: boolean
  renderedRevision: number
  /** A views pane with no panel cannot be entered yet, so hidden updates keep compiling until one arrives. */
  panelReady: boolean
}

interface OverlayRecord {
  entry: MayflyOverlayEntry
  readonly interaction: UiSurfaceModel
  readonly runtime: MayflyUiSurfaceRuntime
  readonly component: OverlayComponent
  readonly arm: OverlayArm | undefined
  readonly handle: MayflyOverlayHandle | undefined
  renderScheduled?: boolean
  renderedRevision: number
}

function overlayAnchor(anchor: MayflyOverlayEntry['definition']['anchor']) {
  switch (anchor) {
    case 'top': return 'top-center' as const
    case 'bottom': return 'bottom-center' as const
    case 'left': return 'left-center' as const
    case 'right': return 'right-center' as const
    default: return 'center' as const
  }
}

function focusTarget(entry: SurfaceLaneEntry): MayflyFocusable | null {
  if (entry.focusTarget !== undefined) return entry.focusTarget
  return typeof (entry.component as MayflyFocusable).focused === 'boolean' ? entry.component as MayflyFocusable : null
}

/** Mount the direct registry renderer after theme/components become available. */
export function mountMayflySurfaceRenderer(ctx: OwnerContext, runtime: MayflyTerminalRuntime, contextHints?: MayflyContextHints, images?: MayflyUiImageSource, counters?: MayflyWorkCounters): void {
  const panes = new Map<string, PaneRecord>()
  const overlays = new Map<string, OverlayRecord>()
  /** One timer for every animated pane and overlay of this renderer. */
  const clock = new UiAnimationClock(counters)
  /** One painted-segment cache for every surface this renderer mounts (roadmap D33). */
  const content = new MayflyContentCache()
  /** A measuring caller's sink reaches every surface this renderer compiles; production passes none. */
  const counted = counters === undefined ? {} : { counters }
  /**
   * The components every surface of this renderer paints with, read once. Cordis hands out a new wrapper at every read of
   * a service, and the compile cache reuses a leaf only for the identical components object, so a read per publish
   * would recompile every unchanged leaf. A replaced service re-runs this mount, so the capture cannot outlive its service.
   */
  const components = ctx.mayflyComponents
  let disposed = false
  let pending: SurfaceSnapshot | undefined
  let scheduled = false
  let navigationId: string | undefined

  const currentLayout = () => runtime.mode === 'main'
    ? runtime.surfaces.linearLayout(runtime.columns, runtime.rows)
    : runtime.surfaces.layout(runtime.columns, runtime.rows)

  const paneViewport = (id: string): MayflyUiViewport => runtime.surfaceViewport(id)
  const overlayViewport = (entry: MayflyOverlayEntry): MayflyUiViewport => {
    const percent = (value: string, total: number) => Math.max(1, Math.floor(total * Number.parseFloat(value) / 100))
    const declared = entry.definition.maxHeight
    const rowsFor = (height: number | `${number}%`): number => typeof height === 'string' ? percent(height, runtime.rows) : Math.max(1, Math.floor(height))
    if (entry.definition.presentation === 'editor') {
      const viewport = ctx.mayflyScreen.editorViewport
      const requested = declared === undefined ? Math.max(EDITOR_MIN_ROWS, rowsFor(EDITOR_DEFAULT_MAX_HEIGHT)) : rowsFor(declared)
      return { columns: viewport.columns, rows: Math.max(1, Math.min(viewport.rows, requested)) }
    }
    const requestedRows = rowsFor(declared ?? OVERLAY_DEFAULT_MAX_HEIGHT)
    const width = entry.definition.width ?? OVERLAY_DEFAULT_WIDTH
    const requestedWidth = typeof width === 'string' ? percent(width, runtime.columns) : Math.floor(width)
    const maximum = 100
    const columns = Math.min(runtime.columns, maximum, Math.max(Math.floor(entry.definition.minWidth ?? 1), requestedWidth))
    return { columns: Math.max(1, columns), rows: Math.max(1, Math.min(runtime.rows, requestedRows)) }
  }

  const renderPane = (record: PaneRecord): void => {
    const entry = record.entry
    const node = record.interaction.decisionNode ?? record.interaction.node
    // A views pane is a view of the status row: the lane sizes its panel and owns Esc, and its events stay its own.
    const placement = entry.definition.placement
    const lane = placement === 'views' ? runtime.surfaces.views : undefined
    // A views panel is only painted while its view is entered. A hidden update keeps the last compiled panel; the
    // views subscription below compiles the current node on entry, so a busy hidden pane does no compile work.
    if (lane !== undefined && record.renderedRevision !== -1 && record.panelReady && !(lane.isEntered && lane.active === entry.id)) return
    const compiled = compile(node, 'pane', {
      components,
      colors: ctx.mayflyTheme.colors,
      keymap: ctx.mayflyKeymap,
      viewport: () => lane === undefined ? paneViewport(entry.id) : lane.viewport(),
      mode: runtime.mode,
      emit: record.interaction.emit.bind(record.interaction),
      // A pending decision answers No first; only a bare Esc leaves the pane or the views.
      onEscape: () => record.interaction.decisionNode !== undefined ? record.interaction.answerDecision(false) : lane === undefined ? runtime.releaseSurfaceFocus(entry.id) : lane.leave(),
      escapeHint: lane === undefined ? 'leave' : 'close',
      ...(contextHints === undefined ? {} : { contextHints }),
      interactive: true,
      runtime: record.runtime,
      ...counted,
      // A view's panel carries no frame of its own: its item in the status row is its title.
      ...(lane === undefined ? surfaceTitle(entry, record.interaction) : { viewHints: () => lane.hints() }),
    })
    record.renderedRevision = record.interaction.revision
    if (placement === 'views') {
      if (compiled === null) record.runtime.deactivate()
      record.component.replace(compiled)
      record.component.view!.setPanel(compiled === null ? null : record.component, compiled?.focusTarget == null ? null : record.component, paint => record.runtime.measure(paint))
      record.panelReady = compiled !== null
      runtime.requestRender()
      return
    }
    if (compiled === null) {
      record.runtime.deactivate()
      record.component.replace(null)
      record.registration?.dispose()
      record.registration = undefined
      return
    }
    // A compiled pane always had a node; null nodes returned above.
    record.component.replace(compiled, entry.definition.title === undefined && leadsWithRule(node as MayflyUiNode), endsWithAffordance(node as MayflyUiNode))
    if (record.registration === undefined) {
      record.registration = runtime.surfaces.register({
        id: entry.id,
        ...(entry.definition.title === undefined ? {} : { title: entry.definition.title }),
        placement,
        ...(entry.definition.priority === undefined ? {} : { priority: entry.definition.priority }),
        ...(entry.definition.size === undefined ? {} : { size: entry.definition.size }),
        ...(entry.definition.narrow === undefined ? {} : { narrow: entry.definition.narrow }),
        component: record.component,
        focusTarget: compiled.focusTarget === null ? null : record.component,
      })
    } else record.registration.replace(record.component, compiled.focusTarget === null ? null : record.component, true)
    runtime.requestRender()
  }

  const schedulePane = (record: PaneRecord): void => {
    if (record.renderScheduled === true) return
    record.renderScheduled = true
    queueMicrotask(() => {
      record.renderScheduled = false
      const retained = pending === undefined || pending.panes.some(entry => entry.id === record.entry.id)
      if (!disposed && retained && panes.get(record.entry.id) === record) renderPane(record)
    })
  }

  const addPane = (entry: MayflyPaneEntry): void => {
    let record!: PaneRecord
    const interaction = ctx.mayflyUiInteraction.get('pane', entry.id)!
    // The bottom lane memoizes its painted rows; a moving cell's clock frame must also ask the lane to replan them.
    const requestFrame = entry.definition.placement === 'bottom'
      ? (): void => { runtime.surfaces.animationFrame(); runtime.requestRender() }
      : (): void => { runtime.requestRender() }
    record = { entry, interaction, runtime: new MayflyUiSurfaceRuntime(interaction, () => { record.component.invalidate(); runtime.requestRender() }, clock, images, requestFrame, content), component: new PaneComponent(ctx.mayflyTheme.colors, contextHints?.translate ?? interpolateLocaleMessage), registration: undefined, renderedRevision: -1, panelReady: false }
    panes.set(entry.id, record)
    if (entry.definition.placement === 'views') {
      record.component.view = runtime.surfaces.views.register({
        id: entry.id,
        ...(entry.definition.priority === undefined ? {} : { priority: entry.definition.priority }),
        summary: entry.summary!, // the service publishes null for a view without one
        refresh: () => { if (record.renderedRevision !== record.interaction.revision) renderPane(record) },
      })
    }
    schedulePane(record)
  }

  /* A pending decision replaces the surface content; its node title carries the
     confirm question, which must stay visible instead of the owner title. */
  const surfaceTitle = (entry: { readonly definition: { readonly title?: string | undefined } }, interaction: { readonly decisionNode: unknown }): { readonly title?: string } =>
    entry.definition.title === undefined || interaction.decisionNode !== undefined ? {} : { title: entry.definition.title }

  const addOverlay = (entry: MayflyOverlayEntry): void => {
    let record!: OverlayRecord
    const interaction = ctx.mayflyUiInteraction.get('overlay', entry.id)!
    const surfaceRuntime = new MayflyUiSurfaceRuntime(interaction, () => { record.component.invalidate(); runtime.requestRender() }, clock, images, () => { runtime.requestRender() }, content)
    const arm = entry.definition.armMs === undefined || entry.definition.armMs === 0
      ? undefined
      : new OverlayArm(entry.definition.armMs, () => { record.component.invalidate(); runtime.requestRender() }, ctx.mayflyKeymap)
    const compiled = compile(interaction.decisionNode ?? interaction.node, 'overlay', {
      components,
      colors: ctx.mayflyTheme.colors,
      keymap: ctx.mayflyKeymap,
      viewport: () => overlayViewport(entry),
      mode: runtime.mode,
      emit: interaction.emit.bind(interaction),
      ...(entry.definition.capturing && entry.definition.dismissible !== false ? { onEscape: () => interaction.emit({ kind: 'dismiss', pagePath: [] }), escapeHint: 'close' as const } : {}),
      ...(contextHints === undefined ? {} : { contextHints }),
      ...(arm === undefined ? {} : { extraHints: () => arm.hints() }),
      interactive: entry.definition.capturing === true,
      runtime: surfaceRuntime,
      ...counted,
      ...surfaceTitle(entry, interaction),
    })!
    /* Document-in-flow surfaces keep the page flowing: scroll keys the surface
       does not need page the content region instead of the control list. */
    const scrollKeys = entry.definition.contentScroll === true
      ? (data: string): boolean => {
          const page = Math.max(1, runtime.rows - 4)
          if (matchesKeyAction(ctx.mayflyKeymap, data, ACTION_PAGE_UP)) return runtime.scrollContent('up', page)
          if (matchesKeyAction(ctx.mayflyKeymap, data, ACTION_PAGE_DOWN)) return runtime.scrollContent('down', page)
          if (matchesKeyAction(ctx.mayflyKeymap, data, ACTION_SCROLL_LINE_UP)) return runtime.scrollContent('up', 3)
          if (matchesKeyAction(ctx.mayflyKeymap, data, ACTION_SCROLL_LINE_DOWN)) return runtime.scrollContent('down', 3)
          return false
        }
      : undefined
    const dismissible = entry.definition.capturing === true && entry.definition.dismissible !== false
    const component = new OverlayComponent(compiled, () => overlayViewport(entry), runtime.requestRender, scrollKeys, arm, {
      capturing: entry.definition.capturing === true,
      dismissible,
      contentScroll: entry.definition.contentScroll === true,
      ...(dismissible ? { onBackdropClose: () => { interaction.emit({ kind: 'dismiss', pagePath: [] }); return true } } : {}),
    })
    const handle = entry.definition.presentation === 'editor' ? undefined : runtime.showOverlay(component, {
      width: entry.definition.width ?? OVERLAY_DEFAULT_WIDTH,
      ...(entry.definition.minWidth === undefined ? {} : { minWidth: entry.definition.minWidth }),
      maxWidth: 100,
      maxHeight: entry.definition.maxHeight ?? OVERLAY_DEFAULT_MAX_HEIGHT,
      anchor: overlayAnchor(entry.definition.anchor),
      nonCapturing: !entry.definition.capturing,
    })
    if (entry.hidden) handle?.setHidden(true)
    record = { entry, interaction, runtime: surfaceRuntime, component, arm, handle, renderedRevision: interaction.revision }
    overlays.set(entry.id, record)
  }

  const renderOverlay = (record: OverlayRecord): void => {
    const entry = record.entry
    const compiled = compile(record.interaction.decisionNode ?? record.interaction.node, 'overlay', {
      components,
      colors: ctx.mayflyTheme.colors,
      keymap: ctx.mayflyKeymap,
      viewport: () => overlayViewport(entry),
      mode: runtime.mode,
      emit: record.interaction.emit.bind(record.interaction),
      ...(entry.definition.capturing && entry.definition.dismissible !== false ? { onEscape: () => record.interaction.emit({ kind: 'dismiss', pagePath: [] }), escapeHint: 'close' as const } : {}),
      ...(contextHints === undefined ? {} : { contextHints }),
      ...(record.arm === undefined ? {} : { extraHints: () => record.arm!.hints() }),
      interactive: entry.definition.capturing === true,
      runtime: record.runtime,
      ...counted,
      ...surfaceTitle(entry, record.interaction),
    })!
    record.renderedRevision = record.interaction.revision
    record.component.replace(compiled)
    runtime.requestRender()
  }

  const scheduleOverlay = (record: OverlayRecord): void => {
    if (record.renderScheduled === true) return
    record.renderScheduled = true
    queueMicrotask(() => {
      record.renderScheduled = false
      const retained = pending === undefined || pending.overlays.some(entry => entry.id === record.entry.id)
      if (!disposed && retained && overlays.get(record.entry.id) === record) renderOverlay(record)
    })
  }

  const reconcile = (snapshot: SurfaceSnapshot): void => {
    const paneIds = new Set(snapshot.panes.map(entry => entry.id))
    for (const [id, record] of panes) if (!paneIds.has(id)) {
      const layout = navigationId === id ? currentLayout() : undefined
      const navigationPlacement = layout === undefined
        ? undefined
        : [layout.header, layout.left, layout.right, layout.bottom].find(lane => lane?.active.id === id)?.placement
      record.runtime.dispose()
      record.component.dispose()
      record.registration?.dispose()
      panes.delete(id)
      if (navigationId === id) {
        const layout = currentLayout()
        navigationId = navigationPlacement === undefined
          ? runtime.surfaces.focusedId
          : layout[navigationPlacement]?.active.id ?? runtime.surfaces.focusedId
      }
    }
    for (const entry of snapshot.panes) {
      const record = panes.get(entry.id)
      const interaction = ctx.mayflyUiInteraction.get('pane', entry.id)
      /* A pending snapshot can outlive its model: registration removal
         publishes before the queued drain runs, so a stale entry here may
         already have no interaction model. */
      if (interaction === undefined) {
        if (record !== undefined) {
          record.runtime.dispose()
          record.component.dispose()
          record.registration?.dispose()
          panes.delete(entry.id)
        }
        continue
      }
      if (record === undefined) { addPane(entry); continue }
      if (record.interaction !== interaction) {
        record.runtime.dispose()
        record.component.dispose()
        record.registration?.dispose()
        panes.delete(entry.id)
        addPane(entry)
        continue
      }
      const renderChanged = record.entry.revision !== entry.revision || record.renderedRevision !== record.interaction.revision
      record.entry = entry
      record.component.view?.setSummary(entry.summary ?? null)
      if (renderChanged) schedulePane(record)
    }

    const overlayIds = new Set(snapshot.overlays.map(entry => entry.id))
    for (const [id, record] of [...overlays].reverse()) if (!overlayIds.has(id)) {
      record.runtime.dispose()
      record.component.dispose()
      record.handle?.hide()
      overlays.delete(id)
    }
    for (const entry of [...snapshot.overlays].sort((left, right) => left.order - right.order)) {
      const record = overlays.get(entry.id)
      const interaction = ctx.mayflyUiInteraction.get('overlay', entry.id)
      if (interaction === undefined) {
        if (record !== undefined) {
          record.runtime.dispose()
          record.component.dispose()
          record.handle?.hide()
          overlays.delete(entry.id)
        }
        continue
      }
      if (record === undefined) { addOverlay(entry); continue }
      if (record.interaction !== interaction) {
        record.runtime.dispose()
        record.component.dispose()
        record.handle?.hide()
        overlays.delete(entry.id)
        addOverlay(entry)
        continue
      }
      const renderChanged = record.entry.revision !== entry.revision || record.renderedRevision !== record.interaction.revision
      const focusChanged = record.entry.focusRevision !== entry.focusRevision
      record.entry = entry
      record.handle?.setHidden(entry.hidden)
      if (focusChanged) record.handle?.focus()
      if (renderChanged) scheduleOverlay(record)
    }
    const editor = [...overlays.values()].filter(record => record.entry.definition.presentation === 'editor' && !record.entry.hidden).toSorted((left, right) => left.entry.order - right.entry.order).at(-1)
    for (const record of overlays.values()) {
      if (record.entry.hidden || (record.entry.definition.presentation === 'editor' && record !== editor)) {
        record.runtime.pauseAnimation()
        record.component.invalidate()
      }
    }
    const occupied = editor !== undefined
    if (occupied !== editorOccupied) {
      editorOccupied = occupied
      ctx.emit('mayfly/editor-slot-swapped', occupied)
    }
    // A panel stands in for the editor and the status rows, whatever its root node is (a plain stack, an empty state, a
    // surface); only a decision card (a lane) keeps the status rows.
    const root = editor?.interaction.node
    const panel = editor !== undefined && (root?.kind !== 'surface' || root.chrome !== 'lane' || root.coverStatus === true)
    if (panel !== panelOpen) {
      panelOpen = panel
      ctx.mayflyScreen.setStatusHidden(panel)
      ctx.emit('mayfly/panel-open-changed', panel)
    }
    ctx.mayflyScreen.setEditorReplacement(editor?.component ?? null)
    ctx.mayflyUiInteraction.setNotificationVisibility(!occupied)
  }

  const drain = (): void => {
    scheduled = false
    if (disposed) return
    const snapshot = pending!
    pending = undefined
    reconcile(snapshot)
  }
  const schedule = (snapshot: SurfaceSnapshot): void => {
    pending = snapshot
    if (!scheduled) { scheduled = true; queueMicrotask(drain) }
  }
  const navigate = (direction: -1 | 1): boolean => {
    if (runtime.hasCapturingOverlay()) return false
    const layout = currentLayout()
    // SurfaceManager owns globally unique ids, each in exactly one lane.
    const entries = [layout.header, layout.left, layout.right, layout.bottom].flatMap(lane =>
      lane === undefined ? [] : lane.entries.flatMap(entry => {
        return focusTarget(entry) === null ? [] : [{ lane, entry }]
      }),
    )
    // The views come first, followed by interactive panes.
    const stops = [
      ...(runtime.surfaces.views.enterable ? [{ id: VIEWS_FOCUS_ID, go: () => { runtime.surfaces.views.enter() } }] : []),
      ...entries.map(({ lane, entry }) => ({ id: entry.id, go: () => { runtime.surfaces.activate(lane.placement, entry.id); runtime.setFocus(focusTarget(entry)!) } })),
    ]
    if (stops.length === 0) return false
    const currentId = runtime.surfaces.focusedId ?? navigationId
    const current = stops.findIndex(item => item.id === currentId)
    const next = current < 0 ? (direction > 0 ? 0 : stops.length - 1) : current + direction
    if (next < 0 || next >= stops.length) {
      /* reaching the boundary after a focused surface always has an id. */
      if (runtime.surfaces.focusedId !== undefined) runtime.releaseSurfaceFocus(runtime.surfaces.focusedId)
      navigationId = undefined
      return true
    }
    const selected = stops[next]!
    navigationId = selected.id
    ctx.mayflyScreen.abandonSearch()
    selected.go()
    return true
  }
  ctx.effect(() => ctx.mayflyScreen.setSurfaceCycleHandler?.(navigate) ?? (() => {}))
  // On the alternate screen the stream is scrolled by the screen: a view scrolled away from the tail has a chip in the
  // notification pane. It counts the turns of the agent loop that began below the view, and with none it is the way back
  // to the bottom. The pane draws it; this announces its words whenever they change.
  let stopTailWatch: (() => void) | undefined
  if (runtime.contentTail() !== undefined) {
    const translate = contextHints?.translate ?? interpolateLocaleMessage
    /** The newest turn the slots held the last time the view was at the tail: what a view that leaves it has not seen. */
    let seen = 0
    let announced: string | undefined
    const key = (): string => {
      const keys = ctx.mayflyKeymap.getKeys?.(ACTION_END) ?? []
      return keys.length === 0 ? 'End' : keys.map(displayKey).join('/')
    }
    const label = (): string | undefined => {
      const tail = runtime.contentTail()
      const latest = ctx.mayflyScreen.contentTurns()
      if (tail === undefined || !tail.away) { seen = latest; return undefined }
      const turns = Math.max(0, latest - seen)
      // A marker for the messages that arrived while the view was away takes the key first: it is where End goes.
      if (ctx.mayflyScreen.contentMarked()) return translate('New messages · {key}', { key: key() })
      return turns === 0 ? translate('Back to bottom · {key}', { key: key() }) : translate(turns === 1 ? '{count} new turn · {key}' : '{count} new turns · {key}', { count: turns, key: key() })
    }
    const announce = (): void => {
      const next = label()
      if (next === announced) return
      announced = next
      // The layout that found the change is still painting: the pane publishes after it.
      queueMicrotask(() => { if (!disposed) ctx.emit('mayfly/content-tail-changed', next) })
    }
    stopTailWatch = runtime.watchContentTail(announce)
    const offTurns = ctx.mayflyScreen.onContentTurns(announce)
    const stopWatch = stopTailWatch
    stopTailWatch = () => { stopWatch(); offTurns() }
  }
  let editorOccupied = false
  let panelOpen = false
  const publish = (): void => schedule({
    panes: ctx.mayflyUiInteraction.panes().toSorted((left, right) => (left.definition.priority ?? 0) - (right.definition.priority ?? 0) || left.id.localeCompare(right.id)),
    overlays: ctx.mayflyUiInteraction.overlays().toSorted((left, right) => left.order - right.order),
  })
  const offInteraction = ctx.mayflyUiInteraction.subscribe(publish)
  publish()
  // Node slots compile through this renderer's dependencies and its one clock; a rebound key or a new locale repaints them.
  ctx.effect(() => ctx.mayflyScreen.bindNodeSlots({
    interaction: ctx.mayflyUiInteraction, components, colors: ctx.mayflyTheme.colors, keymap: ctx.mayflyKeymap,
    mode: runtime.mode, requestRender: () => { runtime.requestRender() }, clock, content, ...(contextHints === undefined ? {} : { contextHints }), ...(images === undefined ? {} : { images }),
    ...counted,
  }))
  // The views lane paints and focuses through this renderer's colors, keymap, and terminal.
  const views = runtime.surfaces.views
  ctx.effect(() => views.subscribe(() => {
    if (!views.isEntered || views.active === undefined) return
    const record = panes.get(views.active)
    if (record !== undefined) schedulePane(record)
  }))
  ctx.effect(() => runtime.surfaces.views.bind({
    colors: ctx.mayflyTheme.colors,
    keymap: ctx.mayflyKeymap,
    translate: contextHints?.translate ?? interpolateLocaleMessage,
    glyphs: components.presentation?.glyphs,
    focus: component => { ctx.mayflyScreen.abandonSearch(); runtime.setFocus(component) },
    release: () => { runtime.releaseSurfaceFocus(VIEWS_FOCUS_ID) },
    requestRender: () => { runtime.requestRender() },
    viewport: () => ({ columns: runtime.columns, rows: runtime.rows }),
  }))
  ctx.effect(() => () => {
    disposed = true
    clock.dispose()
    content.clear()
    stopTailWatch?.()
    offInteraction()
    for (const record of [...overlays.values()].reverse()) {
      record.runtime.dispose()
      record.component.dispose()
      record.handle?.hide()
    }
    for (const record of panes.values()) {
      record.runtime.dispose()
      record.component.dispose()
      record.registration?.dispose()
    }
    overlays.clear()
    ctx.mayflyScreen.setEditorReplacement(null)
    ctx.mayflyUiInteraction.setNotificationVisibility(false)
    if (editorOccupied) ctx.emit('mayfly/editor-slot-swapped', false)
    if (panelOpen) { ctx.mayflyScreen.setStatusHidden(false); ctx.emit('mayfly/panel-open-changed', false) }
    panes.clear()
    pending = undefined
  })
}
