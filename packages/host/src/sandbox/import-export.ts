/**
 * Explicit one-way workspace Import (Host -> Sandbox tar.gz seed) and Export
 * (Sandbox -> Host preview & safe atomic apply) with hard secret exclusions,
 * default artifact exclusions, pure-Node `.tar.gz` packing/extraction,
 * pure-Node bounded unified diffs, 3-way hash conflict classification, and
 * path-traversal / symlink-escape protection.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/import-export
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import type {
  SandboxExecRequest,
  SandboxExecResult,
  SandboxExportFileDiff,
  SandboxExportPreview,
  SandboxTransferConflictPolicy,
  SandboxTransferDisposition,
} from './contracts.ts'

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)
const execFileAsync = promisify(execFile)

/**
 * Security-critical secret file patterns that are NEVER uploaded to a cloud
 * sandbox and cannot be overridden by user exclude configuration.
 */
export const HARD_SECRET_EXCLUDES: readonly string[] = [
  '.env',
  '.env.* (except .env.example and .env.sample)',
  '*.pem',
  '*.key',
  'id_rsa*',
  'id_ed25519*',
  '.credentials.yaml',
]

/** Default workspace metadata, VCS, dependency, and build artifact exclusions applied during workspace import. */
export const DEFAULT_IMPORT_EXCLUDES: readonly string[] = [
  '.mayfly/',
  '.git/',
  'node_modules/',
  'dist/',
  'build/',
  'target/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  'coverage/',
]

/** Default workspace metadata, VCS, dependency, and build artifact exclusions applied during branch export. */
export const DEFAULT_EXPORT_EXCLUDES: readonly string[] = [
  '.mayfly/',
  '.git/',
  'node_modules/',
  'dist/',
  'build/',
  'target/',
  '.venv/',
  'venv/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  'coverage/',
]

/** Stable error codes for Import/Export operations. */
export type SandboxImportExportErrorCode =
  | 'INVALID_PATH'
  | 'PATH_TRAVERSAL'
  | 'SYMLINK_ESCAPE'
  | 'SECRET_BLOCKED'
  | 'PATH_NOT_FOUND'
  | 'LOCAL_DIRTY'
  | 'TRANSFER_CONFLICT'
  | 'IMPORT_FAILED'
  | 'ABORTED'

/** Typed error for Import/Export validation and safety failures. */
export class SandboxImportExportError extends Error {
  readonly code: SandboxImportExportErrorCode

  constructor(code: SandboxImportExportErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SandboxImportExportError'
    this.code = code
  }
}

/** Injectable Git status runner for checking whether the local Host checkout is dirty. */
export type ExportGitStatusRunner = (hostRoot: string, signal?: AbortSignal) => Promise<boolean>

/** Options controlling import file selection (`workspace` vs targeted `paths` mode). */
export interface CollectImportSelectionOptions {
  readonly paths?: readonly string[] | undefined
  readonly extraExcludes?: readonly string[] | undefined
  readonly signal?: AbortSignal | undefined
}

/** Result of import file collection including skipped secret count. */
export interface CollectImportSelectionResult {
  readonly files: readonly string[]
  readonly excludedSecretsCount: number
}

/** One extracted regular file entry from a `.tar.gz` archive. */
export interface ExtractedTarEntry {
  readonly path: string
  readonly content: Uint8Array
  readonly mode: number
}

/** Options controlling `previewExportFromSandbox`. */
export interface PreviewExportOptions {
  readonly mode?: 'branch' | 'paths' | undefined
  readonly branch?: string | undefined
  readonly targetDir?: string | undefined
  readonly includeIgnored?: boolean | undefined
  readonly unchangedCount?: number | undefined
  readonly gitStatusRunner?: ExportGitStatusRunner | undefined
  readonly signal?: AbortSignal | undefined
}

/** One file mutation to apply back to the local Host directory during explicit export. */
export type SandboxExportChange =
  | {
    readonly path: string
    readonly status: 'added' | 'modified'
    readonly disposition?: SandboxTransferDisposition | undefined
    readonly content: Uint8Array | string
    readonly mode?: number
  }
  | {
    readonly path: string
    readonly status: 'deleted'
    readonly disposition?: SandboxTransferDisposition | undefined
  }

/** Options controlling `applyExportToHost`. */
export interface ApplyExportOptions {
  readonly allowDirty?: boolean
  readonly skipDirtyCheck?: boolean
  readonly targetDir?: string
  readonly onConflict?: SandboxTransferConflictPolicy
  readonly dryRun?: boolean
  readonly signal?: AbortSignal
  readonly gitStatusRunner?: ExportGitStatusRunner
}

/** Result of applying an explicit export batch to the local Host directory. */
export interface ApplyExportResult {
  readonly applied: readonly string[]
  readonly deleted: readonly string[]
  readonly skipped: readonly string[]
}

/** Options for uploading and extracting an imported workspace archive into a sandbox seed directory. */
export interface ImportWorkspaceToSandboxOptions {
  readonly uploadBytes: (remotePath: string, bytes: Uint8Array, signal?: AbortSignal) => Promise<void>
  readonly exec: (request: SandboxExecRequest) => Promise<SandboxExecResult>
  readonly seedDir: string
  readonly remoteArchivePath?: string
  readonly paths?: readonly string[]
  readonly targetDir?: string
  readonly extraExcludes?: readonly string[]
  readonly dryRun?: boolean
  readonly signal?: AbortSignal
}

/** Result of importing a local workspace into a cloud sandbox seed directory. */
export interface ImportWorkspaceToSandboxResult {
  readonly fileCount: number
  readonly archiveBytes: number
  readonly seedDir: string
  readonly files: readonly string[]
  readonly excludedSecretsCount: number
  readonly mode: 'workspace' | 'paths'
  readonly targetDir: string | null
}

const BINARY_SNIFF_BYTES = 8192
const DEFAULT_DIFF_CONTEXT_LINES = 3
const DEFAULT_DIFF_MAX_CHARS = 4096
const DEFAULT_COMBINED_PATCH_MAX_CHARS = 32768
/** Maximum byte size per side decoded into a unified text diff (256 KiB). */
export const MAX_DIFF_INPUT_BYTES = 256 * 1024
const MAX_DIFF_LINE_CHARS = 512
const MAX_DIFF_TOTAL_LINES = 2500
const MAX_DIFF_DP_CELLS = 250_000
const LARGE_DIFF_HEAD_LINES = 10
const LARGE_DIFF_TAIL_LINES = 5
const DIFF_TRUNCATED_SUFFIX = '\n... [diff truncated]'
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })

/** 3-way transfer classification outcome for one file path. */
export type TransferFileClassification = 'unchanged' | 'added' | 'fast-forward' | 'conflict' | 'deleted'

/** Strictly validate `onConflict`, defaulting `undefined` to `'fail'` and failing closed on unknown values. */
export function normalizeConflictPolicy(raw: unknown): SandboxTransferConflictPolicy {
  if (raw === undefined) return 'fail'
  if (raw === 'fail' || raw === 'overwrite' || raw === 'skip') return raw
  throw new SandboxImportExportError(
    'INVALID_PATH',
    `Invalid onConflict policy "${String(raw)}"; expected "fail", "overwrite", or "skip"`,
  )
}

/** Options for `computeUnifiedDiff`. */
export interface ComputeUnifiedDiffOptions {
  readonly oldLabel?: string | undefined
  readonly newLabel?: string | undefined
  readonly contextLines?: number | undefined
  readonly maxChars?: number | undefined
}

/** Result of `computeUnifiedDiff`. */
export interface UnifiedDiffResult {
  readonly binary: boolean
  readonly diff: string
}

/** Zero-copy Node Buffer view over a Uint8Array slice. */
function asBufferView(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** Compute the lowercase SHA-256 hex digest of raw bytes. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Return true when the first 8 KiB of `bytes` contain a NUL byte or invalid
 * UTF-8 (trimming any incomplete trailing UTF-8 code point at the 8 KiB cut).
 */
export function isBinaryBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, BINARY_SNIFF_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true
  }
  let decodeEnd = limit
  if (bytes.byteLength > BINARY_SNIFF_BYTES && ((bytes[BINARY_SNIFF_BYTES] ?? 0) & 0xc0) === 0x80) {
    // Byte 8192 is a UTF-8 continuation byte; step back before the incomplete code point's starter.
    let walked = 0
    while (decodeEnd > 0 && walked < 3 && ((bytes[decodeEnd - 1] ?? 0) & 0xc0) === 0x80) {
      decodeEnd -= 1
      walked += 1
    }
    if (decodeEnd > 0 && ((bytes[decodeEnd - 1] ?? 0) & 0xc0) === 0xc0) {
      decodeEnd -= 1
    }
  }
  try {
    UTF8_FATAL_DECODER.decode(bytes.subarray(0, decodeEnd))
    return false
  } catch {
    return true
  }
}

function truncateDiffText(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const budget = Math.max(0, maxChars - DIFF_TRUNCATED_SUFFIX.length)
  if (budget === 0) return DIFF_TRUNCATED_SUFFIX.slice(0, maxChars)
  return `${text.slice(0, budget)}${DIFF_TRUNCATED_SUFFIX}`
}

function clipDiffLine(line: string): string {
  if (line.length <= MAX_DIFF_LINE_CHARS) return line
  return `${line.slice(0, MAX_DIFF_LINE_CHARS)}... [line truncated]`
}

function describeBytesSummary(bytes: Uint8Array | null): string {
  if (bytes === null) return 'absent'
  return `${String(bytes.byteLength)} bytes, sha256:${sha256Hex(bytes).slice(0, 8)}`
}

function splitDiffLines(text: string): readonly string[] {
  if (text === '') return []
  const normalized = text.replace(/\r\n/gu, '\n')
  const lines = normalized.split('\n')
  if (lines.at(-1) === '') {
    lines.pop()
  }
  return lines
}

function formatBoundedSlice(prefix: '-' | '+', lines: readonly string[], start: number, count: number): string[] {
  const out: string[] = []
  if (count <= LARGE_DIFF_HEAD_LINES + LARGE_DIFF_TAIL_LINES) {
    for (let i = 0; i < count; i += 1) {
      out.push(`${prefix}${clipDiffLine(lines[start + i] ?? '')}`)
    }
    return out
  }
  for (let i = 0; i < LARGE_DIFF_HEAD_LINES; i += 1) {
    out.push(`${prefix}${clipDiffLine(lines[start + i] ?? '')}`)
  }
  const omitted = count - LARGE_DIFF_HEAD_LINES - LARGE_DIFF_TAIL_LINES
  out.push(`${prefix}... (${String(omitted)} line(s) omitted) ...`)
  for (let i = count - LARGE_DIFF_TAIL_LINES; i < count; i += 1) {
    out.push(`${prefix}${clipDiffLine(lines[start + i] ?? '')}`)
  }
  return out
}

interface DiffOp {
  readonly type: 'equal' | 'delete' | 'insert'
  readonly oldLine: number
  readonly newLine: number
  readonly text: string
}

/**
 * Compute a deterministic, pure-Node, bounded unified diff between `oldBytes`
 * and `newBytes`. Binary files return a safe size + SHA-256 summary with zero
 * raw binary output; inputs over `MAX_DIFF_INPUT_BYTES` or oversized line/DP
 * budgets degrade cleanly to bounded summaries instead of O(N*M) memory blowup.
 */
export function computeUnifiedDiff(
  relPath: string,
  oldBytes: Uint8Array | null,
  newBytes: Uint8Array | null,
  options: ComputeUnifiedDiffOptions = {},
): UnifiedDiffResult {
  const oldLabel = options.oldLabel ?? (oldBytes === null ? '/dev/null' : `a/${relPath}`)
  const newLabel = options.newLabel ?? (newBytes === null ? '/dev/null' : `b/${relPath}`)
  const contextLines = Math.max(0, options.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES)
  const maxChars = options.maxChars ?? DEFAULT_DIFF_MAX_CHARS

  if (oldBytes === null && newBytes === null) {
    return { binary: false, diff: '' }
  }

  const oldBinary = oldBytes !== null && isBinaryBytes(oldBytes)
  const newBinary = newBytes !== null && isBinaryBytes(newBytes)
  const identical = oldBytes !== null
    && newBytes !== null
    && oldBytes.byteLength === newBytes.byteLength
    && Buffer.compare(asBufferView(oldBytes), asBufferView(newBytes)) === 0

  if (oldBinary || newBinary) {
    if (identical) return { binary: true, diff: '' }
    const summary = `Binary files differ (${describeBytesSummary(oldBytes)} -> ${describeBytesSummary(newBytes)})`
    return { binary: true, diff: truncateDiffText(summary, maxChars) }
  }

  if (identical) {
    return { binary: false, diff: '' }
  }

  if (
    (oldBytes !== null && oldBytes.byteLength > MAX_DIFF_INPUT_BYTES)
    || (newBytes !== null && newBytes.byteLength > MAX_DIFF_INPUT_BYTES)
  ) {
    return {
      binary: false,
      diff: truncateDiffText(
        `--- ${oldLabel}\n+++ ${newLabel}\n@@ large text diff omitted (${describeBytesSummary(oldBytes)} -> ${describeBytesSummary(newBytes)}) @@`,
        maxChars,
      ),
    }
  }

  const oldText = oldBytes === null ? '' : asBufferView(oldBytes).toString('utf8')
  const newText = newBytes === null ? '' : asBufferView(newBytes).toString('utf8')
  const oldLines = oldBytes === null ? [] : splitDiffLines(oldText)
  const newLines = newBytes === null ? [] : splitDiffLines(newText)

  if (oldLines.length === 0 && newLines.length === 0) {
    return {
      binary: false,
      diff: truncateDiffText(`--- ${oldLabel}\n+++ ${newLabel}\n@@ -0,0 +0,0 @@`, maxChars),
    }
  }

  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    suffix < oldLines.length - prefix
    && suffix < newLines.length - prefix
    && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1
  }

  const aLen = oldLines.length - prefix - suffix
  const bLen = newLines.length - prefix - suffix

  if (aLen === 0 && bLen === 0) {
    return {
      binary: false,
      diff: truncateDiffText(
        `--- ${oldLabel}\n+++ ${newLabel}\n@@ -1,${String(oldLines.length)} +1,${String(newLines.length)} @@\n\\ Line endings or trailing newline differ`,
        maxChars,
      ),
    }
  }

  if (oldLines.length + newLines.length > MAX_DIFF_TOTAL_LINES || (aLen + 1) * (bLen + 1) > MAX_DIFF_DP_CELLS) {
    const out = [
      `--- ${oldLabel}`,
      `+++ ${newLabel}`,
      `@@ -${String(aLen === 0 ? prefix : prefix + 1)},${String(aLen)} +${String(bLen === 0 ? prefix : prefix + 1)},${String(bLen)} @@ (large diff summary: ${String(oldLines.length)} -> ${String(newLines.length)} lines)`,
      ...formatBoundedSlice('-', oldLines, prefix, aLen),
      ...formatBoundedSlice('+', newLines, prefix, bLen),
    ]
    return { binary: false, diff: truncateDiffText(out.join('\n'), maxChars) }
  }

  const cols = bLen + 1
  const dp = new Int32Array((aLen + 1) * cols)
  for (let i = aLen - 1; i >= 0; i -= 1) {
    const row = i * cols
    const nextRow = (i + 1) * cols
    const oldLine = oldLines[prefix + i]
    for (let j = bLen - 1; j >= 0; j -= 1) {
      if (oldLine === newLines[prefix + j]) {
        dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1
      } else {
        const down = dp[nextRow + j] ?? 0
        const right = dp[row + j + 1] ?? 0
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const ops: DiffOp[] = []
  let oldPos = 0
  let newPos = 0
  for (let k = 0; k < prefix; k += 1) {
    ops.push({ type: 'equal', oldLine: oldPos + 1, newLine: newPos + 1, text: oldLines[k] ?? '' })
    oldPos += 1
    newPos += 1
  }

  let i = 0
  let j = 0
  while (i < aLen && j < bLen) {
    if (oldLines[prefix + i] === newLines[prefix + j]) {
      ops.push({ type: 'equal', oldLine: oldPos + 1, newLine: newPos + 1, text: oldLines[prefix + i] ?? '' })
      oldPos += 1
      newPos += 1
      i += 1
      j += 1
    } else if ((dp[(i + 1) * cols + j] ?? 0) >= (dp[i * cols + j + 1] ?? 0)) {
      ops.push({ type: 'delete', oldLine: oldPos + 1, newLine: newPos, text: oldLines[prefix + i] ?? '' })
      oldPos += 1
      i += 1
    } else {
      ops.push({ type: 'insert', oldLine: oldPos, newLine: newPos + 1, text: newLines[prefix + j] ?? '' })
      newPos += 1
      j += 1
    }
  }
  while (i < aLen) {
    ops.push({ type: 'delete', oldLine: oldPos + 1, newLine: newPos, text: oldLines[prefix + i] ?? '' })
    oldPos += 1
    i += 1
  }
  while (j < bLen) {
    ops.push({ type: 'insert', oldLine: oldPos, newLine: newPos + 1, text: newLines[prefix + j] ?? '' })
    newPos += 1
    j += 1
  }
  for (let k = oldLines.length - suffix; k < oldLines.length; k += 1) {
    ops.push({ type: 'equal', oldLine: oldPos + 1, newLine: newPos + 1, text: oldLines[k] ?? '' })
    oldPos += 1
    newPos += 1
  }

  const ranges: Array<{ start: number, end: number }> = []
  for (let idx = 0; idx < ops.length; idx += 1) {
    if (ops[idx]?.type === 'equal') continue
    const start = Math.max(0, idx - contextLines)
    const end = Math.min(ops.length - 1, idx + contextLines)
    const last = ranges.at(-1)
    if (last !== undefined && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      ranges.push({ start, end })
    }
  }

  const out: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`]
  for (const range of ranges) {
    let oldCount = 0
    let newCount = 0
    let firstOldLine: number | undefined
    let firstNewLine: number | undefined
    const body: string[] = []
    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = ops[idx]!
      if (op.type === 'equal') {
        if (firstOldLine === undefined) firstOldLine = op.oldLine
        if (firstNewLine === undefined) firstNewLine = op.newLine
        oldCount += 1
        newCount += 1
        body.push(` ${clipDiffLine(op.text)}`)
      } else if (op.type === 'delete') {
        if (firstOldLine === undefined) firstOldLine = op.oldLine
        oldCount += 1
        body.push(`-${clipDiffLine(op.text)}`)
      } else {
        if (firstNewLine === undefined) firstNewLine = op.newLine
        newCount += 1
        body.push(`+${clipDiffLine(op.text)}`)
      }
    }
    const firstOp = ops[range.start]!
    const oldStart = oldCount === 0 ? firstOp.oldLine : firstOldLine!
    const newStart = newCount === 0 ? firstOp.newLine : firstNewLine!
    out.push(`@@ -${String(oldStart)},${String(oldCount)} +${String(newStart)},${String(newCount)} @@`)
    out.push(...body)
  }

  return { binary: false, diff: truncateDiffText(out.join('\n'), maxChars) }
}

/** Classify a file transfer using 3-way hashes (source, destination, and `host-base`). */
export function classifyTransferFile(hashes: {
  readonly sourceHash: string | null
  readonly destHash: string | null
  readonly baseHash: string | null
}): TransferFileClassification {
  const { sourceHash, destHash, baseHash } = hashes
  if (sourceHash === destHash) return 'unchanged'
  if (sourceHash === null) {
    if (baseHash !== null && destHash === baseHash) return 'deleted'
    return 'conflict'
  }
  if (destHash === null) return 'added'
  if (baseHash !== null && destHash === baseHash) return 'fast-forward'
  return 'conflict'
}

/** Join non-empty per-file diffs into one combined patch capped at `maxTotalChars`. */
export function formatCombinedPatch(
  entries: readonly { readonly path: string, readonly diff?: string | undefined }[],
  maxTotalChars: number = DEFAULT_COMBINED_PATCH_MAX_CHARS,
): string {
  if (maxTotalChars <= 0) return ''
  const blocks: string[] = []
  let joinedLen = 0
  for (const entry of entries) {
    const raw = entry.diff?.trimEnd()
    if (raw === undefined || raw === '') continue
    const block = raw.startsWith('--- ') ? raw : `--- a/${entry.path}\n+++ b/${entry.path}\n${raw}`
    const nextLen = joinedLen + (blocks.length > 0 ? 1 : 0) + block.length
    blocks.push(block)
    joinedLen = nextLen
    if (joinedLen > maxTotalChars) break
  }
  if (blocks.length === 0) return ''
  return truncateDiffText(blocks.join('\n'), maxTotalChars)
}

/** Effective unified-diff computation mode for Host <-> Sandbox transfers. */
export type SandboxTransferDiffMode = 'all' | 'conflicts' | 'none'

/**
 * Resolve `includeDiff` into an explicit diff computation mode:
 * - `true`: compute bounded unified diffs for all changed files
 * - `false`: skip unified diff computation completely
 * - `undefined` (default): compute unified diffs only for `conflict` files
 */
export function resolveTransferDiffMode(includeDiff: boolean | undefined): SandboxTransferDiffMode {
  if (includeDiff === true) return 'all'
  if (includeDiff === false) return 'none'
  return 'conflicts'
}

/** Return true when a file with `disposition` should include a unified diff under `mode`. */
export function shouldComputeTransferDiff(
  mode: SandboxTransferDiffMode,
  disposition: SandboxTransferDisposition,
): boolean {
  if (mode === 'none') return false
  if (mode === 'all') return true
  return disposition === 'conflict'
}

function stripDiffHeaderLabelPrefix(rawLabel: string, cleanTargetDir: string | undefined): readonly string[] {
  const trimmed = rawLabel.split('\t')[0]?.trim() ?? ''
  if (trimmed === '' || trimmed === '/dev/null') return []
  const stripped = trimmed
    .replace(/^(?:a|b|host|sandbox(?::[^/]+)?)\//u, '')
    .replace(/^\/+/u, '')
  if (stripped === '') return []
  if (cleanTargetDir !== undefined && stripped.startsWith(`${cleanTargetDir}/`)) {
    return [stripped, stripped.slice(cleanTargetDir.length + 1)]
  }
  return [stripped]
}

/**
 * Filter a combined unified diff patch, dropping file blocks whose normalized
 * path belongs to `excludedPaths` (optionally accounting for `targetDir`).
 */
export function filterUnifiedPatchExcludingPaths(
  patch: string,
  excludedPaths: ReadonlySet<string>,
  targetDir?: string | null,
): string {
  if (patch === '' || excludedPaths.size === 0) return patch
  const cleanTargetDir = targetDir === undefined || targetDir === null
    ? undefined
    : normalizeTargetDir(targetDir)
  const lines = patch.split('\n')
  const keptBlocks: string[] = []
  let blockStart = -1
  let blockExcluded = false

  const flushBlock = (endIdx: number): void => {
    if (blockStart < 0 || blockExcluded) return
    const slice = lines.slice(blockStart, endIdx).join('\n').trimEnd()
    if (slice !== '') {
      keptBlocks.push(slice)
    }
  }

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx]!
    const next = lines[idx + 1]
    const third = lines[idx + 2]
    const isHeader = line.startsWith('--- ')
      && next !== undefined
      && next.startsWith('+++ ')
      && (idx === 0 || third === undefined || third.startsWith('@@ ') || third.startsWith('Binary files '))
    if (isHeader) {
      flushBlock(idx)
      blockStart = idx
      const candidates = [
        ...stripDiffHeaderLabelPrefix(line.slice(4), cleanTargetDir),
        ...stripDiffHeaderLabelPrefix(next.slice(4), cleanTargetDir),
      ]
      blockExcluded = candidates.some(candidate => excludedPaths.has(candidate))
      idx += 1
    } else if (blockStart < 0 && line.trim() !== '') {
      blockStart = idx
      blockExcluded = false
    }
  }
  flushBlock(lines.length)
  return keptBlocks.join('\n')
}

function normalizePosixRelPath(raw: string): string {
  return raw.replace(/\\/gu, '/').replace(/^\/+/u, '')
}

/** Return true when a relative path matches the hard non-overridable secret blacklist. */
export function isHardSecretPath(relPath: string): boolean {
  const normalized = normalizePosixRelPath(relPath)
  const segments = normalized.split('/').filter(Boolean)
  const base = (segments.at(-1) ?? '').toLowerCase()
  if (base === '') return false
  if (base === '.env') return true
  if (base.startsWith('.env.') && base !== '.env.example' && base !== '.env.sample') return true
  if (base.endsWith('.pem') || base.endsWith('.key')) return true
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519')) return true
  if (base === '.credentials.yaml') return true
  return false
}

/** Return true when a relative path targets or resides inside a `.mayfly` workspace metadata directory. */
export function isWorkspaceMetadataPath(relPath: string): boolean {
  const normalized = normalizePosixRelPath(relPath)
  const segments = normalized.split('/').filter(Boolean)
  return segments.some(seg => seg.toLowerCase() === '.mayfly')
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/gu, '\\$&')
    .replace(/\*\*/gu, '::DOUBLE_STAR::')
    .replace(/\*/gu, '[^/]*')
    .replace(/\?/gu, '[^/]')
    .replace(/::DOUBLE_STAR::/gu, '.*')
  return new RegExp(`^${escaped}$`, 'u')
}

function matchesExcludePattern(relPath: string, rawPattern: string): boolean {
  const normalized = normalizePosixRelPath(relPath)
  const pattern = normalizePosixRelPath(rawPattern.trim())
  if (pattern === '') return false
  if (pattern.endsWith('/')) {
    const dir = pattern.slice(0, -1)
    return normalized === dir
      || normalized.startsWith(`${dir}/`)
      || normalized.includes(`/${dir}/`)
      || normalized.endsWith(`/${dir}`)
  }
  const regex = globToRegExp(pattern)
  if (regex.test(normalized)) return true
  if (!pattern.includes('/')) {
    const base = normalized.split('/').at(-1) ?? ''
    if (regex.test(base)) return true
  }
  return false
}

/** Determine whether a workspace-relative path must be excluded from sandbox upload. */
export function shouldExcludeImportPath(
  relPath: string,
  extraExcludes: readonly string[] = [],
): boolean {
  if (isWorkspaceMetadataPath(relPath)) return true
  if (isHardSecretPath(relPath)) return true
  for (const pattern of DEFAULT_IMPORT_EXCLUDES) {
    if (matchesExcludePattern(relPath, pattern)) return true
  }
  for (const pattern of extraExcludes) {
    if (matchesExcludePattern(relPath, pattern)) return true
  }
  return false
}

/**
 * Determine whether a workspace-relative path must be excluded during branch export.
 * Always excludes `.mayfly/` workspace metadata; when `includeIgnored` is false,
 * also excludes `.git/`, dependency directories, and build outputs.
 */
export function shouldExcludeExportPath(
  relPath: string,
  includeIgnored: boolean = false,
): boolean {
  if (isWorkspaceMetadataPath(relPath)) return true
  if (includeIgnored) return false
  for (const pattern of DEFAULT_EXPORT_EXCLUDES) {
    if (matchesExcludePattern(relPath, pattern)) return true
  }
  return false
}

/** Validate a relative path to ensure it cannot traverse or escape `hostRoot`. */
export function assertSafeRelativePath(relPath: string): string {
  if (relPath === '' || relPath.includes('\0')) {
    throw new SandboxImportExportError('INVALID_PATH', `Invalid relative path "${relPath}"`)
  }
  if (relPath.startsWith('/') || relPath.startsWith('\\') || /^[A-Za-z]:/u.test(relPath)) {
    throw new SandboxImportExportError('PATH_TRAVERSAL', `Absolute path is forbidden: "${relPath}"`)
  }
  const posixRel = relPath.replace(/\\/gu, '/')
  const parts = posixRel.split('/')
  const clean: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      throw new SandboxImportExportError('PATH_TRAVERSAL', `Path traversal is forbidden: "${relPath}"`)
    }
    clean.push(part)
  }
  if (clean.length === 0) {
    throw new SandboxImportExportError('INVALID_PATH', `Empty normalized path for "${relPath}"`)
  }
  return clean.join('/')
}

/** Validate an optional relative subdirectory inside `hostRoot` and reject `.mayfly/`. */
export function normalizeTargetDir(targetDir: string | undefined): string | undefined {
  if (targetDir === undefined) return undefined
  const trimmed = targetDir.trim()
  if (trimmed === '' || /^\.(?:[/\\]+\.)*[/\\]*$/u.test(trimmed)) return undefined
  const clean = assertSafeRelativePath(trimmed)
  if (isWorkspaceMetadataPath(clean)) {
    throw new SandboxImportExportError('INVALID_PATH', `Refusing to target workspace metadata path "${clean}"`)
  }
  return clean
}

async function assertNoSymlinkEscape(canonicalRoot: string, relPath: string): Promise<string> {
  const segments = relPath.split('/')
  let current = canonicalRoot
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string
    current = path.join(current, seg)
    try {
      const st = await lstat(current)
      if (st.isSymbolicLink()) {
        throw new SandboxImportExportError(
          'SYMLINK_ESCAPE',
          `Refusing to access path through symbolic link "${relPath}"`,
        )
      }
    } catch (err) {
      if (err instanceof SandboxImportExportError) throw err
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break
      }
      throw err
    }
  }
  const target = path.resolve(canonicalRoot, relPath)
  if (target !== canonicalRoot && !target.startsWith(`${canonicalRoot}${path.sep}`)) {
    throw new SandboxImportExportError('PATH_TRAVERSAL', `Resolved target escaped hostRoot: "${relPath}"`)
  }
  return target
}

/**
 * Safely read regular-file bytes inside `hostRoot`, enforcing relative path
 * confinement and rejecting symbolic links on every path segment. Returns
 * `null` when the target does not exist or is not a regular file.
 */
export async function readHostFileBytesSafe(
  hostRoot: string,
  relPath: string,
  precomputedCanonicalRoot?: string,
): Promise<Uint8Array | null> {
  const cleanRel = assertSafeRelativePath(relPath)
  const canonicalRoot = precomputedCanonicalRoot ?? await realpath(hostRoot)
  const absPath = await assertNoSymlinkEscape(canonicalRoot, cleanRel)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
  if (!st.isFile()) return null
  const buf = await readFile(absPath)
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

/** Stream-hash a regular file inside `hostRoot` with O(1) RAM and symlink guards. */
export async function sha256FileSafe(
  hostRoot: string,
  relPath: string,
  precomputedCanonicalRoot?: string,
): Promise<{ readonly hash: string, readonly size: number } | null> {
  const cleanRel = assertSafeRelativePath(relPath)
  const canonicalRoot = precomputedCanonicalRoot ?? await realpath(hostRoot)
  const absPath = await assertNoSymlinkEscape(canonicalRoot, cleanRel)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
  if (!st.isFile()) return null
  const hash = await new Promise<string>((resolve, reject) => {
    const hasher = createHash('sha256')
    const stream = createReadStream(absPath)
    stream.on('data', chunk => { hasher.update(chunk) })
    stream.on('end', () => resolve(hasher.digest('hex')))
    stream.on('error', reject)
  })
  return { hash, size: st.size }
}

/** Bounded diff-safe host file read: never loads files larger than `maxBytes` into RAM. */
export interface BoundedHostDiffFile {
  readonly bytes: Uint8Array | null
  readonly size: number
  readonly binary: boolean
  readonly tooLarge: boolean
}

/**
 * Safely read a Host file for bounded diff generation. Files larger than
 * `maxBytes` only sniff their first 8 KiB for binary detection and return
 * `{ bytes: null, tooLarge: true }`.
 */
export async function readHostFileForDiffSafe(
  hostRoot: string,
  relPath: string,
  precomputedCanonicalRoot?: string,
  maxBytes: number = MAX_DIFF_INPUT_BYTES,
): Promise<BoundedHostDiffFile | null> {
  const cleanRel = assertSafeRelativePath(relPath)
  const canonicalRoot = precomputedCanonicalRoot ?? await realpath(hostRoot)
  const absPath = await assertNoSymlinkEscape(canonicalRoot, cleanRel)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return null
    throw err
  }
  if (!st.isFile()) return null
  if (st.size > maxBytes) {
    const sniffLen = Math.min(st.size, BINARY_SNIFF_BYTES + 4)
    const fh = await open(absPath, 'r')
    try {
      const sample = new Uint8Array(sniffLen)
      const { bytesRead } = await fh.read(sample, 0, sniffLen, 0)
      return {
        bytes: null,
        size: st.size,
        binary: isBinaryBytes(sample.subarray(0, bytesRead)),
        tooLarge: true,
      }
    } finally {
      await fh.close()
    }
  }
  const buf = await readFile(absPath)
  const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
  return {
    bytes,
    size: bytes.byteLength,
    binary: isBinaryBytes(bytes),
    tooLarge: false,
  }
}

/**
 * Collect workspace files for sandbox import in either `workspace` mode (walking
 * `hostRoot` with default + extra exclusions while counting skipped secrets) or
 * `paths` mode (explicit relative files/directories validated strictly without
 * applying `DEFAULT_IMPORT_EXCLUDES`).
 */
export async function collectImportSelection(
  hostRoot: string,
  options: CollectImportSelectionOptions = {},
): Promise<CollectImportSelectionResult> {
  const { paths, extraExcludes = [], signal } = options
  signal?.throwIfAborted()
  const canonicalRoot = await realpath(hostRoot)

  if (paths === undefined) {
    const collected: string[] = []
    let excludedSecretsCount = 0

    const walk = async (dirAbs: string, relPrefix: string): Promise<void> => {
      signal?.throwIfAborted()
      const entries = await readdir(dirAbs, { withFileTypes: true })
      entries.sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        signal?.throwIfAborted()
        const rel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`
        if (entry.isSymbolicLink()) {
          // Never follow symlinks that could escape hostRoot.
          continue
        }
        if (entry.isDirectory()) {
          if (shouldExcludeImportPath(rel, extraExcludes)) continue
          await walk(path.join(dirAbs, entry.name), rel)
        } else if (entry.isFile()) {
          if (isHardSecretPath(rel)) {
            excludedSecretsCount += 1
            continue
          }
          if (shouldExcludeImportPath(rel, extraExcludes)) continue
          collected.push(rel)
        }
      }
    }

    await walk(canonicalRoot, '')
    collected.sort((a, b) => a.localeCompare(b))
    return { files: collected, excludedSecretsCount }
  }

  if (paths.length === 0) {
    throw new SandboxImportExportError(
      'INVALID_PATH',
      'Import paths array must contain at least one relative path; omit paths for full workspace import',
    )
  }

  const collected = new Set<string>()

  const walkTargetDir = async (dirAbs: string, dirRel: string): Promise<void> => {
    signal?.throwIfAborted()
    const entries = await readdir(dirAbs, { withFileTypes: true })
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      signal?.throwIfAborted()
      const entryRel = `${dirRel}/${entry.name}`
      if (isWorkspaceMetadataPath(entryRel)) continue
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        await walkTargetDir(path.join(dirAbs, entry.name), entryRel)
      } else if (entry.isFile()) {
        if (isHardSecretPath(entryRel)) {
          throw new SandboxImportExportError(
            'SECRET_BLOCKED',
            `Refusing to import secret file "${entryRel}" inside targeted directory`,
          )
        }
        collected.add(entryRel)
      }
    }
  }

  for (const rawPath of paths) {
    signal?.throwIfAborted()
    const rel = assertSafeRelativePath(rawPath)
    if (isWorkspaceMetadataPath(rel)) {
      throw new SandboxImportExportError('INVALID_PATH', `Refusing to import workspace metadata path "${rel}"`)
    }
    const absTarget = await assertNoSymlinkEscape(canonicalRoot, rel)
    if (isHardSecretPath(rel)) {
      throw new SandboxImportExportError('SECRET_BLOCKED', `Refusing to import secret path "${rel}"`)
    }
    let st
    try {
      st = await lstat(absTarget)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new SandboxImportExportError('PATH_NOT_FOUND', `Import path does not exist: "${rel}"`, { cause: err })
      }
      throw err
    }
    if (st.isDirectory()) {
      await walkTargetDir(absTarget, rel)
    } else if (st.isFile()) {
      collected.add(rel)
    }
  }

  const files = [...collected].sort((a, b) => a.localeCompare(b))
  return { files, excludedSecretsCount: 0 }
}

/** Recursively collect workspace files safe for upload, excluding secrets and ignored artifacts. */
export async function collectImportFiles(
  hostRoot: string,
  extraExcludes: readonly string[] = [],
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const { files } = await collectImportSelection(hostRoot, { extraExcludes, signal })
  return files
}

function writeOctal(target: Uint8Array, offset: number, length: number, value: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8)
  const padded = octal.padStart(length - 1, '0').slice(-(length - 1))
  for (let i = 0; i < padded.length; i += 1) {
    target[offset + i] = padded.charCodeAt(i)
  }
  target[offset + length - 1] = 0
}

function buildTarHeader(nameBytes: Uint8Array, size: number, mode: number, mtimeSec: number, typeFlag: string): Uint8Array {
  const header = new Uint8Array(512)
  header.set(nameBytes.subarray(0, 100), 0)
  writeOctal(header, 100, 8, mode & 0o777)
  writeOctal(header, 108, 8, 0)
  writeOctal(header, 116, 8, 0)
  writeOctal(header, 124, 12, size)
  writeOctal(header, 136, 12, mtimeSec)
  for (let i = 148; i < 156; i += 1) header[i] = 0x20
  header[156] = typeFlag.charCodeAt(0)
  const magic = Buffer.from('ustar\0', 'ascii')
  header.set(magic, 257)
  header[263] = 0x30
  header[264] = 0x30
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0
  const checksum = sum.toString(8).padStart(6, '0')
  for (let i = 0; i < 6; i += 1) header[148 + i] = checksum.charCodeAt(i)
  header[154] = 0
  header[155] = 0x20
  return header
}

function buildPaxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`
  const bodyBytes = Buffer.byteLength(body, 'utf8')
  let totalLen = bodyBytes + String(bodyBytes).length
  while (Buffer.byteLength(`${String(totalLen)}${body}`, 'utf8') !== totalLen) {
    totalLen = Buffer.byteLength(`${String(totalLen)}${body}`, 'utf8')
  }
  return Buffer.from(`${String(totalLen)}${body}`, 'utf8')
}

function padTo512(data: Uint8Array): Uint8Array {
  const remainder = data.byteLength % 512
  if (remainder === 0) return data
  const padded = new Uint8Array(data.byteLength + (512 - remainder))
  padded.set(data)
  return padded
}

function readNullTermUtf8(buf: Uint8Array, start: number, len: number): string {
  let end = start
  const limit = start + len
  while (end < limit && buf[end] !== 0) {
    end += 1
  }
  return Buffer.from(buf.subarray(start, end)).toString('utf8')
}

function parseTarOctal(buf: Uint8Array, start: number, len: number): number {
  const first = buf[start] ?? 0
  if ((first & 0x80) !== 0) {
    // GNU base-256 unsigned integer encoding
    let val = first & 0x7f
    for (let i = 1; i < len; i += 1) {
      val = val * 256 + (buf[start + i] ?? 0)
    }
    return val
  }
  const raw = readNullTermUtf8(buf, start, len).trim()
  if (raw === '') return 0
  const parsed = Number.parseInt(raw, 8)
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new SandboxImportExportError('IMPORT_FAILED', `Invalid tar octal header field "${raw}"`)
  }
  return parsed
}

function verifyTarChecksum(header: Uint8Array): void {
  const expected = parseTarOctal(header, 148, 8)
  let unsignedSum = 0
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += i >= 148 && i < 156 ? 0x20 : (header[i] ?? 0)
  }
  if (expected !== unsignedSum) {
    throw new SandboxImportExportError('IMPORT_FAILED', 'Invalid tar header checksum')
  }
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const paxBuf = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  const out: Record<string, string> = {}
  let pos = 0
  while (pos < paxBuf.byteLength) {
    const spaceIdx = paxBuf.indexOf(0x20, pos)
    if (spaceIdx === -1) break
    const lenStr = paxBuf.subarray(pos, spaceIdx).toString('ascii')
    const len = Number.parseInt(lenStr, 10)
    if (!Number.isFinite(len) || len <= 0 || pos + len > paxBuf.byteLength) break
    const record = paxBuf.subarray(spaceIdx + 1, pos + len).toString('utf8').replace(/\n$/u, '')
    const eqIdx = record.indexOf('=')
    if (eqIdx !== -1) {
      out[record.slice(0, eqIdx)] = record.slice(eqIdx + 1)
    }
    pos += len
  }
  return out
}

function isAllZeroBlock(block: Uint8Array): boolean {
  for (let i = 0; i < block.byteLength; i += 1) {
    if (block[i] !== 0) return false
  }
  return true
}

/**
 * Pure-Node `.tar.gz` reader supporting POSIX USTAR (`prefix` + `name`), PAX
 * extended `path` headers (`'x'` / `'g'`), and GNU long-name headers (`'L'`).
 * Extracts regular files (`'0'` / `'\0'`) with POSIX mode bits, ignores
 * directories (`'5'`), and rejects symlinks, hardlinks, devices, and traversal.
 */
export async function extractTarGzEntries(archive: Uint8Array): Promise<readonly ExtractedTarEntry[]> {
  const tarBuf = await gunzipAsync(archive)
  const entries: ExtractedTarEntry[] = []
  let globalPax: Record<string, string> = {}
  let nextPax: Record<string, string> = {}
  let nextGnuLongName: string | undefined
  let offset = 0

  while (offset + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + 512)
    offset += 512
    if (isAllZeroBlock(header)) break

    verifyTarChecksum(header)

    const rawName = readNullTermUtf8(header, 0, 100)
    const mode = parseTarOctal(header, 100, 8) & 0o777
    const headerSize = parseTarOctal(header, 124, 12)
    const typeByte = header[156] ?? 0
    const typeFlag = typeByte === 0 ? '\0' : String.fromCharCode(typeByte)
    const magic = readNullTermUtf8(header, 257, 6)
    const prefix = magic.startsWith('ustar') ? readNullTermUtf8(header, 345, 155) : ''

    const isMetadataHeader = typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L'
    const paxSizeRaw = isMetadataHeader ? undefined : (nextPax['size'] ?? globalPax['size'])
    const paxSize = paxSizeRaw === undefined ? undefined : Number.parseInt(paxSizeRaw, 10)
    const size = paxSize !== undefined && Number.isFinite(paxSize) && paxSize >= 0 ? paxSize : headerSize

    if (offset + size > tarBuf.byteLength) {
      throw new SandboxImportExportError('IMPORT_FAILED', 'Truncated tar archive entry')
    }
    const payload = tarBuf.subarray(offset, offset + size)
    offset += Math.ceil(size / 512) * 512

    if (typeFlag === 'x') {
      nextPax = { ...nextPax, ...parsePaxRecords(payload) }
      continue
    }
    if (typeFlag === 'g') {
      globalPax = { ...globalPax, ...parsePaxRecords(payload) }
      continue
    }
    if (typeFlag === 'L') {
      nextGnuLongName = Buffer.from(payload).toString('utf8').replace(/\0+$/u, '')
      continue
    }

    const baseJoined = prefix !== '' ? `${prefix}/${rawName}` : rawName
    const rawPath = nextPax['path'] ?? nextGnuLongName ?? globalPax['path'] ?? baseJoined
    nextPax = {}
    nextGnuLongName = undefined

    if (typeFlag === '5') {
      const trimmed = rawPath.replace(/\/+$/u, '')
      if (trimmed !== '' && trimmed !== '.' && trimmed !== './') {
        assertSafeRelativePath(trimmed)
      }
      continue
    }

    if (typeFlag === '1' || typeFlag === '2') {
      throw new SandboxImportExportError(
        'SYMLINK_ESCAPE',
        `Refusing symbolic/hard link entry "${rawPath}" inside archive`,
      )
    }

    if (typeFlag !== '0' && typeFlag !== '\0') {
      throw new SandboxImportExportError(
        'INVALID_PATH',
        `Unsupported tar archive entry type "${typeFlag}" for "${rawPath}"`,
      )
    }

    const rel = assertSafeRelativePath(rawPath)
    entries.push({
      path: rel,
      content: new Uint8Array(payload),
      mode,
    })
  }

  return entries
}

/** Build a pure-Node POSIX USTAR/PAX `.tar.gz` archive for the given workspace files. */
export async function createImportTarGz(
  hostRoot: string,
  files: readonly string[],
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted()
  const canonicalRoot = await realpath(hostRoot)
  const chunks: Uint8Array[] = []

  for (const rawFile of files) {
    signal?.throwIfAborted()
    const rel = assertSafeRelativePath(rawFile)
    if (isWorkspaceMetadataPath(rel)) {
      throw new SandboxImportExportError('INVALID_PATH', `Refusing to archive workspace metadata path "${rel}"`)
    }
    if (isHardSecretPath(rel)) {
      throw new SandboxImportExportError('SECRET_BLOCKED', `Refusing to archive secret path "${rel}"`)
    }
    const absPath = await assertNoSymlinkEscape(canonicalRoot, rel)
    const st = await lstat(absPath)
    const data = await readFile(absPath)
    const nameBytes = Buffer.from(rel, 'utf8')
    const mtimeSec = Math.floor(st.mtimeMs / 1000)

    if (nameBytes.byteLength > 100) {
      const paxData = buildPaxRecord('path', rel)
      const paxName = Buffer.from(`PaxHeaders/${path.posix.basename(rel)}`.slice(0, 99), 'utf8')
      chunks.push(buildTarHeader(paxName, paxData.byteLength, 0o644, mtimeSec, 'x'))
      chunks.push(padTo512(paxData))
    }

    chunks.push(buildTarHeader(nameBytes, data.byteLength, st.mode, mtimeSec, '0'))
    if (data.byteLength > 0) {
      chunks.push(padTo512(data))
    }
  }

  // Two 512-byte zero blocks terminate a POSIX tar archive.
  chunks.push(new Uint8Array(1024))
  const tarBuffer = Buffer.concat(chunks)
  const gzBuffer = await gzipAsync(tarBuffer)
  return new Uint8Array(gzBuffer.buffer, gzBuffer.byteOffset, gzBuffer.byteLength)
}

/** Collect, pack, upload, and extract a workspace archive into a sandbox `seedDir`. */
export async function importWorkspaceToSandbox(
  hostRoot: string,
  options: ImportWorkspaceToSandboxOptions,
): Promise<ImportWorkspaceToSandboxResult> {
  const { signal } = options
  signal?.throwIfAborted()
  const mode: 'workspace' | 'paths' = options.paths !== undefined ? 'paths' : 'workspace'
  const cleanTargetDir = normalizeTargetDir(options.targetDir)
  const selection = await collectImportSelection(hostRoot, {
    paths: options.paths,
    extraExcludes: options.extraExcludes,
    signal,
  })
  const archive = await createImportTarGz(hostRoot, selection.files, signal)

  if (options.dryRun) {
    return {
      fileCount: selection.files.length,
      archiveBytes: archive.byteLength,
      seedDir: options.seedDir,
      files: selection.files,
      excludedSecretsCount: selection.excludedSecretsCount,
      mode,
      targetDir: cleanTargetDir ?? null,
    }
  }

  const remoteArchivePath = options.remoteArchivePath ?? '/tmp/mayfly-workspace-seed.tar.gz'
  await options.uploadBytes(remoteArchivePath, archive, signal)

  const extractResult = await options.exec({
    command: 'rm -rf "$MAYFLY_SEED_DIR" && mkdir -p "$MAYFLY_SEED_DIR" && tar -xzf "$MAYFLY_ARCHIVE_PATH" -C "$MAYFLY_SEED_DIR" && rm -f "$MAYFLY_ARCHIVE_PATH"',
    env: {
      MAYFLY_SEED_DIR: options.seedDir,
      MAYFLY_ARCHIVE_PATH: remoteArchivePath,
    },
    ...(signal === undefined ? {} : { signal }),
  })
  if (extractResult.aborted) {
    throw new SandboxImportExportError('ABORTED', 'Workspace archive extraction aborted')
  }
  if (extractResult.timedOut || extractResult.exitCode !== 0) {
    throw new SandboxImportExportError(
      'IMPORT_FAILED',
      `Failed to extract workspace archive into ${options.seedDir}: ${extractResult.stderr.trim() || `exit ${String(extractResult.exitCode)}`}`,
    )
  }

  return {
    fileCount: selection.files.length,
    archiveBytes: archive.byteLength,
    seedDir: options.seedDir,
    files: selection.files,
    excludedSecretsCount: selection.excludedSecretsCount,
    mode,
    targetDir: cleanTargetDir ?? null,
  }
}

/** Check whether a local host directory has uncommitted Git changes. */
export async function defaultCheckLocalGitDirty(hostRoot: string, signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted()
  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
      cwd: hostRoot,
      encoding: 'utf8',
      signal,
    })
    return stdout.trim() !== ''
  } catch (err) {
    if (signal?.aborted) {
      throw new SandboxImportExportError('ABORTED', 'Git status check aborted', { cause: err })
    }
    return false
  }
}

async function pathExistsOnHost(absPath: string): Promise<boolean> {
  try {
    await lstat(absPath)
    return true
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') return false
    throw err
  }
}

/** Build a readonly export preview snapshot, including local Git dirty status and overwrite count. */
export async function previewExportFromSandbox(
  hostRoot: string,
  remoteFiles: readonly SandboxExportFileDiff[],
  remotePatch: string,
  options: PreviewExportOptions = {},
): Promise<SandboxExportPreview> {
  options.signal?.throwIfAborted()
  const canonicalRoot = await realpath(hostRoot)
  const mode = options.mode ?? 'branch'
  const cleanTargetDir = normalizeTargetDir(options.targetDir)
  if (cleanTargetDir !== undefined) {
    await assertNoSymlinkEscape(canonicalRoot, cleanTargetDir)
  }

  const files: SandboxExportFileDiff[] = []
  const conflicts: string[] = []
  let hasDisposition = false
  let overwriteCount = 0

  for (const file of remoteFiles) {
    options.signal?.throwIfAborted()
    const rel = assertSafeRelativePath(file.path)
    if (mode === 'branch') {
      if (shouldExcludeExportPath(rel, options.includeIgnored === true)) continue
    } else if (isWorkspaceMetadataPath(rel)) {
      continue
    }

    if (file.status !== 'deleted') {
      const targetRel = cleanTargetDir === undefined ? rel : `${cleanTargetDir}/${rel}`
      if (await pathExistsOnHost(path.resolve(canonicalRoot, targetRel))) {
        overwriteCount += 1
      }
    }

    if (file.disposition !== undefined) {
      hasDisposition = true
      if (file.disposition === 'conflict') {
        conflicts.push(rel)
      }
    }

    files.push({
      path: rel,
      status: file.status,
      ...(file.disposition === undefined ? {} : { disposition: file.disposition }),
      ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }),
      ...(file.binary === undefined ? {} : { binary: file.binary }),
    })
  }

  const checkDirty = options.gitStatusRunner ?? defaultCheckLocalGitDirty
  const localDirty = await checkDirty(hostRoot, options.signal)
  const includeConflictSummary = hasDisposition || options.unchangedCount !== undefined
  return {
    hostRoot,
    localDirty,
    files,
    patch: remotePatch,
    mode,
    ...(options.branch === undefined ? {} : { branch: options.branch }),
    targetDir: cleanTargetDir ?? null,
    overwriteCount,
    ...(includeConflictSummary
      ? {
        unchangedCount: options.unchangedCount ?? 0,
        conflictCount: conflicts.length,
        conflicts,
      }
      : {}),
  }
}

/**
 * Apply an explicit human-approved batch of sandbox changes to the local Host
 * directory using atomic sibling-temp renames and strict traversal/symlink guards.
 */
export async function applyExportToHost(
  hostRoot: string,
  changes: readonly SandboxExportChange[],
  options: ApplyExportOptions = {},
): Promise<ApplyExportResult> {
  options.signal?.throwIfAborted()
  const canonicalRoot = await realpath(hostRoot)
  const cleanTargetDir = normalizeTargetDir(options.targetDir)
  const onConflict = normalizeConflictPolicy(options.onConflict)

  // Pre-validate every change (paths, symlinks, conflicts) before dirty check or mutating disk.
  const validated: Array<{ readonly change: SandboxExportChange, readonly rel: string, readonly target: string }> = []
  const skipped: string[] = []
  const conflicts: string[] = []
  for (const change of changes) {
    options.signal?.throwIfAborted()
    const rawRel = assertSafeRelativePath(change.path)
    if (isWorkspaceMetadataPath(rawRel)) {
      skipped.push(rawRel)
      continue
    }
    const destRel = cleanTargetDir === undefined ? rawRel : `${cleanTargetDir}/${rawRel}`
    const target = await assertNoSymlinkEscape(canonicalRoot, destRel)
    if (change.disposition === 'conflict') {
      if (onConflict === 'overwrite') {
        validated.push({ change, rel: destRel, target })
      } else if (onConflict === 'skip') {
        skipped.push(rawRel)
      } else {
        conflicts.push(rawRel)
      }
      continue
    }
    validated.push({ change, rel: destRel, target })
  }

  if (conflicts.length > 0) {
    const shown = conflicts.slice(0, 12).join(', ')
    const more = conflicts.length > 12 ? ` (+${String(conflicts.length - 12)} more)` : ''
    throw new SandboxImportExportError(
      'TRANSFER_CONFLICT',
      `Export blocked by ${String(conflicts.length)} conflicting file(s) modified on both Host and Sandbox: ${shown}${more}`,
    )
  }

  if (validated.length === 0) {
    return { applied: [], deleted: [], skipped }
  }

  if (!options.skipDirtyCheck && !options.allowDirty) {
    const checkDirty = options.gitStatusRunner ?? defaultCheckLocalGitDirty
    const dirty = await checkDirty(canonicalRoot, options.signal)
    if (dirty) {
      throw new SandboxImportExportError(
        'LOCAL_DIRTY',
        'Local workspace has uncommitted changes; commit/stash first or pass allowDirty: true',
      )
    }
  }

  if (options.dryRun) {
    return {
      applied: validated.filter(v => v.change.status !== 'deleted').map(v => v.rel),
      deleted: validated.filter(v => v.change.status === 'deleted').map(v => v.rel),
      skipped,
    }
  }

  const applied: string[] = []
  const deleted: string[] = []

  for (const { change, rel, target } of validated) {
    options.signal?.throwIfAborted()
    if (change.status === 'deleted') {
      try {
        await unlink(target)
        deleted.push(rel)
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          skipped.push(rel)
        } else {
          throw err
        }
      }
      continue
    }

    const parentDir = path.dirname(target)
    await mkdir(parentDir, { recursive: true })
    const parentReal = await realpath(parentDir)
    if (parentReal !== canonicalRoot && !parentReal.startsWith(`${canonicalRoot}${path.sep}`)) {
      throw new SandboxImportExportError('SYMLINK_ESCAPE', `Parent directory escaped hostRoot: "${rel}"`)
    }

    const bytes = typeof change.content === 'string'
      ? Buffer.from(change.content, 'utf8')
      : Buffer.from(change.content)
    const tmpPath = path.join(parentDir, `.mayfly-export-${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`)
    const fileMode = change.mode === undefined ? undefined : (change.mode & 0o777)
    try {
      await writeFile(tmpPath, bytes, fileMode === undefined || fileMode === 0 ? undefined : { mode: fileMode })
      if (fileMode !== undefined && fileMode !== 0) {
        await chmod(tmpPath, fileMode)
      }
      await rename(tmpPath, target)
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined)
      throw err
    }
    applied.push(rel)
  }

  return { applied, deleted, skipped }
}
