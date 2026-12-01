/**
 * Shared-message-board Swarm Mode (`swarm`, `post_message`, `read_board`,
 * `swarm_wait`) for the `mayfly-cloud` preset, combining peer-to-peer `@mention`
 * coordination and zero-token reactive waiting with LayerFS 2.0 Copy-on-Write
 * branch isolation.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/swarm
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import { createUserMessage, HarnessError, type ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentActivation, SubagentRuntime } from '@deepseek-ai/dsh-subagent'
import {
  defineTool,
  ToolContextUnavailableError,
  type InferArgs,
  type ParameterSchemaSpec,
} from '@deepseek-ai/dsh-tools'

/** Canonical names of the 4 Swarm collaboration tools in `mayfly-cloud`. */
export const SANDBOX_SWARM_TOOL_NAMES = [
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
] as const

/** Legacy hierarchical delegation tools hidden when Swarm Mode is active on a Session. */
export const SWARM_HIDDEN_DELEGATION_TOOLS = [
  'subagent',
  'subagent_fork',
  'wait_agent',
  'send_message',
  'list_agents',
  'list_subagent_models',
] as const

/** Workspace isolation mode for a Swarm worker inside `mayfly-cloud`. */
export type SwarmWorkspaceMode = 'share' | 'branch' | 'inherit'

/** Lifecycle state of a Swarm member on the shared message board. */
export type SwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed'

/** Stable machine-readable error codes emitted by Swarm tools. */
export type SwarmErrorCode =
  | 'SWARM_INVALID_ARGS'
  | 'SWARM_FORBIDDEN'
  | 'SWARM_NOT_FOUND'
  | 'SWARM_CONFLICT'
  | 'SWARM_BUSY'
  | 'SWARM_UNAVAILABLE'

/** Structured HarnessError raised by Swarm operations. */
export class SwarmError extends HarnessError {
  override readonly code: SwarmErrorCode

  constructor(code: SwarmErrorCode, message: string, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'SwarmError'
    this.code = code
  }
}

/** Immutable message posted on the Swarm shared message board. */
export interface SwarmBoardMessage {
  readonly seq: number
  readonly author: string
  readonly text: string
  readonly mentions: readonly string[]
  readonly createdAt: number
}

/** Public roster snapshot entry for one Swarm member. */
export interface SwarmMemberSnapshot {
  readonly name: string
  readonly role: 'coordinator' | 'worker'
  readonly model: string | null
  readonly state: SwarmMemberState
  readonly workspace: SwarmWorkspaceMode
  readonly branch: string | null
  readonly addedBy: string | null
  readonly lastPostSeq: number | null
}

/** Pre-registered spawn metadata consumed by `MayflySandboxService.handleAgentCreated`. */
export interface PendingSwarmChildSpawn {
  readonly rootSessionId: string
  readonly parentSessionId: string
  readonly rosterName: string
  readonly workspaceMode: SwarmWorkspaceMode
}

/** Resolved Swarm identity for a live Agent (either Coordinator or Worker). */
export interface SwarmActorResolution {
  readonly rootSessionId: string
  readonly sessionId: string
  readonly name: string
  readonly role: 'coordinator' | 'worker'
  readonly workspace: SwarmWorkspaceMode
  readonly branch: string | null
  readonly swarmTitle: string | null
  readonly headSeq: number
  readonly workerCount: number
  readonly activeWorkerBranches: readonly string[]
}

/** Host dependencies injected into `SandboxSwarmCoordinator`. */
export interface SandboxSwarmCoordinatorOptions {
  readonly hostCtx: Context
  readonly isCloudSessionBound: (sessionId: string) => boolean
  readonly resolveRootSessionId: (sessionId: string) => string | undefined
  readonly resolveBranchForSession: (sessionId: string) => string | null
  readonly checkpointWorkerWorkspace?: (childSessionId: string, signal: AbortSignal) => Promise<void>
  readonly releaseKilledWorkerWorkspace?: (childSessionId: string, signal: AbortSignal) => Promise<void>
  readonly now?: () => number
}

interface ModelRoute {
  readonly provider: string
  readonly model: string
}

interface SwarmWorkerRecord {
  readonly sessionId: string
  readonly name: string
  readonly catalogName: string
  readonly addedBy: string
  readonly addedBySessionId: string
  readonly workspace: SwarmWorkspaceMode
  branch: string | null
  modelRoute: ModelRoute | null
  state: SwarmMemberState
  lastSeenSeq: number
  lastPostSeq: number | null
  lastAutoWakeSeq: number
  activeRuns: number
  activation: SubagentActivation | null
}

interface ParkedSwarmWaiter {
  readonly id: string
  readonly memberName: string
  readonly sessionId: string
  readonly since: number
  readonly mentionsOnly: boolean
  readonly settle: (outcome: SwarmWaitOutcome) => void
  readonly fail: (error: Error) => void
}

interface SwarmWaitOutcome {
  readonly woke: 'message' | 'quiescent'
  readonly headSeq: number
  readonly messages: readonly SwarmBoardMessage[]
  readonly roster: readonly SwarmMemberSnapshot[]
  readonly note?: string
}

interface SwarmSessionRecord {
  readonly rootSessionId: string
  enabled: boolean
  title: string | null
  headSeq: number
  readonly messages: SwarmBoardMessage[]
  coordinatorModel: ModelRoute | null
  coordinatorLastSeenSeq: number
  coordinatorLastPostSeq: number | null
  coordinatorLastAutoWakeSeq: number
  readonly workers: Map<string, SwarmWorkerRecord>
  readonly workerBySessionId: Map<string, SwarmWorkerRecord>
  readonly takenCatalogNames: Set<string>
  readonly parkedWaiters: Map<string, ParkedSwarmWaiter>
}

interface LlmProviderLike {
  readonly id: string
  readonly name: string
}

interface LlmModelLike {
  readonly id: string
  readonly name: string
  readonly description?: string
}

interface LlmServiceLike {
  listProviders(): readonly LlmProviderLike[]
  listModels(providerId: string): Promise<readonly LlmModelLike[]>
}

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/u
const MENTION_RE = /(?:^|(?<=[^a-zA-Z0-9_-]))@([a-z0-9][a-z0-9_-]{0,23})\b/giu
const DEFAULT_BOARD_LIMIT = 20
const MAX_BOARD_LIMIT = 100
const MAX_SWARM_BATCH_ADD = 16

/** Extract normalized, deduplicated `@mention` handles from board message text. */
export function parseBoardMentions(text: string): readonly string[] {
  const seen = new Set<string>()
  for (const match of text.matchAll(MENTION_RE)) {
    const raw = match[1]!.toLowerCase()
    const normalized = raw === 'lead' ? 'coordinator' : raw
    seen.add(normalized)
  }
  return [...seen]
}

/** Validate a Swarm worker roster name against naming and reservation rules. */
export function validateSwarmWorkerName(raw: string): string {
  const trimmed = raw.trim()
  if (!WORKER_NAME_RE.test(trimmed)) {
    throw new SwarmError(
      'SWARM_INVALID_ARGS',
      `Invalid worker name "${raw}": use 1-24 lowercase characters from [a-z0-9_-] starting with a letter or digit`,
    )
  }
  if (
    trimmed === 'all'
    || trimmed === 'lead'
    || trimmed === 'coordinator'
    || trimmed.startsWith('coordinator-')
  ) {
    throw new SwarmError(
      'SWARM_INVALID_ARGS',
      `Worker name "${trimmed}" is reserved; choose a descriptive worker name`,
    )
  }
  return trimmed
}

function toCatalogAgentName(rosterName: string, taken: Set<string>): string {
  const hyphensOnly = rosterName.replace(/_/gu, '-').replace(/[^a-z0-9-]/gu, '')
  const letterStart = /^[a-z]/u.test(hyphensOnly) ? hyphensOnly : `w-${hyphensOnly}`
  const base = (letterStart === 'lead' ? 'w-lead' : letterStart).slice(0, 26).replace(/-+$/u, '') || 'worker'
  if (!taken.has(base)) {
    taken.add(base)
    return base
  }
  let idx = 2
  while (taken.has(`${base}-${String(idx)}`)) {
    idx += 1
  }
  const candidate = `${base}-${String(idx)}`
  taken.add(candidate)
  return candidate
}

function formatRoute(route: ModelRoute | null | undefined): string | null {
  if (route === null || route === undefined) return null
  return `${route.provider}/${route.model}`
}

function resolveAgentCurrentRoute(agent: Agent | undefined): ModelRoute | null {
  if (agent === undefined) return null
  const modelApi = (agent as unknown as {
    readonly model?: { current?: () => { readonly provider?: string, readonly model?: string } | undefined }
    readonly options?: { readonly provider?: string, readonly model?: string }
  })
  const selected = typeof modelApi.model?.current === 'function' ? modelApi.model.current() : undefined
  const provider = selected?.provider ?? modelApi.options?.provider
  const model = selected?.model ?? modelApi.options?.model
  if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') {
    return { provider, model }
  }
  return null
}

function parseModelSpecifier(raw: string, fallbackProvider: string | undefined): ModelRoute {
  const trimmed = raw.trim()
  if (trimmed === '') {
    throw new SwarmError('SWARM_INVALID_ARGS', 'model must be a non-empty model id or "provider/model" route')
  }
  const slashIndex = trimmed.indexOf('/')
  if (slashIndex > 0 && slashIndex < trimmed.length - 1) {
    return {
      provider: trimmed.slice(0, slashIndex),
      model: trimmed.slice(slashIndex + 1),
    }
  }
  if (slashIndex === 0 || slashIndex === trimmed.length - 1) {
    throw new SwarmError('SWARM_INVALID_ARGS', `Invalid model route "${trimmed}"; expected "provider/model"`)
  }
  if (fallbackProvider === undefined || fallbackProvider === '') {
    throw new SwarmError(
      'SWARM_INVALID_ARGS',
      `Model "${trimmed}" requires an explicit "provider/model" route when the caller has no active provider`,
    )
  }
  return { provider: fallbackProvider, model: trimmed }
}

function formatTextBlock(text: string): ContentBlock[] {
  return [{ type: 'text', text }]
}

function buildWorkerBootstrapPrompt(params: {
  readonly workerName: string
  readonly addedBy: string
  readonly workspace: SwarmWorkspaceMode
  readonly boardSeq: number
  readonly assignmentText: string
  readonly isForked: boolean
}): string {
  const workspaceGuidance = params.workspace === 'inherit'
    ? 'Workspace mode: "inherit" (sharing your creator\'s mounted LayerFS workspace — inspect files/tests carefully and avoid conflicting concurrent writes).'
    : `Workspace mode: "${params.workspace}" (isolated Copy-on-Write LayerFS branch — your edits and builds never clobber peers; delete temporary scratch files before finishing so coordinator can \`branch_merge\` cleanly).`
  const historyNote = params.isForked
    ? 'You were forked from an existing member\'s conversation history and build directly on those completed turns.'
    : 'You started with a fresh conversation context; use `read_board` if you need earlier Swarm board messages.'
  return [
    `[Swarm Worker Assignment — you are @${params.workerName}, added by @${params.addedBy}]`,
    workspaceGuidance,
    historyNote,
    '',
    `Board message #${String(params.boardSeq)} (@${params.addedBy}):`,
    params.assignmentText,
    '',
    'Swarm collaboration protocol:',
    `- Post key interface contracts, blocking questions, or completion status on the shared board via \`post_message\` (always @mention \`@${params.addedBy}\` when reporting completion, or \`@<peer>\` / \`@all\` when coordinating with peers; include your LayerFS branch name and changed files).`,
    `- Only call \`swarm_wait({ since: ${String(params.boardSeq)} })\` if you genuinely cannot finish without a reply from another member; otherwise finish your turn right after posting your completion message on the board.`,
  ].join('\n')
}

function buildBoardWakeupPrompt(
  recipientName: string,
  headSeq: number,
  unreadMessages: readonly SwarmBoardMessage[],
  quiescentNote?: string,
): string {
  const formatted = unreadMessages.map(
    msg => `#${String(msg.seq)} @${msg.author}: ${msg.text}`,
  )
  const lines = [
    `[Swarm board wakeup for @${recipientName} — headSeq=${String(headSeq)}]`,
    ...(formatted.length > 0 ? formatted : ['(No new board messages)']),
  ]
  if (quiescentNote !== undefined) {
    lines.push('', quiescentNote)
  }
  lines.push(
    '',
    recipientName === 'coordinator'
      ? `Use \`read_board({ since: ${String(headSeq)} })\` or \`swarm({ action: "status" })\` if needed, merge ready worker \`subagent-*\` branches via \`branch_merge\`, or post follow-ups via \`post_message\` + \`swarm_wait({ since: <latestSeq> })\`.`
      : `Address the board message(s) above, then post your update via \`post_message\` (mentioning \`@coordinator\` or the relevant \`@<peer>\`).`,
  )
  return lines.join('\n')
}

const SWARM_TOOL_PARAMETERS = {
  action: {
    type: 'string',
    required: true,
    enum: ['status', 'models', 'add', 'model', 'kill', 'title'] as const,
    description: 'Swarm management action: status, models, add, model, kill, or title.',
  },
  title: {
    type: 'string',
    description: 'Short title for the swarm (for action: "title", coordinator only).',
  },
  name: {
    type: 'string',
    description: 'Worker roster name (1-24 lowercase [a-z0-9_-], starting with a letter or digit; not all/coordinator), or base name when tasks or n > 1 is set.',
  },
  brief: {
    type: 'string',
    description: 'Assignment posted publicly on the board as @<worker> for action: "add" — state what it owns, what tests to run, and what done looks like.',
  },
  tasks: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional per-worker slice targets for action: "add", spawning <name>-1 .. <name>-<k> in parallel, each combined with brief.',
  },
  n: {
    type: 'integer',
    description: 'Optional number of homogeneous copies (<name>-1 .. <name>-<n>) for action: "add" (default: 1).',
  },
  fork: {
    type: 'string',
    description: 'Optional member name (or "coordinator") whose conversation history the new worker forks from instead of starting fresh.',
  },
  model: {
    type: 'string',
    description: 'Optional model route ("provider/model" or model id) for action: "add" or "model". Omit on "add" to inherit your own model.',
  },
  workspace: {
    type: 'string',
    enum: ['share', 'branch', 'inherit'] as const,
    description: 'Workspace mode for action: "add". Defaults to "share" in mayfly-cloud (giving each worker an isolated LayerFS CoW branch so concurrent edits/builds never collide); "branch" also isolates on a CoW branch; "inherit" shares your live workspace for read-only verifiers/researchers.',
  },
  all: {
    type: 'boolean',
    description: 'For action: "models": list every advertised model rather than only the current route.',
  },
} as const satisfies ParameterSchemaSpec

const POST_MESSAGE_PARAMETERS = {
  text: {
    type: 'string',
    required: true,
    description: 'Message to post on the shared Swarm board. Use @<worker>, @coordinator, or @all to wake or notify members.',
  },
} as const satisfies ParameterSchemaSpec

const READ_BOARD_PARAMETERS = {
  since: {
    type: 'integer',
    description: 'Return oldest messages strictly after this sequence number (seq > since).',
  },
  limit: {
    type: 'integer',
    description: 'Maximum number of messages to return (1..100, default: 20).',
  },
  seqs: {
    type: 'array',
    items: { type: 'integer' },
    description: 'Return exact messages matching these sequence numbers, ignoring since and limit.',
  },
  status: {
    type: 'boolean',
    description: 'When true, return the live Swarm member roster and headSeq instead of messages.',
  },
} as const satisfies ParameterSchemaSpec

const SWARM_WAIT_PARAMETERS = {
  since: {
    type: 'integer',
    required: true,
    description: 'Wake for messages after this sequence number (pass the last seq/headSeq you have seen, or 0 for the whole board).',
  },
  mentions_only: {
    type: 'boolean',
    description: 'Wake only when a message mentions you (@<your-name>) or @all (default: true). Pass false to wake on any message posted by another member.',
  },
} as const satisfies ParameterSchemaSpec

export type SwarmToolArgs = InferArgs<typeof SWARM_TOOL_PARAMETERS>

/**
 * Per-Host coordinator owning Swarm rosters, shared message boards, parked
 * zero-token `swarm_wait` promises, quiescence detection, and native
 * `ctx.subagents` worker lifecycles for `mayfly-cloud` sessions.
 */
export class SandboxSwarmCoordinator {
  private readonly hostCtx: Context
  private readonly isCloudSessionBound: (sessionId: string) => boolean
  private readonly resolveRootSessionId: (sessionId: string) => string | undefined
  private readonly resolveBranchForSession: (sessionId: string) => string | null
  private readonly checkpointWorkerWorkspace: ((childSessionId: string, signal: AbortSignal) => Promise<void>) | undefined
  private readonly releaseKilledWorkerWorkspace: ((childSessionId: string, signal: AbortSignal) => Promise<void>) | undefined
  private readonly now: () => number

  private readonly sessions = new Map<string, SwarmSessionRecord>()
  private readonly workerSessionToRoot = new Map<string, string>()
  private readonly pendingSpawns = new Map<string, PendingSwarmChildSpawn>()
  private readonly restrictionDisposers = new Map<string, Array<() => void>>()
  private disposed = false

  constructor(options: SandboxSwarmCoordinatorOptions) {
    this.hostCtx = options.hostCtx
    this.isCloudSessionBound = options.isCloudSessionBound
    this.resolveRootSessionId = options.resolveRootSessionId
    this.resolveBranchForSession = options.resolveBranchForSession
    this.checkpointWorkerWorkspace = options.checkpointWorkerWorkspace
    this.releaseKilledWorkerWorkspace = options.releaseKilledWorkerWorkspace
    this.now = options.now ?? Date.now
  }

  /** Enable, disable, or retitle Swarm Mode for a root cloud Session. */
  configureSession(
    rootSessionId: string,
    options: { readonly enabled: boolean, readonly title?: string | undefined },
  ): void {
    if (this.disposed) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'SandboxSwarmCoordinator has been disposed')
    }
    let record = this.sessions.get(rootSessionId)
    if (!options.enabled) {
      if (record !== undefined) {
        record.enabled = false
        this.abortWaiters(record, new SwarmError('SWARM_UNAVAILABLE', 'Swarm Mode was disabled for this session'))
      }
      this.clearAgentRestrictions(rootSessionId)
      return
    }
    if (record === undefined) {
      record = {
        rootSessionId,
        enabled: true,
        title: options.title?.trim() || null,
        headSeq: 0,
        messages: [],
        coordinatorModel: null,
        coordinatorLastSeenSeq: 0,
        coordinatorLastPostSeq: null,
        coordinatorLastAutoWakeSeq: 0,
        workers: new Map(),
        workerBySessionId: new Map(),
        takenCatalogNames: new Set(),
        parkedWaiters: new Map(),
      }
      this.sessions.set(rootSessionId, record)
    } else {
      record.enabled = true
      if (options.title !== undefined) {
        const trimmed = options.title.trim()
        record.title = trimmed === '' ? null : trimmed
      }
    }
    const liveRoot = this.getLiveAgent(rootSessionId)
    if (liveRoot !== undefined) {
      this.applyAgentToolRestrictions(liveRoot)
    }
  }

  /** Whether Swarm Mode is enabled on the given Session (root or worker descendant). */
  isSwarmEnabled(sessionId: string): boolean {
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return false
    return this.sessions.get(rootId)?.enabled === true
  }

  /** Whether the given live Agent participates in an active cloud Swarm Session. */
  isSwarmAgent(agent: Agent | undefined): boolean {
    if (agent === undefined || this.disposed) return false
    return this.resolveActor(agent) !== undefined
  }

  /** Resolve Swarm role, roster name, and summary metadata for a bound cloud Agent. */
  resolveActor(agent: Agent): SwarmActorResolution | undefined {
    if (this.disposed) return undefined
    const sessionId = String(agent.id)
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return undefined
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) return undefined
    if (!this.isCloudSessionBound(sessionId) && !this.isCloudSessionBound(rootId)) {
      return undefined
    }

    const activeWorkerBranches = [...record.workers.values()]
      .filter(w => w.state !== 'killed' && w.workspace !== 'inherit' && w.branch !== null)
      .map(w => w.branch!)
      .sort((a, b) => a.localeCompare(b))

    if (sessionId === rootId) {
      return {
        rootSessionId: rootId,
        sessionId,
        name: 'coordinator',
        role: 'coordinator',
        workspace: 'inherit',
        branch: this.resolveBranchForSession(sessionId),
        swarmTitle: record.title,
        headSeq: record.headSeq,
        workerCount: record.workers.size,
        activeWorkerBranches,
      }
    }

    const worker = record.workerBySessionId.get(sessionId)
    if (worker === undefined || worker.state === 'killed') return undefined
    return {
      rootSessionId: rootId,
      sessionId,
      name: worker.name,
      role: 'worker',
      workspace: worker.workspace,
      branch: worker.branch ?? this.resolveBranchForSession(sessionId),
      swarmTitle: record.title,
      headSeq: record.headSeq,
      workerCount: record.workers.size,
      activeWorkerBranches,
    }
  }

  /** Consume pending child-spawn metadata during `handleAgentCreated`. */
  consumePendingSpawn(childSessionId: string): PendingSwarmChildSpawn | undefined {
    const spec = this.pendingSpawns.get(childSessionId)
    if (spec !== undefined) {
      this.pendingSpawns.delete(childSessionId)
    }
    return spec
  }

  /** Peek at a worker's workspace mode (also used when cold-resuming a continuable Swarm worker). */
  getWorkerWorkspaceMode(childSessionId: string): { readonly rosterName: string, readonly workspace: SwarmWorkspaceMode } | undefined {
    const rootId = this.workerSessionToRoot.get(childSessionId)
    if (rootId === undefined) return undefined
    const worker = this.sessions.get(rootId)?.workerBySessionId.get(childSessionId)
    if (worker === undefined) return undefined
    return { rosterName: worker.name, workspace: worker.workspace }
  }

  /** Record the resolved LayerFS branch name for a spawned/resumed Swarm worker. */
  recordWorkerBranch(childSessionId: string, branchName: string): void {
    const rootId = this.workerSessionToRoot.get(childSessionId)
    if (rootId === undefined) return
    const worker = this.sessions.get(rootId)?.workerBySessionId.get(childSessionId)
    if (worker !== undefined) {
      worker.branch = branchName
    }
  }

  /** Hook called when any Agent is created in the Host registry. */
  onAgentCreated(agent: Agent): void {
    if (this.disposed) return
    const sessionId = String(agent.id)
    if (this.isSwarmEnabled(sessionId)) {
      this.applyAgentToolRestrictions(agent)
    }
  }

  /** Hook called when a live Agent disposes, cleaning up per-instance restriction disposers. */
  onAgentDisposed(sessionId: string): void {
    this.clearAgentRestrictions(sessionId)
  }

  /** Hook called when a bound Agent finishes a turn (`agent/turn-end`). */
  onAgentTurnEnd(sessionId: string): void {
    if (this.disposed) return
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) return

    if (sessionId !== rootId) {
      const worker = record.workerBySessionId.get(sessionId)
      if (worker !== undefined && worker.state !== 'killed') {
        if (worker.activeRuns > 0) {
          worker.activeRuns -= 1
        }
        if (worker.activeRuns === 0 && !this.isMemberParked(record, worker.name)) {
          worker.state = 'waiting'
        }
      }
    }

    queueMicrotask(() => {
      if (this.disposed) return
      const current = this.sessions.get(rootId)
      if (current === undefined || !current.enabled) return
      this.settlePostTurnTransitions(current, sessionId)
    })
  }

  /** Clean up Swarm state when its root cloud Session unbinds. */
  unbindRootSession(rootSessionId: string): void {
    const record = this.sessions.get(rootSessionId)
    if (record === undefined) return
    this.sessions.delete(rootSessionId)
    this.clearAgentRestrictions(rootSessionId)
    this.abortWaiters(record, new SwarmError('SWARM_UNAVAILABLE', `Swarm session "${rootSessionId}" ended`))
    for (const worker of record.workers.values()) {
      this.workerSessionToRoot.delete(worker.sessionId)
      this.pendingSpawns.delete(worker.sessionId)
      this.clearAgentRestrictions(worker.sessionId)
    }
  }

  /** Dispose all Swarm sessions, pending spawns, restrictions, and parked waiters. */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const rootId of [...this.sessions.keys()]) {
      this.unbindRootSession(rootId)
    }
    this.pendingSpawns.clear()
    for (const sessionId of [...this.restrictionDisposers.keys()]) {
      this.clearAgentRestrictions(sessionId)
    }
  }

  /** Execute one `swarm` tool action (`status`, `models`, `add`, `model`, `kill`, `title`). */
  async executeSwarm(
    agent: Agent,
    args: SwarmToolArgs,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted()
    const { record, actor } = this.requireSwarmActor(agent, 'swarm')
    switch (args.action) {
      case 'status':
        return this.buildStatusPayload(record)
      case 'models':
        return this.executeModels(record, agent, args.all === true, signal)
      case 'title': {
        if (actor.role !== 'coordinator') {
          throw new SwarmError('SWARM_FORBIDDEN', 'Only coordinator may set the swarm title')
        }
        const trimmed = (args.title ?? '').trim()
        if (trimmed === '') {
          throw new SwarmError('SWARM_INVALID_ARGS', 'action "title" requires a non-empty title string')
        }
        record.title = trimmed
        return {
          action: 'title',
          title: record.title,
          headSeq: record.headSeq,
        }
      }
      case 'add':
        return this.executeAdd(record, actor, agent, args, signal)
      case 'model':
        return this.executeModelSwitch(record, actor, agent, args, signal)
      case 'kill':
        return this.executeKill(record, actor, args, signal)
    }
  }

  /** Post a message to the shared Swarm board and wake matching parked or waiting members. */
  async postMessage(
    agent: Agent,
    rawText: string,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted()
    const { record, actor } = this.requireSwarmActor(agent, 'post_message')
    const text = rawText.trim()
    if (text === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'post_message requires non-empty message text')
    }
    const msg = this.appendBoardMessage(record, actor.name, text)
    this.markMemberSeen(record, actor.name, msg.seq)
    this.markMemberPosted(record, actor.name, msg.seq)

    const wokenParked = this.wakeMatchingParkedWaiters(record, msg)
    const wokenIdle = await this.wakeMentionedIdleMembers(record, agent, actor.name, msg, wokenParked, signal)

    return {
      seq: msg.seq,
      author: msg.author,
      mentions: msg.mentions,
      headSeq: record.headSeq,
      woken: [...new Set([...wokenParked, ...wokenIdle])],
    }
  }

  /** Read messages (or roster status) from the shared Swarm board. */
  readBoard(
    agent: Agent,
    options: {
      readonly since?: number | undefined
      readonly limit?: number | undefined
      readonly seqs?: readonly number[] | undefined
      readonly status?: boolean | undefined
    },
  ): Record<string, unknown> {
    const { record, actor } = this.requireSwarmActor(agent, 'read_board')
    if (options.status === true) {
      return this.buildStatusPayload(record)
    }
    const limit = options.limit ?? DEFAULT_BOARD_LIMIT
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BOARD_LIMIT) {
      throw new SwarmError('SWARM_INVALID_ARGS', `limit must be an integer between 1 and ${String(MAX_BOARD_LIMIT)}`)
    }

    if (options.seqs !== undefined) {
      const requested = new Set(options.seqs)
      const selected = record.messages.filter(m => requested.has(m.seq))
      const maxSeq = selected.at(-1)?.seq ?? 0
      if (maxSeq > 0) {
        this.markMemberSeen(record, actor.name, maxSeq)
      }
      return {
        headSeq: record.headSeq,
        count: selected.length,
        messages: selected,
      }
    }

    if (options.since !== undefined) {
      if (!Number.isSafeInteger(options.since) || options.since < 0) {
        throw new SwarmError('SWARM_INVALID_ARGS', 'since must be a non-negative integer sequence number')
      }
      const after = record.messages.filter(m => m.seq > options.since!)
      const page = after.slice(0, limit)
      const seenTo = page.at(-1)?.seq ?? Math.min(options.since, record.headSeq)
      this.markMemberSeen(record, actor.name, seenTo)
      return {
        headSeq: record.headSeq,
        since: options.since,
        hasMore: after.length > page.length,
        count: page.length,
        messages: page,
      }
    }

    const recent = record.messages.slice(-limit)
    this.markMemberSeen(record, actor.name, record.headSeq)
    return {
      headSeq: record.headSeq,
      count: recent.length,
      messages: recent,
    }
  }

  /**
   * Park the caller with zero LLM token consumption until a matching board post
   * arrives after `since` (or immediately return if a matching post already arrived
   * or no other Swarm members are currently working).
   */
  async waitForBoard(
    agent: Agent,
    options: { readonly since: number, readonly mentionsOnly: boolean },
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    signal.throwIfAborted()
    const { record, actor } = this.requireSwarmActor(agent, 'swarm_wait')
    const { since, mentionsOnly } = options
    if (!Number.isSafeInteger(since) || since < 0) {
      throw new SwarmError('SWARM_INVALID_ARGS', 'since must be a non-negative integer sequence number')
    }

    const alreadyMatching = this.matchingMessagesSince(record, actor.name, since, mentionsOnly)
    if (alreadyMatching.length > 0) {
      this.markMemberSeen(record, actor.name, record.headSeq)
      return {
        woke: 'message',
        headSeq: record.headSeq,
        messages: record.messages.filter(m => m.seq > since),
        roster: this.snapshotMembers(record),
      }
    }

    if (actor.role === 'worker' && actor.workspace !== 'inherit' && this.checkpointWorkerWorkspace !== undefined) {
      await this.checkpointWorkerWorkspace(actor.sessionId, signal)
      signal.throwIfAborted()
      const recheckMatching = this.matchingMessagesSince(record, actor.name, since, mentionsOnly)
      if (recheckMatching.length > 0) {
        this.markMemberSeen(record, actor.name, record.headSeq)
        return {
          woke: 'message',
          headSeq: record.headSeq,
          messages: record.messages.filter(m => m.seq > since),
          roster: this.snapshotMembers(record),
        }
      }
    }

    if (this.countActivelyWorkingOthers(record, actor.name) === 0) {
      this.markMemberSeen(record, actor.name, record.headSeq)
      return {
        woke: 'quiescent',
        headSeq: record.headSeq,
        messages: record.messages.filter(m => m.seq > since),
        roster: this.snapshotMembers(record),
        note: 'No other swarm members are currently working; review board messages/branches or post @<worker> to wake a waiting member.',
      }
    }

    const outcome = await new Promise<SwarmWaitOutcome>((resolve, reject) => {
      const waiterId = randomUUID()
      const cleanup = (): void => {
        record.parkedWaiters.delete(waiterId)
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = (): void => {
        cleanup()
        const reason = signal.reason
        reject(reason instanceof Error ? reason : new SwarmError('SWARM_UNAVAILABLE', 'swarm_wait aborted'))
      }
      const waiter: ParkedSwarmWaiter = {
        id: waiterId,
        memberName: actor.name,
        sessionId: actor.sessionId,
        since,
        mentionsOnly,
        settle: res => {
          cleanup()
          resolve(res)
        },
        fail: err => {
          cleanup()
          reject(err)
        },
      }
      record.parkedWaiters.set(waiterId, waiter)
      signal.addEventListener('abort', onAbort, { once: true })
    })

    this.markMemberSeen(record, actor.name, outcome.headSeq)
    return {
      woke: outcome.woke,
      headSeq: outcome.headSeq,
      messages: outcome.messages,
      roster: outcome.roster,
      ...(outcome.note === undefined ? {} : { note: outcome.note }),
    }
  }

  private async executeModels(
    record: SwarmSessionRecord,
    callerAgent: Agent,
    listAll: boolean,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const currentRoute = resolveAgentCurrentRoute(callerAgent) ?? record.coordinatorModel
    const currentText = formatRoute(currentRoute)
    const llm = this.hostCtx.get('llm') as LlmServiceLike | undefined
    if (llm === undefined) {
      return {
        action: 'models',
        current: currentText,
        models: currentText === null ? [] : [{ route: currentText }],
      }
    }

    const providers = llm.listProviders()
    if (!listAll && currentRoute !== null) {
      const models = await llm.listModels(currentRoute.provider).catch(() => [])
      signal.throwIfAborted()
      const entries = models.length > 0
        ? models.map(m => ({
          route: `${currentRoute.provider}/${m.id}`,
          name: m.name,
          ...(m.description === undefined ? {} : { description: m.description }),
        }))
        : [{ route: currentText! }]
      return {
        action: 'models',
        current: currentText,
        models: entries,
      }
    }

    const allEntries: Array<{ readonly route: string, readonly name: string, readonly description?: string }> = []
    for (const provider of providers) {
      const models = await llm.listModels(provider.id).catch(() => [])
      signal.throwIfAborted()
      for (const model of models) {
        allEntries.push({
          route: `${provider.id}/${model.id}`,
          name: model.name,
          ...(model.description === undefined ? {} : { description: model.description }),
        })
      }
    }
    return {
      action: 'models',
      current: currentText,
      models: allEntries,
    }
  }

  private async executeAdd(
    record: SwarmSessionRecord,
    actor: SwarmActorResolution,
    callerAgent: Agent,
    args: SwarmToolArgs,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const rawBaseName = args.name ?? ''
    if (rawBaseName.trim() === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'action "add" requires a worker "name"')
    }
    const sharedBrief = (args.brief ?? '').trim()
    if (sharedBrief === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'action "add" requires a non-empty "brief"')
    }
    if (args.tasks !== undefined && args.n !== undefined) {
      throw new SwarmError('SWARM_INVALID_ARGS', 'action "add" cannot combine "tasks" and "n"')
    }

    const workspaceMode: SwarmWorkspaceMode = args.workspace ?? 'share'
    const targets = this.expandAddTargets(record, rawBaseName, sharedBrief, args.tasks, args.n)

    const subagents = this.hostCtx.get('subagents') as SubagentRuntime | undefined
    if (subagents === undefined) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'Host subagents runtime is unavailable')
    }

    const callerRoute = resolveAgentCurrentRoute(callerAgent) ?? record.coordinatorModel
    const requestedRoute = args.model === undefined
      ? null
      : parseModelSpecifier(args.model, callerRoute?.provider)
    const effectiveRoute = requestedRoute ?? callerRoute

    const forkSpec = this.resolveForkParent(record, callerAgent, args.fork)

    const spawnedSpecs = targets.map(target => {
      const childId = SessionId(randomUUID())
      const childSessionId = String(childId)
      const catalogName = toCatalogAgentName(target.name, record.takenCatalogNames)
      const boardText = `@${target.name} ${target.brief}`
      const msg = this.appendBoardMessage(record, actor.name, boardText)

      const worker: SwarmWorkerRecord = {
        sessionId: childSessionId,
        name: target.name,
        catalogName,
        addedBy: actor.name,
        addedBySessionId: actor.sessionId,
        workspace: workspaceMode,
        branch: workspaceMode === 'inherit' ? this.resolveBranchForSession(forkSpec.parentSessionId) : null,
        modelRoute: effectiveRoute,
        state: 'working',
        lastSeenSeq: msg.seq,
        lastPostSeq: null,
        lastAutoWakeSeq: msg.seq,
        activeRuns: 1,
        activation: null,
      }
      record.workers.set(target.name, worker)
      record.workerBySessionId.set(childSessionId, worker)
      this.workerSessionToRoot.set(childSessionId, record.rootSessionId)
      this.pendingSpawns.set(childSessionId, {
        rootSessionId: record.rootSessionId,
        parentSessionId: forkSpec.parentSessionId,
        rosterName: target.name,
        workspaceMode,
      })

      return { target, childId, childSessionId, catalogName, msg, worker }
    })

    this.markMemberSeen(record, actor.name, record.headSeq)
    this.markMemberPosted(record, actor.name, record.headSeq)

    const agentOptions: AgentOptions | undefined = requestedRoute === null
      ? undefined
      : { provider: requestedRoute.provider, model: requestedRoute.model }

    try {
      await Promise.all(spawnedSpecs.map(async item => {
        const promptText = buildWorkerBootstrapPrompt({
          workerName: item.target.name,
          addedBy: actor.name,
          workspace: workspaceMode,
          boardSeq: item.msg.seq,
          assignmentText: item.msg.text,
          isForked: forkSpec.isForked,
        })
        const activation = await subagents.startActivation({
          provider: forkSpec.provider,
          childId: item.childId,
          name: item.catalogName,
          label: `swarm:${item.target.name}`,
          parent: forkSpec.parentAgent,
          prompt: formatTextBlock(promptText),
          signal,
          delivery: 'caller',
          maxDepth: 3,
          ...(agentOptions === undefined ? {} : { agentOptions }),
        })
        item.worker.activation = activation
        const resolvedBranch = this.resolveBranchForSession(item.childSessionId)
        if (resolvedBranch !== null) {
          item.worker.branch = resolvedBranch
        }
        this.watchWorkerActivation(record, item.worker, activation)
      }))
    } catch (error) {
      for (const item of spawnedSpecs) {
        this.pendingSpawns.delete(item.childSessionId)
        if (item.worker.activation === null) {
          record.workers.delete(item.target.name)
          record.workerBySessionId.delete(item.childSessionId)
          this.workerSessionToRoot.delete(item.childSessionId)
        }
      }
      throw error
    }

    return {
      action: 'add',
      headSeq: record.headSeq,
      added: spawnedSpecs.map(item => ({
        name: item.worker.name,
        sessionId: item.worker.sessionId,
        state: item.worker.state,
        model: formatRoute(item.worker.modelRoute),
        workspace: item.worker.workspace,
        branch: item.worker.branch,
        boardSeq: item.msg.seq,
      })),
    }
  }

  private async executeModelSwitch(
    record: SwarmSessionRecord,
    actor: SwarmActorResolution,
    callerAgent: Agent,
    args: SwarmToolArgs,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const rawModel = args.model ?? ''
    const callerRoute = resolveAgentCurrentRoute(callerAgent) ?? record.coordinatorModel
    const nextRoute = parseModelSpecifier(rawModel, callerRoute?.provider)
    const targetName = (args.name ?? actor.name).trim()

    if (targetName === 'coordinator') {
      if (actor.role !== 'coordinator') {
        throw new SwarmError('SWARM_FORBIDDEN', 'Workers cannot change coordinator\'s model')
      }
      record.coordinatorModel = nextRoute
      const modelApi = (callerAgent as unknown as {
        readonly model?: { select?: (sel: { readonly provider: string, readonly model: string }) => void }
      }).model
      modelApi?.select?.(nextRoute)
      return {
        action: 'model',
        name: 'coordinator',
        model: formatRoute(nextRoute),
        headSeq: record.headSeq,
      }
    }

    const worker = record.workers.get(targetName)
    if (worker === undefined) {
      throw new SwarmError('SWARM_NOT_FOUND', `Unknown swarm worker "${targetName}"`)
    }
    if (worker.state === 'killed') {
      throw new SwarmError('SWARM_CONFLICT', `Worker "${targetName}" was killed and cannot be modified`)
    }
    if (actor.role !== 'coordinator' && targetName !== actor.name && worker.addedBy !== actor.name) {
      throw new SwarmError(
        'SWARM_FORBIDDEN',
        `Worker "${actor.name}" can only switch models on itself or workers it added`,
      )
    }
    if (targetName !== actor.name && this.effectiveWorkerState(record, worker) === 'working') {
      throw new SwarmError(
        'SWARM_BUSY',
        `Worker "${targetName}" is currently working; wait until it is waiting before switching its model`,
      )
    }

    worker.modelRoute = nextRoute
    const liveWorker = this.getLiveAgent(worker.sessionId)
    if (liveWorker !== undefined) {
      const modelApi = (liveWorker as unknown as {
        readonly model?: { select?: (sel: { readonly provider: string, readonly model: string }) => void }
      }).model
      modelApi?.select?.(nextRoute)
    } else {
      const sessionController = this.hostCtx.get('sessionController') as {
        selectModel?: (
          req: { readonly sessionId: SessionId, readonly selection: { readonly provider: string, readonly model: string } },
          sig?: AbortSignal,
        ) => Promise<unknown>
      } | undefined
      if (typeof sessionController?.selectModel === 'function') {
        await sessionController.selectModel(
          { sessionId: SessionId(worker.sessionId), selection: nextRoute },
          signal,
        ).catch(() => undefined)
      }
    }

    return {
      action: 'model',
      name: worker.name,
      model: formatRoute(nextRoute),
      state: this.effectiveWorkerState(record, worker),
      headSeq: record.headSeq,
    }
  }

  private async executeKill(
    record: SwarmSessionRecord,
    actor: SwarmActorResolution,
    args: SwarmToolArgs,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const targetName = (args.name ?? '').trim()
    if (targetName === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'action "kill" requires a target worker "name"')
    }
    if (targetName === 'coordinator') {
      throw new SwarmError('SWARM_FORBIDDEN', 'Cannot kill coordinator')
    }
    const worker = record.workers.get(targetName)
    if (worker === undefined) {
      throw new SwarmError('SWARM_NOT_FOUND', `Unknown swarm worker "${targetName}"`)
    }
    if (actor.role !== 'coordinator' && worker.addedBy !== actor.name) {
      throw new SwarmError(
        'SWARM_FORBIDDEN',
        `Worker "${actor.name}" may only kill workers it added ("${targetName}" was added by "${worker.addedBy}")`,
      )
    }
    if (worker.state === 'killed') {
      return {
        action: 'kill',
        name: worker.name,
        state: 'killed',
        branch: worker.branch,
        headSeq: record.headSeq,
      }
    }

    worker.state = 'killed'
    worker.activeRuns = 0
    for (const waiter of [...record.parkedWaiters.values()]) {
      if (waiter.memberName === worker.name) {
        waiter.fail(new SwarmError('SWARM_UNAVAILABLE', `Worker "${worker.name}" was killed`))
      }
    }

    const subagents = this.hostCtx.get('subagents') as SubagentRuntime | undefined
    try {
      subagents?.interrupt(SessionId(worker.sessionId), { kind: 'user' })
    } catch {
      // Best-effort interrupt before activation disposal.
    }
    const activeHandle = worker.activation
    worker.activation = null
    if (activeHandle !== null) {
      await activeHandle.dispose().catch(() => undefined)
    }
    if (worker.workspace !== 'inherit' && this.releaseKilledWorkerWorkspace !== undefined) {
      await this.releaseKilledWorkerWorkspace(worker.sessionId, signal).catch(() => undefined)
    }
    this.clearAgentRestrictions(worker.sessionId)
    this.notifyQuiescenceWaiters(record)

    return {
      action: 'kill',
      name: worker.name,
      state: 'killed',
      branch: worker.branch,
      headSeq: record.headSeq,
    }
  }

  private expandAddTargets(
    record: SwarmSessionRecord,
    rawBaseName: string,
    sharedBrief: string,
    tasks: readonly string[] | undefined,
    count: number | undefined,
  ): ReadonlyArray<{ readonly name: string, readonly brief: string }> {
    const ensureUnused = (candidate: string): string => {
      const valid = validateSwarmWorkerName(candidate)
      if (record.workers.has(valid)) {
        const existing = record.workers.get(valid)!
        const hint = existing.state === 'killed'
          ? 'a killed worker cannot be revived — choose a new worker name'
          : 'use post_message(@' + valid + ') to send follow-up instructions to the existing worker'
        throw new SwarmError('SWARM_CONFLICT', `Swarm worker "${valid}" already exists (${hint})`)
      }
      return valid
    }

    if (tasks !== undefined) {
      if (tasks.length === 0 || tasks.length > MAX_SWARM_BATCH_ADD) {
        throw new SwarmError(
          'SWARM_INVALID_ARGS',
          `tasks must contain 1..${String(MAX_SWARM_BATCH_ADD)} non-empty task slice descriptions`,
        )
      }
      const base = rawBaseName.trim().replace(/-+$/u, '')
      return tasks.map((sliceText, idx) => {
        const cleanSlice = sliceText.trim()
        if (cleanSlice === '') {
          throw new SwarmError('SWARM_INVALID_ARGS', `tasks[${String(idx)}] must be non-empty`)
        }
        const name = ensureUnused(`${base}-${String(idx + 1)}`)
        return {
          name,
          brief: `${sharedBrief}\n\nAssigned slice (${String(idx + 1)}/${String(tasks.length)}): ${cleanSlice}`,
        }
      })
    }

    const copies = count ?? 1
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > MAX_SWARM_BATCH_ADD) {
      throw new SwarmError('SWARM_INVALID_ARGS', `n must be an integer from 1 through ${String(MAX_SWARM_BATCH_ADD)}`)
    }
    if (copies === 1) {
      return [{ name: ensureUnused(rawBaseName), brief: sharedBrief }]
    }

    const base = rawBaseName.trim().replace(/-+$/u, '')
    const list: Array<{ readonly name: string, readonly brief: string }> = []
    for (let idx = 1; idx <= copies; idx += 1) {
      list.push({
        name: ensureUnused(`${base}-${String(idx)}`),
        brief: `${sharedBrief}\n\nWorker copy ${String(idx)} of ${String(copies)}.`,
      })
    }
    return list
  }

  private resolveForkParent(
    record: SwarmSessionRecord,
    callerAgent: Agent,
    forkFrom: string | undefined,
  ): {
    readonly provider: 'spawn' | 'fork'
    readonly parentAgent: Agent
    readonly parentSessionId: string
    readonly isForked: boolean
  } {
    if (forkFrom === undefined) {
      return {
        provider: 'spawn',
        parentAgent: callerAgent,
        parentSessionId: String(callerAgent.id),
        isForked: false,
      }
    }
    const target = forkFrom.trim()
    if (target === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'fork must name "coordinator" or an existing swarm worker')
    }
    if (target === 'coordinator' || target === 'lead') {
      const rootAgent = String(callerAgent.id) === record.rootSessionId
        ? callerAgent
        : this.getLiveAgent(record.rootSessionId)
      if (rootAgent === undefined) {
        throw new SwarmError('SWARM_UNAVAILABLE', 'Coordinator agent is not currently resident for forking')
      }
      return {
        provider: 'fork',
        parentAgent: rootAgent,
        parentSessionId: record.rootSessionId,
        isForked: true,
      }
    }
    const member = record.workers.get(target)
    if (member === undefined) {
      throw new SwarmError('SWARM_NOT_FOUND', `Unknown fork source member "${target}"`)
    }
    if (member.state === 'killed') {
      throw new SwarmError('SWARM_CONFLICT', `Cannot fork from killed worker "${target}"`)
    }
    const liveMember = String(callerAgent.id) === member.sessionId
      ? callerAgent
      : this.getLiveAgent(member.sessionId)
    if (liveMember === undefined) {
      throw new SwarmError(
        'SWARM_UNAVAILABLE',
        `Fork source worker "${target}" is currently inactive; fork from "coordinator" or wake "${target}" first`,
      )
    }
    return {
      provider: 'fork',
      parentAgent: liveMember,
      parentSessionId: member.sessionId,
      isForked: true,
    }
  }

  private watchWorkerActivation(
    record: SwarmSessionRecord,
    worker: SwarmWorkerRecord,
    activation: SubagentActivation,
  ): void {
    void activation.result.then(
      () => {
        if (worker.activation === activation) {
          worker.activation = null
        }
        if (worker.state !== 'killed') {
          worker.activeRuns = 0
          if (!this.isMemberParked(record, worker.name)) {
            worker.state = 'waiting'
          }
        }
        if (!this.disposed && record.enabled) {
          this.settlePostTurnTransitions(record, worker.sessionId)
        }
      },
      () => {
        if (worker.activation === activation) {
          worker.activation = null
        }
        if (worker.state !== 'killed') {
          worker.activeRuns = 0
          worker.state = 'waiting'
        }
        if (!this.disposed && record.enabled) {
          this.settlePostTurnTransitions(record, worker.sessionId)
        }
      },
    )
  }

  private settlePostTurnTransitions(record: SwarmSessionRecord, settledSessionId: string): void {
    this.notifyQuiescenceWaiters(record)

    if (settledSessionId !== record.rootSessionId) {
      const worker = record.workerBySessionId.get(settledSessionId)
      if (worker !== undefined && worker.state === 'waiting' && worker.activeRuns === 0) {
        const unreadMentions = this.matchingMessagesSince(record, worker.name, worker.lastSeenSeq, true)
        if (unreadMentions.length > 0 && record.headSeq > worker.lastAutoWakeSeq) {
          const rootAgent = this.getLiveAgent(record.rootSessionId)
          if (rootAgent !== undefined) {
            void this.wakeWorkerViaSubagent(record, rootAgent, worker, undefined)
            return
          }
        }
      }
    }

    this.maybeWakeIdleCoordinator(record)
  }

  private maybeWakeIdleCoordinator(record: SwarmSessionRecord): void {
    if (this.isMemberParked(record, 'coordinator')) return
    const rootAgent = this.getLiveAgent(record.rootSessionId) as (Agent & {
      readonly status?: string
      readonly followup?: (msg: ReturnType<typeof createUserMessage>) => void
    }) | undefined
    if (rootAgent === undefined || rootAgent.status !== 'idle' || typeof rootAgent.followup !== 'function') {
      return
    }
    if (record.headSeq <= record.coordinatorLastSeenSeq || record.headSeq <= record.coordinatorLastAutoWakeSeq) {
      return
    }

    const unreadDirect = this.matchingMessagesSince(record, 'coordinator', record.coordinatorLastSeenSeq, true)
    const allWorkersQuiescent = this.countActivelyWorkingWorkers(record) === 0
    if (unreadDirect.length === 0 && !allWorkersQuiescent) {
      return
    }

    const unreadAll = record.messages.filter(
      m => m.seq > record.coordinatorLastSeenSeq && m.author !== 'coordinator',
    )
    if (unreadAll.length === 0) return

    record.coordinatorLastAutoWakeSeq = record.headSeq
    record.coordinatorLastSeenSeq = record.headSeq
    const note = allWorkersQuiescent
      ? 'All swarm workers are currently waiting/idle.'
      : undefined
    const promptText = buildBoardWakeupPrompt('coordinator', record.headSeq, unreadAll.slice(-10), note)
    try {
      rootAgent.followup(createUserMessage({
        content: formatTextBlock(promptText),
        source: { kind: 'user' },
      }))
    } catch {
      // Root session may have closed concurrently; ignore.
    }
  }

  private wakeMatchingParkedWaiters(record: SwarmSessionRecord, msg: SwarmBoardMessage): string[] {
    const woken: string[] = []
    for (const waiter of [...record.parkedWaiters.values()]) {
      if (waiter.memberName === msg.author) continue
      const matches = !waiter.mentionsOnly
        || msg.mentions.includes('all')
        || msg.mentions.includes(waiter.memberName)
      if (!matches) continue
      woken.push(waiter.memberName)
      waiter.settle({
        woke: 'message',
        headSeq: record.headSeq,
        messages: record.messages.filter(m => m.seq > waiter.since),
        roster: this.snapshotMembers(record),
      })
    }
    return woken
  }

  private async wakeMentionedIdleMembers(
    record: SwarmSessionRecord,
    senderAgent: Agent,
    authorName: string,
    msg: SwarmBoardMessage,
    alreadyWoken: readonly string[],
    signal: AbortSignal,
  ): Promise<string[]> {
    const wokenSet = new Set(alreadyWoken)
    const wokeNow: string[] = []

    const targetWorkers = msg.mentions.includes('all')
      ? [...record.workers.values()].filter(w => w.name !== authorName && w.state !== 'killed')
      : msg.mentions
        .filter(name => name !== 'coordinator' && name !== 'all' && name !== authorName)
        .map(name => record.workers.get(name))
        .filter((w): w is SwarmWorkerRecord => w !== undefined && w.state !== 'killed')

    for (const worker of targetWorkers) {
      if (wokenSet.has(worker.name) || this.isMemberParked(record, worker.name)) continue
      const liveWorker = this.getLiveAgent(worker.sessionId)
      if (worker.activeRuns > 0 || liveWorker?.status === 'running') {
        continue
      }
      const delivered = await this.wakeWorkerViaSubagent(record, senderAgent, worker, signal)
      if (delivered) {
        wokenSet.add(worker.name)
        wokeNow.push(worker.name)
      }
    }

    const mentionsCoordinator = authorName !== 'coordinator'
      && (msg.mentions.includes('coordinator') || msg.mentions.includes('all'))
    if (mentionsCoordinator && !wokenSet.has('coordinator') && !this.isMemberParked(record, 'coordinator')) {
      this.maybeWakeIdleCoordinator(record)
      if (record.coordinatorLastAutoWakeSeq === record.headSeq) {
        wokeNow.push('coordinator')
      }
    }

    return wokeNow
  }

  private async wakeWorkerViaSubagent(
    record: SwarmSessionRecord,
    senderAgent: Agent,
    worker: SwarmWorkerRecord,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (worker.state === 'killed') return false
    const subagents = this.hostCtx.get('subagents') as SubagentRuntime | undefined
    if (subagents === undefined) return false

    const unread = record.messages.filter(m => m.seq > worker.lastSeenSeq && m.author !== worker.name)
    const wakeSeq = record.headSeq
    const promptText = buildBoardWakeupPrompt(worker.name, wakeSeq, unread.slice(-10))

    const prevSeen = worker.lastSeenSeq
    const prevAutoWake = worker.lastAutoWakeSeq
    worker.lastSeenSeq = wakeSeq
    worker.lastAutoWakeSeq = wakeSeq
    worker.state = 'working'
    worker.activeRuns += 1

    const effectiveSignal = signal ?? new AbortController().signal
    try {
      await subagents.sendMessage(
        senderAgent,
        SessionId(worker.sessionId),
        formatTextBlock(promptText),
        { signal: effectiveSignal },
      )
      return true
    } catch {
      worker.lastSeenSeq = prevSeen
      worker.lastAutoWakeSeq = prevAutoWake
      if (worker.activeRuns > 0) worker.activeRuns -= 1
      if ((worker.state as SwarmMemberState) !== 'killed' && worker.activeRuns === 0) {
        worker.state = 'waiting'
      }
      return false
    }
  }

  private notifyQuiescenceWaiters(record: SwarmSessionRecord): void {
    if (record.parkedWaiters.size === 0) return
    for (const waiter of [...record.parkedWaiters.values()]) {
      if (this.countActivelyWorkingOthers(record, waiter.memberName) === 0) {
        waiter.settle({
          woke: 'quiescent',
          headSeq: record.headSeq,
          messages: record.messages.filter(m => m.seq > waiter.since),
          roster: this.snapshotMembers(record),
          note: 'All other swarm members have finished their active turns and are waiting.',
        })
      }
    }
  }

  private countActivelyWorkingWorkers(record: SwarmSessionRecord): number {
    let count = 0
    for (const worker of record.workers.values()) {
      if (worker.state === 'killed') continue
      if (this.isMemberParked(record, worker.name)) continue
      const live = this.getLiveAgent(worker.sessionId)
      if (worker.activeRuns > 0 || live?.status === 'running') {
        count += 1
      }
    }
    return count
  }

  private countActivelyWorkingOthers(record: SwarmSessionRecord, callerName: string): number {
    let count = 0
    if (callerName !== 'coordinator' && !this.isMemberParked(record, 'coordinator')) {
      const rootAgent = this.getLiveAgent(record.rootSessionId)
      if (rootAgent?.status === 'running') {
        count += 1
      }
    }
    for (const worker of record.workers.values()) {
      if (worker.name === callerName || worker.state === 'killed') continue
      if (this.isMemberParked(record, worker.name)) continue
      const live = this.getLiveAgent(worker.sessionId)
      if (worker.activeRuns > 0 || live?.status === 'running') {
        count += 1
      }
    }
    return count
  }

  private isMemberParked(record: SwarmSessionRecord, memberName: string): boolean {
    for (const waiter of record.parkedWaiters.values()) {
      if (waiter.memberName === memberName) return true
    }
    return false
  }

  private effectiveWorkerState(record: SwarmSessionRecord, worker: SwarmWorkerRecord): SwarmMemberState {
    if (worker.state === 'killed') return 'killed'
    if (this.isMemberParked(record, worker.name)) return 'waiting'
    const live = this.getLiveAgent(worker.sessionId)
    if (worker.activeRuns > 0 || live?.status === 'running') return 'working'
    return 'waiting'
  }

  private effectiveCoordinatorState(record: SwarmSessionRecord): SwarmMemberState {
    if (this.isMemberParked(record, 'coordinator')) return 'waiting'
    const root = this.getLiveAgent(record.rootSessionId)
    if (root === undefined) return 'stopped'
    return root.status === 'running' ? 'working' : 'waiting'
  }

  private snapshotMembers(record: SwarmSessionRecord): readonly SwarmMemberSnapshot[] {
    const rootAgent = this.getLiveAgent(record.rootSessionId)
    const coordRoute = record.coordinatorModel ?? resolveAgentCurrentRoute(rootAgent)
    const coordinatorRow: SwarmMemberSnapshot = {
      name: 'coordinator',
      role: 'coordinator',
      model: formatRoute(coordRoute),
      state: this.effectiveCoordinatorState(record),
      workspace: 'inherit',
      branch: this.resolveBranchForSession(record.rootSessionId),
      addedBy: null,
      lastPostSeq: record.coordinatorLastPostSeq,
    }
    const workerRows: SwarmMemberSnapshot[] = [...record.workers.values()].map(worker => ({
      name: worker.name,
      role: 'worker',
      model: formatRoute(worker.modelRoute ?? coordRoute),
      state: this.effectiveWorkerState(record, worker),
      workspace: worker.workspace,
      branch: worker.branch ?? this.resolveBranchForSession(worker.sessionId),
      addedBy: worker.addedBy,
      lastPostSeq: worker.lastPostSeq,
    }))
    return [coordinatorRow, ...workerRows]
  }

  private buildStatusPayload(record: SwarmSessionRecord): Record<string, unknown> {
    return {
      action: 'status',
      title: record.title,
      headSeq: record.headSeq,
      members: this.snapshotMembers(record),
    }
  }

  private appendBoardMessage(record: SwarmSessionRecord, author: string, text: string): SwarmBoardMessage {
    const seq = record.headSeq + 1
    record.headSeq = seq
    const msg: SwarmBoardMessage = {
      seq,
      author,
      text,
      mentions: parseBoardMentions(text),
      createdAt: this.now(),
    }
    record.messages.push(msg)
    return msg
  }

  private matchingMessagesSince(
    record: SwarmSessionRecord,
    memberName: string,
    since: number,
    mentionsOnly: boolean,
  ): readonly SwarmBoardMessage[] {
    return record.messages.filter(msg => {
      if (msg.seq <= since || msg.author === memberName) return false
      if (!mentionsOnly) return true
      return msg.mentions.includes('all') || msg.mentions.includes(memberName)
    })
  }

  private markMemberSeen(record: SwarmSessionRecord, memberName: string, seq: number): void {
    if (memberName === 'coordinator') {
      if (seq > record.coordinatorLastSeenSeq) record.coordinatorLastSeenSeq = seq
      return
    }
    const worker = record.workers.get(memberName)
    if (worker !== undefined && seq > worker.lastSeenSeq) {
      worker.lastSeenSeq = seq
    }
  }

  private markMemberPosted(record: SwarmSessionRecord, memberName: string, seq: number): void {
    if (memberName === 'coordinator') {
      record.coordinatorLastPostSeq = seq
      return
    }
    const worker = record.workers.get(memberName)
    if (worker !== undefined) {
      worker.lastPostSeq = seq
    }
  }

  private requireSwarmActor(
    agent: Agent,
    toolName: string,
  ): { readonly record: SwarmSessionRecord, readonly actor: SwarmActorResolution } {
    if (this.disposed) {
      throw new ToolContextUnavailableError(`${toolName} is unavailable because the cloud sandbox service was disposed`)
    }
    const actor = this.resolveActor(agent)
    if (actor === undefined) {
      throw new ToolContextUnavailableError(`${toolName} requires an Agent in an active Mayfly Cloud Swarm session`)
    }
    return { record: this.sessions.get(actor.rootSessionId)!, actor }
  }

  private getLiveAgent(sessionId: string): (Agent & { readonly status?: string }) | undefined {
    const agents = this.hostCtx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined
    return agents?.get?.(sessionId) as (Agent & { readonly status?: string }) | undefined
  }

  private resolveOwningRootId(sessionId: string): string | undefined {
    if (this.sessions.has(sessionId)) return sessionId
    const mappedRoot = this.workerSessionToRoot.get(sessionId)
    if (mappedRoot !== undefined) return mappedRoot
    const pending = this.pendingSpawns.get(sessionId)
    if (pending !== undefined) return pending.rootSessionId
    return this.resolveRootSessionId(sessionId)
  }

  private abortWaiters(record: SwarmSessionRecord, error: Error): void {
    for (const waiter of [...record.parkedWaiters.values()]) {
      waiter.fail(error)
    }
    record.parkedWaiters.clear()
  }

  private applyAgentToolRestrictions(agent: Agent): void {
    const sessionId = String(agent.id)
    if (this.restrictionDisposers.has(sessionId)) return
    const agentCtx = (agent as unknown as {
      readonly ctx?: {
        readonly tools?: {
          get?: (name: string, scope?: unknown) => unknown
          restrict?: (filter: { readonly deny: readonly string[] }) => () => void
        }
      }
    }).ctx
    const toolsApi = agentCtx?.tools
    if (typeof toolsApi?.restrict !== 'function') return

    const disposers: Array<() => void> = []
    for (const toolName of SWARM_HIDDEN_DELEGATION_TOOLS) {
      if (typeof toolsApi.get === 'function' && toolsApi.get(toolName, agent) === undefined) {
        continue
      }
      try {
        disposers.push(toolsApi.restrict({ deny: [toolName] }))
      } catch {
        // Scope-local or absent tool in synthetic test contexts; safe to skip.
      }
    }
    if (disposers.length > 0) {
      this.restrictionDisposers.set(sessionId, disposers)
    }
  }

  private clearAgentRestrictions(sessionId: string): void {
    const disposers = this.restrictionDisposers.get(sessionId)
    if (disposers === undefined) return
    this.restrictionDisposers.delete(sessionId)
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // Agent scope may already be disposed.
      }
    }
  }
}

/**
 * Register the 4 Swarm collaboration tools (`swarm`, `post_message`,
 * `read_board`, `swarm_wait`) on `ctx.tools`, conditionally admitted only for
 * Agents in an active `mayfly-cloud` Swarm session.
 */
export function registerSandboxSwarmTools(
  ctx: Context,
  coordinator: SandboxSwarmCoordinator,
): () => void {
  const isSwarmMember = (agent: Agent): boolean => coordinator.isSwarmAgent(agent)

  const swarmTool = defineTool({
    name: 'swarm',
    description: 'Manage the Swarm of agents collaborating on the shared message board inside Mayfly Cloud: "add" spawns a worker (or <name>-1..<name>-<k> when tasks or n is set) and posts its brief publicly as @<worker> (workspace defaults to "share", giving each worker an isolated LayerFS CoW branch; pass "inherit" for read-only verifiers sharing your workspace; pass fork to branch from an existing member\'s conversation history); "status" lists members, states, models, and LayerFS branches; "models" lists available models; "model" switches a waiting member\'s model; "kill" permanently terminates a worker; "title" names the swarm.',
    parameters: SWARM_TOOL_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    execute: async (args, exec) => {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('swarm requires an active Agent')
      }
      return await coordinator.executeSwarm(exec.agent, args, exec.signal) as unknown as Record<string, never>
    },
  })

  const postMessageTool = defineTool({
    name: 'post_message',
    description: 'Post a message to the shared Swarm message board where every member can read it. Include @<worker>, @coordinator, or @all to wake parked or waiting recipients.',
    parameters: POST_MESSAGE_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('post_message requires an active Agent')
      }
      return await coordinator.postMessage(exec.agent, args.text, exec.signal) as unknown as Record<string, never>
    },
  })

  const readBoardTool = defineTool({
    name: 'read_board',
    description: 'Read messages from the Swarm message board, oldest first. Pass the last sequence number you saw as `since` to read only newer messages, `seqs` to read specific messages, or omit `since` for the most recent messages.',
    parameters: READ_BOARD_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('read_board requires an active Agent')
      }
      return coordinator.readBoard(exec.agent, {
        since: args.since,
        limit: args.limit,
        seqs: args.seqs,
        status: args.status,
      }) as unknown as Record<string, never>
    },
  })

  const swarmWaitTool = defineTool({
    name: 'swarm_wait',
    description: 'Sleep with zero token cost until another Swarm member posts a message after `since` (matching @<your-name> or @all by default, or any post when mentions_only is false), or return immediately if matching messages already arrived or all other members have finished working.',
    parameters: SWARM_WAIT_PARAMETERS,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
      },
      render: (_args, value) => formatTextBlock(JSON.stringify(value)),
    },
    execute: async (args, exec) => {
      if (exec.agent === undefined) {
        throw new ToolContextUnavailableError('swarm_wait requires an active Agent')
      }
      return await coordinator.waitForBoard(
        exec.agent,
        {
          since: args.since,
          mentionsOnly: args.mentions_only !== false,
        },
        exec.signal,
      ) as unknown as Record<string, never>
    },
  })

  const disposers = [
    ctx.tools.register(swarmTool, { when: ({ agent }) => isSwarmMember(agent) }),
    ctx.tools.register(postMessageTool, { when: ({ agent }) => isSwarmMember(agent) }),
    ctx.tools.register(readBoardTool, { when: ({ agent }) => isSwarmMember(agent) }),
    ctx.tools.register(swarmWaitTool, { when: ({ agent }) => isSwarmMember(agent) }),
    ...(typeof ctx.tools.guard === 'function'
      ? [
        ctx.tools.guard(exec => {
          if (
            exec.agent !== undefined
            && coordinator.isSwarmAgent(exec.agent)
            && (SWARM_HIDDEN_DELEGATION_TOOLS as readonly string[]).includes(exec.name)
          ) {
            return {
              reason: `Tool "${exec.name}" is disabled in Swarm Mode; use swarm({ action: "add" }), post_message, read_board, and swarm_wait instead.`,
            }
          }
          return undefined
        }),
      ]
      : []),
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
