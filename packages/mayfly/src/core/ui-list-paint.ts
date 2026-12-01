/**
 * The list painter (spec 4.4): rows of one list as the kit draws them, in their cacheable form. A row is a function of
 * its item and its state bits (focused, selected, open, segment, width), so a cursor move repaints two rows. Rows have
 * varying height (a wrapped label, a body), so windowing runs over a prefix-sum index of the rows' line counts, and
 * `maxRows` windows over entries with the `↑ n more · ↓ n more` row.
 *
 * @module @ephemeral-ai/mayfly/core/ui-list-paint
 */

import { stripVTControlCharacters } from 'node:util'
import { fitSpans, hasMotion } from './ui-motion-text.ts'
import type { MayflyInlineSpan, MayflyListCell, MayflyListItem, MayflyListNode } from '@ephemeral-ai/mayfly-ui'
import type { PointerRect } from './mouse.ts'
import type { MayflySemanticColors } from './types.ts'
import { scanContentLines, type ContentLineScan } from './content-segments.ts'
import { paintSpan, paintTone } from './ui-paint.ts'
import { segmentLine, type SegmentView } from './ui-list-segment.ts'
import type { UiRowCache } from './ui-row-cache.ts'
import { countWork, type MayflyWorkCounters } from './ui-work-counters.ts'
import { concatRows, mapRows, prepareRows, rowSourceOf, sliceRows, virtualRows, type RowSource } from './ui-rows.ts'
import { countMatches, highlightLine, highlightPattern } from './ui-find.ts'
import { sliceByColumn, visibleWidth, wrapTextWithAnsi } from './width.ts'

/** One visible row of a list: the item and how the model sees it (tree depth, disclosure) and where it sits. */
export interface ListRowSpec {
  readonly item: MayflyListItem
  readonly depth: number
  readonly last: boolean
  readonly expandable: boolean
  readonly open: boolean
  /** The visible position of the row, so numbers stay stable while the window scrolls. */
  readonly position: number
}

/** Where `paintList` keeps the rows it has painted, and the sink that counts the ones it had to paint. */
export interface ListRowMemo {
  readonly cache: UiRowCache
  readonly counters?: MayflyWorkCounters | undefined
}

export interface ListPaintOptions {
  readonly rows: readonly ListRowSpec[]
  /** The list's cursor row, drawn bold even while the list has no focus. */
  readonly cursorId: string | undefined
  /** The list holds focus: its cursor row shows the arrow. */
  readonly focused: boolean
  /** The focus marker that rides after the arrow. */
  readonly marker: string
  readonly selectedIds: readonly string[]
  /** The text typed into each `input` row, by item id. */
  readonly inputs?: Readonly<Record<string, string>> | undefined
  /** Where in its text the cursor row's caret stands, when that is known; after the text otherwise. */
  readonly inputCaret?: number | undefined
  /** A row's segment state, for the strip on the focused row. */
  readonly segment?: ((item: MayflyListItem) => SegmentView | undefined) | undefined
  /** The strip's caption in the reserved footer when the segment has no label of its own. */
  readonly segmentLabel?: string
  /** Paints a node body at a width. */
  readonly body?: ((item: MayflyListItem, width: number) => readonly string[]) | undefined
  /** Items before and after the materialized rows, which `maxRows` counts as hidden. */
  readonly before?: number
  readonly after?: number
  /** All visible items of the list, for the `maxRows` test; the materialized rows when absent. */
  readonly total?: number
  /** A painted row ahead of the list's own, windowed with them (a legacy filter echo). */
  readonly lead?: string
  readonly translate?: ((key: string, values?: Readonly<Record<string, string | number>>) => string) | undefined
  /** The list lies in flow content that an outer scroll windows: its node bodies paint in full, not to the viewport. */
  readonly flow?: boolean
  /** Asks where one item's first line stands among the list's rows; `found` hears it, or `undefined` when the item is not painted whole. */
  readonly locate?: { readonly id: string, readonly found: (line: number | undefined) => void } | undefined
  readonly memo?: ListRowMemo | undefined
}

/** A `body` or `item` entry carries its rows as the painters made them: the band and the search marks are laid over them last. */
interface RowFlags {
  /** The cursor row's block takes the band. */
  readonly banded: boolean
  /** The row belongs to the cursor's block, whose current match is drawn stronger. */
  readonly block: boolean
}

type Entry =
  | { readonly kind: 'group' | 'rule' | 'gap' | 'filter', readonly lines: readonly string[] }
  | ({ readonly kind: 'body', readonly id: string, readonly spec: ListRowSpec, readonly lines: readonly string[] } & RowFlags)
  | ({ readonly kind: 'item', readonly id: string, readonly spec: ListRowSpec, readonly lines: readonly string[] } & RowFlags)

/** The 0-based start column of a row's native disclosure glyph (`▸`/`▾`), matching {@link prefixOf}. */
function disclosureStartCol(item: MayflyListItem, depth: number): number {
  return 2 + (item.indent ?? 0) + (depth === 0 ? 0 : depth * 2)
}

/** The 0-based start column of a row's label text, matching {@link prefixOf}. */
function labelStartCol(item: MayflyListItem, spec: ListRowSpec, numbered: boolean, digits: number, hasCheck: boolean): number {
  return disclosureStartCol(item, spec.depth) + (spec.expandable ? 2 : 0) + (numbered ? digits + 2 : 0) + (hasCheck ? 2 : 0)
}

const strong = (text: string): string => `\x1b[1m${text}\x1b[22m`
const DEFAULT_METER_WIDTH = 8
const DETAIL_MIN_WIDTH = 40
const ELLIPSIS = '…'

/** Pad a painted line to `width` columns, or return it unchanged when it is already as wide. */
function padTo(line: string, width: number): string {
  const missing = width - visibleWidth(line)
  return missing > 0 ? `${line}${' '.repeat(missing)}` : line
}

/** Cut a painted line to `width` columns; the ellipsis keeps the style the cut left open, and the row ends reset. */
function clipRow(line: string, width: number): string {
  return visibleWidth(line) <= width ? line : `${sliceByColumn(line, 0, Math.max(0, width - 1), true)}${ELLIPSIS}\x1b[0m`
}

function spansText(spans: readonly MayflyInlineSpan[], colors: MayflySemanticColors): string {
  return spans.map(span => paintSpan(span, colors)).join('')
}

/** The check column of a row: `●` chosen, `○` not, `◐` for a parent with some of its children chosen. */
function checkOf(node: ListNodeView, spec: ListRowSpec, selected: boolean, selectedIds: readonly string[]): string {
  if (node.mode !== 'multiple') return ''
  if (node.mode === 'multiple' && node.tree === true) {
    const children = node.items.filter(child => child.parentId === spec.item.id)
    if (children.length > 0) {
      const chosen = children.filter(child => selectedIds.includes(child.id)).length
      return chosen === 0 ? (selected ? '●' : '○') : chosen === children.length ? '●' : '◐'
    }
  }
  return selected ? '●' : '○'
}

type ListNodeView = Pick<MayflyListNode, 'items' | 'marker' | 'marks' | 'mode' | 'tree' | 'numbered' | 'maxRows' | 'highlight' | 'groupGap' | 'filter'>

/** A one-row meter: `▰` filled in the tone, `▱` empty and muted. */
function meterText(meter: NonNullable<MayflyListItem['meter']>, colors: MayflySemanticColors): string {
  const width = meter.width ?? DEFAULT_METER_WIDTH
  const filled = Math.round((meter.value / meter.max) * width)
  return `${paintTone(meter.tone ?? 'primary', '▰'.repeat(filled), colors)}${colors.muted('▱'.repeat(width - filled))}`
}

/** The text after the label: the live mark, badge, and meter. The description follows in its own column. */
function labelTail(item: MayflyListItem, colors: MayflySemanticColors): string {
  const current = item.current === true ? ` ${colors.primary('✓')}` : ''
  const badge = item.badge === undefined ? '' : ` ${colors.muted(`[${item.badge}]`)}`
  const meter = item.meter === undefined ? '' : ` ${meterText(item.meter, colors)}`
  return `${current}${badge}${meter}`
}

/** The row's description, muted: the item's `detail` (or `detailSpans`) and the reason a row is disabled; empty when it has none. */
function descriptionOf(item: MayflyListItem, colors: MayflySemanticColors): string {
  const detail = item.detailSpans !== undefined
    ? item.detailSpans.length === 0 ? '' : spansText(item.detailSpans, colors)
    : item.detail === undefined ? '' : colors.muted(item.detail.startsWith('—') ? item.detail.slice(1).trimStart() : item.detail)
  const reason = item.disabled === true && item.disabledReason !== undefined ? colors.muted(`— ${item.disabledReason}`) : ''
  return [detail, reason].filter(part => part.length > 0).join(' ')
}

/** The columns between a row's label and its description. */
const COLUMN_GAP = 2
/** The widest share of the row the label column may take, so a long name never pushes its description off the row. */
const COLUMN_SHARE = 0.6
const labelColumns = new WeakMap<readonly MayflyListItem[], number>()

/** The visible width of a row's label with its live mark, badge, and meter: what the description column lines up behind. */
function labelWidth(item: MayflyListItem): number {
  const label = item.labelSpans !== undefined ? item.labelSpans.reduce((sum, span) => sum + visibleWidth(span.text), 0) : visibleWidth(item.label)
  const current = item.current === true ? 2 : 0
  const badge = item.badge === undefined ? 0 : visibleWidth(item.badge) + 3
  const meter = item.meter === undefined ? 0 : (item.meter.width ?? DEFAULT_METER_WIDTH) + 1
  return label + current + badge + meter
}

const segmentLists = new WeakMap<readonly MayflyListItem[], { readonly label: string | undefined } | null>()

/** The segment a list carries (the caption its first segment names itself with), or `null` when no row has one; kept for the list's items. */
function segmentOf(items: readonly MayflyListItem[]): { readonly label: string | undefined } | null {
  let found = segmentLists.get(items)
  if (found === undefined) {
    const first = items.find(item => item.segment !== undefined)
    found = first === undefined ? null : { label: first.segment!.label }
    segmentLists.set(items, found)
  }
  return found
}

/** The widest label of a list, kept for the list's items: the column stays put while a filter narrows the rows. */
function labelColumn(items: readonly MayflyListItem[]): number {
  let width = labelColumns.get(items)
  if (width === undefined) {
    width = 0
    for (const item of items) if (item.gap !== true && item.rule === undefined && item.wrap !== true) width = Math.max(width, labelWidth(item))
    labelColumns.set(items, width)
  }
  return width
}

interface RowState {
  readonly node: ListNodeView
  /** The list's columns at this width, when its rows carry cells. */
  readonly plan: CellPlan | undefined
  readonly spec: ListRowSpec
  readonly on: boolean
  readonly focused: boolean
  readonly width: number
  readonly marker: string
  readonly check: string
  readonly number: string
  /** The columns the label (with its mark) takes before the description column starts; 0 when the row has no column. */
  readonly column: number
  readonly view: SegmentView | undefined
  /** The text of an `input` row; empty for every other row. */
  readonly text: string
  /** Where the caret stands in `text`, while the cursor is on a focused `input` row. */
  readonly caret: number | undefined
}

/** Columns between two cells of a row, and the least width a column gives up to before the row sheds a whole one. */
const CELL_GAP = 2
const CELL_MIN_WIDTH = 10

/** The columns of a list's cells at one width: how wide each is, and which the row has given up. */
interface CellPlan {
  /** The width of each column; `0` for a column given up. */
  readonly widths: readonly number[]
  /** Identifies the plan in a row's memo key. */
  readonly signature: string
}

const cellPlans = new WeakMap<readonly MayflyListItem[], { readonly width: number, readonly colors: MayflySemanticColors, readonly plan: CellPlan | undefined }>()

const cellText = (cell: MayflyListCell | undefined, colors: MayflySemanticColors): string => cell === undefined ? '' : spansText(cell.spans, colors)

/**
 * The columns of a list's cells: each is as wide as its widest cell over all the list's rows (not only the window), so
 * the rows line up however the window scrolls. A row wider than `width` first narrows the columns that have a `max`
 * (widest first), then gives up whole columns, the highest `shed` first; `undefined` when no row carries cells.
 */
function cellPlanOf(node: ListNodeView, width: number, colors: MayflySemanticColors): CellPlan | undefined {
  const held = cellPlans.get(node.items)
  if (held !== undefined && held.width === width && held.colors === colors) return held.plan
  const rows = node.items.filter(item => item.cells !== undefined)
  const count = rows.reduce((most, item) => Math.max(most, item.cells!.length), 0)
  let plan: CellPlan | undefined
  if (count > 0) {
    const natural: number[] = []
    const cap: (number | undefined)[] = []
    const shed: (number | undefined)[] = []
    const reserve: number[] = []
    for (let column = 0; column < count; column += 1) {
      let widest = 0
      for (const item of rows) {
        const cell = item.cells![column]
        if (cell === undefined) continue
        widest = Math.max(widest, visibleWidth(cellText(cell, colors)))
        if (cell.max !== undefined) cap[column] = Math.max(cap[column] ?? 0, cell.max)
        if (cell.shed !== undefined) shed[column] = Math.max(shed[column] ?? 0, cell.shed)
        if (cell.min !== undefined) reserve[column] = Math.max(reserve[column] ?? 0, cell.min)
      }
      natural.push(Math.max(reserve[column] ?? 0, cap[column] === undefined ? widest : Math.min(widest, cap[column]!)))
    }
    // What leads every row before its cells: the cursor gutter and the row's own label.
    const lead = rows.reduce((most, item) => Math.max(most, 2 + (item.indent ?? 0) + visibleWidth(item.labelSpans === undefined ? item.label : spansText(item.labelSpans, colors))), 0)
    // The widest right-edge text of any row, and the column before it, are kept out of the columns' room.
    const edge = rows.reduce((most, item) => Math.max(most, item.right === undefined ? 0 : visibleWidth(spansText(item.right, colors)) + 1), 0)
    // A column no row fills takes no room, unless it reserves some.
    const kept = natural.map(w => w > 0)
    const fit = (): number[] | undefined => {
      const widths = natural.map((w, column) => kept[column] ? w : 0)
      const shown = kept.filter(Boolean).length
      let excess = lead + widths.reduce((sum, w) => sum + w, 0) + CELL_GAP * Math.max(0, shown - 1) + edge - width
      while (excess > 0) {
        let widest = -1
        for (let column = 0; column < count; column += 1) {
          if (kept[column] && cap[column] !== undefined && widths[column]! > CELL_MIN_WIDTH && (widest < 0 || widths[column]! > widths[widest]!)) widest = column
        }
        if (widest < 0) return undefined
        widths[widest]! -= 1
        excess -= 1
      }
      return widths
    }
    let widths = fit()
    while (widths === undefined) {
      let drop = -1
      for (let column = 0; column < count; column += 1) {
        if (kept[column] && shed[column] !== undefined && (drop < 0 || shed[column]! >= shed[drop]!)) drop = column
      }
      if (drop < 0) { widths = natural.map((w, column) => kept[column] ? w : 0); break }
      kept[drop] = false
      widths = fit()
    }
    plan = { widths, signature: widths.join(',') }
  }
  cellPlans.set(node.items, { width, colors, plan })
  return plan
}

/** A row's cells in the list's columns, a gap between two: padded to its column, right-aligned or left, cut with an ellipsis when it is wider. */
function cellsOf(item: MayflyListItem, plan: CellPlan | undefined, colors: MayflySemanticColors): string {
  if (plan === undefined || item.cells === undefined) return ''
  let line = ''
  plan.widths.forEach((width, column) => {
    if (width === 0) return
    const gap = line === '' ? '' : ' '.repeat(CELL_GAP)
    const cell = item.cells![column]
    const text = clipRow(cellText(cell, colors), width)
    const spare = ' '.repeat(Math.max(0, width - visibleWidth(text)))
    line += `${gap}${cell?.align === 'right' ? `${spare}${text}` : `${text}${spare}`}`
  })
  return line
}

/** The columns before the label: the gutter, indent, tree guides, disclosure, number, and check. */
function prefixOf(state: RowState, colors: MayflySemanticColors): string {
  const { spec, on, focused } = state
  const item = spec.item
  const disabled = item.disabled === true
  const showArrow = on && !disabled && state.node.marker !== 'band' && (focused || state.node.marker === 'selection')
  const arrow = showArrow ? strong(focused ? colors.primary('→') : colors.muted('→')) : ' '
  const gutter = `${arrow}${showArrow && focused ? state.marker : ' '}`
  const indent = item.indent === undefined ? '' : ' '.repeat(item.indent)
  const guides = spec.depth === 0 ? '' : `${'  '.repeat(spec.depth - 1)}${colors.muted(spec.last ? '╰ ' : '│ ')}`
  const glyph = spec.open ? '▾' : '▸'
  const disclosure = spec.expandable ? `${on ? colors.primary(glyph) : colors.muted(glyph)} ` : ''
  const number = state.number === '' ? '' : `${colors.muted(`${state.number}.`)} `
  const check = state.check === '' ? '' : `${state.check === '○' || disabled ? colors.muted(state.check) : colors.primary(state.check)} `
  return `${gutter}${indent}${guides}${disclosure}${number}${check}`
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** The character under a caret, or nothing where the caret stands after the last character of a line. */
function underCaret(tail: string): string {
  const [first] = GRAPHEMES.segment(tail)
  return first === undefined || first.segment === '\n' ? '' : first.segment
}

/** An `input` row's label and what was typed after it, with a block on the character the caret stands on while the cursor is on it. */
function inputOf(state: RowState, colors: MayflySemanticColors): string {
  const item = state.spec.item
  const label = state.on ? strong(colors.textStrong(item.label)) : colors.text(item.label)
  const { text, caret } = state
  if (text === '' && caret === undefined) return label
  const paint = (part: string): string => part === '' ? '' : state.on ? colors.textStrong(part) : colors.text(part)
  const lead = `${label}${colors.muted(':')} `
  if (caret === undefined) return `${lead}${paint(text)}`
  const under = underCaret(text.slice(caret))
  return `${lead}${paint(text.slice(0, caret))}\x1b[7m${under === '' ? ' ' : paint(under)}\x1b[27m${paint(text.slice(caret + under.length))}`
}

function labelOf(state: RowState, colors: MayflySemanticColors, room: number): string {
  const item = state.spec.item
  if (item.input !== undefined) return inputOf(state, colors)
  if (item.labelSpans !== undefined) return spansText(item.wrap === true ? item.labelSpans : fitSpans(item.labelSpans, room), colors)
  if (item.disabled === true) return colors.muted(item.label)
  // One rule for every picker: the cursor row is bold white, the live row takes the theme color (bold when the cursor is on it).
  const painted = item.current === true ? colors.primary(item.label) : state.on ? colors.textStrong(item.label) : colors.text(item.label)
  return state.on ? strong(painted) : painted
}

/** The row's head as one painted line, before wrapping, the strip, and the right spans. */
function headOf(state: RowState, colors: MayflySemanticColors): { readonly prefix: string, readonly line: string } {
  const prefix = prefixOf(state, colors)
  const item = state.spec.item
  // A row with cells lines them up in the list's columns (the label is then its lead); its description follows them.
  const cells = cellsOf(item, state.plan, colors)
  const head = `${prefix}${labelOf(state, colors, state.width - visibleWidth(prefix))}${labelTail(item, colors)}${cells}`
  const placeholder = item.input?.placeholder !== undefined && state.text === '' ? colors.muted(item.input.placeholder) : undefined
  const description = state.width <= DETAIL_MIN_WIDTH ? '' : placeholder ?? descriptionOf(item, colors)
  if (description.length === 0) return { prefix, line: head }
  // The description starts in a column behind the widest label; a wrapped row keeps it one space after its label.
  const lead = cells !== '' ? COLUMN_GAP : state.column === 0 ? 1 : Math.max(COLUMN_GAP, visibleWidth(prefix) + state.column + COLUMN_GAP - visibleWidth(head))
  return { prefix, line: `${head}${' '.repeat(lead)}${description}` }
}

/**
 * Wrap a row's text under its own prefix: continuation lines align under the label (or under the text after a leading
 * glyph, with `hang`), `wrapMax` keeps the first lines.
 */
function wrapped(state: RowState, head: { readonly prefix: string, readonly line: string }, colors: MayflySemanticColors, translate: ListPaintOptions['translate']): readonly string[] {
  const margin = visibleWidth(head.prefix)
  const text = head.line.slice(head.prefix.length)
  // The hang is the leading glyph's width: it stays on the first line and the text wraps in the room that is left.
  const hang = Math.min(state.spec.item.hang ?? 0, visibleWidth(text))
  const lead = hang === 0 ? '' : sliceByColumn(text, 0, hang, true)
  const pieces = wrapTextWithAnsi(hang === 0 ? text : sliceByColumn(text, hang, visibleWidth(text) - hang, true), Math.max(1, state.width - margin - hang))
  const lines = pieces.map((piece, index) => `${index === 0 ? `${head.prefix}${lead}` : ' '.repeat(margin + hang)}${piece}`)
  const limit = state.spec.item.wrapMax
  if (limit === undefined || lines.length <= limit) return lines
  const more = translate?.('▸ {count} more lines · Enter', { count: lines.length - limit }) ?? `▸ ${String(lines.length - limit)} more lines · Enter`
  return [...lines.slice(0, limit), `${' '.repeat(margin + hang)}${colors.muted(more)}`]
}

/** Whether a row belongs to the block of the item that holds the cursor, however deep it sits under it. */
function within(item: MayflyListItem, cursorId: string, parents: ReadonlyMap<string, string>): boolean {
  let parent = item.under
  for (let depth = 0; parent !== undefined && depth < 4; depth += 1) {
    if (parent === cursorId) return true
    parent = parents.get(parent)
  }
  return false
}

/** The rows of one item: its head (wrapped or one line, with its strip or right spans) and nothing else. */
function headLines(state: RowState, colors: MayflySemanticColors, translate: ListPaintOptions['translate']): readonly string[] {
  const { spec, width } = state
  const item = spec.item
  if (item.gap === true) return ['']
  if (item.rule !== undefined) {
    const text = item.rule.length === 0 ? '' : ` ${item.rule}`
    return [colors.muted(`  ${'─'.repeat(Math.max(2, width - 2 - visibleWidth(text)))}${text}`)]
  }
  const head = headOf(state, colors)
  let line = head.line
  const spans = state.on && item.rightFocus !== undefined ? item.rightFocus : item.right
  if (spans !== undefined) {
    const right = spansText(spans, colors)
    line = `${padTo(clipRow(line, Math.max(1, width - visibleWidth(right) - 1)), width - visibleWidth(right))}${right}`
  }
  // A typed text wraps, so all of it and its caret stay in sight.
  if (item.wrap === true || state.text !== '') return wrapped(state, { prefix: head.prefix, line }, colors, translate)
  return [clipRow(line, width)]
}

/**
 * The line table of one item's string body, kept on the admitted item so an open body scans once and the list window
 * paints only the rows it shows — a body of any size costs the window's rows, never the document's.
 */
const bodyScans = new WeakMap<MayflyListItem, ContentLineScan>()

function bodyScan(item: MayflyListItem, body: string, counters: MayflyWorkCounters | undefined): ContentLineScan {
  let scan = bodyScans.get(item)
  if (scan === undefined) {
    scan = scanContentLines(body)
    countWork(counters, 'linesEstimated', scan.starts.length)
    bodyScans.set(item, scan)
  }
  return scan
}

/** The lines of an open body: guides for text, content for a node. */
function bodyLines(spec: ListRowSpec, width: number, colors: MayflySemanticColors, paintBody: ListPaintOptions['body'], counters: MayflyWorkCounters | undefined): readonly string[] {
  // Only an open row with a body asks for its body lines.
  const item = spec.item
  const body = item.body!
  const indent = ' '.repeat(item.indent ?? 0)
  const always = item.bodyAlways === true
  if (typeof body === 'string') {
    const scan = bodyScan(item, body, counters)
    // `split('\n')` parity: an empty body is one empty line under the guide.
    const count = Math.max(1, scan.starts.length)
    const last = count - 1
    return virtualRows({
      get length() { return count },
      declaredWidth: width,
      // Admission strips the markers from body text, so a caret or sentinel search skips the body whole.
      markerFree: true,
      row(index) {
        // The facade clamps reads to `index < count`; past `starts.length` only the empty body's single row exists.
        countWork(counters, 'rowsMaterialized')
        const line = index < scan.starts.length ? body.slice(scan.starts[index]!, scan.ends[index]!) : ''
        return always
          ? clipRow(`${indent}       ${colors.muted(line)}`, width)
          : clipRow(`${indent}    ${colors.muted(index === last ? '╰ ' : '│ ')}${colors.muted(line)}`, width)
      },
    })
  }
  if (paintBody === undefined) return []
  if (always) return mapRows(paintBody(item, Math.max(1, width - 2 - indent.length)), line => `${indent}  ${line}`)
  const lines = paintBody(item, Math.max(1, width - 6 - indent.length))
  return mapRows(lines, (line, index) => `${indent}    ${colors.muted(index === lines.length - 1 ? '╰ ' : '│ ')}${line}`)
}

/**
 * The rows of an item whose body leads them (`bodyLead`): no head line, the lead spans after the cursor gutter on the
 * body's first row, and the body in the columns that remain with its other rows under it.
 */
function leadedLines(state: RowState, colors: MayflySemanticColors, paintBody: ListPaintOptions['body']): readonly string[] {
  const item = state.spec.item
  const prefix = prefixOf(state, colors)
  const lead = spansText(item.bodyLead!, colors)
  const margin = visibleWidth(prefix) + visibleWidth(lead)
  const rows = paintBody === undefined ? [] : paintBody(item, Math.max(1, state.width - margin))
  if (rows.length === 0) return [`${prefix}${lead}`]
  const pad = ' '.repeat(margin)
  return mapRows(rows, (line, index) => `${index === 0 ? `${prefix}${lead}` : pad}${line}`)
}

/** Where the current match of a search stands: which entry, which of its rows, and which match of that row. */
interface CurrentMatch {
  readonly entry: number
  readonly line: number
  readonly within: number
}

/**
 * The `nth` match (counted through the rows of the cursor's block, head first) of a search, or the last one when the block
 * holds fewer.
 */
function currentMatch(entries: readonly Entry[], find: RegExp, nth: number | undefined): CurrentMatch | undefined {
  if (nth === undefined) return undefined
  const counts: { readonly entry: number, readonly line: number, readonly count: number }[] = []
  let total = 0
  entries.forEach((entry, index) => {
    if ((entry.kind !== 'item' && entry.kind !== 'body') || !entry.block) return
    for (let line = 0; line < entry.lines.length; line += 1) {
      const count = countMatches(entry.lines[line]!, find)
      if (count === 0) continue
      counts.push({ entry: index, line, count })
      total += count
    }
  })
  if (total === 0) return undefined
  let remaining = Math.min(Math.max(0, nth), total - 1)
  let index = 0
  while (remaining >= counts[index]!.count) {
    remaining -= counts[index]!.count
    index += 1
  }
  const found = counts[index]!
  return { entry: found.entry, line: found.line, within: remaining }
}

/** The list-wide values one item's rows paint from: the same for every row of one list paint. */
interface ListPaintContext {
  readonly node: ListNodeView
  readonly width: number
  readonly colors: MayflySemanticColors
  readonly options: ListPaintOptions
  readonly numbered: boolean
  readonly digits: number
  readonly column: number
  readonly plan: CellPlan | undefined
  readonly parents: ReadonlyMap<string, string>
}

/** The entries one visible row paints, and the state a following row needs. */
interface PaintedItemEntries {
  readonly entries: readonly Entry[]
  /** The open group after this row: an ungrouped row keeps the one before it. */
  readonly group: string | undefined
  readonly focusedWithout: boolean
  readonly footerFor: SegmentView | undefined
}

/** The entries of one row: its group heading, head lines, and open body, painted from the memo when its state still matches. */
function paintItemEntries(context: ListPaintContext, spec: ListRowSpec, group: string | undefined): PaintedItemEntries {
  const { node, width: available, colors, options, numbered, digits, column, plan, parents } = context
  const entries: Entry[] = []
  let focusedWithout = false
  let footerFor: SegmentView | undefined
  const item = spec.item
  if (item.group !== undefined && item.group !== group) {
    entries.push({ kind: 'group', lines: [...group !== undefined && node.groupGap === true ? [''] : [], clipRow(colors.muted(item.group), available)] })
    group = item.group
  }
  const on = options.cursorId === item.id && item.disabled !== true
  const selected = options.selectedIds.includes(item.id)
  const view = options.segment?.(item)
  const text = item.input === undefined ? '' : options.inputs?.[item.id] ?? ''
  const state: RowState = {
    node, plan, spec, on, focused: options.focused, width: available, marker: options.marker,
    check: checkOf(node, spec, selected, options.selectedIds),
    number: numbered ? String(spec.position + 1).padStart(digits) : '',
    column,
    view,
    text,
    caret: item.input !== undefined && on && options.focused ? Math.min(options.inputCaret ?? text.length, text.length) : undefined,
  }
  // The line under the rows names the focused row's level; a row without a segment leaves it blank.
  if (on && options.focused) { if (view === undefined) focusedWithout = true; else footerFor = view }
  if (item.gap === true || item.rule !== undefined) {
    entries.push({ kind: item.gap === true ? 'gap' : 'rule', lines: headLines(state, colors, options.translate) })
    return { entries, group, focusedWithout, footerFor }
  }
  const key = [
    available, column, state.marker, on ? 1 : 0, options.focused ? 1 : 0, node.marker ?? '', state.check, state.number,
    spec.depth, spec.last ? 1 : 0, spec.expandable ? 1 : 0, spec.open ? 1 : 0,
    `${String(view?.active)}\0${String(view?.pinned)}`, options.flow === true ? 1 : 0, state.text, state.caret ?? '', item.cells === undefined ? '' : plan?.signature ?? '',
  ].join('\x01')
  const leaded = item.bodyLead !== undefined && spec.open && item.body !== undefined
  const paintHead = (): readonly string[] => leaded ? leadedLines(state, colors, options.body) : headLines(state, colors, options.translate)
  // A row whose body carries a motion span is painted again at every clock frame: its remembered lines would freeze it.
  const moves = typeof item.body === 'object' && item.body.kind === 'rich-text' && hasMotion(item.body.spans)
  const painted = options.memo === undefined || moves ? paintHead() : options.memo.cache.readLines(colors, item, key, paintHead, options.memo.counters)
  // A `band` list marks its cursor row, the rows under it, and their bodies with the selected background, in place of an
  // arrow. The band keeps a column free at each edge of the list.
  const banded = node.marker === 'band' && options.focused && options.cursorId !== undefined && (on || within(item, options.cursorId, parents))
  const block = options.cursorId !== undefined && (on || within(item, options.cursorId, parents))
  entries.push({ kind: 'item', id: item.id, spec, lines: painted, banded, block })
  if (!leaded && spec.open && item.body !== undefined) {
    const counters = options.memo?.counters
    const body = options.memo === undefined || moves
      ? bodyLines(spec, available, colors, options.body, counters)
      : options.memo.cache.readLines(colors, item, `body\x01${String(available)}\x01${options.flow === true ? 1 : 0}\x01${node.highlight?.current === undefined ? 0 : 1}`, () => bodyLines(spec, available, colors, options.body, counters), counters)
    if (body.length > 0) entries.push({ kind: 'body', id: item.id, spec, lines: body, banded, block })
  }
  return { entries, group, focusedWithout, footerFor }
}

/** The selected background over one row's content, one column in from each edge of the list. */
function bandRow(line: string, available: number, colors: MayflySemanticColors): string {
  return ` ${colors.selectedBg(sliceByColumn(padTo(line, available), 1, Math.max(0, available - 2), true))} `
}

/**
 * Lay the cursor block's band over the entries it covers. A whole-paint list and the virtual row source share this, so
 * a focused `band` list looks the same whether or not it materializes every row.
 */
function applyBand(entries: readonly Entry[], available: number, colors: MayflySemanticColors): Entry[] {
  return entries.map((entry): Entry => entry.kind !== 'item' && entry.kind !== 'body'
    ? entry
    : entry.banded ? { ...entry, lines: mapRows(entry.lines, line => bandRow(line, available, colors)) } : entry)
}

interface ListLayout {
  readonly available: number
  readonly shown: readonly Entry[]
  readonly starts: readonly number[]
  readonly lineCount: number
  readonly limit: number
  readonly begin: number
  readonly lines: string[]
  readonly hiddenAbove: number
  readonly hiddenBelow: number
  readonly marked: boolean
  readonly segmentInfo: { readonly label: string | undefined } | null
  readonly needsFooter: boolean
  readonly footerFor: SegmentView | undefined
  readonly focusedWithout: boolean
}

/** Shared entry-building and windowing math for {@link paintList} and {@link hitListAt}. */
function computeListLayout(node: ListNodeView, width: number, height: number, colors: MayflySemanticColors, options: ListPaintOptions, emitLocate: boolean): ListLayout {
  // The wrapper hands over a finite width; the floor of one column keeps every ladder total.
  const available = Math.max(1, Math.floor(width))
  const numbered = node.numbered !== undefined && node.numbered !== false
  const digits = String(options.total ?? options.rows.length).length
  const prefixGuess = 2 + (numbered ? digits + 2 : 0)
  const column = Math.min(labelColumn(node.items), Math.max(8, Math.floor((available - prefixGuess) * COLUMN_SHARE)))
  const entries: Entry[] = []
  let group: string | undefined
  let footerFor: SegmentView | undefined
  if (options.lead !== undefined) entries.push({ kind: 'filter', lines: [options.lead] })
  // The line is reserved while any row of the list carries a segment, so focus never moves a row.
  const segmentInfo = segmentOf(node.items)
  const needsFooter = segmentInfo !== null
  let focusedWithout = false
  const plan = cellPlanOf(node, available, colors)
  // Which item each row sits under, so a band can follow the chain from a body to its call to the head.
  const find = highlightPattern(node.highlight)
  const parents = new Map<string, string>()
  for (const spec of options.rows) if (spec.item.under !== undefined) parents.set(spec.item.id, spec.item.under)
  const context: ListPaintContext = { node, width: available, colors, options, numbered, digits, column, plan, parents }
  for (const spec of options.rows) {
    countWork(options.memo?.counters, 'itemsWalked')
    const painted = paintItemEntries(context, spec, group)
    entries.push(...painted.entries)
    group = painted.group
    if (painted.focusedWithout) focusedWithout = true
    if (painted.footerFor !== undefined) footerFor = painted.footerFor
  }

  // The search marks go on last, with the current match (inside the cursor's block) drawn stronger; then the band.
  const current = find === undefined ? undefined : currentMatch(entries, find, node.highlight?.current)
  const highlighted = entries.map((entry, index): Entry => {
    if (entry.kind !== 'item' && entry.kind !== 'body') return entry
    const at = current?.entry === index ? current : undefined
    const lines = find === undefined ? entry.lines : mapRows(entry.lines, (line, row) => highlightLine(line, find, at?.line === row ? at.within : undefined))
    return lines === entry.lines ? entry : { ...entry, lines }
  })
  const laid = applyBand(highlighted, available, colors)

  // maxRows windows over entries (a group heading and an open body each count as one), with the rest counted as hidden.
  let shown: readonly Entry[] = laid
  let hiddenAbove = 0
  let hiddenBelow = 0
  const total = options.total ?? options.rows.length
  if (node.maxRows !== undefined && total > node.maxRows) {
    const at = Math.max(0, laid.findIndex(entry => entry.kind === 'item' && entry.id === options.cursorId))
    const start = Math.max(0, Math.min(laid.length - node.maxRows, at - Math.floor(node.maxRows / 2)))
    shown = laid.slice(start, start + node.maxRows)
    hiddenAbove = (options.before ?? 0) + start
    hiddenBelow = (options.after ?? 0) + laid.length - start - shown.length
  }

  // The prefix sums of the shown entries' line counts place the cursor row, whatever height each row has.
  const footer = needsFooter ? 2 : 0
  const baseHidden = hiddenAbove + hiddenBelow
  const starts: number[] = []
  let lineCount = 0
  for (const entry of shown) { starts.push(lineCount); lineCount += entry.lines.length }
  if (emitLocate && options.locate !== undefined) {
    // Only flow content is painted whole: a windowed list's lines are relative to its window.
    const at = options.flow === true && shown === laid ? shown.findIndex(entry => entry.kind === 'item' && entry.id === options.locate!.id) : -1
    options.locate.found(at < 0 ? undefined : starts[at])
  }
  const room = Math.max(1, (Number.isFinite(height) ? Math.floor(height) : 1) - footer)
  // A window cut by height hides rows too: the overflow row is reserved before the rows are cut.
  const windowed = lineCount > room - (baseHidden > 0 ? 1 : 0)
  const limit = Math.max(1, room - (baseHidden > 0 || windowed ? 1 : 0))
  // The entries stay parts: an open body may be a virtual array, and the concat reads only the rows the window asks for.
  let lines: string[] = concatRows(...shown.map(entry => entry.lines))
  let begin = 0
  if (lineCount > limit) {
    const focusAt = shown.findIndex(entry => entry.kind === 'item' && entry.id === options.cursorId)
    const first = focusAt < 0 ? 0 : starts[focusAt]!
    const rows = focusAt < 0 ? 1 : shown[focusAt]!.lines.length
    begin = focusAt < 0 ? 0 : Math.min(Math.max(0, first - Math.floor(limit / 2) + Math.floor(rows / 2)), lineCount - limit)
    if (focusAt >= 0) begin = Math.max(Math.min(begin, first), first + rows - limit)
    // A search match inside a block taller than the window decides where the window sits: the match is centered.
    const target = current === undefined ? -1 : shown.indexOf(laid[current.entry]!)
    if (target >= 0) begin = Math.max(0, Math.min(starts[target]! + current!.line - Math.floor(limit / 2), lineCount - limit))
    lines = sliceRows(lines, begin, begin + limit)
    hiddenAbove += begin
    hiddenBelow += lineCount - begin - limit
  }
  const marked = hiddenAbove + hiddenBelow > 0
  return { available, shown, starts, lineCount, limit, begin, lines, hiddenAbove, hiddenBelow, marked, segmentInfo, needsFooter, footerFor, focusedWithout }
}

/**
 * The lines of a list, windowed to `height`. `node` carries the list's presentation fields; `options.rows` are the
 * materialized visible rows in order. The painted rows come from the memo when an item's state bits are unchanged.
 */
export function paintList(node: ListNodeView, width: number, height: number, colors: MayflySemanticColors, options: ListPaintOptions): string[] {
  const layout = computeListLayout(node, width, height, colors, options, true)
  let lines = layout.lines
  // Rows past either edge are marked in the gutter of the edge row (`↑`, `↓`) and counted in a muted row under the list.
  if (layout.marked) {
    const last = Math.min(layout.lineCount, layout.limit) - 1
    lines = mapRows(lines, (line, index) => {
      const glyph = index === 0 && layout.hiddenAbove > 0 ? '↑' : index === last && layout.hiddenBelow > 0 ? '↓' : undefined
      return glyph === undefined || !line.startsWith(' ') ? line : `${colors.muted(glyph)}${line.slice(1)}`
    })
  }
  const tail: string[] = []
  if (layout.marked) {
    const count = layout.hiddenAbove + layout.hiddenBelow
    const text = options.translate?.('… +{count} more', { count }) ?? `… +${String(count)} more`
    tail.push(`   ${colors.muted(text)}`)
  }
  if (layout.needsFooter) {
    // A focused row without a segment says so on the same line, so the line is never an unexplained gap.
    const absent = (): string => {
      const label = layout.segmentInfo!.label ?? options.segmentLabel ?? 'Options'
      const reason = options.translate?.('no choice') ?? 'no choice'
      return `  ${colors.muted(`○ ${label}: ${reason}`)}`
    }
    tail.push('', layout.footerFor !== undefined ? segmentLine(layout.footerFor, layout.available, colors, layout.footerFor.segment.label ?? options.segmentLabel ?? 'Options') : layout.focusedWithout ? clipRow(absent(), layout.available) : '')
  }
  return tail.length === 0 ? lines : concatRows(lines, tail)
}

/** Full-row band rectangle matching {@link bandRow} (`Ctrl+X` 1-column left/right margin). */
function listBandRect(available: number, y: number, height: number): PointerRect {
  return available > 2
    ? { x: 1, y, width: available - 2, height }
    : { x: 0, y, width: available, height }
}

/** Semantic hit target inside a windowed `list` rendered by {@link paintList}, carrying its control-local hover rect. */
export type ListHit =
  | {
    readonly kind: 'row'
    readonly itemId: string
    readonly onDisclosure: boolean
    readonly onSegment: boolean
    readonly segmentDelta?: -1 | 1
    readonly isInputRow: boolean
    readonly rect: PointerRect
  }
  | { readonly kind: 'more', readonly direction: 'up' | 'down', readonly rect: PointerRect }
  | { readonly kind: 'filter', readonly rect: PointerRect }

/**
 * Hit-test a windowed `list` in 0-based local coordinates, sharing exact entry-building, windowing,
 * disclosure column, overflow indicator, and segment footer math with {@link paintList}.
 */
export function hitListAt(
  node: ListNodeView,
  width: number,
  height: number,
  colors: MayflySemanticColors,
  options: ListPaintOptions,
  localX: number,
  localY: number,
): ListHit | undefined {
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) return undefined
  const available = Math.max(1, Math.floor(width))
  const col = Math.floor(localX)
  const row = Math.floor(localY)
  if (col < 0 || col >= available || row < 0) return undefined
  const layout = computeListLayout(node, width, height, colors, options, false)
  const visibleLines = Math.min(layout.lineCount, layout.limit)
  if (row < visibleLines) {
    if (col === 0 && row === 0 && layout.hiddenAbove > 0 && layout.lines[0]?.startsWith(' ') === true) {
      return { kind: 'more', direction: 'up', rect: { x: 0, y: 0, width: 1, height: 1 } }
    }
    if (col === 0 && row === visibleLines - 1 && layout.hiddenBelow > 0 && layout.lines[visibleLines - 1]?.startsWith(' ') === true) {
      return { kind: 'more', direction: 'down', rect: { x: 0, y: visibleLines - 1, width: 1, height: 1 } }
    }
    const absoluteLine = layout.begin + row
    let entryIndex = -1
    for (let index = 0; index < layout.shown.length; index += 1) {
      const start = layout.starts[index]!
      if (absoluteLine >= start && absoluteLine < start + layout.shown[index]!.lines.length) {
        entryIndex = index
        break
      }
    }
    if (entryIndex < 0) return undefined
    const entry = layout.shown[entryIndex]!
    if (entry.kind === 'filter') return { kind: 'filter', rect: listBandRect(available, row, 1) }
    if (entry.kind !== 'item' && entry.kind !== 'body') return undefined
    const spec = entry.spec
    const item = spec.item
    if (item.disabled === true || item.rule !== undefined || item.gap === true) return undefined
    const entryStart = layout.starts[entryIndex]!
    const entryEnd = entryStart + entry.lines.length
    const visStart = Math.max(layout.begin, entryStart) - layout.begin
    const visEnd = Math.min(layout.begin + visibleLines, entryEnd) - layout.begin
    const rowOffset = absoluteLine - entryStart
    const discCol = disclosureStartCol(item, spec.depth)
    const onDisclosure = entry.kind === 'item' && rowOffset === 0 && spec.expandable && col >= discCol && col < discCol + 2
    return {
      kind: 'row',
      itemId: item.id,
      onDisclosure,
      onSegment: false,
      isInputRow: item.input !== undefined,
      rect: listBandRect(available, visStart, Math.max(1, visEnd - visStart)),
    }
  }
  if (layout.marked && row === visibleLines) {
    return { kind: 'more', direction: layout.hiddenBelow > 0 ? 'down' : 'up', rect: listBandRect(available, row, 1) }
  }
  if (layout.needsFooter) {
    const segmentRowY = visibleLines + (layout.marked ? 1 : 0) + 1
    if (row === segmentRowY && layout.footerFor !== undefined && options.cursorId !== undefined) {
      const enabledCount = layout.footerFor.segment.options.filter(option => option.disabled !== true).length
      if (enabledCount < 2) return undefined
      const line = segmentLine(layout.footerFor, layout.available, colors, layout.footerFor.segment.label ?? options.segmentLabel ?? 'Options')
      const segWidth = Math.min(layout.available, visibleWidth(line))
      if (col >= 2 && col < segWidth) {
        const midpoint = 2 + Math.floor((segWidth - 2) / 2)
        return {
          kind: 'row',
          itemId: options.cursorId,
          onDisclosure: false,
          onSegment: true,
          segmentDelta: col < midpoint ? -1 : 1,
          isInputRow: false,
          rect: listBandRect(available, segmentRowY, 1),
        }
      }
    }
  }
  return undefined
}

/** Prefix sums over per-row block heights: a row costs a binary search, and a height change a point update. */
class RowFenwick {
  private readonly tree: Float64Array
  constructor(private readonly size: number) {
    this.tree = new Float64Array(size + 1)
  }
  add(index: number, delta: number): void {
    for (let at = index + 1; at <= this.size; at += at & -at) this.tree[at]! += delta
  }
  /** Rows in blocks `[0, index]`; a negative index sums nothing. */
  sum(index: number): number {
    let total = 0
    for (let at = index + 1; at > 0; at -= at & -at) total += this.tree[at]!
    return total
  }
  /** The block containing `row`: the last block whose first row is at or before it. */
  locate(row: number): number {
    let bit = 1
    while (bit * 2 <= this.size) bit <<= 1
    let block = 0
    let covered = 0
    for (; bit > 0; bit >>= 1) {
      const next = block + bit
      if (next <= this.size && covered + this.tree[next]! <= row) {
        block = next
        covered += this.tree[next]!
      }
    }
    return Math.min(block, this.size - 1)
  }
}

/** What the flow painter reads from the list's model: the rows in order and how each one opens. */
export interface FlowListModel {
  readonly items: readonly MayflyListItem[]
  readonly specAt: (index: number) => ListRowSpec
  /** Everything `specAt` reads besides the item itself (choice query, expansions, cursor, inputs): a move repaints the rows. */
  readonly signature: string
}

/** One list paint: the node, its model, and the state the rows paint in. */
interface FlowListPaintInput {
  readonly node: ListNodeView
  readonly model: FlowListModel
  readonly width: number
  readonly colors: MayflySemanticColors
  readonly options: ListPaintOptions
}

/** One item's materialized entries: its group heading, head lines, and open body. */
interface FlowBlock {
  readonly item: MayflyListItem
  readonly spec: ListRowSpec
  readonly labelCol: number
  readonly entries: readonly Entry[]
  /** The rows the entries reported when the block was built. */
  readonly height: number
  /** The entries' row sources whose length can still move: a lazy body reports an estimate until its units paint. */
  readonly sources: readonly RowSource[]
  /** {@link stampOf} the sources when `height` was read. */
  readonly stamp: number
  /** Rows of the group heading ahead of the item's own first row. */
  readonly lead: number
  readonly groupBefore: string | undefined
  readonly groupAfter: string | undefined
  /** A body with a motion span must paint on every clock frame, as in a whole paint. */
  readonly motion: boolean
}

/** Semantic hit result inside a {@link FlowListPainter} (e.g. `TranscriptView`). */
export interface FlowListHit {
  /** Owner item id (resolving `disabled: true` sub-items that carry `under` back to their owner). */
  readonly itemId: string
  /** Exact raw list item id at the clicked row before `under` resolution. */
  readonly rawItemId: string
  /** 0-based row offset within the raw item's own rows (excluding group heading). */
  readonly rowOffsetInItem: number
  /** True when the click landed on the owner item's first row. */
  readonly isHeadRow: boolean
  /** True when the click landed directly on a `▸`/`▾` disclosure glyph. */
  readonly onDisclosure: boolean
  /** True when the hit block/header is currently folded/collapsed. */
  readonly isCollapsed: boolean
  /** True when the hit item supports expand/collapse disclosure. */
  readonly isExpandable: boolean
  /** True when the click landed on a truncation/overflow row (`▸ N more lines`, `… +N more`, `.more`, `.hint`). */
  readonly isMoreRow: boolean
  /** True when the resolved owner item is disabled/non-interactive. */
  readonly disabled: boolean
  /** Control-local 0-based hover band rectangle spanning the owner's full Ctrl+X block (1-column margin). */
  readonly rect: PointerRect
}

const recordKey = (values: Readonly<Record<string, string>> | undefined): string => values === undefined
  ? ''
  : Object.keys(values).sort().map(key => `${key}\0${values[key]!}`).join('\x01')

/** The summed revisions of `sources`: revisions only grow, so any change to any of them moves the sum. */
function stampOf(sources: readonly RowSource[]): number {
  let total = 0
  // Only sources with a revision enter the live-source list; a fixed source never reaches this fold.
  for (const source of sources) total += source.revision!
  return total
}

/**
 * The row source of a list painted whole in flow content: `length` is the total painted rows of every item (plus the
 * segment footer), `row` reads a row of the block under it, and `locate` names the line of a followed item. Items are
 * reconciled by identity at both ends, so a stream that changes its tail rebuilds that item alone and a repaint reads
 * the rows the frame shows. A block whose rows can still move (a long Markdown answer reports an estimate until its
 * units paint) is measured again whenever its sources' revisions move, before any read. A changed row map moves
 * {@link revision}, so a facade drops the rows it held.
 */
export class FlowListPainter implements RowSource {
  private blocks: readonly FlowBlock[] = []
  /** The height the row map holds for each block, and the stamp of its sources when that height was read. */
  private counts: number[] = []
  private stamps: number[] = []
  /** The blocks whose height can still move with their sources. */
  private live: number[] = []
  private tree = new RowFenwick(0)
  private byId = new Map<string, number>()
  private items: readonly MayflyListItem[] = []
  private signature: string | undefined
  private colors: MayflySemanticColors | undefined
  private cache: object | undefined
  private tail: readonly string[] = []
  private itemTotal = 0
  private declared = 0
  private changes = 0
  private focused = false
  private cursorId: string | undefined

  get length(): number {
    this.settle()
    return this.itemTotal + this.tail.length
  }

  get revision(): number {
    this.settle()
    return this.changes
  }

  get declaredWidth(): number { return this.declared }

  /** Unfocused rows carry no cursor marker; a focused painter answers a marker seek from the cursor's block instead. */
  get markerFree(): boolean { return !this.focused || this.cursorId === undefined }

  private facade: string[] | undefined

  /** The list's rows as a lazy facade: the same array every paint, its rows read on demand. */
  rows(): string[] {
    this.facade ??= virtualRows(this)
    return this.facade
  }

  /** Lay the list out at `input`'s width and state, rebuilding only the items that changed. */
  sync(input: FlowListPaintInput): void {
    const { node, model, width, colors, options } = input
    const items = model.items
    const available = Math.max(1, Math.floor(width))
    this.declared = available
    this.focused = options.focused
    this.cursorId = options.cursorId
    const state = [
      available, node.mode ?? '', node.marks === true ? 1 : 0, node.marker ?? '', node.groupGap === true ? 1 : 0,
      node.tree === true ? 1 : 0, node.numbered === undefined || node.numbered === false ? 0 : String(node.numbered),
      node.highlight === undefined ? '' : JSON.stringify(node.highlight), model.signature, items.length,
      options.cursorId ?? '', options.marker, options.selectedIds.join('\x01'), recordKey(options.inputs), options.inputCaret ?? '', options.focused ? 1 : 0,
    ].join('\x1e')
    const rebuilt = state !== this.signature || colors !== this.colors || options.memo?.cache !== this.cache
    const previous = this.blocks
    const numbered = node.numbered !== undefined && node.numbered !== false
    const digits = String(items.length).length
    const prefixGuess = 2 + (numbered ? digits + 2 : 0)
    // Which item each row sits under, so a band can follow the chain from a body to its call to the head.
    const parents = new Map<string, string>()
    for (const item of items) if (item.under !== undefined) parents.set(item.id, item.under)
    const context: ListPaintContext = {
      node, width: available, colors, options, numbered, digits,
      column: Math.min(labelColumn(node.items), Math.max(8, Math.floor((available - prefixGuess) * COLUMN_SHARE))),
      plan: cellPlanOf(node, available, colors),
      parents,
    }
    const touched = new Set<number>()
    const build = (index: number, group: string | undefined): FlowBlock => {
      touched.add(index)
      countWork(options.memo?.counters, 'itemsWalked')
      const spec = model.specAt(index)
      const painted = paintItemEntries(context, spec, group)
      const find = highlightPattern(node.highlight)
      const marked = find === undefined
        ? painted.entries
        : painted.entries.map((entry): Entry => entry.kind !== 'item' && entry.kind !== 'body'
          ? entry
          : { ...entry, lines: mapRows(entry.lines, line => highlightLine(line, find, undefined)) })
      // A focused band list paints its cursor block here too: the whole-paint path's band is not reached from a virtual row.
      const entries = applyBand(marked, available, colors)
      let height = 0
      const sources: RowSource[] = []
      for (const entry of entries) {
        height += entry.lines.length
        const source = rowSourceOf(entry.lines)
        if (source?.revision !== undefined) sources.push(source)
      }
      const item = spec.item
      const selected = options.selectedIds.includes(item.id)
      const labelCol = labelStartCol(item, spec, numbered, digits, checkOf(node, spec, selected, options.selectedIds) !== '')
      return {
        item, spec, labelCol, entries, height, sources, stamp: stampOf(sources),
        lead: entries[0]?.kind === 'group' ? entries[0].lines.length : 0,
        groupBefore: group,
        groupAfter: painted.group,
        motion: spec.open && typeof item.body === 'object' && item.body.kind === 'rich-text' && hasMotion(item.body.spans),
      }
    }

    this.signature = state
    this.colors = colors
    this.cache = options.memo?.cache
    const tail = segmentOf(items) === null ? [] : ['', '']
    let changed = rebuilt || tail.length !== this.tail.length
    this.tail = tail
    if (rebuilt) {
      this.items = items
      const next: FlowBlock[] = []
      let group: string | undefined
      for (let index = 0; index < items.length; index += 1) {
        const block = build(index, group)
        next.push(block)
        group = block.groupAfter
      }
      this.blocks = next
      this.reindex()
    } else if (items !== this.items) {
      const old = previous
      const shared = Math.min(old.length, items.length)
      let prefix = 0
      while (prefix < shared && old[prefix]!.item === items[prefix]) prefix += 1
      let suffix = 0
      while (suffix < shared - prefix && old[old.length - 1 - suffix]!.item === items[items.length - 1 - suffix]) suffix += 1
      this.items = items
      const oldEnd = old.length - suffix
      const next: FlowBlock[] = old.slice(0, prefix)
      let group = prefix === 0 ? undefined : old[prefix - 1]!.groupAfter
      for (let index = prefix; index < items.length - suffix; index += 1) {
        const block = build(index, group)
        next.push(block)
        group = block.groupAfter
      }
      // Append the kept suffix as it was, then fix its first rows while their leading group no longer matches.
      next.push(...old.slice(oldEnd))
      for (let index = items.length - suffix; index < next.length; index += 1) {
        const block = next[index]!
        if (block.groupBefore === group) break
        const rebuiltBlock = build(index, group)
        next[index] = rebuiltBlock
        group = rebuiltBlock.groupAfter
        changed = true
      }
      this.blocks = next
      changed = true
      // Length is part of the state key: this incremental path always keeps the same block count.
      // Retire every changed identity before publishing its replacement, so an exchanged id survives.
      for (let index = prefix; index < next.length; index += 1) {
        const before = old[index]!
        const after = next[index]!
        if (before !== after && before.item.id !== after.item.id) this.byId.delete(before.item.id)
      }
      for (let index = prefix; index < next.length; index += 1) {
        const before = old[index]!
        const after = next[index]!
        if (before === after) continue
        this.measure(index, after)
        this.byId.set(after.item.id, index)
      }
      this.itemTotal = this.tree.sum(next.length - 1)
    }
    // A motion body is painted again at every clock frame: its remembered lines would freeze it.
    for (let index = 0; index < this.blocks.length; index += 1) {
      const block = this.blocks[index]!
      if (!block.motion || touched.has(index)) continue
      const rebuiltBlock = build(index, block.groupBefore)
      this.measure(index, rebuiltBlock)
      this.blocks = [...this.blocks.slice(0, index), rebuiltBlock, ...this.blocks.slice(index + 1)]
      changed = true
      this.itemTotal = this.tree.sum(this.blocks.length - 1)
    }
    if (changed) {
      this.changes += 1
      this.live = []
      for (let index = 0; index < this.blocks.length; index += 1) if (this.blocks[index]!.sources.length > 0) this.live.push(index)
    }
  }

  /** Hold `block`'s built height and source stamp for row `index` of the map. */
  private measure(index: number, block: FlowBlock): void {
    const delta = block.height - this.counts[index]!
    if (delta !== 0) this.tree.add(index, delta)
    this.counts[index] = block.height
    this.stamps[index] = block.stamp
  }

  /**
   * Measure again the blocks whose sources moved since their height was read: a lazy body grows from its estimate as
   * its units paint, and a height held from before would cut its last rows and start the next item early.
   */
  private settle(): void {
    let moved = false
    let resized = false
    for (const index of this.live) {
      const block = this.blocks[index]!
      const stamp = stampOf(block.sources)
      if (stamp === this.stamps[index]) continue
      this.stamps[index] = stamp
      moved = true
      let height = 0
      for (const entry of block.entries) height += entry.lines.length
      const delta = height - this.counts[index]!
      if (delta === 0) continue
      this.tree.add(index, delta)
      this.counts[index] = height
      resized = true
    }
    if (resized) this.itemTotal = this.tree.sum(this.blocks.length - 1)
    if (moved) this.changes += 1
  }

  row(index: number): string {
    if (!Number.isInteger(index) || index < 0 || index >= this.length) return ''
    if (index >= this.itemTotal) return this.tail[index - this.itemTotal]!
    const at = this.tree.locate(index)
    const block = this.blocks[at]!
    let offset = index - this.tree.sum(at - 1)
    let entry = 0
    while (offset >= block.entries[entry]!.lines.length) {
      offset -= block.entries[entry]!.lines.length
      entry += 1
    }
    return block.entries[entry]!.lines[offset]!
  }

  /**
   * Paint the entries under rows `[from, to)` before a frame reads them, walking on from the live heights: a lazy body
   * settles its count here, so a scroll that prepares its window lays out against the rows the window will show.
   */
  prepare(from: number, to: number): void {
    this.settle()
    if (from >= this.itemTotal) return
    let at = this.tree.locate(Math.max(0, from))
    let start = this.tree.sum(at - 1)
    while (at < this.blocks.length && start < to) {
      let offset = start
      for (const entry of this.blocks[at]!.entries) {
        if (offset >= to) break
        if (offset + entry.lines.length > from) prepareRows(entry.lines, Math.max(0, from - offset), to - offset)
        offset += entry.lines.length
      }
      this.settle()
      start = this.tree.sum(at)
      at += 1
    }
  }

  /** A focused painter's only marker is the cursor row: answer a layout seek without walking every row. */
  seekMarker(_marker: string, from: number): number {
    if (!this.focused || this.cursorId === undefined) return -1
    const line = this.locate(this.cursorId)
    return line === undefined || line < from ? -1 : line
  }

  /** The line the first row of item `id` stands on among the list's rows; `undefined` when the list does not paint it. */
  locate(itemId: string): number | undefined {
    const index = this.byId.get(itemId)
    if (index === undefined) return undefined
    this.settle()
    return this.tree.sum(index - 1) + this.blocks[index]!.lead
  }

  /** Whether `candidate` is `ownerId` or sits under it via `under` (matching {@link within} for `bandRow`). */
  private belongsToBlock(candidate: MayflyListItem, ownerId: string): boolean {
    if (candidate.id === ownerId) return true
    let parent = candidate.under
    for (let depth = 0; parent !== undefined && depth < 4; depth += 1) {
      if (parent === ownerId) return true
      const parentIndex = this.byId.get(parent)
      if (parentIndex === undefined) break
      parent = this.blocks[parentIndex]!.item.under
    }
    return false
  }

  /**
   * Hit-test a flow list at 0-based `(localX, localY)` in O(log N) via {@link RowFenwick.locate}.
   * Resolves `disabled: true` sub-items carrying `under` back to their owner id, computes the full
   * contiguous `Ctrl+X` block band matching {@link within}, and distinguishes disclosure/collapsed
   * headers and `… +N more` rows from selectable block text.
   */
  hitAt(localX: number, localY: number): FlowListHit | undefined {
    this.settle()
    if (!Number.isFinite(localX) || !Number.isFinite(localY)) return undefined
    const col = Math.floor(localX)
    const row = Math.floor(localY)
    if (this.blocks.length === 0 || row < 0 || row >= this.itemTotal || col < 0 || col >= this.declared) return undefined
    const at = this.tree.locate(row)
    const block = this.blocks[at]
    if (block === undefined) return undefined
    const offsetInBlock = row - this.tree.sum(at - 1)
    let remaining = offsetInBlock
    let entryIndex = 0
    while (entryIndex < block.entries.length && remaining >= block.entries[entryIndex]!.lines.length) {
      remaining -= block.entries[entryIndex]!.lines.length
      entryIndex += 1
    }
    const entry = block.entries[entryIndex]
    if (entry === undefined || (entry.kind !== 'item' && entry.kind !== 'body')) return undefined
    const item = block.item
    const rawItemId = item.id
    let owner = item
    let ownerIndex = at
    for (let depth = 0; owner.disabled === true && owner.under !== undefined && depth < 4; depth += 1) {
      const parentIndex = this.byId.get(owner.under)
      if (parentIndex === undefined) break
      ownerIndex = parentIndex
      owner = this.blocks[parentIndex]!.item
    }
    const itemId = owner.id
    const disabled = owner.disabled === true || owner.gap === true || owner.rule !== undefined
    const rowOffsetInItem = offsetInBlock - block.lead
    const isHeadRow = rawItemId === itemId && entry.kind === 'item' && rowOffsetInItem === 0
    const isWrapMore = entry.kind === 'item' && item.wrapMax !== undefined && rowOffsetInItem === item.wrapMax && entry.lines.length > item.wrapMax
    const isSubMore = rawItemId !== itemId && (rawItemId.endsWith('.more') || rawItemId.endsWith('.before') || rawItemId.endsWith('.earlier') || rawItemId.endsWith('.hint'))
    const isMoreText = (rawItemId !== itemId || entry.kind === 'body')
      && /^[\s│╰⎿]*…\s*\+/u.test(stripVTControlCharacters(entry.lines[remaining] ?? ''))
    const isMoreRow = isWrapMore || isSubMore || isMoreText
    let isExpandable = false
    let isCollapsed = false
    let onDisclosure = false
    if (block.spec.expandable) {
      isExpandable = true
      isCollapsed = !block.spec.open
      const discCol = disclosureStartCol(item, block.spec.depth)
      onDisclosure = isHeadRow && col >= discCol && col < discCol + 2
    } else if (isHeadRow && (item.label.startsWith('▸') || item.label.startsWith('▾'))) {
      isExpandable = true
      isCollapsed = item.label.startsWith('▸')
      onDisclosure = col >= block.labelCol && col < block.labelCol + 2
    } else if (isWrapMore) {
      isExpandable = true
      isCollapsed = true
    }
    let rect: PointerRect
    if (disabled) {
      rect = listBandRect(this.declared, row, 1)
    } else {
      let firstIdx = Math.min(at, ownerIndex)
      let lastIdx = Math.max(at, ownerIndex)
      while (firstIdx > 0 && this.belongsToBlock(this.blocks[firstIdx - 1]!.item, itemId)) firstIdx -= 1
      while (lastIdx + 1 < this.blocks.length && this.belongsToBlock(this.blocks[lastIdx + 1]!.item, itemId)) lastIdx += 1
      const blockTop = this.tree.sum(firstIdx - 1) + this.blocks[firstIdx]!.lead
      const blockBottom = this.tree.sum(lastIdx)
      rect = listBandRect(this.declared, blockTop, Math.max(1, blockBottom - blockTop))
    }
    return { itemId, rawItemId, rowOffsetInItem, isHeadRow, onDisclosure, isCollapsed, isExpandable, isMoreRow, disabled, rect }
  }

  private reindex(): void {
    // Built heights and stamps: a kept block whose sources moved since it was built is measured again by `settle`.
    this.counts = this.blocks.map(block => block.height)
    this.stamps = this.blocks.map(block => block.stamp)
    this.tree = new RowFenwick(this.counts.length)
    this.byId = new Map()
    let total = 0
    for (let index = 0; index < this.blocks.length; index += 1) {
      this.tree.add(index, this.counts[index]!)
      this.byId.set(this.blocks[index]!.item.id, index)
      total += this.counts[index]!
    }
    this.itemTotal = total
  }
}

/**
 * Whether a list painted in flow content can answer from a row source: it has no height window (`maxRows`), no current
 * search match (which is found by walking the cursor's whole block), and no filter or tree (whose visible positions the
 * source does not index). The focused, height-windowed, filtered, and searched list keeps the whole paint.
 */
export function flowListCanVirtualize(node: ListNodeView, choice: { readonly query: string, readonly searching: boolean, readonly definition: { readonly tree?: boolean }, readonly matches: readonly number[] | undefined } | undefined): boolean {
  if (node.maxRows !== undefined || node.highlight?.current !== undefined) return false
  if (choice === undefined) return node.filter === undefined || node.filter.length === 0
  return choice.query.length === 0 && !choice.searching && choice.definition.tree !== true && choice.matches === undefined
}
