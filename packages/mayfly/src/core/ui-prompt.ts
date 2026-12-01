/**
 * The painter and the editor adapter behind `prompt` nodes (roadmap slice 1.9b). The first row paints the symbol, the
 * tokens, and the buffer, with the recall position in the right corner; the placeholder is the longest variant that fits;
 * the completion list shows up to five rows. The buffer itself is the existing terminal editor (`createEditor`), so
 * kill ring, undo, paste folding, and input methods stay pi-tui's; this module only mirrors the draft into it and lays
 * its rows out beside the symbol and the tokens.
 *
 * @module @ephemeral-ai/mayfly/core/ui-prompt
 */
import { CURSOR_MARKER } from '@earendil-works/pi-tui'
import type { MayflyPromptNode } from '@ephemeral-ai/mayfly-ui'
import { glyphRows, type MayflyGlyphMode } from './glyphs.ts'
import type { PointerRect } from './mouse.ts'
import type { MayflyComponents, MayflyEditor, MayflySemanticColors } from './types.ts'
import { paintTone } from './ui-paint.ts'
import { PROMPT_COMPLETION_ROWS, promptCompletionStart, promptCompletionsOpen, type UiPromptModel } from './ui-interaction-prompt.ts'

/** The text room a token strip leaves the buffer on the first row before it folds. */
const MIN_TEXT_ROOM = 8

/**
 * The narrowest the editor is laid out. It keeps one cell for its cursor and cannot wrap a wide character into fewer than
 * two (pi-tui 0.84.2 recurses without end on a grapheme wider than its line), so two cells of text need three.
 */
const MIN_EDITOR_WIDTH = 3

/** The cells `+N ` takes in a folded token strip, for up to two digits. */
const FOLD_MARKER_ROOM = 5

type Measure = Pick<MayflyComponents, 'visibleWidth' | 'truncateToWidth'>

/** What the painter reads: the node, the draft state (absent outside an interactive surface), and the palette. */
export interface PromptPaint {
  readonly node: MayflyPromptNode
  /** The draft; a prompt outside an interactive surface paints `node.value` and offers no editing. */
  readonly model: UiPromptModel | undefined
  readonly width: number
  readonly focused: boolean
  readonly colors: MayflySemanticColors
  readonly components: Measure
  readonly glyphs: MayflyGlyphMode | undefined
  /** Core-owned words (`history`, `queued`), through the host catalog. */
  readonly translate: (key: string) => string
  /** The buffer's rows at a width, with the editor's cursor; called only when the buffer or a token is on show. Absent: read-only text. */
  readonly buffer: ((width: number) => string[]) | undefined
}

const inverse = (text: string): string => `\x1b[7m${text}\x1b[0m`
const strong = (text: string): string => `\x1b[1m${text}\x1b[22m`

/**
 * The placeholder variants, longest first. An array is the caller's ladder; a string degrades by dropping its last
 * ` · ` segment, so a placeholder is never cut inside a trigger (`Ask anything · / commands · @ files` becomes
 * `Ask anything · / commands`, then `Ask anything`).
 */
export function placeholderLadder(placeholder: string | readonly string[] | undefined): readonly string[] {
  if (placeholder === undefined) return []
  if (typeof placeholder !== 'string') return placeholder
  const segments = placeholder.split(' · ')
  return segments.map((_, index) => segments.slice(0, segments.length - index).join(' · '))
}

/** The longest variant that fits `room` cells; the shortest, cut with an ellipsis, when none does. */
export function pickPlaceholder(ladder: readonly string[], room: number, components: Measure): string {
  const fits = ladder.find(variant => components.visibleWidth(variant) <= room)
  if (fits !== undefined) return fits
  const last = ladder.at(-1)
  return last === undefined || room <= 0 ? '' : components.truncateToWidth(last, room, '…')
}

/** One token as the row writes it: `[label size ×]`, the whole token inverse while it is selected. */
function paintToken(token: NonNullable<MayflyPromptNode['tokens']>[number], selected: boolean, colors: MayflySemanticColors): string {
  const size = token.size === undefined ? '' : ` ${token.size}`
  if (selected) return inverse(`[${token.label}${size} ×]`)
  return colors.muted('[') + colors.accent(token.label) + (token.size === undefined ? '' : colors.muted(size)) + colors.muted(' ×]')
}

interface TokenStripLayout {
  readonly kept: ReadonlySet<number>
  readonly folded: number
  readonly width: number
  readonly spans: readonly { readonly tokenId: string, readonly startCol: number, readonly endCol: number }[]
}

/** Shared layout math for the token strip: kept token indices, folded count, total width, and 0-based column spans. */
function layoutTokenStrip(node: MayflyPromptNode, selectedId: string | undefined, room: number, components: Measure): TokenStripLayout {
  const tokens = node.tokens ?? []
  if (tokens.length === 0) return { kept: new Set(), folded: 0, width: 0, spans: [] }
  const widths = tokens.map(token => components.visibleWidth(`[${token.label}${token.size === undefined ? '' : ` ${token.size}`} ×]`) + 1)
  const everything = widths.reduce((sum, width) => sum + width, 0)
  // Once any token folds, `+N ` takes a few cells of the room.
  const budget = everything <= room ? everything : room - FOLD_MARKER_ROOM
  const selected = tokens.findIndex(token => token.id === selectedId)
  const newest = tokens.map((_, index) => tokens.length - 1 - index).filter(index => index !== selected)
  const candidates = selected < 0 ? newest : [selected, ...newest]
  const kept = new Set<number>()
  let used = 0
  for (const index of candidates) {
    // The first token always shows, even in a room too small for it; the row clips it.
    if (kept.size > 0 && used + widths[index]! > budget) break
    kept.add(index)
    used += widths[index]!
  }
  const folded = tokens.length - kept.size
  const markerWidth = folded === 0 ? 0 : String(folded).length + 2
  const spans: { readonly tokenId: string, readonly startCol: number, readonly endCol: number }[] = []
  let col = markerWidth
  tokens.forEach((token, index) => {
    if (!kept.has(index)) return
    const chipWidth = widths[index]! - 1
    spans.push({ tokenId: token.id, startCol: col, endCol: col + chipWidth })
    col += widths[index]!
  })
  return { kept, folded, width: used + markerWidth, spans }
}

/**
 * The token strip at a room: every token while they fit, else the newest ones that do behind a muted `+N`; the selected
 * token is always kept. Returns the painted strip and its width, trailing space included.
 */
export function paintTokenStrip(node: MayflyPromptNode, selectedId: string | undefined, room: number, colors: MayflySemanticColors, components: Measure): { readonly text: string, readonly width: number } {
  const tokens = node.tokens ?? []
  if (tokens.length === 0) return { text: '', width: 0 }
  const layout = layoutTokenStrip(node, selectedId, room, components)
  const marker = layout.folded === 0 ? '' : `${colors.muted(`+${String(layout.folded)}`)} `
  const shown = tokens.flatMap((token, index) => layout.kept.has(index) ? [paintToken(token, token.id === selectedId, colors)] : [])
  return { text: `${marker}${shown.join(' ')} `, width: layout.width }
}

/** The right-corner recall marker, `↑ history 2/4`, painted muted. */
function recallCorner(paint: PromptPaint): { readonly text: string, readonly width: number } | undefined {
  const model = paint.model
  const entries = paint.node.recall ?? []
  const entry = model?.recall === undefined ? undefined : entries[model.recall.index]
  if (model?.recall === undefined || entry === undefined) return undefined
  const word = paint.node.recallLabel ?? paint.translate('history')
  const plain = glyphRows([`↑ ${word} ${String(model.recall.index + 1)}/${String(entries.length)}`], paint.glyphs)[0]!
  return { text: paint.colors.muted(plain), width: paint.components.visibleWidth(plain) }
}

/** The caret of an empty buffer: the terminal's cursor marker over one inverse cell, as the editor draws its own. */
function caret(focused: boolean): string {
  return focused ? `${CURSOR_MARKER}${inverse(' ')}` : ''
}

/** The completion rows: `→ label — detail`, the focused row's label bold, an optional key at the right edge. */
function paintCompletions(paint: PromptPaint): string[] {
  const model = paint.model
  const items = paint.node.completions?.items ?? []
  if (model === undefined || !promptCompletionsOpen(model)) return []
  const start = promptCompletionStart(model)
  const c = paint.components
  return items.slice(start, start + PROMPT_COMPLETION_ROWS).map((item, offset) => {
    const focused = start + offset === model.completion.index
    const mark = focused ? paint.colors.primary(strong(glyphRows(['→'], paint.glyphs)[0]!)) : ' '
    const label = focused ? strong(paint.colors.text(item.label)) : paint.colors.text(item.label)
    const detail = item.detail === undefined ? '' : paint.colors.muted(` — ${item.detail}`)
    const left = `${mark} ${label}${detail}`
    const right = item.right === undefined ? '' : paint.colors.muted(item.right)
    const room = paint.width - c.visibleWidth(left) - c.visibleWidth(right)
    // The key sits at the edge when it fits behind two spaces; otherwise the row keeps its text.
    if (right !== '' && room >= 2) return `${left}${' '.repeat(room)}${right}`
    return c.visibleWidth(left) <= paint.width ? left : c.truncateToWidth(left, paint.width, '…')
  })
}

/**
 * The rows of one prompt at `paint.width`: the input row (symbol, tokens, buffer, recall corner), the buffer's later
 * rows under the symbol's indent, then the completion list. Chrome glyphs convert to the active glyph mode; the buffer
 * and the labels the user or the host wrote never do.
 */
export function paintPrompt(paint: PromptPaint): string[] {
  const { node, model, colors, components } = paint
  const width = Math.max(1, paint.width)
  const symbol = node.symbol ?? '> '
  const symbolWidth = components.visibleWidth(symbol)
  const head = node.symbolTone === undefined ? colors.text(symbol) : strong(paintTone(node.symbolTone, symbol, colors))
  const text = model?.text ?? node.value ?? ''
  const tokens = node.tokens ?? []
  const rows: string[] = []
  if (text === '' && tokens.length === 0) {
    const ladder = placeholderLadder(node.placeholder)
    // One cell for the caret and one to spare, as the design's ladder counts.
    const ghost = pickPlaceholder(ladder, width - symbolWidth - 2, components)
    rows.push(components.truncateToWidth(`${head}${caret(paint.focused)}${ghost === '' ? '' : colors.textMuted(ghost)}`, width, ''))
  } else {
    // The corner needs a readable buffer beside it; below that it gives way.
    const marker = recallCorner(paint)
    const corner = marker !== undefined && width >= symbolWidth + marker.width + 1 + MIN_TEXT_ROOM ? marker : undefined
    const reserve = corner === undefined ? 0 : corner.width + 1
    const strip = paintTokenStrip(node, model?.selectedToken, width - symbolWidth - reserve - MIN_TEXT_ROOM, colors, components)
    const room = Math.max(MIN_EDITOR_WIDTH, width - symbolWidth - strip.width - reserve)
    const buffer = model === undefined || paint.buffer === undefined ? text.split('\n').map(line => components.truncateToWidth(line, room, '')) : paint.buffer(room)
    const first = components.truncateToWidth(buffer[0]!, room, '')
    const gap = ' '.repeat(Math.max(0, room - components.visibleWidth(first)))
    // The row is cut at the width last: a symbol and a token wider than a very narrow terminal still never overflow it.
    rows.push(components.truncateToWidth(`${head}${strip.text}${first}${corner === undefined ? '' : `${gap} ${corner.text}`}`, width, ''))
    for (const row of buffer.slice(1)) rows.push(components.truncateToWidth(`${' '.repeat(symbolWidth)}${row}`, width, ''))
  }
  rows.push(...paintCompletions(paint))
  return rows
}

/** Semantic hit target inside a painted `prompt` node. */
export type PromptHit =
  | { readonly kind: 'token-remove', readonly tokenId: string, readonly rect: PointerRect }
  | { readonly kind: 'completion', readonly itemId: string, readonly rect: PointerRect }
  | { readonly kind: 'input', readonly col: number, readonly row: number }

/**
 * Resolve a 0-based prompt-local point `(localX, localY)` to a token chip, completion item, or input cell,
 * sharing exact width and row geometry with {@link paintPrompt}.
 */
export function hitPromptAt(paint: PromptPaint, localX: number, localY: number): PromptHit | undefined {
  const { node, model, components } = paint
  const width = Math.max(1, paint.width)
  if (!Number.isFinite(localX) || !Number.isFinite(localY) || localX < 0 || localX >= width || localY < 0) return undefined
  const row = Math.floor(localY)
  const col = Math.floor(localX)
  const symbol = node.symbol ?? '> '
  const symbolWidth = components.visibleWidth(symbol)
  const text = model?.text ?? node.value ?? ''
  const tokens = node.tokens ?? []
  let bufferRowCount: number
  if (text === '' && tokens.length === 0) {
    bufferRowCount = 1
    if (row === 0) return { kind: 'input', col: Math.max(0, col - symbolWidth), row: 0 }
  } else {
    const marker = recallCorner(paint)
    const corner = marker !== undefined && width >= symbolWidth + marker.width + 1 + MIN_TEXT_ROOM ? marker : undefined
    const reserve = corner === undefined ? 0 : corner.width + 1
    const strip = layoutTokenStrip(node, model?.selectedToken, width - symbolWidth - reserve - MIN_TEXT_ROOM, components)
    const room = Math.max(MIN_EDITOR_WIDTH, width - symbolWidth - strip.width - reserve)
    const buffer = model === undefined || paint.buffer === undefined ? text.split('\n') : paint.buffer(room)
    bufferRowCount = Math.max(1, buffer.length)
    if (row === 0) {
      for (const span of strip.spans) {
        const start = symbolWidth + span.startCol
        const end = Math.min(width, symbolWidth + span.endCol)
        if (col >= start && col < end) {
          return { kind: 'token-remove', tokenId: span.tokenId, rect: { x: start, y: 0, width: Math.max(1, end - start), height: 1 } }
        }
      }
      if (corner !== undefined && col >= width - corner.width) return undefined
      return { kind: 'input', col: Math.max(0, col - symbolWidth - strip.width), row: 0 }
    }
    if (row < bufferRowCount) return { kind: 'input', col: Math.max(0, col - symbolWidth), row }
  }
  if (model !== undefined && promptCompletionsOpen(model)) {
    const items = node.completions?.items ?? []
    const start = promptCompletionStart(model)
    const visible = items.slice(start, start + PROMPT_COMPLETION_ROWS)
    const item = visible[row - bufferRowCount]
    if (item !== undefined) {
      const rect: PointerRect = width > 2 ? { x: 1, y: row, width: width - 2, height: 1 } : { x: 0, y: row, width, height: 1 }
      return { kind: 'completion', itemId: item.id, rect }
    }
  }
  return undefined
}

/** What the host-editor painter reads: the node, the width, the palette, and the host's buffer. */
interface HostedPromptPaint {
  readonly node: MayflyPromptNode
  readonly width: number
  readonly colors: MayflySemanticColors
  readonly components: Measure
  /** The host editor's rows at a width: its buffer with the cursor, and the completion list it opens under it. */
  readonly buffer: (width: number) => string[]
}

/**
 * The rows of the prompt of an editor shell: the symbol (bold in its tone) beside the host editor's first row, the later
 * rows under the symbol's indent. The draft, the placeholder, and the tokens are the surface model's and a shell has
 * none; the editor paints its own cursor.
 */
export function paintHostedPrompt(paint: HostedPromptPaint): string[] {
  const { node, colors, components } = paint
  const width = Math.max(1, paint.width)
  const symbol = node.symbol ?? '> '
  const symbolWidth = components.visibleWidth(symbol)
  const head = node.symbolTone === undefined ? colors.text(symbol) : strong(paintTone(node.symbolTone, symbol, colors))
  const [first = '', ...rest] = paint.buffer(Math.max(MIN_EDITOR_WIDTH, width - symbolWidth))
  return [components.truncateToWidth(`${head}${first}`, width, ''), ...rest.map(row => components.truncateToWidth(`${' '.repeat(symbolWidth)}${row}`, width, ''))]
}

/**
 * The terminal editor behind one prompt. The surface model owns the draft; this mirrors it into the editor when the
 * model moves (a recall, a reset, a submit) and reports the editor's own edits back. Enter never reaches the editor, so
 * it cannot submit or clear itself, and a bracketed paste is tracked so a chunk of it is never read as a key.
 */
export class UiPromptEditor {
  private readonly editor: MayflyEditor
  private pasting = false
  private change: ((value: string) => void) | undefined

  constructor(components: Pick<MayflyComponents, 'createEditor'>) {
    this.editor = components.createEditor()
    this.editor.disableSubmit = true
    this.editor.onChange = () => { this.change?.(this.editor.getExpandedText()) }
  }

  /** Whether a bracketed paste has begun and not yet ended: its chunks are text whatever they spell. */
  get pending(): boolean { return this.pasting }

  /** Where the editor reports its edits; core passes the surface model. */
  onChange(listener: ((value: string) => void) | undefined): void { this.change = listener }

  /** Show the model's draft when the editor holds something else, without reporting it back as an edit. */
  sync(text: string): void {
    if (this.editor.getExpandedText() === text) return
    const listener = this.change
    this.change = undefined
    try { this.editor.setText(text) } finally { this.change = listener }
  }

  /** The buffer's rows at `width`, with the cursor while focused. */
  render(width: number, focused: boolean): string[] {
    this.editor.focused = focused
    return this.editor.renderContent(width)
  }

  handleInput(data: string): void {
    const begin = data.lastIndexOf('\x1b[200~')
    const end = data.lastIndexOf('\x1b[201~')
    if (begin >= 0 || end >= 0) this.pasting = begin > end
    this.editor.handleInput?.(data)
  }

  newline(): void { this.editor.insertText('\n') }

  /** Replace a trailing `\` with a newline (`\`+`Enter` universal fallback). */
  backslashNewline(): boolean {
    const text = this.editor.getExpandedText()
    if (!text.endsWith('\\')) return false
    const next = `${text.slice(0, -1)}\n`
    const listener = this.change
    this.change = undefined
    try { this.editor.setText(next) } finally { this.change = listener }
    this.change?.(next)
    return true
  }

  invalidate(): void { this.editor.invalidate() }

  /** Place the underlying terminal editor's caret at a visual `(col, row)` inside the buffer when supported. */
  placeCursorAtPoint(col: number, row: number): boolean {
    const target = this.editor as MayflyEditor & { placeCursorAtPoint?(localCol: number, localRow: number): boolean }
    return target.placeCursorAtPoint?.(col, row) === true
  }

  set focused(value: boolean) { this.editor.focused = value }

  /** Drop the editor's callbacks and buffer; the compiler calls it when the renderer lets the prompt go. */
  release(): void {
    this.editor.focused = false
    this.change = undefined
    this.pasting = false
    this.editor.onChange = undefined
    this.editor.setText('')
  }
}
