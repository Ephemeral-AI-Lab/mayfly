/**
 * Rich-text rows that carry a motion channel: a span that shimmers its letters or is one animated loader cell. A row
 * has at most one channel (the validator enforces it), so an animated rich-text node is the one row a clock tick repaints.
 *
 * @module @ephemeral-ai/mayfly/core/ui-motion-text
 */

import type { MayflyInlineSpan } from '@ephemeral-ai/mayfly-ui'
import type { MayflyGlyphMode } from './glyphs.ts'
import { sanitizePluginText } from './plugin-view.ts'
import type { MayflySemanticColors } from './types.ts'
import { loaderCell, shimmerText } from './ui-loader-animation.ts'
import { paintSpan } from './ui-paint.ts'
import { OVERFLOW_ELLIPSIS, sliceByColumn, truncateMiddle, visibleWidth } from './width.ts'

/** Whether any span of a rich-text node moves. */
export function hasMotion(spans: readonly MayflyInlineSpan[]): boolean {
  return spans.some(span => span.motion !== undefined)
}

/** The fewest cells an elastic span keeps on a narrow row: any less says nothing. */
const ELASTIC_MIN_CELLS = 3

const ELASTIC_SEPARATOR = /^\s*[·•—–:/-]\s*$/u

function isElasticSpan(span: MayflyInlineSpan): boolean {
  return span.elastic !== undefined && span.elastic !== false
}

function spanWidth(span: MayflyInlineSpan): number {
  return span.motion === 'loader' ? 1 : visibleWidth(span.text)
}

/** Group elastic spans into atomic drop units: `(`…`)` stays together, and a leading separator joins its following span. */
function elasticUnits(spans: readonly MayflyInlineSpan[]): number[][] {
  const units: number[][] = []
  let index = 0
  while (index < spans.length) {
    if (!isElasticSpan(spans[index]!)) { index += 1; continue }
    const unit: number[] = []
    if (ELASTIC_SEPARATOR.test(spans[index]!.text) && index + 1 < spans.length && isElasticSpan(spans[index + 1]!)) {
      unit.push(index)
      index += 1
    }
    if (spans[index]!.text === '(' && index + 2 < spans.length && isElasticSpan(spans[index + 1]!) && isElasticSpan(spans[index + 2]!) && spans[index + 2]!.text === ')') {
      unit.push(index, index + 1, index + 2)
      index += 3
    } else {
      unit.push(index)
      index += 1
    }
    units.push(unit)
  }
  return units
}

function shortenElastic(span: MayflyInlineSpan, maxCells: number): string {
  return span.elastic === 'middle' || span.elastic === 'start'
    ? truncateMiddle(span.text, maxCells, span.elastic)
    : `${sliceByColumn(span.text, 0, Math.max(1, maxCells - 1))}${OVERFLOW_ELLIPSIS}`
}

/**
 * The spans of a one-row line, fitted to its row: one wider than the row takes from its elastic spans first, so what follows
 * them is not clipped. The widest shortens behind an ellipsis (`true`/`'end'` at the end, `'middle'` in the middle,
 * `'start'` at the start); when that would keep too little, secondary/later elastic units drop from right to left before
 * giving up the primary elastic unit. A lone bare subject followed by ` · ` is clamped rather than dropped so group items
 * never lose their label to a wide outcome.
 * @param spans - the line's spans.
 * @param width - the cells the row gives them.
 * @returns the spans to paint, the same array when nothing has to give.
 */
export function fitSpans(spans: readonly MayflyInlineSpan[], width: number): readonly MayflyInlineSpan[] {
  const units = elasticUnits(spans)
  if (units.length === 0) return spans
  const dropped = new Set<number>()
  let keptUnits = units.length
  for (;;) {
    let total = 0
    for (let index = 0; index < spans.length; index += 1) {
      if (!dropped.has(index)) total += spanWidth(spans[index]!)
    }
    const over = total - width
    if (over <= 0) return dropped.size === 0 ? spans : spans.filter((_, index) => !dropped.has(index))
    const activeUnit = units[keptUnits - 1]!
    let widestIndex = activeUnit[0]!
    let widestWidth = spanWidth(spans[widestIndex]!)
    for (let u = 1; u < activeUnit.length; u += 1) {
      const idx = activeUnit[u]!
      const w = spanWidth(spans[idx]!)
      if (w > widestWidth) {
        widestWidth = w
        widestIndex = idx
      }
    }
    const room = widestWidth - over - 1
    if (room >= ELASTIC_MIN_CELLS) {
      const shortened = shortenElastic(spans[widestIndex]!, room + 1)
      return spans.flatMap((span, index) => dropped.has(index) ? [] : [index === widestIndex ? { ...span, text: shortened } : span])
    }
    if (keptUnits === 1 && activeUnit.length === 1) {
      const nextKept = spans.find((_, index) => index > widestIndex && !dropped.has(index))
      if (nextKept !== undefined && nextKept.text.startsWith(' · ')) {
        const keepCells = Math.min(widestWidth, Math.max(ELASTIC_MIN_CELLS + 1, Math.floor(width * 0.4)))
        const keptText = keepCells < widestWidth ? shortenElastic(spans[widestIndex]!, keepCells) : spans[widestIndex]!.text
        return spans.flatMap((span, index) => dropped.has(index) ? [] : [index === widestIndex ? { ...span, text: keptText } : span])
      }
    }
    keptUnits -= 1
    for (const index of activeUnit) dropped.add(index)
    if (keptUnits === 0) return spans.filter((_, index) => !dropped.has(index))
  }
}

/** How the motion spans of a row are painted. */
interface MotionSpanOptions {
  readonly glyphs?: MayflyGlyphMode | undefined
  readonly reducedMotion?: boolean | undefined
}

/**
 * One painted line: ordinary spans as the rich-text painter writes them, a `shimmer` span as its sweeping window over
 * muted letters, and a `loader` span as its cell at the clock `frame`.
 */
export function paintMotionSpans(spans: readonly MayflyInlineSpan[], colors: MayflySemanticColors, frame: number, options: MotionSpanOptions = {}): string {
  return spans.map(span => {
    if (span.motion === 'shimmer') return shimmerText(sanitizePluginText(span.text), frame, colors, options.reducedMotion === true)
    if (span.motion === 'loader') return loaderCell(span.variant ?? 'gap', frame, { colors, glyphs: options.glyphs, reducedMotion: options.reducedMotion })
    return paintSpan(span, colors)
  }).join('')
}
