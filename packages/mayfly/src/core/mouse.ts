/**
 * Core mouse event parsing, pointer event contracts, and coordinate helpers.
 * Keeps raw SGR/X10 escape decoding and hit-test contracts strictly inside `core/`.
 *
 * @module @ephemeral-ai/mayfly/core/mouse
 */

/** User-selectable mouse handling mode. */
export type MayflyMouseMode = 'on' | 'scroll' | 'off'

/** Mouse button decoded from SGR/X10 reports. */
export type MayflyMouseButton = 'left' | 'middle' | 'right' | 'none'

/** Modifier keys carried on a mouse report. */
export interface MayflyMouseModifiers {
  readonly shift: boolean
  readonly alt: boolean
  readonly ctrl: boolean
}

/** A decoded terminal mouse report with 0-based screen coordinates. */
export type MayflyMouseEvent =
  | {
    readonly kind: 'press' | 'release' | 'drag' | 'move'
    readonly button: MayflyMouseButton
    /** 0-based terminal column (may be negative when dragging outside the viewport). */
    readonly x: number
    /** 0-based terminal row (may be negative when dragging outside the viewport). */
    readonly y: number
    readonly modifiers: MayflyMouseModifiers
    readonly raw: string
  }
  | {
    readonly kind: 'wheel'
    readonly direction: 'up' | 'down' | 'left' | 'right'
    /** 0-based terminal column. */
    readonly x: number
    /** 0-based terminal row. */
    readonly y: number
    readonly modifiers: MayflyMouseModifiers
    readonly raw: string
  }

/** A resolved pointer click delivered in target-local 0-based coordinates. */
export interface MayflyPointerEvent {
  readonly kind: 'click' | 'double-click'
  readonly button: MayflyMouseButton
  readonly localX: number
  readonly localY: number
  readonly screenX: number
  readonly screenY: number
  readonly modifiers: MayflyMouseModifiers
  /** True when the click arrived right after terminal Focus-In (`?1004h`) activation. */
  readonly isWindowActivation: boolean
}

/**
 * How the pointer router treats a left press at a given cell:
 * - `'chrome'`: pure interactive control; consume press/release directly so `TuiAltScreen` never starts selection.
 * - `'selectable'`: interactive text-bearing region; buffer press so dragging hands off cleanly to `TuiAltScreen`
 *   selection/copy while a stationary release triggers a Mayfly click.
 * - `'none'`: non-interactive area; pass straight through to `TuiAltScreen` (drag-select, double/triple-click copy).
 */
export type MayflyPointerHitKind = 'chrome' | 'selectable' | 'none'

/** Hit classification plus an optional semantic target key and target-local hover highlight rect. */
export interface MayflyPointerHit {
  readonly kind: MayflyPointerHitKind
  readonly targetKey?: string | undefined
  /**
   * Optional target-local 0-based rectangle to highlight with `colors.selectedBg` on pointer hover
   * (similar to `Ctrl+X` row selection). Omit when the target should not show a hover band
   * (e.g. conversation stream blocks, scrollbars, plain editor text area, or modal backdrop).
   */
  readonly hoverRect?: PointerRect | undefined
  /** Whether pressing this target starts an interactive drag gesture (e.g. scrollbar scrubbing). */
  readonly draggable?: boolean | undefined
}

/** Core-internal pointer capability implemented by interactive screen components. */
export interface MayflyPointerTarget {
  /** Classify a point in target-local 0-based coordinates before consuming a press. */
  hitKind?(localX: number, localY: number, width: number, height: number): MayflyPointerHit | MayflyPointerHitKind
  /** Handle a stationary click or double-click in target-local 0-based coordinates. */
  handlePointer?(event: MayflyPointerEvent, width: number, height: number): boolean
  /** Begin a pointer drag gesture on press (e.g. scrollbar thumb/track scrubbing); returns a move callback until release. */
  beginDrag?(localX: number, localY: number, width: number, height: number): ((localX: number, localY: number) => boolean) | undefined
  /** Handle a vertical wheel step at target-local 0-based coordinates. */
  handleWheel?(direction: 'up' | 'down', localX: number, localY: number, width: number, height: number): boolean
  /** Return true when vertical wheel events at this point must stay contained and never chain into the primary stream. */
  containsWheel?(localX: number, localY: number, width: number, height: number): boolean
  /** Return true while the target must swallow all clicks (e.g. unprompted OverlayArm). */
  swallowsPointer?(): boolean
  /** Request closing a dismissible overlay via its canonical close path (enforcing dirty-form confirmation). */
  requestBackdropClose?(): boolean
  /** Return true when a stationary click on blank space in the content region should release focus (e.g. focused `Ctrl+X` stream). */
  canDismissOnBlankClick?(): boolean
  /** Release focus when the user clicks blank space in the content region. */
  dismissOnBlankClick?(): boolean
}

/** A 0-based cell rectangle on the terminal screen. */
export interface PointerRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Signed SGR 1006 report (`CSI < Pb ; Px ; Py M|m`); negative coordinates occur when dragging outside the viewport. */
const SGR_MOUSE = /^\x1b\[<(\d+);(-?\d+);(-?\d+)([Mm])$/

/** ESC-stripped SGR report that must be swallowed so raw coordinates never leak into the editor. */
const STRIPPED_SGR_MOUSE = /^\[<\d+;-?\d+;-?\d+[Mm]$/

/** Truncated SGR mouse prefix left behind by a split/timed-out read. */
const PARTIAL_SGR_MOUSE = /^\x1b\[<[\d;-]{1,36}$/

/** Focus-In (`CSI I`) and Focus-Out (`CSI O`) sequences from terminal mode `?1004h`. */
export const FOCUS_IN_SEQUENCE = '\x1b[I'
export const FOCUS_OUT_SEQUENCE = '\x1b[O'

function decodeModifiers(code: number): MayflyMouseModifiers {
  return {
    shift: (code & 4) !== 0,
    alt: (code & 8) !== 0,
    ctrl: (code & 16) !== 0,
  }
}

function decodeButton(low: number): MayflyMouseButton {
  if (low === 0) return 'left'
  if (low === 1) return 'middle'
  if (low === 2) return 'right'
  return 'none'
}

/**
 * Parse a decoded terminal sequence as an SGR 1006 or legacy X10 mouse event.
 * Coordinates are returned as 0-based terminal cells (`x = col - 1`, `y = row - 1`).
 * @param data - one terminal input sequence.
 * @returns the parsed mouse event, or `undefined` when `data` is not a mouse report.
 */
export function parseMouseEvent(data: string): MayflyMouseEvent | undefined {
  let code: number
  let x: number
  let y: number
  let isSgrRelease = false
  let isX10 = false

  if (data.length === 6 && data.startsWith('\x1b[M')) {
    code = data.charCodeAt(3) - 32
    x = data.charCodeAt(4) - 33
    y = data.charCodeAt(5) - 33
    isX10 = true
  } else {
    const match = SGR_MOUSE.exec(data)
    if (match === null) return undefined
    code = Number.parseInt(match[1]!, 10)
    x = Number.parseInt(match[2]!, 10) - 1
    y = Number.parseInt(match[3]!, 10) - 1
    isSgrRelease = match[4] === 'm'
  }

  const modifiers = decodeModifiers(code)
  const low = code & 3

  if ((code & 64) !== 0) {
    // Ignore wheel release suffixes if a terminal emits one.
    if (isSgrRelease) return undefined
    const direction = low === 0 ? 'up' : low === 1 ? 'down' : low === 2 ? 'left' : 'right'
    return { kind: 'wheel', direction, x, y, modifiers, raw: data }
  }

  if ((code & 32) !== 0) {
    if (low === 3) return { kind: 'move', button: 'none', x, y, modifiers, raw: data }
    return { kind: 'drag', button: decodeButton(low), x, y, modifiers, raw: data }
  }

  if (isSgrRelease || (isX10 && low === 3)) {
    return { kind: 'release', button: decodeButton(low), x, y, modifiers, raw: data }
  }

  if (low === 3) return { kind: 'move', button: 'none', x, y, modifiers, raw: data }
  return { kind: 'press', button: decodeButton(low), x, y, modifiers, raw: data }
}

/**
 * True when `data` is a damaged, ESC-stripped, or truncated SGR mouse sequence that
 * should be dropped instead of reaching text inputs.
 * @param data - one terminal input sequence.
 */
export function isMalformedMouseSequence(data: string): boolean {
  return STRIPPED_SGR_MOUSE.test(data) || PARTIAL_SGR_MOUSE.test(data)
}

/**
 * Whether 0-based screen coordinate `(x, y)` lies inside `rect`.
 */
export function containsPoint(rect: PointerRect, x: number, y: number): boolean {
  return rect.width > 0 && rect.height > 0
    && x >= rect.x && x < rect.x + rect.width
    && y >= rect.y && y < rect.y + rect.height
}

/**
 * Normalize a `MayflyPointerHit | MayflyPointerHitKind` return value into a structured hit.
 */
export function normalizePointerHit(hit: MayflyPointerHit | MayflyPointerHitKind | undefined): MayflyPointerHit {
  if (hit === undefined) return { kind: 'none' }
  return typeof hit === 'string' ? { kind: hit } : hit
}

function parseModeToken(value: unknown): MayflyMouseMode | undefined {
  if (typeof value !== 'string') return undefined
  const token = value.trim().toLowerCase()
  if (token === 'on' || token === '1' || token === 'true' || token === 'full') return 'on'
  if (token === 'scroll' || token === 'wheel') return 'scroll'
  if (token === 'off' || token === '0' || token === 'false' || token === 'none') return 'off'
  return undefined
}

/**
 * Resolve the effective mouse mode from the `mayfly.mouse` setting and `MAYFLY_MOUSE` env override.
 * @param setting - the `mayfly.mouse` setting value, if available.
 * @param env - environment variables (defaults to `process.env`).
 */
export function resolveMouseMode(
  setting: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): MayflyMouseMode {
  return parseModeToken(env.MAYFLY_MOUSE) ?? parseModeToken(setting) ?? 'on'
}
