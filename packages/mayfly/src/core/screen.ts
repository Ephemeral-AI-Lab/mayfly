/**
 * `ctx.mayflyScreen` service: the L1 component-mounting contract, delegating
 * to the L0 terminal runtime.
 *
 * @module @ephemeral-ai/mayfly/core/screen
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { GutterComponent } from './gutter.ts'
import { NodeSlotHost, type MayflyNodeSlot, type MayflyNodeSlotCompiler, type MayflyNodeSlotOptions } from './node-slot.ts'
import { SearchLine, type MayflySearchLine, type MayflySearchLineOptions } from './search-line.ts'
import { concatRows } from './ui-rows.ts'
import type { MayflyContentTail, MayflyTerminalRuntime } from './terminal.ts'
import type { MayflyViewsSource } from './views-lane.ts'
import type { MayflyComponent, MayflyFocusable, MayflyKeyScope, MayflyOverlayHandle, MayflyOverlayOptions, MayflyScreen, MayflyScreenSlot } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    mayflyScreen: MayflyScreenService
  }
}

/**
 * Shared empty row set. Hosts without a target and the empty local region
 * return it so identity-keyed frame caches stay warm across frames.
 */
const NO_ROWS = Object.freeze([]) as unknown as string[]

class StableSlotHost implements MayflyFocusable {
  private active = true
  private focusedValue = false
  private replacement: MayflyComponent | null = null
  /** A hidden host paints no rows (the status footer stands aside while a panel is open); its target is untouched. */
  private hiddenValue = false

  constructor(
    readonly id: string,
    private target: MayflyComponent | null,
    private readonly runtime: MayflyTerminalRuntime,
  ) {}

  get focused(): boolean { return this.active && this.focusedValue }
  set hidden(value: boolean) {
    if (this.hiddenValue === value) return
    this.hiddenValue = value
    this.runtime.requestRender()
  }
  get editorReplaced(): boolean { return this.active && this.replacement !== null }
  set focused(value: boolean) {
    this.focusedValue = this.active && this.currentTarget() !== null && value
    const target = this.focusTarget()
    if (target !== null) target.focused = this.focusedValue
  }

  replace(component: MayflyComponent | null): void {
    if (!this.active || component === this.target) return
    const previous = this.replacement === null ? this.focusTarget() : null
    if (previous !== null) previous.focused = false
    this.target = component
    const next = this.focusTarget()
    if (next !== null) next.focused = this.focusedValue
    this.runtime.requestRender()
  }

  replaceEditor(component: MayflyComponent | null): boolean {
    if (!this.active || component === this.replacement) return false
    const previous = this.focusTarget()
    if (previous !== null) previous.focused = false
    this.replacement = component
    const next = this.focusTarget()
    if (next !== null) next.focused = this.focusedValue
    this.runtime.requestRender()
    return true
  }

  focus(): void {
    if (!this.active || this.currentTarget() === null) return
    this.runtime.setFocus(this)
  }

  render(width: number): string[] { return this.hiddenValue ? NO_ROWS : this.currentTarget()?.render(width) ?? NO_ROWS }
  invalidate(): void { this.currentTarget()?.invalidate() }
  handleInput(data: string): void { this.currentTarget()?.handleInput?.(data) }

  clear(): void {
    if (this.focusedValue && this.replacement === null) this.runtime.setFocus(null)
    const target = this.target !== null && typeof (this.target as MayflyFocusable).focused === 'boolean' ? this.target as MayflyFocusable : null
    if (target !== null) target.focused = false
    if (this.replacement === null) this.focusedValue = false
    this.target = null
    this.runtime.requestRender()
  }

  deactivate(): void {
    this.replaceEditor(null)
    this.clear()
    this.active = false
  }

  private focusTarget(): MayflyFocusable | null {
    const target = this.currentTarget()
    return target !== null && typeof (target as MayflyFocusable).focused === 'boolean'
      ? target as MayflyFocusable
      : null
  }

  private currentTarget(): MayflyComponent | null { return this.replacement ?? this.target }
}

class ScreenSlotLease implements MayflyScreenSlot {
  private live = true

  constructor(
    readonly id: string,
    private readonly host: StableSlotHost,
    private readonly release: () => void,
  ) {}

  get disposed(): boolean { return !this.live }
  get component(): MayflyFocusable { return this.host }

  replace(component: MayflyComponent | null): void { if (this.live) this.host.replace(component) }
  focus(): void { if (this.live) this.host.focus() }

  dispose(): void {
    if (!this.live) return
    this.live = false
    this.release()
  }
}

/**
 * Fixed root region containing ephemeral local notices and shell echoes. The
 * concatenated rows keep their identity while every child returns the same
 * array, so a quiet region never invalidates the content frame above it.
 */
class LocalActivityRegion implements MayflyComponent {
  private readonly children = new Map<string, StableSlotHost>()
  private cached: { readonly width: number, readonly parts: readonly string[][], readonly rows: string[] } | undefined

  add(id: string, child: StableSlotHost): void { this.children.set(id, child) }
  remove(id: string): void { this.children.delete(id) }
  hasFocus(): boolean {
    for (const child of this.children.values()) if (child.focused) return true
    return false
  }

  render(width: number): string[] {
    const parts = [...this.children.values()].map(child => child.render(width))
    const cached = this.cached
    if (cached !== undefined && cached.width === width && cached.parts.length === parts.length
      && parts.every((part, index) => cached.parts[index] === part)) return cached.rows
    const rows = parts.length === 0 ? NO_ROWS : parts.length === 1 ? parts[0]! : concatRows(...parts)
    this.cached = { width, parts, rows }
    return rows
  }

  invalidate(): void { for (const child of this.children.values()) child.invalidate() }
}

/** The panel of an entered view: it sits under the status row (inside the footer's gutter), and is empty (the shared empty rows) otherwise. */
class ViewsPanelHost implements MayflyComponent {
  constructor(private readonly lane: { panel(width: number): readonly string[] | undefined }) {}

  render(width: number): string[] { return (this.lane.panel(width) ?? NO_ROWS) as string[] }
  invalidate(): void {}
}

const CONTENT_HOSTS = ['transcript.prelude', 'transcript.conversation'] as const
const DOCK_HOSTS = ['editor.prompt', 'status.footer'] as const

/**
 * The `mayflyScreen` service. Registered by the `mayfly-core` plugin together
 * with the terminal runtime it delegates to; unregistered automatically when
 * the plugin's fiber unloads.
 */
export class MayflyScreenService extends Service implements MayflyScreen {
  private readonly runtime: MayflyTerminalRuntime
  private editorReplacement: MayflyFocusable | null = null
  private readonly fixed = new Map<string, StableSlotHost>()
  private readonly claimed = new Set<string>()
  private readonly local = new LocalActivityRegion()
  private readonly viewsPanel: MayflyComponent
  private searchState: { readonly lease: MayflySearchLine, readonly line: SearchLine, readonly onAbandon: () => void } | undefined
  private surfaceCycle: { readonly run: (direction: -1 | 1) => boolean } | undefined
  /** Node-backed slots claim the same fixed hosts: content as a content slot, dock as the prompt, footer as the footer. */
  private readonly nodeSlots = new NodeSlotHost(
    (id, region, component) => region === 'content' ? this.mountContentSlot(id, component) : this.mountDockSlot(id, component, region === 'footer' ? 'bottom' : undefined),
    region => region === 'dock' ? this.editorViewport : region === 'footer' ? { columns: this.runtime.columns, rows: this.runtime.rows } : this.contentViewport,
    () => { this.fixed.get('editor.prompt')?.focus() },
    id => { const host = this.fixed.get(id); return host === undefined ? undefined : this.runtime.contentStart(host) },
    () => this.ctx.get('mayflyScreen') !== undefined,
  )

  /**
   * Create and register the service.
   * @param ctx - the owning Cordis context.
   * @param runtime - the terminal runtime started by the `mayfly-core` plugin.
   */
  constructor(ctx: Context, runtime: MayflyTerminalRuntime) {
    super(ctx, 'mayflyScreen')
    this.runtime = runtime
    for (const id of CONTENT_HOSTS) {
      const host = new StableSlotHost(id, null, runtime)
      this.fixed.set(id, host)
      runtime.addChild(host)
    }
    runtime.addChild(this.local)
    const editor = new StableSlotHost('editor.prompt', null, runtime)
    const footer = new StableSlotHost('status.footer', null, runtime)
    this.fixed.set('editor.prompt', editor)
    this.fixed.set('status.footer', footer)
    runtime.addBottomChild(editor)
    runtime.addBottomChild(footer, 'bottom')
    this.viewsPanel = new GutterComponent(new ViewsPanelHost(runtime.surfaces.views))
    runtime.addBottomChild(this.viewsPanel, 'bottom')
    // The conversation stream's bar takes the palette the slots compile with, like a panel's scroll.
    runtime.setContentScrollbarColors(() => this.nodeSlots.compiler?.colors)
    ctx.effect(() => () => {
      runtime.setContentScrollbarColors(() => undefined)
      this.searchState?.lease.dispose()
      this.nodeSlots.dispose()
    })
    // Entering a view of the status row moves focus to the bar; leaving it gives focus back to the prompt, or to the conversation it was entered from, which then says so.
    ctx.effect(() => runtime.surfaces.views.onEnteredChange((entered) => { ctx.emit('mayfly/focus-mode-changed', entered ? 'view' : 'prompt') }))
    runtime.requestRender()
  }

  /** Current terminal width in columns. */
  get columns(): number {
    return this.runtime.columns
  }

  /** Current terminal height in rows. */
  get rows(): number {
    return this.runtime.rows
  }

  /** Active keymap dispatch scope for the currently focused region. */
  get activeScope(): MayflyKeyScope {
    if (this.capturesInput || this.runtime.surfaces.focusedId !== undefined || this.runtime.surfaces.views.isEntered) return 'surface'
    if (this.searchState?.line.focused === true || CONTENT_HOSTS.some(id => this.fixed.get(id)!.focused) || this.local.hasFocus()) return 'stream'
    return 'editor'
  }

  /** Whether a modal overlay or an editor replacement currently owns input. */
  get capturesInput(): boolean {
    return this.runtime.hasCapturingOverlay() || (this.editorReplacement !== null && this.fixed.get('editor.prompt')!.editorReplaced)
  }

  /**
   * The editor slot the dock actually grants: the terminal minus the real
   * status footer, the one-row transcript reserve, and the header/bottom lane
   * rows the width-derived layout currently occupies (never a frame stale).
   * Single source for panel bodies and editor overlays.
   */
  get editorViewport(): { readonly columns: number, readonly rows: number } {
    const columns = this.runtime.columns
    const footerRows = this.fixed.get('status.footer')!.render(columns).length + this.viewsPanel.render(columns).length
    return { columns, rows: Math.max(1, this.runtime.rows - footerRows - 1 - this.runtime.surfaceLaneRows()) }
  }

  /**
   * The rows from the top of the editor's frame to the bottom of the screen: the editor host, the status footer, and the
   * panel of an entered view. An overlay that grows out of the frame's top edge (the completion drawer) anchors this far
   * above the bottom.
   */
  get editorRowsFromBottom(): number {
    const columns = this.runtime.columns
    return this.fixed.get('editor.prompt')!.render(columns).length + this.fixed.get('status.footer')!.render(columns).length + this.viewsPanel.render(columns).length
  }

  /**
   * The rows of the scroll region that stay in view: the terminal minus the dock and the lanes. A focused list windows
   * around its cursor to this many rows, so the cursor is never in the part the dock covers.
   */
  get contentViewport(): { readonly columns: number, readonly rows: number } {
    const rows = this.runtime.rows - this.runtime.dockRows() - this.runtime.surfaceLaneRows()
    return { columns: this.runtime.columns, rows: Math.max(1, rows) }
  }

  /** The views of the status row, for the footer that paints their summaries and, while one is entered, its panel. */
  get views(): MayflyViewsSource {
    return this.runtime.surfaces.views
  }

  /**
   * Enter a view of the status row: its panel opens under the status row and takes focus. The prompt calls this on `↓`
   * with an empty buffer; a stream line that a view owns names its view.
   * @param id - the view; absent means the first (the active one when it is still enterable).
   * @returns whether a view was entered; `false` leaves the key to the caller.
   */
  enterViews(id?: string): boolean {
    if (!this.runtime.surfaces.views.canEnter(id)) return false
    this.abandonSearch()
    return this.runtime.surfaces.views.enter(id)
  }

  /** Install the surface-renderer's pane/view cycling handler. */
  setSurfaceCycleHandler(handler: ((direction: -1 | 1) => boolean) | undefined): () => void {
    const entry = handler === undefined ? undefined : { run: handler }
    this.surfaceCycle = entry
    return () => { if (this.surfaceCycle === entry) this.surfaceCycle = undefined }
  }

  /** Focus the next or previous interactive surface (views first, then panes). */
  cycleSurface(direction: -1 | 1): boolean {
    return this.surfaceCycle?.run(direction) === true
  }

  /**
   * A panel stands in for the editor and the status rows: while one is open the status footer paints nothing, and an
   * entered view is left (its panel would otherwise stay under the panel that took its place).
   */
  setStatusHidden(hidden: boolean): void {
    this.fixed.get('status.footer')!.hidden = hidden
    if (hidden) this.runtime.surfaces.views.leave()
  }

  /** Leave the entered view and hand focus back to where it was (the prompt); nothing happens while none is entered. */
  leaveViews(): void {
    this.runtime.surfaces.views.leave()
  }

  /** A registered editor-presentation overlay takes the prompt's place. */
  setEditorReplacement(component: MayflyFocusable | null): void {
    if (component !== null) this.abandonSearch()
    this.editorReplacement = component
    const host = this.fixed.get('editor.prompt')!
    if (host.replaceEditor(component) && !this.runtime.hasCapturingOverlay()) host.focus()
  }

  /** Abandon and close any mounted search line before focus leaves the stream for a surface. */
  abandonSearch(): void {
    const active = this.searchState
    if (active === undefined) return
    this.searchState = undefined
    active.onAbandon()
    active.lease.dispose()
  }

  mountContentSlot(id: string, component: MayflyComponent | null): MayflyScreenSlot {
    const fixed = this.fixed.get(id)
    return fixed === undefined ? this.mountLocal(id, component) : this.claim(id, fixed, component)
  }

  mountDockSlot(id: string, component: MayflyComponent | null, position?: 'bottom'): MayflyScreenSlot {
    const host = this.fixed.get(id)
    if (host === undefined || !DOCK_HOSTS.includes(id as typeof DOCK_HOSTS[number])) {
      throw new Error(`unknown dock slot "${id}"`)
    }
    if ((id === 'status.footer') !== (position === 'bottom')) throw new Error(`dock slot "${id}" has a fixed position`)
    return this.claim(id, host, component)
  }

  /**
   * Lease a core-private slot whose node compiles like a pane, with its interaction state in `mayflyUiInteraction`.
   * @param id - the host id the region accepts (any content id, `editor.prompt` for the dock, `status.footer`).
   * @param options - the region the slot sits in.
   * @returns the lease; the screen's teardown revokes it and keeps its interaction state.
   */
  mountNodeSlot(id: string, options: MayflyNodeSlotOptions): MayflyNodeSlot {
    return this.nodeSlots.mount(id, options)
  }

  /**
   * Move keyboard focus from the prompt into the conversation, where the cursor walks its rows. The prompt calls this on
   * `Alt+↑`/`F4` with an empty buffer.
   * @returns whether the conversation took focus; `false` leaves the key to the editor.
   */
  focusConversation(): boolean {
    return this.nodeSlots.focusContent()
  }

  /**
   * Open the search line above the editor and let its pattern be typed. There is one: opening it again replaces the first.
   * @param options - what the line reports, and the character it starts with.
   * @returns the lease; disposing it closes the line.
   */
  mountSearchLine(options: MayflySearchLineOptions): MayflySearchLine {
    this.searchState?.lease.dispose()
    const line = new SearchLine(options, {
      colors: () => this.nodeSlots.compiler?.colors,
      keymap: () => this.nodeSlots.compiler?.keymap,
      requestRender: () => { this.runtime.requestRender() },
    })
    // Just above the editor, below the panes: the highest priority a regular dock child takes.
    this.runtime.addDockChild(line, { priority: Number.MAX_SAFE_INTEGER - 1 })
    this.runtime.setFocus(line)
    let live = true
    const lease: MayflySearchLine = {
      get disposed() { return !live },
      set: (status) => { if (live) line.setStatus(status) },
      edit: () => {
        if (!live) return
        line.setEditable(true)
        this.runtime.setFocus(line)
      },
      freeze: () => { if (live) line.setEditable(false) },
      dispose: () => {
        if (!live) return
        live = false
        // A replacement retires its predecessor before taking the field; a live lease still owns it here.
        this.searchState = undefined
        const held = line.focused
        this.runtime.removeChild(line)
        if (held) this.fixed.get('editor.prompt')?.focus()
        this.runtime.requestRender()
      },
    }
    this.searchState = { lease, line, onAbandon: options.onAbandon }
    return lease
  }

  /** The newest turn the conversation slots hold, for the `N new turns` tally of a view scrolled away from the tail. */
  contentTurns(): number {
    return this.nodeSlots.contentTurns()
  }

  /** Whether the conversation holds a marker for messages the reader has not seen, for the tail chip's words. */
  contentMarked(): boolean {
    return this.nodeSlots.contentMarked()
  }

  /** Listen to the newest conversation turn changing, for the tail chip's count. */
  onContentTurns(listener: () => void): () => void {
    return this.nodeSlots.onContentTurns(listener)
  }

  /** The surface renderer lends its compiler dependencies and clock to the node slots; the disposer takes them back. */
  bindNodeSlots(compiler: MayflyNodeSlotCompiler): () => void {
    return this.nodeSlots.bind(compiler)
  }

  private claim(id: string, host: StableSlotHost, component: MayflyComponent | null): MayflyScreenSlot {
    if (this.claimed.has(id)) throw new Error(`screen slot "${id}" is already mounted`)
    this.claimed.add(id)
    host.replace(component)
    return new ScreenSlotLease(id, host, () => {
      host.clear()
      this.claimed.delete(id)
    })
  }

  private mountLocal(id: string, component: MayflyComponent | null): MayflyScreenSlot {
    if (this.claimed.has(id)) throw new Error(`screen slot "${id}" is already mounted`)
    const host = new StableSlotHost(id, component, this.runtime)
    this.claimed.add(id)
    this.local.add(id, host)
    this.runtime.requestRender()
    return new ScreenSlotLease(id, host, () => {
      host.deactivate()
      this.local.remove(id)
      this.claimed.delete(id)
      this.runtime.requestRender()
    })
  }

  /**
   * Move keyboard focus; `null` releases focus entirely.
   * @param component - the component to focus, or `null`.
   */
  setFocus(component: MayflyComponent | null): void {
    this.runtime.setFocus(component)
  }

  scrollContent = (direction: 'up' | 'down', amount?: number): boolean => {
    return this.runtime.scrollContent(direction, amount)
  }

  /* exercised by End in the real input path */
  followContent = (): void => {
    this.runtime.followContent()
  }

  /** Scroll the content so `row` stands at the top of the view; a row past the last full view lands on the tail. */
  scrollContentTo = (row: number): void => {
    this.runtime.scrollContentTo(row)
  }

  /** Where the content's scroll stands against its tail and the rows it shows, as the tail chip reads it. */
  contentTail = (): MayflyContentTail | undefined => {
    return this.runtime.contentTail()
  }

  /** Listen to the content's layout, which moves the tail's standing. */
  watchContentTail = (listener: () => void): (() => void) => {
    return this.runtime.watchContentTail(listener)
  }

  /* exercised through the real terminal input boundary */
  setContentScrollHandler = (handler: ((data: string) => boolean) | undefined): (() => void) => {
    return this.runtime.setContentScrollHandler(handler)
  }

  /**
   * Mount a component as an overlay above the base content.
   * @param component - the overlay component.
   * @param options - positioning and sizing options.
   * @returns the overlay's control handle.
   */
  showOverlay(component: MayflyComponent, options?: MayflyOverlayOptions): MayflyOverlayHandle {
    if (options?.nonCapturing !== true) this.abandonSearch()
    return this.runtime.showOverlay(component, options)
  }

  /**
   * Schedule a throttled re-render.
   * @param force - reset differential render state before drawing.
   */
  requestRender(force?: boolean): void {
    this.runtime.requestRender(force)
  }

  /**
   * Suspend the renderer and run `fn` with the terminal released for a
   * child process; resumes with a forced full repaint. See
   * {@link MayflyScreen.suspend} for the exclusivity and teardown semantics.
   * @param fn - the async body owning the terminal while it is released.
   * @returns settles with fn's outcome after the renderer resumed.
   */
  suspend<T>(fn: () => Promise<T>): Promise<T> {
    return this.runtime.suspend(fn)
  }

  /**
   * Set the terminal's window/tab title (a sanitized OSC 0 write; inside
   * tmux, the tmux window name).
   * @param title - untrusted title text; control characters are stripped
   *   and the payload capped before the write.
   */
  setTitle(title: string): void {
    this.runtime.setTitle(title)
  }
}
