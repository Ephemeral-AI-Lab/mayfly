/**
 * Client-safe DTOs and Remote errors for the Mayfly Host capability.
 *
 * @module @ephemeral-ai/mayfly-host/types
 */

import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm/types'
import type { CredentialKey } from '@deepseek-ai/dsh-credentials/types'
import type { AuthorizationNotice } from '@deepseek-ai/dsh-authorization/types'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentListEntry } from '@deepseek-ai/dsh-subagent/client'
import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'
import type { ToolCallView, ToolResultView } from '@deepseek-ai/dsh-tools/presentation'
import type { TypertResource } from '@deepseek-ai/dsh-typert-protocol'
import type { WorkspaceChangesSummary, WorkspaceFileDiff } from '@deepseek-ai/dsh-workspace-changes/types'
import type { WorkflowAgentOutcome, WorkflowPhase, WorkflowStopReason } from '@deepseek-ai/dsh-workflow/types'
import type { ConversationJson, OutputProgress } from './conversation/types.ts'

export type * from './conversation/types.ts'
export type * from './remote/stats-contract.ts'
export type * from './remote/trace-contract.ts'

/** Settled native Job rows; current resident rows still come from job.list. */
export interface MayflyJobHistoryEntry {
  readonly id: string
  readonly owner: string
  readonly kind: string
  readonly label: string
  readonly startedAt: number
  readonly finishedAt: number
  readonly status: 'completed' | 'killed' | 'failed'
  readonly detail?: string | undefined
  readonly output: { readonly total: 0, readonly earliest: 0 }
}

/** Whole immutable background-job projection snapshot; wire identities are serialized native brands. */
export interface MayflyJobsProjection {
  /** Durable settled background jobs (unpromoted foreground shell calls excluded). */
  readonly history: readonly MayflyJobHistoryEntry[]
  /** Job ids currently or recently attached to an unpromoted foreground shell call (`bash`/`pwsh`). */
  readonly foregroundIds: readonly string[]
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    /** Durable background-job history plus foreground shell exclusions; never invents live jobs. */
    mayflyJobs: SessionProjectionSummaryExcluded<MayflyJobsProjection>
  }
}

/** Mayfly Host features advertised by the capabilities handshake. */
export type MayflyHostFeature =
  | 'mayflyConversation'
  | 'presentTools'
  | 'followWorkflow'
  | 'gitStatus'
  | 'mcpCatalog'
  | 'toolCatalog'
  | 'mayflySettings'
  | 'skillCatalog'
  | 'retractTurn'
  | 'modelCatalogDetails'
  | 'defaultModel'
  | 'authorization'
  | 'permissionCatalogDetails'
  | 'providerBalance'
  | 'settingsDocument'
  | 'subagentTree'
  | 'subagentStop'
  | 'workspaceChanges'
  | 'workspacePath'
  | 'mcpResources'
  | 'stats'
  | 'trace'
  | 'deliveredFiles'
  | 'btwFork'
  | 'sandbox'

/** Version and feature facts a Client validates before entering its UI. */
export interface MayflyHostCapabilities {
  readonly protocolVersion: number
  readonly hostVersion: string
  readonly requiredDshVersion: string
  readonly features: readonly MayflyHostFeature[]
}

/** Details of a requested feature absent from this Host composition. */
export interface MayflyHostCapabilityUnavailableDetails {
  readonly feature: string
}

/** Session identity carried by a Host-scoped request or failure. */
export interface MayflyHostSessionRequest {
  readonly sessionId: SessionId
}

/** Capture the source's complete current tail unless an exact inclusive cut is supplied. */
export interface MayflyBtwForkRequest extends MayflyHostSessionRequest {
  readonly atSeq?: number
  readonly allowMigration?: boolean
}

/** Native ordinary child identity and its exact inherited prefix; an empty source has no floor. */
export interface MayflyBtwForkValue {
  readonly sessionId: SessionId
  readonly historyFloorSeq?: number
}

/** Mayfly Host domain failures carried by the standard Remote error union. */
export type MayflyHostErrorCode =
  | 'mayflyHost/capability-unavailable'
  | 'mayflyHost/agent-unavailable'
  | 'mayflyHost/session-stale'
  | 'mayflyHost/session-directory-unavailable'
  | 'mayflyHost/authorization-unavailable'
  | 'mayflyHost/authorization-in-flight'
  | 'mayflyHost/authorization-failed'
  | 'mayflyHost/settings-conflict'
  | 'mayflyHost/settings-read-only'
  | 'mayflyHost/settings-document-unavailable'
  | 'mayflyHost/subagent-tree-unavailable'
  | 'mayflyHost/subagent-stop-unavailable'
  | 'mayflyHost/subagent-stop-unauthorized'
  | 'mayflyHost/mcp-resource-failed'
  | 'mayflyHost/delivery-unavailable'
  | 'mayflyHost/sandbox-unavailable'
  | 'mayflyHost/sandbox-confirm-required'
  | 'mayflyHost/sandbox-action-failed'
  | 'mayflyHost/swarm-action-failed'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface TypertResourceMap {
    /** One Session addressed by a Mayfly Remote request. */
    session: TypertResource<SessionId>
  }

  interface RemoteErrorDetailsMap {
    /** A requested Mayfly feature is not available in this Host composition. */
    'mayflyHost/capability-unavailable': MayflyHostCapabilityUnavailableDetails
    /** A child Session has no live exact Agent and cannot be resumed through ordinary Session routing. */
    'mayflyHost/agent-unavailable': MayflyHostSessionRequest
    /** The exact Agent or effective directory changed before the operation completed. */
    'mayflyHost/session-stale': { readonly sessionId?: SessionId | undefined }
    /** Neither the working-directory projection nor Session metadata names a Host directory. */
    'mayflyHost/session-directory-unavailable': MayflyHostSessionRequest
    /** No native authorization flow or requested method exists for this key. */
    'mayflyHost/authorization-unavailable': { readonly key: string }
    /** This credential already has an active authorization operation. */
    'mayflyHost/authorization-in-flight': { readonly key: string }
    /** The native authorization flow failed without a public outcome. */
    'mayflyHost/authorization-failed': { readonly key: string }
    /** The settings document changed since the caller's content revision. */
    'mayflyHost/settings-conflict': { readonly expectedRevision: string, readonly actualRevision: string }
    /** The settings document is not writable. */
    'mayflyHost/settings-read-only': Record<string, never>
    /** The settings document could not be read or prepared. */
    'mayflyHost/settings-document-unavailable': Record<string, never>
    /** A passive native descendant or live opening read could not complete. */
    'mayflyHost/subagent-tree-unavailable': MayflyHostSessionRequest & { readonly reason: string }
    /** A requested subagent stop failed its current native catalog/liveness guards. */
    'mayflyHost/subagent-stop-unavailable': { readonly childId: string, readonly reason: string }
    /** The exact direct parent no longer owns the resident child activation. */
    'mayflyHost/subagent-stop-unauthorized': { readonly childId: string }
    /** A requested delivery is absent from the exact Session's recorded projection. */
    'mayflyHost/delivery-unavailable': MayflyDeliveredFileRequest
    /** A native MCP resource operation returned an error result. */
    'mayflyHost/mcp-resource-failed': { readonly server: string, readonly message: string }
    /** Cloud sandbox service, binding, or credential is unavailable for this Session. */
    'mayflyHost/sandbox-unavailable': MayflyHostSessionRequest
    /** An explicit human confirmation flag (`confirm: true`) was not supplied for export-apply or destroy. */
    'mayflyHost/sandbox-confirm-required': MayflyHostSessionRequest
    /** A cloud sandbox lifecycle or transfer action failed with a client-safe message. */
    'mayflyHost/sandbox-action-failed': MayflyHostSessionRequest & { readonly action: MayflySandboxActionKind }
    /** A Swarm worker management action failed with a client-safe message. */
    'mayflyHost/swarm-action-failed': MayflySwarmKillRequest
  }
}

/** Durable result fields an official tool presenter consumes. */
export interface MayflyToolResultInput {
  readonly content: readonly ContentBlock[]
  readonly isError: boolean
  readonly meta?: ConversationJson | undefined
}

/** One changed tool entry requiring presentation resolution. */
export interface MayflyToolPresentationInput extends MayflyHostSessionRequest {
  readonly callId: string
  readonly updatedSeq: number
  readonly name: string
  readonly arguments: string
  readonly result?: MayflyToolResultInput | undefined
}

/** Incremental presentation request; unchanged Transcript entries are omitted. */
export interface MayflyPresentToolsRequest {
  readonly entries: readonly MayflyToolPresentationInput[]
}

type JsonCallView<View> = View extends { readonly rawInput?: unknown }
  ? Omit<View, 'rawInput'> & { readonly rawInput?: ConversationJson | undefined }
  : View

/** Native call presentation with arbitrary presenter input constrained to lossless JSON. */
export type MayflyToolCallView = JsonCallView<ToolCallView>

/** JSON-safe presenter output for one tool entry; absent views use the generic card. */
export interface MayflyToolPresentation {
  readonly updatedSeq: number
  readonly call?: MayflyToolCallView | undefined
  readonly result?: ToolResultView | undefined
}

/** Presenter results keyed by Session identity, then tool Call identity. */
export type MayflyToolPresentationMap = Readonly<Record<string, Readonly<Record<string, MayflyToolPresentation>>>>

/** Batch response containing every requested entry. */
export interface MayflyPresentToolsResponse {
  readonly presentations: MayflyToolPresentationMap
}

/** Known working-tree facts behind the Git badge. */
export interface MayflyGitTreeStatus {
  readonly branch: string
  readonly dirty: boolean
  readonly ahead: number
  readonly behind: number
  readonly diffAdded: number
  readonly diffDeleted: number
}

/** Branch known but working-tree status unknown after a failed probe. */
export interface MayflyGitUnknownStatus {
  readonly branch: string
  readonly unknown: true
}

/** Current Host working-copy state; `null` means no repository or a failed branch probe. */
export type MayflyGitStatus = MayflyGitTreeStatus | MayflyGitUnknownStatus

/** Model-facing tool schema with lossless-JSON parameters and no callbacks. */
export type MayflyToolSchema = Omit<ToolSchema, 'parameters'> & {
  readonly parameters?: Readonly<Record<string, ConversationJson>>
}

/**
 * Session-scoped MCP tool visibility: `synced` when the exact Agent sees at
 * least one of the server's registered tools, `restricted` when its preset or
 * permission scope hides them all. Connection health and configuration belong
 * to the native `mcpManager` Remote.
 */
export type MayflyMcpStatus = 'synced' | 'restricted'

/** One server discovered through its registered tool namespace. */
export interface MayflyMcpServer {
  readonly entryId: string
  readonly serverName: string
  readonly status: MayflyMcpStatus
  readonly registeredCount: number
  readonly toolsVisible: readonly MayflyToolSchema[]
}

/** Construction-frozen MCP tool visibility for the exact Session. */
export interface MayflyMcpCatalog {
  readonly servers: readonly MayflyMcpServer[]
  readonly orphanCount: number
}

/** Construction-frozen session-visible tool schemas. */
export interface MayflyToolCatalog {
  readonly tools: readonly MayflyToolSchema[]
}

/** One workflow child call and its outcome, addressed by its child Session. */
export interface MayflyWorkflowAgent {
  readonly seq: number
  readonly label: string
  readonly phase?: string | undefined
  readonly childId: SessionId
  readonly outcome?: WorkflowAgentOutcome | undefined
  /** The Session lifecycle ended before this member settled. */
  readonly interrupted?: true | undefined
}

/** One top-level workflow run attributed to the followed parent Session. */
export interface MayflyWorkflowRun {
  readonly id: string
  readonly name: string
  readonly phases?: readonly WorkflowPhase[] | undefined
  readonly phasesSeen: readonly string[]
  readonly currentPhase?: string | undefined
  readonly agents: readonly MayflyWorkflowAgent[]
  readonly startedAt: number
  readonly stopReason?: WorkflowStopReason | undefined
  readonly endedAt?: number | undefined
  readonly agentsStarted?: number | undefined
  /** The Session lifecycle ended before this run settled; `stopReason` remains absent. */
  readonly interrupted?: true | undefined
}

/** Complete Workflow state for one parent Session. */
export interface MayflyWorkflowSnapshot {
  readonly sessionId: SessionId
  readonly runs: readonly MayflyWorkflowRun[]
}

/** Opening baseline or atomic replacement of the complete Workflow snapshot. */
export type MayflyWorkflowFrame =
  | { readonly type: 'baseline'; readonly value: MayflyWorkflowSnapshot }
  | { readonly type: 'replacement'; readonly value: MayflyWorkflowSnapshot }

/** Exact running human message retraction request. */
export interface MayflyRetractTurnRequest extends MayflyHostSessionRequest {
  readonly messageId: string
}

/** One user-invocable skill with the source/provider detail current panels display. */
export interface MayflySkillSummary {
  readonly path?: string | undefined
  readonly name: string
  readonly description: string
  readonly whenToUse?: string | undefined
  readonly source: string
  readonly provider: string
  readonly modelInvocable: boolean
}

/** One complete skill discovery observation. */
export interface MayflySkillCatalog {
  readonly skills: readonly MayflySkillSummary[]
  readonly complete: boolean
}

/** One picker row with exact adapter-owned context and reasoning metadata. */
export interface MayflyModelCatalogItem {
  readonly provider: string
  readonly id: string
  readonly name: string
  readonly providerLabel: string
  readonly contextWindow?: number | undefined
  readonly efforts?: readonly string[] | undefined
  readonly defaultEffort?: string | undefined
}

/** Optional provider filter for model detail discovery. */
export interface MayflyModelCatalogRequest {
  readonly provider?: string | undefined
}

/** Provider rows whose listings loaded, with failures omitted as advisory catalogs permit. */
export interface MayflyModelCatalogDetails {
  readonly items: readonly MayflyModelCatalogItem[]
}

/** Provider/model/reasoning selection independent of a Session. */
export interface MayflyModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string | undefined
}

/** Read the saved default or replace it through the native default-model owner. */
export type MayflyDefaultModelRequest =
  | { readonly operation: 'read' }
  | ({ readonly operation: 'select' } & MayflyModelSelection)

/** One credential authorization attempt. */
export interface MayflyAuthorizationRequest {
  readonly key: CredentialKey
  readonly method?: string | undefined
}

/** Presentation-safe prompt data with native AbortSignals removed. */
export type MayflyAuthorizationPrompt =
  | { readonly kind: 'text' | 'secret', readonly message: string, readonly placeholder?: string | undefined }
  | {
    readonly kind: 'select'
    readonly message: string
    readonly options: readonly { readonly id: string, readonly label: string, readonly description?: string | undefined }[]
  }

/** Structured authorization operation events. */
export type MayflyAuthorizationFrame =
  | { readonly type: 'started', readonly operationId: string }
  | { readonly type: 'notice', readonly operationId: string, readonly notice: AuthorizationNotice }
  | { readonly type: 'prompt', readonly operationId: string, readonly promptId: string, readonly prompt: MayflyAuthorizationPrompt }
  | { readonly type: 'prompt-ended', readonly operationId: string, readonly promptId: string }
  | { readonly type: 'settled', readonly operationId: string, readonly status: 'authorized' | 'cancelled' }

/** Client answers addressed to one exact operation and prompt. */
export type MayflyAuthorizationAnswer =
  | { readonly type: 'answer', readonly operationId: string, readonly promptId: string, readonly value: string }
  | { readonly type: 'decline', readonly operationId: string, readonly promptId: string }

/** Native knob bundle behind one selectable permission row. */
export interface MayflyPermissionSpec {
  readonly sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly approval: 'ask' | 'never'
}

/** Permission rows and bundles, plus the exact Session or future-Session default yolo state. */
export interface MayflyPermissionCatalogDetails {
  readonly options: readonly { readonly value: string, readonly name: string, readonly description?: string | undefined }[]
  readonly defaultOptions: readonly { readonly value: string, readonly name: string, readonly description?: string | undefined }[]
  readonly defaultPreset: string
  readonly specs: Readonly<Record<string, MayflyPermissionSpec>>
  readonly yolo: boolean
}

/** Exact passive Session read; omission reads the native default for future Sessions. */
export interface MayflyPermissionCatalogRequest {
  readonly sessionId?: SessionId | undefined
}

/** One API wallet, preserving decimal strings exactly as the provider returned them. */
export interface MayflyWallet {
  readonly currency: 'CNY' | 'USD'
  readonly total: string
  readonly toppedUp?: string | undefined
  readonly granted?: string | undefined
}

/** Balance of the official API-key route, without its credential or endpoint internals. */
export type MayflyProviderBalance =
  | { readonly status: 'ready', readonly wallets: readonly MayflyWallet[], readonly available?: boolean | undefined }
  | { readonly status: 'unavailable', readonly reason: 'network' | 'rejected' | 'no-key' }

/** Raw settings text and its SHA-256 content revision. */
export interface MayflySettingsDocument {
  readonly writable: boolean
  readonly content: string
  readonly revision: string
}

/** Compare-and-write input for the actual settings document. */
export interface MayflySettingsDocumentWrite {
  readonly content: string
  readonly expectedRevision: string
}

/** Native refusal rendered by the shared reference Agents tree before confirmation. */
export type MayflySubagentStopBlocked = 'not-continuable' | 'not-live' | 'live-descendants' | 'parent-not-live'

/** Native complete descendant row and readonly current live measurements. */
export type MayflySubagentTreeEntry = SubagentListEntry & {
  readonly parentId: SessionId
  readonly depth: number
  readonly live?: boolean
  readonly tokens?: number
  /** Input with its cache: `tokens` less `outputTokens`, over the settled steps. */
  readonly inputTokens?: number
  readonly outputTokens?: number
  /** The first tool the child runs now (arguments complete), when it runs one. */
  readonly currentTool?: string
  /** The attempt streaming now, for the rate a row shows. */
  readonly outputProgress?: OutputProgress
  readonly toolCount?: number
  readonly liveChars?: number
  readonly settledMs?: number
  readonly activeSince?: number
  readonly streamPhase?: 'thinking' | 'composing'
  readonly stopBlocked?: MayflySubagentStopBlocked
}

/** Stop a selected descendant of the authorized root, through its actual direct parent. */
export interface MayflySubagentStopRequest extends MayflyHostSessionRequest {
  readonly childSessionId: SessionId
}

/** Sent only after native teardown finishes; the stored child conversation remains. */
export interface MayflySubagentStopValue {
  readonly kind: 'success'
  readonly text: string
}

/** One recorded per-turn summary identity. */
export interface MayflyWorkspaceChangesRequest extends MayflyHostSessionRequest {
  readonly seq: number
}

/** One changed-file comparison identity within that summary. */
export interface MayflyWorkspaceDiffRequest extends MayflyWorkspaceChangesRequest {
  readonly index: number
}

/** Native summary values are returned directly; `null` replaces an unavailable record. */
export type MayflyWorkspaceChangesSummaryResult = WorkspaceChangesSummary | null
/** Native diff values are returned directly; `null` replaces an unavailable record. */
export type MayflyWorkspaceFileDiffResult = WorkspaceFileDiff | null

/** Canonical existing-workspace lookup by path, without creation or mutation. */
export interface MayflyWorkspacePathRequest {
  readonly path: string
}

/** Client-safe workspace identity used by placement code. */
export interface MayflyWorkspace {
  readonly id: string
  readonly path: string
  readonly title: string
}

/** Page of resources or resource templates from one exact Agent's MCP scope. */
export interface MayflyMcpResourceListRequest extends MayflyHostSessionRequest {
  readonly server: string
  readonly kind: 'resources' | 'templates'
  readonly cursor?: string | undefined
}

/** JSON-safe MCP metadata row with provider-specific fields preserved. */
export type MayflyMcpResourceItem = Readonly<Record<string, ConversationJson>>

/** One resource/template page and its server-owned continuation cursor. */
export interface MayflyMcpResourcePage {
  readonly items: readonly MayflyMcpResourceItem[]
  readonly cursor?: string | undefined
}

/** Explicit resource body read from one exact Agent's MCP scope. */
export interface MayflyMcpResourceReadRequest extends MayflyHostSessionRequest {
  readonly server: string
  readonly uri: string
}

/** Text and binary summaries; raw binary bytes never cross Remote. */
export interface MayflyMcpResourceBody {
  readonly text: string
}

/** Read only a recorded delivery identity; callers cannot supply arbitrary paths. */
export interface MayflyDeliveredFileRequest extends MayflyHostSessionRequest {
  readonly deliveryId: string
  readonly preview?: boolean
}

/** Host-native filesystem facts and an optional bounded text preview. */
export interface MayflyDeliveredFileDetail {
  readonly path: string
  readonly displayPath: string
  readonly fileType?: 'file' | 'directory' | 'other'
  readonly size?: number
  readonly preview?: string
}

/** Latest native workspace comparison retained by a resident Session. */
export interface MayflyLatestWorkspaceChanges {
  readonly seq: number
  readonly summary: WorkspaceChangesSummary
}

/** Lifecycle state of a Session's cloud sandbox as observed by Remote clients. */
export type MayflySandboxState =
  | 'cold'
  | 'waking'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'failed'
  | 'disposed'

/** Storage backing tier active inside a cloud sandbox. */
export type MayflySandboxStorageTier = 'native-fs' | 'loop-ext4' | 'tmpfs'

/** Conflict policy for Host <-> Sandbox import/export when both sides modified a path. */
export type MayflySandboxConflictPolicy = 'fail' | 'overwrite' | 'skip'

/** Per-file disposition relative to `host-base` and the destination filesystem. */
export type MayflySandboxTransferDisposition = 'added' | 'fast-forward' | 'conflict' | 'deleted'

/** One changed file inside a cloud sandbox export preview. */
export interface MayflySandboxExportFileDiff {
  readonly path: string
  readonly status: 'added' | 'modified' | 'deleted'
  readonly disposition?: MayflySandboxTransferDisposition | undefined
  readonly sizeBytes?: number | undefined
  readonly binary?: boolean | undefined
}

/** Readonly preview before applying an explicit human-approved export to local disk. */
export interface MayflySandboxExportPreview {
  readonly hostRoot: string
  readonly localDirty: boolean
  readonly files: readonly MayflySandboxExportFileDiff[]
  readonly patch: string
  readonly mode?: 'branch' | 'paths' | undefined
  readonly branch?: string | undefined
  readonly targetDir?: string | null | undefined
  readonly overwriteCount?: number | undefined
  readonly unchangedCount?: number | undefined
  readonly conflictCount?: number | undefined
  readonly conflicts?: readonly string[] | undefined
}

/** One changed file inside a cloud sandbox import preview. */
export interface MayflySandboxImportFileDiff {
  readonly path: string
  readonly status: 'added' | 'modified'
  readonly disposition: 'added' | 'fast-forward' | 'conflict'
  readonly sizeBytes?: number | undefined
  readonly binary?: boolean | undefined
}

/** Readonly preview before applying a Host -> Sandbox import when conflicts exist. */
export interface MayflySandboxImportPreview {
  readonly hostRoot: string
  readonly branch: string
  readonly mode: 'workspace' | 'paths'
  readonly targetDir: string | null
  readonly fileCount: number
  readonly archiveBytes: number
  readonly unchangedCount: number
  readonly conflictCount: number
  readonly conflicts: readonly string[]
  readonly excludedSecretsCount: number
  readonly files: readonly MayflySandboxImportFileDiff[]
  readonly truncated: boolean
  readonly patch: string
}

/** Non-secret per-workspace cloud sandbox configuration persisted in `.mayfly/sandbox.json`. */
export interface MayflySandboxWorkspaceConfig {
  readonly apiUrl?: string | undefined
  readonly sandboxUrl?: string | undefined
  readonly domain?: string | undefined
  readonly template?: string | undefined
  readonly idlePauseMs?: number | undefined
  readonly approvalHoldTimeoutMs?: number | undefined
  readonly loopImageSizeGb?: number | undefined
}

/** Passive, client-safe status snapshot of a Session's cloud sandbox and LayerFS state. */
export interface MayflySandboxStatus {
  readonly enabled: boolean
  readonly state: MayflySandboxState
  readonly sandboxId: string | null
  readonly storageTier: MayflySandboxStorageTier | null
  readonly activeLeases: number
  readonly currentBranch: string | null
  readonly publishedLayer: string | null
  readonly lastWakeMs: number | null
  readonly lastPauseMs: number | null
  readonly lastError: string | null
  readonly hostRoot?: string | null | undefined
  readonly workspaceConfigPath?: string | null | undefined
  readonly workspaceConfig?: MayflySandboxWorkspaceConfig | null | undefined
  readonly swarmEnabled?: boolean | undefined
}

/** Explicit lifecycle and Import/Export actions supported by `mayflyHost.sandboxAction`. */
export type MayflySandboxActionKind =
  | 'prewarm'
  | 'wake'
  | 'pause'
  | 'import-preview'
  | 'import'
  | 'export-preview'
  | 'export-apply'
  | 'rebuild'
  | 'destroy'
  | 'save-config'
  | 'configure-swarm'

/** Session-scoped request to invoke one explicit cloud sandbox action. */
export interface MayflySandboxActionRequest extends MayflyHostSessionRequest {
  readonly action: MayflySandboxActionKind
  readonly confirm?: boolean | undefined
  readonly allowDirty?: boolean | undefined
  readonly onConflict?: MayflySandboxConflictPolicy | undefined
  readonly includeDiff?: boolean | undefined
  readonly workspaceConfig?: MayflySandboxWorkspaceConfig | undefined
  readonly branch?: string | undefined
  readonly paths?: readonly string[] | undefined
  readonly targetDir?: string | undefined
  readonly includeIgnored?: boolean | undefined
  readonly extraExcludes?: readonly string[] | undefined
  readonly swarmEnabled?: boolean | undefined
  readonly swarmTitle?: string | undefined
}

/** Client-safe result returned by `mayflyHost.sandboxAction`. */
export interface MayflySandboxActionResult {
  readonly action: MayflySandboxActionKind
  readonly status: MayflySandboxStatus
  readonly message: string
  readonly importPreview?: MayflySandboxImportPreview | undefined
  readonly exportPreview?: MayflySandboxExportPreview | undefined
  readonly appliedFiles?: readonly string[] | undefined
  readonly deletedFiles?: readonly string[] | undefined
  readonly importedFiles?: number | undefined
  readonly skippedFiles?: readonly string[] | undefined
}

/** Execution backend for a Swarm session (`cloud` for `mayfly-cloud`, `local` for Host presets). */
export type MayflySwarmBackendKind = 'cloud' | 'local'

/** Workspace isolation mode for a Swarm member. */
export type MayflySwarmWorkspaceMode = 'share' | 'branch' | 'inherit'

/** Lifecycle state of a Swarm member on the shared message board. */
export type MayflySwarmMemberState = 'working' | 'waiting' | 'stopped' | 'killed'

/** Client-safe message posted on the Swarm shared message board. */
export interface MayflySwarmBoardMessage {
  readonly seq: number
  readonly author: string
  readonly text: string
  readonly mentions: readonly string[]
  readonly createdAt: number
}

/** Client-safe roster entry for one Swarm member, including its native Session identity. */
export interface MayflySwarmMember {
  readonly sessionId: string
  readonly name: string
  readonly role: 'coordinator' | 'worker'
  readonly model: string | null
  readonly state: MayflySwarmMemberState
  readonly workspace: MayflySwarmWorkspaceMode
  readonly branch: string | null
  readonly cwd: string | null
  readonly addedBy: string | null
  readonly lastPostSeq: number | null
}

/** Resolved Swarm identity for the queried Session itself. */
export interface MayflySwarmMemberIdentity {
  readonly name: string
  readonly role: 'coordinator' | 'worker'
  readonly workspace: MayflySwarmWorkspaceMode
  readonly branch: string | null
  readonly cwd: string | null
  readonly addedBy: string | null
}

/** Passive, client-safe snapshot of a Session's Swarm state, anchored to its root Session. */
export interface MayflySwarmStatus {
  readonly enabled: boolean
  readonly rootSessionId: string
  readonly title: string | null
  readonly backend: MayflySwarmBackendKind
  readonly headSeq: number
  readonly members: readonly MayflySwarmMember[]
  readonly messages: readonly MayflySwarmBoardMessage[]
  readonly current?: MayflySwarmMemberIdentity | undefined
}

/** Session-scoped request to terminate one Swarm worker cleanly. */
export interface MayflySwarmKillRequest extends MayflyHostSessionRequest {
  readonly workerName: string
}
