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
import { defineTool, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import type {
  LayerFsBranchSummary,
  LayerFsCommitSummary,
  LayerFsMergeOutcome,
  LayerFsPublishOutcome,
  SandboxAgentBinding,
} from './contracts.ts'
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

/** Result of switching or checking out a branch for the active main Agent. */
export interface SandboxBranchCheckoutResult {
  readonly branch: string
  readonly previousBranch: string
  readonly workspaceKey: string
  readonly created: boolean
}

/** Controller seam injected into `registerSandboxBranchTools`. */
export interface SandboxBranchController {
  resolveAgentBinding(agent: Agent): SandboxAgentBinding | undefined
  branchList(binding: SandboxAgentBinding, includeCommits: boolean, signal: AbortSignal): Promise<LayerFsBranchListResult>
  branchDiff(binding: SandboxAgentBinding, from: string, to: string, path: string | undefined, signal: AbortSignal): Promise<LayerFsDiffResult>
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

function serializeBranchSummary(branch: LayerFsBranchSummary): Record<string, unknown> {
  return {
    name: branch.name,
    head: branch.head,
    base: branch.base,
    isMain: branch.isMain,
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
    description: 'List LayerFS branches in the current cloud sandbox project and optionally include per-branch commit history.',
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
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_list')
      const res = await controller.branchList(binding, args.includeCommits === true, exec.signal)
      const commits = res.commits === undefined
        ? undefined
        : Object.fromEntries(
          Object.entries(res.commits).map(([k, list]) => [k, list.map(serializeCommitSummary)]),
        )
      return {
        currentBranch: binding.branchName,
        branches: res.branches.map(serializeBranchSummary),
        ...(commits === undefined ? {} : { commits }),
      } as unknown as Record<string, never>
    },
  })

  const branchDiffTool = defineTool({
    name: 'branch_diff',
    description: 'Show changed files and unified diff between two LayerFS branches.',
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
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_diff')
      const res = await controller.branchDiff(binding, args.from.trim(), args.to.trim(), args.path, exec.signal)
      return {
        from: res.from,
        to: res.to,
        ...(res.path === undefined ? {} : { path: res.path }),
        files: res.files.map(f => ({ path: f.path, status: f.status })),
        patch: res.patch,
      } as unknown as Record<string, never>
    },
  })

  const branchCheckoutTool = defineTool({
    name: 'branch_checkout',
    description: 'Switch the main Agent workspace to another LayerFS branch (optionally creating it from the current branch after committing pending edits). Note: "main" (immutable published line) and "host-base" (immutable Host import baseline) cannot be checked out directly; work on "work" or fork a branch with create: true. Main Agent only.',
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
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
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
      } as unknown as Record<string, never>
    },
  })

  const branchMergeTool = defineTool({
    name: 'branch_merge',
    description: 'Merge two LayerFS branches and return either the merged commit or structured conflict details. Note: "into" cannot target immutable "main" or "host-base". Main Agent only.',
    parameters: {
      source: {
        type: 'string',
        required: true,
        description: 'Source branch containing changes to merge.',
      },
      target: {
        type: 'string',
        required: true,
        description: 'Target branch to merge with source.',
      },
      into: {
        type: 'string',
        description: 'Optional destination branch name (defaults to a fresh merge branch; cannot be "main" or "host-base").',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
    execute: async (args, exec) => {
      const binding = requireBinding(controller, exec.agent, 'branch_merge')
      assertMainAgent(binding, 'branch_merge')
      const source = args.source.trim()
      const target = args.target.trim()
      const rawInto = args.into === undefined ? undefined : args.into.trim()
      const into = rawInto === undefined || rawInto === ''
        ? undefined
        : assertMutableBranchName(rawInto, 'merge into')
      const outcome = await controller.branchMerge(binding, source, target, into, exec.signal)
      if (outcome.status === 'conflict') {
        return {
          status: 'conflict',
          message: outcome.message,
          files: outcome.files.map(file => ({
            path: file.path,
            ...(file.line === undefined ? {} : { line: file.line }),
            ...(file.ours === undefined ? {} : { ours: [...file.ours] }),
            ...(file.theirs === undefined ? {} : { theirs: [...file.theirs] }),
            ...(file.detail === undefined ? {} : { detail: file.detail }),
          })),
        } as unknown as Record<string, never>
      }
      return {
        status: 'merged',
        commitId: outcome.commitId,
        summary: outcome.summary,
        ...(outcome.branch === undefined ? {} : { branch: outcome.branch }),
      } as unknown as Record<string, never>
    },
  })

  const branchRewindTool = defineTool({
    name: 'branch_rewind',
    description: 'Rewind a LayerFS working branch to an earlier commit. Immutable "main" and "host-base" cannot be rewound. Subagents may only rewind their own assigned branch.',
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
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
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
      return {
        branch: res.branch,
        commitId: res.commitId,
      } as unknown as Record<string, never>
    },
  })

  const branchPublishTool = defineTool({
    name: 'branch_publish',
    description: 'Publish a LayerFS working branch to main with optional CAS optimistic locking (expectedBase / expectedHead). Cannot publish immutable "main" or "host-base". Main Agent only.',
    parameters: {
      branch: {
        type: 'string',
        required: true,
        description: 'Branch name to publish to main.',
      },
      expectedBase: {
        type: 'string',
        description: 'Expected current published main layer id (from main.head) for optimistic locking.',
      },
      expectedHead: {
        type: 'string',
        description: 'Expected source branch head commit id (from the branch head) for optimistic locking.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value, null, 2)),
    },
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
        return {
          status: 'head_moved',
          message: outcome.message,
        } as unknown as Record<string, never>
      }
      return {
        status: 'published',
        layer: outcome.layer,
        commitId: outcome.commitId,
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
  private generation = 0
  private disposed = false

  constructor(options: SubagentBranchCoordinatorOptions) {
    this.bridge = options.bridge
    this.registerBinding = options.registerBinding
    this.unregisterBinding = options.unregisterBinding
    this.branchPrefix = options.branchPrefix ?? 'subagent'
  }

  /** Fork a child branch from the parent binding and mount a dedicated workspace. */
  async onSubagentSpawn(params: SubagentSpawnParams): Promise<SandboxAgentBinding> {
    if (this.disposed) {
      throw new Error('SubagentBranchCoordinator has been disposed')
    }
    params.signal?.throwIfAborted()
    const capturedGeneration = this.generation
    const childId = String(params.childAgent.id)
    const shortId = sanitizeSlug(childId).slice(0, 12)
    const labelSlug = params.childLabel === undefined ? undefined : sanitizeSlug(params.childLabel)
    const slug = labelSlug === undefined || labelSlug === shortId ? shortId : `${labelSlug}-${shortId}`
    const branchName = `${this.branchPrefix}-${slug}`
    const workspaceName = `ws-sub-${shortId}`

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

    await this.bridge.branchFork(branchName, params.parentBinding.branchName, params.signal)
    if (this.disposed || this.generation !== capturedGeneration || params.signal?.aborted) {
      throw new Error(`Subagent branch spawn cancelled for "${childId}"`)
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
    this.tracked.set(childId, { binding, parentBranchName: params.parentBinding.branchName })
    this.registerBinding(binding, params.parentBinding.sessionId)
    return binding
  }

  /** Commit a subagent's workspace at turn end and generate a summary for the main Agent. */
  async onSubagentTurnEnd(
    childSessionId: string,
    options: SubagentTurnEndOptions = {},
  ): Promise<SubagentBranchSummary | null> {
    if (this.disposed) return null
    options.signal?.throwIfAborted()
    const entry = this.tracked.get(childSessionId)
    if (entry === undefined) return null

    const message = options.message ?? `subagent(${childSessionId}): turn checkpoint`
    const commit = await this.bridge.workspaceCommit(entry.binding.workspaceKey, message, options.signal)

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
      await this.releaseSubagent(childSessionId, { unmount: true, ...(options.signal === undefined ? {} : { signal: options.signal }) })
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
  }

  /** Release a subagent binding and optionally unmount its workspace. */
  async releaseSubagent(
    childSessionId: string,
    options: { readonly unmount?: boolean, readonly signal?: AbortSignal } = {},
  ): Promise<void> {
    const entry = this.tracked.get(childSessionId)
    if (entry === undefined) return
    this.tracked.delete(childSessionId)
    this.unregisterBinding(childSessionId)
    if (options.unmount === true) {
      await this.bridge.workspaceUnmount(entry.binding.workspaceKey, options.signal)
    }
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
    for (const [sessionId, entry] of entries) {
      this.unregisterBinding(sessionId)
      if (options.unmount === true) {
        await this.bridge.workspaceUnmount(entry.binding.workspaceKey).catch(() => undefined)
      }
    }
  }
}
