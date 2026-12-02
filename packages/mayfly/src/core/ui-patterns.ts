/**
 * Private L2 pattern painters for the canonical Mayfly UI compiler. They own
 * semantic presentation and width degradation only; layout, focus routing,
 * validation, and events remain in ui-compiler.ts.
 *
 * @module @ephemeral-ai/mayfly/core/ui-patterns
 */

import type { MayflyTone, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyTranslate } from '../frontend/locale.ts'
import type { MayflySemanticColors } from './types.ts'
import type { MayflyGlyphMode } from './glyphs.ts'
import { loaderCell } from './ui-loader-animation.ts'
import { hintNotation } from './ui-key-grammar.ts'
import { sanitizePluginText } from './plugin-view.ts'
import { paintSpan, paintTone } from './ui-paint.ts'
import { paintList, type ListPaintOptions, type ListRowMemo, type ListRowSpec } from './ui-list-paint.ts'
import { paintTabs, type TabsPaintOptions } from './ui-tabs-paint.ts'
import { sliceByColumn, truncateMiddle, visibleWidth, wrapTextWithAnsi } from './width.ts'
import { listSelectedIds } from './ui-list-selection.ts'

type SurfaceNode = Extract<MayflyUiNode, { readonly kind: 'surface' }>
type SurfaceChromeNode = Pick<SurfaceNode, 'badges' | 'border' | 'chrome' | 'subtitle' | 'title' | 'titleAlign' | 'titleCut'>
type TabsNode = Extract<MayflyUiNode, { readonly kind: 'tabs' }>
type ListNode = Extract<MayflyUiNode, { readonly kind: 'list' }>
type ActionsNode = Extract<MayflyUiNode, { readonly kind: 'actions' }>
type LoaderNode = Extract<MayflyUiNode, { readonly kind: 'loader' }>
type EmptyNode = Extract<MayflyUiNode, { readonly kind: 'empty' }>
type ProgressNode = Extract<MayflyUiNode, { readonly kind: 'progress' }>

export interface PatternFocus {
  readonly key: string
  readonly focused: boolean
  readonly marker: string
  readonly optionId?: string
  /** True while the field's option picker is open; selects stay one row otherwise. */
  readonly editing?: boolean
}

/** The kit's default widths: a rule is 24 cells, a cells bar 10. */
const RULE_CELLS = 24
const CELLS = 10
const PARTIAL_BLOCKS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉', '█'] as const
const ELLIPSIS = '…'
const ELLIPSIS_WIDTH = visibleWidth(ELLIPSIS)

function safeWidth(width: number): number {
  return Math.max(1, Number.isFinite(width) ? Math.floor(width) : 1)
}

function fit(value: string, width: number): string {
  const available = safeWidth(width)
  return visibleWidth(value) <= available ? value : sliceByColumn(value, 0, available, true)
}

/** The columns a panel's content sits in from the left edge: the title, the description, the rows, and the hint row. */
export const PANEL_GUTTER = 2

/** The paint of a panel's top rule: the surface's own `border` tone, else the brand ink (bold in monochrome). */
function panelRulePaint(colors: MayflySemanticColors, border?: MayflyTone): (text: string) => string {
  return border === undefined ? colors.primary : text => paintTone(border, text, colors)
}

/**
 * The border paint of the framed `surface` chrome (the editor's frame): the quiet color (spec §2.1), or the surface's
 * own `border` tone.
 */
export function surfaceBorderPaint(colors: MayflySemanticColors, border?: MayflyTone): (text: string) => string {
  if (border !== undefined) return text => paintTone(border, text, colors)
  return colors.border
}

function strongTitle(title: string, colors: MayflySemanticColors): string {
  return `\x1b[1m${colors.textStrong(title)}\x1b[22m`
}

/**
 * The top rule of a double-rule `surface` chrome, `─ Title ─── badge ─`: the title bold in text color, the badges at
 * the right of the rule, everything else in the border paint. A narrow width drops the badges first, then ellipsises
 * the title, then drops it; without title or badges, draws a plain horizontal rule.
 */
function framedTopRule(title: string, badges: string, width: number, paint: (text: string) => string, colors: MayflySemanticColors, align: 'left' | 'right' = 'left', cut: 'start' | 'end' = align === 'right' ? 'start' : 'end'): string {
  if (width < 2) return paint('─')
  if (title.length === 0 && badges.length === 0) return paint('─'.repeat(width))
  const inner = width - 2
  const titleWidth = title.length === 0 ? 0 : visibleWidth(title) + 2
  const badgeWidth = badges.length === 0 ? 0 : visibleWidth(badges) + 2
  // Right-aligned rules (the editor) anchor identity/mode badges at the left and elide the right title first.
  const showBadges = badgeWidth > 0 && (align === 'right' ? inner - badgeWidth >= 1 : inner - titleWidth - badgeWidth >= 1)
  const titleRoom = inner - (showBadges ? badgeWidth : 0) - 3
  // A title that cuts its start keeps its distinguishing end (a path); one that cuts its end keeps its name.
  const elided = (): string => cut === 'start' ? truncateMiddle(title, titleRoom, 'start') : `${sliceByColumn(title, 0, titleRoom - ELLIPSIS_WIDTH, true)}${ELLIPSIS}`
  const fitted = title.length === 0 || titleRoom < 2 ? '' : visibleWidth(title) <= titleRoom ? title : elided()
  if (fitted.length === 0 && !showBadges) return paint('─'.repeat(width))
  const titleSegment = fitted.length === 0 ? '' : `${paint(' ')}${strongTitle(fitted, colors)}${paint(' ')}`
  const badgeSegment = showBadges ? `${paint(' ')}${badges}${paint(' ')}` : ''
  const fill = paint('─'.repeat(Math.max(0, inner - (fitted.length === 0 ? 0 : visibleWidth(fitted) + 2) - (showBadges ? badgeWidth : 0))))
  const cap = paint('─')
  return align === 'right' ? `${cap}${badgeSegment}${fill}${titleSegment}${cap}` : `${cap}${titleSegment}${fill}${badgeSegment}${cap}`
}

/**
 * The rows a surface paints above its child. A panel (`overlay`) is borderless: a full-width heavy rule (`━`) in the
 * brand ink, the title bold in the same ink with its badges after it, the muted description (`subtitle`), and a blank
 * row, all but the rule inside the panel gutter. The double-rule `surface` (the editor) returns its top rule `─ Title ─`,
 * and its subtitle sits under the rule. `lane` is a muted rule carrying the title (`── Title ───`);
 * `none` is the bold title alone.
 */
export function renderSurfaceHead(node: SurfaceChromeNode, width: number, colors: MayflySemanticColors): string[] {
  const available = safeWidth(width)
  const chrome = node.chrome ?? 'none'
  const title = node.title === undefined ? '' : sanitizePluginText(node.title).replace(/[\r\n]+/gu, ' ')
  const badges = node.badges === undefined ? '' : node.badges.map(span => paintSpan(span, colors)).join(' ')
  const rows: string[] = []
  if (chrome === 'none') {
    const heading = [title.length === 0 ? '' : strongTitle(title, colors), badges].filter(part => part.length > 0).join('  ')
    if (heading.length > 0) rows.push(fit(heading, available))
  } else if (chrome === 'lane') {
    const head = title.length === 0 ? '' : `── ${title} `
    const tail = badges.length === 0 ? '' : ` ${badges}`
    const fill = available - visibleWidth(head) - visibleWidth(tail)
    rows.push(fill >= 2 ? `${colors.muted(`${head}${'─'.repeat(fill)}`)}${tail}` : fit(colors.muted(`${head}${'─'.repeat(available)}`), available))
  } else {
    if (chrome === 'surface') {
      rows.push(framedTopRule(title, badges, available, surfaceBorderPaint(colors, node.border), colors, node.titleAlign, node.titleCut))
      if (node.subtitle !== undefined) rows.push(fit(colors.muted(sanitizePluginText(node.subtitle).replace(/[\r\n]+/gu, ' ')), available))
      return rows
    }
    const paint = panelRulePaint(colors, node.border)
    const indent = ' '.repeat(Math.min(PANEL_GUTTER, Math.max(0, available - 1)))
    const room = Math.max(1, available - indent.length)
    rows.push(paint('━'.repeat(available)))
    if (title.length > 0 || badges.length > 0) {
      const titleWidth = visibleWidth(title)
      const badgeRoom = badges.length === 0 ? 0 : visibleWidth(badges) + 2
      // The title outranks the badges: keep the badge only when the whole title still fits beside it.
      const showBadges = badgeRoom > 0 && titleWidth + badgeRoom <= room
      const titleRoom = Math.max(1, room - (showBadges ? badgeRoom : 0))
      // A right-aligned title keeps its distinguishing end (a path), so a long one loses its start.
      const fitted = titleWidth <= titleRoom ? title : node.titleAlign === 'right' ? truncateMiddle(title, titleRoom, 'start') : `${sliceByColumn(title, 0, Math.max(0, titleRoom - ELLIPSIS_WIDTH), true)}${ELLIPSIS}`
      const heading = title.length === 0 ? '' : `\x1b[1m${paint(fitted)}\x1b[22m`
      rows.push(fit(`${indent}${[heading, showBadges && visibleWidth(fitted) === titleWidth ? badges : ''].filter(part => part.length > 0).join('  ')}`, available))
    }
    if (node.subtitle !== undefined) rows.push(fit(`${indent}${colors.muted(sanitizePluginText(node.subtitle).replace(/[\r\n]+/gu, ' '))}`, available))
    rows.push('')
  }
  if (chrome !== 'overlay' && node.subtitle !== undefined) rows.push(fit(colors.muted(sanitizePluginText(node.subtitle).replace(/[\r\n]+/gu, ' ')), available))
  return rows
}

/** The bottom rule of the double-rule `surface` chrome; every other chrome has none. */
export function renderSurfaceTail(node: SurfaceChromeNode, width: number, colors: MayflySemanticColors): string[] {
  if (node.chrome !== 'surface') return []
  return [surfaceBorderPaint(colors, node.border)('─'.repeat(safeWidth(width)))]
}

/**
 * A tab strip, a wizard, or a vertical rail (`core/ui-tabs-paint.ts`): the active tab in `primary` (bold while the strip
 * has focus) with a heavy `━` underline on the row below it, the other tabs muted, counts after their labels; a wizard
 * marks its steps `✓` `●` `○` joined by a muted `›`; a strip wider than the width folds to `‹ active next +N ›`; a rail
 * lists group headings, a cursor arrow, and right-aligned counts. The focus marker rides at the end of the underline
 * row, or in the gap before a rail item's count.
 */
export function renderTabs(node: TabsNode, width: number, focus: PatternFocus, colors: MayflySemanticColors, completed: readonly string[] = [], options?: TabsPaintOptions): string[] {
  return paintTabs(node, width, focus, colors, completed, options)
}

/** What the compiler knows about a list beyond its node: the model's rows, the cursor, bodies, strips, and the window. */
export type ListRenderExtras = Omit<ListPaintOptions, 'rows' | 'focused' | 'marker' | 'selectedIds' | 'cursorId' | 'memo'> & {
  readonly rows?: readonly ListRowSpec[]
  readonly cursorId?: string | undefined
}



/**
 * Render list rows (spec 4.4); `numberFrom` is the visible position of the first row so numbers stay stable while the
 * window scrolls. Without `extras` the rows are the node's items as a flat list and the cursor is the focused row.
 */
export function renderList(node: ListNode, width: number, height: number, focus: PatternFocus, colors: MayflySemanticColors, numberFrom = 0, memo?: ListRowMemo, extras?: ListRenderExtras): string[] {
  const available = safeWidth(width)
  const rows = extras?.rows ?? node.items.map((item, ordinal) => ({
    item, depth: 0, last: false, expandable: item.body !== undefined && item.bodyAlways !== true, open: item.bodyAlways === true && item.body !== undefined, position: numberFrom + ordinal,
  }))
  return paintList(node, available, height, colors, {
    ...extras,
    rows,
    cursorId: extras?.cursorId ?? (focus.key === '' ? undefined : focus.key),
    focused: focus.focused && focus.key !== '',
    marker: focus.marker,
    selectedIds: listSelectedIds(node),
    memo,
    ...(node.filter === undefined ? {} : { lead: fit(colors.textMuted(`/ ${node.filter}`), available) }),
  })
}

/** One action's plain text and focus bit, shared by {@link renderActions} and {@link measureActionSpans}. */
function actionSpec(item: ActionsNode['items'][number], focus: PatternFocus): { readonly plain: string, readonly focused: boolean, readonly busy: boolean, readonly disabled: boolean } {
  const busy = item.busy === true
  const disabled = item.disabled === true
  const focused = focus.focused && focus.key === item.id && !disabled
  const reason = disabled && item.disabledReason !== undefined ? ` — ${item.disabledReason}` : ''
  const label = `${item.label}${item.key === undefined || busy || disabled ? '' : ` (${hintNotation([item.key])})`}`
  const plain = busy ? `… ${label}` : disabled ? `${label}${reason}` : item.intent === 'primary' ? `[ ${label} ]` : item.intent === 'danger' ? `! ${label}` : label
  return { plain, focused, busy, disabled }
}

/** One action as the kit's `actionTokens` writes it: `[ Label ]` primary, `! Label` danger, a declared key as `(c)`. */
function actionToken(item: ActionsNode['items'][number], focus: PatternFocus, colors: MayflySemanticColors): { readonly plain: string, readonly value: string, readonly focused: boolean } {
  const { plain, focused, busy, disabled } = actionSpec(item, focus)
  // The focused token is inverted with a space either side; the cursor marker takes the column before it.
  if (focused) return { plain, value: `\x1b[7m ${plain} \x1b[27m`, focused }
  const paint = disabled || busy ? colors.muted : item.intent === 'danger' ? colors.error : item.intent === 'primary' ? colors.primary : colors.text
  return { plain, value: paint(plain), focused }
}

/** How many horizontal action tokens fit on one row before folding behind `+N`. */
function actionShownCount(widths: readonly number[], width: number): number {
  if (widths.length === 0) return 0
  if (widths.reduce((sum, each) => sum + each, 0) + 3 * (widths.length - 1) <= width - 4) return widths.length
  let used = 0
  let shown = 0
  for (const each of widths) {
    if (used + each + 3 > width - 6) break
    used += each + 3
    shown += 1
  }
  return Math.max(1, shown)
}

/** The columns before a token: the row's indent or the gap, whose last column the cursor marker takes on the focused one. */
function tokenLead(lead: string, focused: boolean, focus: PatternFocus): string {
  return focused ? `${lead.slice(0, -1)}${focus.marker}` : lead
}

/** 0-based cell span (`[startCol, endCol)`) of one rendered action item. */
export interface ActionSpan {
  readonly id: string
  readonly row: number
  readonly startCol: number
  readonly endCol: number
}

/**
 * Measure the exact 0-based row and `[startCol, endCol)` spans of every rendered action item,
 * sharing layout and folding math with {@link renderActions}.
 */
export function measureActionSpans(node: ActionsNode, width: number, focus: PatternFocus, vertical: boolean): readonly ActionSpan[] {
  if (node.items.length === 0) return []
  const available = safeWidth(width)
  const specs = node.items.map(item => actionSpec(item, focus))
  if (vertical) {
    const spans: ActionSpan[] = []
    specs.forEach((spec, index) => {
      const drawnWidth = visibleWidth(spec.plain) + (spec.focused ? 2 : 0)
      const startCol = 1
      const endCol = Math.min(available, startCol + drawnWidth)
      if (endCol > startCol) spans.push({ id: node.items[index]!.id, row: index, startCol, endCol })
    })
    return spans
  }
  const plainWidths = specs.map(spec => visibleWidth(spec.plain))
  const shown = actionShownCount(plainWidths, width)
  const spans: ActionSpan[] = []
  let col = 0
  for (let index = 0; index < shown; index += 1) {
    const spec = specs[index]!
    const lead = index === 0 ? 1 : 3
    const startCol = col + lead
    const drawnWidth = plainWidths[index]! + (spec.focused ? 2 : 0)
    const endCol = Math.min(available, startCol + drawnWidth)
    col = startCol + drawnWidth
    if (startCol < available && endCol > startCol) spans.push({ id: node.items[index]!.id, row: 0, startCol, endCol })
  }
  return spans
}

/**
 * The actions row (spec 4.2): tokens joined by three spaces after a one-column indent. A row that does not fit keeps
 * the tokens that do, at least one, and ends with a muted `+N` for the rest.
 */
export function renderActions(node: ActionsNode, width: number, focus: PatternFocus, colors: MayflySemanticColors, vertical: boolean): string[] {
  const tokens = node.items.map(item => actionToken(item, focus, colors))
  if (tokens.length === 0) return []
  if (vertical) return tokens.map(token => fit(`${tokenLead(' ', token.focused, focus)}${token.value}`, width))
  const widths = tokens.map(token => visibleWidth(token.plain))
  const shown = actionShownCount(widths, width)
  const folded = shown < tokens.length ? `   ${colors.muted(`+${String(tokens.length - shown)}`)}` : ''
  return [fit(`${tokens.slice(0, shown).map((token, index) => `${tokenLead(index === 0 ? ' ' : '   ', token.focused, focus)}${token.value}`).join('')}${folded}`, width)]
}

/** One fragment of the hint row: the keys, and the word for what they do. */
export interface HintPart {
  readonly keys: string
  readonly label?: string
}

/** 0-based column span (`[startCol, endCol)`) of one rendered hint fragment. */
export interface HintSpan {
  readonly index: number
  readonly startCol: number
  readonly endCol: number
}

const HINT_SEPARATOR = ' · '
const HINT_SEPARATOR_WIDTH = visibleWidth(HINT_SEPARATOR)

/**
 * Measure the exact 0-based `[startCol, endCol)` column spans of every fragment rendered by {@link renderHintRow}.
 */
export function measureHintSpans(parts: readonly HintPart[], indent = 2): readonly HintSpan[] {
  const spans: HintSpan[] = []
  let col = Math.max(0, indent)
  for (let index = 0; index < parts.length; index += 1) {
    if (index > 0) col += HINT_SEPARATOR_WIDTH
    const part = parts[index]!
    const partWidth = visibleWidth(part.keys) + (part.label === undefined ? 0 : 1 + visibleWidth(part.label))
    spans.push({ index, startCol: col, endCol: col + partWidth })
    col += partWidth
  }
  return spans
}

/**
 * The hint row (spec §3.2): indented two columns (none inside a panel, whose gutter already indents it), each fragment `Keys label` with the key in text color and its label
 * muted, joined by a muted ` · `, so the eye lands on the key.
 */
export function renderHintRow(parts: readonly HintPart[], colors: MayflySemanticColors, indent = 2): string {
  const fragments = parts.map(part => `${colors.text(part.keys)}${part.label === undefined ? '' : ` ${colors.textMuted(part.label)}`}`)
  return `${colors.textMuted(' '.repeat(indent))}${fragments.join(colors.textMuted(HINT_SEPARATOR))}`
}

/**
 * The muted row a bottom lane paints in place of the `hidden` rows it cut.
 * @param hidden - number of rows the lane could not show.
 * @param translate - translator for the owning surface.
 * @returns the localized overflow row.
 */
export function renderOverflowRow(hidden: number, translate: MayflyTranslate): string {
  // The full English string is the catalog key, so it stays a literal for
  // `locale-catalog.spec.ts`'s dead-key scan instead of a template.
  return translate('  … +{count} more rows', { count: hidden })
}

/** Compact non-negative duration from milliseconds: `45s`, `2m 10s` past a minute, `1h 5m` past an hour. */
function formatElapsedMs(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${String(seconds)}s`
  if (seconds < 3600) return `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`
  return `${String(Math.floor(seconds / 3600))}h ${String(Math.floor((seconds % 3600) / 60))}m`
}

/**
 * One loader row: the variant's glyph cell, the message in text color, and the elapsed time muted. The cell moves with
 * the clock `frame` (frozen under reduced motion); without a message the row is the bare glyph.
 */
export function renderLoader(node: LoaderNode, width: number, colors: MayflySemanticColors, frame = 0, glyphs: MayflyGlyphMode = 'unicode', reducedMotion = false): string[] {
  const cell = loaderCell(node.variant ?? 'gap', frame, { colors, glyphs, reducedMotion })
  const message = node.message === undefined || node.message === '' ? '' : ` ${colors.text(node.message)}`
  const elapsed = node.elapsedMs === undefined ? '' : ` ${colors.textMuted(formatElapsedMs(node.elapsedMs))}`
  return [fit(`${cell}${message}${elapsed}`, width)]
}

export function renderEmpty(node: EmptyNode, width: number, colors: MayflySemanticColors): string[] {
  const available = safeWidth(width)
  const rows = wrapTextWithAnsi(colors.muted(node.title), available)
  if (node.description !== undefined) rows.push(...wrapTextWithAnsi(colors.muted(node.description), available))
  return rows
}

/**
 * A determinate bar. `style: 'rule'` is the heading rule (`━` done, `─` left), `cells` the `▰▱` cells with an optional
 * label, `n/N`, and percentage; a bar that names neither a style nor a width keeps the full-row block bar. `shown` is
 * the value to draw, which a transition moves between publishes.
 */
export function renderProgress(node: ProgressNode, width: number, colors: MayflySemanticColors, shown: number = node.value): string[] {
  const available = safeWidth(width)
  const ratio = Math.max(0, Math.min(1, shown / node.max))
  const tone = (text: string): string => paintTone(node.tone ?? 'primary', text, colors)
  if (node.style === 'rule') {
    const cells = Math.min(node.width ?? RULE_CELLS, available)
    const done = Math.round(ratio * cells)
    return [`${tone('━'.repeat(done))}${colors.muted('─'.repeat(cells - done))}`]
  }
  const percent = node.showPercent === true ? ` ${String(Math.round(ratio * 100))}%` : ''
  if (node.style === 'cells' || node.width !== undefined) {
    const label = node.label === undefined ? '' : `${node.label} `
    const count = node.showCount === false ? '' : ` ${String(Math.round(shown))}/${String(node.max)}`
    const furniture = visibleWidth(label) + visibleWidth(count) + visibleWidth(percent)
    const cells = Math.max(1, Math.min(node.width ?? CELLS, available - furniture))
    const done = Math.round(ratio * cells)
    return [fit(`${label.length === 0 ? '' : colors.text(label)}${tone('▰'.repeat(done))}${colors.muted('▱'.repeat(cells - done))}${count === '' ? '' : colors.text(count)}${percent === '' ? '' : colors.text(percent)}`, available)]
  }
  const counter = `${String(Math.round(shown))}/${String(node.max)}`
  const counterWidth = visibleWidth(counter)
  const showCounter = node.showCount !== false && available >= counterWidth + 2
  const label = node.label === undefined ? '' : `${node.label} `
  const showLabel = label.length > 0 && available >= visibleWidth(label) + counterWidth + 4
  const furniture = (showLabel ? visibleWidth(label) : 0) + (showCounter ? counterWidth + 1 : 0) + visibleWidth(percent)
  const cells = Math.max(1, available - furniture)
  const eighths = Math.round(ratio * cells * 8)
  const bar = Array.from({ length: cells }, (_, index) => {
    const remaining = eighths - index * 8
    return remaining >= 8 ? '█' : remaining <= 0 ? '░' : PARTIAL_BLOCKS[remaining]!
  }).join('')
  return [fit(`${showLabel ? colors.text(label) : ''}${tone(bar)}${showCounter ? ` ${colors.textMuted(counter)}` : ''}${percent === '' ? '' : colors.textMuted(percent)}`, available)]
}

/** `──── Label ────`: the label between two rules that share what it leaves, the left one the shorter by a cell when they cannot be equal. */
function centeredRule(label: string, available: number): string {
  const room = available - visibleWidth(label) - 2
  const left = Math.max(2, Math.floor(room / 2))
  const right = Math.max(2, room - left)
  return `${'─'.repeat(left)} ${label} ${'─'.repeat(right)}`
}

/** A rule across the row, or `── Label ───` with at least two dashes after the label (`center`: `──── Label ────`, the label in the middle); the quiet border color unless it names a tone. */
export function renderDivider(label: string | undefined, width: number, colors: MayflySemanticColors, align: 'start' | 'center' = 'start', inset = 0, tone?: MayflyTone): string[] {
  const available = Math.max(1, safeWidth(width) - inset)
  const rule = label === undefined ? '─'.repeat(available) : align === 'center' ? centeredRule(label, available) : `── ${label} ${'─'.repeat(Math.max(2, available - visibleWidth(label) - 4))}`
  return [fit(tone === undefined ? colors.border(rule) : paintTone(tone, rule, colors), available)]
}
