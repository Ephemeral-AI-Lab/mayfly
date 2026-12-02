/**
 * Line alignment and layout for inline diff panels. The official `FileDiff` presentation
 * carries whole-text `oldText`/`newText` pairs (per-hunk, with the context
 * lines duplicated on both sides); this module re-derives the line-level
 * `ctx`/`del`/`add` alignment a unified panel needs — a prefix/suffix trim that
 * absorbs the presenter's duplicated context, then Myers over interned line ids
 * under a `maxEditLength` bound; past it, lines unique to both sides anchor a
 * bounded split, and an anchorless rewrite degrades to whole-block removal plus
 * addition rather than an unbounded table.
 * Painting numbers every row in one muted gutter (a removed line by its number before the change, any other by its
 * number after it) and shades only the code of removed and added lines (spec §4.1).
 *
 * @module @ephemeral-ai/mayfly/core/diff-align
 */

import { diffArrays, diffWordsWithSpace } from 'diff'
import { stripEscapeSequences, terminalSequenceAt } from './escape-sequences.ts'
import type { MayflyComponents, MayflySemanticColors } from './types.ts'

/** One aligned line: unchanged on both sides, removed, or added. */
export type DiffOp =
  | { readonly type: 'ctx'; readonly text: string }
  | { readonly type: 'del'; readonly text: string }
  | { readonly type: 'add'; readonly text: string }

/** The line-edit distance one middle may cost before unique-line anchors split it. */
export const DIFF_ALIGN_MAX_EDITS = 1_024

/** Anchor splits a middle may take before it degrades to whole blocks. */
const DIFF_ALIGN_MAX_DEPTH = 16

// oxlint-disable-next-line no-control-regex -- ESC (\x1b) matches the truncator's closing SGR resets
const TRAILING_RESET = /(?:\x1b\[0m)+$/u

/** Unchanged lines a diff keeps around each change unless told otherwise (spec §3.2: default 1, at most 3). */
export const DIFF_CONTEXT_ROWS = 1

/** The palette slice a diff panel paints with. */
export type DiffPaintColors = Pick<MayflySemanticColors, 'text' | 'muted' | 'diffAdded' | 'diffRemoved' | 'diffAddedBg' | 'diffRemovedBg' | 'diffMeta'>

/** The width truth a diff panel clips and pads with. */
export type DiffWidthHelpers = Pick<MayflyComponents, 'truncateToWidth' | 'visibleWidth'>

/** Split whole-file text into lines; a trailing terminator adds no empty line. */
function splitLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 0 && lines.at(-1) === '') lines.pop()
  return lines
}

/**
 * Align two whole texts line by line.
 * @param before - the prior text (an empty string aligns as pure additions).
 * @param after - the updated text (an empty string aligns as pure removals).
 * @returns the aligned ops in order — context lines appear once, removals
 *   before additions within a change, and inputs whose changed middle costs
 *   more than {@link DIFF_ALIGN_MAX_EDITS} split at unique-line anchors or
 *   degrade to whole-block del+add.
 */
export function alignDiffLines(before: string, after: string): readonly DiffOp[] {
  const beforeLines = splitLines(before)
  const afterLines = splitLines(after)
  if (beforeLines.length === 0) return afterLines.map(text => ({ type: 'add', text }))
  if (afterLines.length === 0) return beforeLines.map(text => ({ type: 'del', text }))

  let start = 0
  const maxStart = Math.min(beforeLines.length, afterLines.length)
  while (start < maxStart && beforeLines[start] === afterLines[start]) start += 1
  let endBefore = beforeLines.length
  let endAfter = afterLines.length
  while (endBefore > start && endAfter > start && beforeLines[endBefore - 1] === afterLines[endAfter - 1]) {
    endBefore -= 1
    endAfter -= 1
  }

  const ops: DiffOp[] = []
  for (let index = 0; index < start; index += 1) ops.push({ type: 'ctx', text: beforeLines[index]! })
  if (endBefore > start || endAfter > start) {
    // Interned line ids make Myers' inner compare O(1); `texts` maps an id back to its line.
    const texts: string[] = []
    const ids = new Map<string, number>()
    const intern = (lines: readonly string[], lo: number, hi: number): number[] => {
      const out = new Array<number>(hi - lo)
      for (let index = lo; index < hi; index += 1) {
        const line = lines[index]!
        let id = ids.get(line)
        if (id === undefined) {
          id = texts.length
          texts.push(line)
          ids.set(line, id)
        }
        out[index - lo] = id
      }
      return out
    }
    // A loop, not a spread: a megabyte write is hundreds of thousands of ops, past any argument list.
    for (const op of alignMiddle(intern(beforeLines, start, endBefore), intern(afterLines, start, endAfter), texts, 0)) ops.push(op)
  }
  for (let index = endBefore; index < beforeLines.length; index += 1) ops.push({ type: 'ctx', text: beforeLines[index]! })
  return ops
}

/** Whole-block removal plus addition: the degrade for middles no anchor can split cheaply. */
function blockOps(before: readonly number[], after: readonly number[], texts: readonly string[]): DiffOp[] {
  return [...before.map(id => ({ type: 'del' as const, text: texts[id]! })), ...after.map(id => ({ type: 'add' as const, text: texts[id]! }))]
}

/**
 * The line appearing exactly once on each side at the least skewed relative position, or undefined. A rewrite with
 * no unique lines cannot anchor and degrades instead.
 */
function uniqueAnchor(before: readonly number[], after: readonly number[]): { readonly before: number, readonly after: number } | undefined {
  const beforeCount = new Map<number, number>()
  const afterCount = new Map<number, number>()
  for (const id of before) beforeCount.set(id, (beforeCount.get(id) ?? 0) + 1)
  for (const id of after) afterCount.set(id, (afterCount.get(id) ?? 0) + 1)
  const afterPosition = new Map<number, number>()
  for (const [index, id] of after.entries()) {
    if (afterCount.get(id) === 1 && beforeCount.get(id) === 1) afterPosition.set(id, index)
  }
  let anchor: { readonly before: number, readonly after: number } | undefined
  let skew = Number.POSITIVE_INFINITY
  for (const [index, id] of before.entries()) {
    if (beforeCount.get(id) !== 1) continue
    const match = afterPosition.get(id)
    if (match === undefined) continue
    const value = Math.abs(index * after.length - match * before.length)
    if (value < skew) {
      skew = value
      anchor = { before: index, after: match }
    }
  }
  return anchor
}

/**
 * Myers over interned ids under the edit bound. Past it the least-skewed unique line anchors two cheaper middles; an
 * anchorless or too-deep middle degrades to whole blocks.
 */
function alignMiddle(before: readonly number[], after: readonly number[], texts: readonly string[], depth: number): DiffOp[] {
  // A one-sided middle (a new file, a deleted block) is its own alignment; Myers would only spend its edit budget.
  if (before.length === 0 || after.length === 0) return blockOps(before, after, texts)
  const parts = diffArrays(before as number[], after as number[], { maxEditLength: DIFF_ALIGN_MAX_EDITS })
  if (parts !== undefined) {
    const ops: DiffOp[] = []
    for (const part of parts) {
      const type = part.added === true ? 'add' as const : part.removed === true ? 'del' as const : 'ctx' as const
      for (const id of part.value) ops.push({ type, text: texts[id as number]! })
    }
    return ops
  }
  if (depth >= DIFF_ALIGN_MAX_DEPTH) return blockOps(before, after, texts)
  const anchor = uniqueAnchor(before, after)
  if (anchor === undefined) return blockOps(before, after, texts)
  return [
    ...alignMiddle(before.slice(0, anchor.before), after.slice(0, anchor.after), texts, depth + 1),
    { type: 'ctx', text: texts[before[anchor.before]!]! },
    ...alignMiddle(before.slice(anchor.before + 1), after.slice(anchor.after + 1), texts, depth + 1),
  ]
}

/**
 * Count the added and removed lines of one alignment.
 * @param before - the prior text.
 * @param after - the updated text.
 * @returns exact counts for aligned inputs; block counts for degraded ones.
 */
export function diffChangeCounts(before: string, after: string): { readonly added: number; readonly removed: number } {
  let added = 0
  let removed = 0
  for (const op of alignDiffLines(before, after)) {
    if (op.type === 'add') added += 1
    else if (op.type === 'del') removed += 1
  }
  return { added, removed }
}

/** What paints a row beyond its text: numbering and the highlighted lines of each side. */
export interface DiffStyle {
  readonly numbered: boolean
  /** The number of the first line after the change: a row's number there minus it is its index in `lit.after`. */
  readonly start: number
  /** The number of the first line before the change, which a removed line's number minus it indexes in `lit.before`. */
  readonly beforeStart: number
  /** The text of each side already painted with syntax colors, one entry per line. */
  readonly lit?: { readonly before: readonly string[], readonly after: readonly string[] }
}

/** Columns a change's tint leaves free at the right edge, so it never touches the border. */
const DIFF_INSET_COLUMNS = 4

/** How a diff paints beyond its alignment; every field is optional. */
export interface DiffPaintOptions {
  /** The number of the first line after the change, and before it unless `beforeStart` says otherwise (default 1). */
  readonly start?: number
  /** The number of the first line before the change (default `start`). */
  readonly beforeStart?: number
  /** A line-number gutter: a removed line shows its number before the change, any other its number after it (default true). */
  readonly numbered?: boolean
  /** The least width of the number column, so the hunks of one change share a gutter (default 1). */
  readonly numberWidth?: number
  /** An `@@` header over the rows (default: only when the diff has more than one hunk). */
  readonly hunkHeader?: boolean
  /** Unchanged lines kept around each change (default {@link DIFF_CONTEXT_ROWS}). */
  readonly context?: number
  /** Rows painted before `… +N rows · Ctrl+O` (default: all). */
  readonly maxRows?: number
  /** The text of the row after `maxRows`, replacing `… +N rows · Ctrl+O`. */
  readonly tail?: string
}

/** One kept line with its two side numbers and sign; only kept lines exist in the model. */
export interface DiffRowModel {
  readonly old?: number
  readonly new?: number
  readonly sign: '' | '-' | '+'
  readonly text: string
}

/** A run of the diff's visible layout: the `@@` header, a kept hunk's rows, one `⋯` gap row, or the `maxRows` tail. */
export type DiffSegment =
  | { readonly kind: 'header', readonly text: string }
  | { readonly kind: 'gap' }
  | { readonly kind: 'rows', readonly rows: readonly DiffRowModel[] }
  | { readonly kind: 'tail', readonly remaining: number, readonly text?: string }

/**
 * A diff's painted layout before width enters: exact segments and the row total, so a windowed source reports the
 * real length without painting and a collapsed run stays one `⋯` row.
 */
export interface DiffModel {
  readonly digits: number
  readonly segments: readonly DiffSegment[]
  readonly length: number
}

/**
 * Lay `ops` out under `options`: kept runs merge into hunks, collapsed runs become one `⋯` segment each, `maxRows`
 * truncates at an exact remaining count, and `digits` answers the gutter width from the largest line number — no
 * scan over the rows.
 */
export function diffModel(ops: readonly DiffOp[], options: DiffPaintOptions = {}): DiffModel {
  const start = options.start ?? 1
  const beforeStart = options.beforeStart ?? start
  const context = Math.max(0, Math.floor(options.context ?? DIFF_CONTEXT_ROWS))
  const ranges: [number, number][] = []
  let beforeTotal = 0
  let afterTotal = 0
  for (const [index, op] of ops.entries()) {
    if (op.type === 'ctx') {
      beforeTotal += 1
      afterTotal += 1
    } else {
      if (op.type === 'del') beforeTotal += 1
      else afterTotal += 1
      const lo = Math.max(0, index - context)
      const hi = Math.min(ops.length - 1, index + context)
      const last = ranges.at(-1)
      if (last !== undefined && lo <= last[1] + 1) last[1] = Math.max(last[1], hi)
      else ranges.push([lo, hi])
    }
  }
  const segments: DiffSegment[] = []
  if (options.hunkHeader ?? ranges.length > 1) segments.push({ kind: 'header', text: `@@ -${String(beforeStart)},${String(beforeTotal)} +${String(start)},${String(afterTotal)} @@` })
  const keptTotal = ranges.reduce((total, [lo, hi]) => total + hi - lo + 1, 0)
  const maxRows = options.maxRows
  let shown = 0
  let old = beforeStart
  let next = start
  let opIndex = 0
  let ended = false
  for (const [lo, hi] of ranges) {
    if (ended) break
    // Skipped context before, between, and around the kept ranges is one `⋯` row per run.
    if (opIndex < lo) segments.push({ kind: 'gap' })
    // Every change owns a kept range, so a skipped stretch contains only unchanged lines.
    old += lo - opIndex
    next += lo - opIndex
    opIndex = lo
    const rows: DiffRowModel[] = []
    let tail: number | undefined
    for (; opIndex <= hi; opIndex += 1) {
      if (maxRows !== undefined && shown >= maxRows) {
        tail = keptTotal - shown
        ended = true
        break
      }
      const op = ops[opIndex]!
      if (op.type === 'ctx') rows.push({ old: old++, new: next++, sign: '', text: op.text })
      else if (op.type === 'del') rows.push({ old: old++, sign: '-', text: op.text })
      else rows.push({ new: next++, sign: '+', text: op.text })
      shown += 1
    }
    if (rows.length > 0) segments.push({ kind: 'rows', rows })
    if (tail !== undefined) segments.push({ kind: 'tail', remaining: tail, ...(options.tail === undefined ? {} : { text: options.tail }) })
  }
  if (!ended && opIndex < ops.length) segments.push({ kind: 'gap' })
  const digits = Math.max(options.numberWidth ?? 1, String(Math.max(1, start - 1 + afterTotal)).length, String(Math.max(1, beforeStart - 1 + beforeTotal)).length)
  const length = segments.reduce((total, segment) => total + (segment.kind === 'rows' ? segment.rows.length : 1), 0)
  return { digits, segments, length }
}

/** Max lines per side in one adjacent del/add block eligible for intra-line word emphasis. */
const INTRA_LINE_MAX_BLOCK = 8

/** Max characters per line eligible for intra-line word diffing (guards huge minified lines). */
const INTRA_LINE_MAX_CHARS = 512

const EMPH_ON = '\x1b[1;4m'
const EMPH_OFF = '\x1b[22;24m'
// oxlint-disable-next-line no-control-regex -- ESC (\x1b) parses SGR sequences for wrap continuity
const SGR_CODE = /^\x1b\[([0-9;]*)m$/u
const GRAPHEME = new Intl.Segmenter('en', { granularity: 'grapheme' })

interface IntraRange {
  readonly start: number
  readonly end: number
}

interface SgrState {
  fg?: string | undefined
  weight?: string | undefined
  italic?: string | undefined
  underline?: string | undefined
  strike?: string | undefined
}

function applySgr(state: SgrState, code: string): void {
  const match = SGR_CODE.exec(code)
  if (match === null) return
  const parts = match[1] === '' ? [0] : match[1]!.split(';').map(Number)
  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!
    if (p === 0) { state.fg = state.weight = state.italic = state.underline = state.strike = undefined }
    else if (p === 1 || p === 2) state.weight = `\x1b[${String(p)}m`
    else if (p === 22) state.weight = undefined
    else if (p === 3) state.italic = '\x1b[3m'
    else if (p === 23) state.italic = undefined
    else if (p === 4) state.underline = '\x1b[4m'
    else if (p === 24) state.underline = undefined
    else if (p === 9) state.strike = '\x1b[9m'
    else if (p === 29) state.strike = undefined
    else if (p === 39) state.fg = undefined
    else if ((p >= 30 && p <= 37) || (p >= 90 && p <= 97)) state.fg = `\x1b[${String(p)}m`
    else if (p === 38 && parts[i + 1] === 5 && i + 2 < parts.length) { state.fg = `\x1b[38;5;${String(parts[i + 2]!)}m`; i += 2 }
    else if (p === 38 && parts[i + 1] === 2 && i + 4 < parts.length) { state.fg = `\x1b[38;2;${String(parts[i + 2]!)};${String(parts[i + 3]!)};${String(parts[i + 4]!)}m`; i += 4 }
  }
}

function openSgr(state: SgrState): string {
  return `${state.fg ?? ''}${state.weight ?? ''}${state.italic ?? ''}${state.underline ?? ''}${state.strike ?? ''}`
}

function closeSgr(state: SgrState): string {
  return `${state.strike === undefined ? '' : '\x1b[29m'}${state.underline === undefined ? '' : '\x1b[24m'}${state.italic === undefined ? '' : '\x1b[23m'}${state.weight === undefined ? '' : '\x1b[22m'}${state.fg === undefined ? '' : '\x1b[39m'}`
}

/**
 * Compute changed character ranges for paired `del`/`add` runs inside one segment. Only lines that share at least one
 * non-whitespace token receive intra-line emphasis, so full-line replacements stay visually clean.
 */
function pairedIntraRanges(rows: readonly DiffRowModel[]): ReadonlyMap<number, readonly IntraRange[]> {
  const map = new Map<number, readonly IntraRange[]>()
  let index = 0
  while (index < rows.length) {
    if (rows[index]!.sign !== '-') { index += 1; continue }
    const delStart = index
    while (index < rows.length && rows[index]!.sign === '-') index += 1
    const delCount = index - delStart
    const addStart = index
    while (index < rows.length && rows[index]!.sign === '+') index += 1
    const addCount = index - addStart
    if (addCount === 0 || Math.max(delCount, addCount) > INTRA_LINE_MAX_BLOCK) continue
    const pairs = Math.min(delCount, addCount)
    for (let offset = 0; offset < pairs; offset += 1) {
      const before = rows[delStart + offset]!.text.replace(/\t/gu, '   ')
      const after = rows[addStart + offset]!.text.replace(/\t/gu, '   ')
      if (before.length > INTRA_LINE_MAX_CHARS || after.length > INTRA_LINE_MAX_CHARS) continue
      const parts = diffWordsWithSpace(before, after)
      let hasSharedWord = false
      const delRanges: IntraRange[] = []
      const addRanges: IntraRange[] = []
      let delAt = 0
      let addAt = 0
      for (const part of parts) {
        const len = part.value.length
        if (part.removed === true) {
          delRanges.push({ start: delAt, end: delAt + len })
          delAt += len
        } else if (part.added === true) {
          addRanges.push({ start: addAt, end: addAt + len })
          addAt += len
        } else {
          if (/\S/u.test(part.value)) hasSharedWord = true
          delAt += len
          addAt += len
        }
      }
      if (!hasSharedWord) continue
      if (delRanges.length > 0) map.set(delStart + offset, delRanges)
      if (addRanges.length > 0) map.set(addStart + offset, addRanges)
    }
  }
  return map
}

/** Overlay bold+underline SGR onto changed plain-text ranges without disturbing existing foreground SGR codes. */
function emphasizeAnsiRanges(ansi: string, ranges: readonly IntraRange[]): string {
  let out = ''
  let cursor = 0
  let plainAt = 0
  let rangeIndex = 0
  let active = false
  while (cursor < ansi.length) {
    if (ansi.charCodeAt(cursor) === 0x1b) {
      const seq = terminalSequenceAt(ansi, cursor) ?? '\x1b'
      out += seq
      cursor += seq.length
      continue
    }
    while (rangeIndex < ranges.length && ranges[rangeIndex]!.end <= plainAt) rangeIndex += 1
    const inside = rangeIndex < ranges.length && plainAt >= ranges[rangeIndex]!.start
    if (inside !== active) {
      out += inside ? EMPH_ON : EMPH_OFF
      active = inside
    }
    out += ansi[cursor]!
    cursor += 1
    plainAt += 1
  }
  if (active) out += EMPH_OFF
  return out
}

/**
 * Wrap one painted code line to `maxWidth` columns, preferring space boundaries and falling back to grapheme
 * boundaries for long tokens. Active non-background SGR attributes close at each break (so trailing band padding
 * stays clean and never resets the band with `\x1b[0m`) and reopen at the start of the continuation row.
 */
function wrapDiffCode(painted: string, maxWidth: number, helpers: DiffWidthHelpers): string[] {
  if (helpers.visibleWidth(painted) <= maxWidth) return [painted]
  let state: SgrState = {}
  const rows: string[] = []
  let row = ''
  let cols = 0
  let breakRow: string | undefined
  let breakCursor = 0
  let breakState: SgrState | undefined
  const segments = GRAPHEME.segment(painted)
  let cursor = 0

  const flush = (content: string, nextState: SgrState): void => {
    rows.push(`${content}${closeSgr(nextState)}`)
    row = openSgr(nextState)
    cols = 0
    breakRow = undefined
    breakState = undefined
  }

  while (cursor < painted.length) {
    if (painted.charCodeAt(cursor) === 0x1b) {
      const seq = terminalSequenceAt(painted, cursor) ?? '\x1b'
      row += seq
      applySgr(state, seq)
      cursor += seq.length
      continue
    }
    const cluster = segments.containing(cursor)!.segment
    const wide = helpers.visibleWidth(cluster)
    if (cols + wide > maxWidth && cols > 0) {
      if (cluster === ' ') {
        flush(row, state)
        cursor += cluster.length
        continue
      }
      if (breakRow !== undefined && breakState !== undefined) {
        state = { ...breakState }
        flush(breakRow, state)
        cursor = breakCursor
        continue
      }
      flush(row, state)
      continue
    }
    if (cols === 0 && wide > maxWidth) {
      const cut = helpers.truncateToWidth(cluster, maxWidth, '')
      row += cut
      cols += helpers.visibleWidth(cut)
      cursor += cluster.length
      continue
    }
    row += cluster
    cols += wide
    cursor += cluster.length
    if (cluster === ' ') {
      breakRow = row
      breakCursor = cursor
      breakState = { ...state }
    }
  }
  if (cols > 0 || rows.length === 0) rows.push(row)
  return rows
}

/** Paint one kept line into one or more wrapped visual rows: gutter, −/+ sign, optional intra-line emphasis, and change band. */
function paintDiffRow(
  row: DiffRowModel,
  digits: number,
  columns: number,
  helpers: DiffWidthHelpers,
  colors: DiffPaintColors | undefined,
  style: DiffStyle,
  clip: (text: string, room: number) => string,
  paint: (tone: ((text: string) => string) | undefined, text: string) => string,
  intra: readonly IntraRange[] | undefined,
): string[] {
  const { numbered } = style
  // The gutter is the code block's (`N │ `, muted, numbers right-aligned), one number per row: a removed line's place in the file before the change, any other line's place after it.
  const gutter = numbered ? `${paint(colors?.muted, `${String((row.sign === '-' ? row.old : row.new) ?? '').padStart(digits)} │`)} ` : ''
  const head = `  ${gutter}`
  const headWidth = helpers.visibleWidth(head)
  const room = Math.max(0, columns - headWidth)
  if (room === 0) return [clip(head, columns)]
  const contHead = ' '.repeat(headWidth)
  const text = row.text.replace(/\t/gu, '   ')
  // The code with its syntax colors when the diff has a language, else the row's plain text.
  const lit = row.sign === '-' ? style.lit?.before[(row.old ?? 0) - style.beforeStart] : style.lit?.after[(row.new ?? 0) - style.start]
  const code = lit === undefined ? undefined : lit.replace(/\t/gu, '   ')
  if (row.sign === '') {
    const rendered = code ?? paint(colors?.text, text)
    const codeWidth = room - 2
    if (codeWidth <= 0) return [clip(`${head}  ${rendered}`, columns)]
    const chunks = wrapDiffCode(rendered, codeWidth, helpers)
    return chunks.map((chunk, index) => `${index === 0 ? head : contHead}  ${chunk}`)
  }
  const tone = row.sign === '-' ? colors?.diffRemoved : colors?.diffAdded
  const band = row.sign === '-' ? colors?.diffRemovedBg : colors?.diffAddedBg
  const signGlyph = row.sign === '-' ? '−' : '+'
  const baseCode = code ?? paint(tone, text)
  const rendered = intra !== undefined && (code === undefined || stripEscapeSequences(code) === text)
    ? emphasizeAnsiRanges(baseCode, intra)
    : baseCode
  // The tint spans the row but stops DIFF_INSET_COLUMNS short of the right edge.
  const bandRoom = band === undefined ? room : room - DIFF_INSET_COLUMNS
  const codeWidth = bandRoom - 2
  if (codeWidth <= 0) {
    const shown = clip(`${paint(tone, signGlyph)} ${rendered}`, Math.max(1, bandRoom))
    const fill = band === undefined ? '' : ' '.repeat(Math.max(0, bandRoom - helpers.visibleWidth(shown)))
    return [`${head}${paint(band, `${shown}${fill}`)}`]
  }
  const chunks = wrapDiffCode(rendered, codeWidth, helpers)
  return chunks.map((chunk, index) => {
    const lead = index === 0 ? `${paint(tone, signGlyph)} ` : '  '
    const body = `${lead}${chunk}`
    const fill = band === undefined ? '' : ' '.repeat(Math.max(0, bandRoom - helpers.visibleWidth(body)))
    return `${index === 0 ? head : contHead}${paint(band, `${body}${fill}`)}`
  })
}

/**
 * Paint one model segment at `columns`: a `rows` segment maps each kept line (wrapping long lines across continuation
 * rows aligned under the code column), and every other segment answers its one muted row.
 */
export function paintDiffSegment(
  segment: DiffSegment,
  digits: number,
  columns: number,
  helpers: DiffWidthHelpers,
  colors: DiffPaintColors | undefined,
  style: DiffStyle,
): string[] {
  const paint = (tone: ((text: string) => string) | undefined, text: string): string => tone === undefined ? text : tone(text)
  // A clipped painted line keeps its band open: the truncator's closing reset becomes a foreground reset after the `…`.
  const clip = (text: string, room: number): string => {
    if (room <= 0) return ''
    if (helpers.visibleWidth(text) <= room) return text
    const cut = helpers.truncateToWidth(text, room - 1, '').replace(TRAILING_RESET, '')
    return text.includes('\x1b') ? `${cut}…\x1b[39m` : `${cut}…`
  }
  switch (segment.kind) {
    case 'header': return [clip(paint(colors?.diffMeta, segment.text), columns)]
    case 'gap': return [clip(`  ${paint(colors?.diffMeta, '⋯')}`, columns)]
    case 'tail': return [clip(`  ${paint(colors?.diffMeta, segment.text ?? `… +${String(segment.remaining)} rows · Ctrl+O`)}`, columns)]
    case 'rows': {
      const useEmphasis = colors !== undefined && colors.diffMeta('x').includes('\x1b')
      const intra = useEmphasis ? pairedIntraRanges(segment.rows) : undefined
      const out: string[] = []
      for (let index = 0; index < segment.rows.length; index += 1) {
        for (const painted of paintDiffRow(segment.rows[index]!, digits, columns, helpers, colors, style, clip, paint, intra?.get(index))) {
          out.push(painted)
        }
      }
      return out
    }
  }
}

/**
 * Paint aligned ops as terminal rows no wider than `width` (spec §4.1): one line-number gutter that numbers the
 * rows (muted, ending in `│`; a removed line shows its number before the change, any other line its number after it), then `−` or `+` and the code. A removed or added line keeps its band behind the code only, never the
 * gutter, in the removed or added tone, stopping a few columns short of the right edge; an unchanged line is plain. Only {@link DiffPaintOptions.context} unchanged
 * lines stay around each change, a run of skipped lines is one muted `⋯`, a long line ends in `…`, and tabs expand to
 * three columns so a band has no tab-stop gaps.
 * @param ops - the alignment to paint.
 * @param width - the assigned column width.
 * @param helpers - the width truth used to clip and pad.
 * @param colors - the diff palette; omitted yields uncolored rows.
 * @param options - numbering, context, header, and row budget.
 * @returns the visual rows.
 */
export function paintDiffRows(ops: readonly DiffOp[], width: number, helpers: DiffWidthHelpers, colors?: DiffPaintColors, options: DiffPaintOptions = {}): string[] {
  const columns = Math.max(1, width)
  const model = diffModel(ops, options)
  const out: string[] = []
  for (const segment of model.segments) for (const row of paintDiffSegment(segment, model.digits, columns, helpers, colors, { numbered: options.numbered !== false, start: options.start ?? 1, beforeStart: options.beforeStart ?? options.start ?? 1 })) out.push(row)
  return out
}

/** Unchanged lines a hunk keeps around its change: the Harness sends three, the diff body shows one. */
const FILE_CHANGE_CONTEXT_LINES = 1

/**
 * A hunk with its unchanged lines around the change cut down to {@link FILE_CHANGE_CONTEXT_LINES} on each side, so the diff
 * body needs no `⋯` for context it does not draw. A change still being written has no end to compare yet (`tail: false`).
 */
export function trimContext(before: string, after: string, tail = true): { readonly before: string, readonly after: string } {
  const a = before === '' ? [] : before.split('\n')
  const b = after === '' ? [] : after.split('\n')
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (tail && suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1
  const dropHead = Math.max(0, prefix - FILE_CHANGE_CONTEXT_LINES)
  const dropTail = Math.max(0, suffix - FILE_CHANGE_CONTEXT_LINES)
  return { before: a.slice(dropHead, a.length - dropTail).join('\n'), after: b.slice(dropHead, b.length - dropTail).join('\n') }
}
