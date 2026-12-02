/**
 * The search line: two rows above the editor, the pattern being typed after its `/` or `?`, and a muted line under it that
 * the owner words (how many matches, which keys). While the line is `editable` it holds keyboard focus: text edits the
 * pattern, `Enter` accepts it, `Esc` (or `Backspace` on an empty pattern) abandons it. Once accepted the line only shows
 * the pattern and the count while the conversation holds the keys. The owner decides what a pattern matches; the line only
 * reports the pattern, the accept, and the abandon.
 * @module
 */
import { Input } from '@earendil-works/pi-tui'
import { getGraphemeSegmenter } from '@earendil-works/pi-tui/dist/utils.js'
import { ACTION_CANCEL, ACTION_INTERRUPT, ACTION_SUBMIT } from './key-actions.ts'
import { matchesKeyAction, matchesKeyId } from './key-matching.ts'
import type { MayflyPointerEvent, MayflyPointerHit, MayflyPointerTarget } from './mouse.ts'
import type { MayflyFocusable, MayflyKeymap, MayflySemanticColors } from './types.ts'
import { truncateToWidth, visibleWidth } from './width.ts'

/** What the owner of a search line hears. */
export interface MayflySearchLineOptions {
  /** `/` searches toward the newer rows, `?` toward the older: the character the line starts with. */
  readonly prefix: '/' | '?'
  /** The pattern changed (typed, deleted, or pasted). */
  readonly onChange: (pattern: string) => void
  /** `Enter`: the reader accepts the pattern. */
  readonly onAccept: () => void
  /** `Esc`, or `Backspace` on an empty pattern: the reader abandons the search. */
  readonly onAbandon: () => void
  /** Pointer click on a frozen search line: resume editing the pattern. */
  readonly onReedit?: () => void
}

/** A lease on the one search line of the screen. */
export interface MayflySearchLine {
  readonly disposed: boolean
  /** The muted line under the pattern: the count of matches and the keys. */
  set(status: string): void
  /** Take keyboard focus and let the pattern be edited. */
  edit(): void
  /** Stop editing: the line keeps showing the pattern, without a cursor, and no longer reads keys. */
  freeze(): void
  /** Close the line. Keyboard focus goes back to the prompt when the line held it. */
  dispose(): void
}

/** What the line paints with, read when it paints: the renderer binds after the screen exists. */
interface MayflySearchLineHost {
  readonly colors: () => MayflySemanticColors | undefined
  readonly keymap: () => MayflyKeymap | undefined
  readonly requestRender: () => void
}

const MARGIN = '  '
const LEAD_COLS = 2
const BODY_START_COL = MARGIN.length + LEAD_COLS

/** The component behind the lease. */
export class SearchLine implements MayflyFocusable, MayflyPointerTarget {
  private readonly input = new Input()
  private status = ''
  private focusedValue = false
  private editable = true

  constructor(private readonly options: MayflySearchLineOptions, private readonly host: MayflySearchLineHost) {}

  get focused(): boolean { return this.focusedValue }
  set focused(value: boolean) {
    this.focusedValue = value
    this.input.focused = value && this.editable
    this.host.requestRender()
  }

  get isEditable(): boolean { return this.editable }

  setEditable(editable: boolean): void {
    this.editable = editable
    this.input.focused = this.focusedValue && editable
    this.host.requestRender()
  }

  setStatus(status: string): void {
    if (status === this.status) return
    this.status = status
    this.host.requestRender()
  }

  invalidate(): void { this.input.invalidate() }

  hitKind(localX: number, localY: number, width: number): MayflyPointerHit {
    if (!Number.isFinite(localX) || !Number.isFinite(localY)) return { kind: 'none' }
    const safeWidth = Math.max(1, Math.floor(width))
    const col = Math.floor(localX)
    const row = Math.floor(localY)
    if (row !== 0 || col < 0 || col >= safeWidth) return { kind: 'none' }
    if (this.editable) return { kind: 'selectable', targetKey: 'search-line:input' }
    const hoverX = Math.min(MARGIN.length, safeWidth - 1)
    return {
      kind: 'chrome',
      targetKey: 'search-line:edit',
      hoverRect: { x: hoverX, y: 0, width: Math.max(1, safeWidth - hoverX), height: 1 },
    }
  }

  handlePointer(event: MayflyPointerEvent, width: number): boolean {
    if (event.button !== 'left' || Math.floor(event.localY) !== 0) return false
    if (!this.editable) {
      if (event.isWindowActivation) return true
      this.placeCursorAt(event.localX, width, false)
      this.options.onReedit?.()
      return true
    }
    this.placeCursorAt(event.localX, width, true)
    this.host.requestRender()
    return true
  }

  private placeCursorAt(localX: number, width: number, scrolled: boolean): void {
    const internals = this.input as unknown as { value: string, cursor: number }
    const value = internals.value
    let startCol = 0
    if (scrolled) {
      const availableWidth = Math.max(1, Math.max(3, Math.floor(width) - MARGIN.length) - LEAD_COLS)
      const totalWidth = visibleWidth(value)
      if (totalWidth >= availableWidth) {
        const scrollWidth = internals.cursor === value.length ? availableWidth - 1 : availableWidth
        if (scrollWidth > 0) {
          const cursorCol = visibleWidth(value.slice(0, internals.cursor))
          const halfWidth = Math.floor(scrollWidth / 2)
          if (cursorCol > totalWidth - halfWidth) startCol = Math.max(0, totalWidth - scrollWidth)
          else if (cursorCol >= halfWidth) startCol = Math.max(0, cursorCol - halfWidth)
        }
      }
    }
    const targetCol = startCol + Math.max(0, Math.floor(localX) - BODY_START_COL)
    let visCol = 0
    let cursor = value.length
    for (const seg of getGraphemeSegmenter().segment(value)) {
      const w = visibleWidth(seg.segment)
      if (targetCol < visCol + w) {
        cursor = seg.index
        break
      }
      visCol += w
    }
    internals.cursor = cursor
  }

  render(width: number): string[] {
    const colors = this.host.colors()
    const muted = (text: string): string => colors === undefined ? text : colors.muted(text)
    const lead = `${this.options.prefix} `
    // The Input draws its own `> ` prompt; the line puts its prefix in the same two columns.
    // Once accepted the pattern is plain text: the input's own cursor would say it can still be typed into.
    const body = this.editable ? this.input.render(Math.max(3, width - MARGIN.length))[0]!.slice(2) : this.input.getValue()
    const first = `${MARGIN}${colors === undefined ? lead : colors.primary(lead)}${body}`
    const second = `${' '.repeat(MARGIN.length + lead.length)}${muted(this.status)}`
    return [truncateToWidth(first, width), truncateToWidth(second, width)]
  }

  handleInput(data: string): void {
    if (!this.editable) return
    const keymap = this.host.keymap()
    if (matchesKeyAction(keymap, data, ACTION_CANCEL) || matchesKeyAction(keymap, data, ACTION_INTERRUPT)) {
      this.options.onAbandon()
      return
    }
    if (matchesKeyAction(keymap, data, ACTION_SUBMIT)) {
      this.options.onAccept()
      return
    }
    const before = this.input.getValue()
    if (before === '' && matchesKeyId(data, 'backspace')) {
      this.options.onAbandon()
      return
    }
    this.input.handleInput(data)
    const after = this.input.getValue()
    this.host.requestRender()
    if (after !== before) this.options.onChange(after)
  }
}
