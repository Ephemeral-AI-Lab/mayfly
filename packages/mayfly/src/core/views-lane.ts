/**
 * The views lane: the views of the status row. A view is a `mayflyPanes` pane with `placement: 'views'`; the lane has no
 * rows of its own. Each view's summary joins the status row as a status entry, and the row stays as it is while a view
 * is entered: the footer marks the active item in it, and the panel opens under the row. The lane's one focusable
 * component carries the keys: `←`/`→` switch views, `Esc` (through the panel's own unhandled-escape path) returns to the prompt, and every other
 * key reaches the active panel. The lane is plain state plus painting: the renderer binds its host (colors, keymap,
 * focus, and the viewport) and the surface manager owns the focus id. Registrations carry no renderer objects.
 *
 * @module @ephemeral-ai/mayfly/core/views-lane
 */
import { equalPaneSummary, type MayflyStatusEntry, type MayflyStatusNode } from '@ephemeral-ai/mayfly-ui'
import { interpolateLocaleMessage, type MayflyTranslate } from '../frontend/locale.ts'
import {
  ACTION_CANCEL,
  ACTION_INTERRUPT,
  ACTION_MOVE_DOWN,
  ACTION_MOVE_UP,
  ACTION_NEXT_TAB,
  ACTION_PREV_TAB,
  ACTION_SEGMENT_LEFT,
  ACTION_SEGMENT_RIGHT,
  ACTION_SUBMIT,
  displayKey,
  keyActionKeys,
} from './key-actions.ts'
import { matchesKeyAction } from './key-matching.ts'
import { normalizePointerHit, type MayflyPointerEvent, type MayflyPointerHit, type MayflyPointerTarget } from './mouse.ts'
import type { MayflyGlyphMode } from './glyphs.ts'
import { renderHintRow, renderOverflowRow, type HintPart } from './ui-patterns.ts'
import { blankRows, concatRows, mapRows, sliceRows } from './ui-rows.ts'
import type { MayflyComponent, MayflyFocusable, MayflyKeymap, MayflySemanticColors } from './types.ts'
import { sliceByColumn, visibleWidth } from './width.ts'

/** The id under which the surface manager records the lane's focus (`SurfaceManager.focusedId`); no pane id can spell it. */
export const VIEWS_FOCUS_ID = '@views'
/** The smallest the entered lane gets: four panel rows. */
const VIEWS_MIN_ROWS = 4
/** Upper cap on the entered lane height so tall terminals never open an oversized bottom drawer. */
const VIEWS_MAX_ROWS = 12

/** What a view puts in the status row: a motion-free status node. */
interface ViewSummary {
  readonly node: MayflyStatusNode
}

/** A view's declaration. */
interface ViewContribution {
  readonly id: string
  readonly priority?: number
  readonly summary: ViewSummary | null
  /**
   * Bring the panel up to date with its owner's latest state. The lane calls it, synchronously, before the panel takes
   * focus: a hidden view keeps its last compiled panel, and focusing that stale panel against newer state would fail.
   */
  readonly refresh?: () => void
}

/** One live view as the lane keeps it. */
interface ViewState {
  readonly id: string
  readonly priority: number
  summary: ViewSummary | null
  /** A lane-wide serial of the summary: unique across removals, so a status cache keyed by it never goes stale. */
  summarySerial: number
  panel: MayflyComponent | null
  focusTarget: MayflyFocusable | null
  /** Paints the panel to learn its height with no clock armed, while another view is on show. */
  measure: PanelMeasure | undefined
  readonly refresh: (() => void) | undefined
}

/** Paint a panel to learn its size: it arms no clock and leaves no mark (`MayflyUiSurfaceRuntime.measure`). */
type PanelMeasure = <Result>(paint: () => Result) => Result

/** A view's slot in the lane. */
export interface ViewRegistration {
  readonly disposed: boolean
  /** Replace the item the view has in the status row; `null` takes the view out of the row. Identity-equal summaries change nothing. */
  setSummary(summary: ViewSummary | null): void
  /**
   * Replace the panel and its focus target; a view with no panel, or none to focus, is in the row but cannot be entered.
   * `measure` paints the panel to learn its height while another view is on show (the lane keeps one height for all).
   */
  setPanel(panel: MayflyComponent | null, focusTarget: MayflyFocusable | null, measure?: PanelMeasure): void
  dispose(): void
}

/** What the renderer lends the lane while it is mounted. */
export interface ViewsLaneHost {
  readonly colors: MayflySemanticColors
  readonly keymap?: MayflyKeymap | undefined
  readonly translate?: MayflyTranslate | undefined
  readonly glyphs?: MayflyGlyphMode | undefined
  /** Move focus to the lane's component (through the surface manager's focus bookkeeping). */
  focus(component: MayflyFocusable): void
  /** Hand focus back to what held it before the lane was entered. */
  release(): void
  requestRender(): void
  /** The terminal's size; the entered lane takes at most a third of its rows, capped at {@link VIEWS_MAX_ROWS}. */
  viewport(): { readonly columns: number, readonly rows: number }
}

/** Where keyboard focus sits while a view is entered: inside the active panel or on the view-pane options strip. */
export type ViewsFocusZone = 'panel' | 'tabs'

/** The footer's read-only window onto the lane. */
export interface MayflyViewsSource {
  /** The summaries of the status row as status entries (id `views/<id>`, left band), in the lane's order. */
  statusEntries(): readonly MayflyStatusEntry[]
  /** Whether a view is entered: its panel opens under the status row. */
  readonly isEntered: boolean
  /** The id of the active view (the one entered, or last entered) while it is still enterable. */
  readonly active: string | undefined
  /** Whether entered focus is inside the active panel or stepped up onto the view-pane options strip. */
  readonly focusZone?: ViewsFocusZone
  /** Listen to any change of the lane (summaries, panels, entered state); the listener reads the lane again. */
  subscribe(listener: () => void): () => void
}

/** A hint the renderer adds to a view panel's key row. */
export interface ViewHint {
  readonly id: string
  readonly keys: string
  readonly label: string
}

function fit(row: string, width: number): string {
  return visibleWidth(row) <= width ? row : sliceByColumn(row, 0, width, true)
}

/** The lane's focusable component: its rows are the strip, the rule, and the active panel; its keys are the lane's. */
class ViewsComponent implements MayflyFocusable {
  private focusedValue = false

  constructor(private readonly lane: ViewsLane) {}

  get focused(): boolean { return this.focusedValue }
  set focused(value: boolean) {
    this.focusedValue = value
    this.lane.syncFocus(value)
  }

  render(width: number): string[] { return [...(this.lane.panel(width) ?? [])] }
  invalidate(): void { this.lane.invalidate() }
  handleInput(data: string): void { this.lane.handleInput(data) }
}

/**
 * The lane. Views sort by priority (lower first), then id; a view is *in the row* with a summary and *enterable* with a
 * summary, a panel, and a focus target. State changes bump {@link ViewsLane.revision} and ask the host for a repaint.
 */
export class ViewsLane implements MayflyViewsSource {
  /** The component the surface manager recognizes as the lane's focus. */
  readonly component: MayflyFocusable = new ViewsComponent(this)
  private readonly views = new Map<string, ViewState>()
  private host: ViewsLaneHost | undefined
  private revisionValue = 0
  private serial = 0
  private entered = false
  private zone: ViewsFocusZone = 'panel'
  private activeId: string | undefined
  /** Where the active view sorted, so a vanished view hands over to the one now at its place. */
  private activeAt: { readonly priority: number, readonly id: string } | undefined
  private statusMemo: { readonly revision: number, readonly entries: readonly MayflyStatusEntry[] } | undefined
  /** The other views' heights at one size and lane revision, measured once. */
  private heights: { readonly key: string, readonly rows: Map<string, number> } | undefined

  /** Counts every change of the views, their summaries and panels, and the entered state. */
  get revision(): number { return this.revisionValue }

  /** Whether a view is entered: its panel opens under the status row and the lane holds focus. */
  get isEntered(): boolean { return this.entered }

  /** Whether entered focus is inside the active panel (`panel`) or on the view-pane options strip (`tabs`). */
  get focusZone(): ViewsFocusZone { return this.zone }

  private readonly enteredListeners = new Set<(entered: boolean) => void>()

  /**
   * Listen to the lane being entered and left.
   * @param listener - called with whether a view is entered, once per change.
   * @returns the disposer.
   */
  onEnteredChange(listener: (entered: boolean) => void): () => void {
    this.enteredListeners.add(listener)
    return () => { this.enteredListeners.delete(listener) }
  }

  private readonly changeListeners = new Set<() => void>()

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener)
    return () => { this.changeListeners.delete(listener) }
  }

  private announceEntered(): void {
    for (const listener of [...this.enteredListeners]) listener(this.entered)
  }

  /** Whether any view could be entered now. */
  get enterable(): boolean { return this.host !== undefined && this.tabs().length > 0 }

  /** The id of the view that is entered (or was last), when it is still enterable. */
  get active(): string | undefined { return this.activeView()?.id }

  /**
   * Lend the lane the renderer's colors, keymap, focus, and viewport. Unbinding leaves an entered view.
   * @param host - what the lane paints and focuses with.
   * @returns the disposer; a later bind replaces this host, so a stale disposer does nothing.
   */
  bind(host: ViewsLaneHost): () => void {
    this.host = host
    this.changed()
    return () => {
      if (this.host !== host) return
      this.leave()
      this.host = undefined
    }
  }

  /**
   * Add a view.
   * @param contribution - the view's id, priority, and first summary.
   * @returns the registration; disposing it removes the view and, when it was entered, moves on or leaves.
   * @throws Error for an id that is already registered.
   */
  register(contribution: ViewContribution): ViewRegistration {
    if (this.views.has(contribution.id)) throw new Error(`Duplicate view id: ${contribution.id}`)
    const state: ViewState = {
      id: contribution.id,
      priority: Number.isFinite(contribution.priority) ? Math.floor(contribution.priority!) : 0,
      summary: contribution.summary,
      summarySerial: ++this.serial,
      panel: null,
      focusTarget: null,
      measure: undefined,
      refresh: contribution.refresh,
    }
    this.views.set(state.id, state)
    this.changed()
    let disposed = false
    return {
      get disposed() { return disposed },
      setSummary: summary => {
        // Equal content in a fresh object is no change: no serial bump, no lane settle, no footer repaint.
        if (disposed || equalPaneSummary(state.summary, summary)) return
        state.summary = summary
        state.summarySerial = ++this.serial
        this.settle()
      },
      setPanel: (panel, focusTarget, measure) => {
        state.measure = measure
        if (disposed || (state.panel === panel && state.focusTarget === focusTarget)) return
        state.panel = panel
        state.focusTarget = focusTarget
        this.settle()
      },
      dispose: () => {
        if (disposed) return
        disposed = true
        this.views.delete(state.id)
        this.settle()
      },
    }
  }

  /** Whether entering `id` (or the active/first view when omitted) can succeed right now. */
  canEnter(id?: string): boolean {
    if (this.host === undefined) return false
    const tabs = this.tabs()
    return id === undefined ? tabs.length > 0 : tabs.some(view => view.id === id)
  }

  /**
   * Enter a view: its panel opens under the status row and takes focus.
   * @param id - the view; absent means the first enterable one (or the one already active).
   * @returns whether a view was entered.
   */
  enter(id?: string): boolean {
    const host = this.host
    if (host === undefined) return false
    const tabs = this.tabs()
    const target = id === undefined ? tabs.find(view => view.id === this.activeId) ?? tabs[0] : tabs.find(view => view.id === id)
    if (target === undefined) return false
    const wasEntered = this.entered
    const wasTabs = this.zone === 'tabs'
    this.zone = 'panel'
    this.moveActive(target.id)
    this.entered = true
    if (wasEntered && wasTabs) this.syncFocus(this.component.focused)
    this.changed()
    if (!wasEntered) {
      host.focus(this.component)
      this.announceEntered()
    }
    return true
  }

  /** Return focus to where it was before the lane was entered. */
  leave(): void {
    if (!this.entered) return
    this.entered = false
    this.zone = 'panel'
    this.heights = undefined
    this.changed()
    // Announced first: what takes the focus back says so itself, and has the last word.
    this.announceEntered()
    this.host?.release()
  }

  /**
   * Leave an entered view unless the active panel blocks leaving (active editing or open confirmation).
   * @returns whether the lane was entered and left cleanly.
   */
  leaveIfAllowed(): boolean {
    if (!this.entered) return false
    if (this.blocksPointerLeave(this.activeView())) return false
    this.leave()
    return true
  }

  /**
   * Handle a pointer click on a status-row view summary (`views/<viewId>`):
   * refuses switching while the active view blocks leaving (e.g. open confirmation or edit mode),
   * toggles closed when clicking the already-active entered view, otherwise enters or switches to `viewId`.
   * @param viewId - view id without the `views/` status prefix.
   * @returns whether the click was handled.
   */
  clickSummary(viewId: string): boolean {
    if (this.host === undefined) return false
    const target = this.tabs().find(view => view.id === viewId)
    if (target === undefined) return false
    if (this.entered) {
      if (this.blocksPointerLeave(this.activeView())) return false
      if (this.activeId === viewId) {
        this.leave()
        return true
      }
      this.zone = 'panel'
      this.moveActive(viewId)
      this.changed()
      return true
    }
    return this.enter(viewId)
  }

  /** Whether a pointer click outside the active view must stay blocked (editing or confirmation open). */
  blocksPointerLeave(active: ViewState | undefined = this.entered ? this.activeView() : undefined): boolean {
    if (!this.entered || active === undefined || this.zone === 'tabs') return false
    const focus = active.focusTarget?.captureFocusIdentity?.()
    return focus?.editing === true || focus?.controlId.startsWith('mayfly.decision.') === true
  }

  /** Classify a pointer position inside the entered view's panel. */
  hitPanelKind(localX: number, localY: number, width: number, height: number): MayflyPointerHit {
    const target = this.activePointerTarget()
    if (target?.hitKind === undefined) return { kind: 'none' }
    return normalizePointerHit(target.hitKind(localX, localY, width, height))
  }

  /** Dispatch a pointer click to the entered view's active panel. */
  handlePanelPointer(event: MayflyPointerEvent, width: number, height: number): boolean {
    const target = this.activePointerTarget()
    if (target?.handlePointer === undefined) return false
    if (this.zone === 'tabs') {
      this.zone = 'panel'
      this.syncFocus(this.component.focused)
      this.changed()
    }
    return target.handlePointer(event, width, height) === true
  }

  /** Begin an interactive drag gesture (scrollbar scrubbing) inside the entered view's active panel. */
  beginPanelDrag(localX: number, localY: number, width: number, height: number): ((nextLocalX: number, nextLocalY: number) => boolean) | undefined {
    const target = this.activePointerTarget()
    if (target?.beginDrag === undefined) return undefined
    if (this.zone === 'tabs') {
      this.zone = 'panel'
      this.syncFocus(this.component.focused)
      this.changed()
    }
    return target.beginDrag(localX, localY, width, height)
  }

  /** Dispatch a vertical wheel step to the entered view's active panel. */
  handlePanelWheel(direction: 'up' | 'down', localX: number, localY: number, width: number, height: number): boolean {
    const target = this.activePointerTarget()
    return target?.handleWheel?.(direction, localX, localY, width, height) === true
  }

  private activePointerTarget(): MayflyPointerTarget | undefined {
    const active = this.entered ? this.activeView() : undefined
    if (active === undefined) return undefined
    const panel = active.panel as MayflyPointerTarget | null
    if (panel !== null && (panel.hitKind !== undefined || panel.handlePointer !== undefined || panel.handleWheel !== undefined)) return panel
    const focus = active.focusTarget as MayflyPointerTarget | null
    if (focus !== null && (focus.hitKind !== undefined || focus.handlePointer !== undefined || focus.handleWheel !== undefined)) return focus
    return undefined
  }

  /** The surface manager calls this when focus moved off the lane by any other path. */
  focusLost(): void {
    if (!this.entered) return
    this.entered = false
    this.zone = 'panel'
    this.heights = undefined
    this.changed()
    this.announceEntered()
  }

  /**
   * Move to a neighboring view; a boundary stays where it is.
   * @param delta - `-1` for the previous view, `1` for the next.
   * @returns whether the active view changed.
   */
  switchView(delta: -1 | 1): boolean {
    const tabs = this.tabs()
    const index = tabs.findIndex(view => view.id === this.activeId)
    const target = tabs[index + delta]
    if (index < 0 || target === undefined) return false
    this.moveActive(target.id)
    this.changed()
    return true
  }

  /** Drop what the panels cached; the next paint rebuilds from scratch. */
  invalidate(): void {
    this.heights = undefined
    for (const view of this.views.values()) view.panel?.invalidate()
  }

  /** Whether horizontal arrows belong to the active panel (or there is no second view to switch to). */
  private blocksSwitch(active: ViewState | undefined): boolean {
    if (this.tabs().length <= 1) return true
    const focus = active?.focusTarget?.captureFocusIdentity?.()
    return focus?.editing === true || focus?.horizontal === true || focus?.controlId.startsWith('mayfly.decision.') === true
  }

  /** The `←/→ items` hint of an entered panel, when there is more than one view to switch to. */
  hints(): readonly ViewHint[] {
    const keymap = this.host?.keymap
    const left = keyActionKeys(keymap, ACTION_SEGMENT_LEFT)[0]
    const right = keyActionKeys(keymap, ACTION_SEGMENT_RIGHT)[0]
    if (this.blocksSwitch(this.entered ? this.activeView() : undefined) || left === undefined || right === undefined) return []
    return [{ id: 'views', keys: `${displayKey(left)}/${displayKey(right)}`, label: 'items' }]
  }

  /** The panel's viewport while entered: the terminal's width and up to a third of its rows (capped at {@link VIEWS_MAX_ROWS}). */
  viewport(): { readonly columns: number, readonly rows: number } {
    const size = this.host?.viewport() ?? { columns: 1, rows: 1 }
    return { columns: Math.max(1, size.columns), rows: Math.max(1, this.laneRows(size.rows)) }
  }

  statusEntries(): readonly MayflyStatusEntry[] {
    if (this.statusMemo?.revision === this.revisionValue) return this.statusMemo.entries
    const entries = this.inRow().map((view): MayflyStatusEntry => Object.freeze({
      id: `views/${view.id}`,
      definition: Object.freeze({ id: `views/${view.id}`, priority: view.priority, band: 'left' as const }),
      node: view.summary!.node,
      revision: view.summarySerial,
    }))
    this.statusMemo = { revision: this.revisionValue, entries }
    return entries
  }

  panel(width: number): readonly string[] | undefined {
    const host = this.host
    const active = this.entered ? this.activeView() : undefined
    if (host === undefined || active === undefined) return undefined
    const available = Math.max(1, Math.floor(width))
    const viewportRows = host.viewport().rows
    const budget = Math.max(1, this.laneRows(viewportRows))
    // Pad to the tallest current sibling view so `←/→` never jumps, without latching stale peaks across collapse or exit.
    const key = `${String(available)}|${String(viewportRows)}`
    const base = mapRows(active.panel!.render(available), row => fit(row, available))
    const stripHint = this.zone === 'tabs' ? this.stripHintRow(available) : undefined
    const combined = stripHint === undefined ? base : concatRows(base, [fit(stripHint, available)])
    const others = this.othersHeight(active, available, key)
    const rows = combined.length >= others ? combined : concatRows(combined, blankRows(others - combined.length))
    const body = rows.length <= budget || budget <= 1
      ? sliceRows(rows, 0, budget)
      : concatRows(sliceRows(rows, 0, budget - 1), [fit(host.colors.muted(renderOverflowRow(rows.length - budget + 1, host.translate ?? interpolateLocaleMessage)), available)])
    return body
  }

  /** One-row key hint shown while focus sits on the view-pane options strip (`zone === 'tabs'`). */
  private stripHintRow(width: number): string | undefined {
    const host = this.host!
    const keymap = host.keymap
    const translate = host.translate ?? interpolateLocaleMessage
    const left = keyActionKeys(keymap, ACTION_SEGMENT_LEFT)[0]
    const right = keyActionKeys(keymap, ACTION_SEGMENT_RIGHT)[0]
    const down = keyActionKeys(keymap, ACTION_MOVE_DOWN)[0]
    const accept = keyActionKeys(keymap, ACTION_SUBMIT)[0]
    const up = keyActionKeys(keymap, ACTION_MOVE_UP)[0]
    const cancel = keyActionKeys(keymap, ACTION_CANCEL)[0]
    const parts: HintPart[] = []
    if (this.tabs().length > 1 && left !== undefined && right !== undefined) {
      parts.push({ keys: `${displayKey(left)}/${displayKey(right)}`, label: translate('items') })
    }
    const openKeys = [down, accept].filter((key): key is string => key !== undefined).map(displayKey)
    if (openKeys.length > 0) parts.push({ keys: openKeys.join('/'), label: translate('open') })
    const leaveKeys = [up, cancel].filter((key): key is string => key !== undefined).map(displayKey)
    if (leaveKeys.length > 0) parts.push({ keys: leaveKeys.join('/'), label: translate('leave') })
    if (parts.length === 0) return undefined
    const labeled = renderHintRow(parts, host.colors)
    if (visibleWidth(labeled) <= width) return labeled
    const compact = renderHintRow(parts.map(part => ({ keys: part.keys })), host.colors)
    return visibleWidth(compact) <= width ? compact : undefined
  }

  /** The tallest of the other enterable views at this size, each measured once per size and lane revision. */
  private othersHeight(active: ViewState, width: number, size: string): number {
    const key = `${size}|${String(this.revisionValue)}`
    if (this.heights?.key !== key) this.heights = { key, rows: new Map() }
    let tallest = 0
    for (const view of this.tabs()) {
      if (view === active) continue
      let rows = this.heights.rows.get(view.id)
      if (rows === undefined) {
        // A view off screen paints unfocused, so without the one hint row (it sheds, never wraps) it shows once entered.
        const paint = (): number => view.panel!.render(width).length + 1
        rows = view.measure === undefined ? paint() : view.measure(paint)
        this.heights.rows.set(view.id, rows)
      }
      tallest = Math.max(tallest, rows)
    }
    return tallest
  }

  /**
   * The component's key route: inside a panel `↑` at the top boundary steps focus up to the view-pane options strip
   * (`zone === 'tabs'`), where `←/→` switch views, `↓/Enter` re-enters the panel, and a second `↑` (or `Esc`) leaves
   * views and returns focus to the editor.
   */
  handleInput(data: string): void {
    const active = this.entered ? this.activeView() : undefined
    if (active === undefined) return
    const keymap = this.host?.keymap
    if (this.zone === 'tabs') {
      if (matchesKeyAction(keymap, data, ACTION_MOVE_UP) || matchesKeyAction(keymap, data, ACTION_CANCEL) || matchesKeyAction(keymap, data, ACTION_INTERRUPT)) {
        this.leave()
        return
      }
      if (matchesKeyAction(keymap, data, ACTION_SEGMENT_LEFT) || matchesKeyAction(keymap, data, ACTION_PREV_TAB)) {
        this.switchView(-1)
        return
      }
      if (matchesKeyAction(keymap, data, ACTION_SEGMENT_RIGHT) || matchesKeyAction(keymap, data, ACTION_NEXT_TAB)) {
        this.switchView(1)
        return
      }
      if (matchesKeyAction(keymap, data, ACTION_MOVE_DOWN) || matchesKeyAction(keymap, data, ACTION_SUBMIT)) {
        this.zone = 'panel'
        this.syncFocus(this.component.focused)
        this.changed()
      }
      return
    }
    if (!this.blocksSwitch(active)) {
      if (matchesKeyAction(keymap, data, ACTION_SEGMENT_LEFT) || matchesKeyAction(keymap, data, ACTION_PREV_TAB)) { this.switchView(-1); return }
      if (matchesKeyAction(keymap, data, ACTION_SEGMENT_RIGHT) || matchesKeyAction(keymap, data, ACTION_NEXT_TAB)) { this.switchView(1); return }
    }
    if (matchesKeyAction(keymap, data, ACTION_MOVE_UP) && !this.blocksPointerLeave(active)) {
      active.focusTarget!.handleInput?.(data)
      if (this.entered && this.activeView() === active && !this.blocksPointerLeave(active) && active.focusTarget!.lastInputIdle !== false) {
        this.zone = 'tabs'
        this.syncFocus(this.component.focused)
        this.changed()
      }
      return
    }
    active.focusTarget!.handleInput?.(data)
  }

  /** Mirror the component's focus onto the active panel's focus target (blurred while on the view-pane options strip). */
  syncFocus(focused: boolean): void {
    // Focus lands on a current panel: the compile a hidden view skipped happens before the panel takes it.
    if (focused) this.activeView()?.refresh?.()
    const target = this.activeView()?.focusTarget
    if (target !== null && target !== undefined) target.focused = focused && this.zone === 'panel'
  }

  private laneRows(terminalRows: number): number {
    return Math.min(VIEWS_MAX_ROWS, Math.max(VIEWS_MIN_ROWS, Math.floor(terminalRows / 3)))
  }

  private inRow(): ViewState[] {
    return [...this.views.values()]
      .filter(view => view.summary !== null)
      .toSorted((left, right) => left.priority - right.priority || (left.id < right.id ? -1 : 1))
  }

  private tabs(): ViewState[] {
    return this.inRow().filter(view => view.panel !== null && view.focusTarget !== null)
  }

  private activeView(): ViewState | undefined {
    return this.tabs().find(view => view.id === this.activeId)
  }

  private moveActive(id: string): void {
    if (this.activeId === id) return
    const previous = this.activeView()
    if (previous?.focusTarget != null) previous.focusTarget.focused = false
    this.activeId = id
    const view = this.views.get(id)!
    this.activeAt = { priority: view.priority, id }
    this.syncFocus(this.component.focused)
  }

  /** A view changed shape: keep the active view enterable, or move on to the view now at its place, or leave. */
  private settle(): void {
    if (this.entered && this.activeView() === undefined) {
      const tabs = this.tabs()
      const next = tabs.find(view => this.follows(view)) ?? tabs.at(-1)
      if (next === undefined) {
        this.entered = false
        this.zone = 'panel'
        this.heights = undefined
        this.changed()
        this.host?.release()
        this.announceEntered()
        return
      }
      this.activeId = next.id
      this.activeAt = { priority: next.priority, id: next.id }
      this.syncFocus(this.component.focused)
    }
    this.changed()
  }

  /** Whether a view sorts at or after the place the active view held. */
  private follows(view: ViewState): boolean {
    const at = this.activeAt
    return at === undefined || view.priority > at.priority || (view.priority === at.priority && view.id >= at.id)
  }

  private changed(): void {
    this.revisionValue += 1
    this.statusMemo = undefined
    this.host?.requestRender()
    for (const listener of [...this.changeListeners]) listener()
  }
}
