/**
 * The conversation stream: one browse list whose rows are the turns of a session. A turn after the first starts with a
 * blank row, and a turn that has ended closes with one muted row (`✻ Worked for 21s · done 10:13`); the prompt row keeps
 * its own bold line, wraps, and folds behind `▸ N more lines · Enter` past {@link PROMPT_MAX_LINES}. Every other kind of row is a minimal one-row stand-in that its
 * own component replaces (answers, reasoning, tools, groups, compaction).
 *
 * The component is a pure function of facts: texts arrive translated and times arrive formatted. The facts of a row are
 * kept by identity, so an unchanged row keeps its frozen items and the list's row cache hits.
 *
 * @module components/transcript-view
 */

import { freezeWire, ui, type MayflyInlineSpan, type MayflyListHighlight, type MayflyListItem, type MayflyListNode, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { CompactionRow, type CompactionFacts } from './compaction-row.ts'
import { ToolBody, ToolGroupHead, ToolGroupItem, ToolGroupMore, ToolLine, ToolMore, ToolPatchFileRow, type ToolBlockFacts, type ToolCommandFacts, type ToolDiffHunk, type ToolFieldRow, type ToolGroupFacts, type ToolOutputFacts, type ToolSectionBlock } from './tool-line.ts'

/** A prompt shows at most this many lines; opening it (or a search hit inside it) shows the rest. */
export const PROMPT_MAX_LINES = 4

/** Unchanged lines a diff body keeps around each change. */
const DIFF_CONTEXT = 1

/** The tallest a prompt's picture paints, in terminal rows. */
const PROMPT_IMAGE_MAX_ROWS = 12

/** One image attached to a prompt: the reference the host resolves to bytes, and the text shown until it does. */
export interface StreamImage {
  readonly attachmentId: string
  /** The text fallback: while the bytes load, when they are missing, and on a terminal without an image protocol. */
  readonly alt: string
}

/** How a header or a step reads: the tone of its label and its glyph. */
export type StreamMood = 'running' | 'done' | 'stopped' | 'failed'

/** One row of a turn. Every text is final: translated, sanitized, and without escape sequences. */
export type StreamRow =
  | {
    readonly kind: 'prompt'
    readonly id: string
    readonly text: string
    /** The safe attachment metadata attached to the prompt, in block order. */
    readonly attachments: readonly (StreamImage & { readonly kind: 'image' | 'file' })[]
    /** Whether the prompt shows all its lines. */
    readonly open: boolean
  }
  /** The model's answer, as Markdown source. */
  | {
    readonly kind: 'answer', readonly id: string, readonly text: string
    /** The finalized message's durable id, which feedback addresses. */
    readonly messageId?: string
    /** The feedback the user gave this answer, shown as a quiet mark under it. */
    readonly feedback?: 'positive' | 'negative'
  }
  /**
   * The model's reasoning: a header (`Thinking`, with how long it took once settled; a breathing dot while `pending`) and its
   * `rows` by tier: the last ones under an `earlier` row while it is written, the first ones above a `more` row once it is done.
   */
  | { readonly kind: 'reasoning', readonly id: string, readonly label: string, readonly pending?: boolean, readonly rows?: readonly string[], readonly earlier?: string, readonly more?: string }
  /** A tool call, the verbose tier: a glyph by state (a dot that breathes while it runs), the name, the target, what came of it, and a short body. */
  | ({ readonly kind: 'tool', readonly id: string } & ToolBlockFacts)
  /** A run of settled calls of one kind, the standard tier: a head and one line per call. */
  | ({ readonly kind: 'tools', readonly id: string } & ToolGroupFacts)
  /** The past-tense title of a folded process group. */
  | { readonly kind: 'title', readonly id: string, readonly text: string, readonly failed?: string, readonly partial?: true, readonly interrupted?: string, readonly hint?: string }
  /** The turn header: its lifecycle label and counts. */
  | { readonly kind: 'header', readonly id: string, readonly mood: StreamMood, readonly open: boolean, readonly label: string, readonly tail: string }
  /**
   * One context compaction: its facts, and under a settled one the hint that opens its summary or, once opened, the
   * summary's first lines. A `trailing` row (a manual `/compact`) is its own block after the turn it followed.
   */
  | { readonly kind: 'compaction', readonly id: string, readonly facts: CompactionFacts, readonly hint?: string, readonly summary?: readonly string[], readonly more?: string, readonly trailing?: true }
  | { readonly kind: 'error', readonly id: string, readonly text: string }
  /** The cut-turn marker, whole: its `■` is part of the translated text. */
  | { readonly kind: 'interrupted', readonly id: string, readonly text: string }
  /** One change of the session goal: its mark in the mark's tone, then what changed. */
  | { readonly kind: 'goal-change', readonly id: string, readonly mark: string, readonly tone: 'accent' | 'muted' | 'success' | 'danger', readonly text: string }
  /** An autonomous goal round starting, drawn as a rule across the stream with its label in the middle. */
  | { readonly kind: 'goal-round', readonly id: string, readonly text: string }
  /** Where the messages the reader has not seen begin: a rule across the stream, like a round's, with the label in the middle. */
  | { readonly kind: 'new-messages', readonly id: string, readonly text: string }
  /** Any other text the stream shows. */
  | { readonly kind: 'note', readonly id: string, readonly text: string }

/** One turn: the rows it holds, and the closing line of a turn that has ended. */
export interface StreamTurn {
  readonly id: string
  /** The turn's number in its session: it only grows, so a count of turns survives the window dropping old ones. */
  readonly number: number
  readonly rows: readonly StreamRow[]
  /** The translated closing text, without its glyph: how long the turn worked and when it was done. */
  readonly closing?: string
  /** Blocks of their own after the closing line: a manual `/compact` that followed the turn. */
  readonly after?: readonly StreamRow[]
}

/** A message the user typed while the agent works: the next turn's prompt, not yet part of the session. */
export interface StreamQueued {
  readonly id: string
  readonly text: string
  /** The translated mark after the text: `⏎ queued` for the next turn's lane, `⏎ steering` for the running turn's. */
  readonly suffix: string
  /** Which lane of the Agent's inbox holds it: `turn` waits for the next turn, `step` is read at the running turn's next step. */
  readonly lane: 'turn' | 'step'
  /** Enter opened it: the whole text, not the folded lines. */
  readonly open: boolean
}

/** The facts of the stream. */
export interface TranscriptViewFacts {
  readonly turns: readonly StreamTurn[]
  readonly queued: readonly StreamQueued[]
}

const span = (text: string, tone?: MayflyInlineSpan['tone'], styles?: MayflyInlineSpan['styles']): MayflyInlineSpan =>
  ({ text, ...(tone === undefined ? {} : { tone }), ...(styles === undefined ? {} : { styles }) })

/** The columns a full-width block keeps free at the right edge, as the stream keeps two at the left. */
const GUTTER_COLUMNS = 2

const MOOD_TONE = { running: 'primary', done: 'muted', stopped: 'warning', failed: 'danger' } as const

/** A one-row item: `spans` are what it paints, and the plain label is what a filter or a screen reader reads. */
function line(id: string, spans: readonly MayflyInlineSpan[], more: Partial<MayflyListItem> = {}): MayflyListItem {
  return { id, label: spans.map(part => part.text).join(''), labelSpans: spans, ...more }
}

/** A non-selectable blank row. */
function blank(id: string): MayflyListItem {
  return { id, label: '', disabled: true, gap: true }
}

/** The prompt row, wrapped under its own gutter and capped unless it is open. */
function promptItem(id: string, text: string, open: boolean, suffix?: string): MayflyListItem {
  return line(id, [span('» ', 'user'), span(text, 'default', ['strong']), ...(suffix === undefined ? [] : [span(`  ${suffix}`, 'muted')])], {
    wrap: true,
    hang: 2,
    ...(open ? {} : { wrapMax: PROMPT_MAX_LINES }),
  })
}

/**
 * A row's items as one block: the first is the head the cursor stands on, and the rest belong to it. They sit under the
 * head (the band covers them with it) and the cursor skips them, except the calls of a run, which are rows of their own.
 */
function asBlock(items: readonly [MayflyListItem, ...MayflyListItem[]]): readonly MayflyListItem[] {
  const [head, ...rest] = items
  return [head, ...rest.map((item): MayflyListItem => item.under === head.id && item.disabled === true ? item : { ...item, under: head.id, disabled: true })]
}

function rowItems(row: StreamRow): readonly MayflyListItem[] {
  return row.kind === 'tools' ? runItems(row) : asBlock(rowParts(row))
}

/** Frozen command items kept by command facts identity, so a 1 Hz tick on a running command never re-admits its code block. */
const commandCache = new WeakMap<ToolCommandFacts, { readonly key: string, readonly items: readonly MayflyListItem[] }>()

/** A Bash command block under a tool line or group item, syntax-highlighted and wrapping behind `$ `. */
function commandItems(id: string, command: ToolCommandFacts, lead: readonly MayflyInlineSpan[], moreLead: readonly MayflyInlineSpan[], more: Partial<MayflyListItem> = {}): readonly MayflyListItem[] {
  const key = `${id}\0${lead.map(part => part.text).join('')}\0${more.under ?? ''}`
  const cached = commandCache.get(command)
  if (cached !== undefined && cached.key === key) return cached.items
  const items = freezeWire([
    {
      id: `${id}.command`,
      label: '',
      body: ui.code(command.text, { language: 'bash', label: false }),
      bodyAlways: true,
      bodyLead: lead,
      ...more,
    },
    ...(command.more === undefined ? [] : [{ ...line(`${id}.command.more`, [...moreLead, span(command.more, 'muted')]), ...more } satisfies MayflyListItem]),
  ])
  commandCache.set(command, { key, items })
  return items
}

/** Virtualized wrapping plain output under a tool line or group item behind `⎿ ` (or plain indentation). */
function outputItems(id: string, output: ToolOutputFacts, lead: readonly MayflyInlineSpan[], contLead: readonly MayflyInlineSpan[], more: Partial<MayflyListItem> = {}): readonly MayflyListItem[] {
  const firstLead = output.lead === 'indent' ? contLead : lead
  return [
    ...(output.moreBefore === undefined ? [] : [{ ...line(`${id}.output.before`, [...firstLead, span(output.moreBefore, 'muted')]), ...more } satisfies MayflyListItem]),
    {
      id: `${id}.output`,
      label: '',
      body: ui.text(output.text, output.tone === undefined ? {} : { tone: output.tone }),
      bodyAlways: true,
      bodyLead: output.moreBefore === undefined ? firstLead : contLead,
      ...more,
    },
  ]
}

/** Aligned CJK-safe field rows drawn via `ui.fields` under a tool line or group item. */
function fieldsItem(id: string, fields: readonly ToolFieldRow[], lead: readonly MayflyInlineSpan[], more: Partial<MayflyListItem> = {}): MayflyListItem {
  return {
    id,
    label: '',
    body: ui.fields(fields.map(field => ({
      label: field.label,
      value: [span(field.value, field.tone)],
    }))),
    bodyAlways: true,
    bodyLead: lead,
    ...more,
  }
}

/** Ordered rich sections under a tool line or group item (code + output, args + result, wrapped notices). */
function sectionBlockItems(
  id: string,
  blocks: readonly ToolSectionBlock[],
  lead: readonly MayflyInlineSpan[],
  contLead: readonly MayflyInlineSpan[],
  more: Partial<MayflyListItem> = {},
): readonly MayflyListItem[] {
  return blocks.flatMap((block, index): MayflyListItem[] => {
    const prefix = `${id}.sec.${String(index)}`
    const parts: MayflyListItem[] = []
    if (block.label !== undefined) {
      parts.push({ ...line(`${prefix}.label`, [...contLead, span(block.label, 'muted')]), ...more })
    }
    if (block.fields !== undefined && block.fields.length > 0) {
      parts.push(fieldsItem(`${prefix}.fields`, block.fields, contLead, more))
    }
    if (block.code !== undefined) {
      parts.push({
        id: `${prefix}.code`,
        label: '',
        body: ui.code(block.code.text, {
          numbered: block.code.numbered !== false,
          label: false,
          ...(block.code.language === undefined ? {} : { language: block.code.language }),
          ...(block.code.start === undefined ? {} : { start: block.code.start }),
        }),
        bodyAlways: true,
        bodyLead: contLead,
        ...more,
      })
    }
    if (block.output !== undefined) {
      parts.push(...outputItems(prefix, block.output, lead, contLead, more))
    }
    if (block.more !== undefined) {
      parts.push({ ...line(`${prefix}.more`, [...contLead, span(block.more, 'muted')]), ...more })
    }
    return parts
  })
}

/**
 * A run: its head, and one row per call under it. Each call is a row of its own, and an opened call shows its body in
 * place under its line, in the tree's column. The calls sit under the head and a body under its call, so the band behind
 * the cursor covers a call with its body, and the head with all of them.
 */
function runItems(row: Extract<StreamRow, { readonly kind: 'tools' }>): readonly MayflyListItem[] {
  const head: MayflyListItem = row.state === 'pending'
    ? { id: row.id, label: row.name, body: ui.richText(ToolGroupHead(row), { overflow: 'truncate' }), bodyAlways: true, bodyLead: [span('')] }
    : line(row.id, ToolGroupHead(row))
  const items = row.items.flatMap((item, index): MayflyListItem[] => {
    const id = `${row.id}.item.${String(item.index ?? index)}`
    const last = index === row.items.length - 1
    const spans = ToolGroupItem(item, last)
    // A call in flight leads with a breathing dot, a motion span that only a row body may paint.
    const call: MayflyListItem = item.state === 'pending'
      ? { id, label: item.label, body: ui.richText(spans, { overflow: 'truncate' }), bodyAlways: true, bodyLead: [span('')], under: row.id }
      : { ...line(id, spans), under: row.id }
    const guide = span(last ? '      ' : '  │   ', 'muted')
    const blankGuide = span('      ')
    const branch = span(guide.text.slice(0, 4), 'muted')
    const sub: Partial<MayflyListItem> = { under: id, disabled: true }
    const body = (item.body ?? []).map((part, at): MayflyListItem => ({
      ...line(`${id}.body.${String(at)}`, [guide, ...ToolBody(part).slice(1)]), ...sub,
    }))
    const command = item.command === undefined ? [] : commandItems(id, item.command, [branch, span('$ ', 'muted')], [blankGuide], sub)
    const output = item.output === undefined ? [] : outputItems(
      id,
      item.output,
      [branch, span('⎿ ', 'muted')],
      [blankGuide],
      sub,
    )
    const fields = item.fields === undefined || item.fields.length === 0 ? [] : [fieldsItem(`${id}.fields`, item.fields, [blankGuide], sub)]
    const moreBefore = item.moreBefore === undefined ? [] : [{ ...line(`${id}.before`, [blankGuide, span(item.moreBefore, 'muted')]), ...sub } satisfies MayflyListItem]
    const code = item.code === undefined ? [] : [{
      id: `${id}.code`,
      label: '',
      body: ui.code(item.code.text, {
        numbered: item.code.numbered !== false,
        label: false,
        ...(item.code.language === undefined ? {} : { language: item.code.language }),
        ...(item.code.start === undefined ? {} : { start: item.code.start }),
      }),
      bodyAlways: true,
      bodyLead: [blankGuide],
      ...sub,
    } satisfies MayflyListItem]
    const image = item.image === undefined ? [] : [{
      id: `${id}.image`,
      label: item.image.alt,
      body: ui.image({ attachmentId: item.image.attachmentId, alt: item.image.alt, maxRows: PROMPT_IMAGE_MAX_ROWS }),
      bodyAlways: true,
      bodyLead: [blankGuide],
      ...sub,
    } satisfies MayflyListItem]
    const blocks = item.blocks === undefined || item.blocks.length === 0
      ? []
      : sectionBlockItems(id, item.blocks, [branch, span('⎿ ', 'muted')], [blankGuide], sub)
    const markdown = item.markdown === undefined ? [] : [{
      id: `${id}.markdown`,
      label: '',
      body: ui.markdown(item.markdown),
      bodyAlways: true,
      bodyLead: [blankGuide],
      ...sub,
    } satisfies MayflyListItem]
    const more = item.more === undefined ? [] : [{ ...line(`${id}.more`, [blankGuide, span(item.more, 'muted')]), ...sub } satisfies MayflyListItem]
    const fold = row.folded !== undefined && index === row.folded.after - 1
      ? [{ ...line(`${row.id}.more`, ToolGroupMore(row.folded.more)), under: row.id, disabled: true } satisfies MayflyListItem]
      : []
    return [call, ...body, ...fields, ...command, ...output, ...moreBefore, ...code, ...image, ...blocks, ...markdown, ...more, ...fold]
  })
  return [head, ...items]
}

/** The hunks of one change, each a diff of its own, under a row and behind `lead`. */
function diffItems(id: string, hunks: readonly ToolDiffHunk[], lead: string): readonly MayflyListItem[] {
  return hunks.flatMap((hunk, index): MayflyListItem[] => {
    const headerRow: MayflyListItem[] = hunk.header !== undefined && hunk.header !== ''
      ? [line(`${id}.diff.${String(index)}.${index === 0 ? 'header' : 'gap'}`, [span(`${lead}  ⋯ @@ ${hunk.header}`, 'muted')])]
      : index === 0 ? [] : [line(`${id}.diff.${String(index)}.gap`, [span(`${lead}  ⋯`, 'muted')])]
    return [
      ...headerRow,
      {
        id: `${id}.diff.${String(index)}`,
        label: '',
        body: ui.diff(hunk.before, hunk.after, {
          hunkHeader: false,
          context: DIFF_CONTEXT,
          ...(hunk.numbered === undefined ? {} : { numbered: hunk.numbered }),
          ...(hunk.maxRows === undefined ? {} : { maxRows: hunk.maxRows }),
          ...(hunk.tail === undefined ? {} : { tail: hunk.tail }),
          ...(hunk.language === undefined ? {} : { language: hunk.language }),
          ...(hunk.start === undefined ? {} : { start: hunk.start }),
          ...(hunk.beforeStart === undefined ? {} : { beforeStart: hunk.beforeStart }),
          ...(hunk.numberWidth === undefined ? {} : { numberWidth: hunk.numberWidth }),
        }),
        bodyAlways: true,
        // A lead puts the body on the line itself (no blank head row); the diff's own indent sets its column.
        bodyLead: [span(lead)],
      },
    ]
  })
}

function rowParts(row: Exclude<StreamRow, { readonly kind: 'tools' }>): readonly [MayflyListItem, ...MayflyListItem[]] {
  switch (row.kind) {
    case 'prompt':
      return [
        promptItem(row.id, row.text, row.open),
        ...row.attachments.map((image, index): MayflyListItem => ({
          id: `${row.id}.${image.kind}.${String(index)}`,
          label: image.alt,
          ...(image.kind === 'file' ? {} : {
            body: ui.image({ attachmentId: image.attachmentId, alt: image.alt, maxRows: PROMPT_IMAGE_MAX_ROWS }),
            bodyAlways: true,
            bodyLead: [span('  ▪ ', 'muted')],
          }),
        })),
      ]
    // One item holds the whole answer: its Markdown body lays out the blocks and wraps under the `●` that leads it.
    case 'answer': return [
      { id: row.id, label: '', body: ui.markdown(row.text), bodyAlways: true, bodyLead: [span('● ')] },
      // A rated answer keeps a quiet mark of the rating under it: ▲ for a good one, ▼ for one with a problem.
      ...(row.feedback === undefined ? [] : [line(`${row.id}.feedback`, [span(row.feedback === 'positive' ? '  ▲' : '  ▼', row.feedback === 'positive' ? 'success' : 'warning')])]),
    ]
    // The reasoning is a header row and its rows under it (as many as the tier shows), aligned under the label.
    case 'reasoning': return [
      // Still thinking: a breathing dot; done: the `✻` with the duration. Then its rows.
      row.pending === true
        ? { id: row.id, label: row.label, body: ui.richText([{ text: '', motion: 'loader', variant: 'breath' }, { text: ` ${row.label}`, tone: 'muted' }], { overflow: 'truncate' }), bodyAlways: true, bodyLead: [span('')] } satisfies MayflyListItem
        : line(row.id, [span('✻ ', 'muted'), span(row.label, 'muted')]),
      ...(row.earlier === undefined ? [] : [line(`${row.id}.earlier`, ToolMore(row.earlier))]),
      ...(row.rows ?? []).map((text, index) => line(`${row.id}.row.${String(index)}`, ToolBody({ text, tone: 'muted' }))),
      ...(row.more === undefined ? [] : [line(`${row.id}.more`, ToolMore(row.more))]),
    ]
    case 'tool': return [
      // A call that still runs leads with a breathing dot, a motion span that only a row body may paint.
      row.state === 'pending'
        ? { id: row.id, label: row.name, body: ui.richText(ToolLine(row), { overflow: 'truncate' }), bodyAlways: true, bodyLead: [span('')] } satisfies MayflyListItem
        : line(row.id, ToolLine(row)),
      ...(row.args === undefined ? [] : [line(`${row.id}.args`, ToolMore(row.args))]),
      ...(row.command === undefined ? [] : commandItems(row.id, row.command, [span('  $ ', 'muted')], [span('    ')], { under: row.id, disabled: true })),
      ...(row.output === undefined ? [] : outputItems(row.id, row.output, [span('  ⎿ ', 'muted')], row.output.lead === 'indent' ? [span('  ')] : [span('    ')])),
      ...(row.moreBefore === undefined ? [] : [line(`${row.id}.before`, ToolMore(row.moreBefore))]),
      ...(row.body ?? []).map((part, index) => line(`${row.id}.body.${String(index)}`, ToolBody(part))),
      ...(row.fields === undefined || row.fields.length === 0 ? [] : [fieldsItem(`${row.id}.fields`, row.fields, [span('  ')])]),
      ...(row.files ?? []).flatMap((file, index, files): MayflyListItem[] => [
        line(`${row.id}.file.${String(index)}`, ToolPatchFileRow(file, row.filesTree !== true ? undefined : index === files.length - 1 ? 'last' : 'middle')),
        ...diffItems(`${row.id}.file.${String(index)}`, file.diff ?? [], '  '),
      ]),
      // An edit's hunks, each a diff of its own; a write's, read's, or inspect's code; an expanded image read.
      ...diffItems(row.id, row.diff ?? [], ''),
      ...(row.code === undefined ? [] : [{
        id: `${row.id}.code`,
        label: '',
        body: ui.code(row.code.text, {
          numbered: row.code.numbered !== false,
          label: false,
          ...(row.code.language === undefined ? {} : { language: row.code.language }),
          ...(row.code.start === undefined ? {} : { start: row.code.start }),
        }),
        bodyAlways: true,
        bodyLead: [span('  ')],
      } satisfies MayflyListItem]),
      ...(row.image === undefined ? [] : [{
        id: `${row.id}.image`,
        label: row.image.alt,
        body: ui.image({ attachmentId: row.image.attachmentId, alt: row.image.alt, maxRows: PROMPT_IMAGE_MAX_ROWS }),
        bodyAlways: true,
        bodyLead: [span('  ')],
      } satisfies MayflyListItem]),
      ...(row.blocks === undefined || row.blocks.length === 0 ? [] : sectionBlockItems(row.id, row.blocks, [span('  ⎿ ', 'muted')], [span('  ')])),
      // A plan under review or fetched page: Markdown of any length, wrapped under the line like an answer.
      ...(row.markdown === undefined ? [] : [{ id: `${row.id}.markdown`, label: '', body: ui.markdown(row.markdown), bodyAlways: true, bodyLead: [span('  ')] } satisfies MayflyListItem]),
      ...(row.more === undefined ? [] : [line(`${row.id}.more`, ToolMore(row.more))]),
    ]
    case 'title': return [line(row.id, [span('▸ ', 'muted'), span(row.text, 'muted'), ...(row.failed === undefined ? [] : [span(` · ${row.failed}`, row.partial === true ? 'warning' : 'danger')]), ...(row.interrupted === undefined ? [] : [span(` · ${row.interrupted}`, 'muted')]), ...(row.hint === undefined ? [] : [span(` · ${row.hint}`, 'muted')])])]
    case 'header': return [line(row.id, [span(row.open ? '▾ ' : '▸ ', 'muted'), span(row.label, MOOD_TONE[row.mood]), ...(row.tail === '' ? [] : [span(row.tail, 'muted')])])]
    case 'compaction': return [
      { id: row.id, label: row.facts.title, body: CompactionRow(row.facts), bodyAlways: true, bodyLead: [span('')] } satisfies MayflyListItem,
      ...row.hint === undefined ? [] : [line(`${row.id}.hint`, [span('  ⎿ ', 'muted'), span(row.hint, 'muted')])],
      ...(row.summary ?? []).map((text, index) => line(`${row.id}.summary.${String(index)}`, [span(index === 0 ? '  ⎿ ' : '    ', 'muted'), span(text, 'muted')], { wrap: true, hang: 4 })),
      ...row.more === undefined ? [] : [line(`${row.id}.more`, [span('    '), span(row.more, 'muted')])],
    ]
    case 'error': return [line(row.id, [span('✗ ', 'danger'), span(row.text, 'danger')], { wrap: true, hang: 2 })]
    case 'interrupted': return [line(row.id, [span(row.text, 'warning')], { disabled: true })]
    case 'goal-change': return [line(row.id, [span(row.mark === '' ? '  ' : `${row.mark} `, row.tone), span(row.text, row.tone === 'muted' ? 'muted' : 'default')], { wrap: true, hang: 2 })]
    // The rule spans the stream between the margins (two columns each side), with the label in its middle.
    case 'goal-round':
    case 'new-messages': return [{ id: row.id, label: row.text, body: ui.divider({ label: row.text, align: 'center', inset: GUTTER_COLUMNS, tone: 'muted' }), bodyAlways: true, bodyLead: [span('')], disabled: true }]
    case 'note': return [line(row.id, [span(row.text, 'muted')])]
  }
}

/** The rows the new-messages rule adds to the stream: its own line and the blank row that separates it from the block below. */
export const NEW_MESSAGES_ROWS = 2

/** A row's frozen items, kept while the row's facts keep their identity. */
const rowCache = new WeakMap<StreamRow, readonly MayflyListItem[]>()

function itemsOf(row: StreamRow): readonly MayflyListItem[] {
  let items = rowCache.get(row)
  if (items === undefined) {
    items = freezeWire(rowItems(row))
    rowCache.set(row, items)
  }
  return items
}

/** The blank row before a row, kept by the row's facts. */
const rowGapCache = new WeakMap<StreamRow, MayflyListItem>()

function rowGap(row: StreamRow): MayflyListItem {
  let item = rowGapCache.get(row)
  if (item === undefined) {
    item = freezeWire(blank(`${row.id}.gap`))
    rowGapCache.set(row, item)
  }
  return item
}

/** The blank row that opens a turn after the first. */
const gapCache = new WeakMap<StreamTurn, MayflyListItem>()

function blankBetween(turn: StreamTurn): MayflyListItem {
  let item = gapCache.get(turn)
  if (item === undefined) {
    item = freezeWire(blank(`${turn.id}.gap`))
    gapCache.set(turn, item)
  }
  return item
}

/** The closing row of a turn that has ended, behind a blank row, by turn facts. */
const closingCache = new WeakMap<StreamTurn, readonly MayflyListItem[]>()

function closingOf(turn: StreamTurn): readonly MayflyListItem[] {
  if (turn.closing === undefined) return []
  let items = closingCache.get(turn)
  if (items === undefined) {
    items = freezeWire([blank(`${turn.id}.end.gap`), line(`${turn.id}.end`, [span('✻ ', 'muted'), span(turn.closing, 'muted')], { disabled: true })])
    closingCache.set(turn, items)
  }
  return items
}

/**
 * The message a queued row's item stands for.
 * @param itemId - the id of a list item the stream drew.
 * @returns the inbox message's id, or `undefined` for any other item (a queued row's gap is not a row).
 */
export function queuedIdOf(itemId: string): string | undefined {
  return itemId.startsWith('queued.') && !itemId.endsWith('.gap') ? itemId.slice('queued.'.length) : undefined
}

const queuedCache = new WeakMap<StreamQueued, readonly MayflyListItem[]>()

function queuedItems(message: StreamQueued): readonly MayflyListItem[] {
  let items = queuedCache.get(message)
  if (items === undefined) {
    items = freezeWire([blank(`queued.${message.id}.gap`), promptItem(`queued.${message.id}`, message.text, message.open, message.suffix)])
    queuedCache.set(message, items)
  }
  return items
}

/**
 * The number of the newest turn the stream holds, for the `N new turns` tally of a view scrolled away from its tail: the
 * screen compares it over time, so the tally counts the turns of the agent loop that began below the view, never the
 * rows, tool calls, or message blocks inside one.
 * @param facts - the facts the stream was built from.
 * @returns the newest turn's number, or 0 with no turn.
 */
export function latestTurnOf(facts: TranscriptViewFacts): number {
  return facts.turns.reduce((latest, turn) => Math.max(latest, turn.number), 0)
}

/**
 * The stream as a browse list.
 * @param facts - the turns, in order, and the messages queued behind them.
 * @returns the list node; its items keep their identity while their facts do.
 */
/**
 * The items with every id unique: the list node is refused whole when two items share an id, which would blank the
 * whole stream for one repeated id. A repeat takes a numbered id, so the stream draws and the rest keep their identity.
 */
function withUniqueIds(items: MayflyListItem[]): MayflyListItem[] {
  const seen = new Set<string>()
  let repeated = false
  for (const item of items) {
    if (seen.has(item.id)) { repeated = true; break }
    seen.add(item.id)
  }
  if (!repeated) return items
  const used = new Set<string>()
  return items.map((item) => {
    let id = item.id
    for (let copy = 2; used.has(id); copy += 1) id = `${item.id}~${String(copy)}`
    used.add(id)
    return id === item.id ? item : freezeWire({ ...item, id })
  })
}

/** The ids the stream's controls carry: the list the cursor walks, and the hidden keys scoped to it. */
export const STREAM = Object.freeze({
  list: 'stream', keys: 'stream.keys', copy: 'copy', copyRaw: 'copy-raw', open: 'open',
  queuedEdit: 'queued-edit', queuedSteer: 'queued-steer', queuedCancel: 'queued-cancel', queuedUndo: 'queued-undo',
  findDown: 'find-down', findUp: 'find-up', matchPrev: 'match-prev', matchNext: 'match-next', matchAgain: 'match-again', matchBack: 'match-back',
  prevTurn: 'prev-turn', nextTurn: 'next-turn', top: 'top', bottom: 'bottom', leave: 'leave', feedback: 'feedback',
})

/** Where the stream's cursor is sent from outside: the newest row when the reader moves focus up into the stream. */
interface StreamCursor {
  /** Changes every time the cursor is sent; the list moves it once per value. */
  readonly rev: number
  /** The rows to land on, the first that the stream draws; the newest row when none is given or none is drawn. */
  readonly ids?: readonly string[]
}

interface CachedTranscriptView {
  readonly cursor: string
  readonly highlight: string
  readonly node: MayflyListNode
  stream?: MayflyUiNode
}

/** The list a facts object last produced, by the cursor and highlight that can change its focus row. */
const viewCache = new WeakMap<TranscriptViewFacts, CachedTranscriptView>()

function cursorKey(cursor: StreamCursor | undefined): string {
  return cursor === undefined ? '' : `${String(cursor.rev)}:${cursor.ids?.join('\0') ?? '*'}`
}

function highlightKey(highlight: MayflyListHighlight | undefined): string {
  return highlight === undefined ? '' : `${highlight.pattern}\0${String(highlight.caseSensitive === true)}\0${String(highlight.current ?? -1)}`
}

export function TranscriptView(facts: TranscriptViewFacts, cursor?: StreamCursor, highlight?: MayflyListHighlight): MayflyListNode {
  const cursorValue = cursorKey(cursor)
  const highlightValue = highlightKey(highlight)
  const cached = viewCache.get(facts)
  if (cached !== undefined && cached.cursor === cursorValue && cached.highlight === highlightValue) return cached.node
  const items: MayflyListItem[] = []
  const rowIds = new Set<string>()
  const ambiguous = new Set<string>()
  const reserved = new Set(facts.turns.flatMap(turn => [...turn.rows, ...turn.after ?? []].map(row => row.id)))
  const occurrence = (row: StreamRow): StreamRow => {
    let id = row.id
    for (let copy = 2; rowIds.has(id); copy += 1) {
      id = `${row.id}~${String(copy)}`
      while (reserved.has(id)) id += '~'
    }
    rowIds.add(id)
    if (id !== row.id) ambiguous.add(id)
    return id === row.id ? row : { ...row, id }
  }
  const parts = (row: StreamRow): readonly MayflyListItem[] => ambiguous.has(row.id)
    ? itemsOf(row).map(item => freezeWire({ ...item, disabled: true }))
    : itemsOf(row)
  facts.turns.forEach((turn, index) => {
    if (index > 0) items.push(blankBetween(turn))
    turn.rows.forEach((row, position) => {
      row = occurrence(row)
      // Every row is a block of its own, and a blank row separates two blocks.
      if (position > 0) items.push(rowGap(row))
      items.push(...parts(row))
    })
    items.push(...closingOf(turn))
    turn.after?.forEach((row) => {
      row = occurrence(row)
      items.push(rowGap(row), ...parts(row))
    })
  })
  for (const message of facts.queued) items.push(...queuedItems(message))
  const unique = withUniqueIds(items)
  const drawn = new Set(unique.filter(item => item.disabled !== true).map(item => item.id))
  // Sent to the rows it names; a row that is no longer drawn leaves the cursor where it is, and only a bare entry lands on the newest.
  const target = cursor === undefined ? undefined : cursor.ids === undefined ? unique.findLast(item => item.disabled !== true)?.id : cursor.ids.find(id => drawn.has(id))
  const node = ui.list({
    id: STREAM.list, role: 'browse', marker: 'band', acceptVerb: 'expand', hintLabel: 'stream', items: unique,
    ...target === undefined ? {} : { focusItem: { id: target, rev: cursor!.rev } },
    ...highlight === undefined ? {} : { highlight },
  })
  viewCache.set(facts, { cursor: cursorValue, highlight: highlightValue, node })
  return node
}

/**
 * The row the stream's cursor was sent to, by the node {@link TranscriptStream} built.
 * @param node - the stream's node.
 * @returns the item id, or `undefined` when no cursor was sent.
 */
export function streamTarget(node: MayflyUiNode): string | undefined {
  const list = node.kind === 'stack' ? node.children[0]?.node : node
  return list?.kind === 'list' ? list.focusItem?.id : undefined
}

/**
 * The stream with its keys: the list, and the hidden actions that copy the row under the cursor and open it in the
 * editor, which the hint row names only while the stream has focus.
 * @param facts - the turns, in order, and the messages queued behind them.
 * @param cursor - where to send the cursor, when the reader just moved focus into the stream.
 * @param highlight - the text a search is looking for, drawn reversed wherever it shows.
 * @returns the node the conversation slot shows.
 */
export function TranscriptStream(facts: TranscriptViewFacts, cursor?: StreamCursor, highlight?: MayflyListHighlight): MayflyUiNode {
  const cursorValue = cursorKey(cursor)
  const highlightValue = highlightKey(highlight)
  const cached = viewCache.get(facts)
  if (cached !== undefined && cached.cursor === cursorValue && cached.highlight === highlightValue && cached.stream !== undefined) return cached.stream
  const node = TranscriptView(facts, cursor, highlight)
  const stream = ui.stack.column([node, STREAM_KEYS])
  viewCache.get(facts)!.stream = stream
  return stream
}

/** The hidden actions of the stream: one frozen node, since nothing in it depends on the facts. */
const STREAM_KEYS: MayflyUiNode = ui.actions({
  id: STREAM.keys,
  scope: STREAM.list,
  items: [
    { id: STREAM.copy, semantic: 'copy', label: 'Copy', hintLabel: 'copy · Shift+C JSON', hidden: true },
    { id: STREAM.open, semantic: 'external', label: 'Open in editor', hintLabel: 'open in editor', hidden: true },
  ],
})
