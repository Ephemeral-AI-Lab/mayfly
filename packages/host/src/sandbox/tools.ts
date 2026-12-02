/**
 * Native LayerFS 2.0 `branch_*` tool suite (with Main Agent vs Subagent
 * permission isolation) and `SubagentBranchCoordinator` for automatic
 * per-subagent branch fork, workspace mount, and turn-end commit summaries.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { defineTool, ToolContextUnavailableError, type ToolResult } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, GenericResultView } from '@deepseek-ai/dsh-tools/presentation'
import type {
  LayerFsBranchSummary,
  LayerFsCommitSummary,
  LayerFsMergeOutcome,
  LayerFsPublishOutcome,
  SandboxAgentBinding,
  SandboxPromptState,
} from './contracts.ts'
import { filterUnifiedPatchExcludingPaths, shouldExcludeExportPath } from './import-export.ts'
import type {
  LayerFsBranchListResult,
  LayerFsBridge,
  LayerFsDiffResult,
  LayerFsRewindResult,
} from './layerfs-bridge.ts'

/** Canonical names of the 6 native LayerFS branch tools. */
export const SANDBOX_BRANCH_TOOL_NAMES = [
  'branch_list',
  'branch_diff',
  'branch_checkout',
  'branch_merge',
  'branch_rewind',
  'branch_publish',
] as const

/** System prompt section name for Mayfly Cloud CoW subagent and branch policy. */
export const SANDBOX_PROMPT_SECTION_NAME = 'mayfly:cloud-cow-policy'

/** Dynamic runtime context name for Mayfly Cloud LayerFS state and pre-edit topology gate. */
export const SANDBOX_PROMPT_CONTEXT_NAME = 'mayfly:cloud-cow-context'

const MAX_BRANCH_DIFF_FILES = 60
const MAX_BRANCH_DIFF_PATCH_CHARS = 8_000

/** Result of switching or checking out a branch for the active main Agent. */
export interface SandboxBranchCheckoutResult {
  readonly branch: string
  readonly previousBranch: string
  readonly workspaceKey: string
  readonly created: boolean
  readonly head?: string | null
  readonly mainHead?: string | null
}

/** Controller seam injected into `registerSandboxBranchTools` and `registerSandboxPromptContributions`. */
export interface SandboxBranchController {
  resolveAgentBinding(agent: Agent): SandboxAgentBinding | undefined
  resolvePromptState?(agent: Agent): SandboxPromptState | undefined
  branchList(binding: SandboxAgentBinding, includeCommits: boolean, signal: AbortSignal): Promise<LayerFsBranchListResult>
  branchDiff(
    binding: SandboxAgentBinding,
    from: string,
    to: string,
    path: string | undefined,
    signal: AbortSignal,
    options?: { readonly includeIgnored?: boolean | undefined },
  ): Promise<LayerFsDiffResult>
  branchCheckout(binding: SandboxAgentBinding, branch: string, create: boolean, signal: AbortSignal): Promise<SandboxBranchCheckoutResult>
  branchMerge(binding: SandboxAgentBinding, source: string, target: string, into: string | undefined, signal: AbortSignal): Promise<LayerFsMergeOutcome>
  branchRewind(binding: SandboxAgentBinding, branch: string, toCommit: string, signal: AbortSignal): Promise<LayerFsRewindResult>
  branchPublish(binding: SandboxAgentBinding, branch: string, expectedBase: string | undefined, expectedHead: string | undefined, signal: AbortSignal): Promise<LayerFsPublishOutcome>
}

/** Error raised when a subagent attempts a main-agent-only or cross-branch operation. */
export class BranchPermissionError extends HarnessError {
  constructor(message: string) {
    super(message, 'BRANCH_PERMISSION_DENIED')
    this.name = 'BranchPermissionError'
  }
}

function requireBinding(controller: SandboxBranchController, agent: Agent | undefined, toolName: string): SandboxAgentBinding {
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
    throw new BranchPermissionError(`${toolName} is restricted to the main Agent; subagent "${binding.sessionId}" operates on branch "${binding.branchName}"`)
  }
}

const IMMUTABLE_BRANCH_NAMES = new Set(['main', 'host-base'])

function assertMutableBranchName(rawBranch: string, operation: string): string {
  const trimmed = rawBranch.trim()
  if (IMMUTABLE_BRANCH_NAMES.has(trimmed)) {
    throw new BranchPermissionError(
      `Cannot ${operation} immutable "${trimmed}" branch; operate on a working branch instead`,
    )
  }
  return trimmed
}

type LayerFsBranchRole = 'published' | 'baseline' | 'subagent' | 'working'

function classifyBranchRole(branch: LayerFsBranchSummary): LayerFsBranchRole {
  if (branch.isMain || branch.name === 'main') return 'published'
  if (branch.name === 'host-base') return 'baseline'
  if (branch.name.startsWith('subagent-') || branch.name.startsWith('subagent/')) return 'subagent'
  return 'working'
}

function serializeBranchSummary(
  branch: LayerFsBranchSummary,
  currentBranch: string,
  mainHead: string | null,
): Record<string, unknown> {
  const role = classifyBranchRole(branch)
  const aheadOfMain = role !== 'published'
    && role !== 'baseline'
    && mainHead !== null
    && branch.head !== null
    && branch.head !== mainHead
  const divergedFromBase = branch.base !== null && branch.head !== null && branch.head !== branch.base
  return {
    name: branch.name,
    head: branch.head,
    base: branch.base,
    isMain: branch.isMain,
    isCurrent: branch.name === currentBranch,
    role,
    aheadOfMain,
    divergedFromBase,
    workspace: branch.workspace,
    ...(branch.dirty === undefined ? {} : { dirty: branch.dirty }),
  }
}

function serializeCommitSummary(commit: LayerFsCommitSummary): Record<string, unknown> {
  return {
    id: commit.id,
    ...(commit.message === undefined ? {} : { message: commit.message }),
    ...(commit.createdAt === undefined ? {} : { createdAt: commit.createdAt }),
    ...(commit.via === undefined ? {} : { via: commit.via }),
  }
}

function formatTextBlock(text: string): [{ readonly type: 'text', readonly text: string }] {
  return [{ type: 'text', text }]
}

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

function trimOptional(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

function presentBranchListCall(args: { readonly includeCommits?: boolean }): GenericCallView {
  return {
    card: 'generic',
    title: args.includeCommits === true ? 'List branches (with commits)' : 'List branches',
    kind: 'read',
  }
}

function presentBranchListResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const branches = Array.isArray(data?.['branches']) ? data['branches'] : undefined
  if (branches === undefined) return undefined
  const lines: string[] = []
  for (const entry of branches) {
    const row = asRecord(entry)
    const name = readTrimmedString(row, 'name')
    if (name === undefined) continue
    const marker = row?.['isCurrent'] === true ? '*' : ' '
    const tags: string[] = []
    const role = readTrimmedString(row, 'role')
    if (role !== undefined) tags.push(role)
    if (row?.['aheadOfMain'] === true) tags.push('ahead of main')
    if (row?.['dirty'] === true) tags.push('dirty')
    const head = readTrimmedString(row, 'head')
    if (head !== undefined) tags.push(`head ${head}`)
    lines.push(`${marker} ${name}${tags.length === 0 ? '' : `  (${tags.join(', ')})`}`)
  }
  const commits = asRecord(data?.['commits'])
  if (commits !== undefined) {
    for (const [branch, list] of Object.entries(commits)) {
      if (!Array.isArray(list) || list.length === 0) continue
      const items: string[] = []
      for (const raw of list.slice(0, 5)) {
        const item = asRecord(raw)
        const id = readTrimmedString(item, 'id')
        if (id === undefined) continue
        const msg = readTrimmedString(item, 'message')
        items.push(msg === undefined ? id : `${id} ${msg}`)
      }
      if (items.length > 0) lines.push(`  ${branch} commits: ${items.join(', ')}`)
    }
  }
  return {
    card: 'generic',
    title: `Branches (${String(branches.length)})`,
    content: formatTextBlock(lines.length === 0 ? 'No branches found' : lines.join('\n')),
  }
}

function presentBranchDiffCall(args: { readonly from: string, readonly to: string, readonly path?: string }): GenericCallView {
  const from = trimOptional(args.from)
  const to = trimOptional(args.to)
  const path = trimOptional(args.path)
  const range = from !== undefined && to !== undefined ? `${from}..${to}` : undefined
  const title = range === undefined
    ? 'Diff branches'
    : path === undefined ? `Diff ${range}` : `Diff ${range} (${path})`
  return { card: 'generic', title, kind: 'read' }
}

function presentBranchDiffResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const from = readTrimmedString(data, 'from')
  const to = readTrimmedString(data, 'to')
  if (from === undefined || to === undefined) return undefined
  const path = readTrimmedString(data, 'path')
  const fileCount = readNumber(data, 'fileCount')
  const counts = asRecord(data?.['counts'])
  const added = readNumber(counts, 'added')
  const modified = readNumber(counts, 'modified')
  const deleted = readNumber(counts, 'deleted')
  const ignoredCount = readNumber(data, 'ignoredCount')
  const scope = path === undefined ? `${from}..${to}` : `${from}..${to} (${path})`
  const ignoredNote = ignoredCount > 0 ? `, ${String(ignoredCount)} ignored` : ''
  const lines: string[] = [
    fileCount === 0
      ? `${scope}: no changed files${ignoredCount > 0 ? ` (${String(ignoredCount)} ignored)` : ''}`
      : `${scope}: ${plural(fileCount, 'file', 'files')} (+${String(added)} / ~${String(modified)} / -${String(deleted)})${ignoredNote}`,
  ]
  const files = Array.isArray(data?.['files']) ? data['files'] : []
  for (const entry of files) {
    const file = asRecord(entry)
    const filePath = readTrimmedString(file, 'path')
    if (filePath === undefined) continue
    const symbol = file?.['status'] === 'added' ? '+' : file?.['status'] === 'deleted' ? '-' : '~'
    lines.push(`  ${symbol} ${filePath}`)
  }
  const patch = readTrimmedString(data, 'patch')
  if (patch !== undefined) lines.push('', patch)
  const hint = readTrimmedString(data, 'hint')
  if (hint !== undefined) lines.push('', hint)
  return {
    card: 'generic',
    title: `Diff ${scope} (${plural(fileCount, 'file', 'files')})`,
    content: formatTextBlock(lines.join('\n')),
  }
}

function presentBranchCheckoutCall(args: { readonly branch: string, readonly create?: boolean }): GenericCallView {
  const branch = trimOptional(args.branch)
  const title = branch === undefined
    ? 'Checkout branch'
    : args.create === true ? `Checkout new branch ${branch}` : `Checkout ${branch}`
  return { card: 'generic', title, kind: 'move' }
}

function presentBranchCheckoutResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const branch = readTrimmedString(data, 'branch')
  if (branch === undefined) return undefined
  const previous = readTrimmedString(data, 'previousBranch')
  const head = readTrimmedString(data, 'head')
  const transition = previous === undefined ? branch : `${previous} -> ${branch}`
  const details = [
    ...(data?.['created'] === true ? ['created'] : []),
    ...(head === undefined ? [] : [`head ${head}`]),
  ]
  const text = `Checked out ${transition}${details.length === 0 ? '' : ` (${details.join(', ')})`}`
  return { card: 'generic', content: formatTextBlock(text) }
}

function presentBranchMergeCall(args: { readonly source: string, readonly target?: string, readonly into?: string }): GenericCallView {
  const source = trimOptional(args.source)
  const target = trimOptional(args.target)
  const into = trimOptional(args.into)
  let title = 'Merge branches'
  if (source !== undefined) {
    const pair = target === undefined ? source : `${source} -> ${target}`
    title = into === undefined ? `Merge ${pair}` : `Merge ${pair} into ${into}`
  }
  return { card: 'generic', title, kind: 'edit' }
}

function presentBranchMergeResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const status = readTrimmedString(data, 'status')
  if (status === 'conflict') {
    const source = readTrimmedString(data, 'sourceBranch') ?? 'source'
    const target = readTrimmedString(data, 'targetBranch') ?? 'target'
    const currentBranch = readTrimmedString(data, 'currentBranch')
    const message = readTrimmedString(data, 'message') ?? 'Merge conflict'
    const files = Array.isArray(data?.['files']) ? data['files'] : []
    const lines: string[] = [`CONFLICT (${source} -> ${target}): ${message}`]
    if (currentBranch !== undefined) lines.push(`Active branch: ${currentBranch}`)
    if (files.length > 0) {
      lines.push(`Conflicted ${plural(files.length, 'file', 'files')}:`)
      for (const entry of files) {
        const file = asRecord(entry)
        const filePath = readTrimmedString(file, 'path')
        if (filePath === undefined) continue
        const lineNo = typeof file?.['line'] === 'number' ? `:${String(file['line'])}` : ''
        const detail = readTrimmedString(file, 'detail')
        lines.push(`  ! ${filePath}${lineNo}${detail === undefined ? '' : ` — ${detail}`}`)
      }
    }
    const patch = readTrimmedString(data, 'patch')
    if (patch !== undefined) lines.push('', patch)
    const hint = readTrimmedString(data, 'resolutionHint')
    if (hint !== undefined) lines.push('', `Hint: ${hint}`)
    return {
      card: 'generic',
      title: `Merge conflict: ${source} -> ${target}${files.length > 0 ? ` (${plural(files.length, 'file', 'files')})` : ''}`,
      content: formatTextBlock(lines.join('\n')),
    }
  }
  if (status === 'merged') {
    const branch = readTrimmedString(data, 'branch') ?? readTrimmedString(data, 'currentBranch')
    const commitId = readTrimmedString(data, 'commitId')
    const summary = readTrimmedString(data, 'summary')
    const details = [
      ...(commitId === undefined ? [] : [`commit ${commitId}`]),
      ...(data?.['checkedOut'] === true ? ['checked out'] : []),
    ]
    const headline = `Merged${branch === undefined ? '' : ` into ${branch}`}${details.length === 0 ? '' : ` (${details.join(', ')})`}`
    return {
      card: 'generic',
      content: formatTextBlock(summary === undefined ? headline : `${headline}\n${summary}`),
    }
  }
  return undefined
}

function presentBranchRewindCall(args: { readonly branch: string, readonly toCommit: string }): GenericCallView {
  const branch = trimOptional(args.branch)
  const toCommit = trimOptional(args.toCommit)
  const title = branch !== undefined && toCommit !== undefined
    ? `Rewind ${branch} to ${toCommit}`
    : branch !== undefined ? `Rewind ${branch}` : 'Rewind branch'
  return { card: 'generic', title, kind: 'edit' }
}

function presentBranchRewindResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const branch = readTrimmedString(data, 'branch')
  const commitId = readTrimmedString(data, 'commitId')
  if (branch === undefined || commitId === undefined) return undefined
  const mainHead = readTrimmedString(data, 'mainHead')
  return {
    card: 'generic',
    content: formatTextBlock(`Rewound ${branch} to ${commitId}${mainHead === undefined ? '' : ` (main ${mainHead})`}`),
  }
}

function presentBranchPublishCall(args: { readonly branch: string }): GenericCallView {
  const branch = trimOptional(args.branch)
  return {
    card: 'generic',
    title: branch === undefined ? 'Publish branch' : `Publish ${branch} -> main`,
    kind: 'edit',
  }
}

function presentBranchPublishResult(result: ToolResult): GenericResultView | undefined {
  const data = parseJsonResult(result)
  const status = readTrimmedString(data, 'status')
  const branch = readTrimmedString(data, 'branch') ?? 'branch'
  if (status === 'head_moved') {
    const message = readTrimmedString(data, 'message') ?? 'Branch head moved before publish'
    const head = readTrimmedString(data, 'head')
    const mainHead = readTrimmedString(data, 'mainHead')
    const cursors = [
      ...(head === undefined ? [] : [`head ${head}`]),
      ...(mainHead === undefined ? [] : [`main ${mainHead}`]),
    ]
    return {
      card: 'generic',
      title: `Publish blocked: ${branch} (head moved)`,
      content: formatTextBlock(`HEAD MOVED (${branch}): ${message}${cursors.length === 0 ? '' : `\nCursors: ${cursors.join(', ')}`}`),
    }
  }
  if (status === 'published') {
    const layer = readTrimmedString(data, 'layer')
    const commitId = readTrimmedString(data, 'commitId')
    const details = [
      ...(layer === undefined ? [] : [`layer ${layer}`]),
      ...(commitId === undefined ? [] : [`commit ${commitId}`]),
    ]
    return {
      card: 'generic',
      content: formatTextBlock(`Published ${branch} -> main${details.length === 0 ? '' : ` (${details.join(', ')})`}`),
    }
  }
  return undefined
}

/**
 * Register the 6 native LayerFS `branch_*` tools on `ctx.tools` with strict
 * Main Agent vs Subagent isolation. Returns one combined disposer.
 */
export function registerSandboxBranchTools(
  ctx: Context,
  controller: SandboxBranchController,
): () => void {
  const isBound = (agent: Agent): boolean => controller.resolveAgentBinding(agent) !== undefined
  const isMainBound = (agent: Agent): boolean => controller.resolveAgentBinding(agent)?.isMainAgent === true

  const branchListTool = defineTool({
    name: 'branch_list',
    description: 'List LayerFS branches in the current cloud sandbox project (including mainHead cursor) and optionally include per-branch commit history.',
    parameters: {
      includeCommits: {
        type: 'boolean',
        description: 'Include recent commit summaries for each branch.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    presentCall: args => presentBranchListCall(args),
    presentResult: (_args, result) => presentBranchListResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_list')
      const res = await controller.branchList(binding, args.includeCommits === true, exec.signal)
      const commits = res.commits === undefined
        ? undefined
        : Object.fromEntries(
          Object.entries(res.commits).map(([k, list]) => [k, list.map(serializeCommitSummary)]),
        )
      const explicitMainHead = (res as { readonly mainHead?: string | null }).mainHead
      const mainHead = explicitMainHead !== undefined
        ? explicitMainHead
        : (res.branches.find(b => b.isMain || b.name === 'main')?.head ?? null)
      return {
        currentBranch: binding.branchName,
        mainHead,
        branches: res.branches.map(branch => serializeBranchSummary(branch, binding.branchName, mainHead)),
        ...(commits === undefined ? {} : { commits }),
      } as unknown as Record<string, never>
    },
  })

  const branchDiffTool = defineTool({
    name: 'branch_diff',
    description: 'Show changed files and bounded unified diff between two LayerFS branches. Excludes VCS and build/dependency trees (.git/, node_modules/, target/, dist/, build/, .venv/, __pycache__/, coverage/) by default when "path" is omitted.',
    parameters: {
      from: {
        type: 'string',
        required: true,
        description: 'Base branch name.',
      },
      to: {
        type: 'string',
        required: true,
        description: 'Target branch name to compare against base.',
      },
      path: {
        type: 'string',
        description: 'Optional workspace-relative path filter.',
      },
      includeIgnored: {
        type: 'boolean',
        description: 'Include default-excluded VCS and build/dependency directories when "path" is omitted (default: false).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    presentCall: args => presentBranchDiffCall(args),
    presentResult: (_args, result) => presentBranchDiffResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_diff')
      const res = args.includeIgnored === undefined
        ? await controller.branchDiff(binding, args.from.trim(), args.to.trim(), args.path, exec.signal)
        : await controller.branchDiff(
          binding,
          args.from.trim(),
          args.to.trim(),
          args.path,
          exec.signal,
          { includeIgnored: args.includeIgnored },
        )
      const filterIgnored = res.path === undefined && args.includeIgnored !== true
      const excludedPaths = new Set<string>()
      const keptFiles: Array<{ readonly path: string, readonly status: string }> = []
      for (const file of res.files) {
        const normalized = file.path.replace(/^\/+/u, '')
        if (filterIgnored && shouldExcludeExportPath(normalized, false)) {
          excludedPaths.add(normalized)
          continue
        }
        keptFiles.push({ path: file.path, status: file.status })
      }
      const upstreamIgnored = (res as { readonly ignoredCount?: number }).ignoredCount ?? 0
      const ignoredCount = upstreamIgnored + excludedPaths.size

      let added = 0
      let modified = 0
      let deleted = 0
      for (const file of keptFiles) {
        if (file.status === 'added') added += 1
        else if (file.status === 'deleted') deleted += 1
        else modified += 1
      }

      const filesTruncated = keptFiles.length > MAX_BRANCH_DIFF_FILES
      const shownFiles = filesTruncated ? keptFiles.slice(0, MAX_BRANCH_DIFF_FILES) : keptFiles
      const filteredPatch = excludedPaths.size > 0
        ? filterUnifiedPatchExcludingPaths(res.patch, excludedPaths)
        : res.patch
      const patchTruncated = filteredPatch.length > MAX_BRANCH_DIFF_PATCH_CHARS
      const patch = patchTruncated
        ? `${filteredPatch.slice(0, MAX_BRANCH_DIFF_PATCH_CHARS)}\n... [diff truncated; pass "path" filter to inspect specific files]`
        : filteredPatch
      const truncated = filesTruncated || patchTruncated
      let hint: string | undefined
      if (truncated) {
        hint = 'Pass "path" (e.g. "src/") to inspect specific files in full.'
      } else if (keptFiles.length === 0 && ignoredCount > 0) {
        hint = `${String(ignoredCount)} ignored build/VCS path(s) omitted; pass includeIgnored: true or "path" to inspect them.`
      }

      return {
        from: res.from,
        to: res.to,
        ...(res.path === undefined ? {} : { path: res.path }),
        fileCount: keptFiles.length,
        counts: { added, modified, deleted },
        ...(ignoredCount > 0 ? { ignoredCount } : {}),
        files: shownFiles,
        ...(truncated ? { truncated: true } : {}),
        patch,
        ...(hint === undefined ? {} : { hint }),
      } as unknown as Record<string, never>
    },
  })

  const branchCheckoutTool = defineTool({
    name: 'branch_checkout',
    description: 'Switch the main Agent workspace to another LayerFS branch (optionally creating it from the current branch after committing pending edits) and return { branch, head, mainHead } cursors. Immutable "main" and "host-base" cannot be checked out directly. Main Agent only.',
    parameters: {
      branch: {
        type: 'string',
        required: true,
        description: 'Branch name to check out.',
      },
      create: {
        type: 'boolean',
        description: 'Create the branch from the current branch before checking out.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    presentCall: args => presentBranchCheckoutCall(args),
    presentResult: (_args, result) => presentBranchCheckoutResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_checkout')
      assertMainAgent(binding, 'branch_checkout')
      const branch = assertMutableBranchName(args.branch, 'check out')
      const res = await controller.branchCheckout(binding, branch, args.create === true, exec.signal)
      return {
        branch: res.branch,
        previousBranch: res.previousBranch,
        workspaceKey: res.workspaceKey,
        created: res.created,
        ...(res.head === undefined ? {} : { head: res.head }),
        ...(res.mainHead === undefined ? {} : { mainHead: res.mainHead }),
      } as unknown as Record<string, never>
    },
  })

  const branchMergeTool = defineTool({
    name: 'branch_merge',
    description: 'Merge two LayerFS branches and return either the merged commit ({ branch, commitId, head, mainHead, checkedOut, currentBranch }) or structured conflict details with bounded inline unified diff (patch) and resolutionHint. Omit "target" (or pass your currentBranch) to merge into your active workspace and automatically check out the merged result (passing "into" with an existing mutable branch such as "work" updates that branch in place). Note: "into" cannot target immutable "main", "host-base", or an active subagent branch. Main Agent only.',
    parameters: {
      source: {
        type: 'string',
        required: true,
        description: 'Source branch containing changes to merge.',
      },
      target: {
        type: 'string',
        description: 'Target branch to merge with source (defaults to your currently checked-out branch).',
      },
      into: {
        type: 'string',
        description: 'Optional destination branch name (omit to auto-advance, or pass a mutable branch such as "work" to update it in place; cannot be "main" or "host-base").',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    presentCall: args => presentBranchMergeCall(args),
    presentResult: (_args, result) => presentBranchMergeResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_merge')
      assertMainAgent(binding, 'branch_merge')
      const source = args.source.trim()
      const rawTarget = args.target === undefined ? '' : args.target.trim()
      const target = rawTarget === '' ? binding.branchName : rawTarget
      const rawInto = args.into === undefined ? undefined : args.into.trim()
      const into = rawInto === undefined || rawInto === ''
        ? undefined
        : assertMutableBranchName(rawInto, 'merge into')
      const outcome = await controller.branchMerge(binding, source, target, into, exec.signal)
      if (outcome.status === 'conflict') {
        const currentBranch = outcome.currentBranch ?? binding.branchName
        const rawPatch = outcome.patch
        const boundedPatch = rawPatch !== undefined && rawPatch.length > MAX_BRANCH_DIFF_PATCH_CHARS
          ? `${rawPatch.slice(0, MAX_BRANCH_DIFF_PATCH_CHARS)}\n... [conflict diff truncated; call branch_diff with "path" to inspect full file]`
          : rawPatch
        return {
          status: 'conflict',
          message: outcome.message,
          sourceBranch: outcome.sourceBranch ?? source,
          targetBranch: outcome.targetBranch ?? target,
          currentBranch,
          ...(outcome.mainHead === undefined ? {} : { mainHead: outcome.mainHead }),
          files: outcome.files.map(file => ({
            path: file.path,
            ...(file.line === undefined ? {} : { line: file.line }),
            ...(file.ours === undefined ? {} : { ours: [...file.ours] }),
            ...(file.theirs === undefined ? {} : { theirs: [...file.theirs] }),
            ...(file.detail === undefined ? {} : { detail: file.detail }),
          })),
          ...(boundedPatch === undefined || boundedPatch === '' ? {} : { patch: boundedPatch }),
          resolutionHint: outcome.resolutionHint
            ?? `Active workspace remains on "${currentBranch}". Reconcile the conflicting sections directly on "${currentBranch}", verify checks, and continue.`,
        } as unknown as Record<string, never>
      }
      return {
        status: 'merged',
        commitId: outcome.commitId,
        head: outcome.commitId,
        summary: outcome.summary,
        ...(outcome.branch === undefined ? {} : { branch: outcome.branch }),
        ...(outcome.mainHead === undefined ? {} : { mainHead: outcome.mainHead }),
        ...(outcome.checkedOut === undefined ? {} : { checkedOut: outcome.checkedOut }),
        ...(outcome.currentBranch === undefined ? {} : { currentBranch: outcome.currentBranch }),
      } as unknown as Record<string, never>
    },
  })

  const branchRewindTool = defineTool({
    name: 'branch_rewind',
    description: 'Rewind a LayerFS working branch to an earlier commit and return { branch, commitId, head }. Immutable "main" and "host-base" cannot be rewound. Subagents may only rewind their own assigned branch.',
    parameters: {
      branch: {
        type: 'string',
        required: true,
        description: 'Branch name to rewind.',
      },
      toCommit: {
        type: 'string',
        required: true,
        description: 'Target commit id to rewind to.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    presentCall: args => presentBranchRewindCall(args),
    presentResult: (_args, result) => presentBranchRewindResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_rewind')
      const branch = args.branch.trim()
      if (!binding.isMainAgent && branch !== binding.branchName) {
        throw new BranchPermissionError(
          `Subagent "${binding.sessionId}" may only rewind its own branch "${binding.branchName}", not "${branch}"`,
        )
      }
      assertMutableBranchName(branch, 'rewind')
      const res = await controller.branchRewind(binding, branch, args.toCommit, exec.signal)
      const mainHead = (res as { readonly mainHead?: string | null }).mainHead
      return {
        branch: res.branch,
        commitId: res.commitId,
        head: res.commitId,
        ...(mainHead === undefined ? {} : { mainHead }),
      } as unknown as Record<string, never>
    },
  })

  const branchPublishTool = defineTool({
    name: 'branch_publish',
    description: 'Publish a LayerFS working branch to main with optional CAS optimistic locking (expectedBase from mainHead / expectedHead from branch head). Cannot publish immutable "main" or "host-base". Main Agent only.',
    parameters: {
      branch: {
        type: 'string',
        required: true,
        description: 'Branch name to publish to main.',
      },
      expectedBase: {
        type: 'string',
        description: 'Expected current published main layer id (from mainHead) for optimistic locking.',
      },
      expectedHead: {
        type: 'string',
        description: 'Expected source branch head commit id (from head) for optimistic locking.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    presentCall: args => presentBranchPublishCall(args),
    presentResult: (_args, result) => presentBranchPublishResult(result),
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_publish')
      assertMainAgent(binding, 'branch_publish')
      const branch = assertMutableBranchName(args.branch, 'publish')
      const outcome = await controller.branchPublish(
        binding,
        branch,
        args.expectedBase,
        args.expectedHead,
        exec.signal,
      )
      if (outcome.status === 'head_moved') {
        const head = (outcome as { readonly head?: string | null }).head
        return {
          status: 'head_moved',
          branch,
          message: outcome.message,
          ...(head === undefined ? {} : { head }),
          ...(outcome.mainHead === undefined ? {} : { mainHead: outcome.mainHead }),
        } as unknown as Record<string, never>
      }
      return {
        status: 'published',
        branch,
        layer: outcome.layer,
        commitId: outcome.commitId,
        head: outcome.commitId,
        mainHead: outcome.mainHead !== undefined ? outcome.mainHead : outcome.layer,
      } as unknown as Record<string, never>
    },
  })

  const disposers = [
    ctx.tools.register(branchListTool, { when: ({ agent }) => isBound(agent) }),
    ctx.tools.register(branchDiffTool, { when: ({ agent }) => isBound(agent) }),
    ctx.tools.register(branchCheckoutTool, { when: ({ agent }) => isMainBound(agent) }),
    ctx.tools.register(branchMergeTool, { when: ({ agent }) => isMainBound(agent) }),
    ctx.tools.register(branchRewindTool, { when: ({ agent }) => isBound(agent) }),
    ctx.tools.register(branchPublishTool, { when: ({ agent }) => isMainBound(agent) }),
  ]

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    for (const dispose of disposers) {
      dispose()
    }
  }
}

/** Structural subset of `@deepseek-ai/dsh-system-prompt` assemble context. */
export interface SandboxAssembleContextLike {
  readonly agent?: Agent
  readonly scope?: unknown
  readonly signal?: AbortSignal
}

/** Structural subset of `ctx.systemPrompt` required by cloud-sandbox prompt registration. */
export interface SandboxSystemPromptLike {
  section(section: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: SandboxAssembleContextLike) => string)
    readonly interpolate?: boolean
  }): () => void
  context(context: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: SandboxAssembleContextLike) => string)
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
  getSectionOrder(name: 'TOOL_SUBAGENT'): number
  getContextOrder(name: 'SUBAGENT_DELEGATION'): number
}

const MAIN_AGENT_COW_POLICY_SECTION = [
  'Mayfly Cloud LayerFS CoW subagent isolation (supersedes any generic shared-directory overwrite or disjoint-scope warnings above):',
  '- Every `subagent` or `subagent_fork` call that omits `cwd` automatically forks a dedicated Copy-on-Write LayerFS branch (`subagent-<slug>`) and isolated mount. Subagent edits are isolated on their own CoW branches (never visible on your branch until `branch_merge`), and concurrent `bash` builds, test runs, formatters, and file edits never clobber or lock each other — even when multiple subagents modify the exact same files.',
  '- Execution topology (choose after read-only file inspection):',
  '  1. Single-branch: stay on your active branch when changes span <= 2 tightly coupled files or a strictly sequential pipeline.',
  '  2. Parallel CoW subagents: launch `subagent` calls together in one assistant response (omitting `cwd`) when implementing >= 2 independent features/fixes (both disjoint and overlapping target files are safe), >= 3 modules (write shared interfaces/stubs on your branch first so forks inherit them), or 2-3 competing optimization/synthesis strategies.',
  '- Integration & checkpoints: give each subagent a clear scope and fast targeted test commands, then wait via `wait_agent`. Review finished `subagent-*` branches with `branch_list` / `branch_diff`, integrate every accepted branch via `branch_merge` (overlapping-file conflicts include inline unified `patch` diffs so you can combine both features cleanly), remove temporary scratch files, run full integration verification, and progressively `branch_publish` verified milestones to `main`.',
].join('\n')

const TEAM_LEAD_COW_POLICY_SECTION = [
  'Mayfly Cloud LayerFS CoW Agent Teams override (supersedes `team:policy` and `TOOL_SUBAGENT` shared-filesystem claims above):',
  '- CRITICAL CoW difference: Teammates spawned via `subagent` or `subagent_fork` (ALWAYS omit `cwd`) do NOT share your working directory, and their edits are NOT automatically visible on your branch or to each other. Each teammate automatically receives its own isolated LayerFS Copy-on-Write branch (`subagent-<slug>`) and private mount.',
  '- Overlapping write scopes ARE safe, and NEVER spawn wait-only QA teammates: Because each teammate works on an isolated CoW branch, you may freely split work by independent feature, module group, or competing algorithmic strategy even when teammates modify overlapping files (e.g. shared routers, schemas, compilers, or outputs). Never spawn an idle QA/integration teammate that waits or polls for sibling teammates\' files (its isolated mount will never see them); spawn only active implementation/exploration teammates and run cross-module integration tests yourself AFTER `branch_merge`. Keep coordination lightweight: pass complete self-contained instructions directly in each `subagent` prompt (skip `team_task_*` board ceremony unless multi-stage dependencies require it).',
  '- Mandatory Team Lead integration: After launching 2-4 parallel `subagent` teammates in one response and waiting via `wait_agent` until all teammates finish (`list_agents` shows no `running` descendants), their changes remain on their `subagent-*` branches until you merge them. Inspect with `branch_list` / `branch_diff` and integrate every accepted teammate branch onto your working branch via `branch_merge` (if `status: "conflict"`, read the inline conflict `patch` / `branch_diff` and combine all teammates\' logic on your branch so zero work is lost), remove scratch files, run full verification tests, and export via `sandbox_export` when Host files are expected.',
].join('\n')

const SWARM_COORDINATOR_COW_POLICY_SECTION = [
  'Mayfly Cloud LayerFS CoW Swarm Mode (you are `@coordinator` on the shared message board; supersedes `subagent`/`subagent_fork` delegation instructions):',
  '- Shared board + CoW isolation: Use `swarm`, `post_message`, `read_board`, and `swarm_wait` to coordinate peer workers. `swarm({ action: "add", name: "<role>", brief: "..." })` defaults to `workspace: "share"`, automatically giving each worker an isolated LayerFS Copy-on-Write branch (`subagent-<name>-*`) so concurrent edits, builds, and tests NEVER collide — even when multiple workers edit overlapping files! Pass `workspace: "inherit"` only for read-only researchers/verifiers inspecting your live workspace.',
  '- Peer coordination & zero-token waiting: Workers read and post directly on the shared board (`@all`, `@<peer>`, `@coordinator`) to share interface contracts and progress without routing every message through you. After spawning workers (launch 2-4 independent `swarm({ action: "add" })` calls in one response, or pass `tasks: [...]` for sharded slices), call `swarm_wait({ since: headSeq })` using the latest `headSeq` to sleep at zero token cost until `@coordinator` is mentioned or all workers settle (`woke: "quiescent"`). To request follow-up fixes from a `waiting` worker on its existing CoW branch, post `@<worker> ...` via `post_message` and `swarm_wait` — never `kill` and re-`add` just to continue work.',
  '- Mandatory Coordinator integration: Edits made by `"share"`/`"branch"` workers remain on their `subagent-*` branches until merged! Check `swarm({ action: "status" })` and `branch_diff`, merge every accepted worker branch onto your working branch via `branch_merge` (if `status: "conflict"`, reconcile both workers\' changes cleanly on your branch using the inline conflict `patch` and `branch_diff`), delete temporary scratch files, run full integration verification inside the cloud sandbox, and call `sandbox_export` when Host files are expected.',
].join('\n')

function formatSwarmWorkerPolicySection(
  memberName: string,
  branchName: string,
  workspace: 'share' | 'branch' | 'inherit',
): string {
  const workspaceLine = workspace === 'inherit'
    ? `- Workspace mode "inherit" (branch "${branchName}"): you share your creator's mounted LayerFS workspace for read-only inspection/verification; avoid conflicting writes while peers work.`
    : `- Workspace mode "${workspace}" (isolated CoW branch "${branchName}"): your edits and builds stay isolated on "${branchName}" until \`@coordinator\` runs \`branch_merge\`, and sibling workers' file edits NEVER appear on your disk during your turn (never run \`bash\` \`sleep\` loops waiting for sibling files).`
  return [
    `Mayfly Cloud CoW Swarm worker contract (you are \`@${memberName}\`):`,
    workspaceLine,
    `- Shared message board (\`post_message\`, \`read_board\`, \`swarm_wait\`): Post concise interface contracts, root-cause findings, or completion status via \`post_message\`. Always mention \`@coordinator\` when reporting completion (include \`LayerFS branch: "${branchName}"\`, changed files, and targeted test results), and mention \`@<peer>\` or \`@all\` when coordinating shared interfaces with peers.`,
    '- Fast verification & clean finish: Implement your assigned scope directly, run fast targeted checks (<30s) rather than slow full-repo suites unless requested, await any background job via `job_output({ wait: true, timeout_ms })`, delete temporary debug/scratch files before finishing, and call `swarm_wait({ since })` ONLY when genuinely blocked on another member\'s board reply — otherwise end your turn right after your completion `post_message`.',
  ].join('\n')
}

function formatSubagentWorkerPolicySection(branchName: string): string {
  return [
    `Mayfly Cloud CoW subagent worker contract (branch "${branchName}"):`,
    '- You operate inside an isolated Copy-on-Write LayerFS workspace forked from the parent branch (superseding any shared-directory statement above: your edits stay isolated on this branch until the Lead runs `branch_merge`, and sibling teammates\' edits will NEVER appear in your workspace during your turn). Main-agent-only `branch_checkout`, `branch_merge`, `branch_publish`, `sandbox_import`, and `sandbox_export` are disabled; `branch_list`, `branch_diff`, and own-branch `branch_rewind` remain available.',
    `- Begin your final completion summary with \`LayerFS branch: "${branchName}"\` followed by changed files, targeted test outcomes, and integration notes.`,
    '- Never block on sibling branches: NEVER call `wait_agent` or `bash` `sleep` loops waiting for another teammate\'s module or files to land on disk (they cannot appear on your isolated CoW mount). Verify your assigned scope directly (using minimal local stubs if a sibling module is still unimplemented), delete any temporary debug, scratch, or reproduction files before finishing so your branch diff merges cleanly, and end your turn immediately once your own scope is ready.',
    '- Implement your assigned feature, module, or strategy directly from your prompt (skip `team_task_*` board ceremony unless explicitly requested), avoid modifying read-only test suites unless requested, run fast targeted checks (<30s) rather than full-repository slow suites unless requested, and await any background job you started via `job_output({ wait: true, timeout_ms })` rather than `bash` `sleep` polling.',
  ].join('\n')
}

/**
 * Register role-aware CoW system-prompt policy and dynamic runtime context on
 * `ctx.systemPrompt` for cloud-sandbox-bound Main Agents and Subagents.
 */
export function registerSandboxPromptContributions(
  ctx: Context,
  controller: SandboxBranchController,
): () => void {
  const systemPrompt = (ctx as unknown as { readonly systemPrompt: SandboxSystemPromptLike }).systemPrompt
  const resolveState = (assembleCtx: SandboxAssembleContextLike): SandboxPromptState | undefined => {
    if (assembleCtx.agent === undefined || controller.resolvePromptState === undefined) {
      return undefined
    }
    return controller.resolvePromptState(assembleCtx.agent)
  }

  const disposeSection = systemPrompt.section({
    name: SANDBOX_PROMPT_SECTION_NAME,
    order: systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 10,
    interpolate: false,
    text: assembleCtx => {
      const state = resolveState(assembleCtx)
      if (state === undefined) return ''
      if (state.swarm?.enabled === true) {
        return state.swarm.role === 'coordinator'
          ? SWARM_COORDINATOR_COW_POLICY_SECTION
          : formatSwarmWorkerPolicySection(state.swarm.memberName, state.binding.branchName, state.swarm.workspace)
      }
      if (!state.binding.isMainAgent) {
        return formatSubagentWorkerPolicySection(state.binding.branchName)
      }
      return state.teamEnabled === true
        ? TEAM_LEAD_COW_POLICY_SECTION
        : MAIN_AGENT_COW_POLICY_SECTION
    },
  })

  const disposeContext = systemPrompt.context({
    name: SANDBOX_PROMPT_CONTEXT_NAME,
    order: systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 5,
    interpolate: false,
    required: true,
    text: assembleCtx => {
      const state = resolveState(assembleCtx)
      if (state === undefined) return ''
      if (state.swarm?.enabled === true && state.swarm.role === 'worker') {
        return `Swarm worker context: member="@${state.swarm.memberName}", workspace="${state.swarm.workspace}", branch="${state.binding.branchName}", boardHeadSeq=${String(state.swarm.headSeq)}. Post findings/contracts/completion on the board via post_message (mentioning @coordinator and any relevant @<peer>), delete temporary scratch files before finishing, and finish your turn promptly once verified.`
      }
      if (!state.binding.isMainAgent) {
        return `LayerFS worker context: isolated CoW branch "${state.binding.branchName}" (sibling edits never appear here — never wait/sleep for other teammates' files). Start your final answer with LayerFS branch: "${state.binding.branchName}", keep edits within your assigned scope, remove temporary scratch files before finishing, and finish your turn promptly after targeted verification.`
      }
      const activeList = state.activeSubagentBranches.length === 0
        ? 'none'
        : state.activeSubagentBranches.join(', ')
      if (state.swarm?.enabled === true) {
        const titlePart = state.swarm.title === null ? '' : `, title=${JSON.stringify(state.swarm.title)}`
        const swarmStatus = `LayerFS Swarm state: role="@coordinator"${titlePart}, currentBranch="${state.currentBranch}", publishedMainLayer=${state.publishedLayer ?? 'none'}, workers=${String(state.swarm.workerCount)}, boardHeadSeq=${String(state.swarm.headSeq)}, activeWorkerBranches=[${activeList}].`
        if (state.swarm.workerCount === 0) {
          return [
            swarmStatus,
            `Swarm CoW workflow (0 workers spawned yet): (1) \`bash\`/\`read\`/\`glob\` execute inside the remote cloud sandbox (which starts empty before import), so call \`sandbox_import\` FIRST before running \`ls\`/\`read\` when working on local Host workspace files, then inspect key files/tests and write any shared interface stubs on "${state.currentBranch}" before spawning; (2) decompose the task into 2-4 parallel workers and spawn them together via \`swarm({ action: "add", name: "<role>", brief: "..." })\` (or \`tasks: [...]\` for sharded slices; \`workspace\` defaults to \`"share"\` isolated CoW branches, so overlapping files are safe); (3) call \`swarm_wait({ since: headSeq })\` to sleep at zero token cost until workers report or settle; (4) merge every accepted worker \`subagent-*\` branch onto "${state.currentBranch}" via \`branch_merge\` (reconciling any inline conflict \`patch\`), remove scratch files, run full verification tests, and call \`sandbox_export\` when Host files are expected.`,
          ].join('\n')
        }
        return [
          swarmStatus,
          `Swarm CoW integration reminder: worker edits on \`"share"\`/\`"branch"\` stay on isolated \`subagent-*\` branches until merged onto "${state.currentBranch}". Coordinate via \`post_message\` + \`swarm_wait({ since: ${String(state.swarm.headSeq)} })\`, inspect \`swarm({ action: "status" })\` / \`branch_diff\`, merge accepted worker branches via \`branch_merge\`, delete scratch files, run full integration verification, and \`sandbox_export\` if needed.`,
        ].join('\n')
      }
      const teamSuffix = state.teamEnabled === true ? ', agentTeams=enabled' : ''
      const statusLine = `LayerFS sandbox state: currentBranch="${state.currentBranch}", publishedMainLayer=${state.publishedLayer ?? 'none'}, activeSubagentBranches=[${activeList}]${teamSuffix}.`
      if (state.teamEnabled === true) {
        if (state.spawnedSubagentCount === 0) {
          return [
            statusLine,
            `Agent Teams CoW workflow (0 teammates spawned yet): (1) call \`sandbox_import\` first if local Host workspace files are needed, inspect key files/tests, and write any shared interface stubs on "${state.currentBranch}" before forking; (2) decompose the task into 2-4 parallel workstreams (by independent feature, module group, or competing strategy — overlapping files are safe on isolated CoW branches) and launch ALL \`subagent\` calls together in ONE response (ALWAYS omit \`cwd\`; pass a clear \`name\`, scoped requirements, and a fast targeted check); (3) call \`wait_agent({ timeout_ms: 600000 })\` until all spawned workers complete (\`list_agents\` shows no \`running\` children); (4) teammate edits stay on their \`subagent-*\` branches until merged — run \`branch_list\`, \`branch_diff\`, and \`branch_merge\` onto "${state.currentBranch}" (reconciling any inline conflict \`patch\` so all features/modules work together), remove scratch files, run full verification tests, and call \`sandbox_export\` when Host files are expected.`,
          ].join('\n')
        }
        return [
          statusLine,
          `Agent Teams CoW integration reminder: teammate edits live on isolated \`subagent-*\` branches and are NOT on "${state.currentBranch}" until merged. Wait for any running teammates via \`wait_agent\`, merge every accepted \`subagent-*\` branch onto "${state.currentBranch}" with \`branch_merge\` (combining overlapping changes via its inline conflict \`patch\` and \`branch_diff\`), delete temporary scratch files, run full integration verification, and \`sandbox_export\` if needed.`,
        ].join('\n')
      }
      if (state.spawnedSubagentCount > 0 || state.mainMutationCount >= 3) {
        return statusLine
      }
      return [
        statusLine,
        `Pre-edit topology check: inspect target files with read-only tools first (after \`sandbox_import\` when local Host files are needed). Before multi-file edits, pick the matching topology: stay single-branch on "${state.currentBranch}" for <= 2 coupled files; otherwise dispatch parallel \`subagent\` workers in one message (omit \`cwd\`, define shared interfaces on "${state.currentBranch}" first if needed; both disjoint and overlapping files are safe on CoW branches and reconcile via \`branch_merge\`) when facing >= 2 independent features/fixes, >= 3 modules, or 2-3 competing optimization/hypothesis paths.`,
      ].join('\n')
    },
  })

  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    disposeSection()
    disposeContext()
  }
}

/** Narrow LayerFsBridge subset required by `SubagentBranchCoordinator`. */
export type SubagentBranchBridge = Pick<
  LayerFsBridge,
  'branchFork' | 'workspaceMount' | 'workspaceCommit' | 'workspaceUnmount' | 'branchDiff'
>

/** Options for constructing `SubagentBranchCoordinator`. */
export interface SubagentBranchCoordinatorOptions {
  readonly bridge: SubagentBranchBridge
  readonly registerBinding: (binding: SandboxAgentBinding, parentSessionId?: string) => void
  readonly unregisterBinding: (sessionId: string) => void
  readonly branchPrefix?: string
}

/** Input parameters for spawning an isolated branch and workspace for a subagent. */
export interface SubagentSpawnParams {
  readonly parentBinding: SandboxAgentBinding
  readonly childAgent: Agent
  readonly childLabel?: string
  readonly signal?: AbortSignal
}

/** Options when finalizing a subagent turn. */
export interface SubagentTurnEndOptions {
  readonly message?: string
  readonly includeDiff?: boolean
  readonly unmount?: boolean
  readonly signal?: AbortSignal
}

/** Structured summary produced when a subagent completes a turn on its branch. */
export interface SubagentBranchSummary {
  readonly childSessionId: string
  readonly branchName: string
  readonly parentBranchName: string
  readonly workspaceKey: string
  readonly commit: LayerFsCommitSummary | null
  readonly changedFiles: readonly { readonly path: string, readonly status: string }[]
  readonly summaryText: string
}

interface TrackedSubagentEntry {
  readonly binding: SandboxAgentBinding
  readonly parentBranchName: string
  turnCommitted: boolean
}

interface SubagentBranchHistoryEntry {
  readonly branchName: string
  readonly parentBranchName: string
}

function isBranchAlreadyExistsError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return (
    code === 'Exists'
    || code === 'NameTaken'
    || code === 'AlreadyExists'
    || /already exists|name taken/iu.test(error.message)
  )
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 24)
  return cleaned === '' ? 'worker' : cleaned
}

/**
 * Pure coordinator managing automatic LayerFS branch isolation for spawned
 * subagents: forks a branch from the parent, mounts a dedicated workspace,
 * commits on turn end, and generates a summary attachable to the main Agent.
 */
export class SubagentBranchCoordinator {
  private readonly bridge: SubagentBranchBridge
  private readonly registerBinding: (binding: SandboxAgentBinding, parentSessionId?: string) => void
  private readonly unregisterBinding: (sessionId: string) => void
  private readonly branchPrefix: string
  private readonly tracked = new Map<string, TrackedSubagentEntry>()
  private readonly childBranches = new Map<string, SubagentBranchHistoryEntry>()
  private readonly childQueues = new Map<string, Promise<void>>()
  private generation = 0
  private disposed = false

  constructor(options: SubagentBranchCoordinatorOptions) {
    this.bridge = options.bridge
    this.registerBinding = options.registerBinding
    this.unregisterBinding = options.unregisterBinding
    this.branchPrefix = options.branchPrefix ?? 'subagent'
  }

  /** Fork a child branch from the parent binding (or remount a continuable child's existing branch) and mount a dedicated workspace. */
  async onSubagentSpawn(params: SubagentSpawnParams): Promise<SandboxAgentBinding> {
    if (this.disposed) {
      throw new Error('SubagentBranchCoordinator has been disposed')
    }
    params.signal?.throwIfAborted()
    const capturedGeneration = this.generation
    const childId = String(params.childAgent.id)

    return this.withChildLock(childId, async () => {
      if (this.disposed || this.generation !== capturedGeneration || params.signal?.aborted) {
        throw new Error(`Subagent branch spawn cancelled for "${childId}"`)
      }

      const active = this.tracked.get(childId)
      if (active !== undefined) {
        const refreshed: SandboxAgentBinding = { ...active.binding, agent: params.childAgent }
        this.tracked.set(childId, {
          binding: refreshed,
          parentBranchName: active.parentBranchName,
          turnCommitted: false,
        })
        this.registerBinding(refreshed, params.parentBinding.sessionId)
        return refreshed
      }

      const shortId = sanitizeSlug(childId).slice(0, 12)
      const labelSlug = params.childLabel === undefined ? undefined : sanitizeSlug(params.childLabel)
      const slug = labelSlug === undefined || labelSlug === shortId ? shortId : `${labelSlug}-${shortId}`
      const priorBranch = this.childBranches.get(childId)
      const branchName = priorBranch?.branchName ?? `${this.branchPrefix}-${slug}`
      const parentBranchName = priorBranch?.parentBranchName ?? params.parentBinding.branchName
      const workspaceName = `ws-sub-${shortId}`

      if (priorBranch === undefined) {
        try {
          await this.bridge.workspaceCommit(
            params.parentBinding.workspaceKey,
            `mayfly: pre-subagent checkpoint (${slug})`,
            params.signal,
          )
        } catch (error) {
          if (params.signal?.aborted) {
            throw error
          }
        }
        if (this.disposed || this.generation !== capturedGeneration || params.signal?.aborted) {
          throw new Error(`Subagent branch spawn cancelled for "${childId}"`)
        }

        try {
          await this.bridge.branchFork(branchName, parentBranchName, params.signal)
        } catch (error) {
          if (!isBranchAlreadyExistsError(error)) {
            throw error
          }
        }
        if (this.disposed || this.generation !== capturedGeneration || params.signal?.aborted) {
          throw new Error(`Subagent branch spawn cancelled for "${childId}"`)
        }
        this.childBranches.set(childId, { branchName, parentBranchName })
      }

      const mount = await this.bridge.workspaceMount(branchName, workspaceName, params.signal)
      if (this.disposed || this.generation !== capturedGeneration || params.signal?.aborted) {
        await this.bridge.workspaceUnmount(mount.workspaceKey).catch(() => undefined)
        throw new Error(`Subagent workspace mount cancelled for "${childId}"`)
      }

      const binding: SandboxAgentBinding = {
        sessionId: childId,
        agent: params.childAgent,
        isMainAgent: false,
        hostRoot: params.parentBinding.hostRoot,
        sandboxName: mount.sandboxName,
        branchName,
        workspaceName: mount.workspaceName,
        workspaceKey: mount.workspaceKey,
        workspaceMountPath: mount.mountPath,
      }
      this.tracked.set(childId, { binding, parentBranchName, turnCommitted: false })
      this.registerBinding(binding, params.parentBinding.sessionId)
      return binding
    })
  }

  /** Commit a subagent's workspace at turn end and generate a summary for the main Agent. */
  async onSubagentTurnEnd(
    childSessionId: string,
    options: SubagentTurnEndOptions = {},
  ): Promise<SubagentBranchSummary | null> {
    if (this.disposed) return null
    options.signal?.throwIfAborted()
    return this.withChildLock(childSessionId, async () => {
      if (this.disposed) return null
      options.signal?.throwIfAborted()
      const entry = this.tracked.get(childSessionId)
      if (entry === undefined) return null

      const message = options.message ?? `subagent(${childSessionId}): turn checkpoint`
      const commit = await this.bridge.workspaceCommit(entry.binding.workspaceKey, message, options.signal)
      entry.turnCommitted = true

      let changedFiles: readonly { readonly path: string, readonly status: string }[] = []
      if (options.includeDiff !== false) {
        const diff = await this.bridge.branchDiff(
          entry.parentBranchName,
          entry.binding.branchName,
          undefined,
          options.signal,
        )
        changedFiles = diff.files
      }

      if (options.unmount === true) {
        await this.releaseSubagentUnlocked(childSessionId, {
          unmount: true,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      }

      const commitLine = commit === null ? 'no new commit' : `commit ${commit.id}`
      const filesLine = changedFiles.length === 0
        ? 'no changed files'
        : changedFiles.map(f => `${f.status}: ${f.path}`).join(', ')
      const summaryText = `Subagent branch "${entry.binding.branchName}" (from "${entry.parentBranchName}"): ${commitLine}; ${filesLine}.`

      return {
        childSessionId,
        branchName: entry.binding.branchName,
        parentBranchName: entry.parentBranchName,
        workspaceKey: entry.binding.workspaceKey,
        commit,
        changedFiles,
        summaryText,
      }
    })
  }

  /** Release a subagent binding and optionally commit + unmount its workspace. */
  async releaseSubagent(
    childSessionId: string,
    options: { readonly unmount?: boolean, readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.withChildLock(childSessionId, () => this.releaseSubagentUnlocked(childSessionId, options))
  }

  private async releaseSubagentUnlocked(
    childSessionId: string,
    options: { readonly unmount?: boolean, readonly signal?: AbortSignal },
  ): Promise<void> {
    const entry = this.tracked.get(childSessionId)
    if (entry === undefined) return
    this.tracked.delete(childSessionId)
    this.unregisterBinding(childSessionId)
    if (options.unmount === true) {
      if (!entry.turnCommitted) {
        try {
          await this.bridge.workspaceCommit(
            entry.binding.workspaceKey,
            `subagent(${childSessionId}): final checkpoint`,
            options.signal,
          )
        } catch {
          // Best-effort safety commit before unmount.
        }
      }
      await this.bridge.workspaceUnmount(entry.binding.workspaceKey, options.signal)
    }
  }

  private withChildLock<T>(childSessionId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.childQueues.get(childSessionId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    const cleanup = (): void => {
      if (this.childQueues.get(childSessionId) === tail) {
        this.childQueues.delete(childSessionId)
      }
    }
    const tail = run.then(cleanup, cleanup)
    this.childQueues.set(childSessionId, tail)
    return run
  }

  /** Look up one active subagent binding by session id. */
  getBinding(sessionId: string): SandboxAgentBinding | undefined {
    return this.tracked.get(sessionId)?.binding
  }

  /** List all currently tracked subagent bindings. */
  listBindings(): readonly SandboxAgentBinding[] {
    return [...this.tracked.values()].map(entry => entry.binding)
  }

  /** Dispose the coordinator, retiring stale spawns and unregistering all child bindings. */
  async dispose(options: { readonly unmount?: boolean } = {}): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    const entries = [...this.tracked.entries()]
    this.tracked.clear()
    this.childBranches.clear()
    this.childQueues.clear()
    for (const [sessionId, entry] of entries) {
      this.unregisterBinding(sessionId)
      if (options.unmount === true) {
        await this.bridge.workspaceUnmount(entry.binding.workspaceKey).catch(() => undefined)
      }
    }
  }
}
