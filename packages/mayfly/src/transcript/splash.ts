/**
 * The launch screen's layout: the mark, the wordmark and slogan, and the recent
 * sessions of this directory, centered, from PR 22's sketch
 * (`docs/design/prototypes/splash-preview.mjs`). It paints into the transcript
 * prelude while no session exists and the `startup` setting asks for it; the
 * real editor and status row stay docked below, so the screen draws neither.
 * One column at every width, in tiers:
 *
 * - wide (at least {@link SPLASH_WIDE_WIDTH} columns and rows to spare): the mark at double size;
 * - medium (at least {@link SPLASH_ROW_PROJECT_WIDTH} list columns): the session rows carry their project;
 * - narrow (from {@link SPLASH_MIN_WIDTH}): title and age only;
 * - tiny (below it, or ASCII glyphs): the wordmark and slogan alone, with no mark and no list.
 *
 * Rows go before columns: a short screen drops the list, then the slogan, then
 * the mark, and the layout never exceeds the rows it is given. The layout is
 * pure: the caller measures and styles through {@link SplashDeps}.
 *
 * @module @ephemeral-ai/mayfly/transcript/splash
 */

import { FLY_IN_TOTAL_MS, markColumns, scaleRows, stageRows } from '../core/quad-mark.ts'
import type { PointerRect } from '../core/mouse.ts'
import type { MayflyColorFn, MayflySemanticColors } from '../core/types.ts'
import { MARK_BEAT, MARK_ROWS } from './banner-art.ts'

/** Below this width the splash is the wordmark and slogan alone. */
export const SPLASH_MIN_WIDTH = 40

/** From this content width (a 100-column terminal less its gutters and scrollbar), and with the rows for it, the mark is drawn at double size. */
export const SPLASH_WIDE_WIDTH = 96

/** From this list width a session row also shows its project. */
export const SPLASH_ROW_PROJECT_WIDTH = 56

/** The widest the session list grows; wider screens center it. */
export const SPLASH_LIST_MAX = 64

/** Sessions listed at most. */
export const SPLASH_RECENT_MAX = 4

/** The rows the double-size mark needs: the mark (8), the wordmark and slogan, and a full list. */
const WIDE_ROWS = 22

/** Columns of the age cell in a session row. */
const AGE_WIDTH = 9
/** Columns of the project cell, when shown. */
const PROJECT_WIDTH = 14

/** One recent session, already worded for the reader. */
export interface SplashSession {
  /** The stored session's id, which `Enter` resumes. */
  readonly id: string
  readonly title: string
  /** The project name (the directory's last segment). */
  readonly project: string
  /** The relative age, or `running`. */
  readonly age: string
  /** A live Agent runs it. */
  readonly live: boolean
}

/** The splash's words, translated by the caller. */
export interface SplashLabels {
  readonly slogan: string
  readonly recent: string
  /** The hint on the heading's right: how to reach the rest. */
  readonly more: string
  /** The same place while the list holds the keyboard: what its keys do. */
  readonly moreFocused: string
  readonly empty: string
  readonly emptyHint: string
}

/** The splash's rendered facts. */
export interface SplashContent {
  readonly version: string
  readonly labels: SplashLabels
  /** `undefined` until the catalog has been read: the list is left out rather than flashing "No sessions". */
  readonly recent: readonly SplashSession[] | undefined
  /** The row the list's cursor is on while `↑` browses it; `undefined` while the prompt holds the keyboard. */
  readonly focus?: number | undefined
}

/** The theme and measuring primitives the layout needs. */
export interface SplashDeps {
  readonly colors: MayflySemanticColors
  readonly strong: (text: string) => string
  readonly truncate: (text: string, width: number) => string
  readonly visibleWidth: (text: string) => number
  /** ASCII glyph mode: the mark and the status dot are left out. */
  readonly ascii?: boolean
}

const center = (deps: SplashDeps, text: string, width: number): string =>
  ' '.repeat(Math.max(0, Math.floor((width - deps.visibleWidth(text)) / 2))) + text

const pad = (deps: SplashDeps, text: string, width: number): string =>
  text + ' '.repeat(Math.max(0, width - deps.visibleWidth(text)))

function versionLabel(version: string): string {
  return /^\d/u.test(version) ? `v${version}` : version
}

/** Left and right text on one row of `width` cells; when both do not fit, the right text is dropped. */
function split(deps: SplashDeps, left: string, right: string, width: number): string {
  const gap = width - deps.visibleWidth(left) - deps.visibleWidth(right)
  return gap < 2 ? deps.truncate(left, width) : left + ' '.repeat(gap) + right
}

/** One session row: pointer column, status dot, title, project when it fits, age. */
function sessionRow(deps: SplashDeps, session: SplashSession, width: number, selected: boolean): string {
  const { colors } = deps
  const withProject = width >= SPLASH_ROW_PROJECT_WIDTH
  const projectWidth = withProject ? PROJECT_WIDTH : 0
  const dot = deps.ascii === true ? (session.live ? '*' : '-') : (session.live ? '●' : '○')
  const titleWidth = Math.max(1, width - 4 - projectWidth - AGE_WIDTH)
  const text = deps.truncate(session.title, titleWidth)
  const title = pad(deps, selected ? deps.strong(colors.textStrong(text)) : colors.text(text), titleWidth)
  const project = withProject ? pad(deps, colors.textMuted(deps.truncate(session.project, projectWidth - 1)), projectWidth) : ''
  const age = ' '.repeat(Math.max(0, AGE_WIDTH - deps.visibleWidth(session.age))) + (session.live ? colors.success : colors.textMuted)(session.age)
  const marker = selected ? colors.accent(deps.ascii === true ? '>' : '›') : ' '
  const row = `${marker} ${(session.live ? colors.success : colors.textMuted)(dot)} ${title}${project}${age}`
  return selected ? colors.selectedBg(pad(deps, row, width)) : row
}

/** The list block: heading, rows (or the empty notice), and a blank row after it. */
function listBlock(deps: SplashDeps, content: SplashContent, width: number, rowsAvailable: number): string[] {
  const { colors } = deps
  const recent = content.recent
  if (recent === undefined) return []
  if (recent.length === 0) {
    const lines = [colors.muted(deps.truncate(content.labels.empty, width)), colors.textMuted(deps.truncate(content.labels.emptyHint, width))]
    return lines.slice(0, Math.max(0, rowsAvailable))
  }
  const focused = content.focus !== undefined
  const heading = split(deps, colors.muted(content.labels.recent), colors.textMuted(focused ? content.labels.moreFocused : content.labels.more), width)
  const room = Math.min(recent.length, SPLASH_RECENT_MAX, rowsAvailable - 1)
  if (room <= 0) return []
  return [heading, ...recent.slice(0, room).map((session, index) => sessionRow(deps, session, width, content.focus === index))]
}

/** Pure geometry shared by rendering and pointer hit-testing so row math never drifts. */
interface SplashLayout {
  readonly listWidth: number
  readonly leadCols: number
  readonly withMark: boolean
  readonly withList: boolean
  readonly scale: 1 | 2
  readonly budget: number
  readonly room: number
  readonly top: number
  readonly recentStartRow: number | undefined
  readonly recentCount: number
}

function splashLayout(
  ascii: boolean,
  recent: readonly SplashSession[] | undefined,
  width: number,
  rows: number,
): SplashLayout | undefined {
  if (width <= 0 || rows <= 0) return undefined
  const listWidth = Math.min(width - 4, SPLASH_LIST_MAX)
  const withMark = !ascii && width >= SPLASH_MIN_WIDTH
  const withList = width >= SPLASH_MIN_WIDTH && listWidth >= 20
  const scale: 1 | 2 = withMark && width >= SPLASH_WIDE_WIDTH && rows >= WIDE_ROWS ? 2 : 1
  const stageLength = withMark ? Math.ceil((MARK_ROWS.length * scale) / 2) : 0
  const headerLength = stageLength + (stageLength === 0 ? 0 : 1) + 2
  const budget = Math.max(1, rows)
  const room = budget - headerLength - 1
  const leadCols = Math.max(0, Math.floor((width - listWidth) / 2))
  let listLength = 0
  let recentCount = 0
  if (withList && recent !== undefined) {
    if (recent.length === 0) {
      listLength = Math.min(2, Math.max(0, room))
    } else {
      const shown = Math.min(recent.length, SPLASH_RECENT_MAX, room - 1)
      if (shown > 0) {
        recentCount = shown
        listLength = 1 + shown
      }
    }
  }
  const bodyLength = headerLength + (listLength > 0 ? 1 + listLength : 0)
  const headerWithoutSlogan = headerLength - 1
  const outLength = bodyLength <= budget ? bodyLength : headerWithoutSlogan <= budget ? headerWithoutSlogan : 1
  const top = Math.max(0, Math.floor((budget - outLength) / 2))
  const recentStartRow = recentCount > 0 ? top + headerLength + 2 : undefined
  return { listWidth, leadCols, withMark, withList, scale, budget, room, top, recentStartRow, recentCount }
}

/** One hit recent-session row inside a splash layout: its index and splash-local 0-based rectangle. */
export interface SplashRecentHit {
  readonly index: number
  readonly rect: PointerRect
}

/**
 * Resolve which recent session row (`0..N-1`) and splash-local rectangle, if any,
 * sit at `localY` (and optional `localX`) inside a splash composed for `(width, rows)`.
 * @param deps - glyph mode (`ascii`).
 * @param content - splash content carrying the `recent` session list.
 * @param width - the splash content width in columns (matching `composeSplashLines`).
 * @param rows - the rows above the editor (matching `composeSplashLines`).
 * @param localY - 0-based row relative to the splash's top.
 * @param localX - optional 0-based column relative to the splash's left edge.
 * @returns the matched recent session index and 1-row rectangle, or `undefined` when outside recent rows.
 */
export function hitSplashRecentRectAt(
  deps: Pick<SplashDeps, 'ascii'>,
  content: Pick<SplashContent, 'recent'>,
  width: number,
  rows: number,
  localY: number,
  localX?: number,
): SplashRecentHit | undefined {
  const layout = splashLayout(deps.ascii === true, content.recent, width, rows)
  if (layout === undefined || layout.recentStartRow === undefined) return undefined
  if (localX !== undefined && (localX < layout.leadCols || localX >= layout.leadCols + layout.listWidth)) return undefined
  const index = localY - layout.recentStartRow
  if (index < 0 || index >= layout.recentCount) return undefined
  return {
    index,
    rect: { x: layout.leadCols, y: localY, width: layout.listWidth, height: 1 },
  }
}

/**
 * Resolve which recent session row (`0..N-1`), if any, sits at `localY` (and optional `localX`)
 * inside a splash composed for `(width, rows)`.
 * @param deps - glyph mode (`ascii`).
 * @param content - splash content carrying the `recent` session list.
 * @param width - the splash content width in columns (matching `composeSplashLines`).
 * @param rows - the rows above the editor (matching `composeSplashLines`).
 * @param localY - 0-based row relative to the splash's top.
 * @param localX - optional 0-based column relative to the splash's left edge.
 * @returns the 0-based index into `content.recent`, or `undefined` when outside recent session rows.
 */
export function hitSplashRecentAt(
  deps: Pick<SplashDeps, 'ascii'>,
  content: Pick<SplashContent, 'recent'>,
  width: number,
  rows: number,
  localY: number,
  localX?: number,
): number | undefined {
  return hitSplashRecentRectAt(deps, content, width, rows, localY, localX)?.index
}

/**
 * Compose the launch screen's rows for one size.
 * @param deps - colors plus the measure/truncate primitives and the glyph mode.
 * @param content - the splash facts.
 * @param width - the content width in columns.
 * @param rows - the rows the screen has above the editor; the result is never taller.
 * @param flyInAt - milliseconds into the fly-in, or undefined for the mark at rest.
 * @returns the rows, centered vertically in `rows` and horizontally in `width`.
 */
export function composeSplashLines(deps: SplashDeps, content: SplashContent, width: number, rows: number, flyInAt?: number): string[] {
  const layout = splashLayout(deps.ascii === true, content.recent, width, rows)
  if (layout === undefined) return []
  const { colors } = deps
  const brand: MayflyColorFn = text => deps.strong(colors.primary(text))
  const wordmark = center(deps, deps.truncate(`${brand('mayfly')} ${colors.textMuted(versionLabel(content.version))}`, width), width)
  const slogan = center(deps, colors.accent(deps.truncate(content.labels.slogan, width)), width)

  // Draw the richest tier that fits the rows, then drop pieces bottom-first.
  const markRows = layout.scale === 2 ? scaleRows(MARK_ROWS, 2) : [...MARK_ROWS]
  const markBeat = layout.scale === 2 ? scaleRows(MARK_BEAT, 2) : [...MARK_BEAT]
  const stage = layout.withMark
    ? stageRows({ rows: markRows, beat: markBeat, inks: colors.logoInks, width, left: Math.max(0, Math.floor((width - markColumns(markRows)) / 2)) }, flyInAt)
    : []
  // The wordmark and slogan appear once the mark is most of the way in.
  const shown = flyInAt === undefined || flyInAt >= FLY_IN_TOTAL_MS * 0.55
  const brandRows = shown ? [wordmark, slogan] : ['', '']

  const { listWidth } = layout
  const lead = ' '.repeat(Math.max(0, Math.floor((width - listWidth) / 2)))
  const body: string[] = []
  const header = [...stage, ...(stage.length === 0 ? [] : ['']), ...brandRows]
  const list = layout.withList ? listBlock(deps, content, listWidth, layout.room) : []
  body.push(...header)
  if (list.length > 0) body.push('', ...list.map(line => lead + line))

  let out = body
  // Too tall: the list went first above; now the slogan, then the mark.
  if (out.length > layout.budget) out = [...stage, ...(stage.length === 0 ? [] : ['']), brandRows[0]!]
  if (out.length > layout.budget) out = [brandRows[0]!]
  return [...Array.from({ length: layout.top }, () => ''), ...out]
}
