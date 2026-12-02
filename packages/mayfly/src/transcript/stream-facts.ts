import type { MayflyDecisionRequest } from '../core/types.ts'
import { textOf, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { sanitizePluginText } from '../core/plugin-view.ts'
import { countWork, type MayflyWorkCounters } from '../core/ui-work-counters.ts'
import type { MayflyTranslate } from '../frontend/locale.ts'
import { materializeTranscriptEntries, type CommandCallModel, type ReadCallModel, type SearchCallModel, type TranscriptEntryModel, type TranscriptModel, type TranscriptTurnModel } from '../frontend/models.ts'
import { queuedIdOf, type StreamMood, type StreamQueued, type StreamRow, type StreamTurn, type TranscriptViewFacts } from '../components/transcript-view.ts'
import { compactElapsedMs } from './agent-presentation.ts'
import { openTurns, type Disclosure } from './disclosure.ts'
import { buildDisplay, runningTurnOf, type DisplayItem, type EntryItem, type ProcessTitleItem, type TurnHeaderItem } from './process-groups.ts'
import { diffStat, elapsedText } from './process-activity.ts'
import { callsOf, reasonBlocks, runKey, standardRow, verboseRow, type Call, type CallExpansion, type CallFacts, type SpawnedChildren } from './tool-calls.ts'
import { kindOf, ownerViewOf } from './tool-kinds.ts'
import type { TranscriptPresentationSnapshot } from './presentation-policy.ts'
import { ellipsize } from './present.ts'
import { partText, type CopyMode, type RowPart } from './row-text.ts'
import { contextPercent, formatTokens } from './status-context-model.ts'
import { COMPACTION_DRAIN_MS, type CompactionFacts } from '../components/compaction-row.ts'
import type { ApprovalMark, CompactionMark } from '@ephemeral-ai/mayfly-host/types'
import type { TranscriptCompactionModel } from '../frontend/models.ts'

/** Characters of a salient argument kept on a row. */
const PREVIEW_MAX_CHARS = 80

/** Characters of a one-line reasoning row kept in its facts: the row clips to the width it is given. */
const REASONING_LINE_MAX_CHARS = 400

type Entry = TranscriptModel['entries'][number]

/** Whether two readonly arrays hold the same elements by identity. */
function sameIdentities<Value>(left: readonly Value[], right: readonly Value[]): boolean {
  // Each pass constructs the compared turn and queue arrays; their elements retain identity.
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) if (left[index] !== right[index]) return false
  return true
}

/** A run of adjacent semantic entries of one turn, as a range of the bounded entries. */
interface TurnSegment {
  readonly turn: number
  readonly start: number
  readonly end: number
}

/** A canonical node, which always shows, and its position among the bounded entries. */
interface TurnNote {
  readonly index: number
  readonly entry: Entry
}

/**
 * The turn index of one durable entry array: the bounded entries without the live step's own thinking and answer, the
 * turns in order, the runs of each turn, and the canonical nodes. Built once per `(entries identity, live turn, live
 * step)`; a durable publish gets a new entries array and rebuilds it, while a live-only publish reuses it.
 */
interface TurnIndex {
  /** The durable array the index was built from. */
  readonly source: TranscriptModel['entries']
  /** The live turn and step the bounded entries were taken for. */
  readonly liveKey: string
  /** The bounded entries: the durable entries without the live step's thinking and answer. */
  readonly entries: readonly Entry[]
  /** The semantic turns in first-appearance order, then the live turn when it is new (a Set's order). */
  readonly turns: readonly number[]
  /** Adjacent semantic entries of one turn, in order. */
  readonly segments: readonly TurnSegment[]
  /** Canonical nodes, in order. */
  readonly notes: readonly TurnNote[]
  /** The segments of each turn, so a window names its turns rather than scanning every entry. */
  readonly byTurn: ReadonlyMap<number, readonly TurnSegment[]>
}

/** What one pass reads besides the model. */
export interface StreamInputs {
  readonly policy: TranscriptPresentationSnapshot
  /** What the reader opened beyond the level: Ctrl-O's reach, single turns and rows, the turns a search holds open. */
  readonly disclosure: Disclosure
  /** Whether a running turn keeps its header (a view without an activity row). */
  readonly liveTurnHeader: boolean
  readonly t: MayflyTranslate
  /** The time, which a call that still runs measures its own against. */
  readonly now: number
  /** The messages the user typed while the agent works, each in the lane of the inbox that holds it. */
  readonly queued: readonly { readonly id: string, readonly text: string, readonly lane: 'turn' | 'step' }[]
  /** The requests waiting on the user, in the order they were asked: the first is the one on the card, and its call is the request block. */
  readonly requests?: readonly MayflyDecisionRequest[]
  /** How each approval put to the user ended, from the session's audit events. */
  readonly approvals?: readonly ApprovalMark[]
  /** The children the displayed conversation spawned, which a spawn's line follows. */
  readonly children?: SpawnedChildren
  /** The displayed Session's working directory, which a path under it is shown against. */
  readonly cwd?: string
  /** The context occupancy around each recent compaction, for its bar. */
  readonly compactions?: readonly CompactionMark[]
  /** The selected Agent's context window and occupancy, for a compaction whose marks have not landed. */
  readonly contextWindow?: number
  readonly contextTokens?: number
  /** Where each image attachment's reference is kept for the byte loader, by attachment id. */
  readonly imageRefs?: Map<string, { readonly attachmentId: string, readonly mediaType: string }>
  /** The rating the user gave each finalized assistant message, by message id. */
  readonly feedback?: ReadonlyMap<string, 'positive' | 'negative'>
}

/** The sanitized text of an entry, kept by the entry's identity: a settled answer is sanitized once, not on every publish. */
const sanitizedText = new WeakMap<object, string>()

function sanitizedOf(entry: { readonly text: string }): string {
  let text = sanitizedText.get(entry)
  if (text === undefined) {
    text = sanitizePluginText(entry.text)
    sanitizedText.set(entry, text)
  }
  return text
}

function isSemantic(entry: Entry): entry is TranscriptEntryModel {
  return entry.kind.startsWith('transcript-')
}

/** The wall-clock time a turn started, as `HH:MM` in the local zone. */
export function clockTime(ms: number): string {
  const date = new Date(ms)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

function firstLine(text: string, max = PREVIEW_MAX_CHARS): string | undefined {
  const line = text.split('\n').find(candidate => candidate.trim() !== '')
  return line === undefined ? undefined : ellipsize(sanitizePluginText(line.trim()), max)
}

/** Whether two values hold the same facts: rows carry lists of plain records, so equality reaches into them. */
function sameValue(x: unknown, y: unknown): boolean {
  if (x === y) return true
  if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false
  // Typed row facts give each field one shape; their discriminants distinguish record variants before recursion.
  const a = x as Record<string, unknown>
  const b = y as Record<string, unknown>
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => sameValue(a[key], b[key]))
}

/** A row that is a block of its own after the turn it followed. */
function isTrailing(row: StreamRow): boolean {
  return row.kind === 'compaction' && row.trailing === true
}

function sameRow(left: StreamRow, right: StreamRow): boolean {
  return sameValue(left, right)
}

/** What a stream row stands for: the turn it sits in and the entries (or calls of them) it draws. */
type RowOwner = {
  /** Entry ids, or the ids of calls inside group entries (`<entry>:<call>`). */
  readonly parts: readonly string[]
  /** A run's head or one of its calls: the run's id and the ids of the calls it holds, so Enter opens a call without leaving the run. */
  readonly run?: { readonly head: string, readonly calls: readonly string[] }
  /** The view that has this row's detail, so Enter moves there rather than opening the row. */
  readonly view?: string
} & (
  /** Headers and titles always stand for their own turn; canonical entry notes may stand outside one. */
  | { readonly kind: 'header' | 'title', readonly turn: number }
  | { readonly kind: 'entries', readonly turn: number | undefined }
)

/** Builds the facts of one conversation view and keeps the rows of its settled turns by identity. */
export class StreamFacts {
  private owners = new Map<string, RowOwner>()
  private model: TranscriptModel | null = null
  private rows = new Map<string, StreamRow>()
  private turns = new Map<string, StreamTurn>()
  private queued = new Map<string, StreamQueued>()
  /** The turns Ctrl-O reached on the last pass. */
  private reached: ReadonlySet<number> = new Set()
  /** The last durable entry array mapped to its turn index; one entry, because the displayed view publishes one model at a time. */
  private index: TurnIndex | undefined
  /** The last facts object, reused when an unchanged pass produced the same turns and queued rows by identity. */
  private lastFacts: { readonly turns: readonly StreamTurn[], readonly queued: readonly StreamQueued[], readonly facts: TranscriptViewFacts } | undefined

  /** @param counters - optional work sink; production constructs without one. */
  constructor(private readonly counters?: MayflyWorkCounters) {}

  /** Forget every kept row (a locale or policy change rewrites texts under the same ids). */
  reset(): void {
    this.rows = new Map()
    this.turns = new Map()
    this.queued = new Map()
    this.index = undefined
  }

  /**
   * Map one model to the stream's facts.
   * @param model - the displayed conversation, or `null` when none is attached.
   * @param inputs - the policy, disclosure state, translator, and queued messages of this pass.
   * @returns the turns in order and the messages queued behind them.
   */
  build(model: TranscriptModel | null, inputs: StreamInputs): TranscriptViewFacts {
    if (model !== null) {
      const entries = this.uniqueEntriesOf(model.entries)
      if (entries !== model.entries) model = { ...model, entries }
    }
    const rows = new Map<string, StreamRow>()
    const turns = new Map<string, StreamTurn>()
    const queued = new Map<string, StreamQueued>()
    const owners = new Map<string, RowOwner>()
    this.reached = new Set()
    const nextTurns = model === null ? [] : this.turnsOf(model, inputs, rows, turns, owners)
    const nextQueued = this.queuedOf(inputs, queued)
    const previous = this.lastFacts
    const facts: TranscriptViewFacts = previous !== undefined && sameIdentities(previous.turns, nextTurns) && sameIdentities(previous.queued, nextQueued)
      ? previous.facts
      : { turns: nextTurns, queued: nextQueued }
    if (facts !== previous?.facts) this.lastFacts = { turns: nextTurns, queued: nextQueued, facts }
    this.owners = owners
    this.model = model
    this.rows = rows
    this.turns = turns
    this.queued = queued
    return facts
  }

  private readonly uniqueEntries = new WeakMap<object, TranscriptModel['entries']>()

  /** Give each durable occurrence its own identity before grouping, ownership, disclosure and copy are derived. */
  private uniqueEntriesOf(source: TranscriptModel['entries']): TranscriptModel['entries'] {
    const cached = this.uniqueEntries.get(source)
    if (cached !== undefined) return cached
    const reserved = new Set(source.filter(isSemantic).map(entry => entry.id))
    const seen = new Set<string>()
    let changed = false
    const result = source.map(entry => {
      if (!isSemantic(entry)) return entry
      let id = entry.id
      for (let copy = 2; seen.has(id); copy += 1) {
        id = `${entry.id}~${String(copy)}`
        while (reserved.has(id)) id += '~'
      }
      seen.add(id)
      if (id === entry.id) return entry
      changed = true
      return { ...entry, id }
    })
    const entries = changed ? result : source
    this.uniqueEntries.set(source, entries)
    return entries
  }

  /**
   * The turns Ctrl-O reached on the last pass (the newest few), for Enter on a header to flip a turn from how it was drawn.
   * @returns the turn numbers.
   */
  reach(): ReadonlySet<number> {
    return this.reached
  }

  /**
   * Which lane of the inbox holds a queued message.
   * @param id - the inbox message's id.
   * @returns the lane, or `undefined` once the message left the inbox.
   */
  queuedLane(id: string): 'turn' | 'step' | undefined {
    return this.queued.get(id)?.lane
  }

  /**
   * The durable message id of the finalized assistant answer an item draws, for feedback on it.
   * @param itemId - the answer row's id, or its feedback mark's id.
   * @returns the message id, or `undefined` for any other row and for an answer still being written.
   */
  assistantMessageIdOf(itemId: string): string | undefined {
    const row = this.rows.get(itemId) ?? (itemId.endsWith('.feedback') ? this.rows.get(itemId.slice(0, -'.feedback'.length)) : undefined)
    return row?.kind === 'answer' ? row.messageId : undefined
  }

  private intern(row: StreamRow, kept: Map<string, StreamRow>): StreamRow {
    const previous = this.rows.get(row.id)
    let result = previous !== undefined && sameRow(previous, row) ? previous : row
    if (result === row && previous?.kind === 'tool' && row.kind === 'tool'
      && previous.command !== undefined && row.command !== undefined && sameValue(previous.command, row.command)) {
      result = { ...row, command: previous.command }
    } else if (result === row && previous?.kind === 'tools' && row.kind === 'tools') {
      let reused = false
      const items = row.items.map((item, index) => {
        const prior = previous.items[index]
        if (prior?.command === undefined || item.command === undefined || !sameValue(prior.command, item.command)) return item
        reused = true
        return { ...item, command: prior.command }
      })
      if (reused) result = { ...row, items }
    }
    kept.set(row.id, result)
    return result
  }

  private queuedOf(inputs: StreamInputs, kept: Map<string, StreamQueued>): readonly StreamQueued[] {
    const suffixes = { turn: inputs.t('⏎ queued'), step: inputs.t('⏎ steering') }
    // The inbox can hold a message twice (a step's and a turn's queue); the stream shows it once.
    return inputs.queued.filter((message, index) => inputs.queued.findIndex(other => other.id === message.id) === index).map((message) => {
      const next: StreamQueued = { id: message.id, text: sanitizePluginText(message.text), suffix: suffixes[message.lane], lane: message.lane, open: inputs.disclosure.rows.has(`queued.${message.id}`) }
      const previous = this.queued.get(message.id)
      const result = previous !== undefined && previous.text === next.text && previous.suffix === next.suffix && previous.open === next.open ? previous : next
      kept.set(message.id, result)
      return result
    })
  }

  private turnsOf(model: TranscriptModel, inputs: StreamInputs, kept: Map<string, StreamRow>, keptTurns: Map<string, StreamTurn>, owners: Map<string, RowOwner>): StreamTurn[] {
    const { policy } = inputs
    const live = model.live
    const liveEntries = live?.entries ?? []
    const index = this.indexOf(model)
    const turnNumbers = index.turns
    const visible = new Set([...turnNumbers.slice(-policy.windowTurns), ...inputs.disclosure.forced])
    const entries = visibleEntries(index, visible)
    const reach = new Set(turnNumbers.slice(-policy.expandTurns))
    this.reached = reach
    const runnable = new Set<string>()
    for (const entry of [...entries, ...liveEntries]) {
      if (!isSemantic(entry)) continue
      if (isToolLike(entry) && !isUnmerged(entry)) runnable.add(entry.id)
      if (inputs.imageRefs !== undefined) {
        if (entry.kind === 'transcript-read-group') {
          for (const read of entry.reads) {
            if (read.image?.attachmentId !== undefined) {
              inputs.imageRefs.set(read.image.attachmentId, { attachmentId: read.image.attachmentId, mediaType: read.image.mediaType })
            }
          }
        } else if (entry.kind === 'transcript-tool' && entry.images !== undefined) {
          for (const image of entry.images) {
            if (image.attachmentId !== undefined) {
              inputs.imageRefs.set(image.attachmentId, { attachmentId: image.attachmentId, mediaType: image.mediaType })
            }
          }
        }
      }
    }
    const asked = { ...requestOf(inputs.requests, inputs.approvals, inputs.children), ...inputs.cwd === undefined ? {} : { cwd: inputs.cwd } }
    const display = buildDisplay({
      entries: [...entries, ...liveEntries],
      policy: policy.process,
      runningTurn: runningTurnOf(model, entries),
      turns: model.turns,
      open: openTurns(inputs.disclosure, reach),
      // A call of a tool that merges into runs opens in place inside its run, so it keeps its tier (it must not leave the run).
      rows: new Set([...inputs.disclosure.rows].filter(id => !runnable.has(id))),
      // While the reach is open, Ctrl-O closes it: no turn may name the key as the one that opens it.
      scope: inputs.disclosure.recent ? new Set() : reach,
      flat: model.streaming === undefined,
      runningHeader: inputs.liveTurnHeader,
      waiting: new Set(asked.asked.keys()),
      children: inputs.children,
    })
    const lifecycle = new Map((model.turns ?? []).map(turn => [turn.turn, turn]))
    const buckets: { readonly turn: number, readonly rows: StreamRow[] }[] = []
    let lead: StreamRow[] = []
    runsOf(display, inputs.t, inputs.now, asked).forEach((item, position) => {
      const turn = turnOf(item)
      const built = this.rowsOf(item, inputs, position, asked)
      countWork(this.counters, 'streamRowsBuilt', built.length)
      const mapped = built.map(row => this.intern(row, kept))
      if (mapped.length === 0) return
      for (const row of mapped) {
        const owner = ownerOf(item, turn, row)
        owners.set(row.id, owner)
        // The calls of a run are rows of their own: Enter on one opens that call, Enter on the head opens them all.
        if (item.kind === 'run') {
          const moves = owner.view === undefined ? {} : { view: owner.view }
          item.calls.forEach((call, index) => owners.set(`${row.id}.item.${String(index)}`, { kind: 'entries', turn, parts: [call.id], run: runOf(item), ...moves }))
        }
      }
      if (turn === undefined) {
        // A canonical node belongs with the turn it precedes, or with the last one when none follows.
        if (buckets.length === 0) lead.push(...mapped)
        else buckets.at(-1)!.rows.push(...mapped)
        return
      }
      let bucket = buckets.at(-1)
      if (bucket === undefined || bucket.turn !== turn) {
        bucket = { turn, rows: lead }
        lead = []
        buckets.push(bucket)
      }
      bucket.rows.push(...mapped)
    })
    if (lead.length > 0) {
      // Creating the first bucket consumes the lead, so remaining lead rows belong to a view with no semantic turn.
      buckets.push({ turn: -1, rows: lead })
    }
    // A request that names no call (a hook asked) has no block to become: it is a block of its own at the end of the stream.
    const nameless = inputs.requests?.[0]
    if (nameless !== undefined && nameless.callId === undefined && buckets.length > 0) {
      countWork(this.counters, 'streamRowsBuilt')
      buckets.at(-1)!.rows.push(this.intern(namelessRequestRow(nameless, inputs.requests!.filter(request => request.type === nameless.type).length, inputs.t), kept))
    }
    return buckets.map(({ turn, rows: all }) => {
      const id = `turn:${String(turn)}`
      const closing = closingOf(lifecycle.get(turn), inputs.t)
      const rows = all.filter(row => !isTrailing(row))
      const after = all.filter(isTrailing)
      const previous = this.turns.get(id)
      const same = (left: readonly StreamRow[], right: readonly StreamRow[]): boolean => left.length === right.length && left.every((row, index) => row === right[index])
      const settled = previous !== undefined && previous.closing === closing && same(previous.rows, rows) && same(previous.after ?? [], after)
      const result: StreamTurn = settled ? previous : { id, number: Math.max(0, turn), rows, ...(closing === undefined ? {} : { closing }), ...after.length === 0 ? {} : { after } }
      keptTurns.set(id, result)
      return result
    })
  }

  /**
   * The turn index of the model's durable entries, built once per entries identity and live turn and step. A durable
   * publish copies the array and rebuilds it; a live-only publish reuses it.
   */
  private indexOf(model: TranscriptModel): TurnIndex {
    const live = model.live
    const liveKey = live === undefined ? '' : `${String(live.turn)}:${String(live.step)}`
    const cached = this.index
    if (cached !== undefined && cached.source === model.entries && cached.liveKey === liveKey) return cached
    const entries = live === undefined ? model.entries : model.entries.filter(entry => !((entry.kind === 'transcript-thinking' || entry.kind === 'transcript-assistant')
      && entry.turn === live.turn && entry.step === live.step))
    const turns: number[] = []
    const segments: TurnSegment[] = []
    const notes: TurnNote[] = []
    const byTurn = new Map<number, TurnSegment[]>()
    let open: { readonly turn: number, readonly start: number } | undefined
    const close = (end: number): void => {
      if (open === undefined) return
      const segment: TurnSegment = { turn: open.turn, start: open.start, end }
      segments.push(segment)
      const list = byTurn.get(open.turn)
      if (list === undefined) byTurn.set(open.turn, [segment])
      else list.push(segment)
      open = undefined
    }
    entries.forEach((entry, position) => {
      if (!isSemantic(entry)) {
        close(position)
        notes.push({ index: position, entry })
        return
      }
      if (open !== undefined && open.turn === entry.turn) return
      close(position)
      if (!byTurn.has(entry.turn)) turns.push(entry.turn)
      open = { turn: entry.turn, start: position }
    })
    close(entries.length)
    // The live turn is the newest in a chronological model, but a stale overlay can be behind a durable turn: add it only
    // when a segment has not already placed it, which keeps the Set order the old turn list had.
    if (live !== undefined && !byTurn.has(live.turn)) turns.push(live.turn)
    const index: TurnIndex = { source: model.entries, liveKey, entries, turns, segments, notes, byTurn }
    this.index = index
    return index
  }

  /**
   * The row that draws one entry or one call, for a search to land on: a call of a run is its own row, under the head.
   * @param part - an entry id, or a call id (`<entry>:<call>`).
   * @returns the row's id, or `undefined` when the stream draws nothing for it (a reasoning hidden by the level).
   */
  rowOf(part: string): string | undefined {
    let found: string | undefined
    let size = Number.POSITIVE_INFINITY
    for (const [id, owner] of this.owners) {
      if (owner.kind !== 'entries' || owner.parts.length >= size || !owner.parts.includes(part)) continue
      found = id
      size = owner.parts.length
    }
    return found
  }

  /**
   * What the row an item id belongs to stands for. An item id is its row's id, or the row's id and a suffix after a dot
   * (a body, a gap, a more line); the closing line of a turn is `turn:N.end`.
   * @param itemId - the id of a list item the stream drew.
   * @returns the owner, or `undefined` for an item no entry stands behind (a queued message, a blank row).
   */
  locate(itemId: string): RowOwner | undefined {
    const direct = this.owners.get(itemId)
    if (direct !== undefined) return direct
    let found: RowOwner | undefined
    let length = -1
    for (const [id, owner] of this.owners) {
      if (id.length > length && itemId.startsWith(`${id}.`)) { found = owner; length = id.length }
    }
    if (found !== undefined) return found
    const end = /^turn:(-?\d+)\.end$/u.exec(itemId)
    return end === null ? undefined : { kind: 'header', turn: Number(end[1]), parts: [] }
  }

  /**
   * The content behind an item, in one form: what its parts say as a person reads it, or the model's JSON. A header, a
   * title, and the closing line stand for their whole turn.
   * @param itemId - the id of a list item the stream drew.
   * @param mode - `text` or `raw`.
   * @returns the text, or `undefined` when nothing stands behind the item.
   */
  textOf(itemId: string, mode: CopyMode): string | undefined {
    // A queued message is not part of the session yet: its text is the same in both forms.
    const message = queuedIdOf(itemId)
    if (message !== undefined) return this.queued.get(message)?.text
    const parts = this.partsOf(itemId)
    if (parts === undefined) return undefined
    const texts = parts.map(part => partText(part, mode)).filter(text => text !== '')
    return mode === 'raw' && parts.length > 1 ? `[\n${texts.join(',\n')}\n]` : texts.join('\n\n')
  }

  private partsOf(itemId: string): readonly RowPart[] | undefined {
    const owner = this.locate(itemId)
    const model = this.model
    if (owner === undefined || model === null) return undefined
    const entries = materializeTranscriptEntries(model).filter(isSemantic)
    if (owner.kind !== 'entries') return entries.filter(entry => entry.turn === owner.turn).map(entry => ({ entry }))
    return owner.parts.flatMap((part): RowPart[] => {
      for (const entry of entries) {
        if (entry.id === part) return [{ entry }]
        if (!part.startsWith(`${entry.id}:`)) continue
        const callId = part.slice(entry.id.length + 1)
        const calls: readonly (ReadCallModel | SearchCallModel | CommandCallModel)[] = entry.kind === 'transcript-read-group' ? entry.reads
          : entry.kind === 'transcript-search-group' ? entry.searches : entry.kind === 'transcript-command-group' ? entry.commands : []
        const call = calls.find(candidate => candidate.callId === callId)
        if (call !== undefined) return [{ entry, call }]
      }
      return []
    })
  }

  private rowsOf(item: DisplayItem | RunUnit, inputs: StreamInputs, position: number, asked: CallFacts): readonly StreamRow[] {
    if (item.kind === 'run') {
      const groupOpen = inputs.disclosure.groups.has(item.calls[0]!.id)
      return [standardRow(item.calls, inputs.t, inputs.now, openedOf(item.calls, inputs.disclosure), inputs.cwd, groupOpen)]
    }
    if (item.kind === 'turn-header') return [headerRow(item, inputs.t)]
    if (item.kind === 'process-title') return [titleRow(item, inputs.t)]
    // A hand-built model may carry canonical nodes between its entries: their text is all the stream keeps.
    if (!isSemantic(item.entry)) return [{ kind: 'note', id: `node:${String(position)}`, text: sanitizePluginText(canonicalText(item.entry)) }]
    return entryRows(item, item.entry, inputs, asked)
  }
}

/**
 * The bounded entries the window and the forced turns show, in their original order: the visible runs of semantic
 * entries, and every canonical node between them.
 */
function visibleEntries(index: TurnIndex, visible: ReadonlySet<number>): Entry[] {
  const selected: TurnSegment[] = []
  for (const turn of visible) {
    const segments = index.byTurn.get(turn)
    if (segments !== undefined) selected.push(...segments)
  }
  selected.sort((left, right) => left.start - right.start)
  const entries: Entry[] = []
  let note = 0
  for (const segment of selected) {
    while (note < index.notes.length && index.notes[note]!.index < segment.start) entries.push(index.notes[note++]!.entry)
    for (let position = segment.start; position < segment.end; position += 1) entries.push(index.entries[position]!)
  }
  while (note < index.notes.length) entries.push(index.notes[note++]!.entry)
  return entries
}

/** The block of a request that names no call: the tool and what the asker said, waiting on the user. */
function namelessRequestRow(request: MayflyDecisionRequest, total: number, t: MayflyTranslate): StreamRow {
  const blocks = request.reason === undefined || request.reason.trim() === '' ? [] : reasonBlocks(request.reason)
  return {
    kind: 'tool',
    id: `request:${request.type}:${request.toolName}`,
    state: 'waiting',
    name: sanitizePluginText(request.toolName),
    outcome: total > 1 ? t('{index} of {total} waiting', { index: 1, total }) : t('waiting'),
    ...(blocks.length === 0 ? {} : { blocks }),
  }
}

/**
 * The request the user is being asked about, by the call it is about. Only the first request of the queue is on the card,
 * so only its call waits; the calls behind it keep running lines until their turn. Its place reads `1 of N` among the
 * requests of its own kind.
 */
function requestOf(requests: readonly MayflyDecisionRequest[] | undefined, approvals: readonly ApprovalMark[] | undefined, children: SpawnedChildren | undefined): CallFacts {
  const first = requests?.[0]
  const decided = new Map<string, 'allowed' | 'rejected'>()
  for (const mark of approvals ?? []) {
    if (mark.callId === undefined || mark.outcome === undefined) continue
    if (mark.outcome === 'allowed-once') decided.set(mark.callId, 'allowed')
    else if (mark.outcome === 'rejected') decided.set(mark.callId, 'rejected')
  }
  if (first?.callId === undefined) return { asked: new Map(), decided, ...children === undefined ? {} : { children } }
  const total = requests!.filter(request => request.type === first.type).length
  return { asked: new Map([[first.callId, { type: first.type, index: 1, total, ...(first.reason === undefined ? {} : { reason: first.reason }) }]]), decided, ...children === undefined ? {} : { children } }
}

/** What a row stands for: a run, all its calls; any other row, itself (a row's id is its entry's, or its call's). */
function ownerOf(item: DisplayItem | RunUnit, turn: number | undefined, row: StreamRow): RowOwner {
  if (item.kind === 'turn-header') return { kind: 'header', turn: item.turn, parts: [] }
  if (item.kind === 'process-title') return { kind: 'title', turn: item.turn, parts: [] }
  const view = row.kind !== 'tool' || row.state !== 'waiting' ? viewOfItem(item) : undefined
  const moves = view === undefined ? {} : { view }
  if (item.kind === 'run') return { kind: 'entries', turn, parts: item.calls.map(call => call.id), run: runOf(item), ...moves }
  return { kind: 'entries', turn, parts: [row.id], ...moves }
}

/** The view that has the detail of a spawn's or a workflow's line. */
function viewOfItem(item: EntryItem | RunUnit): string | undefined {
  if (item.kind === 'run') return ownerViewOf(item.calls[0]!.activity)
  return item.entry.kind === 'transcript-tool' ? ownerViewOf(item.entry.activity) : undefined
}

function runOf(run: RunUnit): NonNullable<RowOwner['run']> {
  return { head: run.calls[0]!.id, calls: run.calls.map(call => call.id) }
}

/** The calls of a run the reader has open: the ones opened one by one, and all of them while the run is open as a whole. */
function openedOf(calls: readonly Call[], disclosure: Disclosure): ReadonlySet<string> {
  return disclosure.groups.has(calls[0]!.id) ? new Set([...disclosure.rows, ...calls.map(call => call.id)]) : disclosure.rows
}

function turnOf(item: DisplayItem | RunUnit): number | undefined {
  if (item.kind !== 'entry') return item.turn
  return isSemantic(item.entry) ? item.entry.turn : undefined
}

/** How long a turn that has ended worked and when it was done, or `undefined` while it runs. */
function closingOf(turn: TranscriptTurnModel | undefined, t: MayflyTranslate): string | undefined {
  if (turn?.endedAt === undefined) return undefined
  const values = { duration: compactElapsedMs(turn.endedAt - turn.startedAt), time: clockTime(turn.endedAt) }
  if (turn.outcome === 'aborted' || turn.outcome === 'interrupted' || turn.outcome === 'forked') return t('Stopped after {duration} · done {time}', values)
  if (turn.outcome === 'error') return t('Failed after {duration} · done {time}', values)
  return t('Worked for {duration} · done {time}', values)
}

function headerRow(item: TurnHeaderItem, t: MayflyTranslate): StreamRow {
  let mood: StreamMood = 'done'
  let label: string
  if (item.running) {
    mood = 'running'
    label = t('Deep diving...')
  } else if (item.outcome === 'aborted' || item.outcome === 'interrupted' || item.outcome === 'forked') {
    mood = 'stopped'
    label = t('Stopped')
  } else if (item.outcome === 'error') {
    mood = 'failed'
    label = t('Failed')
  } else {
    label = ''
  }
  const counts = item.running ? [] : [
    ...(item.toolCalls === 0 ? [] : [t(item.toolCalls === 1 ? '{count} tool call' : '{count} tool calls', { count: item.toolCalls })]),
    ...(item.subagents === 0 ? [] : [t(item.subagents === 1 ? '{count} subagent' : '{count} subagents', { count: item.subagents })]),
  ]
  const hint = item.hint ? t('Ctrl+O to expand') : ''
  // A finished turn's header is what it did: the counts. How long it took is the closing row's.
  if (mood === 'done') return { kind: 'header', id: item.id, mood, open: true, label: [...counts, ...(hint === '' ? [] : [hint])].join(' · ') || t('Worked'), tail: '' }
  return { kind: 'header', id: item.id, mood, open: true, label, tail: `${counts.map(count => ` · ${count}`).join('')}${hint === '' ? '' : ` · ${hint}`}` }
}

/** The line that collects a turn's calls at the compact level: `6 tool calls · 1 subagent · 5s · +4 −2 · Ctrl+O to expand`. */
function titleRow(item: ProcessTitleItem, t: MayflyTranslate): StreamRow {
  const parts = [
    item.toolCalls === 0 ? undefined : t(item.toolCalls === 1 ? '{count} tool call' : '{count} tool calls', { count: item.toolCalls }),
    item.subagents === 0 ? undefined : t(item.subagents === 1 ? '{count} subagent' : '{count} subagents', { count: item.subagents }),
    item.durationMs === undefined ? undefined : elapsedText(item.durationMs),
    item.added === undefined ? undefined : diffStat(item.added, item.removed!),
  ].filter((part): part is string => part !== undefined)
  return {
    kind: 'title',
    id: item.id,
    text: sanitizePluginText(parts.join(' · ')),
    ...(item.failed === 0 ? {} : { failed: t('{count} failed', { count: item.failed }), ...(item.failed + item.interrupted < item.toolCalls + item.subagents ? { partial: true as const } : {}) }),
    ...(item.interrupted === 0 ? {} : { interrupted: t('{count} interrupted', { count: item.interrupted }) }),
    ...(item.hint ? { hint: t('Ctrl+O to expand') } : {}),
  }
}

function canonicalText(node: MayflyUiNode): string {
  if (node.kind === 'text') return textOf(node.content)
  return node.kind === 'code' ? textOf(node.code) : `[${node.kind}]`
}

/** A run of calls of one kind that the standard tier draws as one block, from the first call on. */
interface RunUnit {
  readonly kind: 'run'
  readonly turn: number
  readonly calls: readonly Call[]
}

type ToolEntry = Extract<TranscriptEntryModel, { readonly kind: 'transcript-tool' | 'transcript-read-group' | 'transcript-search-group' | 'transcript-command-group' }>

function isToolLike(entry: TranscriptEntryModel): entry is ToolEntry {
  return entry.kind === 'transcript-read-group' || entry.kind === 'transcript-search-group' || entry.kind === 'transcript-command-group'
    || entry.kind === 'transcript-tool'
}

/** A tool whose calls never share a run (an edit or a write): each is its own open block at the standard tier. */
function isUnmerged(entry: TranscriptEntryModel): boolean {
  return entry.kind === 'transcript-tool' && !kindOf(entry.activity).mergeable
}

/**
 * The display plan with the tool entries of the standard tier gathered into runs: consecutive calls of one kind, whatever
 * entries they came in, are one block. Anything else (a reasoning, an answer, a file change, a header) ends the run, and
 * a call that still runs is a line of its own and ends it.
 */
function runsOf(display: readonly DisplayItem[], t: MayflyTranslate, now: number, asked: CallFacts): readonly (DisplayItem | RunUnit)[] {
  const units: (DisplayItem | RunUnit)[] = []
  let run: { turn: number, calls: Call[] } | undefined
  const flush = (): void => {
    if (run !== undefined) units.push({ kind: 'run', turn: run.turn, calls: run.calls })
    run = undefined
  }
  for (const item of display) {
    if (item.kind === 'entry' && item.tier === 'standard' && isSemantic(item.entry) && isToolLike(item.entry) && !isUnmerged(item.entry)) {
      for (const call of callsOf(item.entry, t, now, asked)) {
        // A call that waits on the user is a block of its own, open, and ends the run.
        if (call.state === 'waiting') {
          flush()
          units.push({ kind: 'run', turn: item.entry.turn, calls: [call] })
          continue
        }
        if (run !== undefined && runKey(run.calls[0]!) !== runKey(call)) flush()
        if (run === undefined) run = { turn: item.entry.turn, calls: [] }
        run.calls.push(call)
      }
      continue
    }
    flush()
    units.push(item)
  }
  flush()
  return units
}

/** The rows of one entry: none for an empty one, one per call for a tool, group, or run of calls drawn as verbose blocks. */
function entryRows(item: EntryItem, entry: TranscriptEntryModel, inputs: StreamInputs, asked: CallFacts): readonly StreamRow[] {
  if (isToolLike(entry)) {
    // At the compact level a call in flight is its line alone, and one that waits on the user stays open; what has settled is
    // the title's, but for a failure, which keeps its line and opens from it.
    const calls = callsOf(entry, inputs.t, inputs.now, asked)
    return (item.tier === 'compact' ? calls.filter(call => call.state === 'pending' || call.state === 'waiting' || call.state === 'error') : calls).map((call) => {
      const expansion: CallExpansion = inputs.disclosure.rows.has(call.id) ? 'full' : item.expanded ? 'turn' : 'closed'
      return verboseRow(call, expansion, inputs.t, expansion !== 'closed' && call.state === 'error' ? 'verbose' : item.tier ?? 'verbose', inputs.cwd)
    })
  }
  const row = entryRow(item, entry, inputs)
  return row === undefined ? [] : [row]
}

/** Rows of a reasoning block that is still being written, by tier. */
const REASONING_ROWS = { standard: 3, verbose: 8, open: 40 } as const

/** The block of reasoning, in flight or settled: its line, and its rows by tier (the last ones while it is written, the first once it is done; a pending one has no time, a settled one its duration). */
function reasoningRow(item: EntryItem, entry: Extract<TranscriptEntryModel, { readonly kind: 'transcript-thinking' }>, label: string, pending: boolean, t: MayflyTranslate): StreamRow {
  const lines = entry.text.split('\n').map(line => line.trim()).filter(line => line !== '')
  const cap = item.tier === 'compact' ? 0 : item.expanded ? REASONING_ROWS.open : item.tier === 'standard' ? REASONING_ROWS.standard : REASONING_ROWS.verbose
  // While the model thinks the block shows the end of it, what it has just reached; once it is done, the start.
  const rows = (cap === 0 ? [] : pending ? lines.slice(-cap) : lines.slice(0, cap)).map(line => ellipsize(sanitizePluginText(line), REASONING_LINE_MAX_CHARS))
  const left = lines.length - rows.length
  const rest = left > 0 && cap > 0 ? `${t(pending ? '… +{count} earlier' : '… +{count} more', { count: left })}${item.expanded ? '' : t(' · Ctrl+O')}` : undefined
  return { kind: 'reasoning', id: entry.id, label, ...(pending ? { pending: true } : {}), ...(rows.length === 0 ? {} : { rows }), ...(rest === undefined ? {} : pending ? { earlier: rest } : { more: rest }) }
}

/** The longest objective a goal row carries; the row wraps within it. */
const GOAL_ROW_OBJECT_CHARS = 120

/** The row of one goal change: the mark and tone of what happened, and the words after it. */
function goalChangeRow(entry: Extract<TranscriptEntryModel, { readonly kind: 'transcript-goal-change' }>, t: MayflyTranslate): StreamRow {
  const objective = entry.objective === undefined ? '' : ellipsize(sanitizePluginText(entry.objective), GOAL_ROW_OBJECT_CHARS)
  const rounds = entry.rounds ?? 0
  const row = (mark: string, tone: 'accent' | 'muted' | 'success' | 'danger', text: string): StreamRow => ({ kind: 'goal-change', id: entry.id, mark, tone, text })
  switch (entry.operation) {
    case 'create': return row('●', 'accent', `${t('Goal set')} · ${objective}`)
    case 'edit': return row('●', 'accent', `${t('Goal edited')} · ${objective}`)
    case 'pause': return row('⏸', 'muted', t('Goal paused'))
    case 'resume': return row('●', 'accent', t('Goal resumed'))
    case 'complete': return row('✓', 'success', [t('Goal complete'), t(rounds === 1 ? '1 round' : '{count} rounds', { count: rounds }), ...entry.elapsedMs === undefined ? [] : [compactElapsedMs(entry.elapsedMs)]].join(' · '))
    case 'block': return row('✕', 'danger', `${t('Goal blocked')}${entry.blockedReason === undefined ? '' : ` · ${entry.blockedReason.code}: ${sanitizePluginText(entry.blockedReason.message)}`}`)
    case 'clear': return row('', 'muted', t('Goal cleared'))
  }
}

function entryRow(item: EntryItem, entry: Exclude<TranscriptEntryModel, ToolEntry>, inputs: StreamInputs): StreamRow | undefined {
  const { t } = inputs
  switch (entry.kind) {
    case 'transcript-user':
      return {
        kind: 'prompt',
        id: entry.id,
        text: sanitizedOf(entry),
        attachments: entry.attachments.map((image, index) => {
          if (image.kind === 'file') return {
            kind: 'file',
            attachmentId: image.attachmentId,
            alt: `${t('[file]')} ${sanitizePluginText(image.name)} · ${String(image.bytes)} B`,
          }
          inputs.imageRefs?.set(image.attachmentId, { attachmentId: image.attachmentId, mediaType: image.mediaType })
          return {
            kind: 'image',
            attachmentId: image.attachmentId,
            alt: `${t('[image]')} ${String(index + 1)}${image.name === undefined ? '' : ` · ${sanitizePluginText(image.name)}`} · ${String(image.width)}×${String(image.height)} · ${String(Math.max(1, Math.round(image.bytes / 1024)))} KB`,
          }
        }),
        open: item.expanded,
      }
    case 'transcript-assistant': {
      if (entry.text.trim() === '') return undefined
      // The Markdown body paints the unit an append reached, so a long live answer costs what its tail does.
      // Only a finalized answer has a durable message id, and so only it can carry feedback.
      const messageId = entry.streaming ? undefined : entry.messageId
      const rating = messageId === undefined ? undefined : inputs.feedback?.get(messageId)
      return {
        kind: 'answer', id: entry.id, text: sanitizedOf(entry),
        ...messageId === undefined ? {} : { messageId }, ...rating === undefined ? {} : { feedback: rating },
      }
    }
    case 'transcript-thinking': {
      if (entry.text.trim() === '') return undefined
      // The block holds the last lines of what the model thinks, and the first of what it thought, as many as the tier shows. While the model thinks the
      // activity row owns the clock; once it is done the label keeps the duration.
      const took = entry.streaming || entry.durationMs === undefined ? '' : ` · ${compactElapsedMs(Math.max(1000, entry.durationMs))}`
      return reasoningRow(item, entry, `${t('Thinking')}${took}`, entry.streaming, t)
    }
    case 'transcript-error':
      return { kind: 'error', id: entry.id, text: sanitizePluginText(entry.code === undefined ? entry.message : `${entry.message} (${entry.code})`) }
    case 'transcript-goal-change': return goalChangeRow(entry, t)
    case 'transcript-goal-round': return { kind: 'goal-round', id: entry.id, text: t('goal round {round}', { round: entry.round }) }
    case 'transcript-interrupted':
      return { kind: 'interrupted', id: entry.id, text: t('■ interrupted') }
    case 'transcript-compaction': return compactionRow(entry, inputs)
  }
}

/**
 * The estimated share of a compaction done after `elapsedMs` of summarizing. The Harness reports no progress, so the
 * share approaches 90% along a curve whose pace follows the size of the context being summarized (a larger context
 * takes longer): about 80% when the expected time has passed. The last tenth is the summary landing.
 * @param elapsedMs - time since the compaction began.
 * @param contextTokens - the context being summarized, when known.
 * @returns whole percent, 0 to 90.
 */
export function progressAt(elapsedMs: number, contextTokens: number | undefined): number {
  const expectedMs = Math.min(45_000, Math.max(4_000, 4_000 + (contextTokens ?? 20_000) * 0.2))
  return Math.min(90, Math.max(0, Math.round(90 * (1 - Math.exp(-Math.max(0, elapsedMs) / (expectedMs / 2.5))))))
}

/** How long after its summary lands the row still reads as applying: the fill takes 800 ms, and the painter starts it a frame later. */
const FILL_HOLD_MS = COMPACTION_DRAIN_MS + 200

/** Lines of the checkpoint summary shown when the row is opened. */
const SUMMARY_ROWS = 8

/** The estimate of the occupied tokens, as the session list and the status bar write it: `~148k`. */
const approx = (tokens: number): string => `~${formatTokens(tokens)}`

/**
 * One compaction as a row: the stage it is in while it runs, then what it did. The occupancy numbers are the facts' marks
 * for this compaction, so a settled row reads the same after later steps grow the context.
 */
function compactionRow(entry: TranscriptCompactionModel, inputs: StreamInputs): StreamRow {
  const { t, now } = inputs
  const compact = inputs.policy.process.compactionLine
  const mark = inputs.compactions?.find(item => item.id === entry.compactionId)
  const window = mark?.window ?? inputs.contextWindow
  const share = (tokens: number | undefined): number | undefined => window === undefined || tokens === undefined ? undefined : contextPercent(tokens, window)
  const before = share(mark?.before)
  const after = share(mark?.after)
  // The row settles only once the bar has filled: the end record follows the summary at once, but the fill takes a moment,
  // and the ✓ and the settled look must not come before the bar reaches 100%.
  const filling = entry.state === 'ok' && entry.summaryAt !== undefined && now - entry.summaryAt < FILL_HOLD_MS
  const running = entry.state === 'running' || filling
  const applying = filling || (entry.state === 'running' && entry.shadowedCount !== undefined)
  const summarized = entry.summaryAt === undefined ? undefined : progressAt(entry.summaryAt - entry.startedAt, mark?.before ?? inputs.contextTokens)
  const estimate = progressAt(now - entry.startedAt, mark?.before ?? inputs.contextTokens)
  // The share while summarizing is the estimate; once the summary has landed the bar fills from where it stood to 100.
  const percent = applying ? summarized ?? estimate : estimate
  // The share is a guess from the time spent, so it is printed only where the occupancy is known (a window); without one the bar moves unlabeled.
  const bar = { from: percent, to: applying || entry.state === 'ok' ? 100 : percent, drain: applying, rev: entry.seq, labeled: window !== undefined }
  const trigger = entry.trigger === 'auto' ? t('auto') : undefined
  const id = entry.id
  if (running) {
    const stage = applying ? t('applying') : t('summarizing')
    const elapsed = applying ? [] : [compactElapsedMs(Math.max(0, now - entry.startedAt))]
    const facts: CompactionFacts = { state: 'running', title: t('Compacting context'), compact, bar, ...window === undefined ? {} : { percent }, progress: [stage, ...elapsed], ...trigger === undefined ? {} : { trigger } }
    return { kind: 'compaction', id, facts }
  }
  if (entry.state === 'error') {
    const reason = firstLine(entry.error ?? entry.detail ?? '')
    const title = reason === undefined ? t('Compaction failed') : t('Compaction failed: {reason}', { reason })
    return { kind: 'compaction', id, facts: { state: 'error', title, compact } }
  }
  const title = entry.shadowedCount === undefined ? firstLine(entry.detail ?? t('Compacted')) ?? t('Compacted') : t('Compacted {count} items', { count: entry.shadowedCount })
  const tokens = mark?.before !== undefined && mark.after !== undefined ? `${approx(mark.before)} → ${approx(mark.after)} ${t('tokens')}`
    : entry.shadowedTokens === undefined ? undefined : `${approx(entry.shadowedTokens)} ${t('tokens')}`
  const facts: CompactionFacts = {
    state: 'ok', title, compact, bar,
    ...before === undefined || after === undefined ? {} : { change: t('context {from}% → {to}%', { from: before, to: after }) },
    ...tokens === undefined ? {} : { tokens },
    ...trigger === undefined ? {} : { trigger },
  }
  const lines = compact || entry.summary === undefined ? [] : sanitizePluginText(entry.summary).split(/\r?\n/u).map(line => line.trim()).filter(line => line !== '')
  const open = inputs.disclosure.recent || inputs.disclosure.rows.has(id) || inputs.policy.process.compactionSummary
  return {
    kind: 'compaction', id, facts,
    ...lines.length === 0 ? {} : open
      ? { summary: lines.slice(0, SUMMARY_ROWS), ...lines.length > SUMMARY_ROWS ? { more: t('… +{count} more', { count: lines.length - SUMMARY_ROWS }) } : {} }
      : { hint: t('Ctrl+O summary') },
    ...entry.trigger === 'manual' ? { trailing: true as const } : {},
  }
}
