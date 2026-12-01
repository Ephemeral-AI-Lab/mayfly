/**
 * Shared type-only contracts for Mayfly's cloud sandbox driver, lease state
 * machine, LayerFS 2.0 bridge, and transparent Host routing layer.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/contracts
 */

import type { Agent } from '@deepseek-ai/dsh-agent'

/** Supported cloud sandbox driver identifiers. */
export type SandboxDriverKind = 'e2b'

/** Lifecycle state of a managed cloud sandbox session. */
export type SandboxLeaseState =
  | 'cold'
  | 'waking'
  | 'running'
  | 'pausing'
  | 'paused'
  | 'failed'
  | 'disposed'

/** Active lease holder category controlling automatic pause behavior. */
export type SandboxLeaseKind = 'tool' | 'job' | 'approval' | 'manual'

/** Storage tier selected inside the cloud sandbox for LayerFS backing. */
export type SandboxStorageTier = 'native-fs' | 'loop-ext4' | 'tmpfs'

/** Capability flags declared by a concrete SandboxDriver implementation. */
export interface SandboxDriverCapabilities {
  readonly pauseResume: boolean
  readonly preservesMemoryAcrossPause: boolean
  readonly preservesFuseAcrossPause: boolean
  readonly supportsFileTransfer: boolean
}

/** Configuration for creating or connecting to an E2B-compatible sandbox. */
export interface E2bDriverConfig {
  readonly apiUrl?: string
  readonly sandboxUrl?: string
  readonly domain?: string
  readonly apiKey: string
  readonly template: string
  readonly defaultTimeoutSec?: number
  readonly requestTimeoutMs?: number
  readonly preservesFuseAcrossPause?: boolean
}

/** Options for creating a new cloud sandbox instance. */
export interface SandboxCreateOptions {
  readonly template?: string
  readonly timeoutSec?: number
  readonly metadata?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
}

/** Live metadata for a provisioned cloud sandbox instance. */
export interface SandboxInstance {
  readonly id: string
  readonly driver: SandboxDriverKind
  readonly template: string
  readonly domain?: string
  readonly envdAccessToken?: string
  readonly createdAt: number
}

/** Request to execute one command inside a cloud sandbox. */
export interface SandboxExecRequest {
  readonly command: string
  readonly cwd?: string
  readonly user?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

/** Result of one command execution inside a cloud sandbox. */
export interface SandboxExecResult {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly timedOut: boolean
  readonly aborted: boolean
}

/** Parameters for starting a persistent interactive process session inside a cloud sandbox. */
export interface SandboxSessionStartRequest {
  readonly command: string
  readonly cwd?: string
  readonly user?: string
  readonly env?: Readonly<Record<string, string>>
  readonly signal?: AbortSignal
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

/** Persistent bidirectional process handle running inside a cloud sandbox. */
export interface SandboxProcessSession {
  readonly pid: number
  readonly alive: boolean
  writeStdin(data: string | Uint8Array, signal?: AbortSignal): Promise<void>
  closeStdin(signal?: AbortSignal): Promise<void>
  kill(): Promise<void>
  readonly closed: Promise<void>
}

/** Provider-neutral cloud sandbox driver seam (E2B default, extensible to Boat/Sprites). */
export interface SandboxDriver {
  readonly kind: SandboxDriverKind
  readonly capabilities: SandboxDriverCapabilities
  create(options?: SandboxCreateOptions): Promise<SandboxInstance>
  connect(sandboxId: string, options?: { readonly timeoutSec?: number, readonly signal?: AbortSignal }): Promise<SandboxInstance>
  pause(sandboxId: string, signal?: AbortSignal): Promise<void>
  kill(sandboxId: string, signal?: AbortSignal): Promise<void>
  exec(instance: SandboxInstance, request: SandboxExecRequest): Promise<SandboxExecResult>
  startSession?(instance: SandboxInstance, request: SandboxSessionStartRequest): Promise<SandboxProcessSession>
  uploadBytes(instance: SandboxInstance, remotePath: string, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  downloadBytes(instance: SandboxInstance, remotePath: string, signal?: AbortSignal): Promise<Uint8Array>
  getPortUrl(instance: SandboxInstance, port: number): string
}

/** Released handle for one active sandbox lease. */
export interface SandboxLeaseHandle {
  readonly id: string
  readonly kind: SandboxLeaseKind
  release(): void
}

/** Pre-pause / post-resume hooks invoked by SandboxLeaseManager. */
export interface SandboxLifecycleHooks {
  readonly onCreated?: (instance: SandboxInstance, signal: AbortSignal) => Promise<void>
  readonly onPrePause?: (instance: SandboxInstance, signal: AbortSignal) => Promise<void>
  readonly onPostResume?: (instance: SandboxInstance, signal: AbortSignal) => Promise<void>
}

/** Readonly snapshot of a Session's sandbox lease state. */
export interface SandboxLeaseSnapshot {
  readonly state: SandboxLeaseState
  readonly sandboxId: string | null
  readonly activeLeases: number
  readonly leaseCounts: Readonly<Record<SandboxLeaseKind, number>>
  readonly lastWakeMs: number | null
  readonly lastPauseMs: number | null
  readonly lastError: string | null
}

/** LayerFS 2.0 branch descriptor returned by LayerFsBridge. */
export interface LayerFsBranchSummary {
  readonly name: string
  readonly head: string | null
  readonly base: string | null
  readonly isMain: boolean
  readonly workspace: string | null
  readonly dirty?: boolean
}

/** LayerFS 2.0 commit summary entry. */
export interface LayerFsCommitSummary {
  readonly id: string
  readonly message?: string
  readonly createdAt?: string
  readonly via?: string
}

/** Structured file conflict returned by LayerFS 2.0 branch.merge. */
export interface LayerFsConflictFile {
  readonly path: string
  readonly line?: number
  readonly ours?: readonly string[]
  readonly theirs?: readonly string[]
  readonly detail?: string
}

/** Structured outcome of a LayerFS 2.0 branch merge. */
export type LayerFsMergeOutcome =
  | {
    readonly status: 'merged'
    readonly commitId: string | null
    readonly summary: string
    readonly branch?: string
    readonly mainHead?: string | null
    readonly checkedOut?: boolean
    readonly currentBranch?: string
  }
  | {
    readonly status: 'conflict'
    readonly files: readonly LayerFsConflictFile[]
    readonly message: string
    readonly sourceBranch?: string
    readonly targetBranch?: string
    readonly currentBranch?: string
    readonly mainHead?: string | null
    readonly patch?: string
    readonly resolutionHint?: string
  }

/** Structured outcome of publishing a branch to main. */
export type LayerFsPublishOutcome =
  | {
    readonly status: 'published'
    readonly layer: string | null
    readonly commitId: string | null
    readonly mainHead?: string | null
  }
  | { readonly status: 'head_moved', readonly message: string, readonly mainHead?: string | null }

/** Conflict policy when a path changed on both Host and Sandbox sides. */
export type SandboxTransferConflictPolicy = 'fail' | 'overwrite' | 'skip'

/** Per-file disposition relative to `host-base` and destination content. */
export type SandboxTransferDisposition = 'added' | 'fast-forward' | 'conflict' | 'deleted'

/** Preview of files to be exported from cloud sandbox to local directory. */
export interface SandboxExportFileDiff {
  readonly path: string
  readonly status: 'added' | 'modified' | 'deleted'
  readonly disposition?: SandboxTransferDisposition
  readonly sizeBytes?: number
  readonly binary?: boolean
}

/** Preview snapshot before applying an explicit human-approved export to local disk. */
export interface SandboxExportPreview {
  readonly hostRoot: string
  readonly localDirty: boolean
  readonly files: readonly SandboxExportFileDiff[]
  readonly patch: string
  readonly mode?: 'branch' | 'paths'
  readonly branch?: string
  readonly targetDir?: string | null
  readonly overwriteCount?: number
  readonly unchangedCount?: number
  readonly conflictCount?: number
  readonly conflicts?: readonly string[]
}

/** Per-file detail for a Host -> Sandbox import preview or execution. */
export interface SandboxImportFileDiff {
  readonly path: string
  readonly status: 'added' | 'modified'
  readonly disposition: 'added' | 'fast-forward' | 'conflict'
  readonly sizeBytes?: number
  readonly binary?: boolean
}

/** Request parameters for Agent-layer `sandbox_import` (Host -> Cloud Sandbox). */
export interface SandboxImportRequest {
  readonly branch?: string
  readonly paths?: readonly string[]
  readonly targetDir?: string
  readonly extraExcludes?: readonly string[]
  readonly onConflict?: SandboxTransferConflictPolicy
  readonly includeDiff?: boolean
  readonly dryRun?: boolean
}

/** Structured result of `sandbox_import` (both `dryRun` preview and applied import). */
export interface SandboxImportResult {
  readonly dryRun: boolean
  readonly mode: 'workspace' | 'paths'
  readonly branch: string
  readonly hostRoot: string
  readonly targetDir: string | null
  readonly fileCount: number
  readonly archiveBytes: number
  readonly unchangedCount: number
  readonly conflictCount: number
  readonly conflicts: readonly string[]
  readonly files: readonly string[]
  readonly fileDetails: readonly SandboxImportFileDiff[]
  readonly truncated: boolean
  readonly excludedSecretsCount: number
  readonly skipped: readonly string[]
  readonly patch: string
  readonly commitId: string | null
  readonly head?: string | null
  readonly mainHead?: string | null
}

/** Request parameters for Agent-layer `sandbox_export` (Cloud Sandbox -> Host). */
export interface SandboxExportRequest {
  readonly branch?: string
  readonly paths?: readonly string[]
  readonly targetDir?: string
  readonly includeIgnored?: boolean
  readonly allowDirty?: boolean
  readonly onConflict?: SandboxTransferConflictPolicy
  readonly includeDiff?: boolean
  readonly dryRun?: boolean
}

/** Uncapped per-status counts for a `sandbox_export` result. */
export interface SandboxExportCounts {
  readonly total: number
  readonly added: number
  readonly modified: number
  readonly deleted: number
  readonly conflicts: number
  readonly unchanged: number
}

/** Structured result of `sandbox_export` (both `dryRun` preview and applied export). */
export interface SandboxExportResult {
  readonly dryRun: boolean
  readonly mode: 'branch' | 'paths'
  readonly branch: string
  readonly hostRoot: string
  readonly targetDir: string | null
  readonly localDirty: boolean
  readonly overwriteCount: number
  readonly unchangedCount: number
  readonly conflictCount: number
  readonly conflicts: readonly string[]
  readonly fileCount: number
  readonly counts: SandboxExportCounts
  readonly files: readonly SandboxExportFileDiff[]
  readonly truncated: boolean
  readonly patch: string
  readonly applied: readonly string[]
  readonly deleted: readonly string[]
  readonly skipped: readonly string[]
}

/** Per-Agent LayerFS workspace binding inside a cloud sandbox session. */
export interface SandboxAgentBinding {
  readonly sessionId: string
  readonly agent: Agent
  readonly isMainAgent: boolean
  readonly hostRoot: string
  readonly sandboxName: string
  readonly branchName: string
  readonly workspaceName: string
  readonly workspaceKey: string
  readonly workspaceMountPath: string
}

/** Live Swarm prompt metadata resolved for an Agent in an active cloud Swarm session. */
export interface SandboxSwarmPromptState {
  readonly enabled: boolean
  readonly role: 'coordinator' | 'worker'
  readonly memberName: string
  readonly workspace: 'share' | 'branch' | 'inherit'
  readonly title: string | null
  readonly headSeq: number
  readonly workerCount: number
}

/** Live prompt-assembly state resolved for a cloud-sandbox-bound Agent. */
export interface SandboxPromptState {
  readonly binding: SandboxAgentBinding
  readonly currentBranch: string
  readonly publishedLayer: string | null
  readonly activeSubagentBranches: readonly string[]
  readonly mainMutationCount: number
  readonly spawnedSubagentCount: number
  readonly teamEnabled?: boolean
  readonly swarm?: SandboxSwarmPromptState
}

/** Controller seam injected into `registerSandboxTransferTools`. */
export interface SandboxTransferController {
  resolveAgentBinding(agent: Agent): SandboxAgentBinding | undefined
  previewImport(binding: SandboxAgentBinding, request: SandboxImportRequest, signal: AbortSignal): Promise<SandboxImportResult>
  applyImport(binding: SandboxAgentBinding, request: SandboxImportRequest, signal: AbortSignal): Promise<SandboxImportResult>
  previewExport(binding: SandboxAgentBinding, request: SandboxExportRequest, signal: AbortSignal): Promise<SandboxExportResult>
  applyExport(binding: SandboxAgentBinding, request: SandboxExportRequest, signal: AbortSignal): Promise<SandboxExportResult>
}
