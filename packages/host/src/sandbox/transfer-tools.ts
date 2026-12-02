/**
 * Agent-layer `sandbox_import` and `sandbox_export` tools (Main Agent only) and
 * their Harness `tools/pre-execute` approval gate with bilingual summaries.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/transfer-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  defineTool,
  ToolContextUnavailableError,
  validateArgs,
  type InferArgs,
  type ParameterSchemaSpec,
  type PreToolDecision,
  type ToolExecution,
  type ToolResult,
} from '@deepseek-ai/dsh-tools'
import type { GenericCallView, GenericResultView } from '@deepseek-ai/dsh-tools/presentation'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { isSessionDangerFullAccess } from '../remote/permission-tools.ts'
import type {
  SandboxAgentBinding,
  SandboxExportFileDiff,
  SandboxExportRequest,
  SandboxExportResult,
  SandboxImportFileDiff,
  SandboxImportRequest,
  SandboxImportResult,
  SandboxTransferConflictPolicy,
  SandboxTransferController,
} from './contracts.ts'
import { filterUnifiedPatchExcludingPaths } from './import-export.ts'
import { BranchPermissionError } from './tools.ts'

/** Canonical names of the Agent-layer cloud sandbox transfer tools. */
export const SANDBOX_TRANSFER_TOOL_NAMES = [
  'sandbox_import',
  'sandbox_export',
] as const

/** Stable error codes raised by Agent-layer sandbox transfer operations. */
export type SandboxTransferErrorCode =
  | 'SANDBOX_SECRET_BLOCKED'
  | 'SANDBOX_LOCAL_DIRTY'
  | 'SANDBOX_CONFLICT'
  | 'SANDBOX_PATH_OUTSIDE_WORKSPACE'
  | 'SANDBOX_SYMLINK_ESCAPE'
  | 'SANDBOX_BRANCH_NOT_FOUND'
  | 'SANDBOX_PATH_NOT_FOUND'

/** Structured HarnessError for sandbox transfer validation and safety failures. */
export class SandboxTransferError extends HarnessError {
  override readonly code: SandboxTransferErrorCode

  constructor(code: SandboxTransferErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'SandboxTransferError'
    this.code = code
  }
}

type SandboxTransferToolName = (typeof SANDBOX_TRANSFER_TOOL_NAMES)[number]

type PendingTransferPayload =
  | { readonly kind: 'import-noop', readonly result: SandboxImportResult }
  | { readonly kind: 'export-noop', readonly result: SandboxExportResult }
  | { readonly kind: 'import-approved', readonly preview: SandboxImportResult }
  | { readonly kind: 'export-approved', readonly preview: SandboxExportResult }

type PendingTransferEntry = PendingTransferPayload & {
  readonly cleanupAbort: () => void
}

const MAX_PREVIEW_PATHS = 8
const MAX_PREVIEW_RESULT_FILES = 50
const MAX_APPLIED_IMPORT_FILES = 25
const MAX_CONFLICT_DENY_PATHS = 12
const MAX_CONFLICT_DENY_PATCH_CHARS = 3000
const MAX_APPROVAL_DIFF_LINES = 12
const MAX_APPROVAL_DIFF_CHARS = 1200

const DIFF_STATUS_SYMBOL: Readonly<Record<SandboxExportFileDiff['status'], string>> = {
  added: '+',
  modified: '~',
  deleted: '-',
}

const CONFLICT_POLICY_PARAMETER = {
  type: 'string',
  enum: ['fail', 'overwrite', 'skip'] as const,
  description: 'Conflict policy when a file changed on both Host and Sandbox since "host-base" (default: "fail"). "fail" stops before overwriting and returns conflict paths and unified diffs so you can inspect or merge (e.g. via LayerFS branches) before deciding; "overwrite" overwrites conflicting files after explicit human approval; "skip" transfers only non-conflicting files and skips conflicts.',
} as const

const INCLUDE_DIFF_PARAMETER = {
  type: 'boolean',
  description: 'Unified diff mode: when omitted (default), omits diffs when clean and automatically includes conflict unified diffs in "patch" when conflicts exist; pass true to compute diffs for all changed files, or false to omit diffs completely.',
} as const

const IMPORT_PARAMETERS = {
  branch: {
    type: 'string',
    description: 'Target LayerFS branch to import into (defaults to the current working branch; cannot target immutable "main" or baseline "host-base").',
  },
  paths: {
    type: 'array',
    items: { type: 'string' },
    description: 'Workspace-relative file or directory paths inside the Host workspace to import. Omit for a full workspace import (empty arrays are rejected).',
  },
  targetDir: {
    type: 'string',
    description: 'Optional sandbox-relative subdirectory where imported files are placed.',
  },
  extraExcludes: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional extra glob exclude patterns applied in full workspace import mode.',
  },
  onConflict: CONFLICT_POLICY_PARAMETER,
  includeDiff: INCLUDE_DIFF_PARAMETER,
  dryRun: {
    type: 'boolean',
    description: 'Read-only preview without approval or upload (default: false). Do not pre-flight routine transfers with dryRun: true—live calls already preview, fail fast on conflicts, and ask human approval.',
  },
} as const satisfies ParameterSchemaSpec

const EXPORT_PARAMETERS = {
  branch: {
    type: 'string',
    description: 'Source LayerFS branch to export from (defaults to the current working branch; may be "main" or any branch).',
  },
  paths: {
    type: 'array',
    items: { type: 'string' },
    description: 'Sandbox-relative file or directory paths to export. Omit to export the full branch delta against the import baseline (empty arrays are rejected).',
  },
  targetDir: {
    type: 'string',
    description: 'Optional Host workspace-relative destination subdirectory, strictly confined inside hostRoot.',
  },
  includeIgnored: {
    type: 'boolean',
    description: 'Branch delta mode only: whether to include default-excluded build artifacts and ".git/" (default: false; ".mayfly/" is always excluded).',
  },
  allowDirty: {
    type: 'boolean',
    description: 'Branch delta mode only: required when the local Host Git checkout has uncommitted changes (default: false).',
  },
  onConflict: CONFLICT_POLICY_PARAMETER,
  includeDiff: INCLUDE_DIFF_PARAMETER,
  dryRun: {
    type: 'boolean',
    description: 'Read-only preview without approval or writing local files (default: false). Do not pre-flight routine exports with dryRun: true—live calls already preview, fail fast on conflicts or dirty Git state, and ask human approval.',
  },
} as const satisfies ParameterSchemaSpec

type ImportToolArgs = InferArgs<typeof IMPORT_PARAMETERS>
type ExportToolArgs = InferArgs<typeof EXPORT_PARAMETERS>

function isTransferToolName(name: string): name is SandboxTransferToolName {
  return name === 'sandbox_import' || name === 'sandbox_export'
}

function requireBinding(
  controller: SandboxTransferController,
  agent: Agent | undefined,
  toolName: string,
): SandboxAgentBinding {
  if (agent === undefined) {
    throw new ToolContextUnavailableError(`${toolName} requires an active Agent`)
  }
  const binding = controller.resolveAgentBinding(agent)
  if (binding === undefined) {
    throw new ToolContextUnavailableError(`${toolName} requires an Agent bound to a cloud sandbox`)
  }
  return binding
}

function assertMainAgent(binding: SandboxAgentBinding, toolName: string): void {
  if (!binding.isMainAgent) {
    throw new BranchPermissionError(
      `${toolName} is restricted to the main Agent; subagent "${binding.sessionId}" operates on branch "${binding.branchName}"`,
    )
  }
}

function normalizeBranch(branch: string | undefined): string | undefined {
  if (branch === undefined) return undefined
  const trimmed = branch.trim()
  return trimmed === '' ? undefined : trimmed
}

function normalizeTargetDir(targetDir: string | undefined): string | undefined {
  if (targetDir === undefined) return undefined
  const trimmed = targetDir.trim()
  if (trimmed === '' || /^\.(?:[/\\]+\.)*[/\\]*$/u.test(trimmed)) {
    return undefined
  }
  return trimmed
}

function normalizePaths(paths: readonly string[] | undefined, toolName: SandboxTransferToolName): readonly string[] | undefined {
  if (paths === undefined) return undefined
  if (paths.length === 0) {
    throw new SandboxTransferError(
      'SANDBOX_PATH_OUTSIDE_WORKSPACE',
      `${toolName}: "paths" cannot be an empty array; omit "paths" for a full transfer`,
    )
  }
  return paths
}

/**
 * Validate and normalize an optional `onConflict` policy. Returns `undefined`
 * when omitted; throws fail-closed on any unrecognized non-undefined value.
 */
export function normalizeConflictPolicy(
  value: unknown,
): SandboxTransferConflictPolicy | undefined {
  if (value === undefined) return undefined
  if (value === 'fail' || value === 'overwrite' || value === 'skip') {
    return value
  }
  throw new Error(
    `Invalid onConflict policy ${JSON.stringify(value)}; expected "fail", "overwrite", or "skip"`,
  )
}

function normalizeIncludeDiff(value: boolean | undefined): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function buildImportRequest(args: ImportToolArgs): SandboxImportRequest {
  const branch = normalizeBranch(args.branch)
  const paths = normalizePaths(args.paths, 'sandbox_import')
  const targetDir = normalizeTargetDir(args.targetDir)
  const onConflict = normalizeConflictPolicy(args.onConflict)
  const includeDiff = normalizeIncludeDiff(args.includeDiff)
  return {
    ...(branch === undefined ? {} : { branch }),
    ...(paths === undefined ? {} : { paths }),
    ...(targetDir === undefined ? {} : { targetDir }),
    ...(args.extraExcludes === undefined ? {} : { extraExcludes: args.extraExcludes }),
    ...(onConflict === undefined ? {} : { onConflict }),
    ...(includeDiff === undefined ? {} : { includeDiff }),
    ...(args.dryRun === undefined ? {} : { dryRun: args.dryRun }),
  }
}

function buildExportRequest(args: ExportToolArgs): SandboxExportRequest {
  const branch = normalizeBranch(args.branch)
  const paths = normalizePaths(args.paths, 'sandbox_export')
  const targetDir = normalizeTargetDir(args.targetDir)
  const onConflict = normalizeConflictPolicy(args.onConflict)
  const includeDiff = normalizeIncludeDiff(args.includeDiff)
  return {
    ...(branch === undefined ? {} : { branch }),
    ...(paths === undefined ? {} : { paths }),
    ...(targetDir === undefined ? {} : { targetDir }),
    ...(args.includeIgnored === undefined ? {} : { includeIgnored: args.includeIgnored }),
    ...(args.allowDirty === undefined ? {} : { allowDirty: args.allowDirty }),
    ...(onConflict === undefined ? {} : { onConflict }),
    ...(includeDiff === undefined ? {} : { includeDiff }),
    ...(args.dryRun === undefined ? {} : { dryRun: args.dryRun }),
  }
}

function formatTextBlock(text: string): [{ readonly type: 'text', readonly text: string }] {
  return [{ type: 'text', text }]
}

function serializeImportFileDiff(file: SandboxImportFileDiff): Record<string, JsonValue> {
  return {
    path: file.path,
    status: file.status,
    disposition: file.disposition,
    ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }),
    ...(file.binary === true ? { binary: true } : {}),
  }
}

function serializeImportResult(result: SandboxImportResult): Record<string, JsonValue> {
  const head = result.head !== undefined ? result.head : result.commitId
  if (!result.dryRun) {
    const shownFiles = result.files.slice(0, MAX_APPLIED_IMPORT_FILES)
    const truncated = result.truncated || result.files.length > MAX_APPLIED_IMPORT_FILES
    return {
      dryRun: false,
      mode: result.mode,
      branch: result.branch,
      head,
      ...(result.mainHead === undefined ? {} : { mainHead: result.mainHead }),
      ...(result.targetDir === null ? {} : { targetDir: result.targetDir }),
      fileCount: result.fileCount,
      archiveBytes: result.archiveBytes,
      unchangedCount: result.unchangedCount,
      conflictCount: result.conflictCount,
      ...(result.conflicts.length === 0 ? {} : { conflicts: [...result.conflicts] }),
      excludedSecretsCount: result.excludedSecretsCount,
      ...(shownFiles.length === 0 ? {} : { files: shownFiles }),
      ...(truncated ? { truncated: true } : {}),
      ...(result.skipped.length === 0 ? {} : { skipped: [...result.skipped] }),
      ...(result.patch === '' ? {} : { patch: result.patch }),
      commitId: result.commitId,
    }
  }

  const detailEntries: readonly Record<string, JsonValue>[] = result.fileDetails.length > 0
    ? result.fileDetails.slice(0, MAX_PREVIEW_RESULT_FILES).map(serializeImportFileDiff)
    : result.files.slice(0, MAX_PREVIEW_RESULT_FILES).map(path => ({
      path,
      status: 'modified',
      disposition: 'fast-forward',
    }))
  const totalDetailCount = Math.max(result.fileDetails.length, result.files.length)
  const truncated = result.truncated || totalDetailCount > MAX_PREVIEW_RESULT_FILES
  return {
    dryRun: true,
    mode: result.mode,
    branch: result.branch,
    ...(result.head === undefined ? {} : { head: result.head }),
    ...(result.mainHead === undefined ? {} : { mainHead: result.mainHead }),
    ...(result.targetDir === null ? {} : { targetDir: result.targetDir }),
    fileCount: result.fileCount,
    archiveBytes: result.archiveBytes,
    unchangedCount: result.unchangedCount,
    conflictCount: result.conflictCount,
    ...(result.conflicts.length === 0 ? {} : { conflicts: [...result.conflicts] }),
    excludedSecretsCount: result.excludedSecretsCount,
    files: [...detailEntries],
    ...(truncated ? { truncated: true } : {}),
    ...(result.skipped.length === 0 ? {} : { skipped: [...result.skipped] }),
    ...(result.patch === '' ? {} : { patch: result.patch }),
  }
}

function serializeExportFileDiff(file: SandboxExportFileDiff): Record<string, JsonValue> {
  return {
    path: file.path,
    status: file.status,
    ...(file.disposition === undefined ? {} : { disposition: file.disposition }),
    ...(file.sizeBytes === undefined ? {} : { sizeBytes: file.sizeBytes }),
    ...(file.binary === true ? { binary: true } : {}),
  }
}

function serializeExportResult(result: SandboxExportResult): Record<string, JsonValue> {
  const counts = {
    total: result.counts.total,
    added: result.counts.added,
    modified: result.counts.modified,
    deleted: result.counts.deleted,
    conflicts: result.counts.conflicts,
    unchanged: result.counts.unchanged,
  }
  if (!result.dryRun) {
    return {
      dryRun: false,
      mode: result.mode,
      branch: result.branch,
      ...(result.targetDir === null ? {} : { targetDir: result.targetDir }),
      localDirty: result.localDirty,
      overwriteCount: result.overwriteCount,
      unchangedCount: result.unchangedCount,
      conflictCount: result.conflictCount,
      ...(result.conflicts.length === 0 ? {} : { conflicts: [...result.conflicts] }),
      fileCount: result.fileCount,
      counts,
      ...(result.truncated ? { truncated: true } : {}),
      ...(result.patch === '' ? {} : { patch: result.patch }),
      applied: [...result.applied],
      deleted: [...result.deleted],
      skipped: [...result.skipped],
    }
  }

  const shownFiles = result.files.slice(0, MAX_PREVIEW_RESULT_FILES).map(serializeExportFileDiff)
  const truncated = result.truncated || result.files.length > MAX_PREVIEW_RESULT_FILES
  return {
    dryRun: true,
    mode: result.mode,
    branch: result.branch,
    ...(result.targetDir === null ? {} : { targetDir: result.targetDir }),
    localDirty: result.localDirty,
    overwriteCount: result.overwriteCount,
    unchangedCount: result.unchangedCount,
    conflictCount: result.conflictCount,
    ...(result.conflicts.length === 0 ? {} : { conflicts: [...result.conflicts] }),
    fileCount: result.fileCount,
    counts,
    files: shownFiles,
    ...(truncated ? { truncated: true } : {}),
    ...(result.skipped.length === 0 ? {} : { skipped: [...result.skipped] }),
    ...(result.patch === '' ? {} : { patch: result.patch }),
  }
}

function mergeUniquePaths(
  first: readonly string[],
  second: readonly string[],
): readonly string[] {
  return [...new Set([...first, ...second])]
}

function collectImportConflictPaths(preview: SandboxImportResult): readonly string[] {
  return mergeUniquePaths(
    preview.conflicts,
    preview.fileDetails.filter(file => file.disposition === 'conflict').map(file => file.path),
  )
}

function collectExportConflictPaths(preview: SandboxExportResult): readonly string[] {
  return mergeUniquePaths(
    preview.conflicts,
    preview.files.filter(file => file.disposition === 'conflict').map(file => file.path),
  )
}

function formatArchiveSize(bytes: number): string {
  const safe = Math.max(0, bytes)
  if (safe >= 1024 * 1024) {
    return `${(safe / (1024 * 1024)).toFixed(1)} MB`
  }
  if (safe === 0) {
    return '0 KB'
  }
  return `${Math.max(0.1, safe / 1024).toFixed(1)} KB`
}

function formatSampleList(
  entries: readonly string[],
  totalCount: number,
): { readonly en: string, readonly zh: string } | null {
  const shown = entries.slice(0, MAX_PREVIEW_PATHS)
  if (shown.length === 0) return null
  const remaining = Math.max(0, totalCount - shown.length)
  const joined = shown.join(', ')
  if (remaining === 0) {
    return { en: joined, zh: joined }
  }
  return {
    en: `${joined}, ... +${String(remaining)} more`,
    zh: `${joined}, ... +${String(remaining)} 项`,
  }
}

function formatConflictDenyMessage(
  toolName: SandboxTransferToolName,
  preview: Pick<SandboxImportResult | SandboxExportResult, 'branch' | 'conflictCount' | 'conflicts' | 'patch'>,
): string {
  const direction = toolName === 'sandbox_import' ? 'Host -> Sandbox' : 'Sandbox -> Host'
  const fileUnit = preview.conflictCount === 1 ? 'file' : 'files'
  const lines = [
    `${toolName} blocked (${direction}, branch "${preview.branch}"): ${String(preview.conflictCount)} conflicted ${fileUnit} changed on both Host and Sandbox since "host-base".`,
  ]
  const shown = preview.conflicts.slice(0, MAX_CONFLICT_DENY_PATHS)
  if (shown.length > 0) {
    const remaining = Math.max(0, Math.max(preview.conflictCount, preview.conflicts.length) - shown.length)
    const list = remaining > 0
      ? `${shown.join(', ')}, ... +${String(remaining)} more`
      : shown.join(', ')
    lines.push(`Conflicts: ${list}`)
  }
  const trimmedPatch = preview.patch.trim()
  if (trimmedPatch !== '') {
    const snippet = trimmedPatch.length > MAX_CONFLICT_DENY_PATCH_CHARS
      ? `${trimmedPatch.slice(0, MAX_CONFLICT_DENY_PATCH_CHARS)}\n... [diff excerpt truncated]`
      : trimmedPatch
    lines.push(`Diff excerpt:\n${snippet}`)
  }
  lines.push(
    'Guidance: inspect the diff (or use dryRun: true), merge/reconcile changes (e.g. via LayerFS branches), or confirm with the user and retry with onConflict: "overwrite" or onConflict: "skip".',
  )
  return lines.join('\n')
}

function formatApprovalDiffExcerpt(
  patch: string,
): { readonly en: string, readonly zh: string } | null {
  const trimmed = patch.trim()
  if (trimmed === '') return null
  const allLines = trimmed.split(/\r?\n/u)
  const shownLines = allLines.slice(0, MAX_APPROVAL_DIFF_LINES)
  const remainingLines = allLines.length - shownLines.length
  let body = shownLines.join('\n')
  let charTruncated = false
  if (body.length > MAX_APPROVAL_DIFF_CHARS) {
    body = body.slice(0, MAX_APPROVAL_DIFF_CHARS)
    charTruncated = true
  }
  if (remainingLines > 0) {
    return {
      en: `Diff:\n${body}\n... +${String(remainingLines)} more lines`,
      zh: `差异预览：\n${body}\n... 另有 ${String(remainingLines)} 行`,
    }
  }
  if (charTruncated) {
    return {
      en: `Diff:\n${body}\n... [diff truncated]`,
      zh: `差异预览：\n${body}\n... [差异已截断]`,
    }
  }
  return {
    en: `Diff:\n${body}`,
    zh: `差异预览：\n${body}`,
  }
}

function formatImportApprovalSummary(
  preview: SandboxImportResult,
  onConflict: SandboxTransferConflictPolicy,
): { readonly en: string, readonly zh: string } {
  const modeEn = preview.mode === 'workspace' ? 'full workspace' : 'selected paths'
  const modeZh = preview.mode === 'workspace' ? '整个工作区' : '指定路径'
  const hasTargetDir = preview.targetDir !== null && preview.targetDir !== ''
  const targetEn = hasTargetDir ? ` (${preview.targetDir})` : ''
  const targetZh = hasTargetDir ? `（目录 ${preview.targetDir}）` : ''
  const sizeText = formatArchiveSize(preview.archiveBytes)
  const skippingConflicts = onConflict === 'skip' && preview.conflictCount > 0
  const effectiveCount = skippingConflicts
    ? Math.max(0, preview.fileCount - preview.conflictCount)
    : preview.fileCount
  const fileUnit = effectiveCount === 1 ? 'file' : 'files'
  const countEn = skippingConflicts
    ? `${String(effectiveCount)} of ${String(preview.fileCount)} ${fileUnit}`
    : `${String(effectiveCount)} ${fileUnit}`
  const countZh = skippingConflicts
    ? `共 ${String(effectiveCount)}/${String(preview.fileCount)} 个文件`
    : `共 ${String(effectiveCount)} 个文件`

  const notesEn: string[] = []
  const notesZh: string[] = []
  if (preview.unchangedCount > 0) {
    notesEn.push(`${String(preview.unchangedCount)} unchanged skipped`)
    notesZh.push(`跳过 ${String(preview.unchangedCount)} 个未变更文件`)
  }
  if (skippingConflicts) {
    const conflictUnit = preview.conflictCount === 1 ? 'conflict' : 'conflicts'
    notesEn.push(`${String(preview.conflictCount)} ${conflictUnit} skipped`)
    notesZh.push(`跳过 ${String(preview.conflictCount)} 个冲突文件`)
  }
  if (preview.excludedSecretsCount > 0) {
    notesEn.push(`${String(preview.excludedSecretsCount)} secret ${preview.excludedSecretsCount === 1 ? 'file' : 'files'} excluded`)
    notesZh.push(`已排除 ${String(preview.excludedSecretsCount)} 个敏感文件`)
  }
  const suffixEn = notesEn.length > 0 ? ` (${notesEn.join('; ')})` : ''
  const suffixZh = notesZh.length > 0 ? `（${notesZh.join('；')}）` : ''

  const enLines = [
    `Import Host -> Sandbox (${modeEn}): ${preview.hostRoot} -> branch "${preview.branch}"${targetEn}`,
    `${countEn}, ${sizeText}${suffixEn}`,
  ]
  const zhLines = [
    `导入 本地 -> 沙箱（${modeZh}）：${preview.hostRoot} -> 分支 "${preview.branch}"${targetZh}`,
    `${countZh}，${sizeText}${suffixZh}`,
  ]

  const overwritingConflicts = onConflict === 'overwrite' && preview.conflictCount > 0
  if (overwritingConflicts) {
    const conflictUnit = preview.conflictCount === 1 ? 'file' : 'files'
    enLines.push(`Warning: CONFLICT OVERWRITE: ${String(preview.conflictCount)} ${conflictUnit} changed on both Host and Sandbox`)
    zhLines.push(`警告：冲突覆盖：${String(preview.conflictCount)} 个文件在本地和沙箱两侧均有修改`)
  }

  const conflictPaths = collectImportConflictPaths(preview)
  const conflictSet = new Set(conflictPaths)
  let formattedEntries: readonly string[]
  if (overwritingConflicts) {
    formattedEntries = [
      ...conflictPaths.map(path => `! ${path} (conflict)`),
      ...preview.files.filter(path => !conflictSet.has(path)),
    ]
  } else if (skippingConflicts) {
    formattedEntries = preview.files.filter(path => !conflictSet.has(path))
  } else {
    formattedEntries = preview.files
  }

  const sample = formatSampleList(formattedEntries, Math.max(effectiveCount, formattedEntries.length))
  if (sample !== null) {
    enLines.push(`Files: ${sample.en}`)
    zhLines.push(`文件：${sample.zh}`)
  } else if (skippingConflicts) {
    enLines.push(`Files: (non-conflicted paths truncated beyond preview cap; ${String(effectiveCount)} effective ${fileUnit})`)
    zhLines.push(`文件：（未冲突路径已超出预览上限，共 ${String(effectiveCount)} 个有效文件）`)
  }

  const diffSource = skippingConflicts
    ? filterUnifiedPatchExcludingPaths(preview.patch, conflictSet, preview.targetDir)
    : preview.patch
  const diffExcerpt = formatApprovalDiffExcerpt(diffSource)
  if (diffExcerpt !== null) {
    enLines.push(diffExcerpt.en)
    zhLines.push(diffExcerpt.zh)
  }

  return {
    en: enLines.join('\n'),
    zh: zhLines.join('\n'),
  }
}

function formatExportApprovalSummary(
  preview: SandboxExportResult,
  onConflict: SandboxTransferConflictPolicy,
): { readonly en: string, readonly zh: string } {
  const modeEn = preview.mode === 'branch' ? 'branch delta' : 'selected paths'
  const modeZh = preview.mode === 'branch' ? '分支差异' : '指定路径'
  const hasTargetDir = preview.targetDir !== null && preview.targetDir !== ''
  const destination = hasTargetDir ? `${preview.hostRoot}/${preview.targetDir}` : preview.hostRoot

  const skippingConflicts = onConflict === 'skip' && preview.conflictCount > 0
  const effectiveCount = skippingConflicts
    ? Math.max(0, preview.fileCount - preview.conflictCount)
    : preview.fileCount
  const { added, modified, deleted } = preview.counts
  const fileUnit = effectiveCount === 1 ? 'file' : 'files'
  const countEn = skippingConflicts
    ? `${String(effectiveCount)} of ${String(preview.fileCount)} ${fileUnit}`
    : `${String(effectiveCount)} ${fileUnit}`
  const countZh = skippingConflicts
    ? `共 ${String(effectiveCount)}/${String(preview.fileCount)} 个文件`
    : `共 ${String(effectiveCount)} 个文件`
  const countsPartsEn = [`+${String(added)} / ~${String(modified)} / -${String(deleted)}`]
  const countsPartsZh = [`+${String(added)} / ~${String(modified)} / -${String(deleted)}`]
  if (preview.unchangedCount > 0) {
    countsPartsEn.push(`${String(preview.unchangedCount)} unchanged skipped`)
    countsPartsZh.push(`跳过 ${String(preview.unchangedCount)} 个未变更文件`)
  }
  if (skippingConflicts) {
    const conflictUnit = preview.conflictCount === 1 ? 'conflict' : 'conflicts'
    countsPartsEn.push(`${String(preview.conflictCount)} ${conflictUnit} skipped`)
    countsPartsZh.push(`跳过 ${String(preview.conflictCount)} 个冲突文件`)
  }

  const enLines = [
    `Export Sandbox -> Host (${modeEn}): branch "${preview.branch}" -> ${destination}`,
    `${countEn} (${countsPartsEn.join('; ')})`,
  ]
  const zhLines = [
    `导出 沙箱 -> 本地（${modeZh}）：分支 "${preview.branch}" -> ${destination}`,
    `${countZh}（${countsPartsZh.join('；')}）`,
  ]

  const conflictPaths = collectExportConflictPaths(preview)
  const conflictSet = new Set(conflictPaths)
  const skippedConflictOverwrites = skippingConflicts
    ? preview.files.filter(file => conflictSet.has(file.path) && file.status !== 'deleted').length
    : 0
  const effectiveOverwriteCount = Math.max(0, preview.overwriteCount - skippedConflictOverwrites)

  const overwritingConflicts = onConflict === 'overwrite' && preview.conflictCount > 0
  const warningsEn: string[] = []
  const warningsZh: string[] = []
  if (overwritingConflicts) {
    const conflictUnit = preview.conflictCount === 1 ? 'file' : 'files'
    warningsEn.push(`CONFLICT OVERWRITE: ${String(preview.conflictCount)} ${conflictUnit} changed on both Host and Sandbox`)
    warningsZh.push(`冲突覆盖：${String(preview.conflictCount)} 个文件在本地和沙箱两侧均有修改`)
  }
  if (preview.mode === 'branch' && preview.localDirty) {
    warningsEn.push('local Host Git checkout has uncommitted changes')
    warningsZh.push('本地 Host Git 工作区存在未提交变更')
  }
  if (effectiveOverwriteCount > 0) {
    const overwriteUnit = effectiveOverwriteCount === 1 ? 'file' : 'files'
    warningsEn.push(`${String(effectiveOverwriteCount)} existing local ${overwriteUnit} will be overwritten`)
    warningsZh.push(`将覆盖本地已存在的 ${String(effectiveOverwriteCount)} 个文件`)
  }
  if (warningsEn.length > 0) {
    enLines.push(`Warning: ${warningsEn.join('; ')}`)
    zhLines.push(`警告：${warningsZh.join('；')}`)
  }

  let formattedEntries: readonly string[]
  if (overwritingConflicts) {
    formattedEntries = [
      ...conflictPaths.map(path => `! ${path} (conflict)`),
      ...preview.files
        .filter(file => !conflictSet.has(file.path))
        .map(file => `${DIFF_STATUS_SYMBOL[file.status]}${file.path}`),
    ]
  } else if (skippingConflicts) {
    formattedEntries = preview.files
      .filter(file => !conflictSet.has(file.path))
      .map(file => `${DIFF_STATUS_SYMBOL[file.status]}${file.path}`)
  } else {
    formattedEntries = preview.files.map(file => `${DIFF_STATUS_SYMBOL[file.status]}${file.path}`)
  }

  const sample = formatSampleList(formattedEntries, Math.max(effectiveCount, formattedEntries.length))
  if (sample !== null) {
    enLines.push(`Files: ${sample.en}`)
    zhLines.push(`文件：${sample.zh}`)
  } else if (skippingConflicts) {
    enLines.push(`Files: (non-conflicted paths truncated beyond preview cap; ${String(effectiveCount)} effective ${fileUnit})`)
    zhLines.push(`文件：（未冲突路径已超出预览上限，共 ${String(effectiveCount)} 个有效文件）`)
  }

  const diffSource = skippingConflicts
    ? filterUnifiedPatchExcludingPaths(preview.patch, conflictSet, preview.targetDir)
    : preview.patch
  const diffExcerpt = formatApprovalDiffExcerpt(diffSource)
  if (diffExcerpt !== null) {
    enLines.push(diffExcerpt.en)
    zhLines.push(diffExcerpt.zh)
  }

  return {
    en: enLines.join('\n'),
    zh: zhLines.join('\n'),
  }
}

function assertApprovedTargetUnchanged(
  toolName: SandboxTransferToolName,
  binding: SandboxAgentBinding,
  requestedBranch: string | undefined,
  preview: Pick<SandboxImportResult | SandboxExportResult, 'hostRoot' | 'branch'>,
): void {
  if (binding.hostRoot !== preview.hostRoot) {
    throw new SandboxTransferError(
      'SANDBOX_PATH_OUTSIDE_WORKSPACE',
      `${toolName}: workspace root changed during approval ("${preview.hostRoot}" -> "${binding.hostRoot}"); re-run to review the updated target`,
    )
  }
  const effectiveBranch = requestedBranch ?? binding.branchName
  if (effectiveBranch !== preview.branch) {
    throw new SandboxTransferError(
      'SANDBOX_BRANCH_NOT_FOUND',
      `${toolName}: target branch changed during approval ("${preview.branch}" -> "${effectiveBranch}"); re-run to review the updated target`,
    )
  }
}

function assertApprovedConflictsUnchanged(
  toolName: SandboxTransferToolName,
  approvedConflicts: readonly string[],
  approvedConflictCount: number,
  freshConflicts: readonly string[],
  freshConflictCount: number,
): void {
  const approvedSet = new Set(approvedConflicts)
  const unapproved = freshConflicts.filter(path => !approvedSet.has(path))
  if (unapproved.length === 0 && freshConflictCount <= approvedConflictCount) {
    return
  }
  const shown = unapproved.slice(0, MAX_CONFLICT_DENY_PATHS)
  const detail = shown.length > 0
    ? ` (${shown.join(', ')}${unapproved.length > shown.length ? `, ... +${String(unapproved.length - shown.length)} more` : ''})`
    : ` (conflict count increased from ${String(approvedConflictCount)} to ${String(freshConflictCount)})`
  throw new SandboxTransferError(
    'SANDBOX_CONFLICT',
    `${toolName}: new unreviewed conflict(s) appeared during approval${detail}; re-run to review the updated diff before overwriting`,
  )
}

const MAX_PRESENT_TRANSFER_FILES = 12

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readTrimmedString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key]
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number {
  const value = record?.[key]
  return typeof value === 'number' ? value : 0
}

function readStringArray(record: Record<string, unknown> | undefined, key: string): readonly string[] {
  const value = record?.[key]
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map(item => item.trim())
}

function parseJsonResult(result: ToolResult): Record<string, unknown> | undefined {
  if (result.isError) return undefined
  const textBlock = result.content.find(block => block.type === 'text')
  if (textBlock === undefined || textBlock.type !== 'text') return undefined
  try {
    return asRecord(JSON.parse(textBlock.text) as unknown)
  } catch {
    return undefined
  }
}

function plural(count: number, one: string, many: string): string {
  return `${String(count)} ${count === 1 ? one : many}`
}

function summarizeTransferScope(paths: readonly string[], fallback: string): string {
  if (paths.length === 0) return fallback
  if (paths.length <= 2) return paths.join(', ')
  return `${paths[0]}, ${paths[1]} +${String(paths.length - 2)} more`
}

function presentTransferCall(
  direction: 'import' | 'export',
  args: { readonly branch?: string, readonly paths?: readonly string[], readonly targetDir?: string, readonly dryRun?: boolean },
): GenericCallView {
  const branch = normalizeBranch(args.branch)
  const targetDir = normalizeTargetDir(args.targetDir)
  const dryRun = args.dryRun === true
  const paths = (args.paths ?? []).map(item => item.trim()).filter(item => item !== '')
  const scope = summarizeTransferScope(
    paths,
    direction === 'import' ? 'workspace' : 'branch delta',
  )
  const verb = direction === 'import' ? 'Import Host -> Sandbox' : 'Export Sandbox -> Host'
  const branchPart = branch === undefined ? '' : ` (${branch})`
  const destPart = targetDir === undefined ? '' : ` -> ${targetDir}`
  const dryPart = dryRun ? ' [dry run]' : ''
  return {
    card: 'generic',
    title: `${verb}${branchPart}: ${scope}${destPart}${dryPart}`,
    kind: dryRun ? 'read' : 'move',
  }
}

function formatTransferFileLines(entries: readonly string[], totalCount: number, truncated: boolean): readonly string[] {
  const shown = entries.slice(0, MAX_PRESENT_TRANSFER_FILES)
  const lines = shown.map(entry => `  ${entry}`)
  const remaining = Math.max(0, totalCount - shown.length)
  if (remaining > 0) lines.push(`  … +${String(remaining)} more`)
  else if (truncated) lines.push('  … (truncated)')
  return lines
}

function presentImportResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const branch = readTrimmedString(data, 'branch')
  if (branch === undefined || typeof data?.['fileCount'] !== 'number') return undefined
  const dryRun = data['dryRun'] === true
  const mode = readTrimmedString(data, 'mode') ?? 'workspace'
  const targetDir = readTrimmedString(data, 'targetDir')
  const fileCount = data['fileCount']
  const archiveBytes = readNumber(data, 'archiveBytes')
  const unchangedCount = readNumber(data, 'unchangedCount')
  const conflictCount = readNumber(data, 'conflictCount')
  const excludedSecretsCount = readNumber(data, 'excludedSecretsCount')
  const conflicts = readStringArray(data, 'conflicts')
  const skipped = readStringArray(data, 'skipped')
  const commitId = readTrimmedString(data, 'commitId')
  const notes = [
    ...(unchangedCount > 0 ? [`${String(unchangedCount)} unchanged`] : []),
    ...(conflictCount > 0 ? [plural(conflictCount, 'conflict', 'conflicts')] : []),
    ...(excludedSecretsCount > 0 ? [`${plural(excludedSecretsCount, 'secret', 'secrets')} excluded`] : []),
    ...(skipped.length > 0 ? [`${String(skipped.length)} skipped`] : []),
    ...(commitId === undefined ? [] : [`commit ${commitId}`]),
  ]
  const lines: string[] = [
    `Import Host -> Sandbox (${mode}${dryRun ? ', dry run' : ''}): branch "${branch}"${targetDir === undefined ? '' : ` (${targetDir})`}`,
    `${plural(fileCount, 'file', 'files')}, ${formatArchiveSize(archiveBytes)}${notes.length === 0 ? '' : ` (${notes.join('; ')})`}`,
  ]
  if (conflicts.length > 0) lines.push(`Conflicts (${String(conflictCount)}): ${conflicts.join(', ')}`)
  if (skipped.length > 0) lines.push(`Skipped (${String(skipped.length)}): ${skipped.join(', ')}`)
  const rawFiles = Array.isArray(data['files']) ? data['files'] : []
  const fileEntries: string[] = []
  for (const item of rawFiles) {
    if (typeof item === 'string') {
      fileEntries.push(item)
      continue
    }
    const obj = asRecord(item)
    const filePath = readTrimmedString(obj, 'path')
    if (filePath === undefined) continue
    const status = readTrimmedString(obj, 'status')
    const symbol = status === 'added' ? '+' : status === 'deleted' ? '-' : '~'
    const disposition = readTrimmedString(obj, 'disposition')
    fileEntries.push(`${symbol} ${filePath}${disposition === 'conflict' ? ' (conflict)' : ''}`)
  }
  if (fileEntries.length > 0) {
    lines.push(...formatTransferFileLines(fileEntries, Math.max(fileCount, fileEntries.length), data['truncated'] === true))
  }
  const patch = readTrimmedString(data, 'patch')
  if (patch !== undefined) lines.push('', patch)
  return {
    card: 'generic',
    ...(conflictCount > 0 ? { title: `Import Host -> Sandbox (${branch}): ${plural(conflictCount, 'conflict', 'conflicts')}` } : {}),
    content: formatTextBlock(lines.join('\n')),
  }
}

function presentExportResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const branch = readTrimmedString(data, 'branch')
  if (branch === undefined || typeof data?.['fileCount'] !== 'number') return undefined
  const dryRun = data['dryRun'] === true
  const mode = readTrimmedString(data, 'mode') ?? 'branch'
  const targetDir = readTrimmedString(data, 'targetDir')
  const fileCount = data['fileCount']
  const counts = asRecord(data['counts'])
  const added = readNumber(counts, 'added')
  const modified = readNumber(counts, 'modified')
  const deletedCount = readNumber(counts, 'deleted')
  const overwriteCount = readNumber(data, 'overwriteCount')
  const unchangedCount = readNumber(data, 'unchangedCount')
  const conflictCount = readNumber(data, 'conflictCount')
  const conflicts = readStringArray(data, 'conflicts')
  const applied = readStringArray(data, 'applied')
  const deleted = readStringArray(data, 'deleted')
  const skipped = readStringArray(data, 'skipped')
  const notes = [
    ...(overwriteCount > 0 ? [`${String(overwriteCount)} overwritten`] : []),
    ...(unchangedCount > 0 ? [`${String(unchangedCount)} unchanged`] : []),
    ...(conflictCount > 0 ? [plural(conflictCount, 'conflict', 'conflicts')] : []),
    ...(skipped.length > 0 ? [`${String(skipped.length)} skipped`] : []),
    ...(data['localDirty'] === true ? ['local git dirty'] : []),
  ]
  const lines: string[] = [
    `Export Sandbox -> Host (${mode}${dryRun ? ', dry run' : ''}): branch "${branch}"${targetDir === undefined ? '' : ` -> ${targetDir}`}`,
    `${plural(fileCount, 'file', 'files')} (+${String(added)} / ~${String(modified)} / -${String(deletedCount)})${notes.length === 0 ? '' : ` (${notes.join('; ')})`}`,
  ]
  if (conflicts.length > 0) lines.push(`Conflicts (${String(conflictCount)}): ${conflicts.join(', ')}`)
  if (skipped.length > 0) lines.push(`Skipped (${String(skipped.length)}): ${skipped.join(', ')}`)
  const fileEntries: string[] = []
  if (dryRun) {
    const rawFiles = Array.isArray(data['files']) ? data['files'] : []
    for (const item of rawFiles) {
      const obj = asRecord(item)
      const filePath = readTrimmedString(obj, 'path')
      if (filePath === undefined) continue
      const status = readTrimmedString(obj, 'status')
      const symbol = status === 'added' ? '+' : status === 'deleted' ? '-' : '~'
      const disposition = readTrimmedString(obj, 'disposition')
      fileEntries.push(`${symbol} ${filePath}${disposition === 'conflict' ? ' (conflict)' : ''}`)
    }
  } else {
    for (const path of applied) fileEntries.push(`~ ${path}`)
    for (const path of deleted) fileEntries.push(`- ${path}`)
  }
  if (fileEntries.length > 0) {
    lines.push(...formatTransferFileLines(fileEntries, Math.max(fileCount, fileEntries.length), data['truncated'] === true))
  }
  const patch = readTrimmedString(data, 'patch')
  if (patch !== undefined) lines.push('', patch)
  return {
    card: 'generic',
    ...(conflictCount > 0 ? { title: `Export Sandbox -> Host (${branch}): ${plural(conflictCount, 'conflict', 'conflicts')}` } : {}),
    content: formatTextBlock(lines.join('\n')),
  }
}

/**
 * Register the Main-Agent-only `sandbox_import` and `sandbox_export` tools on
 * `ctx.tools` together with their prepended `tools/pre-execute` approval gate.
 * Returns one idempotent combined disposer.
 */
export function registerSandboxTransferTools(
  ctx: Context,
  controller: SandboxTransferController,
): () => void {
  const isMainBound = (agent: Agent): boolean => controller.resolveAgentBinding(agent)?.isMainAgent === true
  const pendingTransfers = new Map<ToolCallId, PendingTransferEntry>()

  const clearPendingTransfer = (callId: ToolCallId): void => {
    const existing = pendingTransfers.get(callId)
    if (existing === undefined) return
    pendingTransfers.delete(callId)
    existing.cleanupAbort()
  }

  const takePendingTransfer = (callId: ToolCallId): PendingTransferPayload | undefined => {
    const existing = pendingTransfers.get(callId)
    if (existing === undefined) return undefined
    pendingTransfers.delete(callId)
    existing.cleanupAbort()
    return existing
  }

  const setPendingTransfer = (exec: ToolExecution, payload: PendingTransferPayload): void => {
    clearPendingTransfer(exec.callId)
    const onAbort = (): void => {
      clearPendingTransfer(exec.callId)
    }
    exec.signal.addEventListener('abort', onAbort, { once: true })
    pendingTransfers.set(exec.callId, {
      ...payload,
      cleanupAbort: () => {
        exec.signal.removeEventListener('abort', onAbort)
      },
    })
  }

  const sandboxImportTool = defineTool({
    name: 'sandbox_import',
    description: 'Import files from the local Host workspace into the cloud sandbox (Host -> Sandbox). Omit "paths" for a full workspace import (excludes ".git/", ".mayfly/", hard secrets, and build/dependency trees by default), or pass workspace-relative "paths". Detects 3-way conflicts against "host-base" (default onConflict: "fail" blocks overwrites and returns conflict paths + unified diffs) and skips unchanged files. Cannot target immutable "main" or "host-base". Call directly without pre-flight dryRun: true on routine imports—live execution already previews, fails fast on conflicts, and prompts for human approval. Returns updated { branch, head, mainHead } cursors. Main Agent only.',
    parameters: IMPORT_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: args => args.dryRun === true,
    presentCall: args => presentTransferCall('import', args),
    presentResult: (_args, result) => presentImportResult(result),
    execute: async (args, exec) => {
      const pending = takePendingTransfer(exec.callId)
      try {
        const binding = requireBinding(controller, exec.agent, 'sandbox_import')
        assertMainAgent(binding, 'sandbox_import')
        const request = buildImportRequest(args)
        if (request.dryRun === true) {
          return serializeImportResult(await controller.previewImport(binding, request, exec.signal))
        }
        if (pending?.kind === 'import-noop') {
          return serializeImportResult(pending.result)
        }
        if (pending?.kind === 'import-approved') {
          assertApprovedTargetUnchanged('sandbox_import', binding, request.branch, pending.preview)
          if (request.onConflict === 'overwrite') {
            const fresh = await controller.previewImport(
              binding,
              { ...request, includeDiff: false },
              exec.signal,
            )
            assertApprovedConflictsUnchanged(
              'sandbox_import',
              collectImportConflictPaths(pending.preview),
              pending.preview.conflictCount,
              collectImportConflictPaths(fresh),
              fresh.conflictCount,
            )
          }
        }
        return serializeImportResult(await controller.applyImport(binding, request, exec.signal))
      } finally {
        clearPendingTransfer(exec.callId)
      }
    },
  })

  const sandboxExportTool = defineTool({
    name: 'sandbox_export',
    description: 'Export files from the cloud sandbox back to the local Host workspace (Sandbox -> Host). Omit "paths" to export the branch delta against "host-base" (excludes ".git/", ".mayfly/", and build/dependency trees by default), or pass sandbox-relative "paths". Detects 3-way conflicts against "host-base" (default onConflict: "fail" blocks overwrites and returns conflict paths + unified diffs), skips unchanged files, and confines all writes inside hostRoot. Call directly without pre-flight dryRun: true on routine exports—live execution already previews, checks dirty Git state and conflicts, and prompts for human approval. Main Agent only.',
    parameters: EXPORT_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: args => args.dryRun === true,
    presentCall: args => presentTransferCall('export', args),
    presentResult: (_args, result) => presentExportResult(result),
    execute: async (args, exec) => {
      const pending = takePendingTransfer(exec.callId)
      try {
        const binding = requireBinding(controller, exec.agent, 'sandbox_export')
        assertMainAgent(binding, 'sandbox_export')
        const request = buildExportRequest(args)
        if (request.dryRun === true) {
          return serializeExportResult(await controller.previewExport(binding, request, exec.signal))
        }
        if (pending?.kind === 'export-noop') {
          return serializeExportResult(pending.result)
        }
        if (pending?.kind === 'export-approved') {
          assertApprovedTargetUnchanged('sandbox_export', binding, request.branch, pending.preview)
          if (request.onConflict === 'overwrite') {
            const fresh = await controller.previewExport(
              binding,
              { ...request, includeDiff: false },
              exec.signal,
            )
            assertApprovedConflictsUnchanged(
              'sandbox_export',
              collectExportConflictPaths(pending.preview),
              pending.preview.conflictCount,
              collectExportConflictPaths(fresh),
              fresh.conflictCount,
            )
          }
        }
        return serializeExportResult(await controller.applyExport(binding, request, exec.signal))
      } finally {
        clearPendingTransfer(exec.callId)
      }
    },
  })

  const preExecuteListener = async (
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>,
  ): Promise<PreToolDecision> => {
    if (!isTransferToolName(exec.name)) {
      return next()
    }

    if (exec.agent === undefined) {
      return next()
    }
    const binding = controller.resolveAgentBinding(exec.agent)
    if (binding === undefined) {
      return next()
    }

    if (!binding.isMainAgent) {
      const err = new BranchPermissionError(
        `${exec.name} is restricted to the main Agent; subagent "${binding.sessionId}" operates on branch "${binding.branchName}"`,
      )
      return {
        kind: 'deny',
        reason: err.message,
        info: { name: err.name, code: err.code },
      }
    }

    if (exec.signal.aborted) {
      return { kind: 'cancel' }
    }

    const downstream = await next()
    if (downstream.kind === 'deny' || downstream.kind === 'cancel') {
      return downstream
    }
    if (exec.signal.aborted) {
      return { kind: 'cancel' }
    }

    const spec = exec.name === 'sandbox_import' ? IMPORT_PARAMETERS : EXPORT_PARAMETERS
    if (validateArgs(spec, exec.arguments).length > 0) {
      return { kind: 'allow' }
    }

    const rawArgs = exec.arguments as Record<string, unknown>

    try {
      if (exec.name === 'sandbox_import') {
        const request = buildImportRequest(rawArgs as ImportToolArgs)
        if (request.dryRun === true) {
          return downstream
        }
        const preview = await controller.previewImport(binding, request, exec.signal)
        if (exec.signal.aborted) {
          return { kind: 'cancel' }
        }
        const onConflict = request.onConflict ?? 'fail'
        if (onConflict === 'fail' && preview.conflictCount > 0) {
          const err = new SandboxTransferError(
            'SANDBOX_CONFLICT',
            formatConflictDenyMessage('sandbox_import', preview),
          )
          return {
            kind: 'deny',
            reason: err.message,
            info: { name: err.name, code: err.code },
          }
        }
        const effectiveCount = onConflict === 'skip'
          ? Math.max(0, preview.fileCount - preview.conflictCount)
          : preview.fileCount
        if (effectiveCount === 0) {
          setPendingTransfer(exec, {
            kind: 'import-noop',
            result: {
              ...preview,
              dryRun: false,
              fileCount: 0,
              archiveBytes: 0,
              files: [],
              fileDetails: [],
              truncated: false,
              skipped: onConflict === 'skip'
                ? mergeUniquePaths(preview.skipped, preview.conflicts)
                : [...preview.skipped],
              patch: '',
              commitId: null,
            },
          })
          return downstream
        }
        setPendingTransfer(exec, { kind: 'import-approved', preview })
        if (isSessionDangerFullAccess(ctx, exec.agent.session)) {
          return downstream
        }
        const summary = formatImportApprovalSummary(preview, onConflict)
        return {
          kind: 'ask',
          reason: summary.en,
          displayReason: { en: summary.en, zh: summary.zh, 'zh-CN': summary.zh },
        }
      }

      const request = buildExportRequest(rawArgs as ExportToolArgs)
      if (request.dryRun === true) {
        return downstream
      }
      const preview = await controller.previewExport(binding, request, exec.signal)
      if (exec.signal.aborted) {
        return { kind: 'cancel' }
      }
      const onConflict = request.onConflict ?? 'fail'
      if (onConflict === 'fail' && preview.conflictCount > 0) {
        const err = new SandboxTransferError(
          'SANDBOX_CONFLICT',
          formatConflictDenyMessage('sandbox_export', preview),
        )
        return {
          kind: 'deny',
          reason: err.message,
          info: { name: err.name, code: err.code },
        }
      }
      const effectiveCount = onConflict === 'skip'
        ? Math.max(0, preview.fileCount - preview.conflictCount)
        : preview.fileCount
      if (effectiveCount === 0) {
        setPendingTransfer(exec, {
          kind: 'export-noop',
          result: {
            ...preview,
            dryRun: false,
            fileCount: 0,
            overwriteCount: 0,
            counts: {
              total: 0,
              added: 0,
              modified: 0,
              deleted: 0,
              conflicts: preview.counts.conflicts,
              unchanged: preview.counts.unchanged,
            },
            files: [],
            truncated: false,
            patch: '',
            applied: [],
            deleted: [],
            skipped: onConflict === 'skip'
              ? mergeUniquePaths(preview.skipped, preview.conflicts)
              : [...preview.skipped],
          },
        })
        return downstream
      }
      if (preview.mode === 'branch' && preview.localDirty && request.allowDirty !== true) {
        const err = new SandboxTransferError(
          'SANDBOX_LOCAL_DIRTY',
          'Local Host Git checkout has uncommitted changes; commit or stash first, or re-run sandbox_export with allowDirty: true',
        )
        return {
          kind: 'deny',
          reason: err.message,
          info: { name: err.name, code: err.code },
        }
      }
      setPendingTransfer(exec, { kind: 'export-approved', preview })
      if (isSessionDangerFullAccess(ctx, exec.agent.session)) {
        return downstream
      }
      const summary = formatExportApprovalSummary(preview, onConflict)
      return {
        kind: 'ask',
        reason: summary.en,
        displayReason: { en: summary.en, zh: summary.zh, 'zh-CN': summary.zh },
      }
    } catch (error) {
      clearPendingTransfer(exec.callId)
      if (exec.signal.aborted) {
        return { kind: 'cancel' }
      }
      if (error instanceof SandboxTransferError || error instanceof BranchPermissionError) {
        return {
          kind: 'deny',
          reason: error.message,
          info: { name: error.name, code: error.code },
        }
      }
      throw error
    }
  }

  const disposers = [
    ctx.tools.register(sandboxImportTool, { when: ({ agent }) => isMainBound(agent) }),
    ctx.tools.register(sandboxExportTool, { when: ({ agent }) => isMainBound(agent) }),
    ctx.on('tools/pre-execute', preExecuteListener, true),
    ctx.on('tools/result', exec => {
      clearPendingTransfer(exec.callId)
      return undefined
    }),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const callId of pendingTransfers.keys()) {
      clearPendingTransfer(callId)
    }
    for (const dispose of disposers) {
      dispose()
    }
  }
}
