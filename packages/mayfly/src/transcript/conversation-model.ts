/** Shared readonly conversation projection to transcript model mapping. @module */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolCallView, ToolResult, ToolResultView } from '@deepseek-ai/dsh-tools'
import type { ConversationEntry, ConversationProjection, ConversationToolEntry } from '@ephemeral-ai/mayfly-host/types'
import { type CommandCallModel, type ReadCallModel, type SearchCallModel, type TranscriptCommandGroupModel, type TranscriptEntryModel, type TranscriptFileChangeModel, type TranscriptGenericToolView, type TranscriptModel, type TranscriptPatchFileModel, type TranscriptToolModel, type TranscriptReadGroupModel, type TranscriptSearchGroupModel, type ToolInterruption, type TranscriptTerminalModel, type TranscriptToolFamily, type TranscriptTurnModel, type TranscriptWebModel } from '../frontend/models.ts'
import { diffChangeCounts, trimContext } from '../core/diff-align.ts'
import { countWork, type MayflyWorkCounters } from '../core/ui-work-counters.ts'
import { createToolPresentationModel } from './tool-model.ts'
import { createTranscriptModel } from './transcript-model.ts'
import { ellipsize, parseToolArguments, resolveCallView, resolveResultView, type ToolPresentationSource } from './present.ts'
import { toolDetail } from '@ephemeral-ai/mayfly-host/conversation'
import { patchFiles } from './patch-files.ts'
import { toolActivity } from './process-activity.ts'

/** One tool entry with its presenter views resolved exactly once. */
interface ResolvedTool {
  readonly entry: ConversationToolEntry
  readonly args: unknown
  readonly outcome: ToolResult | undefined
  readonly call: ToolCallView | undefined
  readonly result: ToolResultView | undefined
}

/** One run of unchanged tools with the group model built from it. */
interface CachedToolGroup {
  readonly members: readonly ResolvedTool[]
  readonly revision: string | undefined
  readonly model: TranscriptEntryModel
}

/**
 * Identity caches for one conversation source. Entries are keyed by the
 * decoded objects of one Host value, so a new value maps every entry again;
 * presenters and models are keyed by the resolved tool they belong to. A
 * source replaces the whole object on attach and the tool half on a
 * tools/change, so a stale presenter is never served.
 */
export interface TranscriptModelCaches {
  /** Non-tool entry models, by the durable entry object they were mapped from. */
  readonly entries: WeakMap<object, TranscriptEntryModel>
  /** Resolved presenters, by the durable tool entry object. */
  readonly tools: WeakMap<object, ResolvedTool>
  /** Lone tool models, by the resolved tool. */
  readonly models: WeakMap<ResolvedTool, TranscriptEntryModel>
  /** Read/search/command group models, by their first resolved member. */
  readonly groups: WeakMap<ResolvedTool, CachedToolGroup>
}

/** Fresh, empty identity caches. */
export function createTranscriptModelCaches(): TranscriptModelCaches {
  return { entries: new WeakMap(), tools: new WeakMap(), models: new WeakMap(), groups: new WeakMap() }
}

/** The presentation revision one entry carries: the source revision and the entry's durable update. */
function entryRevision(renderRevision: string | undefined, updatedSeq: number): string | undefined {
  return renderRevision === undefined ? undefined : `${renderRevision}:${String(updatedSeq)}`
}

function toolResult(entry: ConversationToolEntry): ToolResult | undefined {
  if (entry.result === undefined) return undefined
  /* Presenter inputs are deep-copied: a mutating presenter must not corrupt
     the registry-owned wire view this entry belongs to. */
  return {
    content: structuredClone(entry.result.content) as unknown as ContentBlock[],
    isError: entry.result.isError,
    ...(entry.result.meta === undefined ? {} : { meta: structuredClone(entry.result.meta) }),
  }
}

const INTERRUPTIONS: Readonly<Record<string, ToolInterruption>> = {
  ABORTED: 'aborted',
  ABORTED_BEFORE_DISPATCH: 'not-started',
  TOOL_NOT_STARTED: 'not-started',
  TOOL_OUTCOME_UNKNOWN: 'unknown',
}

/** How the Harness cut an entry's call short, from the failure code of its result; nothing for a call that settled on its own. */
function interruptionFacts(entry: ConversationToolEntry): { readonly interruption?: ToolInterruption } {
  const result = entry.result
  const interruption = result?.isError === true && result.code !== undefined ? INTERRUPTIONS[result.code] : undefined
  return interruption === undefined ? {} : { interruption }
}

/** Resolve one tool entry's presenter views (contained; void on any failure). */
function resolveTool(entry: ConversationToolEntry, tools: ToolPresentationSource): ResolvedTool {
  const args = parseToolArguments(entry.arguments)
  const outcome = toolResult(entry)
  const call = resolveCallView(tools, entry.name, args, entry.callId)
  const result = outcome === undefined ? undefined : resolveResultView(tools, entry.name, args, outcome, entry.callId)
  return { entry, args, outcome, call, result }
}

/**
 * Whether a tool entry presents as a file read — by presenter vocabulary, not
 * tool name: the settled result carries the read card, or a file-reading call
 * declares `kind: 'read'` over at least one file location. Generic converters
 * and renderers that merely reference an input path (e.g. `office_render`) stay
 * lone cards rather than entering a Read group.
 */
function isReadTool(resolved: ResolvedTool): boolean {
  if (resolved.result?.card === 'read') return true
  if (resolved.entry.name === 'str_replace_editor' && readArgumentRecord(resolved.args)['command'] === 'view') return true
  if (resolved.entry.name.startsWith('office_')) return false
  if (resolved.call?.card !== 'generic' || resolved.call.kind !== 'read' || (resolved.call.locations?.length ?? 0) === 0) return false
  if (resolved.entry.name === 'read' || resolved.entry.name === 'read_image') return true
  const record = readArgumentRecord(resolved.args)
  return resolved.outcome === undefined
    ? typeof record['file_path'] === 'string' || typeof record['path'] === 'string'
    : false
}

/**
 * Whether a tool entry presents as a code search (grep or glob) — by
 * presenter vocabulary: the settled result carries the search card, or the
 * call declares `kind: 'search'` with a `pattern` argument and did not settle
 * as a web card. A web search (queries, web result) stays a lone web card.
 */
function isSearchTool(resolved: ResolvedTool): boolean {
  if (resolved.result?.card === 'search') return true
  if (resolved.result?.card === 'web') return false
  return resolved.call?.card === 'generic' && resolved.call.kind === 'search'
    && typeof readArgumentRecord(resolved.args)['pattern'] === 'string'
}

/**
 * Whether a tool entry presents as a command — by presenter vocabulary: the
 * pending call or the settled result declares the terminal card.
 */
function isCommandTool(resolved: ResolvedTool): boolean {
  return resolved.call?.card === 'terminal' || resolved.result?.card === 'terminal'
}

/** Whether a tool entry presents as a file mutation — the diff card or an edit-kind call with file locations. */
function isEditTool(resolved: ResolvedTool): boolean {
  if (resolved.call?.card === 'diff' || resolved.result?.card === 'diff') return true
  if (resolved.call?.card === 'generic' && resolved.call.kind === 'edit' && (resolved.call.locations?.length ?? 0) > 0) return true
  return resolved.entry.name === 'str_replace_editor' && readArgumentRecord(resolved.args)['command'] !== 'view'
}

/** Whether a tool entry presents as a web fetch/search — the result-only web card. */
function isWebTool(resolved: ResolvedTool): boolean {
  return resolved.result?.card === 'web'
}

/** The tool a call used, when it started, and, once its result settled, when it ended. */
function callFacts(entry: ConversationToolEntry): { readonly name: string, readonly startedAt: number, readonly endedAt?: number } {
  return { name: entry.name, startedAt: entry.startedAt, ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }) }
}

/** The process activity and live detail every mapped tool call carries. */
function processFacts(resolved: ResolvedTool): { readonly activity: ReturnType<typeof toolActivity>, readonly detail: string } {
  let activity = toolActivity(resolved.entry.name, resolved.call, resolved.result)
  if (resolved.entry.name === 'str_replace_editor' && activity === 'tools') {
    const command = readArgumentRecord(resolved.args)['command']
    activity = command === 'view' ? 'read' : command === 'create' ? 'write' : 'edit'
  }
  return {
    activity,
    detail: toolDetail(resolved.entry.name, resolved.args),
  }
}

/** The card family a tool entry presents as; read/search/command group, the rest stay lone cards. */
type ToolFamily = 'read' | 'search' | TranscriptToolFamily

function toolFamily(resolved: ResolvedTool): ToolFamily {
  if (isReadTool(resolved)) return 'read'
  if (isSearchTool(resolved)) return 'search'
  if (isCommandTool(resolved)) return 'command'
  if (isEditTool(resolved)) return 'edit'
  if (isWebTool(resolved)) return 'web'
  return 'other'
}

/** The read arguments this mapper understands, degraded to unknowns. */
function readArgumentRecord(args: unknown): Record<string, unknown> {
  if (args === undefined || typeof args !== 'object' || args === null) return {}
  return args as Record<string, unknown>
}

/** A row label for a read-kind call without a file: the first short string argument, prefixed by its key. */
function salientArgument(record: Record<string, unknown>): string | undefined {
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string' && value !== '' && value.length <= 60) return `${key}: ${value}`
  }
  return undefined
}

function firstNonEmptyLine(text: string): string | undefined {
  return text.split('\n').find(line => line.trim() !== '')
}

/** The pictures among a result's blocks: the attachments a call answered with. */
function imagesOf(content: readonly unknown[] | undefined): readonly NonNullable<ReadCallModel['image']>[] {
  return (content ?? []).flatMap((block) => {
    const att = readArgumentRecord(readArgumentRecord(block)['attachment'])
    const { attachmentId, mediaType, width, height, bytes, name } = att
    if (typeof mediaType !== 'string' || typeof width !== 'number' || typeof height !== 'number' || typeof bytes !== 'number') return []
    const orig = readArgumentRecord(att['originalDimensions'])
    const originalDimensions = typeof orig['width'] === 'number' && typeof orig['height'] === 'number'
      ? { width: orig['width'], height: orig['height'] }
      : undefined
    return [{
      ...(typeof attachmentId === 'string' && attachmentId !== '' ? { attachmentId } : {}),
      mediaType,
      width,
      height,
      bytes,
      ...(typeof name === 'string' && name !== '' ? { name } : {}),
      ...(originalDimensions === undefined ? {} : { originalDimensions }),
    }]
  })
}

const EDITOR_VIEW_HEADER = /^Here's the content of .+ with line numbers \(which has a total of (\d+) lines\)(?: with view_range=\[[^\]]+\])?:$/u
const EDITOR_DIR_HEADER = /^Here're the files and directories /u
const EDITOR_NUMBERED_LINE = /^ *(\d+)  (.*)$/u

/** Parse `str_replace_editor(command: 'view')` text into numbered file lines or a directory listing. */
function parseEditorView(text: string): {
  readonly lines?: readonly { readonly number: number; readonly text: string }[]
  readonly totalLines?: number
  readonly rawText?: string
} {
  const rawLines = text.replace(/\r\n?/gu, '\n').split('\n')
  const first = rawLines[0] ?? ''
  const fileHeader = EDITOR_VIEW_HEADER.exec(first)
  if (fileHeader !== null) {
    const totalLines = Number(fileHeader[1])
    const parsed: { number: number; text: string }[] = []
    for (let index = 1; index < rawLines.length; index += 1) {
      const match = EDITOR_NUMBERED_LINE.exec(rawLines[index]!)
      if (match !== null) parsed.push({ number: Number(match[1]), text: match[2]! })
    }
    return { lines: parsed, totalLines }
  }
  if (EDITOR_DIR_HEADER.test(first)) {
    const body = rawLines.slice(1).join('\n').trim()
    return body === '' ? {} : { rawText: body }
  }
  const trimmed = text.trim()
  return trimmed === '' ? {} : { rawText: trimmed }
}

/** Build one read call's renderer-neutral facts from entry, arguments, and views. */
function readCallModel(resolved: ResolvedTool): ReadCallModel {
  const { entry, args, outcome, result } = resolved
  const record = readArgumentRecord(args)
  const view = result?.card === 'read' ? result : undefined
  const path = typeof record['file_path'] === 'string' && record['file_path'] !== ''
    ? record['file_path']
    : typeof record['path'] === 'string' && record['path'] !== ''
      ? record['path']
      : view?.path
  // Read-kind calls without a file (the jobs reader, for one) still group;
  // their row falls back to the salient argument so the member stays visible.
  const label = path === undefined ? salientArgument(record) ?? entry.name : undefined
  const rawOffset = typeof record['offset'] === 'number' && record['offset'] > 0 ? record['offset'] : undefined
  const limit = typeof record['limit'] === 'number' && record['limit'] > 0 ? record['limit'] : undefined
  let requestedRange: ReadCallModel['requestedRange']
  if (entry.name === 'str_replace_editor' && Array.isArray(record['view_range'])) {
    const [first, last] = record['view_range'] as unknown[]
    if (typeof first === 'number' && first > 0) {
      requestedRange = typeof last === 'number' && last > 0 ? { first, last } : { first }
    }
  } else if (limit !== undefined) {
    const start = rawOffset ?? 1
    requestedRange = { first: start, last: start + limit - 1 }
  } else if (rawOffset !== undefined && rawOffset > 1) {
    requestedRange = { first: rawOffset }
  }
  const state = outcome === undefined ? 'pending' : outcome.isError ? 'error' : 'ok'
  const editorView = view === undefined && entry.name === 'str_replace_editor' && state === 'ok' && entry.result !== undefined
    ? parseEditorView(entry.result.text)
    : undefined
  const lines = view?.lines ?? editorView?.lines ?? []
  const totalLines = view?.totalLines ?? editorView?.totalLines
  const truncatedByBytes = view !== undefined && (
    entry.result?.text.includes('(Output capped.') === true
    || (limit !== undefined && lines.length > 0 && lines.length < limit && lines.at(-1)!.number < view.totalLines)
  )
  const image = imagesOf(entry.result?.content)[0]
  const rawError = state === 'error' ? entry.result!.text.trim() : undefined
  // state 'error' implies entry.result exists: the outcome derives from it.
  return {
    callId: entry.callId,
    ...processFacts(resolved),
    seq: entry.seq,
    updatedSeq: entry.updatedSeq,
    turn: entry.turn,
    step: entry.step,
    ...callFacts(entry),
    ...(path === undefined ? {} : { path }),
    ...(label === undefined ? {} : { label }),
    ...(requestedRange === undefined ? {} : { requestedRange }),
    ...(lines.length === 0 ? {} : { range: { first: lines[0]!.number, last: lines.at(-1)!.number } }),
    ...(totalLines === undefined ? {} : { totalLines }),
    ...(view?.lang === undefined ? {} : { lang: view.lang }),
    ...(truncatedByBytes ? { truncatedByBytes: true } : {}),
    state,
    ...(state === 'error' ? { error: rawError === undefined || rawError === '' ? 'read failed' : rawError } : {}),
    ...interruptionFacts(entry),
    ...(lines.length === 0 ? {} : {
      previewLines: lines.map(line => ({ number: line.number, text: line.text })),
    }),
    ...(editorView?.rawText === undefined ? {} : { rawText: editorView.rawText }),
    ...(image === undefined ? {} : { image }),
  }
}

/** Fold a run of resolved read entries into one group model. */
function readGroupModel(run: readonly ResolvedTool[], counters?: MayflyWorkCounters, renderRevision?: string): TranscriptReadGroupModel {
  countWork(counters, 'toolModelsBuilt')
  const first = run[0]!
  const updatedSeq = Math.max(...run.map(item => item.entry.updatedSeq))
  return {
    kind: 'transcript-read-group',
    id: `read-group:${String(first.entry.id)}`,
    seq: first.entry.seq,
    updatedSeq,
    turn: first.entry.turn,
    step: first.entry.step,
    ...(renderRevision === undefined ? {} : { renderRevision: `${renderRevision}:${String(updatedSeq)}` }),
    reads: run.map(readCallModel),
  }
}

/** Build one search call's renderer-neutral facts from entry, arguments, and views. */
function searchCallModel(resolved: ResolvedTool): SearchCallModel {
  const { entry, args, outcome, result } = resolved
  const record = readArgumentRecord(args)
  const pattern = typeof record['pattern'] === 'string' && record['pattern'] !== '' ? record['pattern'] : undefined
  const view = result?.card === 'search' ? result : undefined
  const state = outcome === undefined ? 'pending' : outcome.isError ? 'error' : 'ok'
  const rawError = state === 'error' ? entry.result!.text.trim() : undefined
  return {
    callId: entry.callId,
    ...processFacts(resolved),
    seq: entry.seq,
    updatedSeq: entry.updatedSeq,
    turn: entry.turn,
    step: entry.step,
    ...callFacts(entry),
    ...(pattern === undefined ? {} : { pattern }),
    ...(typeof record['path'] === 'string' && record['path'] !== '' ? { scope: record['path'] } : {}),
    ...(typeof record['include'] === 'string' && record['include'] !== '' ? { include: record['include'] } : {}),
    ...(view === undefined ? {} : { shape: view.shape }),
    ...(view?.shape === 'matches' ? {
      files: view.files.map(file => ({
        path: file.path,
        count: file.matches.length,
        previews: file.matches.map(match => ({ lineNumber: match.lineNumber, line: match.line })),
      })),
    } : {}),
    ...(view?.shape === 'paths' ? { paths: view.paths, pathsTotal: view.total } : {}),
    ...(view === undefined ? {} : { truncated: view.truncated }),
    ...(view?.total === undefined ? {} : { total: view.total }),
    state,
    ...(state === 'error' ? { error: rawError === undefined || rawError === '' ? 'search failed' : rawError } : {}),
    ...interruptionFacts(entry),
  }
}

/** Fold a run of resolved search entries into one group model. */
function searchGroupModel(run: readonly ResolvedTool[], counters?: MayflyWorkCounters, renderRevision?: string): TranscriptSearchGroupModel {
  countWork(counters, 'toolModelsBuilt')
  const first = run[0]!
  const updatedSeq = Math.max(...run.map(item => item.entry.updatedSeq))
  return {
    kind: 'transcript-search-group',
    id: `search-group:${String(first.entry.id)}`,
    seq: first.entry.seq,
    updatedSeq,
    turn: first.entry.turn,
    step: first.entry.step,
    ...(renderRevision === undefined ? {} : { renderRevision: `${renderRevision}:${String(updatedSeq)}` }),
    searches: run.map(searchCallModel),
  }
}

/** The exit/signal failure text of a settled terminal run, or `undefined` when it exited 0. */
function exitFailure(exitCode: number | undefined, signal: string | undefined): string | undefined {
  if (signal !== undefined) return `signal ${signal}`
  return exitCode === undefined || exitCode === 0 ? undefined : `exit ${String(exitCode)}`
}

function lastNonEmptyLine(text: string): string | undefined {
  return text.split('\n').findLast(line => line.trim() !== '')
}

/** A non-empty string field from a parsed argument record, or `undefined`. */
function nonEmptyArg(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Build one command call's renderer-neutral facts from entry, arguments, and views. */
function commandCallModel(resolved: ResolvedTool): CommandCallModel {
  const { entry, args, outcome, call, result } = resolved
  const record = readArgumentRecord(args)
  const callView = call?.card === 'terminal' ? call : undefined
  const resultView = result?.card === 'terminal' ? result : undefined
  const argCommand = typeof record['command'] === 'string' && record['command'] !== ''
    ? record['command']
    : entry.name === 'terminal_send' && typeof record['text'] === 'string' && record['text'] !== ''
      ? record['text']
      : undefined
  const command = callView?.title ?? resultView?.title ?? argCommand ?? entry.name
  const description = callView?.description !== undefined && callView.description.trim() !== '' ? callView.description : nonEmptyArg(record, 'description')
  const cwd = callView?.cwd ?? nonEmptyArg(record, 'workdir')
  const rawOutput = resultView?.output ?? (entry.result === undefined ? undefined : entry.result.text)
  const output = rawOutput !== undefined && rawOutput.trim() !== '' ? rawOutput : undefined
  const exit = exitFailure(resultView?.exitCode, resultView?.signal)
  const state = outcome === undefined ? 'pending' : outcome.isError || exit !== undefined ? 'error' : 'ok'
  const exitLine = output === undefined ? undefined : lastNonEmptyLine(output)
  return {
    callId: entry.callId,
    ...processFacts(resolved),
    seq: entry.seq,
    updatedSeq: entry.updatedSeq,
    turn: entry.turn,
    step: entry.step,
    ...callFacts(entry),
    command,
    ...(description === undefined ? {} : { description }),
    ...(cwd === undefined ? {} : { cwd }),
    state,
    ...(resultView?.exitCode === undefined ? {} : { exitCode: resultView.exitCode }),
    ...(resultView?.signal === undefined ? {} : { signal: resultView.signal }),
    ...(state === 'error' ? {
      error: outcome!.isError
        ? ellipsize(firstNonEmptyLine(entry.result!.text) ?? 'command failed', 120)
        : ellipsize(`${exit!}${exitLine === undefined ? '' : ` · ${exitLine}`}`, 120),
    } : {}),
    ...interruptionFacts(entry),
    ...(output === undefined ? {} : { output }),
  }
}

/** Fold a run of resolved command entries into one group model. */
function commandGroupModel(run: readonly ResolvedTool[], counters?: MayflyWorkCounters, renderRevision?: string): TranscriptCommandGroupModel {
  countWork(counters, 'toolModelsBuilt')
  const first = run[0]!
  const updatedSeq = Math.max(...run.map(item => item.entry.updatedSeq))
  return {
    kind: 'transcript-command-group',
    id: `command-group:${String(first.entry.id)}`,
    seq: first.entry.seq,
    updatedSeq,
    turn: first.entry.turn,
    step: first.entry.step,
    ...(renderRevision === undefined ? {} : { renderRevision: `${renderRevision}:${String(updatedSeq)}` }),
    commands: run.map(commandCallModel),
  }
}

/** Terminal-card facts of one command call, from its call and result views. */
function terminalModel(resolved: ResolvedTool): TranscriptTerminalModel | undefined {
  const call = resolved.call?.card === 'terminal' ? resolved.call : undefined
  const result = resolved.result?.card === 'terminal' ? resolved.result : undefined
  if (call === undefined && result === undefined) return undefined
  const record = readArgumentRecord(resolved.args)
  const argCommand = typeof record['command'] === 'string' && record['command'] !== ''
    ? record['command']
    : resolved.entry.name === 'terminal_send' && typeof record['text'] === 'string' && record['text'] !== ''
      ? record['text']
      : undefined
  const command = call?.title ?? result?.title ?? argCommand ?? resolved.entry.name
  const description = call?.description !== undefined && call.description.trim() !== '' ? call.description : nonEmptyArg(record, 'description')
  const cwd = call?.cwd ?? nonEmptyArg(record, 'workdir')
  return {
    command,
    ...(description === undefined ? {} : { description }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(result?.output === undefined ? {} : { output: result.output }),
    ...(result?.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result?.signal === undefined ? {} : { signal: result.signal }),
  }
}

/** What a call that executes outside a terminal card was given: the presenter's raw input, and its one line of text. */
function executeModel(resolved: ResolvedTool): TranscriptToolModel['execute'] {
  const call = resolved.call
  if (call?.card !== 'generic' || call.kind !== 'execute' || typeof call.rawInput !== 'string') return undefined
  const note = call.content?.[0]
  return { input: call.rawInput, ...(note?.type === 'text' ? { note: note.text } : {}) }
}

/** Whether the Harness stopped a patch partway: the call did not fail, but not everything it asked for happened. */
function patchStopped(entry: ConversationToolEntry): boolean {
  return entry.name === 'apply_patch' && readArgumentRecord(entry.result?.meta)['stopped'] === true
}

/** The hunks a patch's deleted file loses, which only the applied metadata has: the patch names the file and no text. */
function deletedFile(file: TranscriptPatchFileModel, diffs: readonly { readonly path: string, readonly oldText: string | null, readonly newText: string }[]): TranscriptPatchFileModel {
  const gone = file.kind === 'D' ? diffs.find(diff => diff.oldText !== null && (diff.path === file.path || diff.path.endsWith(`/${file.path}`))) : undefined
  if (gone === undefined) return file
  const before = gone.oldText!
  return { ...file, removed: textLines(before).length, hunks: [{ before, after: '' }] }
}

/** The change a patch made: every file it names, from the patch itself, with the counts over all of them. */
function patchChange(resolved: ResolvedTool): TranscriptFileChangeModel | undefined {
  const input = readArgumentRecord(resolved.args)['input']
  const applied = resolved.result?.card === 'diff' ? resolved.result.diffs : []
  const files = patchFiles(typeof input === 'string' ? input : '').map(file => deletedFile(file, applied))
  if (files.length === 0) return undefined
  return {
    path: files[0]!.path,
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
    hunks: files.flatMap(file => file.hunks),
    hiddenLines: files.reduce((sum, file) => sum + file.hiddenLines, 0),
    files,
  }
}

/** Web-card facts of one settled web call. */
function webModel(resolved: ResolvedTool): TranscriptWebModel | undefined {
  const view = resolved.result
  if (view?.card !== 'web') return undefined
  if (view.kind === 'fetch') {
    const requested = nonEmptyArg(readArgumentRecord(resolved.args), 'url')
    return {
      kind: 'fetch',
      url: view.url,
      ...(requested !== undefined && requested !== view.url ? { requestedUrl: requested } : {}),
      statusCode: view.statusCode,
      truncated: view.truncated,
    }
  }
  return {
    kind: 'search',
    ...(view.answer !== undefined && view.answer.trim() !== '' ? { answer: view.answer } : {}),
    sources: view.sources.map(source => ({
      url: source.url,
      ...(source.title === undefined ? {} : { title: source.title }),
      ...(source.snippet === undefined || source.snippet.trim() === '' ? {} : { snippet: source.snippet }),
      ...(source.publishedAt === undefined || source.publishedAt.trim() === '' ? {} : { publishedAt: source.publishedAt }),
    })),
    truncated: view.truncated,
  }
}

function contentBlocksText(content: readonly ContentBlock[] | undefined): string | undefined {
  if (content === undefined || content.length === 0) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (block.type === 'text' && block.text !== '') parts.push(block.text)
  }
  const joined = parts.join('\n')
  return joined.trim() === '' ? undefined : joined
}

function genericRawInput(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  try {
    const serialized = JSON.stringify(value, null, 2)
    return serialized === undefined || serialized === '{}' || serialized === '[]' ? undefined : serialized
  } catch {
    return undefined
  }
}

/** Generic presenter call/result metadata preserved for rich tool headers and expanded views. */
function genericModel(resolved: ResolvedTool): TranscriptGenericToolView | undefined {
  const call = resolved.call?.card === 'generic' ? resolved.call : undefined
  const result = resolved.result?.card === 'generic' ? resolved.result : undefined
  if (call === undefined && result === undefined) return undefined
  const callTitle = call?.title !== undefined && call.title.trim() !== '' ? call.title.trim() : undefined
  const callContent = contentBlocksText(call?.content)
  const rawInput = genericRawInput(call?.rawInput)
  const resultTitle = result?.title !== undefined && result.title.trim() !== '' ? result.title.trim() : undefined
  const resultContent = contentBlocksText(result?.content)
  if (callTitle === undefined && callContent === undefined && rawInput === undefined && resultTitle === undefined && resultContent === undefined) {
    return undefined
  }
  return {
    ...(callTitle === undefined ? {} : { callTitle }),
    ...(callContent === undefined ? {} : { callContent }),
    ...(rawInput === undefined ? {} : { rawInput }),
    ...(resultTitle === undefined ? {} : { resultTitle }),
    ...(resultContent === undefined ? {} : { resultContent }),
  }
}

function textLines(text: string): string[] {
  const lines = text.split('\n')
  if (lines.length > 0 && lines.at(-1) === '') lines.pop()
  return lines
}

/** Synthesize diff input from `str_replace_editor` arguments when no presenter view is available. */
function editorFallbackDiffs(record: Record<string, unknown>): readonly { readonly path: string; readonly oldText: string | null; readonly newText: string }[] | undefined {
  const path = nonEmptyArg(record, 'path')
  if (path === undefined) return undefined
  if (record['command'] === 'create' && typeof record['file_text'] === 'string') return [{ path, oldText: null, newText: record['file_text'] }]
  if (record['command'] === 'str_replace' && typeof record['old_str'] === 'string') {
    return [{ path, oldText: record['old_str'], newText: typeof record['new_str'] === 'string' ? record['new_str'] : '' }]
  }
  return undefined
}

/**
 * The change an edit, write, patch, or `str_replace_editor` mutation made, from the result's diff view (the applied
 * hunks) and the call's arguments. An edit that failed, or a call that still runs, has none (except a stopped patch,
 * which keeps its parsed file operations alongside the error report).
 */
function fileChangeModel(resolved: ResolvedTool, counters?: MayflyWorkCounters): TranscriptFileChangeModel | undefined {
  const { entry, outcome, call, result } = resolved
  if (entry.result === undefined || (entry.result.isError && !patchStopped(entry))) return undefined
  if (entry.name === 'apply_patch') return patchChange(resolved)
  const record = readArgumentRecord(resolved.args)
  const isEditor = entry.name === 'str_replace_editor'
  const editorCommand = isEditor ? record['command'] : undefined
  if (isEditor && editorCommand === 'insert') {
    const path = nonEmptyArg(record, 'path')
    const inserted = typeof record['new_str'] === 'string' ? record['new_str'] : undefined
    if (path === undefined || inserted === undefined) return undefined
    const insertLine = typeof record['insert_line'] === 'number' ? record['insert_line'] : undefined
    const header = insertLine === undefined ? undefined : `after line ${String(insertLine)}`
    return {
      path,
      added: textLines(inserted).length,
      removed: 0,
      hunks: [{ before: '', after: inserted, ...(header === undefined ? {} : { header }) }],
      hiddenLines: 0,
    }
  }
  const diffs = result?.card === 'diff' ? result.diffs
    : call?.card === 'diff' ? call.diffs
    : isEditor ? editorFallbackDiffs(record) : undefined
  if (diffs === undefined || diffs.length === 0) return undefined
  // The path the model gave: the applied metadata's is canonical and absolute.
  const given = nonEmptyArg(record, 'file_path') ?? nonEmptyArg(record, 'path')
  const path = given ?? diffs[0]!.path
  const isWrite = entry.name === 'write' || (isEditor && editorCommand === 'create')
  const operation = (outcome?.meta as { readonly operation?: unknown } | undefined)?.operation
  const created = isWrite && (editorCommand === 'create' || operation === 'create' || (operation !== 'update' && diffs.every(diff => diff.oldText === null)))
  const hunks: { before: string; after: string }[] = []
  let added = 0
  let removed = 0
  if (!created) {
    for (const diff of diffs) {
      const trimmed = trimContext(diff.oldText ?? '', diff.newText)
      countWork(counters, 'diffsComputed')
      const counts = diffChangeCounts(trimmed.before, trimmed.after)
      added += counts.added
      removed += counts.removed
      hunks.push({ before: trimmed.before, after: trimmed.after })
    }
  }
  const replaceAll = entry.name === 'edit' && record['replace_all'] === true
  if (!isWrite) return { path, added, removed, hunks, hiddenLines: 0, ...(replaceAll ? { replaceAll: true } : {}) }
  const argContent = typeof record['content'] === 'string' ? record['content'] : typeof record['file_text'] === 'string' ? record['file_text'] : undefined
  const content = argContent ?? (call?.card === 'diff' ? call.diffs[0]?.newText : diffs[0]!.newText)
  const text = content ?? ''
  const lines = textLines(text)
  return {
    path,
    added: created ? lines.length : added,
    removed,
    hunks: created ? [] : hunks,
    hiddenLines: 0,
    write: { bytes: Buffer.byteLength(text, 'utf8'), lines: lines.length, head: lines, created },
  }
}

function toolModel(resolved: ResolvedTool, family: TranscriptToolFamily, counters?: MayflyWorkCounters, renderRevision?: string, caches?: TranscriptModelCaches): TranscriptEntryModel {
  const revision = entryRevision(renderRevision, resolved.entry.updatedSeq)
  const cached = caches?.models.get(resolved)
  if (cached !== undefined && cached.renderRevision === revision) return cached
  countWork(counters, 'toolModelsBuilt')
  const { entry, outcome, call, result } = resolved
  const terminal = terminalModel(resolved)
  const web = webModel(resolved)
  const execute = executeModel(resolved)
  const generic = genericModel(resolved)
  // A patch reads from its own text, so it needs no presenter (one may still be on its way).
  const change = family === 'edit' || resolved.entry.name === 'write' || resolved.entry.name === 'apply_patch' || resolved.entry.name === 'str_replace_editor'
    ? fileChangeModel(resolved, counters)
    : undefined
  const images = imagesOf(entry.result?.content)
  const presentation = call === undefined && result === undefined
    ? undefined
    : createToolPresentationModel({
        id: entry.id,
        name: entry.name,
        ...(call === undefined ? {} : { call }),
        ...(result === undefined ? {} : { result }),
        ...(outcome === undefined ? {} : { outcome }),
      })
  const model: TranscriptEntryModel = {
    kind: 'transcript-tool',
    id: entry.id,
    seq: entry.seq,
    updatedSeq: entry.updatedSeq,
    turn: entry.turn,
    step: entry.step,
    callId: entry.callId,
    name: entry.name,
    family,
    ...processFacts(resolved),
    ...(entry.preparing === undefined ? {} : { preparing: entry.preparing }),
    ...(call === undefined ? {} : { title: call.title }),
    ...(generic === undefined ? {} : { generic }),
    ...(terminal === undefined ? {} : { terminal }),
    ...(execute === undefined ? {} : { execute }),
    ...(web === undefined ? {} : { web }),
    ...(images.length === 0 ? {} : { images }),
    ...(change === undefined ? {} : { change }),
    arguments: entry.arguments,
    startedAt: entry.startedAt,
    ...(revision === undefined ? {} : { renderRevision: revision }),
    ...(entry.result === undefined ? {} : {
      result: {
        text: entry.result.text,
        fullText: entry.result.text,
        // A stopped patch reads as what it is everywhere: the call did not do what it asked.
        isError: entry.result.isError || patchStopped(entry),
        endedAt: entry.result.endedAt,
        ...interruptionFacts(entry),
      },
    }),
    ...(presentation === undefined ? {} : { presentation }),
  }
  caches?.models.set(resolved, model)
  return model
}

function entryModel(entry: Exclude<ConversationEntry, ConversationToolEntry>): TranscriptEntryModel {
  switch (entry.kind) {
    case 'user':
      return {
        kind: 'transcript-user', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, text: entry.text,
        attachments: entry.attachments.map(image => image.kind === 'file' ? { ...image } : ({
          kind: 'image',
          attachmentId: image.attachmentId,
          mediaType: image.mediaType,
          bytes: image.bytes,
          width: image.width,
          height: image.height,
          ...(image.name === undefined ? {} : { name: image.name }),
          ...(image.originalDimensions === undefined ? {} : {
            originalDimensions: { ...image.originalDimensions },
          }),
        })),
      }
    case 'assistant':
      return {
        kind: 'transcript-assistant', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, step: entry.step,
        text: entry.text, streaming: entry.streaming,
        ...(entry.messageId === undefined ? {} : { messageId: entry.messageId }),
      }
    case 'thinking':
      return {
        kind: 'transcript-thinking', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, step: entry.step,
        text: entry.text, streaming: entry.streaming,
        ...(entry.outputProgress === undefined ? {} : { outputProgress: entry.outputProgress }),
        ...(entry.durationMs === undefined ? {} : { durationMs: entry.durationMs }),
      }
    case 'error':
      return {
        kind: 'transcript-error', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, message: entry.message,
        ...(entry.code === undefined ? {} : { code: entry.code }),
      }
    case 'interrupted':
      return { kind: 'transcript-interrupted', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn }
    case 'goal-change':
      return {
        kind: 'transcript-goal-change', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, operation: entry.operation,
        ...(entry.objective === undefined ? {} : { objective: entry.objective }),
        ...(entry.blockedReason === undefined ? {} : { blockedReason: entry.blockedReason }),
        ...(entry.roundsStarted === undefined ? {} : { rounds: entry.roundsStarted }),
        ...(entry.createdAt === undefined || entry.updatedAt === undefined ? {} : { elapsedMs: Math.max(0, entry.updatedAt - entry.createdAt) }),
      }
    case 'goal-round':
      return { kind: 'transcript-goal-round', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn, round: entry.round }
    case 'compaction':
      return {
        kind: 'transcript-compaction', id: entry.id, seq: entry.seq, updatedSeq: entry.updatedSeq, turn: entry.turn,
        state: entry.state, trigger: entry.trigger, startedAt: entry.startedAt,
        ...(entry.endedAt === undefined ? {} : { endedAt: entry.endedAt }),
        ...(entry.summaryAt === undefined ? {} : { summaryAt: entry.summaryAt }),
        ...(entry.compactionId === undefined ? {} : { compactionId: entry.compactionId }),
        ...(entry.shadowedCount === undefined ? {} : { shadowedCount: entry.shadowedCount }),
        ...(entry.shadowedTokens === undefined ? {} : { shadowedTokens: entry.shadowedTokens }),
        ...(entry.summary === undefined ? {} : { summary: entry.summary }),
        ...(entry.detail === undefined ? {} : { detail: entry.detail }),
        ...(entry.error === undefined ? {} : { error: entry.error }),
      }
  }
}

/** Convert one validated official whole value to a frozen Mayfly model. */
export function conversationTranscriptModel(
  projection: ConversationProjection,
  tools: ToolPresentationSource,
  generation = 0,
  renderRevision?: string,
  caches?: TranscriptModelCaches,
  counters?: MayflyWorkCounters,
  entryCounter: 'entriesMapped' | 'liveEntriesMapped' = 'entriesMapped',
): TranscriptModel {
  const entries: TranscriptEntryModel[] = []
  let run: ResolvedTool[] = []
  let runFamily: ToolFamily | undefined
  /** The group model of one unchanged run, or a freshly built one cached under its first member. */
  const groupModel = (family: 'read' | 'search' | 'command'): TranscriptEntryModel => {
    const first = run[0]!
    const updatedSeq = Math.max(...run.map(item => item.entry.updatedSeq))
    const revision = entryRevision(renderRevision, updatedSeq)
    const cached = caches?.groups.get(first)
    if (cached !== undefined && cached.revision === revision && cached.members.length === run.length
      && cached.members.every((member, index) => member === run[index])) return cached.model
    const model = family === 'search' ? searchGroupModel(run, counters, renderRevision)
      : family === 'command' ? commandGroupModel(run, counters, renderRevision)
        : readGroupModel(run, counters, renderRevision)
    caches?.groups.set(first, { members: [...run], revision, model })
    return model
  }
  const flushRun = (): void => {
    if (run.length === 0) return
    /* A single command keeps its lone card — the output preview carries more
       than a one-member group header would. */
    if (runFamily === 'command' && run.length === 1) entries.push(toolModel(run[0]!, 'command', counters, renderRevision, caches))
    else entries.push(groupModel(runFamily === 'search' ? 'search' : runFamily === 'command' ? 'command' : 'read'))
    run = []
    runFamily = undefined
  }
  for (const entry of projection.entries) {
    if (entry.kind !== 'tool') {
      // Reasoning within the run's own step keeps a grouped family together;
      // a later step's reasoning closes the run first so it never renders
      // above the calls it followed.
      if (entry.kind !== 'thinking' || (run.length > 0 && run.at(-1)!.entry.step !== entry.step)) flushRun()
      let model = caches?.entries.get(entry)
      if (model === undefined) {
        countWork(counters, entryCounter)
        model = entryModel(entry)
        caches?.entries.set(entry, model)
      }
      entries.push(model)
      continue
    }
    /* The registry retains an unchanged entry object across whole values, so
       an entry-keyed cache re-resolves only the calls that changed. */
    let resolved = caches?.tools.get(entry)
    if (resolved === undefined) {
      countWork(counters, entryCounter)
      resolved = resolveTool(entry, tools)
      caches?.tools.set(entry, resolved)
    }
    // A call whose arguments still stream has no shape yet to group by.
    const family = entry.preparing === undefined ? toolFamily(resolved) : 'other'
    const continuesRun = runFamily !== undefined
      && family === runFamily
      && entry.turn === run[0]!.entry.turn
    if (!continuesRun) flushRun()
    if (family === 'read' || family === 'search' || family === 'command') {
      run.push(resolved)
      runFamily = family
      continue
    }
    entries.push(toolModel(resolved, family, counters, renderRevision, caches))
  }
  flushRun()
  const turns: TranscriptTurnModel[] = (projection.turns ?? []).map(turn => ({
    turn: turn.turn,
    startedAt: turn.startedAt,
    ...(turn.endedAt === undefined ? {} : { endedAt: turn.endedAt }),
    ...(turn.outcome === undefined ? {} : { outcome: turn.outcome }),
  }))
  return createTranscriptModel('official-conversation', entries, projection.streaming, generation, turns)
}
