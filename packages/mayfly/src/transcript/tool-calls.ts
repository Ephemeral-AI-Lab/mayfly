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
import { isCancelled, type CommandCallModel, type ProcessActivity, type ReadCallModel, type SearchCallModel, type ToolInterruption, type TranscriptEntryModel, type TranscriptModel, type TranscriptPatchFileModel } from '../frontend/models.ts'
import type { StreamRow } from '../components/transcript-view.ts'
import type { ToolBodyRow, ToolCodeFacts, ToolCommandFacts, ToolDiffHunk, ToolFieldRow, ToolImageFacts, ToolLineState, ToolOutputFacts, ToolPatchFile, ToolSectionBlock, ToolStat } from '../components/tool-line.ts'
import { compactElapsedMs } from './agent-presentation.ts'
import { elapsedText, toolActivity } from './process-activity.ts'
import { partialStrings } from './partial-json.ts'
import { patchFiles } from './patch-files.ts'
import { ellipsize } from './present.ts'
import { deletesFiles } from './request-facts.ts'
import { cleanWebFetchText } from './row-text.ts'
import { formatTokens } from './status-context-model.ts'
import { kindOf, unitPhrase } from './tool-kinds.ts'
import { isMcpResourceTool, mcpArguments, mcpNameOf, mcpResultRows, prettyJson, stripMcpResourcePrefix } from './tool-calls-mcp.ts'
import { swarmToolPresentation } from './tool-calls-swarm.ts'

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

/** Lines shown in a concise Standard-tier `⎿` preview for web search, MCP, RunCode, and errors. */
export const STANDARD_PREVIEW_ROWS = 2

/** Maximum lines per section for MCP, RunCode, Web, and generic tools opened by turn-level Ctrl+O. */
export const TURN_OPEN_TOOL_ROWS = 150

/** Maximum lines per section for MCP, RunCode, Web, and generic tools opened by single-call Enter. */
export const FULL_TOOL_ROWS = 2000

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
  /** Concise 1–2 line `⎿` preview drawn in Standard mode (settled web search, MCP, RunCode, answers, errors). */
  readonly preview?: () => ToolOutputFacts | undefined
  /** CJK-safe aligned fields drawn via `ui.fields` when expanded (e.g. answered questions). */
  readonly fields?: () => readonly ToolFieldRow[]
  /** Ordered rich sections drawn when expanded (RunCode, MCP, WebSearch, Subagents, Workflow, Jobs). */
  readonly richBlocks?: (cap: number | undefined, expansion: CallExpansion, t: MayflyTranslate) => readonly ToolSectionBlock[]
  /** Syntax-highlighted streaming/running code (preserving indentation and blank lines, e.g. RunCode). */
  readonly runningCode?: () => { readonly lines: readonly string[], readonly total: number, readonly language?: string }
  /** Tiered Markdown body (e.g. cleaned WebFetch page) rendered via `ui.markdown` when expanded. */
  readonly markdownBody?: () => { readonly lines: readonly string[], readonly total: number }
  /** Inline image preview facts for an expanded image-returning call. */
  readonly image?: ToolImageFacts
  /** Whether an edit replaces every occurrence (`replace_all: true`), for its approval warning. */
  readonly replaceAll?: boolean
  /** What else the model said about the call, the muted row a block starts with: a command's directory, an MCP tool's args. */
  readonly args?: string
  /** A patch's files. */
  readonly patch?: readonly TranscriptPatchFileModel[]
  /** What the call was given, for the time it runs (non-command tools). */
  readonly input: () => Body
  /** Normalized Bash command and output facts, when the call is a shell command. */
  readonly command?: CommandFacts
  /** A file change: its kind and diffstat, and the diff or code its body draws (while it is generated, too). */
  readonly file?: { readonly stat: ToolStat, readonly statInLine: boolean, readonly content: () => ChangeBody }
  /** A plan that was under review, once the user has decided it: its Markdown, which Ctrl+O opens again. */
  readonly plan?: string
  /** A call that waits on the user's decision: what the request shows under its line (the command, wrapped reason, warnings, code/args), or the plan under review. */
  readonly waiting?: { readonly rows: readonly ToolBodyRow[], readonly blocks?: readonly ToolSectionBlock[], readonly markdown?: string }
}

/** How a subagent the stream spawned stands: still working, or settled (`endedAt`, whether it failed, and tool/token counts). */
export type SpawnedChild =
  | { readonly state: 'running', readonly toolCount?: number, readonly tokens?: number }
  | { readonly state: 'settled', readonly failed: boolean, readonly stopped?: boolean, readonly endedAt?: number, readonly toolCount?: number, readonly tokens?: number }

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
 * @param serverArg - optional `server` argument for built-in MCP resource tools.
 * @returns `Read`, or `github › get_issue`.
 */
export function flightName(name: string, serverArg?: string): string {
  if (toolActivity(name) !== 'mcp') return nameOf(name)
  const { server, tool } = mcpNameOf(name, serverArg)
  return server === undefined ? tool : `${server} › ${tool}`
}

/** Semantic summary of one in-flight, preparing, or waiting tool call for the activity row's `⎿` line. */
export interface FlightSummary {
  /** Leading tool label (`Bash`, `Write`, `github › get_issue`, or `Bash(git status)`). */
  readonly head: string
  /** Optional semantic detail after ` · ` (description, path, pattern, query, host/path, salient arg). */
  readonly detail?: string
  /** Where `detail` elides on narrow rows (`'middle'` for file paths, `'end'` otherwise). */
  readonly detailCut?: 'end' | 'middle'
}

/** Semantic classification and summary of one active tool call read from the displayed `TranscriptModel`. */
export interface FlightCallMetadata {
  readonly callId: string
  readonly name: string
  readonly activity: ProcessActivity
  /** MCP server name (from `mcp__server__tool` or `server` arg on `*_mcp_resource*`). */
  readonly server?: string
  /** Display name for mixed-tool lists (`Bash`, `Read`, `github › get_issue`). */
  readonly displayName: string
  /** Concise semantic summary for the `⎿` line, absent when no semantic target/detail is available yet. */
  readonly summary?: FlightSummary
  readonly preparing: boolean
  readonly startedAt?: number
}

/**
 * Classify one tool call for the activity header, accounting for `str_replace_editor` commands (both streaming and
 * complete) as well as presenter-resolved activity categories.
 * @param name - tool name exactly as the model requested it.
 * @param args - raw JSON (or partial streaming JSON) arguments, when available.
 * @param resolved - presenter-resolved activity from `TranscriptModel`, when available.
 * @returns the process activity the call counts under.
 */
export function flightActivityOf(name: string, args?: string, resolved?: ProcessActivity): ProcessActivity {
  if (name === 'str_replace_editor') {
    if (resolved !== undefined && resolved !== 'tools') return resolved
    const command = args === undefined ? undefined : partialStrings(args).fields['command']
    if (command === 'view') return 'read'
    if (command === 'create') return 'write'
    if (command !== undefined) return 'edit'
  }
  return resolved ?? toolActivity(name)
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

/** Warning line prefix inside approval reasons (e.g. sandbox conflict overwrite notices). */
const REASON_WARNING_RE = /^(?:Warning:|警告：|⚠)/u

/**
 * Split a (potentially multi-line) approval reason into wrapped `ToolSectionBlock` chunks so long lines wrap cleanly
 * without 200-char clipping and `Warning:` / `警告：` lines stand out in warning tone.
 * @param reason - raw approval reason text from a pre-execute hook.
 * @returns ordered wrapped text blocks grouped by contiguous tone.
 */
export function reasonBlocks(reason: string): readonly ToolSectionBlock[] {
  const lines = reason.replace(/\r\n/gu, '\n').split('\n').map(line => sanitizePluginText(line.trimEnd()))
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  while (lines.length > 0 && lines.at(-1)!.trim() === '') lines.pop()
  if (lines.length === 0) return []
  const blocks: ToolSectionBlock[] = []
  let tone: 'muted' | 'warning' | undefined
  let chunk: string[] = []
  const flush = (): void => {
    if (chunk.length > 0 && tone !== undefined) {
      blocks.push({ output: { text: chunk.join('\n'), lead: 'indent', tone } })
    }
    chunk = []
  }
  for (const line of lines) {
    const nextTone: 'muted' | 'warning' = REASON_WARNING_RE.test(line.trimStart()) ? 'warning' : 'muted'
    if (tone !== undefined && nextTone !== tone) flush()
    tone = nextTone
    chunk.push(line)
  }
  flush()
  return blocks
}

const MCP_RESOURCE_OMIT_SERVER: ReadonlySet<string> = new Set(['server'])

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(raw) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function readStringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function shortUrl(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, '')
}

/** Heuristic language detection for `run_code` (PTC defaults to Python, detects JS/TS idioms). */
function detectCodeLanguage(code: string): string {
  if (/\b(?:def |import |from \S+ import |elif |except |None|True|False)\b|\bprint\(/u.test(code)) return 'python'
  if (/\b(?:const |let |function |interface |type |console\.log)\b|=>/u.test(code)) return 'typescript'
  return 'python'
}

/** Extract the final real exception line from a Python Traceback, or fall back to standard `reason`. */
function codeErrorSummary(text: string | undefined, cwd: string | undefined): string | undefined {
  const cleaned = cleanErrorText(text, cwd)
  if (cleaned === undefined) return undefined
  if (cleaned.includes('Traceback (most recent call last):')) {
    const last = cleaned.split('\n').findLast(line => line.trim() !== '')
    if (last !== undefined) return ellipsize(sanitizePluginText(last.trim()), REASON_MAX_CHARS)
  }
  return flat(cleaned, REASON_MAX_CHARS)
}

/** Build a concise 1–2 line `⎿` preview for Standard mode, clipping any huge single line cleanly. */
function previewLines(
  lines: readonly string[],
  maxRows: number,
  tone: ToolOutputFacts['tone'] = 'muted',
  tail = false,
): ToolOutputFacts | undefined {
  const nonEmpty = lines.map(line => line.trim()).filter(line => line !== '')
  if (nonEmpty.length === 0) return undefined
  const picked = tail ? nonEmpty.slice(-maxRows) : nonEmpty.slice(0, maxRows)
  return {
    text: picked.map(line => ellipsize(sanitizePluginText(line), 160)).join('\n'),
    lead: 'output',
    tone,
  }
}

function sliceSection(
  lines: readonly string[],
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): { readonly text: string, readonly more?: string } {
  const shown = cap === undefined ? lines : lines.slice(0, cap)
  const left = lines.length - shown.length
  return {
    text: shown.join('\n'),
    ...(left > 0 ? { more: `${t('… +{count} more', { count: left })}${expansionHint(expansion, t)}` } : {}),
  }
}

function sanitizeLines(text: string): string[] {
  return linesOf(text).map(line => sanitizePluginText(line.replace(/\t/gu, '  ').trimEnd()))
}

/**
 * What the user answered a question call: how many questions, CJK-safe aligned `ui.fields`, a 1-line Standard
 * preview, and fallback body rows (resolving `header` -> truncated `question` -> `id`). Undefined when not the
 * Harness answer batch.
 */
function answeredQuestions(
  entry: ToolEntry,
  t: MayflyTranslate,
): {
  readonly count: number
  readonly fields: readonly ToolFieldRow[]
  readonly preview: string
  readonly rows: readonly ToolBodyRow[]
} | undefined {
  let answers: unknown
  try { answers = (JSON.parse(entry.result?.text ?? '') as { answers?: unknown }).answers } catch { return undefined }
  if (!Array.isArray(answers) || answers.length === 0) return undefined
  let asked: unknown
  try { asked = (JSON.parse(entry.arguments) as { questions?: unknown }).questions } catch { asked = undefined }
  const known = Array.isArray(asked) ? asked as readonly { id?: unknown, header?: unknown, question?: unknown }[] : []
  const names = (answers as readonly { id?: unknown }[]).map(answer => {
    const id = typeof answer.id === 'string' ? answer.id : ''
    const match = known.find(question => question.id === id)
    if (typeof match?.header === 'string' && match.header.trim() !== '') return match.header.trim()
    if (typeof match?.question === 'string' && match.question.trim() !== '') return ellipsize(match.question.replace(/\s+/gu, ' ').trim(), 48)
    return id
  })
  const wide = Math.max(...names.map(name => name.length))
  const fields: ToolFieldRow[] = []
  const rows: ToolBodyRow[] = []
  const summaryParts: string[] = []
  for (const [index, answer] of (answers as readonly { id?: unknown, selected?: unknown, custom?: unknown }[]).entries()) {
    const label = sanitizePluginText(names[index]!)
    const lead = names[index]!.padEnd(wide)
    const given = [
      ...Array.isArray(answer.selected) ? answer.selected as unknown[] : [],
      ...typeof answer.custom === 'string' && answer.custom !== '' ? [answer.custom] : [],
    ].filter((part): part is string => typeof part === 'string')
    if (given.length === 0) {
      const skipped = t('— skipped')
      fields.push({ label, value: skipped, tone: 'warning' })
      rows.push(bodyRow(skipped, lead, 'warning'))
      summaryParts.push(label === '' ? skipped : `${label}: ${skipped}`)
    } else {
      const value = sanitizePluginText(given.join(' · '))
      fields.push({ label, value })
      rows.push(bodyRow(value, lead))
      summaryParts.push(label === '' ? value : `${label}: ${value}`)
    }
  }
  return { count: rows.length, fields, preview: summaryParts.join(' · '), rows }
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

/** Extract heading title from a plan (`entry.generic.callTitle` / `entry.title` / first `# Heading`). */
function planHeading(entry: ToolEntry, planText: string | undefined): string | undefined {
  const title = entry.generic?.callTitle ?? entry.title
  if (title !== undefined && title.trim() !== '' && title.trim().toLowerCase() !== 'plan') {
    return ellipsize(sanitizePluginText(title.trim()), DESCRIPTION_MAX_CHARS)
  }
  if (planText === undefined) return undefined
  const heading = planText.split('\n').map(line => line.trim()).find(line => /^#\s+\S/u.test(line))
  return heading === undefined ? undefined : ellipsize(sanitizePluginText(heading.replace(/^#+\s*/u, '')), DESCRIPTION_MAX_CHARS)
}

/** Non-ok business outcomes on LayerFS tools (`branch_merge` conflict, `branch_publish` head moved) that must not render green `✓`. */
function sandboxNonOkStatus(
  name: string,
  rawText: string,
  resultTitle: string | undefined,
  t: MayflyTranslate,
): { readonly summary: string } | undefined {
  if (name !== 'branch_merge' && name !== 'branch_publish') return undefined
  const parsed = parseJsonObject(rawText)
  const status = readStringField(parsed, 'status')
  if (name === 'branch_merge' && (status === 'conflict' || resultTitle?.startsWith('Merge conflict') === true)) {
    return { summary: resultTitle ?? t('conflict') }
  }
  if (name === 'branch_publish' && (status === 'head_moved' || resultTitle?.startsWith('Publish blocked') === true)) {
    return { summary: resultTitle ?? t('blocked') }
  }
  return undefined
}

/** Dedicated targets, descriptions, and outcomes for subagent control, team tasks, and `present`. */
function coordinationPresentation(
  entry: ToolEntry,
  parsed: Record<string, unknown> | undefined,
  fields: Readonly<Record<string, string>>,
  cwd: string | undefined,
  t: MayflyTranslate,
): { readonly target?: string, readonly description?: string, readonly outcome?: string } | undefined {
  const text = entry.result?.text ?? ''
  const resultJson = entry.result !== undefined && !entry.result.isError ? parseJsonObject(text) : undefined
  switch (entry.name) {
    case 'send_message': {
      const to = readStringField(parsed, 'to') ?? readStringField(parsed, 'recipient') ?? readStringField(parsed, 'agent_id') ?? readStringField(parsed, 'target') ?? fields['to'] ?? fields['recipient'] ?? fields['agent_id']
      const msg = readStringField(parsed, 'message') ?? readStringField(parsed, 'content') ?? readStringField(parsed, 'text') ?? fields['message'] ?? fields['content']
      const desc = msg === undefined ? undefined : flat(msg, DESCRIPTION_MAX_CHARS)
      return {
        ...(to === undefined ? {} : { target: to.startsWith('@') ? to : `@${to}` }),
        ...(desc === undefined ? {} : { description: desc }),
      }
    }
    case 'interrupt_agent': {
      const id = readStringField(parsed, 'agent_id') ?? readStringField(parsed, 'id') ?? readStringField(parsed, 'name') ?? fields['agent_id'] ?? fields['id']
      const why = readStringField(parsed, 'reason') ?? fields['reason']
      const desc = why === undefined ? undefined : flat(why, DESCRIPTION_MAX_CHARS)
      return {
        ...(id === undefined ? {} : { target: id.startsWith('@') ? id : `@${id}` }),
        ...(desc === undefined ? {} : { description: desc }),
      }
    }
    case 'wait_agent': {
      const id = readStringField(parsed, 'agent_id') ?? readStringField(parsed, 'id') ?? fields['agent_id'] ?? fields['id']
      const ids = Array.isArray(parsed?.['ids']) ? parsed['ids'].filter((v): v is string => typeof v === 'string' && v.trim() !== '') : []
      const timeoutMs = typeof parsed?.['timeout_ms'] === 'number' ? parsed['timeout_ms'] : undefined
      const target = id !== undefined ? (id.startsWith('@') ? id : `@${id}`)
        : ids.length > 0 ? ids.slice(0, 3).map(item => item.startsWith('@') ? item : `@${item}`).join(', ')
        : timeoutMs !== undefined ? compactElapsedMs(timeoutMs) : undefined
      let outcome: string | undefined
      if (entry.result !== undefined && !entry.result.isError) {
        const timedOut = resultJson?.['timed_out'] === true || resultJson?.['timedOut'] === true || /\btimed?\s*out\b/iu.test(text)
        outcome = timedOut ? t('timed out') : t('update received')
      }
      return { ...(target === undefined ? {} : { target }), ...(outcome === undefined ? {} : { outcome }) }
    }
    case 'list_agents': {
      if (entry.result === undefined || entry.result.isError) return {}
      const list = Array.isArray(resultJson?.['agents']) ? resultJson['agents'] : undefined
      let count = list?.length
      if (count === undefined) {
        try {
          const raw = JSON.parse(text) as unknown
          if (Array.isArray(raw)) count = raw.length
        } catch { /* Non-JSON result falls back to default outcome. */ }
      }
      return count === undefined ? {} : { outcome: t(count === 1 ? '{count} agent' : '{count} agents', { count }) }
    }
    case 'team_task_create': {
      const subject = readStringField(parsed, 'subject') ?? fields['subject']
      const owner = readStringField(parsed, 'owner') ?? fields['owner']
      const task = typeof resultJson?.['task'] === 'object' && resultJson['task'] !== null ? resultJson['task'] as Record<string, unknown> : resultJson
      const createdId = readStringField(task, 'id') ?? (typeof task?.['id'] === 'number' ? String(task['id']) : undefined)
      return {
        ...(subject === undefined ? {} : { target: ellipsize(sanitizePluginText(owner === undefined ? subject : `${subject} (@${owner})`), TARGET_MAX_CHARS) }),
        ...(createdId === undefined ? {} : { outcome: `#${createdId}` }),
      }
    }
    case 'team_task_update': {
      const id = readStringField(parsed, 'task_id') ?? readStringField(parsed, 'id') ?? fields['task_id'] ?? fields['id']
      const subject = readStringField(parsed, 'subject') ?? fields['subject']
      const status = readStringField(parsed, 'status') ?? fields['status']
      const owner = readStringField(parsed, 'owner') ?? fields['owner']
      const target = id === undefined ? subject : subject === undefined ? `#${id}` : `#${id} · ${subject}`
      const out = [status, owner === undefined ? undefined : `@${owner}`].filter((p): p is string => p !== undefined).join(' · ')
      return {
        ...(target === undefined ? {} : { target: ellipsize(sanitizePluginText(target), TARGET_MAX_CHARS) }),
        ...(out === '' ? {} : { outcome: out }),
      }
    }
    case 'team_task_get': {
      const id = readStringField(parsed, 'task_id') ?? readStringField(parsed, 'id') ?? fields['task_id'] ?? fields['id']
      return id === undefined ? {} : { target: `#${id}` }
    }
    case 'team_task_list': {
      if (entry.result === undefined || entry.result.isError) return {}
      const list = Array.isArray(resultJson?.['tasks']) ? resultJson['tasks'] : undefined
      let count = list?.length
      if (count === undefined) {
        try {
          const raw = JSON.parse(text) as unknown
          if (Array.isArray(raw)) count = raw.length
        } catch { /* Non-JSON result falls back to default outcome. */ }
      }
      return count === undefined ? {} : { outcome: t(count === 1 ? '{count} task' : '{count} tasks', { count }) }
    }
    case 'present': {
      const files = Array.isArray(parsed?.['files']) ? parsed['files'] : []
      const paths = files
        .map(item => typeof item === 'object' && item !== null ? readStringField(item as Record<string, unknown>, 'path') : undefined)
        .filter((item): item is string => item !== undefined)
        .map(item => underCwd(item, cwd))
      if (paths.length === 0) return {}
      const head = paths.slice(0, 3).join(', ')
      const target = paths.length > 3 ? `${head}, +${String(paths.length - 3)}` : head
      return {
        target: ellipsize(sanitizePluginText(target), TARGET_MAX_CHARS),
        outcome: t(paths.length === 1 ? '{count} file' : '{count} files', { count: paths.length }),
      }
    }
    default:
      return undefined
  }
}

/** Build ordered expanded sections for `run_code`: syntax-highlighted numbered code + wrapped output. */
function runCodeBlocks(
  code: string,
  output: string,
  state: ToolLineState,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const perSection = cap === undefined ? undefined : expansion === 'closed' ? Math.max(1, Math.floor(cap / 2)) : cap
  const codeLines = sanitizeLines(code)
  const codeSlice = sliceSection(codeLines, perSection, expansion, t)
  const blocks: ToolSectionBlock[] = [{
    label: t('code'),
    code: { text: codeSlice.text, language: detectCodeLanguage(code), numbered: true },
    ...(codeSlice.more === undefined ? {} : { more: codeSlice.more }),
  }]
  const trimmedOut = output.trim()
  if (trimmedOut !== '') {
    const outLines = sanitizeLines(output)
    const outSlice = sliceSection(outLines, perSection, expansion, t)
    blocks.push({
      label: t('output'),
      output: { text: outSlice.text, lead: 'indent', ...(state === 'error' ? { tone: 'danger' as const } : {}) },
      ...(outSlice.more === undefined ? {} : { more: outSlice.more }),
    })
  }
  return blocks
}

/** Build ordered expanded sections for `web_search`: wrapped provider answer + rich sources with snippets & dates. */
function webSearchBlocks(
  web: Extract<NonNullable<ToolEntry['web']>, { readonly kind: 'search' }>,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const blocks: ToolSectionBlock[] = []
  const hasAnswer = web.answer !== undefined && web.answer.trim() !== ''
  const hasSources = web.sources.length > 0
  const perSection = cap === undefined ? undefined : hasAnswer && hasSources && expansion === 'closed' ? Math.max(1, Math.floor(cap / 2)) : cap
  if (hasAnswer) {
    const answerLines = sanitizeLines(web.answer!)
    const sliced = sliceSection(answerLines, perSection, expansion, t)
    blocks.push({
      ...(hasSources ? { label: t('answer') } : {}),
      output: { text: sliced.text, lead: 'indent' },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  if (hasSources) {
    const sourceLines: string[] = []
    for (const source of web.sources) {
      const clean = shortUrl(source.url)
      const head = source.title === undefined ? sanitizePluginText(source.url) : `${sanitizePluginText(source.title)} · ${sanitizePluginText(clean)}`
      const dated = source.publishedAt === undefined ? head : `${head} (${sanitizePluginText(source.publishedAt)})`
      sourceLines.push(dated)
      if (source.snippet !== undefined && source.snippet.trim() !== '') {
        sourceLines.push(`  ${sanitizePluginText(source.snippet.replace(/\s+/gu, ' ').trim())}`)
      }
    }
    const sliced = sliceSection(sourceLines, perSection, expansion, t)
    blocks.push({
      ...(hasAnswer ? { label: t('sources') } : {}),
      output: { text: sliced.text, lead: 'indent' },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  return blocks
}

/** Build ordered expanded sections for an MCP call: full formatted JSON arguments (when clipped/nested) + formatted result/error. */
function mcpBlocks(
  fullArgs: string | undefined,
  images: NonNullable<ToolEntry['images']>,
  inlineAttachmentId: string | undefined,
  cleanedText: string,
  state: ToolLineState,
  cwd: string | undefined,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const blocks: ToolSectionBlock[] = []
  if (fullArgs !== undefined) {
    const argLines = sanitizeLines(fullArgs)
    const argSlice = sliceSection(argLines, cap, expansion, t)
    blocks.push({
      label: t('arguments'),
      code: { text: argSlice.text, language: 'json', numbered: false },
      ...(argSlice.more === undefined ? {} : { more: argSlice.more }),
    })
  }
  if (state === 'error') {
    const diag = errorOutput(cleanedText, cwd)
    if (diag !== undefined) {
      const sliced = sliceSection(diag.lines, cap, expansion, t)
      blocks.push({
        ...(fullArgs === undefined ? {} : { label: t('output') }),
        output: { text: sliced.text, lead: 'output', tone: 'danger' },
        ...(sliced.more === undefined ? {} : { more: sliced.more }),
      })
    }
    return blocks
  }
  const extraPictures = images
    .filter(image => image.attachmentId === undefined || image.attachmentId !== inlineAttachmentId)
    .map(image => `[image ${image.mediaType} ${String(image.width)}×${String(image.height)}]`)
  const written = images.length === 0 ? cleanedText : cleanedText.split('\n').filter(line => line !== '[image]').join('\n').trim()
  const formattedJson = prettyJson(written)
  if (extraPictures.length > 0) {
    blocks.push({ output: { text: extraPictures.join('\n'), lead: 'indent', tone: 'muted' } })
  }
  if (formattedJson !== undefined) {
    const jsonLines = sanitizeLines(formattedJson)
    const sliced = sliceSection(jsonLines, cap, expansion, t)
    blocks.push({
      ...(fullArgs === undefined ? {} : { label: t('output') }),
      code: { text: sliced.text, language: 'json', numbered: false },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  } else if (written !== '') {
    const outLines = sanitizeLines(written)
    const sliced = sliceSection(outLines, cap, expansion, t)
    blocks.push({
      ...(fullArgs === undefined ? {} : { label: t('output') }),
      output: { text: sliced.text, lead: 'indent' },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  return blocks
}

/** Expanded details for subagent spawns (metadata fields + prompt + result) when explicitly expanded or after view linger. */
function subagentBlocks(
  entry: ToolEntry,
  parsed: Record<string, unknown> | undefined,
  fields: Readonly<Record<string, string>>,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const blocks: ToolSectionBlock[] = []
  const meta: ToolFieldRow[] = []
  const agentName = readStringField(parsed, 'name') ?? fields['name']
  const preset = readStringField(parsed, 'agent_preset') ?? fields['agent_preset']
  const model = readStringField(parsed, 'model') ?? fields['model']
  const workdir = readStringField(parsed, 'cwd') ?? fields['cwd']
  if (agentName !== undefined) meta.push({ label: 'name', value: sanitizePluginText(agentName) })
  if (preset !== undefined) meta.push({ label: 'preset', value: sanitizePluginText(preset) })
  if (model !== undefined) meta.push({ label: 'model', value: sanitizePluginText(model) })
  if (workdir !== undefined) meta.push({ label: 'cwd', value: sanitizePluginText(workdir) })
  if (meta.length > 0) blocks.push({ fields: meta })
  const prompt = readStringField(parsed, 'prompt') ?? fields['prompt']
  if (prompt !== undefined) {
    const sliced = sliceSection(sanitizeLines(prompt), cap, expansion, t)
    blocks.push({
      label: t('prompt'),
      output: { text: sliced.text, lead: 'indent', tone: 'muted' },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  const resultText = entry.result?.text?.trim() ?? ''
  if (resultText !== '') {
    const sliced = sliceSection(sanitizeLines(resultText), cap, expansion, t)
    blocks.push({
      label: t('result'),
      output: { text: sliced.text, lead: 'indent', ...(entry.result?.isError === true ? { tone: 'danger' as const } : {}) },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  return blocks
}

/** Expanded details for workflow calls (description / phases + result) when explicitly expanded or after view linger. */
function workflowBlocks(
  entry: ToolEntry,
  parsed: Record<string, unknown> | undefined,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const blocks: ToolSectionBlock[] = []
  const meta = typeof parsed?.['meta'] === 'object' && parsed['meta'] !== null ? parsed['meta'] as Record<string, unknown> : undefined
  const desc = readStringField(meta, 'description')
  const phases = Array.isArray(parsed?.['phases'])
    ? parsed['phases']
        .map(phase => typeof phase === 'object' && phase !== null ? readStringField(phase as Record<string, unknown>, 'name') ?? readStringField(phase as Record<string, unknown>, 'id') : undefined)
        .filter((phase): phase is string => phase !== undefined)
    : []
  const infoFields: ToolFieldRow[] = []
  if (desc !== undefined) infoFields.push({ label: 'description', value: sanitizePluginText(desc) })
  if (phases.length > 0) infoFields.push({ label: 'phases', value: sanitizePluginText(phases.join(' → ')) })
  if (infoFields.length > 0) blocks.push({ fields: infoFields })
  const resultText = entry.result?.text?.trim() ?? ''
  if (resultText !== '') {
    const sliced = sliceSection(sanitizeLines(resultText), cap, expansion, t)
    blocks.push({
      label: t('result'),
      output: { text: sliced.text, lead: 'indent', ...(entry.result?.isError === true ? { tone: 'danger' as const } : {}) },
      ...(sliced.more === undefined ? {} : { more: sliced.more }),
    })
  }
  return blocks
}

/** Expanded details for background job calls (`job_output`, `job_kill`, etc.). */
function jobBlocks(
  entry: ToolEntry,
  parsed: Record<string, unknown> | undefined,
  cap: number | undefined,
  expansion: CallExpansion,
  t: MayflyTranslate,
): readonly ToolSectionBlock[] {
  const blocks: ToolSectionBlock[] = []
  const reasonArg = readStringField(parsed, 'reason')
  const signalArg = readStringField(parsed, 'signal')
  const info: ToolFieldRow[] = []
  if (signalArg !== undefined) info.push({ label: 'signal', value: sanitizePluginText(signalArg) })
  if (reasonArg !== undefined) info.push({ label: 'reason', value: sanitizePluginText(reasonArg) })
  if (info.length > 0) blocks.push({ fields: info })
  const resultText = entry.result?.text?.trim() ?? ''
  if (resultText !== '') {
    const formatted = entry.result?.isError !== true ? prettyJson(resultText) : undefined
    if (formatted !== undefined) {
      const sliced = sliceSection(sanitizeLines(formatted), cap, expansion, t)
      blocks.push({
        code: { text: sliced.text, language: 'json', numbered: false },
        ...(sliced.more === undefined ? {} : { more: sliced.more }),
      })
    } else {
      const sliced = sliceSection(sanitizeLines(resultText), cap, expansion, t)
      blocks.push({
        output: { text: sliced.text, lead: 'indent', ...(entry.result?.isError === true ? { tone: 'danger' as const } : {}) },
        ...(sliced.more === undefined ? {} : { more: sliced.more }),
      })
    }
  }
  return blocks
}

function loneCall(entry: ToolEntry, t: MayflyTranslate, cwd: string | undefined): Call {
  const exit = exitText(entry.terminal?.exitCode, entry.terminal?.signal, t)
  const interruption = entry.result?.interruption
  const baseState = stateOf(entry.result === undefined ? 'pending' : entry.result.isError || exit !== undefined ? 'error' : 'ok', interruption)
  const web = entry.web
  const text = entry.result?.text ?? ''
  const isMcpResource = isMcpResourceTool(entry.name)
  const partial = partialStrings(entry.arguments)
  const fields = partial.fields
  const parsedArgs = entry.preparing === undefined ? parseJsonObject(entry.arguments) : undefined
  const mcpServerArg = isMcpResource ? readStringField(parsedArgs, 'server') ?? fields['server'] : undefined
  const mcp = entry.activity === 'mcp'
    ? { ...mcpNameOf(entry.name, mcpServerArg), ...mcpArguments(entry.arguments, isMcpResource ? MCP_RESOURCE_OMIT_SERVER : undefined) }
    : undefined
  const swarm = swarmToolPresentation(entry.activity, entry.arguments, entry.result?.text, baseState === 'ok', t)
  const mcpText = mcp !== undefined && isMcpResource ? stripMcpResourcePrefix(text) : text
  const inspect = isInspectTool(entry.name)
  const images = entry.images ?? []
  // A command in the background has no terminal: it starts, and a job has it from then on.
  const background = entry.activity === 'commands' && entry.terminal === undefined && entry.execute !== undefined
  const rawCommand = entry.terminal?.command ?? (entry.activity === 'commands'
    ? entry.execute?.input ?? fields['command'] ?? (entry.name === 'terminal_send' ? fields['text'] : undefined)
    : undefined)
  const rawDescription = entry.activity === 'commands' ? entry.terminal?.description ?? entry.execute?.note ?? fields['description'] : undefined
  const isShellCommand = entry.terminal !== undefined || background || (entry.activity === 'commands' && (rawCommand !== undefined || rawDescription !== undefined))
  const code = entry.activity === 'code' ? fields['code'] : undefined
  const isReadPath = entry.activity === 'read' || entry.activity === 'readImage'
  const rawReadPath = isReadPath ? fields['file_path'] ?? fields['path'] ?? (entry.detail !== '' ? entry.detail : undefined) : undefined
  let preparingSearchTarget: string | undefined
  if (entry.activity === 'search' && !inspect && entry.preparing !== undefined) {
    const pattern = fields['pattern']
    if (pattern !== undefined && pattern !== '') {
      const sought = entry.name === 'glob' ? pattern : `"${pattern}"`
      const scope = fields['path']
      const scoped = scope === undefined || scope === '' ? sought : t('{pattern} in {path}', { pattern: sought, path: underCwd(scope, cwd) })
      const include = fields['include']
      preparingSearchTarget = include === undefined || include === '' ? scoped : `${scoped} · ${include}`
    }
  }
  const salient = ownedTarget(entry) ?? ellipsize(sanitizePluginText(entry.preparing === undefined ? entry.detail : argumentDetail(fields)), TARGET_MAX_CHARS)
  const coord = entry.activity === 'tools' ? coordinationPresentation(entry, parsedArgs, fields, cwd, t) : undefined
  // WebSearch queries array (supports both live streaming `partial.arrays['queries']` and settled JSON `queries`).
  let webSearchTarget: string | undefined
  if (entry.activity === 'webSearch') {
    const rawQueries = Array.isArray(parsedArgs?.['queries'])
      ? parsedArgs['queries'].filter((q): q is string => typeof q === 'string' && q.trim() !== '')
      : partial.arrays?.['queries']?.filter(q => q.trim() !== '')
    if (rawQueries !== undefined && rawQueries.length > 0) {
      webSearchTarget = ellipsize(rawQueries.map(q => `"${sanitizePluginText(q.trim())}"`).join(', '), TARGET_MAX_CHARS)
    } else if (salient !== '' && salient !== entry.name) {
      webSearchTarget = `"${salient}"`
    }
  }
  // Sandbox import/export preparing paths from partial JSON arrays.
  let sandboxPreparingTarget: string | undefined
  if ((entry.name === 'sandbox_import' || entry.name === 'sandbox_export') && entry.preparing !== undefined) {
    const paths = partial.arrays?.['paths']?.filter(p => p.trim() !== '')
    if (paths !== undefined && paths.length > 0) {
      sandboxPreparingTarget = ellipsize(sanitizePluginText(paths.slice(0, 3).join(', ') + (paths.length > 3 ? `, +${String(paths.length - 3)}` : '')), TARGET_MAX_CHARS)
    }
  }
  // GenericCallView.title -> readable header description for generic tools (branch_*, sandbox_*, office_*, terminal_open/read/..., custom).
  const rawGenericTitle = entry.generic?.callTitle
  const genericTitle = rawGenericTitle !== undefined && rawGenericTitle !== entry.name && rawGenericTitle !== nameOf(entry.name)
    ? ellipsize(sanitizePluginText(rawGenericTitle), DESCRIPTION_MAX_CHARS)
    : undefined
  // Subagent badge when `name` or `agent_preset` is explicitly supplied.
  const subName = entry.activity === 'subagents' ? readStringField(parsedArgs, 'name') ?? fields['name'] : undefined
  const subPreset = entry.activity === 'subagents' ? readStringField(parsedArgs, 'agent_preset') ?? fields['agent_preset'] : undefined
  const subDesc = entry.activity === 'subagents' ? readStringField(parsedArgs, 'description') ?? fields['description'] ?? (salient === '' || salient === entry.name ? undefined : salient) : undefined
  const subBadge = [subName === undefined ? undefined : `@${subName}`, subPreset].filter((part): part is string => part !== undefined).join(' · ')
  // RunCode adaptive header: `RunCode · <description>`.
  const runCodeDesc = entry.activity === 'code'
    ? genericTitle ?? (fields['description'] !== undefined && fields['description'].trim() !== '' ? ellipsize(sanitizePluginText(fields['description'].trim()), DESCRIPTION_MAX_CHARS) : undefined)
      ?? (salient !== '' && salient !== entry.name ? ellipsize(salient, DESCRIPTION_MAX_CHARS) : undefined)
    : undefined
  // WebFetch redirect display (`requested → final`).
  const webFetchTarget = web?.kind === 'fetch'
    ? web.requestedUrl !== undefined && web.requestedUrl !== web.url
      ? ellipsize(`${shortUrl(web.requestedUrl)} → ${shortUrl(web.url)}`, TARGET_MAX_CHARS)
      : web.url
    : undefined
  const usesGenericDescription = entry.activity === 'tools' && coord === undefined && !inspect && entry.name !== 'exit_plan_mode' && genericTitle !== undefined
  const description = entry.activity === 'code' ? runCodeDesc
    : entry.activity === 'subagents' && subBadge !== '' ? (subDesc === undefined ? undefined : ellipsize(sanitizePluginText(subDesc), DESCRIPTION_MAX_CHARS))
    : coord?.description !== undefined ? coord.description
    : usesGenericDescription ? genericTitle
    : undefined
  // The arguments the model gave: a swarm target, a query, an address, a file path, an inspect target, else the salient one (not the tool's own name).
  const target = swarm !== undefined ? swarm.target
    : mcp !== undefined ? mcp.target
    : entry.activity === 'code' ? undefined
    : entry.activity === 'subagents' ? (subBadge !== '' ? ellipsize(sanitizePluginText(subBadge), TARGET_MAX_CHARS) : subDesc === undefined ? undefined : ellipsize(sanitizePluginText(subDesc), TARGET_MAX_CHARS))
    : coord !== undefined ? coord.target
    : usesGenericDescription ? undefined
    : inspect ? inspectTarget(entry, fields) ?? (salient === '' || salient === entry.name ? undefined : salient)
    : rawReadPath !== undefined ? underCwd(rawReadPath, cwd)
    : preparingSearchTarget !== undefined ? preparingSearchTarget
    : webFetchTarget !== undefined ? webFetchTarget
    : webSearchTarget !== undefined ? webSearchTarget
    : sandboxPreparingTarget !== undefined ? sandboxPreparingTarget
    : salient === '' || salient === entry.name ? undefined : salient

  const nonOkSandbox = baseState === 'ok' && interruption === undefined
    ? sandboxNonOkStatus(entry.name, text, entry.generic?.resultTitle, t)
    : undefined
  const state: ToolLineState = nonOkSandbox !== undefined ? 'returned' : baseState
  const webFetchBody = web?.kind === 'fetch' && state === 'ok' ? cleanWebFetchText(text) : undefined

  const outcome: (string | undefined)[] = []
  if (entry.result !== undefined) {
    if (interruption !== undefined) outcome.push(interruptionText(interruption, t))
    else if (state === 'error') outcome.push(exit ?? (entry.activity === 'code' ? codeErrorSummary(text, cwd) : reason(mcp !== undefined ? mcpText : text, cwd)))
    else if (nonOkSandbox !== undefined) outcome.push(nonOkSandbox.summary)
    else if (swarm !== undefined) outcome.push(...swarm.outcome)
    else if (background) outcome.push(t('background'))
    else if (mcp !== undefined) outcome.push(...mcpOutcome(images, mcpText, t))
    else if (images.length === 1) outcome.push(...imageFacts(images[0]!, t))
    else if (images.length > 1) outcome.push(t('{count} images', { count: images.length }))
    else if (inspect) outcome.push(inspectOutcome(text, t))
    else if (web?.kind === 'fetch') {
      outcome.push(String(web.statusCode), sizeText(Buffer.byteLength(webFetchBody!, 'utf8')), web.truncated ? t('truncated') : undefined)
    } else if (web?.kind === 'search') {
      outcome.push(t(web.sources.length === 1 ? '{count} source' : '{count} sources', { count: web.sources.length }))
      if (web.truncated) outcome.push(t('truncated'))
    } else if (coord?.outcome !== undefined) {
      outcome.push(coord.outcome)
    } else if (entry.generic?.resultTitle !== undefined) {
      outcome.push(entry.generic.resultTitle)
    }
    if (!background || state === 'error') outcome.push(took(entry.startedAt, entry.result.endedAt))
  }
  // The plan under review reads as what the user decided, with how many steps it listed: approved; rejected; or sent back,
  // which the tool tells by the revision it carries (`their feedback: …`) and the line quotes.
  const plan = entry.name === 'exit_plan_mode' && (state === 'ok' || (state === 'error' && interruption === undefined))
  const revision = plan && state === 'error' ? /their feedback: ([\s\S]+)$/u.exec(entry.result?.text ?? '')?.[1] : undefined
  const sentBack = revision !== undefined && revision.trim() !== ''
  const name = plan ? t(state === 'ok' ? 'Plan approved' : sentBack ? 'Plan sent back' : 'Plan rejected') : swarm?.name ?? mcp?.tool ?? nameOf(entry.name)
  const planText = plan ? fields['plan'] : undefined
  const planDesc = plan ? planHeading(entry, planText) : undefined
  // A question the user answered reads as what happened; Standard shows a 1-line summary and Verbose/expanded uses aligned `ui.fields`.
  const answered = entry.activity === 'questions' && state === 'ok' && interruption === undefined ? answeredQuestions(entry, t) : undefined
  if (answered !== undefined) {
    const title = t(answered.count === 1 ? 'Answered {count} question' : 'Answered {count} questions', { count: answered.count })
    return {
      id: entry.id, callId: entry.callId, activity: entry.activity, state, phase: phaseOf(state, false),
      name: title, label: title,
      outcome, startedAt: entry.startedAt, endedAt: entry.result!.endedAt,
      input: () => NO_ROWS,
      body: () => ({ rows: answered.rows, total: answered.rows.length }),
      fields: () => answered.fields,
      preview: () => previewLines([answered.preview], 1, 'muted'),
    }
  }
  if (isShellCommand) {
    const rawOutput = state === 'pending' || interruption !== undefined || (background && state !== 'error')
      ? undefined
      : entry.terminal?.output ?? (entry.result === undefined ? undefined : entry.result.text)
    const rawCwd = entry.terminal?.cwd ?? fields['workdir']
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

  // Inline image preview when ANY non-read tool returns an image attachment.
  const firstImage = state === 'ok' ? images.find(img => img.attachmentId !== undefined) : undefined
  const inlineImage: ToolImageFacts | undefined = firstImage === undefined ? undefined : {
    attachmentId: firstImage.attachmentId!,
    alt: [t('[image]'), firstImage.name ?? target ?? name, ...imageFacts(firstImage, t)].filter((part): part is string => part !== undefined && part !== '').join(' · '),
  }

  // Standard 1–2 line `⎿` preview for WebSearch, MCP, RunCode, sandbox conflict/blocked, and multi-line/long errors.
  const preview = (): ToolOutputFacts | undefined => {
    if (entry.result === undefined || interruption !== undefined) return undefined
    if (state === 'error') {
      const cleaned = cleanErrorText(mcp !== undefined ? mcpText : text, cwd)
      if (cleaned === undefined || (!cleaned.includes('\n') && cleaned.length <= REASON_MAX_CHARS)) return undefined
      const isTrace = entry.activity === 'code' && cleaned.includes('Traceback (most recent call last):')
      return previewLines(cleaned.split('\n'), STANDARD_PREVIEW_ROWS, 'danger', isTrace)
    }
    if (nonOkSandbox !== undefined) {
      return previewLines((entry.generic?.resultContent ?? text).split('\n'), STANDARD_PREVIEW_ROWS, 'warning')
    }
    if (web?.kind === 'search') {
      if (web.answer !== undefined && web.answer.trim() !== '') {
        return previewLines(web.answer.split('\n'), STANDARD_PREVIEW_ROWS, 'muted')
      }
      if (web.sources.length > 0) {
        const lines = web.sources.map(source => source.title === undefined ? shortUrl(source.url) : `${source.title} · ${shortUrl(source.url)}`)
        return previewLines(lines, STANDARD_PREVIEW_ROWS, 'muted')
      }
      return undefined
    }
    if (mcp !== undefined) {
      const written = images.length === 0 ? mcpText : mcpText.split('\n').filter(line => line !== '[image]').join('\n')
      const rows = mcpResultRows(written)?.lines
      return previewLines(rows ?? written.split('\n'), STANDARD_PREVIEW_ROWS, 'muted')
    }
    if (entry.activity === 'code' && text.trim() !== '') {
      return previewLines(text.split('\n'), STANDARD_PREVIEW_ROWS, 'muted')
    }
    return undefined
  }

  // Expanded rich content: blocks, markdown, JSON code, or wrapping text.
  let richBlocks: Call['richBlocks']
  let codeBody: Call['codeBody']
  let outputBody: Call['outputBody']
  let markdownBody: Call['markdownBody']
  if (entry.activity === 'code' && code !== undefined && state !== 'pending' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => runCodeBlocks(code, text, state, cap, expansion, tr)
  } else if (mcp !== undefined && state !== 'pending' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => mcpBlocks(mcp.fullArgs, images, inlineImage?.attachmentId, mcpText, state, cwd, cap, expansion, tr)
  } else if (web?.kind === 'search' && state === 'ok' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => webSearchBlocks(web, cap, expansion, tr)
  } else if (web?.kind === 'fetch' && state === 'ok' && interruption === undefined) {
    if (webFetchBody !== undefined && webFetchBody.trim() !== '') {
      markdownBody = () => {
        const mdLines = sanitizeLines(webFetchBody)
        return { lines: mdLines, total: mdLines.length }
      }
    }
  } else if (entry.activity === 'subagents' && state !== 'pending' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => subagentBlocks(entry, parsedArgs, fields, cap, expansion, tr)
  } else if (entry.activity === 'workflow' && state !== 'pending' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => workflowBlocks(entry, parsedArgs, cap, expansion, tr)
  } else if (entry.activity === 'jobs' && state !== 'pending' && interruption === undefined) {
    richBlocks = (cap, expansion, tr) => jobBlocks(entry, parsedArgs, cap, expansion, tr)
  } else if (inspect && state === 'ok' && (text.trimStart().startsWith('{') || text.trimStart().startsWith('['))) {
    codeBody = () => {
      const formatted = prettyJson(text) ?? text
      const jsonLines = sanitizeLines(formatted)
      return { lines: jsonLines, total: jsonLines.length, language: 'json', numbered: false }
    }
  } else if (state === 'error' && interruption === undefined) {
    const diag = errorOutput(text, cwd)
    if (diag !== undefined) outputBody = () => diag
  } else if (!plan && entry.activity !== 'skill' && kindOf(entry.activity).owner === undefined && entry.result !== undefined && interruption === undefined) {
    const displayText = entry.generic?.resultContent ?? text
    const formatted = prettyJson(displayText)
    if (formatted !== undefined) {
      codeBody = () => {
        const jsonLines = sanitizeLines(formatted)
        return { lines: jsonLines, total: jsonLines.length, language: 'json', numbered: false }
      }
    } else if (displayText.trim() !== '') {
      outputBody = () => {
        const outLines = sanitizeLines(displayText)
        return { lines: outLines, total: outLines.length, lead: 'indent', ...(state === 'returned' ? { tone: 'warning' as const } : {}) }
      }
    }
  }

  const runningCode: Call['runningCode'] = entry.activity === 'code' && code !== undefined && state === 'pending'
    ? () => {
        const codeLines = sanitizeLines(code)
        return { lines: codeLines, total: codeLines.length, language: detectCodeLanguage(code) }
      }
    : undefined

  const headerDescription = plan ? planDesc : description
  const label = plan ? name
    : entry.activity === 'code' && runCodeDesc !== undefined ? runCodeDesc
    : usesGenericDescription ? `${name} · ${genericTitle!}`
    : kindOf(entry.activity).headed ? target ?? name
    : `${name}${target === undefined ? '' : `(${target})`}`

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
    ...(headerDescription === undefined ? {} : { description: headerDescription }),
    ...(rawReadPath === undefined ? {} : { targetCut: 'middle' as const, labelCut: 'middle' as const }),
    label,
    ...(entry.activity === 'code' && runCodeDesc !== undefined ? { labelTone: 'default' as const } : {}),
    ...(entry.activity === 'subagents' && subBadge !== '' && subDesc !== undefined ? { labelDetail: ellipsize(sanitizePluginText(subDesc), DESCRIPTION_MAX_CHARS) } : {}),
    outcome,
    startedAt: entry.startedAt,
    ...(entry.result === undefined ? {} : { endedAt: entry.result.endedAt }),
    ...(planText === undefined || planText.trim() === '' ? {} : { plan: sanitizePluginText(planText) }),
    ...(mcp?.args === undefined ? {} : { args: mcp.args }),
    ...(inlineImage === undefined ? {} : { image: inlineImage }),
    ...(richBlocks === undefined ? {} : { richBlocks }),
    ...(codeBody === undefined ? {} : { codeBody }),
    ...(outputBody === undefined ? {} : { outputBody }),
    ...(markdownBody === undefined ? {} : { markdownBody }),
    ...(runningCode === undefined ? {} : { runningCode }),
    preview,
    input: () => code !== undefined ? allLines(code) : NO_ROWS,
    body: () => {
      // A decided plan reads as the plan itself (its Markdown), not the tool's one-line answer.
      if (plan) return NO_ROWS
      // A view owns what such a call started unless expanded explicitly via `richBlocks`; only why it failed falls back here.
      if (kindOf(entry.activity).owner !== undefined && state !== 'error') return NO_ROWS
      // A loaded skill's text is the model's.
      if (entry.activity === 'skill' && state !== 'error') return NO_ROWS
      if ((isReadPath || inspect) && state === 'error') return NO_ROWS
      if (mcp !== undefined) return state === 'ok' ? mcpBody(images, mcpText) : mcpFailure(mcpText)
      if (web?.kind === 'fetch' && state === 'ok') return webFetchBody === undefined || webFetchBody.trim() === '' ? NO_ROWS : headOf(webFetchBody, OPEN_BODY_ROWS)
      if (web?.kind === 'search') {
        return { rows: web.sources.map(source => bodyRow(source.title === undefined ? source.url : `${source.title} · ${shortUrl(source.url)}`)), total: web.sources.length }
      }
      return headOf(entry.generic?.resultContent ?? text, OPEN_BODY_ROWS)
    },
  }
}

/**
 * A spawn whose child is known reads as the child does: a child still working
 * keeps the call pending (with live tool/token metrics when known), a child that
 * settled gives the call its own time, tool/token counts, and failure state.
 */
function whileSpawned(call: Call, children: SpawnedChildren | undefined, t: MayflyTranslate): Call {
  if (call.activity !== 'subagents' || call.state !== 'ok') return call
  const childId = children?.byCall.get(call.callId)
  const child = childId === undefined ? undefined : children?.byId.get(childId)
  if (child === undefined) return call
  const { endedAt: _ended, ...open } = call
  const metrics = [
    child.toolCount === undefined ? undefined : t(child.toolCount === 1 ? '{count} tool' : '{count} tools', { count: child.toolCount }),
    child.tokens === undefined ? undefined : `${formatTokens(child.tokens)} tok`,
  ].filter((part): part is string => part !== undefined)
  if (child.state === 'running') {
    return { ...open, state: 'pending', phase: 'running', outcome: metrics }
  }
  const endedAt = child.endedAt ?? call.endedAt
  return {
    ...open,
    state: child.stopped === true ? 'cancelled' : child.failed ? 'error' : 'ok',
    phase: 'settled',
    outcome: [child.stopped === true ? t('stopped') : child.failed ? t('failed') : undefined, ...metrics, took(call.startedAt, endedAt)],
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
        : entry.change !== undefined
          || entry.name === 'write'
          || entry.name === 'edit'
          || (entry.name === 'str_replace_editor' && partialStrings(entry.arguments).fields['command'] !== 'view')
          || (entry.result === undefined && kindOf(entry.activity).streams)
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

/** How many steps a plan lists: numbered items, markdown checkboxes (`- [ ]`), or `## ` section headings. */
function planSteps(plan: string | undefined, t: MayflyTranslate): string | undefined {
  if (plan === undefined) return undefined
  const lines = plan.split('\n')
  const items = lines.filter(line => /^\s*(?:\d+[.)]\s|[-*+]\s+\[[ xX]\]\s)/u.test(line)).length
  const count = items > 0 ? items : lines.filter(line => /^##\s+\S/u.test(line.trim())).length
  return count === 0 ? undefined : t(count === 1 ? '{count} step' : '{count} steps', { count })
}

/** Whether a generic tool's JSON arguments carry details beyond what the header line already displays. */
function genericArgsExceedHeader(raw: string, parsed: Record<string, unknown> | undefined, target: string | undefined, description: string | undefined): boolean {
  if (parsed === undefined) return false
  const entries = Object.entries(parsed)
  if (entries.length === 0) return false
  if (entries.length > 1) return true
  const [, value] = entries[0]!
  if (typeof value === 'object' && value !== null) return true
  const scalar = String(value)
  return scalar.includes('\n') || scalar.length > TARGET_MAX_CHARS || (target === undefined && description === undefined) || raw.length > TARGET_MAX_CHARS + 20
}

/**
 * A call that waits on the user's decision, as the stream shows it: `? Bash(command) · 1 of 3 waiting` open, with the
 * command's own lines, wrapped approval reasons (highlighting `Warning:` / `警告：`), full MCP/generic formatted JSON
 * arguments, full `run_code` source + escalation warnings, diffs for file changes, or Markdown for plans.
 */
function awaiting(call: Call, request: CallRequest, entry: TranscriptEntryModel, t: MayflyTranslate): Call {
  const rows: ToolBodyRow[] = []
  const blocks: ToolSectionBlock[] = []
  const fields = entry.kind === 'transcript-tool' ? partialStrings(entry.arguments).fields : {}
  const parsed = entry.kind === 'transcript-tool' ? parseJsonObject(entry.arguments) : undefined
  let markdown: string | undefined
  if (request.type === 'plan') {
    const plan = fields['plan']
    if (plan !== undefined && plan.trim() !== '') markdown = sanitizePluginText(plan)
  } else if (call.activity === 'commands') {
    // Check the complete, untruncated command for destructive operations; long/multi-line commands render full via `command`.
    if (deletesFiles(call.command?.full ?? call.target ?? '')) rows.push(bodyRow(t('⚠ deletes files'), undefined, 'warning'))
  } else if (call.activity === 'code') {
    const code = fields['code']
    const perms = readStringField(parsed, 'sandbox_permissions') ?? fields['sandbox_permissions']
    const just = readStringField(parsed, 'justification') ?? fields['justification']
    const escalated = [perms, just].filter((part): part is string => part !== undefined).join(': ')
    if (escalated !== '') blocks.push({ output: { text: sanitizePluginText(`⚠ ${escalated}`), lead: 'indent', tone: 'warning' } })
    if (code !== undefined && code.trim() !== '') {
      blocks.push({ code: { text: sanitizeLines(code).join('\n'), language: detectCodeLanguage(code), numbered: true } })
    }
  } else if (call.activity === 'mcp') {
    if (entry.kind === 'transcript-tool' && parsed !== undefined && Object.keys(parsed).length > 0) {
      const omit = isMcpResourceTool(entry.name) ? MCP_RESOURCE_OMIT_SERVER : undefined
      const filtered = omit === undefined ? parsed : Object.fromEntries(Object.entries(parsed).filter(([k]) => !omit.has(k)))
      if (Object.keys(filtered).length > 0) {
        blocks.push({ code: { text: sanitizeLines(JSON.stringify(filtered, null, 2)).join('\n'), language: 'json', numbered: false } })
      }
    }
  } else {
    if (call.replaceAll === true) rows.push(bodyRow(t('⚠ replaces all occurrences'), undefined, 'warning'))
    if (call.patch?.some(file => file.kind === 'D') === true) rows.push(bodyRow(t('⚠ deletes files'), undefined, 'warning'))
    if (entry.kind === 'transcript-tool' && call.file === undefined && call.patch === undefined
      && genericArgsExceedHeader(entry.arguments, parsed, call.target, call.description)) {
      blocks.push({ code: { text: sanitizeLines(JSON.stringify(parsed, null, 2)).join('\n'), language: 'json', numbered: false } })
    }
  }
  if (request.reason !== undefined && request.reason.trim() !== '') {
    blocks.push(...reasonBlocks(request.reason))
  }
  const place = request.total > 1 ? t('{index} of {total} waiting', { index: request.index, total: request.total }) : t('waiting')
  const waiting = {
    rows,
    ...(blocks.length === 0 ? {} : { blocks }),
    ...(markdown === undefined ? {} : { markdown }),
  }
  // A plan is named for what it is, with how many steps it lists, not by the tool that submitted it.
  if (request.type === 'plan') {
    const { target: _target, ...rest } = call
    const name = t('Plan ready for review')
    const heading = entry.kind === 'transcript-tool' ? planHeading(entry, fields['plan']) : undefined
    return {
      ...rest,
      state: 'waiting',
      name,
      label: name,
      ...(heading === undefined ? {} : { description: heading }),
      outcome: [planSteps(fields['plan'], t)],
      waiting,
    }
  }
  return { ...call, state: 'waiting', outcome: [place], waiting }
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
    if (rows.length === 0) return left > 0 ? { moreBefore: earlier(left) } : {}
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
    if (rows.length === 0) return left > 0 ? { more: `${t('… +{count} more', { count: left })}${hint}` } : {}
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
    const waitingBlocks = asking ? call.waiting!.blocks : undefined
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
      ...(waitingBlocks === undefined || waitingBlocks.length === 0 ? {} : { blocks: waitingBlocks }),
    }
  }
  const expanded = open || tier === 'verbose'
  const cap = asking ? OPEN_BODY_ROWS
    : running
      ? tier === 'compact' ? 0 : tier === 'standard' ? STANDARD_INPUT_ROWS : open ? OPEN_BODY_ROWS : VERBOSE_BODY_ROWS
      : open ? OPEN_BODY_ROWS : VERBOSE_BODY_ROWS
  const richCap = asking ? undefined
    : running || quiet ? 0
    : expansion === 'full' ? FULL_TOOL_ROWS
    : expansion === 'turn' ? TURN_OPEN_TOOL_ROWS
    : tier === 'verbose' ? VERBOSE_BODY_ROWS
    : 0
  const fileCap = asking ? undefined
    : expansion === 'full' ? FULL_FILE_ROWS
    : expansion === 'turn' ? TURN_OPEN_FILE_ROWS
    : tier === 'standard' ? STANDARD_DIFF_ROWS
    : VERBOSE_CHANGE_ROWS
  let richCode: ToolCodeFacts | undefined
  let richOutput: ToolOutputFacts | undefined
  let richFields: readonly ToolFieldRow[] | undefined
  let richBlocks: readonly ToolSectionBlock[] | undefined
  let richMarkdown: string | undefined
  let richMore: string | undefined
  let richMoreBefore: string | undefined
  if (running && !asking && call.runningCode !== undefined) {
    const inputCap = tier === 'compact' ? 0 : open ? undefined : tier === 'standard' ? STANDARD_INPUT_ROWS : VERBOSE_BODY_ROWS
    if (inputCap !== 0) {
      const data = call.runningCode()
      const shown = inputCap === undefined ? data.lines : data.lines.slice(-inputCap)
      const omitted = data.total - shown.length
      if (shown.length > 0) {
        richCode = {
          text: shown.join('\n'),
          ...(data.language === undefined ? {} : { language: data.language }),
          numbered: true,
          start: omitted + 1,
        }
      }
      if (omitted > 0) richMoreBefore = `${t('… +{count} earlier', { count: omitted })}${expansionHint(expansion, t)}`
    }
  }
  const usesRichBody = !running && !asking && !quiet
    && (call.fields !== undefined || call.richBlocks !== undefined || call.markdownBody !== undefined || call.codeBody !== undefined || call.outputBody !== undefined)
  if (!running && !asking && !quiet) {
    if (!expanded && tier === 'standard') {
      richOutput = call.preview?.()
    } else if (richCap !== 0) {
      if (call.fields !== undefined) {
        richFields = call.fields()
      }
      if (call.richBlocks !== undefined) {
        richBlocks = call.richBlocks(richCap, expansion, t)
      } else if (call.markdownBody !== undefined) {
        const data = call.markdownBody()
        const shown = richCap === undefined ? data.lines : data.lines.slice(0, richCap)
        const left = data.total - shown.length
        if (shown.length > 0) richMarkdown = shown.join('\n')
        if (left > 0) richMore = `${t('… +{count} more', { count: left })}${expansionHint(expansion, t)}`
      } else if (call.codeBody !== undefined) {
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
  }
  const image = !running && !asking && !quiet && expanded ? call.image : undefined
  const hint = open ? '' : t(' · Ctrl+O')
  const body: Body = asking ? { rows: call.waiting!.rows, total: call.waiting!.rows.length }
    : quiet || usesRichBody || (running && call.runningCode !== undefined) ? NO_ROWS
    : running ? call.input()
    : tier === 'verbose' ? call.body() : NO_ROWS
  const rows = body.tail === true ? body.rows.slice(-cap) : body.rows.slice(0, cap)
  const left = body.total - rows.length
  const textMore = left > 0 && cap > 0 ? `${t(body.tail === true ? '… +{count} earlier' : '… +{count} more', { count: left })}${hint}` : undefined
  const change = call.file === undefined || (call.state !== 'ok' && !running && !asking) || (tier === 'compact' && !asking) ? {}
    : changeLayout(call, fileCap, expansion, asking, t)
  const patch = call.patch === undefined || call.state === 'cancelled' ? undefined
    : patchLayout(call.patch, tier, running, fileCap, expansion, asking, cwd, t)
  const blocks = asking ? call.waiting!.blocks : richBlocks
  const hasArgsBlock = blocks?.some(block => block.label === t('arguments')) === true
  const more = richMore ?? textMore ?? change.more ?? patch?.more
  const args = expanded && !running && !asking && !quiet && !hasArgsBlock ? call.args : undefined
  const moreBefore = richMoreBefore ?? (body.tail === true ? more : change.moreBefore)
  const code = change.code ?? richCode
  // A plan the user has decided is a line; Ctrl+O (the Verbose tier) reads it again, and the line says so.
  const reading = call.plan !== undefined && expanded ? call.plan : richMarkdown
  const outcome = [outcomeText(call), call.plan !== undefined && !expanded ? t('Ctrl+O to expand') : undefined].filter((part): part is string => part !== undefined).join(' · ') || undefined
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
    ...(richFields === undefined || richFields.length === 0 ? {} : { fields: richFields }),
    ...(rows.length === 0 ? {} : { body: rows }),
    ...(patch === undefined ? {} : { files: patch.files, filesTree: patch.filesTree }),
    ...(change.diff === undefined || change.diff.length === 0 ? {} : { diff: change.diff }),
    ...(code === undefined ? {} : { code }),
    ...(image === undefined ? {} : { image }),
    ...(blocks === undefined || blocks.length === 0 ? {} : { blocks }),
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
 * per call that changes in place as the call runs and settles. A single call is its own line. Subagent fan-out runs show
 * `settled/total` on the head while preserving every spawned subagent's tree item. Large Read/Search runs (>8 items) fold
 * middle items behind `… +K more · Enter` until opened.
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
  const isViewOwned = kindOf(first.activity).placement === 'line'
  const head = isViewOwned
    ? `${String(calls.filter(call => call.state !== 'pending').length)}/${String(calls.length)}`
    : [
        unitPhrase(first.activity, calls.length, t),
        lines === undefined || lines === 0 ? undefined : t('{count} lines', { count: lines }),
        matches === undefined || matches === 0 ? undefined : t(matches === 1 ? '{count} match' : '{count} matches', { count: matches }),
        span,
      ].filter((part): part is string => part !== undefined).join(' · ')
  const foldable = (first.activity === 'read' || first.activity === 'readImage' || first.activity === 'search')
    && calls.length > STANDARD_GROUP_MAX_ITEMS
  const middle = foldable ? calls.slice(STANDARD_GROUP_HEAD_ITEMS, calls.length - STANDARD_GROUP_TAIL_ITEMS) : []
  const shouldFold = foldable && !groupOpen && !middle.some(call => call.state === 'pending' || call.state === 'error' || opened.has(call.id))
  const visibleEntries: readonly { readonly call: Call, readonly index?: number }[] = shouldFold
    ? [
        ...calls.slice(0, STANDARD_GROUP_HEAD_ITEMS).map((call, index) => ({ call, index })),
        ...calls.slice(calls.length - STANDARD_GROUP_TAIL_ITEMS).map((call, offset) => ({ call, index: calls.length - STANDARD_GROUP_TAIL_ITEMS + offset })),
      ]
    : calls.map(call => ({ call }))
  const itemExpansion: CallExpansion = groupOpen ? 'turn' : 'full'
  const returned = calls.some(call => call.state === 'returned')
  return {
    kind: 'tools',
    id: first.id,
    state: running ? 'pending'
      : failed > 0 ? (calls.some(call => call.state === 'ok' || call.state === 'returned') ? 'partial' : 'error')
      : returned ? (calls.some(call => call.state === 'ok') ? 'partial' : 'returned')
      : calls.some(call => call.state === 'cancelled') ? 'cancelled'
      : 'ok',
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
      let fields: readonly ToolFieldRow[] | undefined
      let command: ToolCommandFacts | undefined
      let output: ToolOutputFacts | undefined
      let code: ToolCodeFacts | undefined
      let image: ToolImageFacts | undefined
      let blocks: readonly ToolSectionBlock[] | undefined
      let markdown: string | undefined
      let moreBefore: string | undefined
      let more: string | undefined
      if (open?.kind === 'tool') {
        body = [...open.args === undefined ? [] : [{ text: open.args, tone: 'muted' as const }], ...open.body ?? []]
        fields = open.fields
        command = open.command
        output = open.output
        code = open.code
        image = open.image
        blocks = open.blocks
        markdown = open.markdown
        moreBefore = open.moreBefore
        more = open.more
      } else if (call.command !== undefined) {
        if (call.state === 'pending') command = commandBlockLayout(call.command, STANDARD_INPUT_ROWS, t)
        else if (call.state === 'error' && call.interruption === undefined) output = commandOutputLayout(call.command, STANDARD_COMMAND_ERROR_ROWS, 'closed', t)
      } else if (call.state === 'error' && call.interruption === undefined) {
        output = call.preview?.()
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
        ...(fields === undefined || fields.length === 0 ? {} : { fields }),
        ...(command === undefined ? {} : { command }),
        ...(output === undefined ? {} : { output }),
        ...(code === undefined ? {} : { code }),
        ...(image === undefined ? {} : { image }),
        ...(blocks === undefined || blocks.length === 0 ? {} : { blocks }),
        ...(markdown === undefined ? {} : { markdown }),
        ...(moreBefore === undefined ? {} : { moreBefore }),
        ...(more === undefined ? {} : { more }),
      }
    }),
  }
}

/** Semantic summary for one Bash/shell command (`Bash · <description>`, `Bash(<short cmd>)`, or `Bash · <first line>`). */
function bashFlightSummary(displayName: string, rawCommand: string | undefined, rawDescription: string | undefined): FlightSummary | undefined {
  const description = rawDescription === undefined ? undefined : flat(rawDescription, DESCRIPTION_MAX_CHARS)
  if (description !== undefined) return { head: displayName, detail: description }
  const cmd = cleanCommand(rawCommand)
  if (cmd === undefined) return undefined
  if (cmd.short) return { head: `${displayName}(${cmd.full.trim()})` }
  return { head: displayName, detail: ellipsize(`${cmd.lines[0]!}${cmd.lines.length > 1 ? ' …' : ''}`, TARGET_MAX_CHARS) }
}

/** Resolve semantic classification and `⎿` summary for one lone `TranscriptToolModel` (preparing, running, or waiting). */
export function flightSummaryOf(entry: ToolEntry, cwd: string | undefined, t: MayflyTranslate): FlightCallMetadata {
  const activity = flightActivityOf(entry.name, entry.arguments, entry.activity)
  const partial = partialStrings(entry.arguments)
  const fields = partial.fields
  const parsed = entry.preparing === undefined ? parseJsonObject(entry.arguments) : undefined
  const baseName = nameOf(entry.name)
  const base = { callId: entry.callId, name: entry.name, activity, preparing: entry.preparing !== undefined, startedAt: entry.startedAt }

  if (activity === 'mcp') {
    const isResource = isMcpResourceTool(entry.name)
    const serverArg = isResource ? readStringField(parsed, 'server') ?? fields['server'] : undefined
    const { server } = mcpNameOf(entry.name, serverArg)
    const head = flightName(entry.name, serverArg)
    const argTarget = mcpArguments(entry.arguments, isResource ? MCP_RESOURCE_OMIT_SERVER : undefined).target
    const detail = argTarget === undefined ? undefined : sanitizePluginText(argTarget)
    const summary: FlightSummary | undefined = server === undefined && detail === undefined
      ? undefined
      : { head, ...(detail === undefined ? {} : { detail }) }
    return { ...base, ...(server === undefined ? {} : { server }), displayName: head, ...(summary === undefined ? {} : { summary }) }
  }

  let summary: FlightSummary | undefined
  if (activity === 'commands') {
    const rawDesc = entry.terminal?.description ?? entry.execute?.note ?? fields['description']
    const rawCmd = entry.terminal?.command ?? entry.execute?.input ?? fields['command'] ?? (entry.name === 'terminal_send' ? fields['text'] : undefined)
    summary = bashFlightSummary(baseName, rawCmd, rawDesc)
  } else if (entry.name === 'apply_patch') {
    const files = entry.change?.files ?? patchFiles(fields['input'] ?? '')
    if (files.length === 1) summary = { head: baseName, detail: sanitizePluginText(underCwd(files[0]!.path, cwd)), detailCut: 'middle' }
    else if (files.length > 1) summary = { head: baseName, detail: t('{count} files', { count: files.length }) }
  } else if (activity === 'read' || activity === 'readImage' || activity === 'write' || activity === 'edit') {
    const rawPath = entry.change?.path ?? fields['file_path'] ?? fields['path'] ?? (entry.detail !== '' && entry.detail !== entry.name ? entry.detail : undefined)
    if (rawPath !== undefined) summary = { head: baseName, detail: sanitizePluginText(underCwd(rawPath, cwd)), detailCut: 'middle' }
  } else if (activity === 'search' && !isInspectTool(entry.name)) {
    const pattern = fields['pattern']
    if (pattern !== undefined && pattern !== '') {
      const raw = entry.name === 'glob' ? pattern : `"${pattern}"`
      summary = { head: baseName, detail: ellipsize(sanitizePluginText(raw), TARGET_MAX_CHARS) }
    }
  } else if (activity === 'webSearch') {
    const queries = Array.isArray(parsed?.['queries'])
      ? parsed['queries'].filter((q): q is string => typeof q === 'string' && q.trim() !== '')
      : partial.arrays?.['queries']?.filter(q => q.trim() !== '')
    const fallbackQuery = fields['query'] ?? (entry.detail !== '' && entry.detail !== entry.name ? entry.detail : undefined)
    const detail = queries !== undefined && queries.length > 0
      ? ellipsize(queries.map(q => `"${sanitizePluginText(q.trim())}"`).join(', '), TARGET_MAX_CHARS)
      : fallbackQuery === undefined ? undefined : ellipsize(`"${sanitizePluginText(fallbackQuery)}"`, TARGET_MAX_CHARS)
    if (detail !== undefined) summary = { head: baseName, detail }
  } else if (activity === 'webFetch') {
    const url = entry.web?.kind === 'fetch' ? entry.web.url : fields['url'] ?? (entry.detail !== '' && entry.detail !== entry.name ? entry.detail : undefined)
    if (url !== undefined) summary = { head: baseName, detail: ellipsize(sanitizePluginText(shortUrl(url)), TARGET_MAX_CHARS) }
  } else if (activity === 'code') {
    const rawTitle = entry.generic?.callTitle
    const title = rawTitle !== undefined && rawTitle !== entry.name && rawTitle !== baseName ? flat(rawTitle, DESCRIPTION_MAX_CHARS) : undefined
    const desc = title ?? (fields['description'] === undefined ? undefined : flat(fields['description'], DESCRIPTION_MAX_CHARS))
      ?? (entry.detail !== '' && entry.detail !== entry.name ? ellipsize(sanitizePluginText(entry.detail), DESCRIPTION_MAX_CHARS) : undefined)
    if (desc !== undefined) summary = { head: baseName, detail: desc }
  } else if (activity === 'subagents') {
    const subName = readStringField(parsed, 'name') ?? fields['name']
    const subDesc = readStringField(parsed, 'description') ?? fields['description'] ?? readStringField(parsed, 'label') ?? fields['label']
    const detail = [
      subName === undefined ? undefined : `@${sanitizePluginText(subName)}`,
      subDesc === undefined ? undefined : flat(subDesc, DESCRIPTION_MAX_CHARS),
    ].filter((part): part is string => part !== undefined).join(' · ')
    if (detail !== '') summary = { head: baseName, detail }
  } else {
    const rawTitle = entry.generic?.callTitle ?? entry.title
    const genericTitle = rawTitle !== undefined && rawTitle !== entry.name && rawTitle !== baseName
      ? ellipsize(sanitizePluginText(rawTitle), DESCRIPTION_MAX_CHARS)
      : undefined
    const coord = activity === 'tools' ? coordinationPresentation(entry, parsed, fields, cwd, t) : undefined
    const coordDetail = coord === undefined ? undefined : [coord.target, coord.description].filter((part): part is string => part !== undefined).join(' · ') || undefined
    const planTitle = entry.name === 'exit_plan_mode' ? planHeading(entry, fields['plan']) : undefined
    const salientRaw = entry.preparing === undefined ? entry.detail : argumentDetail(fields)
    const salient = salientRaw !== '' && salientRaw !== entry.name && salientRaw !== baseName ? ellipsize(sanitizePluginText(salientRaw), TARGET_MAX_CHARS) : undefined
    const detail = ownedTarget(entry)
      ?? (isInspectTool(entry.name) ? inspectTarget(entry, fields) : undefined)
      ?? coordDetail
      ?? planTitle
      ?? genericTitle
      ?? salient
    if (detail !== undefined) summary = { head: baseName, detail: sanitizePluginText(detail) }
  }

  return { ...base, displayName: baseName, ...(summary === undefined ? {} : { summary }) }
}

/** Index semantic metadata for every unsettled (pending or preparing) call in the displayed `TranscriptModel`. */
export function flightMetadataOf(
  model: TranscriptModel | undefined,
  cwd: string | undefined,
  t: MayflyTranslate,
): ReadonlyMap<string, FlightCallMetadata> {
  const map = new Map<string, FlightCallMetadata>()
  if (model === undefined) return map
  const record = (entry: TranscriptEntryModel): void => {
    if (entry.kind === 'transcript-tool') {
      if (entry.result !== undefined) return
      if (!map.has(entry.callId)) map.set(entry.callId, flightSummaryOf(entry, cwd, t))
      return
    }
    if (entry.kind === 'transcript-command-group') {
      for (const call of entry.commands) {
        if (call.state !== 'pending' || map.has(call.callId)) continue
        const displayName = nameOf(call.name)
        const summary = bashFlightSummary(displayName, call.command, call.description)
        map.set(call.callId, {
          callId: call.callId, name: call.name, activity: call.activity, displayName,
          ...(summary === undefined ? {} : { summary }), preparing: false, startedAt: call.startedAt,
        })
      }
      return
    }
    if (entry.kind === 'transcript-read-group') {
      for (const call of entry.reads) {
        if (call.state !== 'pending' || map.has(call.callId)) continue
        const displayName = nameOf(call.name)
        const detail = call.path !== undefined
          ? sanitizePluginText(underCwd(call.path, cwd))
          : call.label !== undefined && call.label !== call.name ? ellipsize(sanitizePluginText(call.label), TARGET_MAX_CHARS) : undefined
        map.set(call.callId, {
          callId: call.callId, name: call.name, activity: call.activity, displayName,
          ...(detail === undefined ? {} : { summary: { head: displayName, detail, ...(call.path !== undefined ? { detailCut: 'middle' as const } : {}) } }),
          preparing: false, startedAt: call.startedAt,
        })
      }
      return
    }
    if (entry.kind === 'transcript-search-group') {
      for (const call of entry.searches) {
        if (call.state !== 'pending' || map.has(call.callId)) continue
        const displayName = nameOf(call.name)
        const raw = call.pattern !== undefined
          ? call.name === 'glob' ? call.pattern : `"${call.pattern}"`
          : call.detail !== '' && call.detail !== call.name ? call.detail : undefined
        const detail = raw === undefined ? undefined : ellipsize(sanitizePluginText(raw), TARGET_MAX_CHARS)
        map.set(call.callId, {
          callId: call.callId, name: call.name, activity: call.activity, displayName,
          ...(detail === undefined ? {} : { summary: { head: displayName, detail } }),
          preparing: false, startedAt: call.startedAt,
        })
      }
    }
  }
  for (const entry of model.entries) if ('kind' in entry && entry.kind.startsWith('transcript-')) record(entry as TranscriptEntryModel)
  for (const entry of model.live?.entries ?? []) record(entry)
  return map
}
