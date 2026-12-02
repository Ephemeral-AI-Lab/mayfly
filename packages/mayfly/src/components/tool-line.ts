/**
 * A tool call drawn at one of three tiers. Verbose is a block per call: a line (a glyph by outcome, the tool's name in bold,
 * the arguments it was given in parentheses, and what came of it) with a short body under it. Standard is a block for a run of calls of one
 * kind: a head line and a tree with one line per call. Compact is the stream's merged `title` row. A pure function of
 * facts: the texts arrive translated and the rows take the width they are given (the list clips their end), so a long
 * target is the first thing to give.
 *
 * @module components/tool-line
 */

import type { MayflyInlineSpan } from '@ephemeral-ai/mayfly-ui'

/** How a call stands: it still runs, it waits on the user's decision, it worked, it failed, the user sent it back with a revision, or it was cancelled (stopped by the user, or never started) and left no effect. */
export type ToolLineState = 'pending' | 'waiting' | 'ok' | 'error' | 'returned' | 'cancelled'

/** How a block of calls stands: as a call does, or `partial` when some of its calls failed and others worked. */
export type ToolGroupState = ToolLineState | 'partial'

/** The facts of one tool line. Every text is final: translated, sanitized, and without escape sequences. */
interface ToolLineFacts {
  readonly state: ToolLineState
  /** The tool's name, in bold (`Read`, `Bash`, `WebSearch`). */
  readonly name: string
  /** The MCP server the tool is on, muted before its name. */
  readonly server?: string
  /** What the call was given, shown in parentheses after the name: a path, a pattern, a command, an address. */
  readonly target?: string
  /** Where an over-wide target shortens: default `'end'`, `'middle'` for file paths so directory prefix and filename survive. */
  readonly targetCut?: 'end' | 'middle' | 'start'
  /** First-class description of what the call is for, shown in readable text after `·` and elastic on narrow rows. */
  readonly description?: string
  /** What came of it: a count, an exit status, a time. */
  readonly outcome?: string
  /** The lines a file change added and removed: a diffstat with its bar, in place of an outcome. */
  readonly stat?: ToolStat
}

/** Lines added and removed, which a line draws as `+4 −2` and a bar. */
export interface ToolStat {
  readonly added: number
  readonly removed: number
}

/** Cells of the bar that shows the share of added lines. */
const STAT_BAR_CELLS = 8

/** One row of a verbose block's body: a line of code, a match, a source, an output line. */
export interface ToolBodyRow {
  /** The muted lead: a line number, a file and line, the `⎿` of an output tail. */
  readonly lead?: string
  readonly text: string
  readonly tone?: 'default' | 'muted' | 'danger' | 'warning'
}

/** One hunk of a diff body: the text of each side. */
export interface ToolDiffHunk {
  readonly before: string
  readonly after: string
  /** Rows of this hunk shown before its `tail` row; absent shows it whole. */
  readonly maxRows?: number
  /** The translated row that ends a hunk cut at `maxRows`: how many rows the change leaves out. */
  readonly tail?: string
  /** The language of the file, which colors the code. */
  readonly language?: string
  /** Whether to draw a line-number gutter (default true; pass false when true file line numbers are absent). */
  readonly numbered?: boolean
  /** Optional `@@ <context>` header from a patch hunk, drawn above the hunk as `⋯ @@ <header>`. */
  readonly header?: string
  /** The number the first row has after the change, for the end of a change (default 1: a hunk counts from its own first row). */
  readonly start?: number
  /** The number the first row has before the change (default `start`). */
  readonly beforeStart?: number
  /** The least width of the number column, which gives the hunks of one edit the gutter of the widest. */
  readonly numberWidth?: number
}

/** Syntax-highlighted code body under a tool line or group item (Write, Read, Inspect JSON). */
export interface ToolCodeFacts {
  readonly text: string
  readonly language?: string
  /** Whether to draw a line-number gutter (default true). */
  readonly numbered?: boolean
  /** The number the first line has, for the end of a longer text or a read offset. */
  readonly start?: number
}

/** One inline image rendered under an expanded image-read tool block or group item. */
export interface ToolImageFacts {
  readonly attachmentId: string
  readonly alt: string
}

/** One file of a patch under its line: what happens to it, its path, its counts once they are known, and its diff once a block opens. */
export interface ToolPatchFile {
  readonly kind: 'A' | 'M' | 'D' | 'R'
  readonly path: string
  readonly stat?: ToolStat
  readonly diff?: readonly ToolDiffHunk[]
}

/** A Bash command block shown behind `$ ` under a tool line or group item, syntax-highlighted and wrapping. */
export interface ToolCommandFacts {
  readonly text: string
  /** Translated `… +N more · Ctrl+O` row below a capped command preview. */
  readonly more?: string
}

/** Multi-line plain output shown behind `⎿ ` (or indented) through a virtualized, wrapping text block. */
export interface ToolOutputFacts {
  readonly text: string
  readonly tone?: 'default' | 'muted' | 'danger' | 'warning'
  /** Lead marker style: `'output'` (`⎿ `, default) or `'indent'` (plain indentation for search/directory listings). */
  readonly lead?: 'output' | 'indent'
  /** Translated `… +N earlier` row above a tailed output block. */
  readonly moreBefore?: string
}

/** One labeled key/value row drawn via `ui.fields` for CJK-safe visual alignment and wrapping. */
export interface ToolFieldRow {
  readonly label: string
  readonly value: string
  readonly tone?: ToolBodyRow['tone']
}

/** One ordered rich section inside an expanded or waiting tool block (code + output, args + result, wrapped notices). */
export interface ToolSectionBlock {
  readonly label?: string
  readonly code?: ToolCodeFacts
  readonly output?: ToolOutputFacts
  readonly fields?: readonly ToolFieldRow[]
  readonly more?: string
}

/** The facts of a verbose block: the line, its body, and the row that says how much of the body is left out. */
export interface ToolBlockFacts extends ToolLineFacts {
  /** A Bash command block under the line behind `$ `. */
  readonly command?: ToolCommandFacts
  /** Multi-line plain output under the line behind `⎿ `, virtualized and wrapping. */
  readonly output?: ToolOutputFacts
  /** Aligned key/value field rows drawn via `ui.fields` (e.g. answered questions). */
  readonly fields?: readonly ToolFieldRow[]
  readonly body?: readonly ToolBodyRow[]
  /** A file change's body: the hunks of an edit, or a write/read's code. */
  readonly diff?: readonly ToolDiffHunk[]
  readonly code?: ToolCodeFacts
  /** An expanded image read's attachment preview. */
  readonly image?: ToolImageFacts
  /** Ordered rich sections for multi-part expanded tools and wrapped approval details. */
  readonly blocks?: readonly ToolSectionBlock[]
  /** What else the model said about the call, the muted row a block starts with. */
  readonly args?: string
  /** A patch's files, under its line. */
  readonly files?: readonly ToolPatchFile[]
  /** Whether the files read as a tree, each with its counts and no diff. */
  readonly filesTree?: boolean
  /** A plan under review or fetched page, as Markdown source of any length: wrapped under the line. */
  readonly markdown?: string
  /** The translated `… +N more` row after a capped body. */
  readonly more?: string
  /** The translated `… +N earlier` row before a body that shows the end of the output. */
  readonly moreBefore?: string
}

/** One call in a standard block. */
export interface ToolGroupItemFacts {
  /** Original 0-based index in the run when middle items are folded, keeping item ids stable for ownership. */
  readonly index?: number
  readonly state: ToolLineState
  readonly label: string
  /** Tone of `label`: defaults to `accent` (or `muted` when cancelled); set `default` for a readable description. */
  readonly labelTone?: 'default' | 'accent' | 'muted'
  /** Where an over-wide label shortens: default `'end'`, `'middle'` for file paths. */
  readonly labelCut?: 'end' | 'middle' | 'start'
  /** Secondary short command shown in `accent` after `·` beside a description label. */
  readonly detail?: string
  readonly outcome?: string
  /** A Bash command block under this call (while running or when expanded via Enter). */
  readonly command?: ToolCommandFacts
  /** Virtualized wrapping output under this call (for failed calls or when expanded via Enter). */
  readonly output?: ToolOutputFacts
  /** Aligned key/value field rows under an opened call. */
  readonly fields?: readonly ToolFieldRow[]
  /** Syntax-highlighted code under an opened call (Read, Inspect JSON). */
  readonly code?: ToolCodeFacts
  /** Inline image under an opened image-read or tool call. */
  readonly image?: ToolImageFacts
  /** Ordered rich sections under an opened call (RunCode, MCP, WebSearch, Subagents). */
  readonly blocks?: readonly ToolSectionBlock[]
  /** Markdown content under an opened call (e.g. WebFetch, Plan). */
  readonly markdown?: string
  /** An opened call: the rows under its line, and the translated `… +N more` that follows when the call carries more. */
  readonly body?: readonly ToolBodyRow[]
  readonly moreBefore?: string
  readonly more?: string
}

/** The facts of a standard block: a head and one line per call. */
export interface ToolGroupFacts {
  /** Pending while any call runs, then failed (every call), partial (some failed, some worked), cut off, or done. */
  readonly state: ToolGroupState
  /** The tool's name, in bold. */
  readonly name: string
  /** The translated rest of the head: what the calls count, and the time. */
  readonly head: string
  /** The translated tail of the head that is a warning, such as `1 failed`. */
  readonly failed?: string
  /** The translated tail of the head that counts the calls cancelled (stopped by the user or never started), such as `2 interrupted`: not failures, so it is muted. */
  readonly interrupted?: string
  readonly items: readonly ToolGroupItemFacts[]
  /** When a large read/search group folds its middle items in Standard, the split position in `items` and the `… +K more · Enter` row text. */
  readonly folded?: { readonly after: number; readonly more: string }
}

const GLYPH = { pending: '● ', waiting: '? ', ok: '✓ ', error: '✗ ', returned: '↩ ', cancelled: '⊘ ', partial: '⚠ ' } as const
const GLYPH_TONE = { pending: 'primary', waiting: 'warning', ok: 'success', error: 'danger', returned: 'warning', cancelled: 'muted', partial: 'warning' } as const

/** The mark of a call in flight under a block's head: a small dot that breathes with the head's, as a row body paints it. */
const ITEM_PENDING_GLYPH: readonly MayflyInlineSpan[] = [{ text: '', motion: 'loader', variant: 'pulse' }, { text: ' ' }]

/** The glyph of a call that still runs: a dot that breathes (one motion channel, so the rest of the line is still). */
const PENDING_GLYPH: readonly MayflyInlineSpan[] = [{ text: '', motion: 'loader', variant: 'breath' }, { text: ' ' }]

/**
 * The spans of one tool line.
 * @param facts - the call's state, verb, target, and outcome.
 * @returns the spans, glyph first; a call that still runs leads with the breathing dot, which only a row body may paint.
 */
export function ToolLine(facts: ToolLineFacts): readonly MayflyInlineSpan[] {
  const targetElastic = facts.targetCut ?? true
  return [
    ...facts.state === 'pending' ? PENDING_GLYPH : [{ text: GLYPH[facts.state], tone: GLYPH_TONE[facts.state], ...(facts.state === 'waiting' ? { styles: ['strong'] as const } : {}) } as const],
    ...(facts.server === undefined ? [] : [{ text: `${facts.server} › `, tone: 'muted' } as const]),
    { text: facts.name, tone: facts.state === 'cancelled' ? 'muted' : 'default', styles: ['strong'] },
    ...(facts.target === undefined ? [] : [{ text: '(', tone: 'muted', elastic: true } as const, { text: facts.target, tone: 'accent', elastic: targetElastic } as const, { text: ')', tone: 'muted', elastic: true } as const]),
    ...(facts.description === undefined ? [] : [{ text: ' · ', tone: 'muted', elastic: true } as const, { text: facts.description, tone: facts.state === 'cancelled' ? 'muted' : 'default', elastic: true } as const]),
    ...(facts.outcome === undefined ? [] : [{ text: ` · ${facts.outcome}`, tone: 'muted' } as const]),
    ...(facts.stat === undefined ? [] : [{ text: ' · ', tone: 'muted' } as const, ...ToolStatSpans(facts.stat)]),
  ]
}

/**
 * A diffstat: the added count in `success`, the removed in `danger`, and a bar of {@link STAT_BAR_CELLS} cells split by
 * their share.
 * @param stat - lines added and removed.
 * @returns the spans.
 */
function ToolStatSpans(stat: ToolStat): readonly MayflyInlineSpan[] {
  return [
    { text: `+${String(stat.added)}`, tone: 'success' },
    { text: ' ', tone: 'muted' },
    { text: `−${String(stat.removed)}`, tone: 'danger' },
    ...statBar(stat, STAT_BAR_CELLS),
  ]
}

/** The bar of a diffstat, behind a space: each side keeps at least one cell while it has any line. */
function statBar(stat: ToolStat, cells: number): readonly MayflyInlineSpan[] {
  const total = stat.added + stat.removed
  if (total === 0) return []
  const filled = Math.min(cells - (stat.removed > 0 ? 1 : 0), Math.max(stat.added > 0 ? 1 : 0, Math.round(stat.added / total * cells)))
  return [
    { text: ' ', tone: 'muted' },
    ...(filled === 0 ? [] : [{ text: '▮'.repeat(filled), tone: 'success' } as const]),
    ...(cells - filled === 0 ? [] : [{ text: '▮'.repeat(cells - filled), tone: 'danger' } as const]),
  ]
}

/** The mark of one line of a tree, the last closing it. */
function treeMark(last: boolean): MayflyInlineSpan {
  return { text: last ? '  └ ' : '  ├ ', tone: 'muted' }
}

const PATCH_KIND_TONE = { A: 'success', D: 'danger', M: 'warning', R: 'warning' } as const

/** A file's counts, without the side it does not touch. */
function patchCounts(stat: ToolStat): readonly MayflyInlineSpan[] {
  return [
    ...(stat.added === 0 ? [] : [{ text: `+${String(stat.added)}`, tone: 'success' } as const]),
    ...(stat.added === 0 || stat.removed === 0 ? [] : [{ text: ' ', tone: 'muted' } as const]),
    ...(stat.removed === 0 ? [] : [{ text: `−${String(stat.removed)}`, tone: 'danger' } as const]),
  ]
}

/** Cells of the bar beside a patch's file: narrower than the call's own, which it sits under. */
const PATCH_BAR_CELLS = 6

/**
 * The spans of one file of a patch: `M src/list.ts  +4 −2 ▮▮▮▮▮▮` under an open block, or `├ M src/list.ts · +4 −2` in a tree.
 * @param file - the file.
 * @param tree - where it stands in a tree, the last closing it; absent for a row of an open block.
 * @returns the spans.
 */
export function ToolPatchFileRow(file: ToolPatchFile, tree?: 'middle' | 'last'): readonly MayflyInlineSpan[] {
  const stat = file.stat
  const counts = stat === undefined ? [] : patchCounts(stat)
  return [
    tree === undefined ? { text: '  ', tone: 'muted' } : treeMark(tree === 'last'),
    { text: file.kind, tone: PATCH_KIND_TONE[file.kind] },
    { text: ` ${file.path}`, tone: 'accent', elastic: 'middle' },
    ...(counts.length === 0 ? [] : [{ text: tree === undefined ? '  ' : ' · ', tone: 'muted' } as const, ...counts, ...tree === undefined ? statBar(stat!, PATCH_BAR_CELLS) : []]),
  ]
}

/**
 * The spans of one body row of a verbose block, indented under the verb.
 * @param row - the row's lead and text.
 * @returns the spans.
 */
export function ToolBody(row: ToolBodyRow): readonly MayflyInlineSpan[] {
  return [
    { text: '  ' },
    ...(row.lead === undefined ? [] : [{ text: `${row.lead} `, tone: 'muted' } as const]),
    { text: row.text, tone: row.tone ?? 'default' },
  ]
}

/**
 * The spans of the row that follows a capped body.
 * @param more - the translated `… +N more` text.
 * @returns the spans.
 */
export function ToolMore(more: string): readonly MayflyInlineSpan[] {
  return [{ text: '  ' }, { text: more, tone: 'muted' }]
}

/**
 * The spans of the folded-items divider row inside a standard group tree (`  ├ … +K more · Enter`).
 * @param more - the translated fold text.
 * @returns the spans.
 */
export function ToolGroupMore(more: string): readonly MayflyInlineSpan[] {
  return [treeMark(false), { text: more, tone: 'muted' }]
}

/**
 * The spans of a standard block's head.
 * @param facts - the block's state, head, and warning.
 * @returns the spans, glyph first; a block with a call in flight leads with the breathing dot, which only a row body may paint.
 */
export function ToolGroupHead(facts: ToolGroupFacts): readonly MayflyInlineSpan[] {
  return [
    ...facts.state === 'pending' ? PENDING_GLYPH : [{ text: GLYPH[facts.state], tone: GLYPH_TONE[facts.state] } as const],
    { text: facts.name, tone: facts.state === 'cancelled' ? 'muted' : 'default', styles: ['strong'] },
    ...(facts.head === '' ? [] : [{ text: ` · ${facts.head}`, tone: 'muted' } as const]),
    ...(facts.failed === undefined ? [] : [{ text: ` · ${facts.failed}`, tone: facts.state === 'partial' || facts.state === 'pending' ? 'warning' : 'danger' } as const]),
    ...(facts.interrupted === undefined ? [] : [{ text: ` · ${facts.interrupted}`, tone: 'muted' } as const]),
  ]
}

/**
 * The spans of one call line of a standard block.
 * @param item - the call.
 * @param last - whether it is the block's last call (it closes the tree).
 * @returns the spans: the tree mark, a glyph for a call that did not work (a breathing small dot for one in flight, which only a row body may paint), the label, and the outcome.
 */
export function ToolGroupItem(item: ToolGroupItemFacts, last: boolean): readonly MayflyInlineSpan[] {
  const tone = item.state === 'cancelled' ? 'muted' : item.labelTone ?? 'accent'
  const labelElastic = item.labelCut ?? true
  return [
    treeMark(last),
    ...item.state === 'ok' ? [] : item.state === 'pending' ? ITEM_PENDING_GLYPH : [{ text: GLYPH[item.state], tone: GLYPH_TONE[item.state] } as const],
    { text: item.label, tone, elastic: labelElastic },
    ...(item.detail === undefined ? [] : [{ text: ' · ', tone: 'muted', elastic: true } as const, { text: item.detail, tone: item.state === 'cancelled' ? 'muted' : 'accent', elastic: true } as const]),
    ...(item.outcome === undefined ? [] : [{ text: ` · ${item.outcome}`, tone: 'muted' } as const]),
  ]
}
