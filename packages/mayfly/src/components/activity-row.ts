/**
 * The activity row: the one present-tense block above the editor, always three rows high while a turn is live: a leading
 * spacer, a header (the phase's glyph and label and prioritized muted tail segments), and one line under it. The row
 * before the editor under it belongs to the notification line, so the editor never shifts between phases. The line
 * under the header, after a `⎿`, is what the turn is doing (the active or waiting tool's semantic summary or mixed
 * tool names), else a teaching tip, or blank: the row has one effect at every work-details level. The glyph or the
 * label moves, never both: a model phase animates its glyph over a still label, a running tool keeps a still `●` while
 * its label shimmers, a wait breathes its `●`, and a stop is static. A pure function of facts: the texts arrive
 * translated and final, the clock and the motion belong to core, and the row sheds by priority as it narrows
 * (`tok/s` → `↑/↓` → elapsed/count → label), then the `⎿` connector.
 *
 * @module components/activity-row
 */

import { ui, type MayflyInlineSpan, type MayflyTone, type MayflyUiChild, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

/** What the model or the user is doing now. */
export type ActivityPhase = 'diving' | 'thinking' | 'writing' | 'tool' | 'waiting' | 'stopping'

/** One prioritized muted segment after the header label; higher priority sheds first on narrow rows. */
export interface ActivityTailSegment {
  readonly text: string
  /** Shedding priority: `1` = elapsed / in-flight count / queue, `2` = ↑/↓ tokens, `3` = tok/s. */
  readonly priority: number
}

/** Structured `⎿` line with optional elastic detail (middle-elided for paths) and trailing suffix (`(+N more)`). */
export interface ActivityInfo {
  /** Leading text (`Bash`, `Write`, `github › get_issue`, `Bash(git status)`, or mixed tool names). */
  readonly head: string
  /** Optional semantic detail after ` · `, shortened cleanly on narrow rows. */
  readonly detail?: string
  /** Where `detail` elides on narrow rows (`'middle'` for file paths, `'end'` otherwise). */
  readonly detailCut?: 'end' | 'middle'
  /** Optional muted trailing text (`(+2 more)` or `+1 more`), kept visible while `detail` elides. */
  readonly suffix?: string
}

/** The facts of one activity row. Every text is final: translated, sanitized, and without escape sequences. */
export interface ActivityFacts {
  readonly phase: ActivityPhase
  /** The present-tense label (`Deep diving`, `Thinking`, `Running commands`, `Waiting for your approval`). */
  readonly label: string
  /** The label's tone and weight, for a label that deepens with time (thinking). */
  readonly labelTone?: MayflyTone
  readonly labelStrong?: boolean
  /** Prioritized muted counts after the label (`8s`, `↑30.2k ↓1.1k`, `38 tok/s`), each preceded by `· `. */
  readonly tail?: readonly ActivityTailSegment[]
  /** Active/waiting tool semantic summary or mixed tool names on the line under the header. */
  readonly info?: ActivityInfo
  /** The line under the header when there is no info: a teaching tip. */
  readonly tip?: string
}

/** The row width from which the tip leads with the `⎿` connector. */
export const DETAIL_CONNECTOR_MIN_WIDTH = 40

/** The stream's left margin: the block lines up with the message blocks above it. */
const INDENT = '  '

/** The glyph and label of a phase; the label's motion is a shimmer for a running tool only. */
function head(facts: ActivityFacts): readonly MayflyInlineSpan[] {
  const { phase, label } = facts
  switch (phase) {
    case 'diving': return [{ text: INDENT }, { text: '', motion: 'loader', variant: 'fill' }, { text: ` ${label}` }]
    case 'writing': return [{ text: INDENT }, { text: '', motion: 'loader', variant: 'fill' }, { text: ` ${label}` }]
    case 'thinking': return [{ text: INDENT }, { text: '', motion: 'loader', variant: 'bloom' }, { text: ` ${label}`, ...facts.labelTone === undefined ? {} : { tone: facts.labelTone }, ...facts.labelStrong === true ? { styles: ['strong'] as const } : {} }]
    case 'waiting': return [{ text: INDENT }, { text: '', motion: 'loader', variant: 'breath' }, { text: ` ${label}` }]
    case 'tool': return [{ text: INDENT }, { text: '●', tone: 'primary' }, { text: ' ' }, { text: label, motion: 'shimmer' }]
    case 'stopping': return [{ text: INDENT }, { text: '■', tone: 'danger', styles: ['strong'] }, { text: ` ${label}`, tone: 'muted' }]
  }
}

/** Structured spans for the `⎿` semantic summary line with elastic path/detail elision. */
function infoSpans(info: ActivityInfo): readonly MayflyInlineSpan[] {
  const spans: MayflyInlineSpan[] = [{ text: info.head }]
  if (info.detail !== undefined && info.detail !== '') {
    spans.push(
      { text: ' · ', tone: 'muted', elastic: true },
      { text: info.detail, elastic: info.detailCut === 'middle' ? 'middle' : true },
    )
  }
  if (info.suffix !== undefined && info.suffix !== '') {
    spans.push({ text: ` ${info.suffix}`, tone: 'muted' })
  }
  return spans
}

/** The line under the header, after its `⎿`: the info, else the tip (muted), else blank. */
function secondLine(facts: ActivityFacts): MayflyUiChild {
  const hasInfo = facts.info !== undefined && facts.info.head !== ''
  if (!hasInfo && (facts.tip === undefined || facts.tip === '')) return ui.child(ui.spacer())
  const content = hasInfo ? infoSpans(facts.info!) : [{ text: facts.tip!, tone: 'muted' as const }]
  const row = (lead: string): MayflyUiNode => ui.richText([{ text: lead, tone: 'muted' }, ...content], { overflow: 'truncate' })
  return ui.child(ui.stack.column([
    ui.child(row(`${INDENT}  ⎿ `), { when: { minWidth: DETAIL_CONNECTOR_MIN_WIDTH } }),
    ui.child(row(`${INDENT}  `), { when: { maxWidth: DETAIL_CONNECTOR_MIN_WIDTH - 1 } }),
  ]))
}

/**
 * The activity row of one phase.
 * @param facts - the phase and its texts.
 * @returns a blank row that sets the stream's last row apart, the header, and the line under it.
 */
export function ActivityRow(facts: ActivityFacts): MayflyUiNode {
  const tail = (facts.tail ?? []).filter(segment => segment.text !== '')
  const header = ui.stack.row([
    ui.child(ui.richText(head(facts), { overflow: 'truncate' }), { priority: 0, overflow: 'truncate' }),
    ...tail.map(segment => ui.child(ui.richText([{ text: `· ${segment.text}`, tone: 'muted' }]), { priority: segment.priority })),
  ], { gap: 1 })
  return ui.stack.column([ui.child(ui.spacer()), ui.child(header), secondLine(facts)])
}
