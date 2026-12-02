/**
 * The facts of tool calls at the three tiers every tool is designed at: a verbose block per call (the line and a short
 * body), a standard block for a run of calls of one kind (a head and a tree), and the stream's merged title for the compact
 * tier (`process-activity`). A call is reduced once to a {@link Call}: its tool name, target, outcome, and lazy bodies, so
 * the tiers differ only in how they lay the same facts out. What differs per category (phrases, merging, streaming) is the
 * descriptor in `tool-kinds`. A call that is still in flight is a pending line with its own time and its input under it: a
 * command's further lines, the code an edit or write is generating (the activity row names only the phase). Texts leave
 * here translated and sanitized.
 *
 * @module @ephemeral-ai/mayfly/transcript/tool-calls
 */

import { alignDiffLines, diffModel, trimContext } from '../core/diff-align.ts'
import { sanitizePluginText } from '../core/plugin-view.ts'
import { argumentDetail } from '@ephemeral-ai/mayfly-host/conversation'
import type { MayflyTranslate } from '../frontend/locale.ts'
import { isCancelled, type CommandCallModel, type ProcessActivity, type ReadCallModel, type SearchCallModel, type ToolInterruption, type TranscriptEntryModel, type TranscriptPatchFileModel } from '../frontend/models.ts'
import type { StreamRow } from '../components/transcript-view.ts'
import type { ToolBodyRow, ToolCodeFacts, ToolCommandFacts, ToolDiffHunk, ToolImageFacts, ToolLineState, ToolOutputFacts, ToolPatchFile, ToolStat } from '../components/tool-line.ts'
import { compactElapsedMs } from './agent-presentation.ts'
import { elapsedText, toolActivity } from './process-activity.ts'
import { partialStrings } from './partial-json.ts'
import { patchFiles } from './patch-files.ts'
import { ellipsize } from './present.ts'
import { deletesFiles } from './request-facts.ts'
import { kindOf, unitPhrase } from './tool-kinds.ts'
import { mcpArguments, mcpNameOf, mcpResultRows } from './tool-calls-mcp.ts'

/** Rows a verbose block's body shows. */
export const VERBOSE_BODY_ROWS = 6

/** Rows a generic verbose block's body shows once Ctrl+O opens the turn. */
export const OPEN_BODY_ROWS = 40

/** Rows of a file change's body at the Standard tier, settled or being generated. */
export const STANDARD_DIFF_ROWS = 6

/** Rows of input a running call shows at the Standard tier: a command's lines or code run input. */
export const STANDARD_INPUT_ROWS = 4

/** Maximum characters of a single-line Bash command shown inline inside `Bash(...)`. */
export const SHORT_COMMAND_MAX_CHARS = 40

/** Command lines shown for a collapsed long/multi-line Bash call at the Standard tier. */
export const STANDARD_COMMAND_LINES = 2

/** Output tail lines shown for a settled OK Bash call at the Standard tier. */
export const STANDARD_COMMAND_OK_ROWS = 3

/** Output tail lines shown for a settled failed Bash call at the Standard tier (and failed items in a group). */
export const STANDARD_COMMAND_ERROR_ROWS = 5

/** Output tail lines shown for a Bash call opened by turn-level Ctrl+O. */
export const TURN_OPEN_COMMAND_ROWS = 150

/** Maximum output lines rendered for a single Bash call opened by Enter. */
export const FULL_COMMAND_OUTPUT_ROWS = 2000

/** Rows shown for a File/Search/Inspect block opened by turn-level Ctrl+O. */
export const TURN_OPEN_FILE_ROWS = 150

/** Maximum rows rendered for a single File/Search/Inspect block opened by Enter. */
export const FULL_FILE_ROWS = 2000

/** Largest Read/Search run drawn unfolded in Standard before folding middle items. */
export const STANDARD_GROUP_MAX_ITEMS = 8

/** Leading items kept before the fold divider in a large Read/Search run. */
const STANDARD_GROUP_HEAD_ITEMS = 6

/** Trailing items kept after the fold divider in a large Read/Search run. */
const STANDARD_GROUP_TAIL_ITEMS = 2

/** Rows of a file change's body at the Verbose tier; Ctrl+O lifts it to {@link TURN_OPEN_FILE_ROWS}. */
export const VERBOSE_CHANGE_ROWS = 12

/** Characters of a salient argument kept on a row. */
const TARGET_MAX_CHARS = 80

/** Characters of a command kept on its line when no description leads it. */
const COMMAND_MAX_CHARS = 120

/** Characters of a command description kept on its header line. */
const DESCRIPTION_MAX_CHARS = 160

/** Characters of the failure reason kept on a line. */
const REASON_MAX_CHARS = 80

/** Characters of one non-command body row kept in the facts: the row clips to the width it is given. */
const BODY_ROW_MAX_CHARS = 200

/** How much of a tool block the reader opened: closed (tier default), turn-level Ctrl+O, or single-call Enter. */
export type CallExpansion = 'closed' | 'turn' | 'full'

/** Normalized Bash command and output facts shared by lone calls and command groups. */
export interface CommandFacts {
  /** Complete sanitized command text (trailing newlines stripped). */
  readonly full: string
  /** Non-empty logical lines for line-budget previews. */
  readonly lines: readonly string[]
  /** Whether the command is a single non-empty line within {@link SHORT_COMMAND_MAX_CHARS}. */
  readonly short: boolean
  /** Working directory override relative to the session directory, when it differs. */
  readonly cwd?: string
  /** Complete sanitized output text, absent when empty or `(no output)`. */
  readonly output?: string
}

/** The body of a call: its rows, and how many rows the output has in all. */
interface Body {
  readonly rows: readonly ToolBodyRow[]
  readonly total: number
  /** Whether the rows are the end of the output, so what is left out is above them. */
  readonly tail?: boolean
}

/** The body of a file change: an edit's hunks, or the lines of a write's code. */
type ChangeBody =
  // A patch: its body is its files (`Call.patch`), not one change.
  | { readonly kind: 'patch' }
  // `tail`: the change is still being written, so its last rows are what a block shows (a settled one shows its first).
  | {
    readonly kind: 'diff'
    readonly language?: string
    readonly numbered?: boolean
    readonly hunks: readonly { readonly before: string, readonly after: string, readonly header?: string, readonly rows: number, readonly digits: number }[]
    readonly hidden: number
    readonly tail?: boolean
  }
  | { readonly kind: 'code', readonly head: readonly string[], readonly total: number, readonly language?: string, readonly tail?: boolean }

/** Lazy syntax-highlighted code body for Read and structured JSON Inspect calls. */
interface CodeBodyFacts {
  readonly lines: readonly string[]
  readonly total: number
  readonly language?: string
  readonly start?: number
  readonly numbered?: boolean
}

/** Lazy wrapping text body for Search, Read directory, and multi-line error diagnostics. */
interface OutputBodyFacts {
  readonly lines: readonly string[]
  readonly total: number
  readonly lead?: 'output' | 'indent'
  readonly tone?: ToolOutputFacts['tone']
}

/** Where a call is: its arguments still stream, it runs, or it has settled (or was cut off). */
export type CallPhase = 'preparing' | 'running' | 'settled'

/** One call, in flight or settled (or cut off), reduced to what any tier lays out. */
export interface Call {
  readonly id: string
  /** The Harness's id of the call, which a request that waits on the user names. */
  readonly callId: string
  readonly activity: ProcessActivity
  readonly state: ToolLineState
  /** How the Harness cut the call short, when it did: its line gives that as the reason and has no body. */
  readonly interruption?: ToolInterruption
  readonly phase: CallPhase
  /** The tool's name as the model requested it, in the display form (`Read`, `WebSearch`). */
  readonly name: string
  /** The MCP server the tool is on, which a line names before the tool and a run of its calls names as its head. */
  readonly server?: string
  readonly target?: string
  /** Where an over-wide target shortens: `'middle'` for file paths so directory prefix and filename survive. */
  readonly targetCut?: 'end' | 'middle' | 'start'
  /** First-class description of what the call is for, shown in the header across all phases. */
  readonly description?: string
  /** What a line of a standard block calls it: the description or target, or the name and target of a tool the head does not name. */
  readonly label: string
  /** Tone of `label` in a standard group item; defaults to `accent`. */
  readonly labelTone?: 'default' | 'accent' | 'muted'
  /** Where an over-wide group item label shortens: `'middle'` for file paths. */
  readonly labelCut?: 'end' | 'middle' | 'start'
  /** Secondary short command shown after `·` beside a description label in a standard group item. */
  readonly labelDetail?: string
  /** Compact-tier single-line target fallback for a long/multi-line command without a description. */
  readonly compactTarget?: string
  /** Static context kept in a pending call's outcome (e.g. requested read line range). */
  readonly pendingNote?: string
  readonly outcome: readonly (string | undefined)[]
  readonly startedAt: number
  readonly endedAt?: number
  /** Lines a read returned, for the sum a standard block reports. */
  readonly lines?: number
  /** Matches a search found, for the sum a standard block reports. */
  readonly matches?: number
  readonly body: () => Body
  /** Virtualized syntax-highlighted code body for Read and Inspect JSON calls. */
  readonly codeBody?: () => CodeBodyFacts
  /** Virtualized wrapping text body for Search, Read directory, and multi-line/long error diagnostics. */
  readonly outputBody?: () => OutputBodyFacts
  /** Inline image preview facts for an expanded `read_image` call. */
  readonly image?: ToolImageFacts
  /** Whether an edit replaces every occurrence (`replace_all: true`), for its approval warning. */
  readonly replaceAll?: boolean
  /** What else the model said about the call, the muted row a block starts with: a command's directory, an MCP tool's args. */
  readonly args?: string
  /** A block's body when it comes in parts: a code run's code and what it printed. */
  readonly sections?: () => readonly CallSection[]
  /** A patch's files. */
  readonly patch?: readonly TranscriptPatchFileModel[]
  /** What the call was given, for the time it runs (non-command tools such as `run_code`). */
  readonly input: () => Body
  /** Normalized Bash command and output facts, when the call is a shell command. */
  readonly command?: CommandFacts
  /** A file change: its kind and diffstat, and the diff or code its body draws (while it is generated, too). */
  readonly file?: { readonly stat: ToolStat, readonly statInLine: boolean, readonly content: () => ChangeBody }
  /** A plan that was under review, once the user has decided it: its Markdown, which Ctrl+O opens again. */
  readonly plan?: string
  /** A call that waits on the user's decision: what the request shows under its line (the command, the asker's reason, a warning), or the plan under review. */
  readonly waiting?: { readonly rows: readonly ToolBodyRow[], readonly markdown?: string }
}

/** One part of a block's body: its label and rows, and how many rows it has in all. */
export interface CallSection {
  readonly label: string
  readonly rows: readonly ToolBodyRow[]
  readonly total: number
}

/** How a subagent the stream spawned stands: still working, or settled (`endedAt` and whether it failed). */
export type SpawnedChild = { readonly state: 'running' } | { readonly state: 'settled', readonly failed: boolean, readonly stopped?: boolean, readonly endedAt?: number }

/**
 * The children of the displayed conversation, by their session id. A spawn
 * finds its child through the native catalog (see `spawnedChildIds`); prompt
 * text is presentation, never correlation.
 */
export interface SpawnedChildren {
  readonly byId: ReadonlyMap<string, SpawnedChild>
  /** Which child each spawn call started, by call id. */
  readonly byCall: ReadonlyMap<string, string>
  /** The stream producer may retain a prompt index; presentation never reads it. */
  readonly byPrompt?: ReadonlyMap<string, SpawnedChild>
}

/** What the stream knows about calls beyond the model: what the user was asked and how each approval ended, by call id, and the children spawned. */
export interface CallFacts {
  readonly asked: ReadonlyMap<string, CallRequest>
  readonly decided: ReadonlyMap<string, 'allowed' | 'rejected'>
  readonly children?: SpawnedChildren
  /** The displayed Session's working directory, which a path under it is shown against. */
  readonly cwd?: string
}

/** The request that waits on the user about a call: its place in the queue and what the asker said. */
export interface CallRequest {
  readonly type: 'approval' | 'plan'
  readonly index: number
  readonly total: number
  readonly reason?: string
}

type ToolEntry = Extract<TranscriptEntryModel, { readonly kind: 'transcript-tool' }>

/**
 * The state a call reads as. A call the user stopped (`aborted`) or that never ran (`not-started`) is cancelled: it left no
 * effect, so it is no failure. A call whose outcome is unknown stays an error, because it may have had a side effect.
 */
function stateOf(state: 'pending' | 'ok' | 'error', interruption?: ToolInterruption): ToolLineState {
  return state === 'error' && isCancelled(interruption) ? 'cancelled' : state
}

/** The short reason a line gives for a call that was cut short, in place of the Harness's text. */
function interruptionText(interruption: ToolInterruption | undefined, t: MayflyTranslate): string | undefined {
  if (interruption === undefined) return undefined
  return t(interruption === 'aborted' ? 'interrupted' : interruption === 'unknown' ? 'outcome unknown' : 'not started')
}

/**
 * The display form of a tool's name: `web_search` reads `WebSearch`. The name is the tool's own, never a verb of ours; an
 * MCP tool keeps the name its server gave it (`mcpNameOf`).
 */
function nameOf(name: string): string {
  return name.split('_').filter(part => part !== '').map(part => part.charAt(0).toUpperCase() + part.slice(1)).join('')
}

/**
 * A tool's name as the activity row says it, where nothing else names its server.
 * @param name - the name as the model requested it.
 * @returns `Read`, or `github › get_issue`.
 */
export function flightName(name: string): string {
  if (toolActivity(name) !== 'mcp') return nameOf(name)
  const { server, tool } = mcpNameOf(name)
  return server === undefined ? tool : `${server} › ${tool}`
}

const NO_ROWS: Body = { rows: [], total: 0 }
const noRows = (): Body => NO_ROWS

function phaseOf(state: ToolLineState, preparing: boolean): CallPhase {
  if (state !== 'pending') return 'settled'
  return preparing ? 'preparing' : 'running'
}

/** The non-blank lines of a text, as the rows a running call shows in place of its target. */
function allLines(text: string): Body {
  const lines = text.split('\n').map(line => line.trimEnd()).filter(line => line.trim() !== '')
  return { rows: lines.slice(0, OPEN_BODY_ROWS).map(line => bodyRow(line)), total: lines.length }
}

function took(startedAt: number, endedAt: number | undefined): string | undefined {
  return endedAt === undefined ? undefined : elapsedText(endedAt - startedAt)
}

function flat(text: string, max: number): string | undefined {
  const line = text.split('\n').find(candidate => candidate.trim() !== '')
  return line === undefined ? undefined : ellipsize(sanitizePluginText(line.trim()), max)
}

/** Strip `Error: ` prefix and the Session directory prefix from an error message. */
function cleanErrorText(message: string | undefined, cwd: string | undefined): string | undefined {
  if (message === undefined) return undefined
  const stripped = message.replace(/^Error: /u, '').trim()
  if (stripped === '') return undefined
  const base = cwd?.replace(/[/\\]+$/u, '')
  return base !== undefined && base !== '' ? stripped.replaceAll(`${base}/`, '').replaceAll(`${base}\\`, '') : stripped
}

/** Why a call failed, in the words a line has room for: without the thrower's prefix, and with the Session's directory left out of any path. */
function reason(message: string | undefined, cwd: string | undefined): string | undefined {
  const cleaned = cleanErrorText(message, cwd)
  return cleaned === undefined ? undefined : flat(cleaned, REASON_MAX_CHARS)
}

/** Multi-line or over-long error diagnostic body shown under a failed call when expanded or verbose; absent when the header line already says it all. */
function errorOutput(message: string | undefined, cwd: string | undefined): OutputBodyFacts | undefined {
  const cleaned = cleanErrorText(message, cwd)
  if (cleaned === undefined || (!cleaned.includes('\n') && cleaned.length <= REASON_MAX_CHARS)) return undefined
  const lines = cleaned.split('\n').map(line => sanitizePluginText(line.replace(/\t/gu, '  ').trimEnd()))
  return { lines, total: lines.length, lead: 'output', tone: 'danger' }
}

/** Tiered overflow suffix matching the Bash expansion model: Ctrl+O → Enter → Ctrl+G. */
function expansionHint(expansion: CallExpansion, t: MayflyTranslate): string {
  return expansion === 'closed' ? t(' · Ctrl+O') : expansion === 'turn' ? t(' · Enter for full output') : t(' · Ctrl+G')
}

function exitText(exitCode: number | undefined, signal: string | undefined, t: MayflyTranslate): string | undefined {
  if (signal !== undefined) return t('signal {signal}', { signal })
  return exitCode === undefined || exitCode === 0 ? undefined : t('exit {code}', { code: exitCode })
}

function bodyRow(text: string, lead?: string, tone?: ToolBodyRow['tone']): ToolBodyRow {
  // Code keeps its indentation: only tabs and the end of an over-long row change.
  const kept = sanitizePluginText(text.replace(/\t/g, '  ').trimEnd())
  return { ...(lead === undefined ? {} : { lead }), text: kept.length <= BODY_ROW_MAX_CHARS ? kept : `${kept.slice(0, BODY_ROW_MAX_CHARS - 1)}…`, ...(tone === undefined ? {} : { tone }) }
}

/** The first non-blank lines of a text, and how many lines it has in all. */
function headOf(text: string, max: number): Body {
  const rows: ToolBodyRow[] = []
  let total = 0
  let from = 0
  while (from <= text.length) {
    let to = text.indexOf('\n', from)
    if (to === -1) to = text.length
    if (text.slice(from, to).trim() !== '') {
      total += 1
      if (rows.length < max) rows.push(bodyRow(text.slice(from, to).trimEnd()))
    }
    from = to + 1
  }
  return { rows, total }
}

/** A path as a line shows it: relative to the Session's directory when under it (`.` when equal, without `./` noise), or whole elsewhere. */
function underCwd(path: string, cwd: string | undefined): string {
  if (cwd !== undefined && cwd !== '') {
    const base = cwd.replace(/[/\\]+$/u, '')
    if (base !== '') {
      if (path === base) return '.'
      if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) return path.slice(base.length + 1)
    }
  }
  return path.startsWith('./') && path.length > 2 ? path.slice(2) : path
}

/** What an image read returned: its format, its size in pixels (with original dimensions when downscaled), and its size in bytes. */
function imageFacts(image: NonNullable<ReadCallModel['image']>, t: MayflyTranslate): readonly string[] {
  const dims = `${String(image.width)}×${String(image.height)}`
  const orig = image.originalDimensions
  const resized = orig !== undefined && (orig.width !== image.width || orig.height !== image.height)
    ? `${dims} (${t('from {width}×{height}', { width: orig.width, height: orig.height })})`
    : dims
  return [image.mediaType.replace(/^image\//u, ''), resized, sizeText(image.bytes)]
}

/** Lines under their numbers, in one column as wide as the last. */
function numberedRows(preview: readonly { readonly number: number, readonly text: string }[]): readonly ToolBodyRow[] {
  const width = String(preview.at(-1)?.number ?? 0).length
  return preview.map(line => bodyRow(line.text, String(line.number).padStart(width)))
}

function requestedRangeText(range: NonNullable<ReadCallModel['requestedRange']>, t: MayflyTranslate): string {
  return range.last === undefined
    ? t('from line {first}', { first: range.first })
    : t('lines {first}-{last}', { first: range.first, last: range.last })
}

function readCall(groupId: string, call: ReadCallModel, t: MayflyTranslate, cwd: string | undefined): Call {
  const state = stateOf(call.state, call.interruption)
  const shown = call.range === undefined ? undefined : call.range.last - call.range.first + 1
  const elapsed = took(call.startedAt, call.endedAt)
  const rangeNote = call.requestedRange === undefined ? undefined : requestedRangeText(call.requestedRange, t)
  const target = call.path === undefined ? call.label : underCwd(call.path, cwd)
  const lang = languageForRead(call.lang, call.path)
  const errDiag = state === 'error' && call.interruption === undefined ? errorOutput(call.error, cwd) : undefined
  let outcome: (string | undefined)[]
  if (call.interruption !== undefined) {
    outcome = [interruptionText(call.interruption, t)]
  } else if (state === 'error') {
    outcome = [
      ...(rangeNote === undefined ? [] : [rangeNote]),
      reason(call.error, cwd),
      ...(elapsed === undefined ? [] : [elapsed]),
    ]
  } else if (call.image !== undefined && state === 'ok') {
    outcome = [...imageFacts(call.image, t), ...(elapsed === undefined ? [] : [elapsed])]
  } else if (state === 'ok') {
    if (call.totalLines === 0 && (call.previewLines?.length ?? 0) === 0) {
      outcome = [t('empty file'), ...(elapsed === undefined ? [] : [elapsed])]
    } else if (shown !== undefined) {
      const lineLabel = call.totalLines !== undefined && shown < call.totalLines
        ? t('{first}-{last} of {total}', { first: call.range!.first, last: call.range!.last, total: call.totalLines })
        : t(shown === 1 ? '{count} line' : '{count} lines', { count: shown })
      outcome = [
        lineLabel,
        ...(call.truncatedByBytes === true ? [t('50 KB cap')] : []),
        ...(elapsed === undefined ? [] : [elapsed]),
      ]
    } else if (call.rawText !== undefined) {
      const count = call.rawText.split('\n').filter(line => line.trim() !== '').length
      outcome = [t(count === 1 ? '{count} item' : '{count} items', { count }), ...(elapsed === undefined ? [] : [elapsed])]
    } else {
      outcome = elapsed === undefined ? [undefined] : [elapsed]
    }
  } else {
    outcome = [undefined]
  }
  const hasPreview = state === 'ok' && call.previewLines !== undefined && call.previewLines.length > 0
  const image: ToolImageFacts | undefined = state === 'ok' && call.image?.attachmentId !== undefined
    ? {
        attachmentId: call.image.attachmentId,
        alt: [t('[image]'), target ?? call.image.name, ...imageFacts(call.image, t)].filter((part): part is string => part !== undefined && part !== '').join(' · '),
      }
    : undefined
  return {
    id: `${groupId}:${call.callId}`,
    callId: call.callId,
    activity: call.activity,
    state,
    phase: phaseOf(state, false),
    name: nameOf(call.name),
    ...(target === undefined ? {} : { target }),
    ...(call.path === undefined ? {} : { targetCut: 'middle' as const, labelCut: 'middle' as const }),
    label: target ?? nameOf(call.name),
    ...(rangeNote === undefined ? {} : { pendingNote: rangeNote }),
    ...(call.interruption === undefined ? {} : { interruption: call.interruption }),
    outcome,
    startedAt: call.startedAt,
    ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
    ...(shown === undefined ? {} : { lines: shown }),
    input: noRows,
    body: () => {
      if (state !== 'ok') return NO_ROWS
      const preview = call.previewLines ?? []
      return { rows: numberedRows(preview), total: shown ?? preview.length }
    },
    ...(hasPreview ? {
      codeBody: (): CodeBodyFacts => {
        const preview = call.previewLines!
        return {
          lines: preview.map(line => sanitizePluginText(line.text.replace(/\t/gu, '  ').trimEnd())),
          total: shown ?? preview.length,
          start: preview[0]!.number,
          numbered: true,
          ...(lang === undefined ? {} : { language: lang }),
        }
      },
    } : {}),
    ...(state === 'ok' && !hasPreview && call.rawText !== undefined ? {
      outputBody: (): OutputBodyFacts => {
        const rawLines = call.rawText!.split('\n').map(line => sanitizePluginText(line.replace(/\t/gu, '  ').trimEnd()))
        return { lines: rawLines, total: rawLines.length, lead: 'indent' }
      },
    } : errDiag === undefined ? {} : { outputBody: (): OutputBodyFacts => errDiag }),
    ...(image === undefined ? {} : { image }),
  }
}

function searchCall(groupId: string, call: SearchCallModel, t: MayflyTranslate, cwd: string | undefined): Call {
  const state = stateOf(call.state, call.interruption)
  const elapsed = took(call.startedAt, call.endedAt)
  let found: string | undefined
  let matches: number | undefined
  if (call.shape === 'paths') {
    const shownCount = call.paths?.length ?? 0
    const paths = call.pathsTotal ?? shownCount
    if (paths === 0) found = t('no matches')
    else if (call.truncated === true) {
      found = paths > shownCount && shownCount > 0
        ? t('{shown} of {total} paths (sampled)', { shown: shownCount, total: paths })
        : t('{count} paths (truncated)', { count: paths })
    } else {
      found = t(paths === 1 ? '{count} path' : '{count} paths', { count: paths })
    }
  } else if (call.shape === 'matches') {
    const files = call.files ?? []
    const shownMatches = files.reduce((sum, file) => sum + file.count, 0)
    matches = call.total ?? shownMatches
    if (matches === 0) found = t('no matches')
    else if (call.truncated === true) {
      found = matches > shownMatches && shownMatches > 0
        ? t('{shown} of {total} matches in {files} files (truncated)', { shown: shownMatches, total: matches, files: `${String(files.length)}+` })
        : t('{matches} in {files} (truncated)', {
            matches: t(matches === 1 ? '{count} match' : '{count} matches', { count: matches }),
            files: t(files.length === 1 ? '{count} file' : '{count} files', { count: files.length }),
          })
    } else {
      found = t('{matches} in {files}', {
        matches: t(matches === 1 ? '{count} match' : '{count} matches', { count: matches }),
        files: t(files.length === 1 ? '{count} file' : '{count} files', { count: files.length }),
      })
    }
  }
  // A path glob is its own quoting; a pattern reads as the text it looks for. Include filter rides in the main target.
  const sought = call.pattern === undefined ? call.detail : call.name === 'glob' ? call.pattern : `"${call.pattern}"`
  const scoped = call.scope === undefined ? sought : t('{pattern} in {path}', { pattern: sought, path: underCwd(call.scope, cwd) })
  const target = call.include === undefined ? scoped : `${scoped} · ${call.include}`
  const errDiag = state === 'error' && call.interruption === undefined ? errorOutput(call.error, cwd) : undefined
  const outcome = call.interruption !== undefined
    ? [interruptionText(call.interruption, t)]
    : [state === 'error' ? reason(call.error, cwd) : found, ...(elapsed === undefined ? [] : [elapsed])]
  return {
    id: `${groupId}:${call.callId}`,
    callId: call.callId,
    activity: call.activity,
    state,
    phase: phaseOf(state, false),
    name: nameOf(call.name),
    target,
    label: target,
    ...(call.interruption === undefined ? {} : { interruption: call.interruption }),
    outcome,
    startedAt: call.startedAt,
    ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
    ...(matches === undefined ? {} : { matches }),
    input: () => NO_ROWS,
    body: () => {
      if (state !== 'ok') return NO_ROWS
      if (call.shape === 'paths') {
        const paths = call.paths ?? []
        return { rows: paths.map(path => bodyRow(path)), total: call.pathsTotal ?? paths.length }
      }
      const rows = (call.files ?? []).flatMap(file => file.previews.map(match => bodyRow(match.line.trim(), `${file.path}:${String(match.lineNumber)}`)))
      return { rows, total: Math.max(rows.length, call.total ?? 0) }
    },
    ...(state === 'ok' && (call.shape === 'paths' || call.shape === 'matches') ? {
      outputBody: (): OutputBodyFacts => {
        if (call.shape === 'paths') {
          const paths = (call.paths ?? []).map(path => sanitizePluginText(underCwd(path, cwd)))
          return { lines: paths, total: Math.max(paths.length, call.pathsTotal ?? 0), lead: 'indent' }
        }
        const grouped: string[] = []
        let shownCount = 0
        for (const file of call.files ?? []) {
          if (file.previews.length === 0) continue
          grouped.push(`${sanitizePluginText(underCwd(file.path, cwd))} (${String(file.count)})`)
          const digits = String(file.previews.at(-1)?.lineNumber ?? 0).length
          for (const match of file.previews) {
            shownCount += 1
            grouped.push(`  ${String(match.lineNumber).padStart(digits)}  ${sanitizePluginText(match.line.replace(/\t/gu, '  ').trim())}`)
          }
        }
        const hidden = Math.max(0, (call.total ?? shownCount) - shownCount)
        return { lines: grouped, total: grouped.length + hidden, lead: 'indent' }
      },
    } : errDiag === undefined ? {} : { outputBody: (): OutputBodyFacts => errDiag }),
  }
}

/** Maximum characters kept per preview line when a Bash command block is collapsed or running. */
const COMMAND_PREVIEW_CHARS_PER_LINE = 90

function clipPreview(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1).trimEnd()}…`
}

function cleanCommand(raw: string | undefined): { readonly full: string, readonly lines: readonly string[], readonly short: boolean } | undefined {
  if (raw === undefined) return undefined
  const normalized = sanitizePluginText(raw.replace(/\r\n?/gu, '\n'))
  if (normalized.trim() === '') return undefined
  const rawLines = normalized.split('\n').map(line => line.replace(/\t/gu, '  ').trimEnd())
  while (rawLines.length > 0 && rawLines[0]!.trim() === '') rawLines.shift()
  while (rawLines.length > 0 && rawLines.at(-1)!.trim() === '') rawLines.pop()
  const lines = rawLines.filter(line => line.trim() !== '')
  return { full: rawLines.join('\n'), lines, short: rawLines.length === 1 && rawLines[0]!.trim().length <= SHORT_COMMAND_MAX_CHARS }
}

/** Sanitized Bash output with leading and trailing blank lines stripped, or `undefined` for blank / `(no output)`. */
function cleanCommandOutput(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const normalized = sanitizePluginText(raw.replace(/\r\n?/gu, '\n'))
  const trimmed = normalized.trim()
  if (trimmed === '' || trimmed === '(no output)') return undefined
  const lines = normalized.split('\n').map(line => line.replace(/\t/gu, '  ').trimEnd())
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  return lines.join('\n')
}

/** Shared header, group-item label, and command/output facts for one Bash call. */
function commandCallFields(
  rawCommand: string | undefined,
  rawDescription: string | undefined,
  rawCwd: string | undefined,
  rawOutput: string | undefined,
  name: string,
  sessionCwd: string | undefined,
  t: MayflyTranslate,
): Pick<Call, 'target' | 'description' | 'label' | 'labelTone' | 'labelDetail' | 'compactTarget' | 'args' | 'command'> {
  const cmd = cleanCommand(rawCommand)
  const description = rawDescription === undefined ? undefined : flat(rawDescription, DESCRIPTION_MAX_CHARS)
  const shownCwd = rawCwd !== undefined && rawCwd.trim() !== '' && rawCwd !== sessionCwd ? underCwd(rawCwd, sessionCwd) : undefined
  const output = cleanCommandOutput(rawOutput)
  const firstLine = cmd === undefined ? undefined : ellipsize(`${cmd.lines[0]!}${cmd.lines.length > 1 ? ' …' : ''}`, COMMAND_MAX_CHARS)
  const shortText = cmd?.short === true ? cmd.full.trim() : undefined
  const label = description ?? firstLine ?? name
  return {
    ...(shortText === undefined ? {} : { target: shortText }),
    ...(description === undefined ? {} : { description }),
    label,
    ...(description === undefined ? {} : { labelTone: 'default' as const }),
    ...(description !== undefined && shortText !== undefined ? { labelDetail: shortText } : {}),
    ...(shortText === undefined && description === undefined && firstLine !== undefined ? { compactTarget: firstLine } : {}),
    ...(shownCwd === undefined ? {} : { args: t('cwd {path}', { path: shownCwd }) }),
    ...(cmd === undefined && output === undefined ? {} : {
      command: {
        full: cmd?.full ?? '',
        lines: cmd?.lines ?? [],
        short: cmd?.short ?? true,
        ...(shownCwd === undefined ? {} : { cwd: shownCwd }),
        ...(output === undefined ? {} : { output }),
      },
    }),
  }
}

/** A long/multi-line Bash command as a syntax-highlighted block behind `$ `, capped when collapsed or running. */
function commandBlockLayout(cmd: CommandFacts, maxLines: number | undefined, t: MayflyTranslate): ToolCommandFacts | undefined {
  if (cmd.short) return undefined
  if (maxLines === undefined) return { text: cmd.full }
  const maxChars = maxLines * COMMAND_PREVIEW_CHARS_PER_LINE
  if (cmd.lines.length > maxLines) {
    return {
      text: clipPreview(cmd.lines.slice(0, maxLines).join('\n'), maxChars),
      more: `${t('… +{count} more', { count: cmd.lines.length - maxLines })}${t(' · Ctrl+O')}`,
    }
  }
  if (cmd.full.length > maxChars) {
    return {
      text: clipPreview(cmd.full, maxChars),
      more: t('Ctrl+O to expand'),
    }
  }
  return { text: cmd.full }
}

/** A settled Bash call's output tail as a virtualized wrapping text block behind `⎿ `. */
function commandOutputLayout(cmd: CommandFacts, cap: number, expansion: CallExpansion, t: MayflyTranslate): ToolOutputFacts | undefined {
  if (cmd.output === undefined || cap <= 0) return undefined
  const lines = cmd.output.split('\n')
  const shown = lines.slice(-cap)
  const left = lines.length - shown.length
  if (left <= 0) return { text: shown.join('\n') }
  const suffix = expansion === 'closed' ? t(' · Ctrl+O') : expansion === 'turn' ? t(' · Enter for full output') : t(' · Ctrl+G')
  return {
    text: shown.join('\n'),
    moreBefore: `${t('… +{count} earlier', { count: left })}${suffix}`,
  }
}

function commandCall(groupId: string, call: CommandCallModel, t: MayflyTranslate, cwd: string | undefined): Call {
  const state = stateOf(call.state, call.interruption)
  const name = nameOf(call.name)
  const why = interruptionText(call.interruption, t) ?? (state === 'error' ? exitText(call.exitCode, call.signal, t) ?? reason(call.error, cwd) : undefined)
  const output = state === 'pending' || call.interruption !== undefined ? undefined : call.output
  return {
    id: `${groupId}:${call.callId}`,
    callId: call.callId,
    activity: call.activity,
    state,
    phase: phaseOf(state, false),
    name,
    ...commandCallFields(call.command, call.description, call.cwd, output, name, cwd, t),
    ...(call.interruption === undefined ? {} : { interruption: call.interruption }),
    outcome: [why, took(call.startedAt, call.endedAt)],
    startedAt: call.startedAt,
    ...(call.endedAt === undefined ? {} : { endedAt: call.endedAt }),
    input: noRows,
    body: noRows,
  }
}

/** Highlight languages by file extension or Harness short `lang` id; aligned with `dsh-util-code-language` and `cli-highlight`. */
const LANGUAGES: Readonly<Record<string, string>> = {
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
  json: 'json', jsonc: 'json', jsonl: 'json', ndjson: 'json', ipynb: 'json',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  py: 'python', pyw: 'python', pyi: 'python',
  rs: 'rust', go: 'go', rb: 'ruby', rake: 'ruby', gemspec: 'ruby', java: 'java',
  sh: 'bash', bash: 'bash', zsh: 'bash', shellscript: 'bash',
  css: 'css', scss: 'scss', less: 'less',
  html: 'xml', htm: 'xml', xhtml: 'xml', xml: 'xml', xsd: 'xml', xsl: 'xml', xslt: 'xml', plist: 'xml', svg: 'xml', vue: 'xml', svelte: 'xml',
  yml: 'yaml', yaml: 'yaml',
  toml: 'ini', ini: 'ini', conf: 'ini', cfg: 'ini', env: 'ini', dotenv: 'ini', properties: 'ini',
  sql: 'sql',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hh: 'cpp', hpp: 'cpp', hxx: 'cpp',
  cs: 'csharp', kt: 'kotlin', kts: 'kotlin', swift: 'swift', php: 'php',
  lua: 'lua', bat: 'dos', cmd: 'dos', ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  r: 'r', jl: 'julia', dart: 'dart', scala: 'scala',
  clj: 'clojure', cljs: 'clojure', edn: 'clojure', erl: 'erlang', hrl: 'erlang',
  ex: 'elixir', exs: 'elixir', hs: 'haskell', fs: 'fsharp', fsi: 'fsharp', fsx: 'fsharp',
  vb: 'vbnet', pl: 'perl', pm: 'perl', v: 'verilog', sv: 'verilog', svh: 'verilog',
  proto: 'protobuf', nix: 'nix', make: 'makefile', mk: 'makefile', makefile: 'makefile', cmake: 'cmake',
  groovy: 'groovy', gradle: 'gradle', diff: 'diff', patch: 'diff', http: 'http',
  tex: 'latex', sty: 'latex', cls: 'latex', adoc: 'asciidoc',
}

function languageOf(path: string): string | undefined {
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const base = path.slice(slash + 1).toLowerCase()
  if (base === 'makefile' || base === 'gnumakefile') return 'makefile'
  const dot = base.lastIndexOf('.')
  if (dot < 0) return undefined
  return LANGUAGES[base.slice(dot + 1)]
}

/** Resolve a `cli-highlight` language from the Read presenter's `lang` hint or the file path. */
function languageForRead(lang: string | undefined, path: string | undefined): string | undefined {
  if (lang !== undefined && lang !== '') {
    const lower = lang.toLowerCase()
    return LANGUAGES[lower] ?? lower
  }
  return path === undefined ? undefined : languageOf(path)
}

/** A size as a line shows it: bytes under a kilobyte, then kilobytes with one decimal. */
function sizeText(bytes: number): string {
  return bytes < 1024 ? `${String(bytes)} B` : `${String(Math.round(bytes / 102.4) / 10)} KB`
}

/** The lines of a text, without the empty piece a closing newline leaves. */
function linesOf(text: string): string[] {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  return lines
}

function hasReplaceAllArg(rawArgs: string): boolean {
  try { return (JSON.parse(rawArgs) as { replace_all?: unknown }).replace_all === true } catch { return /"replace_all"\s*:\s*true\b/u.test(rawArgs) }
}

function insertLineArg(rawArgs: string): number | undefined {
  try {
    const value = (JSON.parse(rawArgs) as { insert_line?: unknown }).insert_line
    return typeof value === 'number' ? value : undefined
  } catch {
    const match = /"insert_line"\s*:\s*(\d+)/u.exec(rawArgs)
    return match === null ? undefined : Number(match[1])
  }
}

/**
 * The body of a file change that is still being written or awaiting approval: the code of a write/create so far, or the
 * two sides of an edit/str_replace/insert so far. Nothing is drawn until the model has written some of it.
 */
function liveChange(entry: ToolEntry, fields: Readonly<Record<string, string>>, path: string | undefined): { readonly content: () => ChangeBody, readonly stat: ToolStat } | undefined {
  const language = path === undefined ? undefined : languageOf(path)
  const styled = language === undefined ? {} : { language }
  const isEditor = entry.name === 'str_replace_editor'
  const editorCmd = isEditor ? fields['command'] : undefined
  if (entry.activity === 'write' || (isEditor && editorCmd === 'create')) {
    const content = fields['content'] ?? fields['file_text']
    if (content === undefined || content === '') return undefined
    const lines = linesOf(content)
    const streaming = entry.preparing !== undefined
    return {
      stat: { added: lines.length, removed: 0 },
      content: () => ({ kind: 'code', head: lines, total: lines.length, ...(streaming ? { tail: true } : {}), ...styled }),
    }
  }
  if (isEditor && editorCmd === 'insert') {
    const after = fields['new_str']
    if (after === undefined || after === '') return undefined
    const insertLine = insertLineArg(entry.arguments)
    const header = insertLine === undefined ? undefined : `after line ${String(insertLine)}`
    return {
      stat: { added: linesOf(after).length, removed: 0 },
      content: () => ({
        kind: 'diff',
        numbered: false,
        ...styled,
        hunks: [{ before: '', after, ...(header === undefined ? {} : { header }), ...hunkExtent('', after) }],
        hidden: 0,
        ...(entry.preparing === undefined ? {} : { tail: true }),
      }),
    }
  }
  const before = fields['old_string'] ?? fields['old_str']
  const after = fields['new_string'] ?? fields['new_str']
  if (before === undefined && after === undefined) return undefined
  // The context the change leaves alone is trimmed as a settled change's is, so the rows do not change on settling.
  const trimmed = trimContext(before ?? '', after ?? '', entry.preparing === undefined)
  const ops = alignDiffLines(trimmed.before, trimmed.after)
  return {
    // The lines the change adds and removes, not the two sides whole (a request shows this beside the path).
    stat: { added: ops.filter(op => op.type === 'add').length, removed: ops.filter(op => op.type === 'del').length },
    content: () => ({
      kind: 'diff',
      numbered: false,
      ...styled,
      hunks: [{ before: trimmed.before, after: trimmed.after, ...hunkExtent(trimmed.before, trimmed.after) }],
      hidden: 0,
      ...(entry.preparing === undefined ? {} : { tail: true }),
    }),
  }
}

/** A patch as a call: how many files, the diffstat over them, and the files as its body. A patch still being written has only what has streamed so far. */
function patchCall(entry: ToolEntry, t: MayflyTranslate, cwd: string | undefined): Call {
  const interruption = entry.result?.interruption
  const state = stateOf(entry.result === undefined ? 'pending' : entry.result.isError ? 'error' : 'ok', interruption)
  const files = entry.change?.files ?? (state === 'pending' ? patchFiles(partialStrings(entry.arguments).fields['input'] ?? '') : [])
  const name = nameOf(entry.name)
  const stat = { added: files.reduce((sum, file) => sum + file.added, 0), removed: files.reduce((sum, file) => sum + file.removed, 0) }
  const text = entry.result?.text ?? ''
  return {
    id: entry.id,
    callId: entry.callId,
    activity: entry.activity,
    state,
    phase: phaseOf(state, entry.preparing !== undefined),
    name,
    label: name,
    ...(interruption === undefined ? {} : { interruption }),
    outcome: interruption !== undefined ? [interruptionText(interruption, t)] : state === 'error' ? [reason(text, cwd)] : state === 'ok' && files.length > 0 ? [unitPhrase('edit', files.length, t)] : [],
    startedAt: entry.startedAt,
    ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }),
    input: () => NO_ROWS,
    // A patch that failed or stopped says what happened to each operation.
    body: () => state === 'error' ? headOf(text, OPEN_BODY_ROWS) : NO_ROWS,
    ...(files.length === 0 ? {} : { patch: files, file: { stat, statInLine: state === 'ok', content: (): ChangeBody => ({ kind: 'patch' }) } }),
  }
}

/** The files of a patch as a block shows them: a tree for multi-file patches at Standard, a 6-row preview for single-file patches at Standard, diffs within `cap` rows once open or asking, and only names while streaming. */
function patchLayout(
  files: readonly TranscriptPatchFileModel[],
  tier: 'verbose' | 'standard' | 'compact',
  running: boolean,
  cap: number | undefined,
  expansion: CallExpansion,
  asking: boolean,
  cwd: string | undefined,
  t: MayflyTranslate,
): { readonly files: readonly ToolPatchFile[], readonly filesTree: boolean, readonly more?: string } | undefined {
  if (tier === 'compact' && !asking) return undefined
  const shownPath = (file: TranscriptPatchFileModel): string => file.from === undefined ? underCwd(file.path, cwd) : `${underCwd(file.from, cwd)} → ${underCwd(file.path, cwd)}`
  const fact = (file: TranscriptPatchFileModel): ToolPatchFile => ({ kind: file.kind, path: sanitizePluginText(shownPath(file)), stat: { added: file.added, removed: file.removed } })
  if (running) return { files: files.map(file => ({ kind: file.kind, path: sanitizePluginText(shownPath(file)) })), filesTree: false }
  if (tier === 'standard' && expansion === 'closed' && !asking && files.length > 1) return { files: files.map(fact), filesTree: true }
  let room = cap ?? Number.MAX_SAFE_INTEGER
  let left = 0
  const rows = files.map((file): ToolPatchFile => {
    if (files.length > 1 && cap !== undefined) room -= 1
    const language = languageOf(file.path)
    const numbered = file.kind === 'A'
    const hunks: ToolDiffHunk[] = []
    left += file.hiddenLines
    for (const hunk of file.hunks) {
      const { rows: drawn, digits } = hunkExtent(hunk.before, hunk.after)
      const kept = cap === undefined ? drawn : Math.min(drawn, Math.max(0, room))
      left += drawn - kept
      room -= kept
      if (kept > 0) {
        hunks.push({
          before: hunk.before,
          after: hunk.after,
          numbered,
          ...(numbered ? { numberWidth: digits } : {}),
          ...(hunk.header === undefined ? {} : { header: hunk.header }),
          ...(kept < drawn ? { maxRows: kept } : {}),
          ...(language === undefined ? {} : { language }),
        })
      }
    }
    return { ...fact(file), ...(hunks.length === 0 ? {} : { diff: hunks }) }
  })
  const suffix = asking ? '' : expansionHint(expansion, t)
  return { files: rows, filesTree: false, ...(left > 0 ? { more: `${t('… +{count} rows', { count: left })}${suffix}` } : {}) }
}

/** An edit, write, or `str_replace_editor` mutation as a call: its tool name and path, the diffstat or size, and the diff or code as its body. */
function fileCall(entry: ToolEntry, t: MayflyTranslate, cwd: string | undefined): Call {
  const interruption = entry.result?.interruption
  const state = stateOf(entry.result === undefined ? 'pending' : entry.result.isError ? 'error' : 'ok', interruption)
  const change = entry.change
  // While the call is in flight the arguments are all there is: complete once it is committed, partial while they stream.
  const fields = entry.result === undefined && change === undefined ? partialStrings(entry.arguments).fields : {}
  const given = change?.path ?? fields['file_path'] ?? fields['path']
  const path = given === undefined ? undefined : underCwd(given, cwd)
  const target = path ?? (entry.detail === '' ? undefined : ellipsize(sanitizePluginText(entry.detail), TARGET_MAX_CHARS))
  const name = nameOf(entry.name)
  const write = change?.write
  const isUpdateWithDiff = write !== undefined && !write.created && change!.hunks.length > 0
  const replaceAll = change?.replaceAll === true || (entry.name === 'edit' && hasReplaceAllArg(entry.arguments))
  let outcome: (string | undefined)[]
  if (interruption !== undefined) {
    outcome = [interruptionText(interruption, t)]
  } else if (state === 'error') {
    outcome = [reason(entry.result?.text, cwd)]
  } else if (write !== undefined) {
    if (isUpdateWithDiff) {
      outcome = [t('updated')]
    } else if (write.created) {
      outcome = [t('created'), t(write.lines === 1 ? '{count} line' : '{count} lines', { count: write.lines }), sizeText(write.bytes)]
    } else {
      outcome = [t('updated'), ...(write.lines > 0 ? [t(write.lines === 1 ? '{count} line' : '{count} lines', { count: write.lines }), sizeText(write.bytes)] : [])]
    }
  } else {
    outcome = replaceAll ? [t('replace all')] : []
  }
  const hasStat = state === 'ok' && change !== undefined && (write === undefined || isUpdateWithDiff || (!write.created && change.added + change.removed > 0))
  const live = state === 'pending' ? liveChange(entry, fields, path) : undefined
  const errDiag = state === 'error' && interruption === undefined ? errorOutput(entry.result?.text, cwd) : undefined
  return {
    id: entry.id,
    callId: entry.callId,
    activity: entry.activity,
    state,
    phase: phaseOf(state, entry.preparing !== undefined),
    name,
    ...(target === undefined ? {} : { target: sanitizePluginText(target) }),
    ...(path === undefined ? {} : { targetCut: 'middle' as const, labelCut: 'middle' as const }),
    label: target ?? name,
    ...(interruption === undefined ? {} : { interruption }),
    ...(replaceAll ? { replaceAll: true } : {}),
    outcome,
    startedAt: entry.startedAt,
    ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }),
    input: () => NO_ROWS,
    body: () => NO_ROWS,
    ...(errDiag === undefined ? {} : { outputBody: (): OutputBodyFacts => errDiag }),
    ...(change === undefined || state !== 'ok' ? live === undefined ? {} : { file: { stat: live.stat, statInLine: false, content: live.content } } : {
      file: {
        stat: { added: change.added, removed: change.removed },
        statInLine: hasStat,
        content: (): ChangeBody => {
          const lang = languageOf(change.path)
          if (write !== undefined && !isUpdateWithDiff) {
            if (write.head.length === 0 && !write.created) return { kind: 'diff', numbered: false, hunks: [], hidden: 0 }
            return { kind: 'code', head: write.head, total: write.lines, ...(lang === undefined ? {} : { language: lang }) }
          }
          return {
            kind: 'diff',
            numbered: false,
            ...(lang === undefined ? {} : { language: lang }),
            hunks: change.hunks.map(hunk => ({ ...hunk, ...hunkExtent(hunk.before, hunk.after) })),
            hidden: change.hiddenLines,
          }
        },
      },
    }),
  }
}

/**
 * What the user answered a question call: how many questions, and a row each (the question's header or id, then the choice,
 * the typed answer, or `— skipped`). Undefined when the result is not the Harness's answer batch.
 */
function answeredQuestions(entry: ToolEntry, t: MayflyTranslate): { readonly count: number, readonly rows: readonly ToolBodyRow[] } | undefined {
  let answers: unknown
  try { answers = (JSON.parse(entry.result?.text ?? '') as { answers?: unknown }).answers } catch { return undefined }
  if (!Array.isArray(answers) || answers.length === 0) return undefined
  let asked: unknown
  try { asked = (JSON.parse(entry.arguments) as { questions?: unknown }).questions } catch { asked = undefined }
  const known = Array.isArray(asked) ? asked as readonly { id?: unknown, header?: unknown }[] : []
  const names = (answers as readonly { id?: unknown }[]).map(answer => {
    const id = typeof answer.id === 'string' ? answer.id : ''
    const header = known.find(question => question.id === id)?.header
    return typeof header === 'string' ? header : id
  })
  // The answers start in one column, behind the longest question name.
  const wide = Math.max(...names.map(name => name.length))
  const rows = (answers as readonly { id?: unknown, selected?: unknown, custom?: unknown }[]).map((answer, index): ToolBodyRow => {
    const lead = names[index]!.padEnd(wide)
    const given = [...Array.isArray(answer.selected) ? answer.selected as unknown[] : [], ...typeof answer.custom === 'string' && answer.custom !== '' ? [answer.custom] : []].filter((part): part is string => typeof part === 'string')
    return given.length === 0
      ? bodyRow(t('— skipped'), lead, 'warning')
      : bodyRow(given.join(' · '), lead)
  })
  return { count: rows.length, rows }
}

/** What a workflow's or a job's call is about, which its generic salient argument does not name: the run, the job. */
function ownedTarget(entry: ToolEntry): string | undefined {
  if (entry.activity !== 'workflow' && entry.activity !== 'jobs') return undefined
  // A workflow's name is inside its `meta` object; its arguments may still be streaming, so the reader starts at that object.
  const named = entry.activity === 'workflow'
    ? partialStrings(entry.arguments.slice(Math.max(0, entry.arguments.search(/"meta"\s*:/u) + 1)).replace(/^meta"\s*:/u, '')).fields['name']
    : partialStrings(entry.arguments).fields['job_id']
  return named === undefined ? undefined : ellipsize(sanitizePluginText(named), TARGET_MAX_CHARS)
}

/** What came of a call to an MCP tool that worked: its pictures, else how many items a JSON list holds, else its size. */
function mcpOutcome(images: NonNullable<ToolEntry['images']>, text: string, t: MayflyTranslate): readonly string[] {
  if (images.length === 1) return imageFacts(images[0]!, t)
  if (images.length > 1) return [t('{count} images', { count: images.length })]
  const items = mcpResultRows(text)?.items
  return [items === undefined ? sizeText(new TextEncoder().encode(text).length) : t(items === 1 ? '{count} item' : '{count} items', { count: items })]
}

function isInspectTool(name: string): boolean {
  return name.startsWith('cordis_inspect_') || name.endsWith('_inspect')
}

function inspectTarget(entry: ToolEntry, fields: Readonly<Record<string, string>>): string | undefined {
  const platform = fields['platform']
  const provider = fields['provider']
  const method = fields['method']
  if (platform !== undefined || provider !== undefined || method !== undefined) {
    const member = provider === undefined ? method : method === undefined ? provider : `${provider}.${method}`
    const structured = [platform, member].filter((part): part is string => part !== undefined && part !== '').join(' ')
    if (structured !== '') return structured
  }
  return entry.title !== undefined && entry.title !== '' ? entry.title : undefined
}

function inspectOutcome(text: string, t: MayflyTranslate): string {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (Array.isArray(record['providers'])) {
        const count = record['providers'].length
        return t(count === 1 ? '{count} provider' : '{count} providers', { count })
      }
      const data = record['data']
      if (Array.isArray(data)) {
        const count = data.length
        return t(count === 1 ? '{count} item' : '{count} items', { count })
      }
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const values = Object.values(data as Record<string, unknown>).filter(Array.isArray)
        if (values.length === 1) {
          const count = values[0]!.length
          return t(count === 1 ? '{count} item' : '{count} items', { count })
        }
      }
    }
  } catch { /* Non-JSON output falls back to byte size. */ }
  return sizeText(Buffer.byteLength(text, 'utf8'))
}

/** A call to an MCP tool's body: a row per picture, then its result, as rows to read when that is JSON. */
function mcpBody(images: NonNullable<ToolEntry['images']>, text: string): Body {
  const pictures = images.map(image => bodyRow(`[image ${image.mediaType} ${String(image.width)}×${String(image.height)}]`))
  const rows = mcpResultRows(text)?.lines
  // The result's text holds a bare `[image]` where each picture was, which the row above says better.
  const written = images.length === 0 ? text : text.split('\n').filter(line => line !== '[image]').join('\n')
  const shown = rows === undefined ? headOf(written, OPEN_BODY_ROWS) : { rows: rows.slice(0, OPEN_BODY_ROWS).map(line => bodyRow(line)), total: rows.length }
  return { rows: [...pictures, ...shown.rows], total: pictures.length + shown.total }
}

/** Why a call to an MCP tool failed, under its line: without the thrower's prefix, and nothing when the line already said it all. */
function mcpFailure(text: string): Body {
  const words = text.replace(/^Error: /u, '').trim()
  return !words.includes('\n') && words.length <= REASON_MAX_CHARS ? NO_ROWS : headOf(words, OPEN_BODY_ROWS)
}

function loneCall(entry: ToolEntry, t: MayflyTranslate, cwd: string | undefined): Call {
  const exit = exitText(entry.terminal?.exitCode, entry.terminal?.signal, t)
  const interruption = entry.result?.interruption
  const state = stateOf(entry.result === undefined ? 'pending' : entry.result.isError || exit !== undefined ? 'error' : 'ok', interruption)
  const web = entry.web
  const text = entry.result?.text ?? ''
  const mcp = entry.activity === 'mcp' ? { ...mcpNameOf(entry.name), ...mcpArguments(entry.arguments) } : undefined
  const inspect = isInspectTool(entry.name)
  const images = entry.images ?? []
  // A call whose arguments still stream names the target as far as they have gone; commands and inspect tools also parse fields.
  const fields = entry.preparing !== undefined || entry.activity === 'commands' || inspect || entry.activity === 'read' || entry.activity === 'readImage'
    ? partialStrings(entry.arguments).fields
    : undefined
  // A command in the background has no terminal: it starts, and a job has it from then on.
  const background = entry.activity === 'commands' && entry.terminal === undefined && entry.execute !== undefined
  const rawCommand = entry.terminal?.command ?? (entry.activity === 'commands' ? entry.execute?.input ?? fields?.['command'] : undefined)
  const rawDescription = entry.activity === 'commands' ? entry.terminal?.description ?? entry.execute?.note ?? fields?.['description'] : undefined
  const isShellCommand = entry.terminal !== undefined || background || (entry.activity === 'commands' && (rawCommand !== undefined || rawDescription !== undefined))
  // `run_code` is the executor's own transport and no registered tool: it has no presenter, only its arguments.
  const code = entry.activity === 'code' ? partialStrings(entry.arguments).fields['code'] : undefined
  const isReadPath = entry.activity === 'read' || entry.activity === 'readImage'
  const rawReadPath = isReadPath ? fields?.['file_path'] ?? fields?.['path'] ?? (entry.detail !== '' ? entry.detail : undefined) : undefined
  let preparingSearchTarget: string | undefined
  if (entry.activity === 'search' && !inspect && entry.preparing !== undefined && fields !== undefined) {
    const pattern = fields['pattern']
    if (pattern !== undefined && pattern !== '') {
      const sought = entry.name === 'glob' ? pattern : `"${pattern}"`
      const scope = fields['path']
      const scoped = scope === undefined || scope === '' ? sought : t('{pattern} in {path}', { pattern: sought, path: underCwd(scope, cwd) })
      const include = fields['include']
      preparingSearchTarget = include === undefined || include === '' ? scoped : `${scoped} · ${include}`
    }
  }
  const salient = ownedTarget(entry) ?? ellipsize(sanitizePluginText(entry.preparing === undefined ? entry.detail : argumentDetail(fields!)), TARGET_MAX_CHARS)
  // The arguments the model gave: a query, an address, a file path, an inspect target, else the salient one (not the tool's own name).
  const target = mcp !== undefined ? mcp.target
    : inspect ? inspectTarget(entry, fields!) ?? (salient === '' || salient === entry.name ? undefined : salient)
    : rawReadPath !== undefined ? underCwd(rawReadPath, cwd)
    : preparingSearchTarget !== undefined ? preparingSearchTarget
    : web?.kind === 'fetch' ? web.url
    : entry.activity === 'webSearch' && salient !== '' ? `"${salient}"`
    : salient === '' || salient === entry.name ? undefined : salient
  const outcome: (string | undefined)[] = []
  if (entry.result !== undefined) {
    if (interruption !== undefined) outcome.push(interruptionText(interruption, t))
    else if (state === 'error') outcome.push(exit ?? reason(text, cwd))
    else if (background) outcome.push(t('background'))
    else if (mcp !== undefined) outcome.push(...mcpOutcome(images, text, t))
    else if (inspect) outcome.push(inspectOutcome(text, t))
    else if (web?.kind === 'fetch') {
      outcome.push(String(web.statusCode), `${String(Math.max(1, Math.round(text.length / 1024)))} KB`, web.truncated ? t('truncated') : undefined)
    } else if (web?.kind === 'search') {
      outcome.push(t(web.sources.length === 1 ? '{count} source' : '{count} sources', { count: web.sources.length }))
    }
    if (!background || state === 'error') outcome.push(took(entry.startedAt, entry.result.endedAt))
  }
  // The plan under review reads as what the user decided, with how many steps it listed: approved; rejected; or sent back,
  // which the tool tells by the revision it carries (`their feedback: …`) and the line quotes.
  const plan = entry.name === 'exit_plan_mode' && (state === 'ok' || (state === 'error' && interruption === undefined))
  const revision = plan && state === 'error' ? /their feedback: ([\s\S]+)$/u.exec(entry.result?.text ?? '')?.[1] : undefined
  const sentBack = revision !== undefined && revision.trim() !== ''
  const name = plan ? t(state === 'ok' ? 'Plan approved' : sentBack ? 'Plan sent back' : 'Plan rejected') : mcp?.tool ?? nameOf(entry.name)
  const planText = plan ? partialStrings(entry.arguments).fields['plan'] : undefined
  // A question the user answered reads as what happened; Verbose lists each question with its answer.
  const answered = entry.activity === 'questions' && state === 'ok' && interruption === undefined ? answeredQuestions(entry, t) : undefined
  if (answered !== undefined) {
    return {
      id: entry.id, callId: entry.callId, activity: entry.activity, state, phase: phaseOf(state, false),
      name: t(answered.count === 1 ? 'Answered {count} question' : 'Answered {count} questions', { count: answered.count }),
      label: t(answered.count === 1 ? 'Answered {count} question' : 'Answered {count} questions', { count: answered.count }),
      outcome, startedAt: entry.startedAt, endedAt: entry.result!.endedAt,
      input: () => NO_ROWS,
      body: () => ({ rows: answered.rows, total: answered.rows.length }),
    }
  }
  if (isShellCommand) {
    const rawOutput = state === 'pending' || interruption !== undefined || (background && state !== 'error')
      ? undefined
      : entry.terminal?.output ?? (entry.result === undefined ? undefined : entry.result.text)
    const rawCwd = entry.terminal?.cwd ?? fields?.['workdir']
    return {
      id: entry.id,
      callId: entry.callId,
      activity: entry.activity,
      state,
      ...(interruption === undefined ? {} : { interruption }),
      phase: phaseOf(state, entry.preparing !== undefined),
      name,
      ...commandCallFields(rawCommand, rawDescription, rawCwd, rawOutput, name, cwd, t),
      outcome,
      startedAt: entry.startedAt,
      ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }),
      input: noRows,
      body: noRows,
    }
  }
  if (plan) outcome.splice(0, outcome.length, planSteps(planText, t), sentBack ? `"${flat(revision, REASON_MAX_CHARS)!}"` : undefined)
  const inspectJson = inspect && state === 'ok' && (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))
  const inspectErr = inspect && state === 'error' && interruption === undefined ? errorOutput(text, cwd) : undefined
  const readErr = isReadPath && state === 'error' && interruption === undefined ? errorOutput(text, cwd) : undefined
  const diag = inspectErr ?? readErr
  return {
    id: entry.id,
    callId: entry.callId,
    activity: entry.activity,
    state: sentBack ? 'returned' : state,
    ...(interruption === undefined ? {} : { interruption }),
    phase: phaseOf(state, entry.preparing !== undefined),
    name,
    ...(mcp?.server === undefined ? {} : { server: mcp.server }),
    ...(target === undefined || plan ? {} : { target }),
    ...(rawReadPath === undefined ? {} : { targetCut: 'middle' as const, labelCut: 'middle' as const }),
    label: plan ? name : kindOf(entry.activity).headed ? target ?? name : `${name}${target === undefined ? '' : `(${target})`}`,
    outcome,
    startedAt: entry.startedAt,
    ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }),
    ...(planText === undefined || planText.trim() === '' ? {} : { plan: sanitizePluginText(planText) }),
    ...(mcp?.args === undefined ? {} : { args: mcp.args }),
    ...(code === undefined || state === 'pending' ? {} : { sections: (): readonly CallSection[] => codeSections(code, text) }),
    ...(inspectJson ? {
      codeBody: (): CodeBodyFacts => {
        const jsonLines = linesOf(text).map(line => sanitizePluginText(line.replace(/\t/gu, '  ').trimEnd()))
        return { lines: jsonLines, total: jsonLines.length, language: 'json', numbered: false }
      },
    } : {}),
    ...(diag === undefined ? {} : { outputBody: (): OutputBodyFacts => diag }),
    input: () => code !== undefined ? allLines(code) : NO_ROWS,
    body: () => {
      // A decided plan reads as the plan itself (its Markdown), not the tool's one-line answer.
      if (plan) return NO_ROWS
      // A view owns what such a call started; only why it failed is the stream's to say.
      if (kindOf(entry.activity).owner !== undefined && state !== 'error') return NO_ROWS
      // A loaded skill's text is the model's.
      if (entry.activity === 'skill' && state !== 'error') return NO_ROWS
      // A failed read/inspect handles multi-line diagnostics via `outputBody` (short errors stay in the header).
      if ((isReadPath || inspect) && state === 'error') return NO_ROWS
      if (mcp !== undefined) return state === 'ok' ? mcpBody(images, text) : mcpFailure(text)
      if (web?.kind === 'search') {
        return { rows: web.sources.map(source => bodyRow(source.title === undefined ? source.url : `${source.title} · ${source.url.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')}`)), total: web.sources.length }
      }
      return headOf(text, OPEN_BODY_ROWS)
    },
  }
}

/** A code run's body: the code it was given, numbered, and what it printed. */
function codeSections(code: string, output: string): readonly CallSection[] {
  const source = linesOf(code)
  const printed = headOf(output, OPEN_BODY_ROWS)
  return [
    { label: 'code', rows: numberedRows(source.slice(0, OPEN_BODY_ROWS).map((text, index) => ({ number: index + 1, text }))), total: source.length },
    { label: 'output', rows: printed.rows, total: printed.total },
  ]
}

/**
 * A spawn whose child is known reads as the child does: a child still working
 * keeps the call pending (the Agents view has its time), a child that settled
 * gives the call its own time and, when it failed, its failure. The activation
 * acknowledgement lands within milliseconds, so the call alone would read
 * finished at once.
 */
function whileSpawned(call: Call, children: SpawnedChildren | undefined, t: MayflyTranslate): Call {
  if (call.activity !== 'subagents' || call.state !== 'ok') return call
  const childId = children?.byCall.get(call.callId)
  const child = childId === undefined ? undefined : children?.byId.get(childId)
  if (child === undefined) return call
  const { endedAt: _ended, ...open } = call
  if (child.state === 'running') {
    return { ...open, state: 'pending', phase: 'running', outcome: [] }
  }
  const endedAt = child.endedAt ?? call.endedAt
  return {
    ...open,
    state: child.stopped === true ? 'cancelled' : child.failed ? 'error' : 'ok',
    phase: 'settled',
    outcome: [child.stopped === true ? t('stopped') : child.failed ? t('failed') : undefined, took(call.startedAt, endedAt)],
    ...(endedAt === undefined ? {} : { endedAt }),
  }
}

/** A call in flight as a pending line's outcome: the whole seconds it has taken so far, nothing in the first second. */
function pendingElapsed(ms: number): string | undefined {
  return ms < 1000 ? undefined : compactElapsedMs(ms)
}

/**
 * A call that is in flight, as the stream shows it: once it runs, its time so far is its outcome. While the model still
 * writes its arguments it has no time of its own (the activity row counts the turn's), nor while a view owns the time.
 */
function whilePending(call: Call, now: number): Call {
  if (call.state !== 'pending') return call
  const silent = call.phase === 'preparing' || kindOf(call.activity).owner !== undefined
  const time = silent ? undefined : pendingElapsed(Math.max(0, now - call.startedAt))
  if (call.pendingNote !== undefined) return { ...call, outcome: time === undefined ? [call.pendingNote] : [call.pendingNote, time] }
  return { ...call, outcome: silent ? [] : [time] }
}

/**
 * The calls of one entry, in the order they were made: a call in flight is pending with the time it has taken so far, and
 * a call the Harness cut short is cancelled (stopped, or never started) or failed (its outcome is unknown), with a short
 * reason. A call whose arguments still stream is pending too: the stream shows it as
 * soon as the model names it. The call a request waits on is not pending but waiting: it shows the request instead of a time.
 * @param entry - a tool or a group of read, search, or command calls.
 * @param t - translator for the transcript namespace.
 * @param now - the time, which a pending call measures its own against.
 * @param requests - the request that waits on the user and the approvals decided, by the id of the call they are about, and the children the spawns started.
 * @returns the calls.
 */
export function callsOf(entry: TranscriptEntryModel, t: MayflyTranslate, now: number, requests?: CallFacts): readonly Call[] {
  const calls: Call[] = []
  switch (entry.kind) {
    case 'transcript-read-group': for (const call of entry.reads) calls.push(readCall(entry.id, call, t, requests?.cwd)); break
    case 'transcript-search-group': for (const call of entry.searches) calls.push(searchCall(entry.id, call, t, requests?.cwd)); break
    case 'transcript-command-group': for (const call of entry.commands) calls.push(commandCall(entry.id, call, t, requests?.cwd)); break
    case 'transcript-tool':
      calls.push(
        entry.name === 'apply_patch' ? patchCall(entry, t, requests?.cwd)
        : entry.change !== undefined || kindOf(entry.activity).streams || (entry.name === 'str_replace_editor' && partialStrings(entry.arguments).fields['command'] !== 'view')
          ? fileCall(entry, t, requests?.cwd)
          : loneCall(entry, t, requests?.cwd),
      )
      break
    default: break
  }
  return calls.map((call) => {
    const request = call.state === 'pending' && call.phase === 'running' ? requests?.asked.get(call.callId) : undefined
    if (request !== undefined) return awaiting(call, request, entry, t)
    return decided(whileSpawned(whilePending(call, now), requests?.children, t), requests?.decided.get(call.callId), t)
  })
}

/** A settled call that was put to the user says what the user decided: `allowed` before its outcome, `rejected` in place of the failure. */
function decided(call: Call, decision: 'allowed' | 'rejected' | undefined, t: MayflyTranslate): Call {
  if (decision === undefined) return call
  if (decision === 'allowed' && call.state === 'ok') return { ...call, outcome: [t('allowed'), ...call.outcome] }
  if (decision === 'rejected' && call.state === 'error') return { ...call, outcome: [t('rejected')] }
  return call
}

/** How many steps a plan lists: its numbered lines. */
function planSteps(plan: string | undefined, t: MayflyTranslate): string | undefined {
  const count = plan === undefined ? 0 : plan.split('\n').filter(line => /^\s*\d+[.)]\s/u.test(line)).length
  return count === 0 ? undefined : t(count === 1 ? '{count} step' : '{count} steps', { count })
}

/**
 * A call that waits on the user's decision, as the stream shows it: `? Bash(command) · 1 of 3 waiting` open, with the
 * command's own lines, what the asker said, and the warning a deleting command earns; an edit or write shows its diff or
 * code (the block's change layout, which an open request never caps at the tier's rows), and a plan its Markdown. The
 * time is not shown: the user's wait is the activity row's.
 */
function awaiting(call: Call, request: CallRequest, entry: TranscriptEntryModel, t: MayflyTranslate): Call {
  const rows: ToolBodyRow[] = []
  const fields = entry.kind === 'transcript-tool' ? partialStrings(entry.arguments).fields : {}
  let markdown: string | undefined
  if (request.type === 'plan') {
    const plan = fields['plan']
    if (plan !== undefined && plan.trim() !== '') markdown = sanitizePluginText(plan)
  } else if (call.activity === 'commands') {
    // Check the complete, untruncated command for destructive operations; long/multi-line commands render full via `command`.
    if (deletesFiles(call.command?.full ?? call.target ?? '')) rows.push(bodyRow(t('⚠ deletes files'), undefined, 'warning'))
  } else {
    if (call.replaceAll === true) rows.push(bodyRow(t('⚠ replaces all occurrences'), undefined, 'warning'))
    if (call.patch?.some(file => file.kind === 'D') === true) rows.push(bodyRow(t('⚠ deletes files'), undefined, 'warning'))
  }
  // The line of a call to an MCP tool counts what it left out, and the user decides on all of it.
  if (call.activity === 'mcp' && call.args !== undefined) rows.push(bodyRow(call.args, undefined, 'muted'))
  if (request.reason !== undefined && request.reason !== '') rows.push(bodyRow(request.reason, undefined, 'muted'))
  const place = request.total > 1 ? t('{index} of {total} waiting', { index: request.index, total: request.total }) : t('waiting')
  const waiting = { rows, ...(markdown === undefined ? {} : { markdown }) }
  // A plan is named for what it is, with how many steps it lists, not by the tool that submitted it.
  if (request.type === 'plan') {
    const { target: _target, ...rest } = call
    const name = t('Plan ready for review')
    return { ...rest, state: 'waiting', name, label: name, outcome: [planSteps(fields['plan'], t)], waiting }
  }
  return { ...call, state: 'waiting', outcome: [place], waiting }
}

/** A block's body in parts: each under its muted label and within half the block's rows, unless Ctrl+O opened it. */
function sectionRows(sections: readonly CallSection[], cap: number, open: boolean, hint: string, t: MayflyTranslate): Body {
  const limit = open ? OPEN_BODY_ROWS : Math.max(1, Math.floor(cap / 2))
  const rows = sections.flatMap((section): ToolBodyRow[] => {
    const shown = section.rows.slice(0, limit)
    const left = section.total - shown.length
    return [
      { text: section.label, tone: 'muted' },
      ...shown.map(row => ({ ...row, lead: row.lead === undefined ? ' ' : ` ${row.lead}` })),
      ...left > 0 ? [{ lead: ' ', text: `${t('… +{count} more', { count: left })}${hint}`, tone: 'muted' as const }] : [],
    ]
  })
  return { rows, total: rows.length }
}

function outcomeText(call: Call): string | undefined {
  const text = call.outcome.filter((part): part is string => part !== undefined && part !== '').join(' · ')
  return text === '' ? undefined : sanitizePluginText(text)
}

/** The rows a hunk draws and the digits of its largest line number, which the hunks of one edit share as one gutter. */
function hunkExtent(before: string, after: string): { readonly rows: number, readonly digits: number } {
  const model = diffModel(alignDiffLines(before, after), { context: 1 })
  return { rows: model.length, digits: model.digits }
}

/** The last rows of a hunk that fit `cap` rows: the text of each side from the first kept row, and the numbers the first row has before and after the change. */
function tailHunk(hunk: { readonly before: string, readonly after: string }, cap: number): { readonly before: string, readonly after: string, readonly start: number, readonly beforeStart: number, readonly rows: number, readonly kept: number } {
  const ops = alignDiffLines(hunk.before, hunk.after)
  const rowsOf = (from: number): number => diffModel(ops.slice(from), { context: 1 }).length
  const total = rowsOf(0)
  let from = 0
  while (from < ops.length && rowsOf(from) > cap) from += 1
  // Only one unchanged line of context leads the window, so no `⋯` stands above it.
  while (ops[from]?.type === 'ctx' && ops[from + 1]?.type === 'ctx') from += 1
  const kept = ops.slice(from)
  return {
    before: kept.filter(op => op.type !== 'add').map(op => op.text).join('\n'),
    after: kept.filter(op => op.type !== 'del').map(op => op.text).join('\n'),
    // The rows dropped above the window move the first number down on each side by the lines they had there.
    start: 1 + ops.slice(0, from).filter(op => op.type !== 'del').length,
    beforeStart: 1 + ops.slice(0, from).filter(op => op.type !== 'add').length,
    rows: total,
    kept: rowsOf(from),
  }
}

/** The diff or code body of a file change within `cap` rows (unbounded when `cap` is undefined), and the row that says how much is left out. */
function changeLayout(
  call: Call,
  cap: number | undefined,
  expansion: CallExpansion,
  asking: boolean,
  t: MayflyTranslate,
): { readonly diff?: readonly ToolDiffHunk[], readonly code?: ToolCodeFacts, readonly more?: string, readonly moreBefore?: string } {
  const content = call.file!.content()
  if (content.kind === 'patch') return {}
  const hint = asking ? '' : expansionHint(expansion, t)
  const earlier = (count: number): string => `${t('… +{count} earlier', { count })}${hint}`
  if (content.kind === 'code' && content.tail === true) {
    const rows = cap === undefined ? content.head : content.head.slice(-cap)
    const left = content.total - rows.length
    return {
      code: { text: rows.join('\n'), start: content.total - rows.length + 1, ...(content.language === undefined ? {} : { language: content.language }) },
      ...(left > 0 ? { moreBefore: earlier(left) } : {}),
    }
  }
  if (content.kind === 'diff' && content.tail === true && content.hunks.length > 0) {
    const firstHunk = content.hunks[0]!
    const shown = tailHunk(firstHunk, cap ?? Number.MAX_SAFE_INTEGER)
    const left = shown.rows - shown.kept + content.hidden
    return {
      diff: [{
        before: shown.before,
        after: shown.after,
        ...(content.numbered === undefined ? {} : { numbered: content.numbered }),
        ...(content.numbered !== false ? { start: shown.start, beforeStart: shown.beforeStart } : {}),
        ...(firstHunk.header === undefined ? {} : { header: firstHunk.header }),
        ...(content.language === undefined ? {} : { language: content.language }),
      }],
      ...(left > 0 ? { moreBefore: earlier(left) } : {}),
    }
  }
  if (content.kind === 'code') {
    const rows = cap === undefined ? content.head : content.head.slice(0, cap)
    const left = content.total - rows.length
    return {
      code: { text: rows.join('\n'), ...(content.language === undefined ? {} : { language: content.language }) },
      ...(left > 0 ? { more: `${t('… +{count} more', { count: left })}${hint}` } : {}),
    }
  }
  if (content.hunks.length === 0) return {}
  const numbered = content.numbered !== false
  const styled = {
    ...(content.numbered === undefined ? {} : { numbered: content.numbered }),
    ...(numbered ? { numberWidth: Math.max(...content.hunks.map(hunk => hunk.digits)) } : {}),
    ...(content.language === undefined ? {} : { language: content.language }),
  }
  let room = cap ?? Number.MAX_SAFE_INTEGER
  let hidden = content.hidden
  const hunks: ToolDiffHunk[] = []
  let cut = false
  for (const hunk of content.hunks) {
    // The `⋯` between two hunks takes a row of the budget when bounded.
    if (hunks.length > 0 && cap !== undefined) room -= 1
    if (room <= 0) { hidden += hunk.rows; continue }
    const header = hunk.header === undefined ? {} : { header: hunk.header }
    if (cap === undefined || hunk.rows <= room) {
      hunks.push({ before: hunk.before, after: hunk.after, ...header, ...styled })
      room -= hunk.rows
    } else {
      // The hunk that does not fit ends with the row that counts everything left out, its own and the hunks after it.
      hunks.push({ before: hunk.before, after: hunk.after, maxRows: room, ...header, ...styled })
      hidden += hunk.rows - room
      cut = true
      room = 0
    }
  }
  const left = hidden > 0 ? `${t('… +{count} rows', { count: hidden })}${hint}` : undefined
  if (cut && left !== undefined) hunks[hunks.length - 1] = { ...hunks[hunks.length - 1]!, tail: left }
  return { diff: hunks, ...(!cut && left !== undefined ? { more: left } : {}) }
}

/**
 * One call as a block: its line and the first rows of its body. A call in flight shows its input under the line instead.
 * @param call - the call.
 * @param expansion - disclosure depth: `'closed'` (tier default), `'turn'` (Ctrl+O), or `'full'` (Enter on this call).
 * @param t - translator for the transcript namespace.
 * @param tier - `standard` for a call the standard tier draws alone: a file change is open at 6 rows, a Bash call shows
 *   its command/output preview, any other call has no body; `compact` for a call in flight at the compact level: its line alone.
 * @param cwd - the Session's directory, which a patch's paths are shown against.
 * @returns the block's row.
 */
export function verboseRow(call: Call, expansion: CallExpansion, t: MayflyTranslate, tier: 'verbose' | 'standard' | 'compact' = 'verbose', cwd?: string): StreamRow {
  const open = expansion !== 'closed'
  const running = call.state === 'pending'
  // A request open on the user shows all it asks about, whatever the tier: the user decides on what they see.
  const asking = call.state === 'waiting'
  // A call the Harness cut short has no output, only the reason its line gives.
  const quiet = call.interruption !== undefined
  const cmd = call.command
  if (cmd !== undefined) {
    const compactLine = tier === 'compact' && !asking && !open
    const command = compactLine ? undefined
      : asking || open ? commandBlockLayout(cmd, undefined, t)
      : running ? commandBlockLayout(cmd, tier === 'standard' ? STANDARD_INPUT_ROWS : VERBOSE_BODY_ROWS, t)
      : commandBlockLayout(cmd, tier === 'standard' ? STANDARD_COMMAND_LINES : VERBOSE_BODY_ROWS, t)
    const outputCap = running || asking || quiet || compactLine ? 0
      : expansion === 'full' ? FULL_COMMAND_OUTPUT_ROWS
      : expansion === 'turn' ? TURN_OPEN_COMMAND_ROWS
      : tier === 'verbose' ? VERBOSE_BODY_ROWS
      : call.state === 'error' ? STANDARD_COMMAND_ERROR_ROWS
      : STANDARD_COMMAND_OK_ROWS
    const output = commandOutputLayout(cmd, outputCap, expansion, t)
    const args = asking || open || (tier === 'verbose' && !running && !quiet) ? call.args : undefined
    const target = call.target ?? (compactLine ? call.compactTarget : undefined)
    const outcome = outcomeText(call)
    const rows = asking ? call.waiting!.rows : []
    return {
      kind: 'tool',
      id: call.id,
      state: call.state,
      name: sanitizePluginText(call.name),
      ...(target === undefined || target === '' ? {} : { target: sanitizePluginText(target) }),
      ...(call.description === undefined ? {} : { description: sanitizePluginText(call.description) }),
      ...(outcome === undefined ? {} : { outcome }),
      ...(args === undefined ? {} : { args: sanitizePluginText(args) }),
      ...(command === undefined ? {} : { command }),
      ...(output === undefined ? {} : { output }),
      ...(rows.length === 0 ? {} : { body: rows }),
    }
  }
  const cap = asking ? OPEN_BODY_ROWS
    : running
      ? tier === 'compact' ? 0 : tier === 'standard' ? STANDARD_INPUT_ROWS : open ? OPEN_BODY_ROWS : VERBOSE_BODY_ROWS
      : open ? OPEN_BODY_ROWS : VERBOSE_BODY_ROWS
  const richCap = asking ? undefined
    : running || quiet ? 0
    : expansion === 'full' ? FULL_FILE_ROWS
    : expansion === 'turn' ? TURN_OPEN_FILE_ROWS
    : tier === 'verbose' ? VERBOSE_BODY_ROWS
    : 0
  const fileCap = asking ? undefined
    : expansion === 'full' ? FULL_FILE_ROWS
    : expansion === 'turn' ? TURN_OPEN_FILE_ROWS
    : tier === 'standard' ? STANDARD_DIFF_ROWS
    : VERBOSE_CHANGE_ROWS
  let richCode: ToolCodeFacts | undefined
  let richOutput: ToolOutputFacts | undefined
  let richMore: string | undefined
  const usesRichBody = !running && !asking && !quiet && (call.codeBody !== undefined || call.outputBody !== undefined)
  if (usesRichBody && richCap !== 0) {
    if (call.codeBody !== undefined) {
      const data = call.codeBody()
      const shown = richCap === undefined ? data.lines : data.lines.slice(0, richCap)
      const left = data.total - shown.length
      if (shown.length > 0) {
        richCode = {
          text: shown.join('\n'),
          ...(data.language === undefined ? {} : { language: data.language }),
          ...(data.start === undefined ? {} : { start: data.start }),
          ...(data.numbered === undefined ? {} : { numbered: data.numbered }),
        }
      }
      if (left > 0) richMore = `${t('… +{count} more', { count: left })}${expansionHint(expansion, t)}`
    } else if (call.outputBody !== undefined) {
      const data = call.outputBody()
      const shown = richCap === undefined ? data.lines : data.lines.slice(0, richCap)
      const left = data.total - shown.length
      if (shown.length > 0) {
        richOutput = {
          text: shown.join('\n'),
          ...(data.lead === undefined ? {} : { lead: data.lead }),
          ...(data.tone === undefined ? {} : { tone: data.tone }),
        }
      }
      if (left > 0) richMore = `${t('… +{count} more', { count: left })}${expansionHint(expansion, t)}`
    }
  }
  const image = !running && !asking && !quiet && (tier === 'verbose' || open) ? call.image : undefined
  const hint = open ? '' : t(' · Ctrl+O')
  const sections = tier === 'verbose' && !running && !asking && !quiet ? call.sections?.() : undefined
  const body: Body = sections !== undefined ? sectionRows(sections, cap, open, hint, t)
    : asking ? { rows: call.waiting!.rows, total: call.waiting!.rows.length }
    : quiet || usesRichBody ? NO_ROWS
    : running ? call.input()
    : tier === 'verbose' ? call.body() : NO_ROWS
  const rows = sections !== undefined ? body.rows : body.tail === true ? body.rows.slice(-cap) : body.rows.slice(0, cap)
  const left = body.total - rows.length
  const textMore = left > 0 && cap > 0 ? `${t(body.tail === true ? '… +{count} earlier' : '… +{count} more', { count: left })}${hint}` : undefined
  const change = call.file === undefined || (call.state !== 'ok' && !running && !asking) || (tier === 'compact' && !asking) ? {}
    : changeLayout(call, fileCap, expansion, asking, t)
  const patch = call.patch === undefined || call.state === 'cancelled' ? undefined
    : patchLayout(call.patch, tier, running, fileCap, expansion, asking, cwd, t)
  const more = richMore ?? textMore ?? change.more ?? patch?.more
  const args = tier === 'verbose' && !running && !asking && !quiet ? call.args : undefined
  const moreBefore = body.tail === true ? more : change.moreBefore
  const code = change.code ?? richCode
  // A plan the user has decided is a line; Ctrl+O (the Verbose tier) reads it again, and the line says so.
  const reading = call.plan !== undefined && tier === 'verbose' ? call.plan : undefined
  const outcome = [outcomeText(call), call.plan !== undefined && tier !== 'verbose' ? t('Ctrl+O to expand') : undefined].filter((part): part is string => part !== undefined).join(' · ') || undefined
  return {
    kind: 'tool',
    id: call.id,
    state: call.state,
    name: sanitizePluginText(call.name),
    ...(call.server === undefined ? {} : { server: sanitizePluginText(call.server) }),
    ...(call.target === undefined || call.target === '' ? {} : { target: sanitizePluginText(call.target), ...(call.targetCut === undefined ? {} : { targetCut: call.targetCut }) }),
    ...(call.description === undefined ? {} : { description: sanitizePluginText(call.description) }),
    ...(outcome === undefined ? {} : { outcome }),
    ...((call.file?.statInLine === true && call.state === 'ok') || (asking && call.file !== undefined) ? { stat: call.file!.stat } : {}),
    ...(args === undefined ? {} : { args: sanitizePluginText(args) }),
    ...(richOutput === undefined ? {} : { output: richOutput }),
    ...(rows.length === 0 ? {} : { body: rows }),
    ...(patch === undefined ? {} : { files: patch.files, filesTree: patch.filesTree }),
    ...(change.diff === undefined || change.diff.length === 0 ? {} : { diff: change.diff }),
    ...(code === undefined ? {} : { code }),
    ...(image === undefined ? {} : { image }),
    ...(call.waiting?.markdown === undefined && reading === undefined ? {} : { markdown: call.waiting?.markdown ?? reading! }),
    ...(moreBefore === undefined ? {} : { moreBefore }),
    ...(more === undefined || body.tail === true ? {} : { more }),
  }
}

/**
 * What a run of calls has in common: their category, or for MCP tools their server, which a run reads as.
 * @param call - a call.
 * @returns the key consecutive calls must share to be one run.
 */
export function runKey(call: Call): string {
  return call.activity === 'mcp' ? `mcp:${call.server ?? call.name}` : call.activity
}

/** No call opened. */
const NONE_OPENED: ReadonlySet<string> = new Set()

/**
 * A run of calls of one kind as a standard block, from the first call on: the tool's name and what the calls count, and a line
 * per call that changes in place as the call runs and settles. A single call is its own line. A fan-out of calls a view
 * owns (spawns) is the head alone: how many have settled, and how they went. Large Read/Search runs (>8 items) fold middle
 * items behind `… +K more · Enter` until opened.
 * @param calls - the run's calls, in flight or settled, all of one category.
 * @param t - translator for the transcript namespace.
 * @param now - the time, which a block with a call in flight measures its own against.
 * @param opened - the ids of the calls the reader opened: each shows its body under its own line.
 * @param cwd - the Session's directory, which a patch's paths are shown against.
 * @param groupOpen - whether the run head itself was opened as a whole via Enter.
 * @returns the run's row.
 */
export function standardRow(calls: readonly Call[], t: MayflyTranslate, now: number, opened: ReadonlySet<string> = NONE_OPENED, cwd?: string, groupOpen = false): StreamRow {
  const first = calls[0]!
  if (calls.length === 1) return opened.has(first.id) ? verboseRow(first, 'full', t, 'verbose', cwd) : verboseRow(first, 'closed', t, 'standard', cwd)
  const running = calls.some(call => call.state === 'pending')
  const lines = !running && calls.every(call => call.lines !== undefined || call.state !== 'ok') ? calls.reduce((sum, call) => sum + (call.lines ?? 0), 0) : undefined
  const matches = !running && calls.every(call => call.matches !== undefined || call.state !== 'ok') ? calls.reduce((sum, call) => sum + (call.matches ?? 0), 0) : undefined
  const starts = calls.map(call => call.startedAt)
  const ends = calls.flatMap(call => call.endedAt === undefined ? [] : [call.endedAt])
  const span = running ? pendingElapsed(Math.max(0, now - Math.min(...starts)))
    : ends.length === 0 ? undefined : elapsedText(Math.max(...ends) - Math.min(...starts))
  const failed = calls.filter(call => call.state === 'error').length
  // Calls stopped or never started are not failures: they are counted apart, in the head's muted tail.
  const interrupted = calls.filter(call => call.state === 'cancelled').length
  const names = [...new Set(calls.map(call => call.name))]
  const fanOut = kindOf(first.activity).placement === 'line'
  const head = fanOut ? `${String(calls.filter(call => call.state !== 'pending').length)}/${String(calls.length)}` : [
    unitPhrase(first.activity, calls.length, t),
    lines === undefined || lines === 0 ? undefined : t('{count} lines', { count: lines }),
    matches === undefined || matches === 0 ? undefined : t(matches === 1 ? '{count} match' : '{count} matches', { count: matches }),
    span,
  ].filter((part): part is string => part !== undefined).join(' · ')
  const foldable = !fanOut
    && (first.activity === 'read' || first.activity === 'readImage' || first.activity === 'search')
    && calls.length > STANDARD_GROUP_MAX_ITEMS
  const middle = foldable ? calls.slice(STANDARD_GROUP_HEAD_ITEMS, calls.length - STANDARD_GROUP_TAIL_ITEMS) : []
  const shouldFold = foldable && !groupOpen && !middle.some(call => call.state === 'pending' || call.state === 'error' || opened.has(call.id))
  const visibleEntries: readonly { readonly call: Call, readonly index?: number }[] = fanOut ? []
    : shouldFold
      ? [
          ...calls.slice(0, STANDARD_GROUP_HEAD_ITEMS).map((call, index) => ({ call, index })),
          ...calls.slice(calls.length - STANDARD_GROUP_TAIL_ITEMS).map((call, offset) => ({ call, index: calls.length - STANDARD_GROUP_TAIL_ITEMS + offset })),
        ]
      : calls.map(call => ({ call }))
  const itemExpansion: CallExpansion = groupOpen ? 'turn' : 'full'
  return {
    kind: 'tools',
    id: first.id,
    state: running ? 'pending' : failed > 0 ? (calls.some(call => call.state === 'ok') ? 'partial' : 'error') : calls.some(call => call.state === 'cancelled') ? 'cancelled' : 'ok',
    name: sanitizePluginText(first.server ?? (names.length === 1 ? names[0]! : kindOf(first.activity).title)),
    head: sanitizePluginText(head),
    ...(failed === 0 ? {} : { failed: t('{count} failed', { count: failed }) }),
    ...(interrupted === 0 ? {} : { interrupted: t('{count} interrupted', { count: interrupted }) }),
    ...(shouldFold ? { folded: { after: STANDARD_GROUP_HEAD_ITEMS, more: t('… +{count} more · Enter', { count: middle.length }) } } : {}),
    items: visibleEntries.map(({ call, index }) => {
      const outcome = outcomeText(call)
      // An opened call shows what its Verbose block would, in place under its line: the block around it stays a run.
      const open = opened.has(call.id) ? verboseRow(call, itemExpansion, t, 'verbose', cwd) : undefined
      let body: readonly ToolBodyRow[] | undefined
      let command: ToolCommandFacts | undefined
      let output: ToolOutputFacts | undefined
      let code: ToolCodeFacts | undefined
      let image: ToolImageFacts | undefined
      let moreBefore: string | undefined
      let more: string | undefined
      if (open?.kind === 'tool') {
        body = [...open.args === undefined ? [] : [{ text: open.args, tone: 'muted' as const }], ...open.body ?? []]
        command = open.command
        output = open.output
        code = open.code
        image = open.image
        moreBefore = open.moreBefore
        more = open.more
      } else if (call.command !== undefined) {
        if (call.state === 'pending') command = commandBlockLayout(call.command, STANDARD_INPUT_ROWS, t)
        else if (call.state === 'error' && call.interruption === undefined) output = commandOutputLayout(call.command, STANDARD_COMMAND_ERROR_ROWS, 'closed', t)
      }
      return {
        ...(index === undefined ? {} : { index }),
        state: call.state,
        label: sanitizePluginText(call.label),
        ...(call.labelTone === undefined ? {} : { labelTone: call.labelTone }),
        ...(call.labelCut === undefined ? {} : { labelCut: call.labelCut }),
        ...(call.labelDetail === undefined ? {} : { detail: sanitizePluginText(call.labelDetail) }),
        ...(outcome === undefined ? {} : { outcome }),
        ...(body === undefined || body.length === 0 ? {} : { body }),
        ...(command === undefined ? {} : { command }),
        ...(output === undefined ? {} : { output }),
        ...(code === undefined ? {} : { code }),
        ...(image === undefined ? {} : { image }),
        ...(moreBefore === undefined ? {} : { moreBefore }),
        ...(more === undefined ? {} : { more }),
      }
    }),
  }
}
