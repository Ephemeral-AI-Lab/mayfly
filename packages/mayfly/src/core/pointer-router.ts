/**
 * Core pointer and wheel router for Mayfly's alternate-screen terminal stack.
 * Owns transient pointer state (buffered press, drag-select handoff, double-click
 * tracking, and Focus-In window activation) strictly inside `core/`, never in
 * `mayflyUiInteraction`.
 *
 * @module @ephemeral-ai/mayfly/core/pointer-router
 */

import {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  containsPoint,
  isMalformedMouseSequence,
  normalizePointerHit,
  parseMouseEvent,
  resolveMouseMode,
  type MayflyMouseEvent,
  type MayflyMouseMode,
  type MayflyMouseModifiers,
  type MayflyPointerEvent,
  type MayflyPointerHit,
  type MayflyPointerTarget,
  type PointerRect,
} from './mouse.ts'
import type { MayflyComponent } from './types.ts'

/** Window after Focus-In (`\x1b[I`) during which clicks carry `isWindowActivation: true`. */
export const WINDOW_ACTIVATION_MS = 350

/** Maximum interval between two stationary left clicks to count as a double-click. */
export const DOUBLE_CLICK_MS = 450

/** Horizontal cell tolerance for double-click matching. */
const DOUBLE_CLICK_COL_SLOP = 1

/** Vertical cell tolerance for double-click matching. */
const DOUBLE_CLICK_ROW_SLOP = 0

/** Default lines scrolled per vertical wheel notch on the primary content scroll view. */
export const POINTER_WHEEL_LINES = 3

const KEY_UP = '\x1b[A'
const KEY_DOWN = '\x1b[B'

/** Terminal escape sequences applied on `TuiAltScreen` for each {@link MayflyMouseMode}. */
export const MOUSE_MODE_SEQUENCES: Readonly<Record<MayflyMouseMode, string>> = Object.freeze({
  off: '\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l',
  scroll: '\x1b[?1003l\x1b[?1002l\x1b[?1000h\x1b[?1006h',
  on: '\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1004h\x1b[?1006h',
})

/** Pointer-capable overlay component with optional modal metadata. */
export type PointerOverlayComponent = MayflyComponent & MayflyPointerTarget & {
  readonly capturing?: boolean | undefined
  readonly dismissible?: boolean | undefined
  readonly contentScroll?: boolean | undefined
}

/** One visible overlay entry with its resolved screen-space rectangle. */
export interface PointerOverlayEntry {
  readonly component: PointerOverlayComponent
  readonly rect: PointerRect
  readonly capturing: boolean
}

/** One rendered child slice inside a vertical container (`DockLayoutContainer` or `FrameClampedContainer`). */
export interface PointerChildSpan {
  readonly component: MayflyComponent
  readonly start: number
  readonly height: number
  /** Top rows trimmed by tail-clamping or rule-hoisting so child-local row math stays exact. */
  readonly rowOffset?: number | undefined
}

/** Positioned layout snapshot supplied by the L0 terminal runtime. */
export interface PointerLayoutSnapshot {
  readonly viewport?: { readonly width: number, readonly height: number } | undefined
  readonly lanes: readonly {
    readonly id: string
    readonly rect: PointerRect
    readonly target: MayflyPointerTarget
  }[]
  readonly dock?: {
    readonly rect: PointerRect
    readonly lineOffset: number
    readonly children: readonly PointerChildSpan[]
  } | undefined
  readonly content?: {
    readonly rect: PointerRect
    readonly scrollTop: number
    readonly barColumns: number
    readonly contentWidth: number
    readonly children: readonly PointerChildSpan[]
  } | undefined
  /** Active editor-slot replacement overlay (`presentation: 'editor'`), if mounted. */
  readonly editorOverlay?: {
    readonly component: PointerOverlayComponent
    readonly rect: PointerRect
  } | undefined
}

/** Main conversation stream scrollbar bridge for hover wake-up, thumb drag passthrough, and track click/drag scrubbing. */
export interface PointerContentScrollbar {
  readonly isOverflowing: () => boolean
  readonly reveal: () => boolean
  readonly isOnThumb: (screenX: number, screenY: number) => boolean
  readonly jumpToRatio: (ratio: number) => boolean
}

/** Host dependencies bridging {@link PointerRouter} to the L0 terminal runtime. */
export interface PointerRouterHost {
  readonly alternate: boolean
  readonly writeTerminal: (sequence: string) => void
  readonly forwardToViewport: (data: string) => { consume?: boolean } | undefined
  readonly scrollContent: (direction: 'up' | 'down', amount: number) => boolean
  readonly requestRender: () => void
  readonly getOverlays: () => readonly PointerOverlayEntry[]
  readonly getLayout: () => PointerLayoutSnapshot | undefined
  readonly clearSelection?: () => boolean
  readonly canDismissOnBlankClick?: () => boolean
  readonly dismissOnBlankClick?: () => boolean
  readonly contentScrollbar?: PointerContentScrollbar | undefined
  readonly now?: () => number
  readonly initialMode?: MayflyMouseMode | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
}

/** Internal resolved hit target with coordinate frame and dispatch closure. */
interface ResolvedTarget {
  readonly kind: 'component' | 'backdrop' | 'passthrough'
  readonly hit: MayflyPointerHit
  readonly ref: object | string
  readonly rect: PointerRect
  readonly originX?: number | undefined
  readonly originY?: number | undefined
  readonly clipRect?: PointerRect | undefined
  readonly localX: number
  readonly localY: number
  readonly swallowsPointer?: () => boolean
  readonly dispatch?: (event: MayflyPointerEvent) => boolean
  readonly beginDrag?: () => ((localX: number, localY: number) => boolean) | undefined
}

interface HoverState {
  readonly key: string
  readonly rect: PointerRect
}

function intersectRect(left: PointerRect, right: PointerRect): PointerRect | undefined {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const x2 = Math.min(left.x + left.width, right.x + right.width)
  const y2 = Math.min(left.y + left.height, right.y + right.height)
  if (x2 <= x || y2 <= y) return undefined
  return { x, y, width: x2 - x, height: y2 - y }
}

function hoverEqual(left: HoverState | undefined, right: HoverState | undefined): boolean {
  if (left === right) return true
  if (left === undefined || right === undefined) return false
  return left.key === right.key
    && left.rect.x === right.rect.x
    && left.rect.y === right.rect.y
    && left.rect.width === right.rect.width
    && left.rect.height === right.rect.height
}

interface PendingPress {
  readonly mode: 'chrome' | 'selectable'
  readonly raw: string
  readonly screenX: number
  readonly screenY: number
  readonly target: ResolvedTarget
  readonly targetKey: string | undefined
  readonly modifiers: MayflyMouseModifiers
  readonly isWindowActivation: boolean
}

interface LastClick {
  readonly time: number
  readonly screenX: number
  readonly screenY: number
  readonly targetKey: string | undefined
  readonly targetRef: object | string
}

/** Non-wheel mouse event variant. */
type ButtonMouseEvent = Exclude<MayflyMouseEvent, { readonly kind: 'wheel' }>

const EMPTY_RECT: PointerRect = Object.freeze({ x: 0, y: 0, width: 0, height: 0 })

function passthroughTarget(): ResolvedTarget {
  return {
    kind: 'passthrough',
    hit: { kind: 'none' },
    ref: 'passthrough',
    rect: EMPTY_RECT,
    localX: 0,
    localY: 0,
  }
}

function asPointerTarget(component: MayflyComponent): MayflyPointerTarget {
  return component as MayflyComponent & MayflyPointerTarget
}

/**
 * Core mouse and wheel router with hybrid buffered press/drag discrimination.
 * Preserves native `TuiAltScreen` drag-to-select, scrollbar drag, and double/triple-click
 * copy on non-interactive cells while delivering crisp clicks and pointer-first wheel
 * scrolling to Mayfly overlays, panes, views, slots, and the editor.
 */
export class PointerRouter {
  private mode: MayflyMouseMode
  private pendingPress: PendingPress | undefined
  private activeDrag: { readonly originX: number, readonly originY: number, readonly move: (localX: number, localY: number) => boolean } | undefined
  private draggingToViewport = false
  private lastClick: LastClick | undefined
  private hoverPoint: { readonly x: number, readonly y: number } | undefined
  private activeHover: HoverState | undefined
  private windowActivatedAt = Number.NEGATIVE_INFINITY
  private readonly now: () => number

  constructor(private readonly host: PointerRouterHost) {
    this.mode = host.initialMode ?? resolveMouseMode(undefined, host.env)
    this.now = host.now ?? (() => Date.now())
  }

  /** Active mouse mode (`'on' | 'scroll' | 'off'`). */
  get mouseMode(): MayflyMouseMode {
    return this.mode
  }

  /**
   * Switch mouse mode live without dropping interaction drafts.
   * Resets transient pointer tracking and emits the corresponding terminal sequences
   * on `TuiAltScreen`.
   * @param mode - target mouse mode.
   */
  setMouseMode(mode: MayflyMouseMode): void {
    this.reset(mode !== 'on')
    if (this.mode === mode) return
    this.mode = mode
    this.applyTerminalMode()
  }

  /** Emit the terminal mouse tracking sequences for the current mode on `TuiAltScreen`. */
  applyTerminalMode(): void {
    if (!this.host.alternate) return
    this.host.writeTerminal(MOUSE_MODE_SEQUENCES[this.mode])
  }

  /** Clear all transient pointer state (called on Focus-Out, resize, suspend, stop, mode change). */
  reset(repaintHover = false): void {
    this.pendingPress = undefined
    this.activeDrag = undefined
    this.draggingToViewport = false
    this.lastClick = undefined
    this.clearHover(repaintHover)
  }

  /**
   * Re-validate the active hover band against the freshly built layout snapshot during paint
   * so scrolling, layout changes, or overlay open/close under a stationary cursor never leave a
   * stale hover highlight.
   * @param layoutOverride - freshly laid-out snapshot from `TuiAltScreen.doRender()`.
   */
  resolveHover(layoutOverride?: PointerLayoutSnapshot): PointerRect | undefined {
    if (!this.host.alternate || this.mode !== 'on' || this.draggingToViewport || this.hoverPoint === undefined) {
      this.activeHover = undefined
      return undefined
    }
    const layout = layoutOverride ?? this.host.getLayout()
    const resolved = this.resolveTarget(this.hoverPoint.x, this.hoverPoint.y, layout)
    const next = this.hoverStateFromTarget(resolved, layout)
    this.activeHover = next
    return next?.rect
  }

  /** Clear the active hover position and highlight, optionally repainting if one was visible. */
  clearHover(requestRender = false): void {
    const hadHover = this.activeHover !== undefined
    this.hoverPoint = undefined
    this.activeHover = undefined
    if (requestRender && hadHover) this.host.requestRender()
  }

  /**
   * Process one decoded terminal input sequence before `viewportInput` and focus routing.
   * @param data - decoded input sequence.
   * @returns `{ consume: true }` when consumed, `{ data }` when transformed, or `undefined` to pass through.
   */
  handleInput(data: string): { consume?: boolean, data?: string } | undefined {
    if (data === FOCUS_IN_SEQUENCE) {
      this.windowActivatedAt = this.now()
      this.pendingPress = undefined
      this.activeDrag = undefined
      this.draggingToViewport = false
      this.host.forwardToViewport(data)
      return { consume: true }
    }
    if (data === FOCUS_OUT_SEQUENCE) {
      this.reset(true)
      this.host.forwardToViewport(data)
      return { consume: true }
    }
    if (isMalformedMouseSequence(data)) {
      return { consume: true }
    }
    const event = parseMouseEvent(data)
    if (event === undefined) {
      this.clearHover(true)
      return undefined
    }

    if (!this.host.alternate) {
      return this.handleMainScreenMouse(event)
    }

    if (this.mode === 'off') {
      this.reset(true)
      return { consume: true }
    }

    if (this.mode === 'scroll') {
      if (event.kind === 'wheel') {
        if (event.direction === 'up' || event.direction === 'down') {
          this.routeWheel(event.direction, event.x, event.y)
        }
        return { consume: true }
      }
      this.reset(true)
      return { consume: true }
    }

    // Shift-held mouse reports bypass Mayfly click targets for native terminal / viewport selection.
    if (event.modifiers.shift) {
      this.reset(true)
      this.host.forwardToViewport(data)
      return { consume: true }
    }

    if (event.kind === 'wheel') {
      // Clear active hover while wheel-scrolling so content scrolling under a stationary cursor never flickers.
      this.clearHover(true)
      if (event.direction === 'up' || event.direction === 'down') {
        this.routeWheel(event.direction, event.x, event.y)
      }
      return { consume: true }
    }

    if (event.kind === 'move') {
      return this.handleMove(event)
    }

    if (event.kind === 'press') {
      if (event.button !== 'left') {
        this.pendingPress = undefined
        this.activeDrag = undefined
        this.draggingToViewport = false
        this.host.forwardToViewport(data)
        return { consume: true }
      }
      return this.handleLeftPress(event)
    }

    if (event.kind === 'drag') {
      if (event.button !== 'left') {
        this.host.forwardToViewport(data)
        return { consume: true }
      }
      return this.handleLeftDrag(event)
    }

    // Release: SGR carries the released button ('left'); X10 reports 'none'.
    if (event.button !== 'left' && event.button !== 'none') {
      this.host.forwardToViewport(data)
      return { consume: true }
    }
    return this.handleLeftRelease(event)
  }

  private handleMove(event: ButtonMouseEvent): { consume: true } {
    if (this.draggingToViewport || this.pendingPress !== undefined || this.activeDrag !== undefined) {
      if (this.draggingToViewport) this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    if (this.hoverPoint !== undefined && this.hoverPoint.x === event.x && this.hoverPoint.y === event.y) {
      return { consume: true }
    }
    this.hoverPoint = { x: event.x, y: event.y }
    const layout = this.host.getLayout()
    const resolved = this.resolveTarget(event.x, event.y, layout)
    if (resolved.ref === 'content-scrollbar') {
      this.host.contentScrollbar?.reveal()
    }
    const nextHover = this.hoverStateFromTarget(resolved, layout)
    if (!hoverEqual(this.activeHover, nextHover)) {
      this.activeHover = nextHover
      this.host.requestRender()
    }
    if (resolved.kind === 'passthrough') {
      this.host.forwardToViewport(event.raw)
    }
    return { consume: true }
  }

  private handleMainScreenMouse(event: MayflyMouseEvent): { consume?: boolean, data?: string } {
    if (this.mode === 'off') return { consume: true }
    if (event.kind === 'wheel' && (event.direction === 'up' || event.direction === 'down')) {
      return { data: event.direction === 'up' ? KEY_UP : KEY_DOWN }
    }
    return { consume: true }
  }

  private handleLeftPress(event: ButtonMouseEvent): { consume: true } {
    this.draggingToViewport = false
    this.activeDrag = undefined
    this.dismissOutsideNonCapturingOverlays(event.x, event.y)
    const resolved = this.resolveTarget(event.x, event.y)
    const isWindowActivation = this.now() - this.windowActivatedAt <= WINDOW_ACTIVATION_MS
    if (resolved.ref === 'content-scrollbar') {
      const scrollbar = this.host.contentScrollbar!
      scrollbar.reveal()
      if (scrollbar.isOnThumb(event.x, event.y)) {
        this.pendingPress = undefined
        this.draggingToViewport = true
        this.clearHover(true)
        this.host.forwardToViewport(event.raw)
        return { consume: true }
      }
      if (isWindowActivation) return { consume: true }
      this.pendingPress = undefined
      this.lastClick = undefined
      this.clearHover(true)
      const cleared = this.host.clearSelection?.() === true
      const jumpAt = (localY: number): boolean => {
        const ratio = resolved.rect.height <= 1 ? 0 : Math.max(0, Math.min(1, localY / (resolved.rect.height - 1)))
        return scrollbar.jumpToRatio(ratio)
      }
      if (jumpAt(resolved.localY) || cleared) this.host.requestRender()
      this.activeDrag = { originX: resolved.rect.x, originY: resolved.rect.y, move: (_x, localY) => jumpAt(localY) }
      return { consume: true }
    }
    if (resolved.hit.kind === 'none') {
      this.pendingPress = undefined
      this.draggingToViewport = true
      this.clearHover(true)
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    if (resolved.hit.draggable === true && resolved.beginDrag !== undefined) {
      if (isWindowActivation || resolved.swallowsPointer?.() === true) return { consume: true }
      this.pendingPress = undefined
      this.lastClick = undefined
      this.clearHover(true)
      const cleared = this.host.clearSelection?.() === true
      const move = resolved.beginDrag()
      if (move !== undefined) {
        this.activeDrag = {
          originX: resolved.originX ?? resolved.rect.x,
          originY: resolved.originY ?? resolved.rect.y,
          move,
        }
        this.host.requestRender()
        return { consume: true }
      }
      if (cleared) this.host.requestRender()
      return { consume: true }
    }
    this.pendingPress = {
      mode: resolved.hit.kind,
      raw: event.raw,
      screenX: event.x,
      screenY: event.y,
      target: resolved,
      targetKey: resolved.hit.targetKey,
      modifiers: event.modifiers,
      isWindowActivation,
    }
    return { consume: true }
  }

  private handleLeftDrag(event: ButtonMouseEvent): { consume: true } {
    if (this.activeDrag !== undefined) {
      if (this.activeDrag.move(event.x - this.activeDrag.originX, event.y - this.activeDrag.originY)) {
        this.host.requestRender()
      }
      return { consume: true }
    }
    if (this.draggingToViewport) {
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    const pending = this.pendingPress
    if (pending === undefined) {
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    if (pending.mode === 'selectable' && (event.x !== pending.screenX || event.y !== pending.screenY)) {
      this.pendingPress = undefined
      this.lastClick = undefined
      this.draggingToViewport = true
      this.clearHover(true)
      this.host.forwardToViewport(pending.raw)
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    return { consume: true }
  }

  private handleLeftRelease(event: ButtonMouseEvent): { consume: true } {
    if (this.activeDrag !== undefined) {
      this.activeDrag = undefined
      return { consume: true }
    }
    if (this.draggingToViewport) {
      this.draggingToViewport = false
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    const pending = this.pendingPress
    if (pending === undefined) {
      this.host.forwardToViewport(event.raw)
      return { consume: true }
    }
    this.pendingPress = undefined

    if (pending.mode === 'selectable') {
      if (event.x !== pending.screenX || event.y !== pending.screenY) {
        this.lastClick = undefined
        return { consume: true }
      }
    } else {
      const releaseTarget = this.resolveTarget(event.x, event.y)
      const sameTarget = releaseTarget.ref === pending.target.ref
        && (pending.targetKey !== undefined
          ? releaseTarget.hit.targetKey === pending.targetKey
          : containsPoint(pending.target.rect, event.x, event.y))
      if (!sameTarget) {
        this.lastClick = undefined
        return { consume: true }
      }
    }

    if (pending.target.swallowsPointer?.() === true) {
      this.lastClick = undefined
      return { consume: true }
    }

    const now = this.now()
    const previous = this.lastClick
    const isDouble = previous !== undefined
      && now - previous.time <= DOUBLE_CLICK_MS
      && Math.abs(event.x - previous.screenX) <= DOUBLE_CLICK_COL_SLOP
      && Math.abs(event.y - previous.screenY) <= DOUBLE_CLICK_ROW_SLOP
      && previous.targetRef === pending.target.ref
      && (pending.targetKey === undefined || previous.targetKey === pending.targetKey)

    this.lastClick = isDouble
      ? undefined
      : {
          time: now,
          screenX: event.x,
          screenY: event.y,
          targetKey: pending.targetKey,
          targetRef: pending.target.ref,
        }

    const pointerEvent: MayflyPointerEvent = {
      kind: isDouble ? 'double-click' : 'click',
      button: 'left',
      localX: pending.target.localX,
      localY: pending.target.localY,
      screenX: pending.screenX,
      screenY: pending.screenY,
      modifiers: pending.modifiers,
      isWindowActivation: pending.isWindowActivation,
    }
    const clearedSelection = this.host.clearSelection?.() === true
    if (pending.target.dispatch?.(pointerEvent) === true || clearedSelection) {
      this.host.requestRender()
    }
    return { consume: true }
  }

  /**
   * Dismiss visible non-capturing popups that support backdrop close (e.g. `CompletionDrawer`)
   * when a press lands outside their bounds.
   */
  private dismissOutsideNonCapturingOverlays(x: number, y: number): void {
    const overlays = this.host.getOverlays()
    for (let index = overlays.length - 1; index >= 0; index -= 1) {
      const entry = overlays[index]!
      if (entry.capturing) continue
      if (entry.component.requestBackdropClose === undefined) continue
      if (containsPoint(entry.rect, x, y)) continue
      if (entry.component.requestBackdropClose()) {
        this.host.requestRender()
      }
    }
  }

  /**
   * Resolve the topmost target under screen coordinate `(x, y)`.
   * Order: visible overlays (reverse z-order) -> capturing overlay backdrop ->
   * editor-slot overlay & backdrop -> alternate lanes -> dock -> primary content scroll view.
   */
  private resolveTarget(x: number, y: number, layoutOverride?: PointerLayoutSnapshot): ResolvedTarget {
    const overlays = this.host.getOverlays()
    const layout = layoutOverride ?? this.host.getLayout()
    let topCapturing: PointerOverlayEntry | undefined

    for (let index = overlays.length - 1; index >= 0; index -= 1) {
      const entry = overlays[index]!
      if (entry.capturing && topCapturing === undefined) topCapturing = entry
      if (!containsPoint(entry.rect, x, y)) continue
      return this.resolveOverlayTarget(entry.component, entry.rect, x, y)
    }

    if (topCapturing !== undefined) {
      return this.resolveBackdropTarget(topCapturing.component, layout, x, y)
    }

    if (layout === undefined) return passthroughTarget()

    const editorOverlay = layout.editorOverlay
    if (editorOverlay !== undefined) {
      if (containsPoint(editorOverlay.rect, x, y)) {
        return this.resolveOverlayTarget(editorOverlay.component, editorOverlay.rect, x, y)
      }
      return this.resolveBackdropTarget(editorOverlay.component, layout, x, y)
    }

    for (const lane of layout.lanes) {
      if (!containsPoint(lane.rect, x, y)) continue
      const localX = x - lane.rect.x
      const localY = y - lane.rect.y
      const hit = normalizePointerHit(lane.target.hitKind?.(localX, localY, lane.rect.width, lane.rect.height))
      if (hit.kind === 'none') return passthroughTarget()
      return {
        kind: 'component',
        hit,
        ref: lane.target,
        rect: lane.rect,
        localX,
        localY,
        dispatch: event => lane.target.handlePointer?.(event, lane.rect.width, lane.rect.height) === true,
        ...(hit.draggable === true ? { beginDrag: () => lane.target.beginDrag?.(localX, localY, lane.rect.width, lane.rect.height) } : {}),
      }
    }

    if (layout.dock !== undefined && containsPoint(layout.dock.rect, x, y)) {
      return this.resolveContainerChild(layout.dock.children, layout.dock.rect, layout.dock.lineOffset, x, y)
    }

    if (layout.content !== undefined && containsPoint(layout.content.rect, x, y)) {
      const content = layout.content
      // Reserve rightmost scrollbar columns for scrollbar hover wake-up, thumb drag, and track click/drag scrubbing.
      if (content.barColumns > 0 && x >= content.rect.x + content.rect.width - content.barColumns) {
        if (this.host.contentScrollbar?.isOverflowing() === true) {
          return {
            kind: 'component',
            hit: { kind: 'chrome', targetKey: 'content:scrollbar', draggable: true },
            ref: 'content-scrollbar',
            rect: content.rect,
            localX: x - content.rect.x,
            localY: y - content.rect.y,
          }
        }
        return passthroughTarget()
      }
      const contentX = x - content.rect.x
      const contentRow = content.scrollTop + (y - content.rect.y)
      const child = content.children.find(span => contentRow >= span.start && contentRow < span.start + span.height)
      if (child !== undefined) {
        const rowOffset = child.rowOffset ?? 0
        const childLocalY = contentRow - child.start + rowOffset
        const childHeight = child.height + rowOffset
        const target = asPointerTarget(child.component)
        const hit = normalizePointerHit(target.hitKind?.(contentX, childLocalY, content.contentWidth, childHeight))
        if (hit.kind !== 'none') {
          const childRect: PointerRect = {
            x: content.rect.x,
            y: content.rect.y + child.start - content.scrollTop,
            width: content.contentWidth,
            height: child.height,
          }
          const contentViewport: PointerRect = {
            x: content.rect.x,
            y: content.rect.y,
            width: content.contentWidth,
            height: content.rect.height,
          }
          return {
            kind: 'component',
            hit,
            ref: child.component,
            rect: childRect,
            originX: content.rect.x,
            originY: childRect.y - rowOffset,
            clipRect: intersectRect(contentViewport, childRect) ?? EMPTY_RECT,
            localX: contentX,
            localY: childLocalY,
            swallowsPointer: () => target.swallowsPointer?.() === true,
            dispatch: event => target.handlePointer?.(event, content.contentWidth, childHeight) === true,
            ...(hit.draggable === true ? { beginDrag: () => target.beginDrag?.(contentX, childLocalY, content.contentWidth, childHeight) } : {}),
          }
        }
      }
      if (this.host.canDismissOnBlankClick?.() === true) {
        return {
          kind: 'component',
          hit: { kind: 'selectable', targetKey: 'content:blank-dismiss' },
          ref: 'host:blank-dismiss',
          rect: { x: content.rect.x, y: content.rect.y, width: content.contentWidth, height: content.rect.height },
          localX: contentX,
          localY: y - content.rect.y,
          dispatch: event => !event.isWindowActivation && this.host.dismissOnBlankClick?.() === true,
        }
      }
      const blankDismiss = content.children
        .map(span => asPointerTarget(span.component))
        .find(target => target.canDismissOnBlankClick?.() === true)
      if (blankDismiss !== undefined) {
        return {
          kind: 'component',
          hit: { kind: 'selectable', targetKey: 'content:blank-dismiss' },
          ref: blankDismiss,
          rect: { x: content.rect.x, y: content.rect.y, width: content.contentWidth, height: content.rect.height },
          localX: contentX,
          localY: y - content.rect.y,
          dispatch: event => !event.isWindowActivation && blankDismiss.dismissOnBlankClick?.() === true,
        }
      }
      return passthroughTarget()
    }

    return passthroughTarget()
  }

  private hoverStateFromTarget(
    resolved: ResolvedTarget,
    layout: PointerLayoutSnapshot | undefined,
  ): HoverState | undefined {
    if (resolved.kind !== 'component' || resolved.hit.kind === 'none') return undefined
    if (resolved.swallowsPointer?.() === true) return undefined
    const local = resolved.hit.hoverRect
    if (local === undefined || local.width <= 0 || local.height <= 0) return undefined
    const raw: PointerRect = {
      x: (resolved.originX ?? resolved.rect.x) + local.x,
      y: (resolved.originY ?? resolved.rect.y) + local.y,
      width: local.width,
      height: local.height,
    }
    let clipped = intersectRect(raw, resolved.clipRect ?? resolved.rect)
    if (clipped !== undefined && layout?.viewport !== undefined) {
      clipped = intersectRect(clipped, { x: 0, y: 0, width: layout.viewport.width, height: layout.viewport.height })
    }
    if (clipped === undefined) return undefined
    const key = `${resolved.hit.targetKey ?? ''}:${String(clipped.x)},${String(clipped.y)},${String(clipped.width)},${String(clipped.height)}`
    return { key, rect: clipped }
  }

  private resolveOverlayTarget(component: PointerOverlayComponent, rect: PointerRect, x: number, y: number): ResolvedTarget {
    const localX = x - rect.x
    const localY = y - rect.y
    if (component.swallowsPointer?.() === true) {
      return {
        kind: 'component',
        hit: { kind: 'chrome', targetKey: 'overlay:swallowed' },
        ref: component,
        rect,
        localX,
        localY,
        swallowsPointer: () => true,
      }
    }
    const hit = normalizePointerHit(component.hitKind?.(localX, localY, rect.width, rect.height))
    if (hit.kind === 'none') return passthroughTarget()
    return {
      kind: 'component',
      hit,
      ref: component,
      rect,
      localX,
      localY,
      swallowsPointer: () => component.swallowsPointer?.() === true,
      dispatch: event => component.handlePointer?.(event, rect.width, rect.height) === true,
      ...(hit.draggable === true ? { beginDrag: () => component.beginDrag?.(localX, localY, rect.width, rect.height) } : {}),
    }
  }

  private resolveBackdropTarget(
    overlay: PointerOverlayComponent,
    layout: PointerLayoutSnapshot | undefined,
    x: number,
    y: number,
  ): ResolvedTarget {
    // Content-scroll overlays (e.g. approval/plan cards) keep the transcript area drag-selectable and NEVER dismiss on outside clicks.
    if (overlay.contentScroll === true) {
      if (layout?.content !== undefined && containsPoint(layout.content.rect, x, y)) {
        return passthroughTarget()
      }
      return {
        kind: 'backdrop',
        hit: { kind: 'chrome', targetKey: 'backdrop:swallow' },
        ref: overlay,
        rect: EMPTY_RECT,
        localX: x,
        localY: y,
        dispatch: () => true,
      }
    }
    if (overlay.dismissible === true) {
      return {
        kind: 'backdrop',
        hit: { kind: 'chrome', targetKey: 'backdrop:dismiss' },
        ref: overlay,
        rect: EMPTY_RECT,
        localX: x,
        localY: y,
        swallowsPointer: () => overlay.swallowsPointer?.() === true,
        dispatch: event => !event.isWindowActivation && overlay.requestBackdropClose?.() === true,
      }
    }
    return {
      kind: 'backdrop',
      hit: { kind: 'chrome', targetKey: 'backdrop:swallow' },
      ref: overlay,
      rect: EMPTY_RECT,
      localX: x,
      localY: y,
      dispatch: () => true,
    }
  }

  private resolveContainerChild(
    children: readonly PointerChildSpan[],
    containerRect: PointerRect,
    lineOffset: number,
    x: number,
    y: number,
  ): ResolvedTarget {
    const localX = x - containerRect.x
    const localY = lineOffset + (y - containerRect.y)
    const child = children.find(span => localY >= span.start && localY < span.start + span.height)
    if (child === undefined) return passthroughTarget()
    const rowOffset = child.rowOffset ?? 0
    const childLocalY = localY - child.start + rowOffset
    const childHeight = child.height + rowOffset
    const target = asPointerTarget(child.component)
    const hit = normalizePointerHit(target.hitKind?.(localX, childLocalY, containerRect.width, childHeight))
    if (hit.kind === 'none') return passthroughTarget()
    const childRect: PointerRect = {
      x: containerRect.x,
      y: containerRect.y + child.start - lineOffset,
      width: containerRect.width,
      height: child.height,
    }
    return {
      kind: 'component',
      hit,
      ref: child.component,
      rect: childRect,
      originX: containerRect.x,
      originY: childRect.y - rowOffset,
      clipRect: intersectRect(containerRect, childRect) ?? EMPTY_RECT,
      localX,
      localY: childLocalY,
      swallowsPointer: () => target.swallowsPointer?.() === true,
      dispatch: event => target.handlePointer?.(event, containerRect.width, childHeight) === true,
      ...(hit.draggable === true ? { beginDrag: () => target.beginDrag?.(localX, childLocalY, containerRect.width, childHeight) } : {}),
    }
  }

  /**
   * Pointer-first vertical wheel routing:
   * 1. Visible overlays top-down (capturing overlays keep wheel unless `contentScroll === true`).
   * 2. Active editor-slot overlay (`editorOverlay`).
   * 3. Layout container under `(x, y)`: lanes, dock (`ViewsPanelHost`, `editor.prompt`), or `TailScrollView`.
   * 4. Fallback to primary `TailScrollView` (3 lines).
   */
  private routeWheel(direction: 'up' | 'down', x: number, y: number): void {
    const overlays = this.host.getOverlays()
    let topCapturing: PointerOverlayEntry | undefined
    for (let index = overlays.length - 1; index >= 0; index -= 1) {
      const entry = overlays[index]!
      if (entry.capturing && topCapturing === undefined) topCapturing = entry
      if (!containsPoint(entry.rect, x, y)) continue
      const handled = entry.component.handleWheel?.(direction, x - entry.rect.x, y - entry.rect.y, entry.rect.width, entry.rect.height) === true
      if (handled) {
        this.host.requestRender()
        return
      }
      if (entry.capturing) {
        if (entry.component.contentScroll === true) {
          this.host.scrollContent(direction, POINTER_WHEEL_LINES)
        }
        return
      }
    }

    if (topCapturing !== undefined) {
      if (topCapturing.component.contentScroll === true) {
        this.host.scrollContent(direction, POINTER_WHEEL_LINES)
        return
      }
      if (topCapturing.component.handleWheel?.(direction, 0, 0, topCapturing.rect.width, topCapturing.rect.height) === true) {
        this.host.requestRender()
      }
      return
    }

    const layout = this.host.getLayout()
    if (layout === undefined) {
      this.host.scrollContent(direction, POINTER_WHEEL_LINES)
      return
    }

    const editorOverlay = layout.editorOverlay
    if (editorOverlay !== undefined) {
      if (containsPoint(editorOverlay.rect, x, y)) {
        if (editorOverlay.component.handleWheel?.(
          direction,
          x - editorOverlay.rect.x,
          y - editorOverlay.rect.y,
          editorOverlay.rect.width,
          editorOverlay.rect.height,
        ) === true) {
          this.host.requestRender()
          return
        }
        if (editorOverlay.component.contentScroll === true) {
          this.host.scrollContent(direction, POINTER_WHEEL_LINES)
        }
        return
      }
      if (editorOverlay.component.contentScroll === true) {
        this.host.scrollContent(direction, POINTER_WHEEL_LINES)
        return
      }
      if (editorOverlay.component.handleWheel?.(direction, 0, 0, editorOverlay.rect.width, editorOverlay.rect.height) === true) {
        this.host.requestRender()
      }
      return
    }

    for (const lane of layout.lanes) {
      if (!containsPoint(lane.rect, x, y)) continue
      const laneLocalX = x - lane.rect.x
      const laneLocalY = y - lane.rect.y
      if (lane.target.handleWheel?.(direction, laneLocalX, laneLocalY, lane.rect.width, lane.rect.height) === true) {
        this.host.requestRender()
        return
      }
      if (lane.target.containsWheel?.(laneLocalX, laneLocalY, lane.rect.width, lane.rect.height) === true) {
        return
      }
      this.host.scrollContent(direction, POINTER_WHEEL_LINES)
      return
    }

    if (layout.dock !== undefined && containsPoint(layout.dock.rect, x, y)) {
      const localX = x - layout.dock.rect.x
      const localY = layout.dock.lineOffset + (y - layout.dock.rect.y)
      const child = layout.dock.children.find(span => localY >= span.start && localY < span.start + span.height)
      if (child !== undefined) {
        const rowOffset = child.rowOffset ?? 0
        const childLocalY = localY - child.start + rowOffset
        const childHeight = child.height + rowOffset
        const target = asPointerTarget(child.component)
        if (target.handleWheel?.(direction, localX, childLocalY, layout.dock.rect.width, childHeight) === true) {
          this.host.requestRender()
          return
        }
        if (target.containsWheel?.(localX, childLocalY, layout.dock.rect.width, childHeight) === true) {
          return
        }
      }
      this.host.scrollContent(direction, POINTER_WHEEL_LINES)
      return
    }

    if (layout.content !== undefined && containsPoint(layout.content.rect, x, y)) {
      const content = layout.content
      const contentX = x - content.rect.x
      const contentRow = content.scrollTop + (y - content.rect.y)
      const child = content.children.find(span => contentRow >= span.start && contentRow < span.start + span.height)
      if (child !== undefined) {
        const rowOffset = child.rowOffset ?? 0
        const target = asPointerTarget(child.component)
        if (target.handleWheel?.(direction, contentX, contentRow - child.start + rowOffset, content.contentWidth, child.height + rowOffset) === true) {
          this.host.requestRender()
          return
        }
      }
    }

    this.host.scrollContent(direction, POINTER_WHEEL_LINES)
  }
}
