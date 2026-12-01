/**
 * The tab painters (spec 4.5): the horizontal strip with its heavy underline and its narrow folds, the wizard's step
 * marks, and the vertical rail with group headings, a cursor arrow, and right-aligned counts. They own presentation and
 * width degradation only; focus, keys, and events stay in `ui-compiler.ts`. A rail keeps each item's rows in the
 * surface's row cache, so a cursor move repaints the two items whose look changed.
 *
 * @module @ephemeral-ai/mayfly/core/ui-tabs-paint
 */

import type { MayflyTabItem, MayflyTabsNode } from '@ephemeral-ai/mayfly-ui'
import type { PointerRect } from './mouse.ts'
import type { MayflySemanticColors } from './types.ts'
import { UiRowCache } from './ui-row-cache.ts'
import type { MayflyWorkCounters } from './ui-work-counters.ts'
import { OVERFLOW_ELLIPSIS, sliceByColumn, truncateMiddle, visibleWidth } from './width.ts'

/** What the painter needs to know about focus: whether the surface holds it, which item is current, and the cursor mark. */
export interface TabsFocus {
  readonly key: string
  readonly focused: boolean
  readonly marker: string
}

/** The row cache and counters a rail paints through; a strip is two rows and keeps no cache. */
export interface TabsPaintOptions {
  readonly cache?: UiRowCache
  readonly counters?: MayflyWorkCounters | undefined
}

/** Gap between two tabs of a strip. */
const TAB_GAP = 3
const WIZARD_SEPARATOR_WIDTH = 5

/** Whether a tabs node is drawn as a vertical rail. */
export function isRail(node: Pick<MayflyTabsNode, 'mode' | 'orientation'>): boolean {
  return node.orientation === 'vertical' && node.mode !== 'wizard'
}

const strong = (text: string): string => `\x1b[1m${text}\x1b[22m`
/** A selected tab is the status row's inverse mode chip: the theme color becomes the cell background. */
const selectedChip = (text: string, colors: MayflySemanticColors): string => `\x1b[1m\x1b[7m${colors.primary(` ${text} `)}\x1b[27m\x1b[22m`
const safeWidth = (width: number): number => Math.max(1, Number.isFinite(width) ? Math.floor(width) : 1)
const fit = (value: string, width: number): string => visibleWidth(value) <= width ? value : sliceByColumn(value, 0, width, true)

/** The count or attention mark after a label: `!` replaces a count. */
function badgeOf(item: MayflyTabItem): string {
  return item.attention === true ? '!' : item.count === undefined ? '' : String(item.count)
}

/** Plain token widths for a horizontal strip or wizard, shared by {@link paintTabs} and {@link hitTabAt}. */
function stripPlainTokens(node: MayflyTabsNode, activeIndex: number, completed: readonly string[]): readonly { readonly item: MayflyTabItem, readonly plain: string, readonly width: number }[] {
  return node.items.map((item, index) => {
    const active = index === activeIndex
    const badge = badgeOf(item)
    if (node.mode === 'wizard') {
      const done = !active && completed.includes(item.id)
      const passed = !active && !done && index < activeIndex
      const plain = `${done ? '✓' : active ? '●' : passed ? '–' : '○'} ${item.label}`
      return { item, plain, width: visibleWidth(plain) }
    }
    const core = `${item.label}${badge === '' ? '' : ` ${badge}`}`
    const plain = active ? ` ${core} ` : core
    return { item, plain, width: visibleWidth(plain) }
  })
}

function paintStrip(node: MayflyTabsNode, width: number, focus: TabsFocus, colors: MayflySemanticColors, completed: readonly string[]): string[] {
  const focused = focus.focused && focus.key !== ''
  const activeIndex = Math.max(0, node.items.findIndex(item => item.id === node.activeId))
  const plainTokens = stripPlainTokens(node, activeIndex, completed)
  const tokens = plainTokens.map(({ item, plain }, index) => {
    const active = index === activeIndex
    const badge = badgeOf(item)
    if (node.mode === 'wizard') {
      const done = !active && completed.includes(item.id)
      // A step before the current one with no answer was passed over: `–` in muted, so the strip shows what is missing.
      const text = done ? `${colors.success('✓')} ${colors.text(item.label)}`
        : active ? `${colors.primary('●')} ${strong(colors.primary(item.label))}` : colors.muted(plain)
      return { plain, text }
    }
    // A selected tab is a mode chip even when the strip is not focused; the underline is gone.
    if (active) return { plain, text: selectedChip(plain.slice(1, -1), colors) }
    const mark = badge === '' ? '' : ` ${item.attention === true ? strong(colors.warning(badge)) : colors.muted(badge)}`
    return { plain, text: `${colors.muted(item.label)}${mark}` }
  })
  const wizard = node.mode === 'wizard'
  const separator = wizard ? colors.muted('  ›  ') : ' '.repeat(TAB_GAP)
  const separatorWidth = wizard ? WIZARD_SEPARATOR_WIDTH : TAB_GAP
  const total = plainTokens.reduce((sum, token) => sum + token.width, 0) + separatorWidth * Math.max(0, plainTokens.length - 1)
  const progress = wizard ? wizardProgress(node, activeIndex) : ''
  if (total > width) return [paintFolded(tokens, activeIndex, width, colors, focused ? focus.marker : '', progress)]
  const offset = plainTokens.slice(0, activeIndex).reduce((sum, token) => sum + token.width + separatorWidth, 0)
  const rule = '━'.repeat(plainTokens[activeIndex]?.width ?? 0)
  // The strip's rule is bold while it has focus; the wizard's is not.
  const underline = `${' '.repeat(offset)}${focused ? (wizard ? colors.primary(rule) : strong(colors.primary(rule))) : colors.muted(rule)}${focused ? focus.marker : ''}`
  const line = tokens.map(token => token.text).join(separator)
  // The `n/m` of the questions sits at the right edge when the strip leaves room for it.
  const gap = width - total - visibleWidth(progress)
  const row = gap >= 2 && progress !== '' ? `${line}${' '.repeat(gap)}${colors.muted(progress)}` : line
  // Normal tabs are one row of mode chips; the wizard keeps its step rule.
  return wizard ? [row, fit(underline, width)] : [row]
}

/** `2/3`: the current step over the steps that ask something; the review page, which asks nothing, has none. */
function wizardProgress(node: MayflyTabsNode, activeIndex: number): string {
  if (node.items[activeIndex]?.review === true) return ''
  const total = node.items.filter(item => item.review !== true).length
  return total < 2 ? '' : `${String(activeIndex + 1)}/${String(total)}`
}

/**
 * A strip that does not fit folds around the active tab: `‹ active next +N ›`, then `‹ active +N ›`, then the same row
 * cut to the width. The cursor mark rides at the end when the row leaves a column for it.
 */
function paintFolded(tokens: readonly { readonly text: string, readonly plain: string }[], activeIndex: number, width: number, colors: MayflySemanticColors, marker: string, progress = ''): string {
  /* A wizard folds to its current step and where it stands (`‹ Region · 2/3 ›`), which is all a narrow strip can say. */
  if (progress !== '') {
    const wizardFold = `${colors.muted('‹ ')}${tokens[activeIndex]!.text}${colors.muted(` · ${progress} ›`)}`
    if (visibleWidth(wizardFold) <= width) return marker !== '' && visibleWidth(wizardFold) < width ? `${wizardFold}${marker}` : wizardFold
  }
  const fold = (shown: readonly { readonly text: string }[]): string => {
    const rest = tokens.length - shown.length
    return `${colors.muted('‹ ')}${shown.map(token => token.text).join('  ')}${colors.muted(rest > 0 ? `  +${String(rest)} ›` : ' ›')}`
  }
  const active = tokens[activeIndex]!
  const next = tokens[activeIndex + 1]
  const both = fold(next === undefined ? [active] : [active, next])
  const row = visibleWidth(both) <= width || next === undefined ? both : fold([active])
  const clipped = fit(row, width)
  return marker !== '' && visibleWidth(clipped) < width ? `${clipped}${marker}` : clipped
}

/** One rail item: its heading when it opens a group, then its row. */
function paintRailItem(item: MayflyTabItem, heading: boolean, state: { readonly active: boolean, readonly focused: boolean, readonly marker: string }, width: number, colors: MayflySemanticColors): string[] {
  const rows: string[] = []
  if (heading) rows.push(fit(colors.muted(` ${item.group!.toUpperCase()}`), width))
  const badge = badgeOf(item)
  const right = badge === '' ? '' : item.attention === true ? strong(colors.warning(badge)) : colors.muted(badge)
  const rightWidth = visibleWidth(right)
  // The arrow and its space, the column before the count (the cursor's), and one more of air when a count follows.
  const room = Math.max(1, width - rightWidth - (rightWidth === 0 ? 3 : 4))
  const label = item.clip === 'start' ? truncateMiddle(item.label, room, 'start')
    : visibleWidth(item.label) <= room ? item.label : `${sliceByColumn(item.label, 0, room - 1, true)}${OVERFLOW_ELLIPSIS}`
  const arrow = state.active ? strong(state.focused ? colors.primary('→') : colors.muted('→')) : ' '
  const text = state.active ? strong(state.focused ? colors.primary(label) : colors.text(label)) : item.disabled === true ? colors.muted(label) : colors.text(label)
  const left = `${arrow} ${text}`
  // The gap column before the count is where the hardware cursor sits while the rail has focus.
  const gap = Math.max(0, width - rightWidth - 1 - visibleWidth(left))
  const mark = state.active && state.focused ? state.marker : ' '
  rows.push(fit(`${left}${' '.repeat(gap)}${mark}${right}`, width))
  return rows
}

function paintRail(node: MayflyTabsNode, width: number, focus: TabsFocus, colors: MayflySemanticColors, options: TabsPaintOptions): string[] {
  const cache = options.cache ?? new UiRowCache()
  const rows: string[] = []
  let group: string | undefined
  for (const item of node.items) {
    const heading = item.group !== undefined && item.group !== group
    if (heading) group = item.group
    const state = { active: item.id === node.activeId, focused: focus.focused && focus.key !== '', marker: focus.marker }
    const key = `${String(width)}\0${state.active ? 'a' : 'i'}${state.active && state.focused ? `f${state.marker}` : ''}${heading ? 'h' : ''}`
    rows.push(...cache.readLines(colors, item, key, () => paintRailItem(item, heading, state, width, colors), options.counters))
  }
  return rows
}

/**
 * Paints a tabs node at a width: the rail when the node is vertical (the caller decides, with {@link isRail}, whether the
 * viewport is wide enough), else the strip or wizard.
 * @param node - the node to paint; a vertical `orientation` paints the rail.
 * @param width - the columns available.
 * @param focus - whether the surface has focus and which item holds it.
 * @param colors - the semantic palette.
 * @param completed - the wizard steps already left behind.
 * @param options - the row cache and counters a rail paints through.
 * @returns the painted rows.
 */
export function paintTabs(node: MayflyTabsNode, width: number, focus: TabsFocus, colors: MayflySemanticColors, completed: readonly string[] = [], options: TabsPaintOptions = {}): string[] {
  const available = safeWidth(width)
  return isRail(node) ? paintRail(node, available, focus, colors, options) : paintStrip(node, available, focus, colors, completed)
}

/** Semantic hit target inside a painted `tabs` node, carrying its exact control-local hover rect. */
export type TabHit =
  | { readonly kind: 'tab', readonly id: string, readonly rect: PointerRect }
  | { readonly kind: 'step', readonly delta: -1 | 1, readonly rect: PointerRect }

/**
 * Hit-test a painted `tabs` node (horizontal strip, wizard strip, narrow folded strip, or vertical rail)
 * in 0-based local coordinates, sharing exact width and fold math with {@link paintTabs}.
 */
export function hitTabAt(
  node: MayflyTabsNode,
  width: number,
  _focus: TabsFocus,
  completed: readonly string[],
  _options: TabsPaintOptions | undefined,
  localX: number,
  localY: number,
): TabHit | undefined {
  if (node.items.length === 0 || !Number.isFinite(localX) || !Number.isFinite(localY)) return undefined
  const available = safeWidth(width)
  const col = Math.floor(localX)
  const row = Math.floor(localY)
  if (col < 0 || col >= available || row < 0) return undefined
  if (isRail(node)) {
    let currentRow = 0
    let group: string | undefined
    for (const item of node.items) {
      if (item.group !== undefined && item.group !== group) {
        group = item.group
        if (row === currentRow) return undefined
        currentRow += 1
      }
      if (row === currentRow) {
        if (item.disabled === true) return undefined
        const rect: PointerRect = available > 2
          ? { x: 1, y: currentRow, width: available - 2, height: 1 }
          : { x: 0, y: currentRow, width: available, height: 1 }
        return { kind: 'tab', id: item.id, rect }
      }
      currentRow += 1
    }
    return undefined
  }
  if (row !== 0) return undefined
  const activeIndex = Math.max(0, node.items.findIndex(item => item.id === node.activeId))
  const tokens = stripPlainTokens(node, activeIndex, completed)
  const wizard = node.mode === 'wizard'
  const separatorWidth = wizard ? WIZARD_SEPARATOR_WIDTH : TAB_GAP
  const total = tokens.reduce((sum, token) => sum + token.width, 0) + separatorWidth * Math.max(0, tokens.length - 1)
  if (total <= available) {
    let x = 0
    for (const token of tokens) {
      if (col >= x && col < x + token.width) {
        if (token.item.disabled === true) return undefined
        return { kind: 'tab', id: token.item.id, rect: { x, y: 0, width: Math.max(1, Math.min(available, x + token.width) - x), height: 1 } }
      }
      x += token.width + separatorWidth
    }
    return undefined
  }
  // Folded strip (`paintFolded`): `‹ ... ›`
  const progress = wizard ? wizardProgress(node, activeIndex) : ''
  const active = tokens[activeIndex]!
  if (progress !== '') {
    const suffixWidth = visibleWidth(` · ${progress} ›`)
    const wizardFoldWidth = 2 + active.width + suffixWidth
    if (wizardFoldWidth <= available) {
      if (col < 2) return { kind: 'step', delta: -1, rect: { x: 0, y: 0, width: 1, height: 1 } }
      if (col < 2 + active.width) {
        if (active.item.disabled === true) return undefined
        return { kind: 'tab', id: active.item.id, rect: { x: 2, y: 0, width: Math.max(1, Math.min(available, 2 + active.width) - 2), height: 1 } }
      }
      if (col >= wizardFoldWidth - 2 && col < wizardFoldWidth) {
        return { kind: 'step', delta: 1, rect: { x: wizardFoldWidth - 1, y: 0, width: 1, height: 1 } }
      }
      return undefined
    }
  }
  const next = tokens[activeIndex + 1]
  const foldWidth = (shown: readonly (typeof tokens)[number][]): number => {
    const rest = tokens.length - shown.length
    const suffix = rest > 0 ? `  +${String(rest)} ›` : ' ›'
    return 2 + shown.reduce((sum, token) => sum + token.width, 0) + Math.max(0, shown.length - 1) * 2 + visibleWidth(suffix)
  }
  const both = next === undefined ? [active] : [active, next]
  const shown = foldWidth(both) <= available || next === undefined ? both : [active]
  if (col < 2) return { kind: 'step', delta: -1, rect: { x: 0, y: 0, width: 1, height: 1 } }
  let x = 2
  for (let index = 0; index < shown.length; index += 1) {
    const token = shown[index]!
    const end = Math.min(available, x + token.width)
    if (col >= x && col < end) {
      if (token.item.disabled === true) return undefined
      return { kind: 'tab', id: token.item.id, rect: { x, y: 0, width: Math.max(1, end - x), height: 1 } }
    }
    x += token.width
    if (index < shown.length - 1) x += 2
  }
  const rest = tokens.length - shown.length
  const suffixStart = rest > 0 ? x + 2 : x
  const suffixEnd = Math.min(available, x + visibleWidth(rest > 0 ? `  +${String(rest)} ›` : ' ›'))
  if (col >= suffixStart && col < suffixEnd) {
    const rectX = rest > 0 ? suffixStart : Math.min(available - 1, suffixStart + 1)
    return { kind: 'step', delta: 1, rect: { x: rectX, y: 0, width: Math.max(1, suffixEnd - rectX), height: 1 } }
  }
  return undefined
}
