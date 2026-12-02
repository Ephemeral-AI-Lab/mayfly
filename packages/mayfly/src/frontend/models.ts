/** Renderer-neutral frontend data. No renderer objects or async values belong here. */
import type { MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

export type Action = Readonly<{ readonly kind: string; readonly [key: string]: unknown }>
export interface ToolPresentationModel { readonly kind: 'tool'; readonly id: string; readonly name: string; readonly call?: MayflyUiNode; readonly result?: MayflyUiNode; readonly expanded?: boolean; readonly action?: Action }
export interface ThemeModel { readonly kind: 'theme'; readonly id: string; readonly name: string; readonly colors: Readonly<Record<string, string>>; readonly dark: boolean }
export interface TranscriptImageModel { readonly attachmentId: string; readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'; readonly bytes: number; readonly width: number; readonly height: number; readonly name?: string | undefined; readonly originalDimensions?: Readonly<{ readonly width: number; readonly height: number }> | undefined }
export type TranscriptAttachmentModel =
  | Readonly<TranscriptImageModel & { readonly kind: 'image' }>
  | Readonly<{ readonly kind: 'file', readonly attachmentId: string, readonly name: string, readonly bytes: number }>
interface TranscriptEntryBase {
  readonly id: string
  readonly seq: number
  readonly updatedSeq: number
  readonly turn: number
  /** Presentation revision independent of the durable event sequence. */
  readonly renderRevision?: string
}
interface TranscriptUserModel extends TranscriptEntryBase { readonly kind: 'transcript-user'; readonly text: string; readonly attachments: readonly TranscriptAttachmentModel[] }
interface TranscriptAssistantModel extends TranscriptEntryBase {
  readonly kind: 'transcript-assistant'
  readonly step: number
  readonly text: string
  readonly streaming: boolean
  /** Durable id of the finalized assistant message, which message feedback addresses; absent while streaming. */
  readonly messageId?: string | undefined
}
interface TranscriptThinkingModel extends TranscriptEntryBase {
  readonly kind: 'transcript-thinking'
  readonly step: number
  readonly text: string
  readonly streaming: boolean
  readonly outputProgress?: import('@ephemeral-ai/mayfly-host/types').OutputProgress | undefined
  /** Producer-time reasoning span once the phase has ended. */
  readonly durationMs?: number | undefined
  /** Producer time of the first reasoning delta, for a live elapsed label. */
  readonly startedAt?: number | undefined
}
/**
 * Upstream Chat process-activity vocabulary: the category one process member
 * contributes to group titles and turn counts.
 */
export type ProcessActivity = 'read' | 'readImage' | 'write' | 'search' | 'edit' | 'commands' | 'code' | 'webSearch' | 'webFetch' | 'skill' | 'subagents' | 'swarm' | 'swarmBoard' | 'swarmRead' | 'swarmWait' | 'workflow' | 'jobs' | 'todo' | 'goal' | 'questions' | 'mcp' | 'tools'
/** One turn's lifecycle times, copied from the conversation projection. */
export interface TranscriptTurnModel { readonly turn: number; readonly startedAt: number; readonly endedAt?: number | undefined; readonly outcome?: string | undefined }
/** Terminal-card facts of one command call. */
export interface TranscriptTerminalModel { readonly command: string; readonly description?: string; /** The working directory the call asked for, when it named one. */ readonly cwd?: string; readonly output?: string; readonly exitCode?: number; readonly signal?: string }
/** Web-card facts of one settled web call. */
export type TranscriptWebModel =
  | {
    readonly kind: 'search'
    readonly answer?: string
    readonly sources: readonly { readonly url: string; readonly title?: string; readonly snippet?: string; readonly publishedAt?: string }[]
    readonly truncated: boolean
  }
  | { readonly kind: 'fetch'; readonly url: string; readonly requestedUrl?: string; readonly statusCode: number; readonly truncated: boolean }
/** Generic presenter metadata preserved when a tool supplies `GenericCallView` / `GenericResultView`. */
export interface TranscriptGenericToolView {
  readonly callTitle?: string
  readonly callContent?: string
  readonly rawInput?: string
  readonly resultTitle?: string
  readonly resultContent?: string
}
/** One file of a patch: what happens to it (added, modified, deleted, renamed), where it ends up, and the lines it changes. */
export interface TranscriptPatchFileModel {
  readonly kind: 'A' | 'M' | 'D' | 'R'
  readonly path: string
  /** Where a renamed file was. */
  readonly from?: string
  readonly added: number
  readonly removed: number
  readonly hunks: readonly { readonly before: string; readonly after: string; readonly header?: string }[]
  /** Lines of the file's hunks that were cut to bound them. */
  readonly hiddenLines: number
}
/**
 * File-change facts of one settled edit or write call: the counts over the whole change, the trimmed hunks, and for a
 * write the complete new text lines.
 */
export interface TranscriptFileChangeModel {
  readonly path: string
  /** Lines the change added and removed, over the whole change. */
  readonly added: number
  readonly removed: number
  /** Edit hunks (an overwrite's too): the text of each side, with optional `@@ <context>` header. */
  readonly hunks: readonly { readonly before: string; readonly after: string; readonly header?: string }[]
  /** Changed lines the cut hunks leave out. */
  readonly hiddenLines: number
  /** Whether an edit replaced every occurrence (`replace_all: true`). */
  readonly replaceAll?: boolean
  /** A write's new text: its size, its line count, all of its lines, and whether it created the file. */
  readonly write?: { readonly bytes: number; readonly lines: number; readonly head: readonly string[]; readonly created: boolean }
  /** A patch's files, every one of them: `path` and the counts are then the first file's and the patch's. */
  readonly files?: readonly TranscriptPatchFileModel[]
}
/**
 * How the Harness cut a tool call short, from the failure code of its result: `aborted` (the user stopped it while it ran,
 * `ABORTED`), `not-started` (it never ran: `TOOL_NOT_STARTED`, or `ABORTED_BEFORE_DISPATCH`), or `unknown` (the session ended
 * while it ran, `TOOL_OUTCOME_UNKNOWN`, so its effect is not known).
 */
export type ToolInterruption = 'aborted' | 'not-started' | 'unknown'
/** Whether an interruption cancelled the call: the user stopped it or it never started, so it is neither a success nor a failure. An `unknown` outcome stays a failure. */
export function isCancelled(interruption: ToolInterruption | undefined): boolean {
  return interruption === 'aborted' || interruption === 'not-started'
}
interface TranscriptToolResultModel { readonly text: string; readonly fullText?: string; readonly isError: boolean; readonly endedAt: number; readonly interruption?: ToolInterruption }
/**
 * The presenter-card family a lone tool card belongs to, for the per-family
 * detail policy: `command` covers terminal cards, `edit` diff cards, `web`
 * web cards, and `other` everything else. Read/search calls group into their
 * own entry kinds and never carry this field.
 */
export type TranscriptToolFamily = 'command' | 'edit' | 'web' | 'other'
export interface TranscriptToolModel extends TranscriptEntryBase {
  readonly kind: 'transcript-tool'
  readonly preparing?: { readonly characters: number }
  readonly step: number
  readonly callId: string
  readonly name: string
  readonly family: TranscriptToolFamily
  /** Process category for group titles and turn counts. */
  readonly activity: ProcessActivity
  /** Bounded salient argument for live process titles (command, path, query, …). */
  readonly detail: string
  /** The presenter's call title, when the tool declares one. */
  readonly title?: string
  /** Generic presenter view facts (`GenericCallView` / `GenericResultView`), when supplied. */
  readonly generic?: TranscriptGenericToolView
  readonly terminal?: TranscriptTerminalModel
  /** What a call that executes outside a terminal card was given: a background command and its description. */
  readonly execute?: { readonly input: string; readonly note?: string }
  readonly web?: TranscriptWebModel
  /** Pictures a tool call answered with (MCP tools, resource reads, office renders, custom tools). */
  readonly images?: readonly NonNullable<ReadCallModel['image']>[]
  /** The change an edit or write made, once it settled without an error. */
  readonly change?: TranscriptFileChangeModel
  readonly arguments: string
  readonly startedAt: number
  readonly result?: TranscriptToolResultModel
  readonly presentation?: ToolPresentationModel
}
/** One numbered line carried for a read window's expanded view. */
interface ReadPreviewLine { readonly number: number; readonly text: string }
/**
 * One read call's renderer-neutral facts: what was asked for (the argument
 * window), what came back (the actual line range, language, byte-cap flag, and
 * totals), and the returned lines. The model records per-call facts only —
 * grouping reads by file is a renderer concern, so any presentation shape
 * (per-file trees, flat rows) can be derived without touching producers.
 */
export interface ReadCallModel {
  readonly callId: string
  /** Process category for group titles and turn counts. */
  readonly activity: ProcessActivity
  /** Bounded salient argument for live process titles. */
  readonly detail: string
  readonly seq: number
  readonly updatedSeq: number
  readonly turn: number
  readonly step: number
  /** The tool's name exactly as the model requested it. */
  readonly name: string
  /** Producer time the call started, and the time its result settled. */
  readonly startedAt: number
  readonly endedAt?: number
  readonly path?: string
  /** Row fallback when the call reads no file: the salient argument (e.g. `job_id: 5`). */
  readonly label?: string
  readonly requestedRange?: { readonly first: number; readonly last?: number }
  readonly range?: { readonly first: number; readonly last: number }
  readonly totalLines?: number
  /** Language hint from the read presenter, when known. */
  readonly lang?: string
  /** Whether the read hit the Harness byte cap (50 KB) before reaching the requested limit or EOF. */
  readonly truncatedByBytes?: boolean
  readonly state: 'pending' | 'ok' | 'error'
  readonly error?: string
  /** Set when the error is the call being cut short rather than failing. */
  readonly interruption?: ToolInterruption
  readonly previewLines?: readonly ReadPreviewLine[]
  /** Unnumbered text output for a read that returned a non-file listing (e.g. directory view). */
  readonly rawText?: string
  /** The picture an image read returned. */
  readonly image?: {
    readonly attachmentId?: string
    readonly mediaType: string
    readonly width: number
    readonly height: number
    readonly bytes: number
    readonly name?: string
    readonly originalDimensions?: { readonly width: number; readonly height: number }
  }
}
/** A run of consecutive read calls collapsed into one transcript entry. */
export interface TranscriptReadGroupModel extends TranscriptEntryBase { readonly kind: 'transcript-read-group'; readonly step: number; readonly reads: readonly ReadCallModel[] }
/** One match preview carried for a search group's expanded view. */
interface SearchMatchPreview { readonly lineNumber: number; readonly line: string }
/** One file's matched content as carried facts: the match count plus all retained matches. */
interface SearchFileMatchesModel { readonly path: string; readonly count: number; readonly previews: readonly SearchMatchPreview[] }
/**
 * One search call's renderer-neutral facts — a content search (grep,
 * `shape: 'matches'`) or a path search (glob, `shape: 'paths'`), with a
 * pending call's shape still unknown. Retains every match and path the
 * Harness presenter returned along with its `truncated` and `total` facts.
 */
export interface SearchCallModel {
  readonly callId: string
  /** Process category for group titles and turn counts. */
  readonly activity: ProcessActivity
  /** Bounded salient argument for live process titles. */
  readonly detail: string
  readonly seq: number
  readonly updatedSeq: number
  readonly turn: number
  readonly step: number
  /** The tool's name exactly as the model requested it. */
  readonly name: string
  /** Producer time the call started, and the time its result settled. */
  readonly startedAt: number
  readonly endedAt?: number
  readonly pattern?: string
  /** The path the call searched under, when it named one. */
  readonly scope?: string
  /** The glob filter the call gave, when it gave one. */
  readonly include?: string
  readonly shape?: 'matches' | 'paths'
  readonly files?: readonly SearchFileMatchesModel[]
  readonly paths?: readonly string[]
  readonly pathsTotal?: number
  readonly truncated?: boolean
  readonly total?: number
  readonly state: 'pending' | 'ok' | 'error'
  readonly error?: string
  /** Set when the error is the call being cut short rather than failing. */
  readonly interruption?: ToolInterruption
}
/** A run of consecutive search calls collapsed into one transcript entry. */
export interface TranscriptSearchGroupModel extends TranscriptEntryBase { readonly kind: 'transcript-search-group'; readonly step: number; readonly searches: readonly SearchCallModel[] }
/**
 * One terminal-card call's renderer-neutral facts: the complete command text,
 * its description and working directory, its settlement state and exit status,
 * a one-line error on failure, and its complete output text.
 */
export interface CommandCallModel {
  readonly callId: string
  /** Process category for group titles and turn counts. */
  readonly activity: ProcessActivity
  /** Bounded salient argument for live process titles. */
  readonly detail: string
  readonly seq: number
  readonly updatedSeq: number
  readonly turn: number
  readonly step: number
  /** The tool's name exactly as the model requested it. */
  readonly name: string
  /** Producer time the call started, and the time its result settled. */
  readonly startedAt: number
  readonly endedAt?: number
  /** The complete command text (from the terminal call/result view title, the `command` argument, or the tool name). */
  readonly command: string
  /** What the call said the command is for. */
  readonly description?: string
  /** The working directory the call asked for, when it named one. */
  readonly cwd?: string
  readonly state: 'pending' | 'ok' | 'error'
  readonly exitCode?: number
  readonly signal?: string
  readonly error?: string
  /** Set when the error is the call being cut short rather than failing. */
  readonly interruption?: ToolInterruption
  /** Complete output text, when non-empty. */
  readonly output?: string
}
/** A run of consecutive terminal-card calls collapsed into one transcript entry. */
export interface TranscriptCommandGroupModel extends TranscriptEntryBase { readonly kind: 'transcript-command-group'; readonly step: number; readonly commands: readonly CommandCallModel[] }
interface TranscriptErrorModel extends TranscriptEntryBase { readonly kind: 'transcript-error'; readonly message: string; readonly code?: string }
interface TranscriptInterruptedModel extends TranscriptEntryBase { readonly kind: 'transcript-interrupted' }
/** One change of the session goal, as the row says it. */
export interface TranscriptGoalChangeModel extends TranscriptEntryBase {
  readonly kind: 'transcript-goal-change'
  readonly operation: 'create' | 'edit' | 'pause' | 'resume' | 'complete' | 'block' | 'clear'
  readonly objective?: string
  readonly blockedReason?: { readonly code: string, readonly message: string }
  /** The rounds the goal had started when it changed. */
  readonly rounds?: number
  /** How long the goal had been open when it changed, in milliseconds. */
  readonly elapsedMs?: number
}
/** One autonomous goal round starting. */
export interface TranscriptGoalRoundModel extends TranscriptEntryBase { readonly kind: 'transcript-goal-round', readonly round: number }
/** One compaction transaction's lifecycle, rendered as the durable boundary marker. */
export interface TranscriptCompactionModel extends TranscriptEntryBase {
  readonly kind: 'transcript-compaction'
  readonly state: 'running' | 'ok' | 'error'
  readonly trigger: 'manual' | 'auto'
  readonly startedAt: number
  readonly endedAt?: number
  readonly summaryAt?: number
  readonly compactionId?: string
  readonly shadowedCount?: number
  readonly shadowedTokens?: number
  readonly summary?: string
  readonly detail?: string
  readonly error?: string
}
export type TranscriptEntryModel = TranscriptUserModel | TranscriptAssistantModel | TranscriptThinkingModel | TranscriptToolModel | TranscriptReadGroupModel | TranscriptSearchGroupModel | TranscriptCommandGroupModel | TranscriptErrorModel | TranscriptInterruptedModel | TranscriptGoalChangeModel | TranscriptGoalRoundModel | TranscriptCompactionModel
interface TranscriptLiveOverlay {
  readonly turn: number
  readonly step: number
  readonly entries: readonly TranscriptEntryModel[]
}
export interface TranscriptModel {
  readonly kind: 'transcript'
  readonly id: string
  readonly generation: number
  /** Durable entries. Live entries are carried separately to preserve identity. */
  readonly entries: readonly (MayflyUiNode | TranscriptEntryModel)[]
  readonly live?: TranscriptLiveOverlay
  readonly streaming?: boolean
  /** Lifecycle times of the projected turns; absent for hand-built models. */
  readonly turns?: readonly TranscriptTurnModel[]
}

/** Materialize a complete view for consumers that need a flat entry list. */
export function materializeTranscriptEntries(model: TranscriptModel): readonly (MayflyUiNode | TranscriptEntryModel)[] {
  const live = model.live
  if (live === undefined) return model.entries
  const entries = model.entries.filter(entry => !((entry.kind === 'transcript-assistant' || entry.kind === 'transcript-thinking')
    && entry.turn === live.turn && entry.step === live.step))
  return [...entries, ...live.entries]
}

/** Only values deeply frozen here may skip a later recursive walk. */
const frozenModels = new WeakSet<object>()

export function freezeModel<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !frozenModels.has(value)) {
    Object.freeze(value)
    for (const child of Object.values(value as Record<string, unknown>)) if (child && typeof child === 'object') freezeModel(child)
    frozenModels.add(value)
  }
  return value as Readonly<T>
}
