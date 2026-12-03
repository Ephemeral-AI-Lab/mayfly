/**
 * Shared-message-board Swarm Mode (`swarm`, `post_message`, `read_board`,
 * `swarm_wait`) for both local delegation-capable presets (`mayfly-standard`,
 * `standard`, `mayfly-cordis`, `cordis`, `ptc`) and `mayfly-cloud` (LayerFS 2.0 CoW),
 * strictly excluding non-delegating presets such as `minimal`.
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
import {
  LocalSwarmWorkspaceError,
  LocalSwarmWorkspaceManager,
} from './local-swarm-workspace.ts'
import type { MayflySwarmMember, MayflySwarmStatus } from '../types.ts'

/** Canonical names of the 4 Swarm collaboration tools. */
export const SANDBOX_SWARM_TOOL_NAMES = [
  'swarm',
  'post_message',
  'read_board',
  'swarm_wait',
] as const

/** Canonical preset id for Mayfly's clean default preset (pure Swarm, no legacy subagent/team/workflow tools). */
export const MAYFLY_STANDARD_PRESET_ID = 'mayfly-standard'

/** Canonical preset id for Mayfly's E2B + LayerFS 2.0 cloud sandbox preset (pure CoW Swarm). */
export const MAYFLY_CLOUD_PRESET_ID = 'mayfly-cloud'

/** Presets natively supporting Swarm Mode directly over Host `ctx.subagents` without mounting `dsh-tool-subagent`. */
export const NATIVE_SWARM_PRESET_IDS = [MAYFLY_STANDARD_PRESET_ID, MAYFLY_CLOUD_PRESET_ID] as const

/** Legacy hierarchical delegation, workflow, and team tools hidden when Swarm Mode is active on a Session. */
export const SWARM_HIDDEN_DELEGATION_TOOLS = [
  'subagent',
  'subagent_fork',
  'wait_agent',
  'send_message',
  'list_agents',
  'list_subagent_models',
  'interrupt_agent',
  'workflow',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const

/** Presets where subagent delegation is intentionally disabled and Swarm Mode is forbidden. */
export const UNSUPPORTED_SWARM_PRESET_IDS = ['minimal'] as const

/** System prompt section name for local Host Swarm Mode (`standard` and peer presets). */
export const LOCAL_SWARM_PROMPT_SECTION_NAME = 'mayfly:swarm-local-policy'

/** Dynamic runtime context name for local Host Swarm Mode (`standard` and peer presets). */
export const LOCAL_SWARM_PROMPT_CONTEXT_NAME = 'mayfly:swarm-local-context'

/** Execution backend for a Swarm session (`cloud` for `mayfly-cloud`, `local` for Host presets). */
export type SwarmBackendKind = 'cloud' | 'local'

/** Workspace isolation mode for a Swarm worker. */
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
  | 'SWARM_UNSUPPORTED_PRESET'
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
  readonly cwd?: string | null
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
  readonly backend: SwarmBackendKind
  readonly name: string
  readonly role: 'coordinator' | 'worker'
  readonly workspace: SwarmWorkspaceMode
  readonly branch: string | null
  readonly cwd: string | null
  readonly swarmTitle: string | null
  readonly headSeq: number
  readonly workerCount: number
  readonly activeWorkerBranches: readonly string[]
}

/** Preset eligibility verdict for Swarm Mode. */
export type SwarmPresetSupportResult =
  | { readonly supported: true, readonly presetId: string | undefined }
  | { readonly supported: false, readonly presetId: string, readonly reason: string }

/** Host dependencies injected into `SandboxSwarmCoordinator`. */
export interface SandboxSwarmCoordinatorOptions {
  readonly hostCtx: Context
  readonly isCloudSessionBound: (sessionId: string) => boolean
  readonly resolveRootSessionId: (sessionId: string) => string | undefined
  readonly resolveBranchForSession: (sessionId: string) => string | null
  readonly resolveSessionHostRoot?: (sessionId: string) => string | undefined
  readonly localWorkspaceManager?: LocalSwarmWorkspaceManager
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
  cwd: string | null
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
  hostRoot: string | null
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

interface AgentPresetRegistryLike {
  readonly defaultId?: string
  presetForSession?: (session: unknown) => string | null
  composedPreset?: (agentCtx: Context) => string | undefined
  inspectCompositions?: (agentCtx?: Context) => ReadonlyArray<{
    readonly id: string
    readonly modules: ReadonlyArray<{ readonly moduleName: string }>
  }>
}

const WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,23}$/u
const MENTION_RE = /(?:^|(?<=[^a-zA-Z0-9_-]))@([a-z0-9][a-z0-9_-]{0,23})\b/giu
const DEFAULT_BOARD_LIMIT = 20
const MAX_BOARD_LIMIT = 100
const MAX_SWARM_BATCH_ADD = 16
const SUBAGENT_TOOL_MODULE = '@deepseek-ai/dsh-tool-subagent'

/**
 * Resolve the effective Agent preset ID for a Session without activating cold Agents.
 */
export function resolveSwarmSessionPreset(
  hostCtx: Context,
  sessionId: string,
  agent?: Agent,
): string | undefined {
  const presets = hostCtx.get('agentPresets') as AgentPresetRegistryLike | undefined
  const agentLike = agent as {
    readonly ctx?: Context
    readonly session?: { readonly header?: { readonly agentPreset?: string } }
  } | undefined
  if (agentLike?.ctx !== undefined && typeof presets?.composedPreset === 'function') {
    const composed = presets.composedPreset(agentLike.ctx)
    if (typeof composed === 'string' && composed !== '') return composed
  }

  const sessions = hostCtx.get('sessions') as {
    get?: (id: string) => { readonly header?: { readonly agentPreset?: string } } | undefined
  } | undefined
  const session = agentLike?.session ?? sessions?.get?.(sessionId)
  if (session !== undefined && typeof presets?.presetForSession === 'function') {
    const projected = presets.presetForSession(session)
    if (typeof projected === 'string' && projected !== '') return projected
  }

  const headerPreset = session?.header?.agentPreset
  if (typeof headerPreset === 'string' && headerPreset !== '') return headerPreset

  const defaultId = presets?.defaultId
  return typeof defaultId === 'string' && defaultId !== '' ? defaultId : undefined
}

/**
 * Check whether a preset supports Swarm Mode (allowing native Swarm presets
 * such as `mayfly-standard`, while strictly rejecting `minimal` and any other
 * mounted preset composition that lacks `@deepseek-ai/dsh-tool-subagent`).
 */
export function checkSwarmPresetSupport(
  hostCtx: Context,
  presetId: string | undefined,
): SwarmPresetSupportResult {
  if (presetId !== undefined && (NATIVE_SWARM_PRESET_IDS as readonly string[]).includes(presetId)) {
    return { supported: true, presetId }
  }
  if (presetId !== undefined && (UNSUPPORTED_SWARM_PRESET_IDS as readonly string[]).includes(presetId)) {
    return {
      supported: false,
      presetId,
      reason: `Swarm Mode is not supported on preset "${presetId}" because subagent delegation is disabled.`,
    }
  }
  if (presetId !== undefined) {
    const presets = hostCtx.get('agentPresets') as AgentPresetRegistryLike | undefined
    if (typeof presets?.inspectCompositions === 'function') {
      const match = presets.inspectCompositions().find(entry => entry.id === presetId)
      if (match !== undefined && !match.modules.some(mod => mod.moduleName === SUBAGENT_TOOL_MODULE)) {
        return {
          supported: false,
          presetId,
          reason: `Swarm Mode is not supported on preset "${presetId}" because subagent delegation is disabled.`,
        }
      }
    }
  }
  return { supported: true, presetId }
}

/**
 * Check whether a Session's active preset supports Swarm Mode.
 */
export function checkSwarmSessionSupport(
  hostCtx: Context,
  sessionId: string,
  agent?: Agent,
): SwarmPresetSupportResult {
  return checkSwarmPresetSupport(hostCtx, resolveSwarmSessionPreset(hostCtx, sessionId, agent))
}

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
  readonly backend: SwarmBackendKind
  readonly workerName: string
  readonly addedBy: string
  readonly workspace: SwarmWorkspaceMode
  readonly branch: string | null
  readonly cwd: string | null
  readonly boardSeq: number
  readonly assignmentText: string
  readonly isForked: boolean
}): string {
  let workspaceGuidance: string
  let reportLocationHint: string
  if (params.backend === 'cloud') {
    workspaceGuidance = params.workspace === 'inherit'
      ? 'Workspace mode: "inherit" (sharing your creator\'s mounted LayerFS workspace — inspect files/tests carefully and avoid conflicting concurrent writes).'
      : `Workspace mode: "${params.workspace}" (isolated Copy-on-Write LayerFS branch — your edits and builds never clobber peers; delete temporary scratch files before finishing so coordinator can \`branch_merge\` cleanly).`
    reportLocationHint = 'include your LayerFS branch name and changed files'
  } else if (params.workspace === 'inherit') {
    workspaceGuidance = 'Workspace mode: "inherit" (sharing the local working directory with @coordinator and peers — keep writes strictly within your assigned files/module, avoid destructive git reset/checkout commands, and coordinate shared interfaces on the board).'
    reportLocationHint = 'list your changed files and targeted verification results'
  } else if (params.workspace === 'share') {
    const branchLabel = params.branch ?? 'swarm-worktree'
    const cwdLabel = params.cwd === null ? '' : ` at ${params.cwd}`
    workspaceGuidance = `Workspace mode: "share" (isolated Git worktree on branch "${branchLabel}"${cwdLabel} — your edits and builds never clobber peers; remove temporary scratch files and \`git add\` + \`git commit\` verified changes on "${branchLabel}" before finishing so @coordinator can \`git merge ${branchLabel}\` cleanly; never push to remotes unless asked).`
    reportLocationHint = `include Git branch "${branchLabel}", commit hash, and changed files`
  } else {
    const branchPart = params.branch === null ? '' : ` on branch "${params.branch}"`
    const cwdPart = params.cwd === null ? '' : ` at ${params.cwd}`
    workspaceGuidance = `Workspace mode: "branch" (isolated workspace clone${branchPart}${cwdPart} — your edits and builds are isolated from the parent workspace; remove temporary scratch files before finishing).`
    reportLocationHint = `include your workspace path${params.cwd === null ? '' : ` (${params.cwd})`}, changed files, and verification summary`
  }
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
    `- Post key interface contracts, blocking questions, or completion status on the shared board via \`post_message\` (always @mention \`@${params.addedBy}\` when reporting completion, or \`@<peer>\` / \`@all\` when coordinating with peers; ${reportLocationHint}).`,
    `- Only call \`swarm_wait({ since: ${String(params.boardSeq)} })\` if you genuinely cannot finish without a reply from another member; otherwise finish your turn right after posting your completion message on the board.`,
  ].join('\n')
}

function buildBoardWakeupPrompt(
  backend: SwarmBackendKind,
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
  const coordinatorHint = backend === 'cloud'
    ? `Use \`read_board({ since: ${String(headSeq)} })\` or \`swarm({ action: "status" })\` if needed, merge ready worker \`subagent-*\` branches via \`branch_merge\`, or post follow-ups via \`post_message\` + \`swarm_wait({ since: <latestSeq> })\`.`
    : `Use \`read_board({ since: ${String(headSeq)} })\` or \`swarm({ action: "status" })\` if needed, integrate ready worker changes (e.g. \`git merge <branch>\` before \`kill\` for "share" worktrees, or review shared-workspace edits for "inherit" workers), or post follow-ups via \`post_message\` + \`swarm_wait({ since: <latestSeq> })\`.`
  lines.push(
    '',
    recipientName === 'coordinator'
      ? coordinatorHint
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
    description: 'Workspace mode for action: "add". Defaults to "inherit" on local presets (sharing your working directory; pass "share" for an isolated Git worktree or "branch" for an isolated clone) and defaults to "share" in mayfly-cloud (giving each worker an isolated LayerFS CoW branch).',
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
 * zero-token `swarm_wait` promises, quiescence detection, local Git worktree
 * / clone workspaces, and native `ctx.subagents` worker lifecycles.
 */
export class SandboxSwarmCoordinator {
  private readonly hostCtx: Context
  private readonly isCloudSessionBound: (sessionId: string) => boolean
  private readonly resolveRootSessionId: (sessionId: string) => string | undefined
  private readonly resolveBranchForSession: (sessionId: string) => string | null
  private readonly resolveSessionHostRoot: ((sessionId: string) => string | undefined) | undefined
  private readonly localWorkspaces: LocalSwarmWorkspaceManager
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
    this.resolveSessionHostRoot = options.resolveSessionHostRoot
    this.localWorkspaces = options.localWorkspaceManager ?? new LocalSwarmWorkspaceManager()
    this.checkpointWorkerWorkspace = options.checkpointWorkerWorkspace
    this.releaseKilledWorkerWorkspace = options.releaseKilledWorkerWorkspace
    this.now = options.now ?? Date.now
  }

  /** Enable, disable, or retitle Swarm Mode for a root Session (cloud or local delegation-capable preset). */
  configureSession(
    rootSessionId: string,
    options: {
      readonly enabled: boolean
      readonly title?: string | undefined
      readonly hostRoot?: string | undefined
    },
  ): void {
    if (this.disposed) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'SandboxSwarmCoordinator has been disposed')
    }
    let record = this.sessions.get(rootSessionId)
    if (!options.enabled) {
      if (record !== undefined) {
        record.enabled = false
        this.abortWaiters(record, new SwarmError('SWARM_UNAVAILABLE', 'Swarm Mode was disabled for this session'))
        for (const worker of record.workers.values()) {
          this.clearAgentRestrictions(worker.sessionId)
        }
      }
      this.clearAgentRestrictions(rootSessionId)
      return
    }

    const liveRoot = this.getLiveAgent(rootSessionId)
    const support = checkSwarmSessionSupport(this.hostCtx, rootSessionId, liveRoot)
    if (!support.supported) {
      throw new SwarmError('SWARM_UNSUPPORTED_PRESET', support.reason)
    }

    if (record === undefined) {
      record = {
        rootSessionId,
        hostRoot: options.hostRoot ?? this.resolveCwdForSession(rootSessionId, liveRoot) ?? null,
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
      if (options.hostRoot !== undefined) {
        record.hostRoot = options.hostRoot
      } else if (record.hostRoot === null) {
        record.hostRoot = this.resolveCwdForSession(rootSessionId, liveRoot) ?? null
      }
      if (options.title !== undefined) {
        const trimmed = options.title.trim()
        record.title = trimmed === '' ? null : trimmed
      }
    }
    if (liveRoot !== undefined) {
      this.applyAgentToolRestrictions(liveRoot)
    }
  }

  /** Whether Swarm Mode is enabled on the given Session (root or worker descendant). */
  isSwarmEnabled(sessionId: string): boolean {
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return false
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) return false
    return checkSwarmSessionSupport(this.hostCtx, rootId, this.getLiveAgent(rootId)).supported
  }

  /** Whether the given live Agent participates in an active Swarm Session. */
  isSwarmAgent(agent: Agent | undefined): boolean {
    if (agent === undefined || this.disposed) return false
    return this.resolveActor(agent) !== undefined
  }

  /** Resolve Swarm role, backend (`cloud` vs `local`), roster name, and summary metadata for an Agent. */
  resolveActor(agent: Agent): SwarmActorResolution | undefined {
    if (this.disposed) return undefined
    const sessionId = String(agent.id)
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return undefined
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) return undefined

    const support = checkSwarmSessionSupport(this.hostCtx, rootId, sessionId === rootId ? agent : this.getLiveAgent(rootId))
    if (!support.supported) return undefined

    const backend: SwarmBackendKind = (this.isCloudSessionBound(rootId) || this.isCloudSessionBound(sessionId))
      ? 'cloud'
      : 'local'

    const activeWorkerBranches = [...record.workers.values()]
      .filter(w => w.state !== 'killed' && w.workspace !== 'inherit' && w.branch !== null)
      .map(w => w.branch!)
      .sort((a, b) => a.localeCompare(b))

    if (sessionId === rootId) {
      return {
        rootSessionId: rootId,
        sessionId,
        backend,
        name: 'coordinator',
        role: 'coordinator',
        workspace: 'inherit',
        branch: backend === 'cloud' ? this.resolveBranchForSession(sessionId) : null,
        cwd: backend === 'local' ? (this.resolveCwdForSession(sessionId, agent) ?? record.hostRoot) : null,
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
      backend,
      name: worker.name,
      role: 'worker',
      workspace: worker.workspace,
      branch: worker.branch ?? (backend === 'cloud' ? this.resolveBranchForSession(sessionId) : null),
      cwd: worker.cwd ?? (backend === 'local' ? (this.resolveCwdForSession(sessionId, agent) ?? record.hostRoot) : null),
      swarmTitle: record.title,
      headSeq: record.headSeq,
      workerCount: record.workers.size,
      activeWorkerBranches,
    }
  }

  /** Format a human-readable summary of a root Session's Swarm state. */
  describeSessionSummary(rootSessionId: string): string {
    const rootId = this.resolveOwningRootId(rootSessionId) ?? rootSessionId
    const record = this.sessions.get(rootId)
    const backend: SwarmBackendKind = this.isCloudSessionBound(rootId) ? 'cloud' : 'local'
    if (record === undefined || !record.enabled) {
      return `Swarm Mode disabled (${backend})`
    }
    const members = this.snapshotMembers(record)
    const memberSummary = members
      .map(m => {
        if (m.role === 'coordinator') return `@coordinator:${m.state}`
        const wsDetail = m.branch !== null ? `${m.workspace}:${m.branch}` : m.workspace
        return `@${m.name}:${m.state}[${wsDetail}]`
      })
      .join(', ')
    const titleSuffix = record.title === null ? '' : ` · title="${record.title}"`
    return `Swarm Mode enabled (${backend})${titleSuffix} · headSeq=${String(record.headSeq)} · members(${String(members.length)}): ${memberSummary}`
  }

  /** Passive, client-safe snapshot of the Swarm owning `sessionId` (root or worker), or `null` when inactive. */
  getSnapshot(sessionId: string): MayflySwarmStatus | null {
    if (this.disposed) return null
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) return null
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) return null
    const rootAgent = this.getLiveAgent(rootId)
    if (!checkSwarmSessionSupport(this.hostCtx, rootId, rootAgent).supported) return null
    const backend: SwarmBackendKind = this.isCloudSessionBound(rootId) ? 'cloud' : 'local'
    const coordRoute = record.coordinatorModel ?? resolveAgentCurrentRoute(rootAgent)
    const rootBranch = backend === 'cloud' ? this.resolveBranchForSession(rootId) : null
    const rootCwd = backend === 'local' ? (this.resolveCwdForSession(rootId, rootAgent) ?? record.hostRoot) : null
    const coordinatorMember: MayflySwarmMember = Object.freeze({
      sessionId: rootId,
      name: 'coordinator',
      role: 'coordinator',
      model: formatRoute(coordRoute),
      state: this.effectiveCoordinatorState(record),
      workspace: 'inherit',
      branch: rootBranch,
      cwd: rootCwd,
      addedBy: null,
      lastPostSeq: record.coordinatorLastPostSeq,
    })
    const workerMembers: readonly MayflySwarmMember[] = [...record.workers.values()].map(worker => Object.freeze({
      sessionId: worker.sessionId,
      name: worker.name,
      role: 'worker' as const,
      model: formatRoute(worker.modelRoute ?? coordRoute),
      state: this.effectiveWorkerState(record, worker),
      workspace: worker.workspace,
      branch: worker.branch ?? (backend === 'cloud' ? this.resolveBranchForSession(worker.sessionId) : null),
      cwd: worker.cwd ?? (backend === 'local' ? (this.resolveCwdForSession(worker.sessionId, this.getLiveAgent(worker.sessionId)) ?? record.hostRoot) : null),
      addedBy: worker.addedBy,
      lastPostSeq: worker.lastPostSeq,
    }))
    const members = Object.freeze([coordinatorMember, ...workerMembers])
    const currentMember = sessionId === rootId
      ? coordinatorMember
      : workerMembers.find(member => member.sessionId === sessionId)
    const current = currentMember === undefined
      ? undefined
      : Object.freeze({
          name: currentMember.name,
          role: currentMember.role,
          workspace: currentMember.workspace,
          branch: currentMember.branch,
          cwd: currentMember.cwd,
          addedBy: currentMember.addedBy,
        })
    return Object.freeze({
      enabled: true,
      rootSessionId: rootId,
      title: record.title,
      backend,
      headSeq: record.headSeq,
      members,
      messages: Object.freeze(record.messages.map(msg => Object.freeze({
        seq: msg.seq,
        author: msg.author,
        text: msg.text,
        mentions: Object.freeze([...msg.mentions]),
        createdAt: msg.createdAt,
      }))),
      ...(current === undefined ? {} : { current }),
    })
  }

  /** Terminate one Swarm worker by roster name on behalf of the TUI Remote caller. */
  async killWorkerByName(sessionId: string, rawWorkerName: string, signal: AbortSignal): Promise<MayflySwarmStatus | null> {
    if (this.disposed) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'SandboxSwarmCoordinator has been disposed')
    }
    const rootId = this.resolveOwningRootId(sessionId)
    if (rootId === undefined) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'Swarm Mode is not active for this session')
    }
    const record = this.sessions.get(rootId)
    if (record === undefined || !record.enabled) {
      throw new SwarmError('SWARM_UNAVAILABLE', 'Swarm Mode is not active for this session')
    }
    const targetName = rawWorkerName.trim()
    if (targetName === '') {
      throw new SwarmError('SWARM_INVALID_ARGS', 'Swarm kill requires a non-empty workerName')
    }
    if (targetName === 'coordinator') {
      throw new SwarmError('SWARM_FORBIDDEN', 'Cannot kill coordinator')
    }
    const worker = record.workers.get(targetName)
    if (worker === undefined) {
      throw new SwarmError('SWARM_NOT_FOUND', `Unknown swarm worker "${targetName}"`)
    }
    const backend: SwarmBackendKind = this.isCloudSessionBound(rootId) ? 'cloud' : 'local'
    await this.performWorkerKill(record, worker, backend, signal)
    return this.getSnapshot(sessionId)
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

  /** Record the resolved LayerFS or Git branch name for a spawned/resumed Swarm worker. */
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

  /** Hook called when an Agent finishes a turn (`agent/turn-end`). */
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

  /** Clean up Swarm state and local isolated checkouts when a root Session ends. */
  unbindRootSession(rootSessionId: string): void {
    const record = this.sessions.get(rootSessionId)
    void this.localWorkspaces.releaseSession(rootSessionId)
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

  /** Dispose all Swarm sessions, local worktrees, pending spawns, restrictions, and parked waiters. */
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
    void this.localWorkspaces.dispose()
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

    if (
      actor.backend === 'cloud'
      && actor.role === 'worker'
      && actor.workspace !== 'inherit'
      && this.checkpointWorkerWorkspace !== undefined
    ) {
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

    const defaultWorkspace: SwarmWorkspaceMode = actor.backend === 'cloud' ? 'share' : 'inherit'
    const workspaceMode: SwarmWorkspaceMode = args.workspace ?? defaultWorkspace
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
    const parentCwd = this.resolveCwdForSession(forkSpec.parentSessionId, forkSpec.parentAgent)
      ?? record.hostRoot
      ?? process.cwd()

    const preAllocatedIds = targets.map(target => {
      const childId = SessionId(randomUUID())
      return { target, childId, childSessionId: String(childId) }
    })

    const allocatedLocalBySession = new Map<string, { readonly cwd: string, readonly branch: string | null }>()
    if (actor.backend === 'local' && workspaceMode !== 'inherit') {
      try {
        for (const item of preAllocatedIds) {
          const allocated = await this.localWorkspaces.allocateWorkerWorkspace({
            rootSessionId: record.rootSessionId,
            childSessionId: item.childSessionId,
            rosterName: item.target.name,
            mode: workspaceMode,
            parentCwd,
            signal,
          })
          allocatedLocalBySession.set(item.childSessionId, {
            cwd: allocated.cwd,
            branch: allocated.branch,
          })
        }
      } catch (error) {
        for (const allocatedId of allocatedLocalBySession.keys()) {
          await this.localWorkspaces.releaseWorkerWorkspace(allocatedId).catch(() => undefined)
        }
        if (error instanceof LocalSwarmWorkspaceError) {
          throw new SwarmError('SWARM_UNAVAILABLE', error.message, { cause: error })
        }
        throw error
      }
    }

    const spawnedSpecs = preAllocatedIds.map(({ target, childId, childSessionId }) => {
      const catalogName = toCatalogAgentName(target.name, record.takenCatalogNames)
      const boardText = `@${target.name} ${target.brief}`
      const msg = this.appendBoardMessage(record, actor.name, boardText)
      const localWs = allocatedLocalBySession.get(childSessionId)

      const worker: SwarmWorkerRecord = {
        sessionId: childSessionId,
        name: target.name,
        catalogName,
        addedBy: actor.name,
        addedBySessionId: actor.sessionId,
        workspace: workspaceMode,
        branch: actor.backend === 'cloud'
          ? (workspaceMode === 'inherit' ? this.resolveBranchForSession(forkSpec.parentSessionId) : null)
          : (localWs?.branch ?? null),
        cwd: actor.backend === 'local'
          ? (localWs?.cwd ?? parentCwd)
          : null,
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

      return { target, childId, childSessionId, catalogName, msg, worker, localWs }
    })

    this.markMemberSeen(record, actor.name, record.headSeq)
    this.markMemberPosted(record, actor.name, record.headSeq)

    const agentOptions: AgentOptions | undefined = requestedRoute === null
      ? undefined
      : { provider: requestedRoute.provider, model: requestedRoute.model }

    try {
      await Promise.all(spawnedSpecs.map(async item => {
        const promptText = buildWorkerBootstrapPrompt({
          backend: actor.backend,
          workerName: item.target.name,
          addedBy: actor.name,
          workspace: workspaceMode,
          branch: item.worker.branch,
          cwd: item.worker.cwd,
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
          ...(item.localWs === undefined ? {} : { cwd: item.localWs.cwd }),
          ...(agentOptions === undefined ? {} : { agentOptions }),
        })
        item.worker.activation = activation
        if (actor.backend === 'cloud') {
          const resolvedBranch = this.resolveBranchForSession(item.childSessionId)
          if (resolvedBranch !== null) {
            item.worker.branch = resolvedBranch
          }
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
          if (item.localWs !== undefined) {
            await this.localWorkspaces.releaseWorkerWorkspace(item.childSessionId).catch(() => undefined)
          }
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
        ...(item.worker.cwd === null ? {} : { cwd: item.worker.cwd }),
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

    await this.performWorkerKill(record, worker, actor.backend, signal)

    return {
      action: 'kill',
      name: worker.name,
      state: 'killed',
      branch: worker.branch,
      headSeq: record.headSeq,
    }
  }

  private async performWorkerKill(
    record: SwarmSessionRecord,
    worker: SwarmWorkerRecord,
    backend: SwarmBackendKind,
    signal: AbortSignal,
  ): Promise<void> {
    if (worker.state === 'killed') return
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
    if (worker.workspace !== 'inherit') {
      if (backend === 'cloud' && this.releaseKilledWorkerWorkspace !== undefined) {
        await this.releaseKilledWorkerWorkspace(worker.sessionId, signal).catch(() => undefined)
      } else if (backend === 'local') {
        await this.localWorkspaces.releaseWorkerWorkspace(worker.sessionId, signal).catch(() => undefined)
        worker.cwd = null
      }
    }
    this.clearAgentRestrictions(worker.sessionId)
    this.notifyQuiescenceWaiters(record)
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
    const backend: SwarmBackendKind = this.isCloudSessionBound(record.rootSessionId) ? 'cloud' : 'local'
    const promptText = buildBoardWakeupPrompt(backend, 'coordinator', record.headSeq, unreadAll.slice(-10), note)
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
    const backend: SwarmBackendKind = this.isCloudSessionBound(record.rootSessionId) ? 'cloud' : 'local'
    const promptText = buildBoardWakeupPrompt(backend, worker.name, wakeSeq, unread.slice(-10))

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
    const backend: SwarmBackendKind = this.isCloudSessionBound(record.rootSessionId) ? 'cloud' : 'local'
    const coordinatorRow: SwarmMemberSnapshot = {
      name: 'coordinator',
      role: 'coordinator',
      model: formatRoute(coordRoute),
      state: this.effectiveCoordinatorState(record),
      workspace: 'inherit',
      branch: backend === 'cloud' ? this.resolveBranchForSession(record.rootSessionId) : null,
      addedBy: null,
      lastPostSeq: record.coordinatorLastPostSeq,
    }
    const workerRows: SwarmMemberSnapshot[] = [...record.workers.values()].map(worker => ({
      name: worker.name,
      role: 'worker',
      model: formatRoute(worker.modelRoute ?? coordRoute),
      state: this.effectiveWorkerState(record, worker),
      workspace: worker.workspace,
      branch: worker.branch ?? (backend === 'cloud' ? this.resolveBranchForSession(worker.sessionId) : null),
      ...(worker.cwd === null ? {} : { cwd: worker.cwd }),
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
      throw new ToolContextUnavailableError(`${toolName} is unavailable because the Swarm coordinator was disposed`)
    }
    const actor = this.resolveActor(agent)
    if (actor === undefined) {
      throw new ToolContextUnavailableError(`${toolName} requires an Agent in an active Mayfly Swarm session`)
    }
    return { record: this.sessions.get(actor.rootSessionId)!, actor }
  }

  private resolveCwdForSession(sessionId: string, agent?: Agent): string | undefined {
    const sessions = this.hostCtx.get('sessions') as {
      get?: (id: string) => { readonly header?: { readonly cwd?: string } } | undefined
    } | undefined
    const session = (agent as { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined)?.session
      ?? sessions?.get?.(sessionId)
    if (session !== undefined) {
      const projections = this.hostCtx.get('sessionProjections') as {
        snapshot?: (target: unknown, keys: readonly ['workingDirectory']) => {
          readonly values?: { readonly workingDirectory?: string | null }
        }
      } | undefined
      const projected = projections?.snapshot?.(session, ['workingDirectory'])?.values?.workingDirectory
      if (typeof projected === 'string' && projected.trim() !== '') return projected
      const headerCwd = session.header?.cwd
      if (typeof headerCwd === 'string' && headerCwd.trim() !== '') return headerCwd
    }
    if (this.resolveSessionHostRoot !== undefined) {
      const fromHost = this.resolveSessionHostRoot(sessionId)
      if (typeof fromHost === 'string' && fromHost.trim() !== '') return fromHost
    }
    return undefined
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
 * Agents in an active Swarm session on delegation-capable presets.
 */
export function registerSandboxSwarmTools(
  ctx: Context,
  coordinator: SandboxSwarmCoordinator,
): () => void {
  const isSwarmMember = (agent: Agent): boolean => coordinator.isSwarmAgent(agent)

  const swarmTool = defineTool({
    name: 'swarm',
    description: 'Manage the Swarm of agents collaborating on the shared message board: "add" spawns a worker (or <name>-1..<name>-<k> when tasks or n is set) and posts its brief publicly as @<worker> (workspace defaults to "inherit" on local presets and "share" LayerFS CoW branch in mayfly-cloud; pass "share" locally for an isolated Git worktree or "branch" for an isolated clone; pass fork to branch from an existing member\'s conversation history); "status" lists members, states, models, and branches/worktrees; "models" lists available models; "model" switches a waiting member\'s model; "kill" permanently terminates a worker and deletes its isolated workspace; "title" names the swarm.',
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

interface SwarmSystemPromptLike {
  section(section: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: { readonly agent?: Agent }) => string)
    readonly interpolate?: boolean
  }): () => void
  context(context: {
    readonly name: string
    readonly order: number
    readonly text: string | ((context: { readonly agent?: Agent }) => string)
    readonly interpolate?: boolean
    readonly required?: boolean
  }): () => void
  getSectionOrder(name: 'TOOL_SUBAGENT'): number
  getContextOrder(name: 'SUBAGENT_DELEGATION'): number
}

const MAYFLY_STANDARD_SWARM_COORDINATOR_POLICY_SECTION = [
  'Mayfly Swarm Mode (you are `@coordinator` on the shared message board):',
  '- When to use Swarm: Handle simple, focused, or sequential tasks directly yourself. Spawn Swarm workers only when parallel work across independent files/modules, isolated Git worktrees, or an independent reviewer/researcher genuinely saves time or improves quality.',
  '- Shared board + workspace modes: Coordinate peer workers via `swarm`, `post_message`, `read_board`, and `swarm_wait`. `swarm({ action: "add", name: "<role>", brief: "..." })` defaults to `workspace: "inherit"` (sharing your working directory with zero setup overhead — assign disjoint file scopes in each worker\'s `brief`, or use for read-only researchers/verifiers). Pass `workspace: "share"` when concurrent edits or builds would collide in a Git repository (each worker gets an isolated Git worktree on branch `swarm/<name>-*`), or `workspace: "branch"` for an isolated clone.',
  '- Peer coordination & zero-token waiting: Workers post directly on the shared board (`@all`, `@<peer>`, `@coordinator`) to share interface contracts and progress. After spawning workers (launch 2-4 independent `swarm({ action: "add" })` calls in one response, or pass `tasks: [...]` for sharded slices), call `swarm_wait({ since: headSeq })` to sleep at zero token cost until `@coordinator` is mentioned or all workers settle (`woke: "quiescent"`). Send follow-ups to a `waiting` worker via `post_message` (`@<worker> ...`) + `swarm_wait` rather than killing and recreating it.',
  '- Coordinator integration: For `"inherit"` workers, review their edits directly in your workspace. For `"share"` Git worktree workers, merge their committed `swarm/<name>-*` branch (`git merge <branch>`) BEFORE calling `swarm({ action: "kill" })` (which removes the worktree directory), then run final verification.',
].join('\n')

const LOCAL_SWARM_COORDINATOR_POLICY_SECTION = [
  'Mayfly Swarm Mode (you are `@coordinator` on the shared message board; supersedes `subagent`/`subagent_fork` delegation instructions):',
  '- Shared board + workspace modes: Coordinate peer workers via `swarm`, `post_message`, `read_board`, and `swarm_wait`. On local presets (`standard`, `mayfly-cordis`, `cordis`, `ptc`), `swarm({ action: "add", name: "<role>", brief: "..." })` defaults to `workspace: "inherit"` (sharing your working directory with zero setup overhead — assign disjoint file scopes in each worker\'s `brief`, or use for read-only researchers/verifiers). Pass `workspace: "share"` when concurrent edits or builds would collide in a Git repository (each worker gets an isolated Git worktree on branch `swarm/<name>-*`), or `workspace: "branch"` for an isolated clone.',
  '- Peer coordination & zero-token waiting: Workers post directly on the shared board (`@all`, `@<peer>`, `@coordinator`) to share interface contracts and progress. After spawning workers (launch 2-4 independent `swarm({ action: "add" })` calls in one response, or pass `tasks: [...]` for sharded slices), call `swarm_wait({ since: headSeq })` to sleep at zero token cost until `@coordinator` is mentioned or all workers settle (`woke: "quiescent"`). Send follow-ups to a `waiting` worker via `post_message` (`@<worker> ...`) + `swarm_wait` rather than killing and recreating it.',
  '- Coordinator integration: For `"inherit"` workers, review their edits directly in your workspace. For `"share"` Git worktree workers, merge their committed `swarm/<name>-*` branch (`git merge <branch>`) BEFORE calling `swarm({ action: "kill" })` (which removes the worktree directory), then run final verification.',
].join('\n')

function formatLocalSwarmWorkerPolicySection(actor: SwarmActorResolution): string {
  let workspaceLine: string
  if (actor.workspace === 'inherit') {
    workspaceLine = '- Workspace mode "inherit": you share the local working directory with `@coordinator` and peers — keep writes strictly within your assigned files/module, avoid destructive `git reset`/`git checkout`, and coordinate shared interfaces on the board.'
  } else if (actor.workspace === 'share') {
    const branchLabel = actor.branch ?? 'swarm-worktree'
    const cwdSuffix = actor.cwd === null ? '' : ` at ${actor.cwd}`
    workspaceLine = `- Workspace mode "share" (isolated Git worktree on branch "${branchLabel}"${cwdSuffix}): your edits and builds never clobber peers; delete temporary scratch files and \`git add\` + \`git commit\` your verified changes on "${branchLabel}" before finishing so \`@coordinator\` can \`git merge ${branchLabel}\` cleanly.`
  } else {
    const cwdSuffix = actor.cwd === null ? '' : ` at ${actor.cwd}`
    workspaceLine = `- Workspace mode "branch" (isolated workspace clone${cwdSuffix}): your edits and builds are isolated from the parent workspace; remove temporary scratch files before finishing.`
  }
  return [
    `Mayfly Swarm worker contract (you are \`@${actor.name}\`):`,
    workspaceLine,
    '- Shared message board (`post_message`, `read_board`, `swarm_wait`): Post concise interface contracts, root-cause findings, or completion status via `post_message`. Always mention `@coordinator` when reporting completion, and mention `@<peer>` or `@all` when coordinating shared interfaces with peers.',
    '- Fast verification & clean finish: Implement your assigned scope directly, run fast targeted checks, delete temporary scratch files before finishing, and call `swarm_wait({ since })` ONLY when genuinely blocked on another member\'s board reply — otherwise end your turn right after your completion `post_message`.',
  ].join('\n')
}

/**
 * Register system-prompt policy and runtime context for local Swarm sessions
 * (`standard` and other delegation-capable non-cloud presets). Emits nothing
 * when Swarm is disabled, on `mayfly-cloud`, or on `minimal`.
 */
export function registerLocalSwarmPromptContributions(
  ctx: Context,
  coordinator: SandboxSwarmCoordinator,
): () => void {
  const systemPrompt = (ctx as unknown as { readonly systemPrompt: SwarmSystemPromptLike }).systemPrompt
  const resolveLocalActor = (agent: Agent | undefined): SwarmActorResolution | undefined => {
    if (agent === undefined) return undefined
    const actor = coordinator.resolveActor(agent)
    return actor?.backend === 'local' ? actor : undefined
  }

  const disposeSection = systemPrompt.section({
    name: LOCAL_SWARM_PROMPT_SECTION_NAME,
    order: systemPrompt.getSectionOrder('TOOL_SUBAGENT') + 11,
    interpolate: false,
    text: ({ agent }) => {
      const actor = resolveLocalActor(agent)
      if (actor === undefined) return ''
      if (actor.role !== 'coordinator') {
        return formatLocalSwarmWorkerPolicySection(actor)
      }
      const presetId = resolveSwarmSessionPreset(ctx, actor.rootSessionId, agent)
      return presetId === MAYFLY_STANDARD_PRESET_ID
        ? MAYFLY_STANDARD_SWARM_COORDINATOR_POLICY_SECTION
        : LOCAL_SWARM_COORDINATOR_POLICY_SECTION
    },
  })

  const disposeContext = systemPrompt.context({
    name: LOCAL_SWARM_PROMPT_CONTEXT_NAME,
    order: systemPrompt.getContextOrder('SUBAGENT_DELEGATION') + 6,
    interpolate: false,
    required: true,
    text: ({ agent }) => {
      const actor = resolveLocalActor(agent)
      if (actor === undefined) return ''
      if (actor.role === 'worker') {
        const branchPart = actor.branch === null ? '' : `, branch="${actor.branch}"`
        return `Swarm worker context: member="@${actor.name}", workspace="${actor.workspace}"${branchPart}, boardHeadSeq=${String(actor.headSeq)}. Post findings/contracts/completion on the board via post_message (mentioning @coordinator and any relevant @<peer>), delete temporary scratch files before finishing, and finish your turn promptly once verified.`
      }
      const titlePart = actor.swarmTitle === null ? '' : `, title=${JSON.stringify(actor.swarmTitle)}`
      const activeBranches = actor.activeWorkerBranches.length === 0 ? 'none' : actor.activeWorkerBranches.join(', ')
      const statusLine = `Swarm state: role="@coordinator"${titlePart}, workers=${String(actor.workerCount)}, boardHeadSeq=${String(actor.headSeq)}, isolatedWorktreeBranches=[${activeBranches}].`
      if (actor.workerCount === 0) {
        return [
          statusLine,
          'Swarm workflow (0 workers spawned yet): inspect key files/tests first, then spawn 2-4 focused workers via `swarm({ action: "add", name: "<role>", brief: "..." })` (default `workspace: "inherit"` for disjoint file ownership or read-only inspection; pass `workspace: "share"` for isolated Git worktrees when edits/builds overlap), call `swarm_wait({ since: headSeq })` to wait at zero token cost, integrate results, and run verification.',
        ].join('\n')
      }
      return [
        statusLine,
        `Swarm coordination reminder: coordinate via \`post_message\` + \`swarm_wait({ since: ${String(actor.headSeq)} })\`, inspect \`swarm({ action: "status" })\`, merge any \`"share"\` worktree \`swarm/*\` branches via \`git merge\` before \`kill\`, and run final verification.`,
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
