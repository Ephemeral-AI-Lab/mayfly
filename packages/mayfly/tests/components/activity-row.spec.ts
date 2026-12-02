/**
 * Decision tests of the activity row: the three rows every phase draws (a blank row, the header, the line under it),
 * the glyph and label of each phase and where the motion sits, the thinking label's tone and weight, the line under
 * the header (structured semantic tool summaries with middle-elided paths and `(+N more)` suffixes, else the tip, the
 * `⎿` from 40 columns), progressive priority shedding (`tok/s` → `↑/↓` → elapsed/count → label), and every row fitting
 * every scan width `[1, 8, 20, 39, 40, 80, 120]`.
 * @module components-activity-row
 */

import { describe, expect, it } from 'vitest'
import type { MayflySemanticColors } from '../../src/core/types.ts'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import {
  ActivityRow,
  DETAIL_CONNECTOR_MIN_WIDTH,
  type ActivityFacts,
  type ActivityPhase,
  type ActivityTailSegment,
} from '../../src/components/activity-row.ts'
import { ADVERSARIAL, expectLinesFit } from '../core/width-scan.ts'
import { fakeMayflyComponents } from '../transcript/helpers.ts'
import { COLORS } from '../transcript/status-fakes.ts'

const ANSI = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|.)/gu

/** The row as a painted screen draws it: its rows at a width, escape sequences removed. */
function render(node: ReturnType<typeof ActivityRow>, width: number): string[] {
  const compiled = compileMayflyUiNode(node, {
    components: fakeMayflyComponents(),
    colors: COLORS as MayflySemanticColors,
    getViewport: () => ({ columns: width, rows: 40 }),
    screenMode: 'main',
    emit: () => {},
  })
  return (compiled.ok ? compiled.value.component : compiled.errorComponent).render(width).map(line => line.replace(ANSI, ''))
}

/** The header without its two-column margin and its glyph (the glyph is a motion frame, so a spec does not pin it). */
const bodyOf = (line: string): string => line.replace(/^ {2}\S? ?/u, '')

/** The spans of every rich-text node in a node tree, in order. */
function spansOf(node: unknown): { readonly text: string, readonly tone?: string, readonly styles?: readonly string[], readonly motion?: string }[] {
  if (node === null || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(spansOf)
  const record = node as Record<string, unknown>
  const own = record.kind === 'rich-text' ? record.spans as never[] : []
  return [...own, ...Object.values(record).flatMap(value => spansOf(value))]
}

const PHASES: readonly ActivityPhase[] = ['diving', 'thinking', 'writing', 'tool', 'waiting', 'stopping']
const LABELS: Record<ActivityPhase, string> = {
  diving: 'Deep diving', thinking: 'Pondering', writing: 'Writing', tool: 'Running commands', waiting: 'Waiting for your approval', stopping: 'interrupting…',
}
const facts = (phase: ActivityPhase, more: Partial<ActivityFacts> = {}): ActivityFacts => ({ phase, label: LABELS[phase], ...more })
const seg = (text: string, priority = 1): ActivityTailSegment => ({ text, priority })

describe('ActivityRow', () => {
  it('draws three rows in every phase, with or without a line under the header', () => {
    for (const phase of PHASES) {
      for (const more of [{}, { tip: 'Tip: read the docs' }, { info: { head: 'Bash', detail: 'npm test' } }, { tail: [seg('8s')], tip: 'Tip: x' }]) {
        const lines = render(ActivityRow(facts(phase, more)), 120)
        expect(lines, `${phase} ${JSON.stringify(more)}`).toHaveLength(3)
        expect(lines[0]).toBe('')
      }
    }
  })

  it('leaves the line under the header blank when there is neither a call nor a tip', () => {
    const lines = render(ActivityRow(facts('diving')), 120)
    expect(bodyOf(lines[1]!)).toBe('Deep diving')
    expect(lines[2]).toBe('')
  })

  it('draws a running tool as a still dot over its label and its semantic summary under it', () => {
    expect(render(ActivityRow(facts('tool', { tail: [seg('8s', 1), seg('↑30.2k ↓640', 2)], info: { head: 'Bash', detail: 'Run unit tests' }, tip: 'Tip: ignored' })), 120)).toEqual([
      '',
      '  ● Running commands · 8s · ↑30.2k ↓640',
      '    ⎿ Bash · Run unit tests',
    ])
  })

  it('gives the tool info the line over a tip, and the tip the line when no info is set', () => {
    expect(render(ActivityRow(facts('tool', { info: { head: 'Bash(git status)' }, tip: 'Tip: hidden by the call' })), 120)[2]).toBe('    ⎿ Bash(git status)')
    expect(render(ActivityRow(facts('thinking', { tip: 'Tip: read the docs' })), 120)[2]).toBe('    ⎿ Tip: read the docs')
  })

  it('draws a stop as a static red square over the interrupt label, and never a motion glyph', () => {
    expect(render(ActivityRow(facts('stopping')), 120)).toEqual(['', '  ■ interrupting…', ''])
    expect(render(ActivityRow(facts('stopping')), 40)).toEqual(['', '  ■ interrupting…', ''])
  })

  it('sheds tail segments progressively by priority: tok/s → ↑/↓ → elapsed → label', () => {
    const thinking = facts('thinking', {
      tail: [seg('8s', 1), seg('↑30.2k ↓1.1k', 2), seg('38 tok/s', 3)],
      tip: 'Tip: x',
    })
    expect(bodyOf(render(ActivityRow(thinking), 120)[1]!)).toBe('Pondering · 8s · ↑30.2k ↓1.1k · 38 tok/s')
    // At 40 cols: tok/s drops first while elapsed + tokens survive.
    expect(bodyOf(render(ActivityRow(thinking), 40)[1]!)).toBe('Pondering · 8s · ↑30.2k ↓1.1k')
    // At 25 cols: tokens drop next (and tok/s cannot sneak back in), keeping elapsed.
    expect(bodyOf(render(ActivityRow(thinking), 25)[1]!)).toBe('Pondering · 8s')
    // At 15 cols: elapsed drops next, keeping the label whole.
    expect(bodyOf(render(ActivityRow(thinking), 15)[1]!)).toBe('Pondering')
  })

  it('middle-elides long file paths on Line 2 while keeping (+N more) intact and drops clean at ultra-narrow widths', () => {
    const writeInfo = facts('tool', {
      info: { head: 'Write', detail: 'packages/mayfly/src/transcript/tool-calls.ts', detailCut: 'middle', suffix: '(+2 more)' },
    })
    expect(render(ActivityRow(writeInfo), 120)[2]).toBe('    ⎿ Write · packages/mayfly/src/transcript/tool-calls.ts (+2 more)')
    const mid = render(ActivityRow(writeInfo), 54)[2]!
    expect(mid).toContain('Write · ')
    expect(mid).toContain('…')
    expect(mid).toContain('tool-calls.ts')
    expect(mid).toContain('(+2 more)')
    expectLinesFit('ActivityRow middle-elided@48', render(ActivityRow(writeInfo), 48), 48)
    // At 20 cols (< 40, no ⎿), elastic detail drops cleanly without dangling separator.
    const narrow = render(ActivityRow(writeInfo), 20)[2]!
    expect(narrow).toBe('    Write (+2 more)')
  })

  it('preserves exact three-row height across [1, 8, 20, 39, 40, 80, 120] and drops the connector below detail width', () => {
    const waiting = facts('waiting', { tail: [seg('2m 4s', 1), seg('1/3', 1)], info: { head: 'Bash', detail: 'Remove build outputs' }, tip: 'Tip: wait' })
    for (const width of [1, 8, 20, 39, 40, 80, 120]) {
      const lines = render(ActivityRow(waiting), width)
      expect(lines, `width ${width}`).toHaveLength(3)
      expectLinesFit(`ActivityRow waiting@${width}`, lines, width)
    }
    const narrow = render(ActivityRow(facts('waiting', { tail: [seg('2m 4s', 1)], tip: 'Tip: wait' })), 28)
    expect(bodyOf(narrow[1]!)).toBe('Waiting for your appro…')
    expect(narrow[2]).not.toContain('⎿')
    expect(render(ActivityRow(facts('thinking', { tip: 'Tip: x' })), DETAIL_CONNECTOR_MIN_WIDTH)[2]).toBe('    ⎿ Tip: x')
    expect(render(ActivityRow(facts('thinking', { tip: 'Tip: x' })), DETAIL_CONNECTOR_MIN_WIDTH - 1)[2]).toBe('    Tip: x')
  })

  it('keeps the tail beside the label while the row is wide enough for both', () => {
    expect(bodyOf(render(ActivityRow(facts('writing', { tail: [seg('12s', 1), seg('', 2)] })), 60)[1]!)).toBe('Writing · 12s')
  })

  it('marks the thinking label with the tone and weight of its stage', () => {
    const plain = spansOf(ActivityRow(facts('thinking', { labelTone: 'primary' })))
    expect(plain.find(span => span.text === ` ${LABELS.thinking}`)).toMatchObject({ tone: 'primary' })
    expect(plain.find(span => span.text === ` ${LABELS.thinking}`)?.styles).toBeUndefined()
    const deep = spansOf(ActivityRow(facts('thinking', { labelTone: 'accent', labelStrong: true })))
    expect(deep.find(span => span.text === ` ${LABELS.thinking}`)).toMatchObject({ tone: 'accent', styles: ['strong'] })
  })

  it('moves the glyph of a model phase and the label of a running tool, never both', () => {
    const motionOf = (phase: ActivityPhase) => spansOf(ActivityRow(facts(phase))).filter(span => span.motion !== undefined).map(span => span.motion)
    expect(motionOf('diving')).toEqual(['loader'])
    expect(motionOf('thinking')).toEqual(['loader'])
    expect(motionOf('writing')).toEqual(['loader'])
    expect(motionOf('waiting')).toEqual(['loader'])
    expect(spansOf(ActivityRow(facts('tool'))).find(span => span.motion === 'shimmer')?.text).toBe(LABELS.tool)
    expect(motionOf('stopping')).toEqual([])
  })

  it('fits every phase, with adversarial texts in tail and structured info, at every width', () => {
    for (const phase of PHASES) {
      for (const { name, text } of ADVERSARIAL) {
        for (const width of [120, 60, 40, 28, 20, 10, 8, 1]) {
          const node = ActivityRow(facts(phase, {
            tail: [seg(text, 1), seg('8s', 2), seg('38 tok/s', 3)],
            info: { head: text, detail: text, detailCut: 'middle', suffix: '(+2 more)' },
            tip: text,
          }))
          const lines = render(node, width)
          expect(lines).toHaveLength(3)
          expectLinesFit(`ActivityRow ${phase}/${name}`, lines, width)
        }
      }
    }
  })
})
