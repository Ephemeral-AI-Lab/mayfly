/**
 * Cordis Host service (`ctx.mayflySandbox`) coordinating per-workspace cloud
 * sandboxes, pay-nothing-when-paused lease state machines, LayerFS 2.0 bridges,
 * `.mayfly/` workspace config and state persistence, streaming tool-call
 * prewarm, approval hold leases, turn-end checkpoints, passive status reads,
 * and explicit human-approved Import/Export/Destroy actions.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/service
 */

import { lstat, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { DangerFullAccessToolCoordinator } from '../remote/permission-tools.ts'
import { MayflyToolPolicyCoordinator } from '../remote/tool-policy.ts'
import type {
  MayflyGitStatus,
  MayflySandboxActionRequest,
  MayflySandboxActionResult,
  MayflySandboxImportPreview,
  MayflySandboxStatus,
  MayflySandboxWorkspaceConfig,
  MayflySwarmStatus,
} from '../types.ts'
import type {
  E2bDriverConfig,
  SandboxAgentBinding,
  SandboxDriver,
  SandboxExecResult,
  SandboxExportCounts,
  SandboxExportFileDiff,
  SandboxExportPreview,
  SandboxExportRequest,
  SandboxExportResult,
  SandboxImportFileDiff,
  SandboxImportRequest,
  SandboxImportResult,
  SandboxInstance,
  SandboxLeaseHandle,
  SandboxStorageTier,
  SandboxTransferController,
  SandboxTransferDisposition,
} from './contracts.ts'
import { E2bCompatibleDriver, SandboxDriverError, redactSecrets } from './e2b-driver.ts'
import {
  SandboxFileSystem,
  SandboxRoutingFileSystem,
  SandboxRoutingSubprocessRuntime,
  SandboxSubprocessRuntime,
  WorkspacePathMapper,
  type SandboxSessionRuntime,
} from './fs-runtime.ts'
import {
  MAX_DIFF_INPUT_BYTES,
  SandboxImportExportError,
  applyExportToHost,
  assertSafeRelativePath,
  classifyTransferFile,
  collectImportSelection,
  computeUnifiedDiff,
  createImportTarGz,
  extractTarGzEntries,
  formatCombinedPatch,
  isBinaryBytes,
  isWorkspaceMetadataPath,
  normalizeConflictPolicy,
  normalizeTargetDir,
  previewExportFromSandbox,
  readHostFileBytesSafe,
  readHostFileForDiffSafe,
  resolveTransferDiffMode,
  sha256FileSafe,
  sha256Hex,
  shouldComputeTransferDiff,
  shouldExcludeExportPath,
  type ExportGitStatusRunner,
  type SandboxExportChange,
} from './import-export.ts'
import {
  LayerFsBridge,
  LayerFsBridgeError,
  type LayerFsBranchListResult,
  type LayerFsBridgeConfig,
  type LayerFsDiffResult,
  type LayerFsExecCallback,
  type LayerFsFileScope,
  type LayerFsFileStat,
} from './layerfs-bridge.ts'
import type { ResidentSessionStarter } from './resident-worker.ts'
import {
  DEFAULT_APPROVAL_HOLD_TIMEOUT_MS,
  DEFAULT_IDLE_PAUSE_MS,
  SandboxLeaseManager,
} from './lease-manager.ts'
import {
  DEFAULT_LAYERFS_CACHE,
  DEFAULT_LAYERFS_ROOT,
  DEFAULT_LOOP_IMAGE_SIZE_GB,
  buildFstrimCommand,
  buildStorageMountScript,
  parseStorageTier,
} from './storage-mount.ts'
import {
  MAYFLY_CLOUD_PRESET_ID,
  MAYFLY_STANDARD_PRESET_ID,
  SandboxSwarmCoordinator,
  checkSwarmPresetSupport,
  checkSwarmSessionSupport,
  registerLocalSwarmPromptContributions,
  registerSandboxSwarmTools,
  resolveSwarmSessionPreset,
} from './swarm.ts'
import {
  BranchPermissionError,
  SubagentBranchCoordinator,
  registerSandboxBranchTools,
  registerSandboxPromptContributions,
  type SandboxBranchController,
} from './tools.ts'
import {
  SandboxTransferError,
  registerSandboxTransferTools,
} from './transfer-tools.ts'
import {
  deleteWorkspaceSandboxState,
  mergeWorkspaceSandboxSettings,
  normalizeWorkspaceRoot,
  readWorkspaceSandboxConfig,
  readWorkspaceSandboxState,
  workspaceSandboxConfigPath,
  writeWorkspaceSandboxConfig,
  writeWorkspaceSandboxState,
} from './workspace-config.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Cloud sandbox and LayerFS 2.0 session coordinator. */
    mayflySandbox: MayflySandboxService
  }
}

const DEFAULT_SEED_DIR = '/tmp/mayfly-layerfs-seed'
const DEFAULT_SANDBOX_ROOT = '/workspace'
const DEFAULT_WORKING_BRANCH = 'work'
const MAX_TRANSFER_RESULT_FILES = 200
const CLEANUP_EXEC_TIMEOUT_MS = 5_000
const MAX_WORKSPACE_STDIN_BYTES = 24_576
const HASH_RESULT_SENTINEL = '__MAYFLY_HASH_RESULT__:'
const SYMLINK_CHECK_SENTINEL = '__MAYFLY_SYMLINK_CHECK__:'
const CLOUD_SKILLS_DIR = fileURLToPath(new URL('../../presets/mayfly-cloud/skills', import.meta.url))

const BATCH_HASH_SCRIPT = [
  'import { createHash } from "node:crypto";',
  'import { createReadStream } from "node:fs";',
  'import fs from "node:fs/promises";',
  'import path from "node:path";',
  'const SENTINEL = "__MAYFLY_HASH_RESULT__:";',
  'const req = JSON.parse(await new Promise((res, rej) => {',
  '  let b = ""; process.stdin.setEncoding("utf8");',
  '  process.stdin.on("data", c => { b += c; });',
  '  process.stdin.on("end", () => res(b));',
  '  process.stdin.on("error", rej);',
  '}));',
  'const hashFile = (fp) => new Promise((res, rej) => {',
  '  const h = createHash("sha256");',
  '  const s = createReadStream(fp);',
  '  s.on("data", c => h.update(c));',
  '  s.on("end", () => res(h.digest("hex")));',
  '  s.on("error", rej);',
  '});',
  'const countFiles = async (dir) => {',
  '  let entries;',
  '  try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }',
  '  let n = 0;',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) continue;',
  '    const full = path.join(dir, e.name);',
  '    if (e.isDirectory()) n += await countFiles(full);',
  '    else if (e.isFile()) n += 1;',
  '  }',
  '  return n;',
  '};',
  'const out = Object.create(null);',
  'const symlinks = [];',
  'for (const rel of req.paths) {',
  '  const segs = String(rel).split("/").filter(Boolean);',
  '  let cur = req.root;',
  '  let lastSt = null;',
  '  let escaped = false;',
  '  for (const seg of segs) {',
  '    cur = path.join(cur, seg);',
  '    try {',
  '      const st = await fs.lstat(cur);',
  '      if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; }',
  '      lastSt = st;',
  '    } catch (e) {',
  '      if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; }',
  '      throw e;',
  '    }',
  '  }',
  '  if (escaped) continue;',
  '  out[rel] = lastSt && lastSt.isFile() ? await hashFile(cur) : null;',
  '}',
  'const rootFileCount = typeof req.countRoot === "string" ? await countFiles(req.countRoot) : undefined;',
  'process.stdout.write(SENTINEL + JSON.stringify({ hashes: out, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) }) + "\\n");',
].join('\n')

const VALIDATE_SYMLINKS_SCRIPT = [
  'import fs from "node:fs/promises";',
  'import path from "node:path";',
  'const SENTINEL = "__MAYFLY_SYMLINK_CHECK__:";',
  'const req = JSON.parse(await new Promise((res, rej) => {',
  '  let b = ""; process.stdin.setEncoding("utf8");',
  '  process.stdin.on("data", c => { b += c; });',
  '  process.stdin.on("end", () => res(b));',
  '  process.stdin.on("error", rej);',
  '}));',
  'const symlinks = [];',
  'const oversized = Object.create(null);',
  'const maxBytes = typeof req.maxFileBytes === "number" ? req.maxFileBytes : undefined;',
  'for (const rel of req.paths) {',
  '  const segs = String(rel).split("/").filter(Boolean);',
  '  let cur = req.root;',
  '  let lastSt = null;',
  '  let escaped = false;',
  '  for (const seg of segs) {',
  '    cur = path.join(cur, seg);',
  '    try {',
  '      const st = await fs.lstat(cur);',
  '      if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; }',
  '      lastSt = st;',
  '    } catch (e) {',
  '      if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; }',
  '      throw e;',
  '    }',
  '  }',
  '  if (!escaped && maxBytes !== undefined && lastSt && lastSt.isFile() && lastSt.size > maxBytes) {',
  '    oversized[rel] = lastSt.size;',
  '  }',
  '}',
  'process.stdout.write(SENTINEL + JSON.stringify({ symlinks, oversized }) + "\\n");',
].join('\n')

/** Immutable baseline LayerFS branch tracking the latest imported Host workspace snapshot. */
export const HOST_BASE_BRANCH = 'host-base'

/** Native Agent preset ID that runs inside a managed cloud sandbox. */
export { MAYFLY_CLOUD_PRESET_ID }

function ignoreRejection(): undefined { return undefined }

function isAlreadyExistsError(error: unknown): boolean {
  if (!(error instanceof LayerFsBridgeError)) return false
  return error.code === 'CONFLICT'
    || /\b(?:exists|nametaken|already exists|already mounted|already has a workspace named)\b/iu.test(error.message)
}

function capTransferFiles<T>(items: readonly T[]): { readonly files: readonly T[], readonly truncated: boolean } {
  if (items.length <= MAX_TRANSFER_RESULT_FILES) {
    return { files: items, truncated: false }
  }
  return { files: items.slice(0, MAX_TRANSFER_RESULT_FILES), truncated: true }
}

function assertMutableBranch(rawBranch: string, operation: string): string {
  const trimmed = rawBranch.trim()
  if (trimmed === 'main' || trimmed === HOST_BASE_BRANCH) {
    throw new BranchPermissionError(
      `Cannot ${operation} immutable "${trimmed}" branch; operate on a working branch instead`,
    )
  }
  return trimmed
}

function resolveTransferMode<FullMode extends 'workspace' | 'branch'>(
  paths: readonly string[] | undefined,
  fullMode: FullMode,
): FullMode | 'paths' {
  if (paths === undefined) return fullMode
  if (paths.length === 0) {
    throw new SandboxImportExportError(
      'INVALID_PATH',
      'Explicit paths array must contain at least one relative path; omit paths for full transfer',
    )
  }
  return 'paths'
}

function computeExportCounts(
  files: readonly SandboxExportFileDiff[],
  unchangedCount: number,
): SandboxExportCounts {
  let added = 0
  let modified = 0
  let deleted = 0
  let conflicts = 0
  for (const file of files) {
    if (file.status === 'added') added += 1
    else if (file.status === 'deleted') deleted += 1
    else modified += 1
    if (file.disposition === 'conflict') conflicts += 1
  }
  return { total: files.length, added, modified, deleted, conflicts, unchanged: unchangedCount }
}

function formatConflictMessage(operation: 'import' | 'export', conflicts: readonly string[]): string {
  const shown = conflicts.slice(0, 12).join(', ')
  const more = conflicts.length > 12 ? ` (+${String(conflicts.length - 12)} more)` : ''
  const verb = operation === 'import' ? 'Import' : 'Export'
  return `${verb} blocked by ${String(conflicts.length)} conflicting file(s) modified on both Host and Sandbox: ${shown}${more}. Re-run with onConflict: "overwrite" or "skip" after reviewing diffs.`
}

function prioritizeConflictsForPatch<T extends { readonly path: string, readonly disposition?: string, readonly diff?: string }>(
  files: readonly T[],
): readonly T[] {
  const conflicted: T[] = []
  const regular: T[] = []
  for (const file of files) {
    if (file.disposition === 'conflict') conflicted.push(file)
    else regular.push(file)
  }
  return [...conflicted, ...regular]
}

function selectDiffEligibleIndices(
  items: readonly { readonly disposition: string }[],
  limit: number,
): ReadonlySet<number> {
  const selected = new Set<number>()
  for (let i = 0; i < items.length && selected.size < limit; i += 1) {
    if (items[i]?.disposition === 'conflict') selected.add(i)
  }
  for (let i = 0; i < items.length && selected.size < limit; i += 1) {
    selected.add(i)
  }
  return selected
}

function chunkPathsByUtf8Budget(
  paths: readonly string[],
  maxBytes: number = MAX_WORKSPACE_STDIN_BYTES,
): readonly (readonly string[])[] {
  const chunks: string[][] = []
  let current: string[] = []
  let currentBytes = 0
  for (const rel of paths) {
    // Account for JSON quotes, commas, and escaping overhead.
    const itemBytes = Buffer.byteLength(rel, 'utf8') + 6
    if (current.length > 0 && currentBytes + itemBytes > maxBytes) {
      chunks.push(current)
      current = []
      currentBytes = 0
    }
    current.push(rel)
    currentBytes += itemBytes
  }
  if (current.length > 0) {
    chunks.push(current)
  }
  return chunks
}

interface ParsedBatchHashOutput {
  readonly hashes: Map<string, string | null>
  readonly symlinks: readonly string[]
}

function parseBatchHashOutput(stdout: string): ParsedBatchHashOutput | null {
  if (stdout.trim() === '') return null
  const lines = stdout.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith(HASH_RESULT_SENTINEL)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(line.slice(HASH_RESULT_SENTINEL.length))
      } catch (cause) {
        throw new SandboxImportExportError('IMPORT_FAILED', 'Malformed JSON in remote file hash output', { cause })
      }
      if (!isRecord(parsed)) {
        throw new SandboxImportExportError('IMPORT_FAILED', 'Invalid remote file hash payload')
      }
      const rawSymlinks = Array.isArray(parsed['symlinks'])
        ? parsed['symlinks'].filter((v): v is string => typeof v === 'string')
        : []
      const rawHashes = isRecord(parsed['hashes']) ? parsed['hashes'] : parsed
      const hashes = new Map<string, string | null>()
      for (const [key, val] of Object.entries(rawHashes)) {
        hashes.set(key, typeof val === 'string' ? val : null)
      }
      return {
        hashes,
        symlinks: rawSymlinks,
      }
    }
  }
  throw new SandboxImportExportError('IMPORT_FAILED', 'Missing sentinel in remote file hash output')
}

interface ParsedSymlinkCheckOutput {
  readonly symlinks: readonly string[]
  readonly oversized: Map<string, number>
}

function parseSymlinkCheckOutput(stdout: string): ParsedSymlinkCheckOutput | null {
  if (stdout.trim() === '') return null
  const lines = stdout.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith(SYMLINK_CHECK_SENTINEL)) {
      let parsed: unknown
      try {
        parsed = JSON.parse(line.slice(SYMLINK_CHECK_SENTINEL.length))
      } catch (cause) {
        throw new SandboxImportExportError('IMPORT_FAILED', 'Malformed JSON in remote symlink check output', { cause })
      }
      if (!isRecord(parsed)) {
        throw new SandboxImportExportError('IMPORT_FAILED', 'Invalid remote symlink check payload')
      }
      const symlinks = Array.isArray(parsed['symlinks'])
        ? parsed['symlinks'].filter((v): v is string => typeof v === 'string')
        : []
      const oversized = new Map<string, number>()
      if (isRecord(parsed['oversized'])) {
        for (const [key, val] of Object.entries(parsed['oversized'])) {
          if (typeof val === 'number' && Number.isFinite(val)) {
            oversized.set(key, val)
          }
        }
      }
      return { symlinks, oversized }
    }
  }
  throw new SandboxImportExportError('IMPORT_FAILED', 'Missing sentinel in remote symlink check output')
}

function isRemoteFileAbsentOrDirError(error: unknown): boolean {
  if (!(error instanceof LayerFsBridgeError)) return false
  if (error.code === 'NOT_FOUND') return true
  return error.code === 'EXEC_FAILED'
    && /\b(?:ENOENT|ENOTDIR|EISDIR|not found|no such|is a directory)\b/iu.test(error.message)
}

function formatOversizedImportDiff(
  oldLabel: string,
  newLabel: string,
  oldSize: number | null,
  newSize: number,
  newHash: string,
  binary: boolean,
): string {
  const oldDesc = oldSize === null ? 'absent' : `${String(oldSize)} bytes`
  const newDesc = `${String(newSize)} bytes, sha256:${newHash.slice(0, 8)}`
  if (binary) {
    return `Binary files differ (${oldDesc} -> ${newDesc})`
  }
  return `--- ${oldLabel}\n+++ ${newLabel}\n@@ large text diff omitted (${oldDesc} -> ${newDesc}) @@`
}

function isWorkspaceNotMountedError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as { readonly code?: unknown }).code
  return code === 'NotMounted' || /is not mounted|not mounted/iu.test(error.message)
}

function assertWorkspaceExecSucceeded(res: SandboxExecResult, description: string): void {
  if (res.aborted) {
    throw new SandboxImportExportError('ABORTED', `${description} aborted`)
  }
  if (res.timedOut) {
    throw new SandboxImportExportError('IMPORT_FAILED', `${description} timed out`)
  }
  if (res.exitCode !== 0) {
    throw new SandboxImportExportError(
      'IMPORT_FAILED',
      `${description} failed: ${res.stderr.trim() || `exit ${String(res.exitCode)}`}`,
    )
  }
}

function toTransferError(error: unknown): unknown {
  if (error instanceof SandboxTransferError || error instanceof BranchPermissionError) {
    return error
  }
  if (error instanceof SandboxImportExportError) {
    switch (error.code) {
      case 'SECRET_BLOCKED':
        return new SandboxTransferError('SANDBOX_SECRET_BLOCKED', error.message, { cause: error })
      case 'LOCAL_DIRTY':
        return new SandboxTransferError('SANDBOX_LOCAL_DIRTY', error.message, { cause: error })
      case 'TRANSFER_CONFLICT':
        return new SandboxTransferError('SANDBOX_CONFLICT', error.message, { cause: error })
      case 'INVALID_PATH':
      case 'PATH_TRAVERSAL':
        return new SandboxTransferError('SANDBOX_PATH_OUTSIDE_WORKSPACE', error.message, { cause: error })
      case 'SYMLINK_ESCAPE':
        return new SandboxTransferError('SANDBOX_SYMLINK_ESCAPE', error.message, { cause: error })
      case 'PATH_NOT_FOUND':
        return new SandboxTransferError('SANDBOX_PATH_NOT_FOUND', error.message, { cause: error })
      default:
        return error
    }
  }
  if (error instanceof LayerFsBridgeError && error.code === 'NOT_FOUND') {
    return new SandboxTransferError('SANDBOX_PATH_NOT_FOUND', error.message, { cause: error })
  }
  return error
}

function makeTempTag(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
}

/**
 * Resolve a staging directory visible to BOTH the sandbox root mount namespace
 * (`driver.uploadBytes`/`driver.downloadBytes`/`driver.exec`) and LayerFS 2.0's
 * private workspace container namespace (`bridge.workspaceExec`).
 *
 * LayerFS `native` containers bind-mount `<runDir>` (grandparent of
 * `<runDir>/workspaces/<N>`) at the exact same path and expose `<runDir>/tmp`
 * (`1777`) to both namespaces, whereas `/tmp` is an isolated `tmpfs`.
 */
export function resolveSharedStagingDir(mountPath: string): string {
  const normalized = mountPath.replace(/\/+$/u, '')
  const workspacesDir = path.posix.dirname(normalized)
  if (path.posix.basename(workspacesDir) === 'workspaces') {
    const runDir = path.posix.dirname(workspacesDir)
    if (runDir !== '' && runDir !== '/') {
      return `${runDir}/tmp`
    }
  }
  return '/tmp'
}

async function ensureBranchForked(
  bridge: LayerFsBridge,
  branch: string,
  from: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const summary = await bridge.branchFork(branch, from, signal)
    return summary.base ?? summary.head
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error
    return null
  }
}

async function resolveMountedWorkspacePath(
  bridge: LayerFsBridge,
  workspaceName: string,
  signal: AbortSignal,
  fallbackMountPath: string,
): Promise<string> {
  if (fallbackMountPath !== DEFAULT_SANDBOX_ROOT) return fallbackMountPath
  try {
    const res = await bridge.workspaceExec(`${bridge.sandboxName}:${workspaceName}`, 'pwd', { signal })
    const pwd = res.stdout.trim()
    if (res.exitCode === 0 && pwd.startsWith('/')) return pwd
  } catch {
    // Keep fallback mount path when workspaceExec probe is unavailable.
  }
  return fallbackMountPath
}

async function mountWorkspaceRecoveringExisting(
  bridge: LayerFsBridge,
  branch: string,
  workspaceName: string,
  signal: AbortSignal,
  fallbackMountPath: string,
): Promise<string> {
  try {
    const mounted = await bridge.workspaceMount(branch, workspaceName, signal)
    return mounted.mountPath || DEFAULT_SANDBOX_ROOT
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error
    }
    return await resolveMountedWorkspacePath(bridge, workspaceName, signal, fallbackMountPath)
  }
}

/** Non-secret sandbox configuration read from `mayfly` Host settings. */
export interface MayflySandboxSettings {
  readonly apiUrl?: string
  readonly sandboxUrl?: string
  readonly domain?: string
  readonly template?: string
  readonly idlePauseMs?: number
  readonly approvalHoldTimeoutMs?: number
  readonly loopImageSizeGb?: number
}

/** Injectable factories and overrides for `MayflySandboxService`. */
export interface MayflySandboxServiceOptions {
  readonly driverFactory?: (config: E2bDriverConfig) => SandboxDriver
  readonly bridgeFactory?: (exec: LayerFsExecCallback, config: LayerFsBridgeConfig) => LayerFsBridge
  readonly resolveApiKey?: () => Promise<string | undefined> | string | undefined
  readonly resolveSettings?: () => MayflySandboxSettings
  readonly gitStatusRunner?: ExportGitStatusRunner
  readonly now?: () => number
}

/** Parameters for binding one Session to a managed cloud sandbox runtime. */
export interface BindSandboxSessionOptions {
  readonly sessionId: string
  readonly hostRoot: string
  readonly agent?: Agent
  readonly driver?: SandboxDriver
  readonly template?: string
  readonly initialBranch?: string
  readonly sandboxName?: string
  readonly workspaceName?: string
  readonly idlePauseMs?: number
  readonly approvalHoldTimeoutMs?: number
  readonly loopImageSizeGb?: number
}

/** Live per-workspace cloud sandbox runtime record owned by `MayflySandboxService`. */
export interface ManagedSandboxSession {
  readonly sessionId: string
  readonly hostRoot: string
  readonly driver: SandboxDriver
  readonly leaseManager: SandboxLeaseManager
  readonly bridge: LayerFsBridge
  readonly mapper: WorkspacePathMapper
  readonly isolatedCtx: Context
  readonly fileSystem: SandboxFileSystem
  readonly subprocess: SandboxSubprocessRuntime
  readonly subagents: SubagentBranchCoordinator
  readonly spawnedSubagentBranches: Set<string>
  readonly approvalLeases: Map<string, SandboxLeaseHandle>
  readonly pendingTurnEnds: Set<Promise<void>>
  readonly sandboxName: string
  readonly workspaceName: string
  readonly workspaceKey: string
  workspaceMountPath: string
  agent: Agent | undefined
  currentBranch: string
  storageTier: SandboxStorageTier | null
  publishedLayer: string | null
  knownMainHead: string | null
  mainMutationCount: number
  cachedGitStatus: MayflyGitStatus | null
  generation: number
  workspaceConfig: MayflySandboxWorkspaceConfig | null
  loopImageSizeGb: number
  sandboxTemplate: string | null
}

/** Passive empty status reported for unbound Sessions or unmounted sandbox services. */
export function emptySandboxStatus(
  hostRoot?: string,
  workspaceConfig?: MayflySandboxWorkspaceConfig | null,
): MayflySandboxStatus {
  const normalized = hostRoot === undefined ? null : normalizeWorkspaceRoot(hostRoot)
  return Object.freeze({
    enabled: false,
    state: 'cold',
    sandboxId: null,
    storageTier: null,
    activeLeases: 0,
    currentBranch: null,
    publishedLayer: null,
    lastWakeMs: null,
    lastPauseMs: null,
    lastError: null,
    hostRoot: normalized,
    workspaceConfigPath: normalized === null ? null : workspaceSandboxConfigPath(normalized),
    workspaceConfig: normalized === null ? null : (workspaceConfig ?? readWorkspaceSandboxConfig(normalized)),
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unwrapSetting(raw: unknown): unknown {
  return isRecord(raw) && typeof raw['get'] === 'function' ? (raw['get'] as () => unknown)() : raw
}

function readSettingsNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const value = unwrapSetting(obj[key])
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readSettingsString(obj: Record<string, unknown>, key: string): string | undefined {
  const value = unwrapSetting(obj[key])
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

interface ResolvedWorkspaceMount {
  readonly workspaceKey: string
  readonly mountPath: string
  readonly release: () => Promise<void>
}

interface ResolvedBranchScope {
  readonly scope: LayerFsFileScope
  readonly prefix: string
}

interface AnalyzedImportPlan {
  readonly mode: 'workspace' | 'paths'
  readonly targetBranch: string
  readonly cleanTargetDir: string | undefined
  readonly hasHostBase: boolean
  readonly targetHead: string | null
  readonly mainHead: string | null
  readonly selectionFiles: readonly string[]
  readonly hostHashes: ReadonlyMap<string, string>
  readonly excludedSecretsCount: number
  readonly unchangedCount: number
  readonly changedFiles: readonly SandboxImportFileDiff[]
  readonly diffByPath: ReadonlyMap<string, string>
  readonly allConflicts: readonly string[]
  readonly patch: string
}

interface ReadSandboxFilesResult {
  readonly files: Map<string, { readonly content: Uint8Array, readonly mode?: number }>
  readonly oversized: Map<string, number>
}

interface ComputedExportPlan {
  readonly mode: 'branch' | 'paths'
  readonly targetBranch: string
  readonly cleanTargetDir: string | undefined
  readonly overwriteCount: number
  readonly cappedConflicts: readonly string[]
  readonly preview: SandboxExportPreview
  readonly allFiles: readonly SandboxExportFileDiff[]
  readonly allConflicts: readonly string[]
  readonly unchangedCount: number
  readonly contentMap: ReadonlyMap<string, { readonly content: Uint8Array, readonly mode?: number }>
}

/**
 * Host service managing cloud sandbox bindings, LayerFS 2.0 bridges, streaming
 * tool-call prewarm, approval hold timeouts, turn-end workspace commits,
 * branch/transfer tool registration, and Remote status/action execution.
 */
export class MayflySandboxService extends Service {
  private readonly ownerCtx: Context
  private readonly options: MayflySandboxServiceOptions
  private readonly workspaces = new Map<string, ManagedSandboxSession>()
  private readonly sessionToWorkspace = new Map<string, string>()
  private readonly sessionAgents = new Map<string, Agent>()
  private readonly subagentToParent = new Map<string, string>()
  private readonly inheritedSubagents = new Set<string>()
  private readonly subagentRuntimes = new Map<string, { readonly ctx: Context, readonly runtime: SandboxSessionRuntime }>()
  private readonly swarm: SandboxSwarmCoordinator
  private readonly toolPolicy: MayflyToolPolicyCoordinator
  private readonly autoSwarmEvaluated = new Set<string>()
  private readonly lifetime = new AbortController()
  private settingsSource: (() => unknown) | undefined
  private generation = 0
  private disposed = false

  constructor(ctx: Context, options: MayflySandboxServiceOptions = {}) {
    super(ctx, 'mayflySandbox')
    this.ownerCtx = ctx
    this.options = options
    this.swarm = new SandboxSwarmCoordinator({
      hostCtx: ctx,
      isCloudSessionBound: sessionId => this.isSessionBound(sessionId),
      resolveRootSessionId: sessionId => this.resolveRootSessionId(sessionId),
      resolveBranchForSession: sessionId => this.resolveBranchForSession(sessionId),
      resolveSessionHostRoot: sessionId => this.resolveSessionHostRoot(sessionId),
      checkpointWorkerWorkspace: async (childSessionId, signal) => {
        const entry = this.resolveManagedSession(childSessionId)
        if (entry === undefined || entry.leaseManager.snapshot().state !== 'running') return
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          await entry.subagents.onSubagentTurnEnd(childSessionId, { includeDiff: false, signal })
        } finally {
          lease.release()
        }
      },
      releaseKilledWorkerWorkspace: async (childSessionId, signal) => {
        if (this.inheritedSubagents.has(childSessionId)) {
          this.releaseInheritedSubagent(childSessionId)
          return
        }
        const entry = this.resolveManagedSession(childSessionId)
        if (entry === undefined) return
        const isRunning = entry.leaseManager.snapshot().state === 'running'
        const lease = isRunning ? entry.leaseManager.acquireLease('tool') : null
        try {
          await entry.subagents.releaseSubagent(childSessionId, { unmount: isRunning, signal })
        } finally {
          lease?.release()
        }
      },
      ...(options.now === undefined ? {} : { now: options.now }),
    })

    ctx.inject(['tools'], toolCtx => {
      toolCtx.effect(() => registerSandboxBranchTools(toolCtx, this.createBranchController()))
      toolCtx.effect(() => registerSandboxTransferTools(toolCtx, this.createTransferController()))
      toolCtx.effect(() => registerSandboxSwarmTools(toolCtx, this.swarm))
    })

    ctx.inject(['systemPrompt'], promptCtx => {
      promptCtx.effect(() => registerSandboxPromptContributions(promptCtx, this.createBranchController()))
      promptCtx.effect(() => registerLocalSwarmPromptContributions(promptCtx, this.swarm))
    })
    void new DangerFullAccessToolCoordinator(ctx)
    this.toolPolicy = new MayflyToolPolicyCoordinator(ctx, {
      isSwarmEnabled: sessionId => this.swarm.isSwarmEnabled(sessionId),
      resolveRootSessionId: sessionId => this.resolveRootSessionId(sessionId),
    })

    ctx.effect(() => {
      const cleanups: Array<() => void> = []

      const onEvent = (ctx as unknown as { on?: (name: string, listener: (...args: unknown[]) => unknown) => () => void }).on
      if (typeof onEvent === 'function') {
        cleanups.push(onEvent.call(ctx, 'agent/created', (payload: unknown) => this.handleAgentCreated(payload)))
        cleanups.push(onEvent.call(ctx, 'agent/disposed', (payload: unknown) => {
          void this.handleAgentDisposed(payload).catch(ignoreRejection)
        }))
        cleanups.push(onEvent.call(ctx, 'agent-preset/selected', (sessionId: unknown, presetId: unknown) => {
          if (typeof sessionId === 'string') {
            this.handlePresetSelected(sessionId, typeof presetId === 'string' ? presetId : null)
          }
        }))
        cleanups.push(onEvent.call(ctx, 'agent/assistant-stream', (payload: unknown) => {
          const agent = isRecord(payload) && isRecord(payload['agent']) ? payload['agent'] : undefined
          if (agent !== undefined && typeof agent['id'] === 'string') {
            this.handleStreamEvent(agent['id'], (payload as Record<string, unknown>)['frame'])
          }
        }))
        cleanups.push(onEvent.call(ctx, 'agent/turn-end', (payload: unknown) => {
          const agent = isRecord(payload) && isRecord(payload['agent']) ? payload['agent'] : undefined
          if (agent !== undefined && typeof agent['id'] === 'string') {
            void this.handleTurnEnd(agent['id']).catch(ignoreRejection)
          }
        }))
        cleanups.push(onEvent.call(ctx, 'session/event', (session: unknown, event: unknown) => {
          if (isRecord(session) && typeof session['id'] === 'string' && isRecord(event)) {
            this.handleSessionEvent(session['id'], event as { readonly type?: string, readonly id?: string, readonly requestId?: string })
          }
        }))
        cleanups.push(onEvent.call(ctx, 'workspace/session-archived', (payload: unknown) => {
          if (isRecord(payload) && typeof payload['sessionId'] === 'string') {
            this.autoSwarmEvaluated.delete(payload['sessionId'])
            this.swarm.unbindRootSession(payload['sessionId'])
          }
        }))
      }

      return async () => {
        for (const dispose of cleanups) {
          dispose()
        }
        await this.dispose()
      }
    })
  }

  /** Bind one Session to its workspace-scoped managed cloud sandbox runtime. */
  bindSession(params: BindSandboxSessionOptions): ManagedSandboxSession {
    this.assertActive()
    const hostRoot = normalizeWorkspaceRoot(params.hostRoot)
    const existing = this.workspaces.get(hostRoot)
    if (existing !== undefined) {
      this.sessionToWorkspace.set(params.sessionId, hostRoot)
      if (params.agent !== undefined) {
        this.sessionAgents.set(params.sessionId, params.agent)
        existing.agent = params.agent
      }
      return existing
    }

    const workspaceConfig = readWorkspaceSandboxConfig(hostRoot)
    const persistedState = readWorkspaceSandboxState(hostRoot)
    const settings = mergeWorkspaceSandboxSettings(this.readSandboxSettings(), workspaceConfig)
    const sandboxName = params.sandboxName ?? 'main'
    const workspaceName = params.workspaceName ?? 'ws-root'
    const workspaceKey = `${sandboxName}:${workspaceName}`
    const loopImageSizeGb = params.loopImageSizeGb ?? settings.loopImageSizeGb ?? DEFAULT_LOOP_IMAGE_SIZE_GB
    const idlePauseMs = params.idlePauseMs ?? settings.idlePauseMs ?? DEFAULT_IDLE_PAUSE_MS
    const approvalHoldTimeoutMs = params.approvalHoldTimeoutMs ?? settings.approvalHoldTimeoutMs ?? DEFAULT_APPROVAL_HOLD_TIMEOUT_MS

    let entryRef!: ManagedSandboxSession
    const driver = params.driver ?? this.createDefaultDriver(
      settings,
      params.template,
      () => entryRef?.workspaceConfig ?? workspaceConfig,
    )

    const withRpcScope = async <T>(
      signal: AbortSignal | undefined,
      fn: (instance: SandboxInstance) => Promise<T>,
    ): Promise<T> => {
      const lease = entryRef.leaseManager.acquireLease('tool')
      try {
        const instance = await entryRef.leaseManager.ensureAwake(signal)
        return await fn(instance)
      } finally {
        lease.release()
      }
    }

    const resolveScopedInstance = async (
      explicitInstance: SandboxInstance | undefined,
      signal: AbortSignal | undefined,
    ): Promise<SandboxInstance> =>
      explicitInstance ?? withRpcScope(signal, instance => Promise.resolve(instance))

    const runExec: LayerFsExecCallback = async (req, explicitInstance) => {
      const instance = await resolveScopedInstance(explicitInstance, req.signal)
      return driver.exec(instance, req)
    }

    const runStartSession: ResidentSessionStarter = async (req, explicitInstance) => {
      const instance = await resolveScopedInstance(explicitInstance, req.signal)
      return driver.startSession!(instance, req)
    }

    const bridgeConfig: LayerFsBridgeConfig = {
      home: `${DEFAULT_LAYERFS_ROOT}/home`,
      cacheDir: DEFAULT_LAYERFS_CACHE,
      sandboxName,
      withRpcScope,
      ...(typeof driver.startSession === 'function' ? { startSession: runStartSession } : {}),
    }
    const bridge = this.options.bridgeFactory !== undefined
      ? this.options.bridgeFactory(runExec, bridgeConfig)
      : new LayerFsBridge(runExec, bridgeConfig)

    const leaseManager = new SandboxLeaseManager({
      driver,
      idlePauseMs,
      approvalHoldTimeoutMs,
      onDispose: 'pause',
      ...(persistedState === null
        ? {}
        : { initialSandboxId: persistedState.sandboxId, initialState: 'paused' as const }),
      ...(this.options.now === undefined ? {} : { now: this.options.now }),
      hooks: {
        onCreated: async (instance: SandboxInstance, signal: AbortSignal) => {
          const directBridge = bridge.withInstance(instance)
          const mountScript = buildStorageMountScript({ imageSizeGb: entryRef.loopImageSizeGb })
          const mountRes = await driver.exec(instance, { command: mountScript, signal })
          entryRef.storageTier = parseStorageTier(mountRes.stdout)
          entryRef.publishedLayer = null
          entryRef.knownMainHead = null
          entryRef.sandboxTemplate = instance.template
          await directBridge.ensureInitialized(DEFAULT_SEED_DIR, signal)
          const [baseForkHead, workForkHead] = await Promise.all([
            ensureBranchForked(directBridge, HOST_BASE_BRANCH, 'main', signal),
            ensureBranchForked(directBridge, entryRef.currentBranch, 'main', signal),
          ])
          entryRef.knownMainHead = workForkHead ?? baseForkHead
          entryRef.workspaceMountPath = await mountWorkspaceRecoveringExisting(
            directBridge,
            entryRef.currentBranch,
            workspaceName,
            signal,
            DEFAULT_SANDBOX_ROOT,
          )
          entryRef.mapper.setSandboxRoot(entryRef.workspaceMountPath)
        },
        onPrePause: async (instance: SandboxInstance, signal: AbortSignal) => {
          const directBridge = bridge.withInstance(instance)
          try {
            await directBridge.workspaceCommit(workspaceKey, 'mayfly: auto pre-pause checkpoint', signal)
          } catch {
            // Best-effort checkpoint before pause.
          }
          await bridge.closeResidentSession()
          if (entryRef.storageTier === 'loop-ext4') {
            await driver.exec(instance, { command: buildFstrimCommand(), signal })
          }
        },
        onPostResume: async (instance: SandboxInstance, signal: AbortSignal) => {
          entryRef.sandboxTemplate = instance.template
          if (!driver.capabilities.preservesFuseAcrossPause || entryRef.workspaceMountPath === DEFAULT_SANDBOX_ROOT) {
            const directBridge = bridge.withInstance(instance)
            entryRef.workspaceMountPath = await mountWorkspaceRecoveringExisting(
              directBridge,
              entryRef.currentBranch,
              workspaceName,
              signal,
              entryRef.workspaceMountPath,
            )
            entryRef.mapper.setSandboxRoot(entryRef.workspaceMountPath)
          }
        },
      },
    })

    const mapper = new WorkspacePathMapper(hostRoot, DEFAULT_SANDBOX_ROOT)
    const ensureSandboxRoot = async (signal?: AbortSignal): Promise<void> => {
      if (
        entryRef.leaseManager.snapshot().state !== 'running'
        || entryRef.workspaceMountPath === DEFAULT_SANDBOX_ROOT
      ) {
        await entryRef.leaseManager.ensureAwake(signal)
      }
    }
    const isolatedCtx = new Context()
    const fileSystem = new SandboxFileSystem(isolatedCtx, {
      bridge,
      mapper,
      scope: { workspaceKey },
      ensureSandboxRoot,
      onMutate: () => {
        entryRef.mainMutationCount += 1
      },
    })
    const subprocess = new SandboxSubprocessRuntime(isolatedCtx, {
      bridge,
      mapper,
      workspaceKey,
      ensureSandboxRoot,
    })
    const subagents = new SubagentBranchCoordinator({
      bridge,
      registerBinding: (binding, parentSessionId) => {
        entryRef.spawnedSubagentBranches.add(binding.branchName)
        this.subagentToParent.set(binding.sessionId, parentSessionId ?? params.sessionId)
        const subCtx = new Context()
        const subMapper = new WorkspacePathMapper(binding.hostRoot, binding.workspaceMountPath || DEFAULT_SANDBOX_ROOT)
        const subFs = new SandboxFileSystem(subCtx, {
          bridge,
          mapper: subMapper,
          scope: { workspaceKey: binding.workspaceKey },
        })
        const subProc = new SandboxSubprocessRuntime(subCtx, {
          bridge,
          mapper: subMapper,
          workspaceKey: binding.workspaceKey,
        })
        this.subagentRuntimes.set(binding.sessionId, {
          ctx: subCtx,
          runtime: { binding, fileSystem: subFs, subprocess: subProc },
        })
      },
      unregisterBinding: childSessionId => {
        this.subagentToParent.delete(childSessionId)
        const sub = this.subagentRuntimes.get(childSessionId)
        this.subagentRuntimes.delete(childSessionId)
        if (sub !== undefined) {
          void sub.ctx.fiber.dispose()
        }
      },
    })

    const entry: ManagedSandboxSession = {
      sessionId: params.sessionId,
      hostRoot,
      driver,
      leaseManager,
      bridge,
      mapper,
      isolatedCtx,
      fileSystem,
      subprocess,
      subagents,
      spawnedSubagentBranches: new Set(),
      approvalLeases: new Map(),
      pendingTurnEnds: new Set(),
      sandboxName,
      workspaceName,
      workspaceKey,
      workspaceMountPath: DEFAULT_SANDBOX_ROOT,
      agent: params.agent,
      currentBranch: params.initialBranch ?? persistedState?.currentBranch ?? DEFAULT_WORKING_BRANCH,
      storageTier: persistedState?.storageTier ?? null,
      publishedLayer: persistedState?.publishedLayer ?? null,
      knownMainHead: persistedState?.publishedLayer ?? null,
      mainMutationCount: 0,
      cachedGitStatus: null,
      generation: this.generation,
      workspaceConfig,
      loopImageSizeGb,
      sandboxTemplate: params.template ?? persistedState?.template ?? settings.template ?? null,
    }
    entryRef = entry
    leaseManager.subscribe(snap => {
      if (snap.state === 'running' || snap.state === 'paused') {
        this.persistWorkspaceState(entryRef, snap.state)
      }
    })
    this.workspaces.set(hostRoot, entry)
    this.sessionToWorkspace.set(params.sessionId, hostRoot)
    if (params.agent !== undefined) {
      this.sessionAgents.set(params.sessionId, params.agent)
    }
    return entry
  }

  /** Unbind one Session from its workspace without tearing down the shared workspace sandbox. */
  async unbindSession(sessionId: string): Promise<void> {
    const hostRoot = this.sessionToWorkspace.get(sessionId)
    if (hostRoot === undefined) return
    const childIds = [...this.subagentToParent.entries()]
      .filter(([childId, parentId]) => parentId === sessionId || this.resolveRootSessionId(childId) === sessionId)
      .map(([childId]) => childId)
    this.sessionToWorkspace.delete(sessionId)
    this.sessionAgents.delete(sessionId)
    if (this.swarm.isSwarmEnabled(sessionId)) {
      this.autoSwarmEvaluated.delete(sessionId)
    }
    this.swarm.unbindRootSession(sessionId)

    const entry = this.workspaces.get(hostRoot)
    if (entry === undefined) return

    const approvalPrefix = `${sessionId}\0`
    for (const [key, lease] of entry.approvalLeases.entries()) {
      if (key.startsWith(approvalPrefix)) {
        entry.approvalLeases.delete(key)
        lease.release()
      }
    }

    for (const childId of childIds) {
      if (this.inheritedSubagents.has(childId)) {
        this.releaseInheritedSubagent(childId)
      } else {
        await entry.subagents.releaseSubagent(childId, { unmount: false })
      }
    }

    if (entry.agent?.id === sessionId) {
      let replacement: Agent | undefined
      for (const [boundSessionId, boundRoot] of this.sessionToWorkspace.entries()) {
        if (boundRoot === hostRoot) {
          const candidate = this.sessionAgents.get(boundSessionId)
          if (candidate !== undefined) {
            replacement = candidate
            break
          }
        }
      }
      entry.agent = replacement
    }
  }

  /** Whether a Session currently has a cloud sandbox binding. */
  isSessionBound(sessionId: string): boolean {
    return this.sessionToWorkspace.has(sessionId) || this.subagentToParent.has(sessionId)
  }

  /**
   * True when a bound cloud sandbox is NOT running (`cold`/`paused`/`pausing`/etc.),
   * telling `gitStatus` to return the cached snapshot with zero wake.
   */
  shouldBypassGitProbe(sessionId: string): boolean {
    const entry = this.resolveManagedSession(sessionId)
    if (entry === undefined) return false
    return entry.leaseManager.snapshot().state !== 'running'
  }

  /** Read the cached Git status snapshot for a Session without waking its sandbox. */
  getCachedGitStatus(sessionId: string): MayflyGitStatus | null {
    return this.resolveManagedSession(sessionId)?.cachedGitStatus ?? null
  }

  /** Update the cached Git status snapshot after a live probe while running. */
  setCachedGitStatus(sessionId: string, status: MayflyGitStatus | null): void {
    const entry = this.resolveManagedSession(sessionId)
    if (entry !== undefined) {
      entry.cachedGitStatus = status
    }
  }

  /** Resolve the active execution-world runtime for routing FS/Subprocess calls. */
  resolveSessionRuntime(agentId?: string): SandboxSessionRuntime | undefined {
    const id = agentId ?? this.ownerCtx.get('agents')?.currentInitiator()?.id
    if (id === undefined) return undefined
    const key = String(id)
    const sub = this.subagentRuntimes.get(key)
    if (sub !== undefined) return sub.runtime
    const entry = this.resolveWorkspaceForSession(key)
    if (entry === undefined) return undefined
    return {
      binding: this.toMainBinding(entry, key, this.sessionAgents.get(key) ?? entry.agent),
      fileSystem: entry.fileSystem,
      subprocess: entry.subprocess,
    }
  }

  /**
   * Register the live `mayfly-settings` config source so `mayfly.sandbox`
   * overrides from `cordis.patch.yml` and `/settings` take effect immediately.
   */
  registerSettingsSource(reader: () => unknown): () => void {
    this.settingsSource = reader
    return () => {
      if (this.settingsSource === reader) {
        this.settingsSource = undefined
      }
    }
  }

  /**
   * Register the live `mayfly-settings` config source so `mayfly.tools`
   * module toggles take effect immediately across live `mayfly-standard` and `mayfly-cloud` Agents.
   */
  registerToolsSettingsSource(reader: () => unknown): () => void {
    return this.toolPolicy.registerToolsSettingsSource(reader)
  }

  /**
   * Mount isolated `fs` and `subprocess` routing services inside the
   * `mayfly-cloud` preset scope, delegating unbound calls back to the Host root.
   */
  mountPresetRuntime(presetCtx: Context): void {
    this.assertActive()
    const localFs = this.ownerCtx.get('fs') as FileSystem | undefined
    const localSubprocess = this.ownerCtx.get('subprocess') as SubprocessRuntime | undefined
    if (localFs === undefined || localSubprocess === undefined) {
      throw new Error('mayfly-sandbox-preset requires root fs and subprocess services')
    }
    new SandboxRoutingFileSystem(presetCtx, localFs, () => this.resolveSessionRuntime(), {
      readonlyHostDirs: [CLOUD_SKILLS_DIR],
    })
    new SandboxRoutingSubprocessRuntime(presetCtx, localSubprocess, () => this.resolveSessionRuntime())
  }

  /** Build the Agent-layer transfer controller seam backing `sandbox_import` and `sandbox_export`. */
  createTransferController(): SandboxTransferController {
    return {
      resolveAgentBinding: agent => this.resolveAgentBindingForAgent(agent),
      previewImport: async (binding, request, signal) => this.runControllerTransfer(
        binding,
        signal,
        (entry, combinedSignal) => this.previewImportForEntry(entry, request, combinedSignal),
      ),
      applyImport: async (binding, request, signal) => this.runControllerTransfer(
        binding,
        signal,
        (entry, combinedSignal) => this.applyImportForEntry(entry, request, combinedSignal),
      ),
      previewExport: async (binding, request, signal) => this.runControllerTransfer(
        binding,
        signal,
        (entry, combinedSignal) => this.previewExportResultForEntry(entry, request, combinedSignal),
      ),
      applyExport: async (binding, request, signal) => this.runControllerTransfer(
        binding,
        signal,
        (entry, combinedSignal) => this.applyExportResultForEntry(entry, request, combinedSignal),
      ),
    }
  }

  /** Expose the Host Swarm coordinator for tests and internal diagnostics. */
  getSwarmCoordinator(): SandboxSwarmCoordinator {
    return this.swarm
  }

  /** Auto-bind main `mayfly-cloud` agents (in `cold` state) and fork branches for their subagents. */
  async handleAgentCreated(payload: unknown): Promise<void> {
    if (this.disposed || !isRecord(payload) || !isRecord(payload['agent'])) return
    const agent = payload['agent'] as unknown as Agent & {
      readonly ctx?: Context
      readonly session?: {
        readonly header?: {
          readonly cwd?: string
          readonly agentPreset?: string
          readonly parentSession?: string
        }
      }
    }
    if (typeof agent.id !== 'string' || agent.id === '') return
    const header = agent.session?.header
    const parentSessionId = header?.parentSession
    if (typeof parentSessionId === 'string') {
      const parentEntry = this.resolveManagedSession(parentSessionId)
      if (parentEntry !== undefined && !this.subagentToParent.has(agent.id)) {
        const rootSessionId = this.resolveRootSessionId(parentSessionId) ?? parentEntry.sessionId
        const parentSub = this.subagentRuntimes.get(parentSessionId)?.runtime.binding
        const parentBinding = parentSub ?? this.toMainBinding(
          parentEntry,
          rootSessionId,
          this.sessionAgents.get(rootSessionId) ?? parentEntry.agent,
        )
        const pendingSwarm = this.swarm.consumePendingSpawn(agent.id)
        const resumedSwarm = pendingSwarm === undefined ? this.swarm.getWorkerWorkspaceMode(agent.id) : undefined
        const effectiveWorkspace = pendingSwarm?.workspaceMode ?? resumedSwarm?.workspace
        const effectiveLabel = pendingSwarm?.rosterName ?? resumedSwarm?.rosterName ?? agent.id.slice(0, 12)

        if (effectiveWorkspace === 'inherit') {
          this.bindInheritedSubagent(parentEntry, parentSessionId, parentBinding, agent)
          this.swarm.recordWorkerBranch(agent.id, parentBinding.branchName)
          this.swarm.onAgentCreated(agent)
          this.toolPolicy.syncAgent(agent)
          return
        }

        const childBinding = await parentEntry.subagents.onSubagentSpawn({
          parentBinding,
          childAgent: agent,
          childLabel: effectiveLabel,
        })
        this.swarm.recordWorkerBranch(agent.id, childBinding.branchName)
        this.swarm.onAgentCreated(agent)
        this.toolPolicy.syncAgent(agent)
        return
      }
      this.swarm.consumePendingSpawn(agent.id)
      this.swarm.onAgentCreated(agent)
      this.toolPolicy.syncAgent(agent)
      return
    }
    const presetId = this.resolveAgentPreset(agent)
    const hostRoot = typeof header?.cwd === 'string' && header.cwd.trim() !== ''
      ? header.cwd
      : process.cwd()
    if (presetId === MAYFLY_CLOUD_PRESET_ID) {
      this.bindSession({ sessionId: agent.id, hostRoot, agent })
    }
    this.maybeAutoEnableSwarm(agent.id, presetId, hostRoot)
    this.swarm.onAgentCreated(agent)
    this.toolPolicy.syncAgent(agent)
  }

  /** Clean up bound cloud sandbox or subagent workspace when its live Agent disposes. */
  async handleAgentDisposed(payload: unknown): Promise<void> {
    if (this.disposed || !isRecord(payload) || !isRecord(payload['agent'])) return
    const agentId = payload['agent']['id']
    if (typeof agentId !== 'string' || agentId === '') return
    this.swarm.onAgentDisposed(agentId)
    if (this.inheritedSubagents.has(agentId)) {
      this.releaseInheritedSubagent(agentId)
      return
    }
    const parentId = this.subagentToParent.get(agentId)
    if (parentId !== undefined) {
      const parent = this.resolveManagedSession(parentId)
      if (parent !== undefined) {
        const isRunning = parent.leaseManager.snapshot().state === 'running'
        const lease = isRunning ? parent.leaseManager.acquireLease('tool') : null
        try {
          await parent.subagents.releaseSubagent(agentId, { unmount: isRunning }).catch(ignoreRejection)
        } finally {
          lease?.release()
        }
      }
      return
    }
    if (this.sessionToWorkspace.has(agentId)) {
      await this.unbindSession(agentId)
    }
  }

  /** Bind or unbind a blank Session when its Agent preset switches to or away from `mayfly-cloud` (or to an unsupported preset like `minimal`). */
  handlePresetSelected(sessionId: string, presetId: string | null): void {
    if (this.disposed) return
    if (presetId !== null && !checkSwarmPresetSupport(this.ownerCtx, presetId).supported) {
      if (this.swarm.isSwarmEnabled(sessionId)) {
        this.swarm.configureSession(sessionId, { enabled: false })
        this.autoSwarmEvaluated.delete(sessionId)
      }
    }
    if (presetId === MAYFLY_CLOUD_PRESET_ID) {
      const agents = this.ownerCtx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined
      const agent = agents?.get?.(sessionId)
      const agentHeader = (agent as { readonly session?: { readonly header?: { readonly cwd?: string } } } | undefined)?.session?.header
      const hostRoot = (typeof agentHeader?.cwd === 'string' && agentHeader.cwd.trim() !== '' ? agentHeader.cwd : undefined)
        ?? this.resolveSessionHostRoot(sessionId)
        ?? process.cwd()
      if (!this.isSessionBound(sessionId)) {
        this.bindSession({ sessionId, hostRoot, ...(agent === undefined ? {} : { agent }) })
      }
      this.maybeAutoEnableSwarm(sessionId, presetId, hostRoot)
      this.toolPolicy.syncSessionTree(sessionId)
      return
    }
    if (this.sessionToWorkspace.has(sessionId)) {
      void this.unbindSession(sessionId).catch(ignoreRejection)
    }
    const hostRoot = this.resolveSessionHostRoot(sessionId) ?? process.cwd()
    this.maybeAutoEnableSwarm(sessionId, presetId ?? undefined, hostRoot)
    this.toolPolicy.syncSessionTree(sessionId)
  }

  private maybeAutoEnableSwarm(sessionId: string, presetId: string | undefined, hostRoot: string): void {
    if (presetId !== MAYFLY_STANDARD_PRESET_ID && presetId !== MAYFLY_CLOUD_PRESET_ID) return
    if (this.subagentToParent.has(sessionId) || this.autoSwarmEvaluated.has(sessionId)) return
    this.autoSwarmEvaluated.add(sessionId)
    if (this.toolPolicy.readToolModules().swarm && !this.swarm.isSwarmEnabled(sessionId)) {
      this.swarm.configureSession(sessionId, { enabled: true, hostRoot })
    }
  }

  /** Handle streaming assistant frames to trigger zero-latency tool-call prewarm. */
  handleStreamEvent(agentId: string, frame: unknown): void {
    if (this.disposed || !isRecord(frame) || frame['type'] !== 'chunk') return
    const chunk = frame['chunk']
    if (!isRecord(chunk)) return
    const isToolStart = chunk['type'] === 'block-start' && chunk['blockType'] === 'tool-call'
    const isToolDelta = chunk['type'] === 'tool-call-delta'
    if (!isToolStart && !isToolDelta) return
    const entry = this.resolveManagedSession(agentId)
    if (entry !== undefined) {
      entry.leaseManager.prewarm()
    }
  }

  /** Auto-commit the active LayerFS workspace when a bound Agent finishes a turn. */
  async handleTurnEnd(sessionId: string): Promise<void> {
    if (this.disposed) return
    const subParentId = this.subagentToParent.get(sessionId)
    const entry = this.resolveManagedSession(sessionId)
    try {
      if (entry === undefined || entry.leaseManager.snapshot().state !== 'running') return

      const capturedGen = this.generation
      const run = (async () => {
        if (this.inheritedSubagents.has(sessionId)) {
          const sharedWsKey = this.subagentRuntimes.get(sessionId)?.runtime.binding.workspaceKey ?? entry.workspaceKey
          const lease = entry.leaseManager.acquireLease('tool')
          try {
            if (this.disposed || this.generation !== capturedGen) return
            await entry.bridge.workspaceCommit(sharedWsKey, 'mayfly: swarm-inherit turn checkpoint')
          } finally {
            lease.release()
          }
          return
        }
        if (subParentId !== undefined) {
          await entry.subagents.onSubagentTurnEnd(sessionId, { includeDiff: false })
          return
        }
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          if (this.disposed || this.generation !== capturedGen) return
          await entry.bridge.workspaceCommit(entry.workspaceKey, 'mayfly: turn checkpoint')
        } finally {
          lease.release()
        }
      })()
      entry.pendingTurnEnds.add(run)
      try {
        await run
      } finally {
        entry.pendingTurnEnds.delete(run)
      }
    } finally {
      if (!this.disposed) {
        this.swarm.onAgentTurnEnd(sessionId)
      }
    }
  }

  private async drainPendingTurnEnds(entry: ManagedSandboxSession): Promise<void> {
    while (entry.pendingTurnEnds.size > 0) {
      await Promise.allSettled(entry.pendingTurnEnds)
    }
  }

  /** Track approval wait leases and trigger turn-start background prewarm when configured. */
  handleSessionEvent(
    sessionId: string,
    event: { readonly type?: string, readonly id?: string, readonly requestId?: string },
  ): void {
    if (this.disposed) return
    const entry = this.resolveManagedSession(sessionId)
    if (entry === undefined) return
    if (event.type === 'turn/start') {
      if (entry.workspaceConfig !== null || entry.leaseManager.snapshot().sandboxId !== null) {
        entry.leaseManager.prewarm()
      }
      return
    }
    const key = `${sessionId}\0${event.requestId ?? event.id ?? 'default'}`
    if (event.type === 'approval/asked') {
      entry.approvalLeases.get(key)?.release()
      entry.approvalLeases.set(key, entry.leaseManager.acquireLease('approval'))
    } else if (event.type === 'approval/decided') {
      const lease = entry.approvalLeases.get(key)
      if (lease !== undefined) {
        entry.approvalLeases.delete(key)
        lease.release()
      }
    }
  }

  /** Purely passive readonly Swarm snapshot anchored to the owning root Session, or `null` when Swarm is inactive. */
  getSwarmStatus(sessionId: string): MayflySwarmStatus | null {
    if (this.disposed) return null
    return this.swarm.getSnapshot(sessionId)
  }

  /** Terminate one Swarm worker cleanly (activation, waiters, and isolated workspace). */
  async killSwarmWorker(sessionId: string, workerName: string, signal: AbortSignal): Promise<MayflySwarmStatus | null> {
    if (this.disposed) {
      throw new RemoteError('mayflyHost/sandbox-unavailable', 'Swarm service has been disposed', { sessionId: sessionId as never })
    }
    const combinedSignal = AbortSignal.any([this.lifetime.signal, signal])
    combinedSignal.throwIfAborted()
    try {
      return await this.swarm.killWorkerByName(sessionId, workerName, combinedSignal)
    } catch (error) {
      if (error instanceof RemoteError) throw error
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new RemoteError('mayflyHost/swarm-action-failed', redactSecrets(rawMessage), { sessionId: sessionId as never, workerName })
    }
  }

  /** Purely passive readonly status snapshot; never activates a cold Agent or wakes a sandbox. */
  getStatus(sessionId: string): MayflySandboxStatus {
    const entry = this.resolveManagedSession(sessionId)
    const swarmEnabled = this.swarm.isSwarmEnabled(sessionId)
    if (entry === undefined) {
      const hostRoot = this.resolveSessionHostRoot(sessionId)
      const baseStatus = hostRoot === undefined
        ? emptySandboxStatus()
        : emptySandboxStatus(normalizeWorkspaceRoot(hostRoot), this.workspaces.get(normalizeWorkspaceRoot(hostRoot))?.workspaceConfig)
      return swarmEnabled ? Object.freeze({ ...baseStatus, swarmEnabled: true }) : baseStatus
    }
    const snap = entry.leaseManager.snapshot()
    return Object.freeze({
      enabled: true,
      state: snap.state,
      sandboxId: snap.sandboxId,
      storageTier: entry.storageTier,
      activeLeases: snap.activeLeases,
      currentBranch: entry.currentBranch,
      publishedLayer: entry.publishedLayer,
      lastWakeMs: snap.lastWakeMs,
      lastPauseMs: snap.lastPauseMs,
      lastError: snap.lastError,
      hostRoot: entry.hostRoot,
      workspaceConfigPath: workspaceSandboxConfigPath(entry.hostRoot),
      workspaceConfig: entry.workspaceConfig,
      ...(swarmEnabled ? { swarmEnabled: true } : {}),
    })
  }

  /** Execute one explicit lifecycle, workspace-config, or Import/Export action for a Session. */
  async performAction(
    sessionId: string,
    request: MayflySandboxActionRequest,
    signal: AbortSignal,
  ): Promise<MayflySandboxActionResult> {
    if (this.disposed) {
      throw new RemoteError('mayflyHost/sandbox-unavailable', 'Cloud sandbox service has been disposed', { sessionId: request.sessionId })
    }
    const combinedSignal = AbortSignal.any([this.lifetime.signal, signal])
    combinedSignal.throwIfAborted()

    if ((request.action === 'export-apply' || request.action === 'destroy') && request.confirm !== true) {
      throw new RemoteError(
        'mayflyHost/sandbox-confirm-required',
        request.action === 'destroy'
          ? 'Explicit confirmation (confirm: true) is required before destroying the cloud sandbox and its persisted state'
          : 'Explicit confirmation (confirm: true) is required before writing sandbox files to the local workspace',
        { sessionId: request.sessionId },
      )
    }

    const capturedGen = this.generation

    if (request.action === 'save-config') {
      return this.performSaveConfig(sessionId, request)
    }
    if (request.action === 'configure-swarm') {
      return this.performConfigureSwarm(sessionId, request)
    }

    const entry = await this.ensureSessionForAction(sessionId, request, combinedSignal)

    try {
      switch (request.action) {
        case 'prewarm': {
          entry.leaseManager.prewarm()
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return { action: 'prewarm', status: this.getStatus(sessionId), message: 'Cloud sandbox prewarming in background' }
        }
        case 'wake': {
          await entry.leaseManager.ensureAwake(combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return { action: 'wake', status: this.getStatus(sessionId), message: 'Cloud sandbox is running' }
        }
        case 'pause': {
          await this.drainPendingTurnEnds(entry)
          await entry.leaseManager.pauseNow(combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return { action: 'pause', status: this.getStatus(sessionId), message: 'Cloud sandbox paused' }
        }
        case 'rebuild': {
          await this.drainPendingTurnEnds(entry)
          await entry.bridge.closeResidentSession()
          await entry.leaseManager.rebuild(combinedSignal)
          entry.mainMutationCount = 0
          entry.spawnedSubagentBranches.clear()
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return { action: 'rebuild', status: this.getStatus(sessionId), message: 'Cloud sandbox rebuilt' }
        }
        case 'destroy': {
          for (const subBinding of entry.subagents.listBindings()) {
            await entry.subagents.releaseSubagent(subBinding.sessionId, { unmount: false })
          }
          for (const lease of entry.approvalLeases.values()) {
            lease.release()
          }
          entry.approvalLeases.clear()
          await entry.bridge.closeResidentSession()
          await entry.leaseManager.destroy(combinedSignal)
          entry.currentBranch = DEFAULT_WORKING_BRANCH
          entry.publishedLayer = null
          entry.knownMainHead = null
          entry.mainMutationCount = 0
          entry.spawnedSubagentBranches.clear()
          entry.storageTier = null
          entry.workspaceMountPath = DEFAULT_SANDBOX_ROOT
          entry.mapper.setSandboxRoot(DEFAULT_SANDBOX_ROOT)
          entry.cachedGitStatus = null
          entry.sandboxTemplate = entry.workspaceConfig?.template ?? this.readSandboxSettings().template ?? null
          deleteWorkspaceSandboxState(entry.hostRoot)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return {
            action: 'destroy',
            status: this.getStatus(sessionId),
            message: 'Cloud sandbox and snapshot destroyed; next run will recreate from workspace config',
          }
        }
        case 'import-preview': {
          await this.drainPendingTurnEnds(entry)
          const onConflict = normalizeConflictPolicy(request.onConflict)
          const preview = await this.previewImportForEntry(entry, {
            ...(request.branch === undefined ? {} : { branch: request.branch }),
            ...(request.paths === undefined ? {} : { paths: request.paths }),
            ...(request.targetDir === undefined ? {} : { targetDir: request.targetDir }),
            ...(request.extraExcludes === undefined ? {} : { extraExcludes: request.extraExcludes }),
            onConflict,
            includeDiff: request.includeDiff ?? true,
            dryRun: true,
          }, combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          const importPreview: MayflySandboxImportPreview = {
            hostRoot: preview.hostRoot,
            branch: preview.branch,
            mode: preview.mode,
            targetDir: preview.targetDir,
            fileCount: preview.fileCount,
            archiveBytes: preview.archiveBytes,
            unchangedCount: preview.unchangedCount,
            conflictCount: preview.conflictCount,
            conflicts: preview.conflicts,
            excludedSecretsCount: preview.excludedSecretsCount,
            files: preview.fileDetails,
            truncated: preview.truncated,
            patch: preview.patch,
          }
          return {
            action: 'import-preview',
            status: this.getStatus(sessionId),
            importPreview,
            message: `Prepared import preview (${String(preview.fileCount)} file(s), ${String(preview.conflictCount)} conflict(s))`,
          }
        }
        case 'import': {
          await this.drainPendingTurnEnds(entry)
          const onConflict = normalizeConflictPolicy(request.onConflict)
          const imported = await this.applyImportForEntry(entry, {
            ...(request.branch === undefined ? {} : { branch: request.branch }),
            ...(request.paths === undefined ? {} : { paths: request.paths }),
            ...(request.targetDir === undefined ? {} : { targetDir: request.targetDir }),
            ...(request.extraExcludes === undefined ? {} : { extraExcludes: request.extraExcludes }),
            onConflict,
            ...(request.includeDiff === undefined ? {} : { includeDiff: request.includeDiff }),
            dryRun: false,
          }, combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return {
            action: 'import',
            status: this.getStatus(sessionId),
            importedFiles: imported.fileCount,
            ...(imported.skipped.length > 0 ? { skippedFiles: imported.skipped } : {}),
            message: imported.skipped.length > 0
              ? `Imported ${String(imported.fileCount)} file(s) into cloud sandbox (${String(imported.skipped.length)} skipped)`
              : `Imported ${String(imported.fileCount)} files into cloud sandbox`,
          }
        }
        case 'export-preview': {
          await this.drainPendingTurnEnds(entry)
          const onConflict = normalizeConflictPolicy(request.onConflict)
          const preview = await this.computeExportPreviewForEntry(entry, {
            ...(request.branch === undefined ? {} : { branch: request.branch }),
            ...(request.paths === undefined ? {} : { paths: request.paths }),
            ...(request.targetDir === undefined ? {} : { targetDir: request.targetDir }),
            ...(request.includeIgnored === undefined ? {} : { includeIgnored: request.includeIgnored }),
            onConflict,
            includeDiff: request.includeDiff ?? true,
          }, combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return {
            action: 'export-preview',
            status: this.getStatus(sessionId),
            exportPreview: preview,
            message: `Prepared export preview (${String(preview.files.length)} changed file(s))`,
          }
        }
        case 'export-apply': {
          await this.drainPendingTurnEnds(entry)
          const onConflict = normalizeConflictPolicy(request.onConflict)
          const result = await this.applyExportResultForEntry(entry, {
            ...(request.branch === undefined ? {} : { branch: request.branch }),
            ...(request.paths === undefined ? {} : { paths: request.paths }),
            ...(request.targetDir === undefined ? {} : { targetDir: request.targetDir }),
            ...(request.includeIgnored === undefined ? {} : { includeIgnored: request.includeIgnored }),
            ...(request.allowDirty === undefined ? {} : { allowDirty: request.allowDirty }),
            onConflict,
            ...(request.includeDiff === undefined ? {} : { includeDiff: request.includeDiff }),
            dryRun: false,
          }, combinedSignal)
          this.assertNotStale(capturedGen, sessionId, request.sessionId)
          return {
            action: 'export-apply',
            status: this.getStatus(sessionId),
            appliedFiles: result.applied,
            deletedFiles: result.deleted,
            ...(result.skipped.length > 0 ? { skippedFiles: result.skipped } : {}),
            message: `Exported ${String(result.applied.length)} written and ${String(result.deleted.length)} deleted file(s) to local workspace`,
          }
        }
        default: {
          throw new RemoteError(
            'mayflyHost/sandbox-action-failed',
            `Unsupported cloud sandbox action "${String(request.action)}"`,
            { sessionId: request.sessionId, action: request.action },
          )
        }
      }
    } catch (error) {
      if (error instanceof RemoteError) throw error
      this.assertNotStale(capturedGen, sessionId, request.sessionId)
      if (combinedSignal.aborted) throw error
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new RemoteError(
        'mayflyHost/sandbox-action-failed',
        redactSecrets(rawMessage),
        { sessionId: request.sessionId, action: request.action },
      )
    }
  }

  /** Dispose all managed workspaces, sessions, timers, listeners, and child contexts. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.generation += 1
    this.lifetime.abort(new Error('MayflySandboxService disposed'))
    this.sessionToWorkspace.clear()
    this.sessionAgents.clear()
    const entries = [...this.workspaces.values()]
    this.workspaces.clear()
    for (const entry of entries) {
      for (const lease of entry.approvalLeases.values()) {
        lease.release()
      }
      entry.approvalLeases.clear()
      const snap = entry.leaseManager.snapshot()
      if (snap.sandboxId !== null && (snap.state === 'running' || snap.state === 'pausing' || snap.state === 'paused')) {
        this.persistWorkspaceState(entry, 'paused')
      }
      await entry.subagents.dispose({ unmount: false })
      await entry.leaseManager.dispose()
      await entry.bridge.closeResidentSession()
      await entry.isolatedCtx.fiber.dispose()
    }
    this.swarm.dispose()
    this.autoSwarmEvaluated.clear()
    for (const childId of [...this.inheritedSubagents]) {
      this.releaseInheritedSubagent(childId)
    }
    this.subagentToParent.clear()
    this.subagentRuntimes.clear()
  }

  private async runControllerTransfer<T>(
    binding: SandboxAgentBinding,
    signal: AbortSignal,
    fn: (entry: ManagedSandboxSession, combinedSignal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (!binding.isMainAgent) {
      throw new BranchPermissionError(
        `Transfer operations are restricted to the main Agent; subagent "${binding.sessionId}" operates on branch "${binding.branchName}"`,
      )
    }
    this.assertActive()
    const combinedSignal = AbortSignal.any([this.lifetime.signal, signal])
    combinedSignal.throwIfAborted()
    const entry = this.requireManagedSession(binding.sessionId)
    await this.drainPendingTurnEnds(entry)
    try {
      return await fn(entry, combinedSignal)
    } catch (error) {
      throw toTransferError(error)
    }
  }

  private resolveTargetImportBranch(entry: ManagedSandboxSession, requestedBranch: string | undefined): string {
    const branch = requestedBranch === undefined ? entry.currentBranch : requestedBranch.trim()
    if (branch === '') {
      throw new SandboxTransferError('SANDBOX_BRANCH_NOT_FOUND', 'Target LayerFS branch name must be non-empty')
    }
    return assertMutableBranch(branch, 'import into')
  }

  private async assertTargetBranchExists(
    entry: ManagedSandboxSession,
    targetBranch: string,
    signal: AbortSignal,
    cachedList?: LayerFsBranchListResult,
  ): Promise<LayerFsBranchListResult> {
    const listRes = cachedList ?? await entry.bridge.branchList(false, signal)
    entry.knownMainHead = listRes.mainHead ?? null
    const known = targetBranch === entry.currentBranch
      || entry.subagents.listBindings().some(sub => sub.branchName === targetBranch)
      || listRes.branches.some(b => b.name === targetBranch)
    if (!known) {
      throw new SandboxTransferError('SANDBOX_BRANCH_NOT_FOUND', `LayerFS branch "${targetBranch}" not found`)
    }
    return listRes
  }

  private async resolveWorkspaceMountForBranch(
    entry: ManagedSandboxSession,
    branch: string,
    signal: AbortSignal,
  ): Promise<ResolvedWorkspaceMount> {
    if (branch === entry.currentBranch) {
      if (entry.workspaceMountPath === DEFAULT_SANDBOX_ROOT) {
        await ensureBranchForked(entry.bridge, entry.currentBranch, 'main', signal)
        entry.workspaceMountPath = await mountWorkspaceRecoveringExisting(
          entry.bridge,
          entry.currentBranch,
          entry.workspaceName,
          signal,
          entry.workspaceMountPath,
        )
        entry.mapper.setSandboxRoot(entry.workspaceMountPath)
      }
      return {
        workspaceKey: entry.workspaceKey,
        mountPath: entry.workspaceMountPath,
        release: async () => undefined,
      }
    }
    const subMatch = entry.subagents.listBindings().find(sub => sub.branchName === branch)
    if (subMatch !== undefined) {
      return {
        workspaceKey: subMatch.workspaceKey,
        mountPath: subMatch.workspaceMountPath,
        release: async () => undefined,
      }
    }
    if (branch === 'main') {
      const tempBranch = makeTempTag('mf-ro-main')
      await entry.bridge.branchFork(tempBranch, 'main', signal)
      try {
        const mounted = await entry.bridge.workspaceMount(tempBranch, makeTempTag('ws-xfer'), signal)
        return {
          workspaceKey: mounted.workspaceKey,
          mountPath: mounted.mountPath,
          release: async () => {
            await entry.bridge.workspaceUnmount(mounted.workspaceKey).catch(ignoreRejection)
            await entry.bridge.branchDelete(tempBranch).catch(ignoreRejection)
          },
        }
      } catch (err) {
        await entry.bridge.branchDelete(tempBranch).catch(ignoreRejection)
        throw err
      }
    }
    const mounted = await entry.bridge.workspaceMount(branch, makeTempTag('ws-xfer'), signal)
    return {
      workspaceKey: mounted.workspaceKey,
      mountPath: mounted.mountPath,
      release: async () => {
        await entry.bridge.workspaceUnmount(mounted.workspaceKey).catch(ignoreRejection)
      },
    }
  }

  private resolveBranchScope(entry: ManagedSandboxSession, branch: string): ResolvedBranchScope {
    if (branch === entry.currentBranch) {
      return { scope: { workspaceKey: entry.workspaceKey }, prefix: entry.workspaceMountPath }
    }
    const subMatch = entry.subagents.listBindings().find(sub => sub.branchName === branch)
    if (subMatch !== undefined) {
      return { scope: { workspaceKey: subMatch.workspaceKey }, prefix: subMatch.workspaceMountPath }
    }
    return { scope: { branch }, prefix: '' }
  }

  private async commitBranchIfMounted(
    entry: ManagedSandboxSession,
    branch: string,
    message: string,
    signal: AbortSignal,
  ): Promise<void> {
    if (branch === entry.currentBranch) {
      await entry.bridge.workspaceCommit(entry.workspaceKey, message, signal)
    }
    for (const sub of entry.subagents.listBindings()) {
      if (sub.branchName === branch) {
        await entry.bridge.workspaceCommit(sub.workspaceKey, message, signal)
      }
    }
  }

  private async fetchBranchHashes(
    entry: ManagedSandboxSession,
    branch: string,
    relPaths: readonly string[],
    signal: AbortSignal,
    options: { readonly countSubdir?: string | undefined } = {},
  ): Promise<{
    readonly available: boolean
    readonly hashes: ReadonlyMap<string, string | null>
    readonly rootFileCount?: number | undefined
  }> {
    if (relPaths.length === 0) {
      return { available: true, hashes: new Map() }
    }
    const uniquePaths = [...new Set(relPaths)]
    const chunks = chunkPathsByUtf8Budget(uniquePaths)

    const runBatchHash = async (
      workspaceKey: string,
      mountPath: string,
    ): Promise<Map<string, string | null> | null> => {
      const merged = new Map<string, string | null>()
      for (let i = 0; i < chunks.length; i += 1) {
        signal.throwIfAborted()
        const res = await entry.bridge.workspaceExec(
          workspaceKey,
          ['node', '--input-type=module', '-e', BATCH_HASH_SCRIPT],
          {
            stdin: JSON.stringify({
              root: mountPath,
              paths: chunks[i],
            }),
            signal,
          },
        )
        assertWorkspaceExecSucceeded(res, 'Remote file hash inspection')
        const parsed = parseBatchHashOutput(res.stdout)
        if (parsed === null) {
          return null
        }
        if (parsed.symlinks.length > 0) {
          throw new SandboxImportExportError(
            'SYMLINK_ESCAPE',
            `Refusing to access symbolic link "${parsed.symlinks[0]}" inside sandbox`,
          )
        }
        for (const [k, v] of parsed.hashes.entries()) {
          merged.set(k, v)
        }
      }
      return merged
    }

    if (branch === entry.currentBranch) {
      const hashes = await runBatchHash(entry.workspaceKey, entry.workspaceMountPath)
      return hashes === null ? { available: false, hashes: new Map() } : { available: true, hashes }
    }

    const subMatch = entry.subagents.listBindings().find(sub => sub.branchName === branch)
    if (subMatch !== undefined) {
      const hashes = await runBatchHash(subMatch.workspaceKey, subMatch.workspaceMountPath)
      return hashes === null ? { available: false, hashes: new Map() } : { available: true, hashes }
    }

    {
      const mergedBatch = new Map<string, string | null>()
      let rootFileCount: number | undefined
      let gotBatchResponse = false
      for (let i = 0; i < chunks.length; i += 1) {
        signal.throwIfAborted()
        const batchRes = await entry.bridge.fileHashBatch(branch, chunks[i]!, {
          ...(i === 0 && options.countSubdir !== undefined ? { countSubdir: options.countSubdir } : {}),
          signal,
        })
        if (batchRes.symlinks.length > 0) {
          throw new SandboxImportExportError(
            'SYMLINK_ESCAPE',
            `Refusing to access symbolic link "${batchRes.symlinks[0]}" inside sandbox`,
          )
        }
        if (batchRes.hashes.size > 0 || batchRes.rootFileCount !== undefined) {
          gotBatchResponse = true
          for (const [k, v] of batchRes.hashes.entries()) {
            mergedBatch.set(k, v)
          }
          if (batchRes.rootFileCount !== undefined) {
            rootFileCount = batchRes.rootFileCount
          }
        }
      }
      if (gotBatchResponse) {
        return {
          available: true,
          hashes: mergedBatch,
          ...(rootFileCount === undefined ? {} : { rootFileCount }),
        }
      }
    }

    const hashes = new Map<string, string | null>()
    for (const rel of uniquePaths) {
      signal.throwIfAborted()
      try {
        const readRes = await entry.bridge.fileRead({ branch }, `/${rel}`, { encoding: 'base64', signal })
        const buf = Buffer.from(readRes.content, 'base64')
        hashes.set(rel, sha256Hex(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)))
      } catch (error) {
        if (signal.aborted || (error instanceof LayerFsBridgeError && error.code === 'ABORTED')) {
          throw error
        }
        if (isRemoteFileAbsentOrDirError(error)) {
          hashes.set(rel, null)
        } else {
          throw error
        }
      }
    }
    return { available: true, hashes }
  }

  private async runTarCreateFromMount(
    entry: ManagedSandboxSession,
    instance: SandboxInstance,
    mount: { readonly workspaceKey: string, readonly mountPath: string },
    relPaths: readonly string[],
    remoteArchivePath: string,
    signal: AbortSignal,
    stagingDir: string = resolveSharedStagingDir(mount.mountPath),
  ): Promise<SandboxExecResult> {
    const nulList = relPaths.join('\0')
    if (Buffer.byteLength(nulList, 'utf8') <= MAX_WORKSPACE_STDIN_BYTES) {
      return entry.bridge.workspaceExec(
        mount.workspaceKey,
        ['sh', '-c', 'tar -czf "$MAYFLY_ARCHIVE_PATH" -C "$MAYFLY_MOUNT_PATH" --ignore-failed-read --null --no-recursion -T -'],
        {
          env: {
            MAYFLY_ARCHIVE_PATH: remoteArchivePath,
            MAYFLY_MOUNT_PATH: mount.mountPath,
          },
          stdin: nulList,
          signal,
        },
      )
    }
    const remoteListPath = `${stagingDir}/${makeTempTag('mayfly-tar-list')}.lst`
    await entry.driver.uploadBytes(instance, remoteListPath, Buffer.from(nulList, 'utf8'), signal)
    try {
      return await entry.bridge.workspaceExec(
        mount.workspaceKey,
        ['sh', '-c', 'tar -czf "$MAYFLY_ARCHIVE_PATH" -C "$MAYFLY_MOUNT_PATH" --ignore-failed-read --null --no-recursion -T "$MAYFLY_LIST_PATH"'],
        {
          env: {
            MAYFLY_ARCHIVE_PATH: remoteArchivePath,
            MAYFLY_MOUNT_PATH: mount.mountPath,
            MAYFLY_LIST_PATH: remoteListPath,
          },
          signal,
        },
      )
    } finally {
      await entry.driver.exec(instance, {
        command: 'rm -f "$MAYFLY_LIST_PATH"',
        env: { MAYFLY_LIST_PATH: remoteListPath },
        timeoutMs: CLEANUP_EXEC_TIMEOUT_MS,
      }).catch(ignoreRejection)
    }
  }

  private async readSandboxFiles(
    entry: ManagedSandboxSession,
    instance: SandboxInstance,
    targetBranch: string,
    relPaths: readonly string[],
    signal: AbortSignal,
    options: { readonly allowMissing?: boolean, readonly maxFileBytes?: number } = {},
  ): Promise<ReadSandboxFilesResult> {
    const downloaded = new Map<string, { readonly content: Uint8Array, readonly mode?: number }>()
    const oversized = new Map<string, number>()
    if (relPaths.length === 0) return { files: downloaded, oversized }

    const uniquePaths = [...new Set(relPaths)]
    const canBatchTar = entry.driver.capabilities.supportsFileTransfer

    if (canBatchTar) {
      const mount = await this.resolveWorkspaceMountForBranch(entry, targetBranch, signal)
      const stagingDir = resolveSharedStagingDir(mount.mountPath)
      const remoteArchivePath = `${stagingDir}/${makeTempTag('mayfly-export')}.tar.gz`
      try {
        // Pre-validate every ancestor and leaf inside the sandbox before invoking tar so symlinks cannot be followed.
        const checkChunks = chunkPathsByUtf8Budget(uniquePaths)
        for (const chunk of checkChunks) {
          signal.throwIfAborted()
          const checkRes = await entry.bridge.workspaceExec(
            mount.workspaceKey,
            ['node', '--input-type=module', '-e', VALIDATE_SYMLINKS_SCRIPT],
            {
              stdin: JSON.stringify({
                root: mount.mountPath,
                paths: chunk,
                ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
              }),
              signal,
            },
          )
          assertWorkspaceExecSucceeded(checkRes, 'Remote symlink validation')
          const parsedCheck = parseSymlinkCheckOutput(checkRes.stdout)
          if (parsedCheck !== null) {
            if (parsedCheck.symlinks.length > 0) {
              throw new SandboxImportExportError(
                'SYMLINK_ESCAPE',
                `Refusing to export symbolic link "${parsedCheck.symlinks[0]}"`,
              )
            }
            for (const [k, sz] of parsedCheck.oversized.entries()) {
              oversized.set(k, sz)
            }
          }
        }

        const tarPaths = uniquePaths.filter(p => !oversized.has(p))
        if (tarPaths.length > 0) {
          const tarExec = await this.runTarCreateFromMount(entry, instance, mount, tarPaths, remoteArchivePath, signal, stagingDir)
          if (tarExec.aborted) {
            throw new SandboxImportExportError('ABORTED', 'Batch export archive creation aborted')
          }
          if (tarExec.timedOut) {
            throw new SandboxImportExportError('IMPORT_FAILED', 'Batch export archive creation timed out')
          }
          if (tarExec.exitCode === 0) {
            const archive = await entry.driver.downloadBytes(instance, remoteArchivePath, signal)
            if (archive.byteLength > 0) {
              const entries = await extractTarGzEntries(archive)
              for (const extracted of entries) {
                downloaded.set(extracted.path, { content: extracted.content, mode: extracted.mode })
              }
            }
          }
        }
      } finally {
        await mount.release()
        await entry.driver.exec(instance, {
          command: 'rm -f "$MAYFLY_ARCHIVE_PATH"',
          env: { MAYFLY_ARCHIVE_PATH: remoteArchivePath },
          timeoutMs: CLEANUP_EXEC_TIMEOUT_MS,
        }).catch(ignoreRejection)
      }
    }

    const fallback = this.resolveBranchScope(entry, targetBranch)
    for (const rel of uniquePaths) {
      if (downloaded.has(rel) || oversized.has(rel)) continue
      signal.throwIfAborted()
      const remoteFilePath = fallback.prefix === '' ? `/${rel}` : `${fallback.prefix}/${rel}`
      const st = await this.statRemotePathNoSymlinks(entry.bridge, fallback, rel, signal)
      if (st === undefined && options.allowMissing) continue
      if (options.maxFileBytes !== undefined && st !== undefined && st.size > options.maxFileBytes) {
        oversized.set(rel, st.size)
        continue
      }
      try {
        const readRes = await entry.bridge.fileRead(fallback.scope, remoteFilePath, {
          encoding: 'base64',
          followSymlinks: false,
          signal,
        })
        const buf = Buffer.from(readRes.content, 'base64')
        const mode = readRes.stat?.mode ?? st?.mode
        downloaded.set(rel, {
          content: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
          ...(mode === undefined ? {} : { mode }),
        })
      } catch (error) {
        if (options.allowMissing && isRemoteFileAbsentOrDirError(error)) {
          continue
        }
        throw error
      }
    }

    return { files: downloaded, oversized }
  }

  private async analyzeImportPlanForEntry(
    entry: ManagedSandboxSession,
    request: SandboxImportRequest,
    signal: AbortSignal,
    options: { readonly allowColdFastPath: boolean, readonly instance?: SandboxInstance, readonly wasColdBeforeWake?: boolean },
  ): Promise<AnalyzedImportPlan> {
    signal.throwIfAborted()
    normalizeConflictPolicy(request.onConflict)
    const mode = resolveTransferMode(request.paths, 'workspace')
    const targetBranch = this.resolveTargetImportBranch(entry, request.branch)
    const cleanTargetDir = normalizeTargetDir(request.targetDir)
    const diffMode = resolveTransferDiffMode(request.includeDiff)

    const snap = entry.leaseManager.snapshot()
    const isColdCurrentBranch = options.wasColdBeforeWake ?? (
      snap.state === 'cold' && snap.sandboxId === null && targetBranch === entry.currentBranch
    )

    if (options.allowColdFastPath && isColdCurrentBranch) {
      const selection = await collectImportSelection(entry.hostRoot, {
        paths: request.paths,
        extraExcludes: request.extraExcludes,
        signal,
      })
      const canonicalRoot = await realpath(entry.hostRoot)
      const validSelection: string[] = []
      const changedFiles: SandboxImportFileDiff[] = []
      const diffBlocks: Array<{ readonly path: string, readonly disposition: string, readonly diff: string }> = []
      const diffByPath = new Map<string, string>()
      const computeAddedDiff = shouldComputeTransferDiff(diffMode, 'added')
      for (let i = 0; i < selection.files.length; i += 1) {
        signal.throwIfAborted()
        const rel = selection.files[i]!
        if (i >= MAX_TRANSFER_RESULT_FILES) {
          validSelection.push(rel)
          changedFiles.push({ path: rel, status: 'added', disposition: 'added' })
          continue
        }
        const hostDiffFile = await readHostFileForDiffSafe(entry.hostRoot, rel, canonicalRoot, MAX_DIFF_INPUT_BYTES)
        if (hostDiffFile === null) {
          if (mode === 'paths') {
            throw new SandboxImportExportError('PATH_NOT_FOUND', `Import path vanished or is not a regular file: "${rel}"`)
          }
          continue
        }
        validSelection.push(rel)
        if (computeAddedDiff) {
          let diff: string
          let binary: boolean
          if (hostDiffFile.tooLarge || hostDiffFile.bytes === null) {
            const hashed = await sha256FileSafe(entry.hostRoot, rel, canonicalRoot)
            binary = hostDiffFile.binary
            diff = formatOversizedImportDiff(
              '/dev/null',
              `host/${rel}`,
              null,
              hostDiffFile.size,
              hashed?.hash ?? '00000000',
              binary,
            )
          } else {
            const computed = computeUnifiedDiff(rel, null, hostDiffFile.bytes, {
              oldLabel: '/dev/null',
              newLabel: `host/${rel}`,
            })
            binary = computed.binary
            diff = computed.diff
          }
          changedFiles.push({
            path: rel,
            status: 'added',
            disposition: 'added',
            sizeBytes: hostDiffFile.size,
            binary,
          })
          diffBlocks.push({ path: rel, disposition: 'added', diff })
          diffByPath.set(rel, diff)
        } else {
          changedFiles.push({
            path: rel,
            status: 'added',
            disposition: 'added',
            sizeBytes: hostDiffFile.size,
            binary: hostDiffFile.binary,
          })
        }
      }
      const patch = computeAddedDiff ? formatCombinedPatch(diffBlocks) : ''
      return {
        mode,
        targetBranch,
        cleanTargetDir,
        hasHostBase: false,
        targetHead: null,
        mainHead: null,
        selectionFiles: validSelection,
        hostHashes: new Map(),
        excludedSecretsCount: selection.excludedSecretsCount,
        unchangedCount: 0,
        changedFiles,
        diffByPath,
        allConflicts: [],
        patch,
      }
    }

    const runWarmAnalysis = async (instance: SandboxInstance): Promise<AnalyzedImportPlan> => {
      let hasHostBase: boolean
      let targetHead: string | null = null
      let mainHead: string | null = entry.knownMainHead
      if (isColdCurrentBranch) {
        hasHostBase = true
      } else {
        const listRes = targetBranch !== entry.currentBranch
          ? await this.assertTargetBranchExists(entry, targetBranch, signal)
          : await entry.bridge.branchList(false, signal)
        mainHead = listRes.mainHead ?? null
        entry.knownMainHead = mainHead
        hasHostBase = listRes.branches.some(b => b.name === HOST_BASE_BRANCH)
        targetHead = listRes.branches.find(b => b.name === targetBranch)?.head ?? null
      }

      const selection = await collectImportSelection(entry.hostRoot, {
        paths: request.paths,
        extraExcludes: request.extraExcludes,
        signal,
      })
      if (selection.files.length === 0) {
        return {
          mode,
          targetBranch,
          cleanTargetDir,
          hasHostBase,
          targetHead,
          mainHead,
          selectionFiles: [],
          hostHashes: new Map(),
          excludedSecretsCount: selection.excludedSecretsCount,
          unchangedCount: 0,
          changedFiles: [],
          diffByPath: new Map(),
          allConflicts: [],
          patch: '',
        }
      }

      const canonicalRoot = await realpath(entry.hostRoot)
      const hostEntries: Array<{
        readonly rel: string
        readonly sandboxRel: string
        readonly hash: string
        readonly size: number
      }> = []
      const hostHashes = new Map<string, string>()
      for (const rel of selection.files) {
        signal.throwIfAborted()
        const hashed = await sha256FileSafe(entry.hostRoot, rel, canonicalRoot)
        if (hashed === null) {
          if (mode === 'paths') {
            throw new SandboxImportExportError('PATH_NOT_FOUND', `Import path vanished or is not a regular file: "${rel}"`)
          }
          continue
        }
        const sandboxRel = cleanTargetDir === undefined ? rel : `${cleanTargetDir}/${rel}`
        hostEntries.push({ rel, sandboxRel, hash: hashed.hash, size: hashed.size })
        hostHashes.set(sandboxRel, hashed.hash)
      }

      if (hostEntries.length === 0) {
        return {
          mode,
          targetBranch,
          cleanTargetDir,
          hasHostBase,
          targetHead,
          mainHead,
          selectionFiles: [],
          hostHashes,
          excludedSecretsCount: selection.excludedSecretsCount,
          unchangedCount: 0,
          changedFiles: [],
          diffByPath: new Map(),
          allConflicts: [],
          patch: '',
        }
      }

      const targetHashRes = isColdCurrentBranch
        ? { available: false, hashes: new Map<string, string | null>() }
        : await this.fetchBranchHashes(entry, targetBranch, hostEntries.map(e => e.sandboxRel), signal)

      const needBasePaths: string[] = []
      if (targetHashRes.available) {
        for (const item of hostEntries) {
          const remoteHash = targetHashRes.hashes.get(item.sandboxRel) ?? null
          if (remoteHash !== null && remoteHash !== item.hash) {
            needBasePaths.push(item.sandboxRel)
          }
        }
      }

      const baseHashRes = hasHostBase && needBasePaths.length > 0
        ? await this.fetchBranchHashes(entry, HOST_BASE_BRANCH, needBasePaths, signal)
        : { available: false, hashes: new Map<string, string | null>() }

      let unchangedCount = 0
      const allConflicts: string[] = []
      const pending: Array<{
        readonly rel: string
        readonly sandboxRel: string
        readonly hash: string
        readonly size: number
        readonly remoteHash: string | null
        readonly disposition: 'added' | 'fast-forward' | 'conflict'
      }> = []

      for (const item of hostEntries) {
        const remoteHash = targetHashRes.available ? (targetHashRes.hashes.get(item.sandboxRel) ?? null) : null
        const baseHash = baseHashRes.available ? (baseHashRes.hashes.get(item.sandboxRel) ?? null) : null
        const cls = classifyTransferFile({ sourceHash: item.hash, destHash: remoteHash, baseHash })
        if (cls === 'unchanged') {
          unchangedCount += 1
          continue
        }
        const disposition = cls === 'added' ? 'added' : (cls === 'fast-forward' ? 'fast-forward' : 'conflict')
        if (disposition === 'conflict') {
          allConflicts.push(item.rel)
        }
        pending.push({
          rel: item.rel,
          sandboxRel: item.sandboxRel,
          hash: item.hash,
          size: item.size,
          remoteHash,
          disposition,
        })
      }

      const rawEligible = diffMode === 'none' ? new Set<number>() : selectDiffEligibleIndices(pending, MAX_TRANSFER_RESULT_FILES)
      const diffEligible = new Set<number>()
      for (const idx of rawEligible) {
        const item = pending[idx]
        if (item !== undefined && shouldComputeTransferDiff(diffMode, item.disposition)) {
          diffEligible.add(idx)
        }
      }
      const remoteDiffPaths: string[] = []
      for (const idx of diffEligible) {
        const item = pending[idx]
        if (item !== undefined && item.remoteHash !== null) {
          remoteDiffPaths.push(item.sandboxRel)
        }
      }

      const remoteRead = remoteDiffPaths.length > 0
        ? await this.readSandboxFiles(entry, instance, targetBranch, remoteDiffPaths, signal, {
          allowMissing: true,
          maxFileBytes: MAX_DIFF_INPUT_BYTES,
        })
        : { files: new Map<string, { readonly content: Uint8Array, readonly mode?: number }>(), oversized: new Map<string, number>() }

      const changedFiles: SandboxImportFileDiff[] = []
      const diffBlocks: Array<{ readonly path: string, readonly disposition: string, readonly diff: string }> = []
      const diffByPath = new Map<string, string>()
      for (let i = 0; i < pending.length; i += 1) {
        const item = pending[i]!
        const status: 'added' | 'modified' = item.disposition === 'added' ? 'added' : 'modified'
        if (!diffEligible.has(i)) {
          let stillRegularFile = false
          try {
            const st = await lstat(path.join(canonicalRoot, item.rel))
            stillRegularFile = st.isFile() && !st.isSymbolicLink()
          } catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err
          }
          if (!stillRegularFile) {
            if (mode === 'paths') {
              throw new SandboxImportExportError('PATH_NOT_FOUND', `Import path vanished or is not a regular file: "${item.rel}"`)
            }
            continue
          }
          changedFiles.push({
            path: item.rel,
            status,
            disposition: item.disposition,
            sizeBytes: item.size,
          })
          continue
        }
        const hostDiffFile = await readHostFileForDiffSafe(entry.hostRoot, item.rel, canonicalRoot, MAX_DIFF_INPUT_BYTES)
        if (hostDiffFile === null) {
          if (mode === 'paths') {
            throw new SandboxImportExportError('PATH_NOT_FOUND', `Import path vanished or is not a regular file: "${item.rel}"`)
          }
          continue
        }
        const remoteOversized = remoteRead.oversized.get(item.sandboxRel)
        const remoteBytes = item.remoteHash === null ? null : (remoteRead.files.get(item.sandboxRel)?.content ?? null)
        if (hostDiffFile.tooLarge || hostDiffFile.bytes === null || remoteOversized !== undefined) {
          const oldLabel = item.remoteHash === null ? '/dev/null' : `sandbox:${targetBranch}/${item.sandboxRel}`
          const oldSize = remoteOversized ?? (remoteBytes === null ? null : remoteBytes.byteLength)
          const diff = formatOversizedImportDiff(oldLabel, `host/${item.rel}`, oldSize, hostDiffFile.size, item.hash, hostDiffFile.binary)
          changedFiles.push({
            path: item.rel,
            status,
            disposition: item.disposition,
            sizeBytes: hostDiffFile.size,
            binary: hostDiffFile.binary,
          })
          diffBlocks.push({ path: item.rel, disposition: item.disposition, diff })
          diffByPath.set(item.rel, diff)
          continue
        }
        const { binary, diff } = computeUnifiedDiff(item.rel, remoteBytes, hostDiffFile.bytes, {
          oldLabel: remoteBytes === null ? '/dev/null' : `sandbox:${targetBranch}/${item.sandboxRel}`,
          newLabel: `host/${item.rel}`,
        })
        changedFiles.push({
          path: item.rel,
          status,
          disposition: item.disposition,
          sizeBytes: hostDiffFile.size,
          binary,
        })
        diffBlocks.push({ path: item.rel, disposition: item.disposition, diff })
        diffByPath.set(item.rel, diff)
      }

      const patch = diffBlocks.length > 0 ? formatCombinedPatch(prioritizeConflictsForPatch(diffBlocks)) : ''
      return {
        mode,
        targetBranch,
        cleanTargetDir,
        hasHostBase,
        targetHead,
        mainHead,
        selectionFiles: hostEntries.map(e => e.rel),
        hostHashes,
        excludedSecretsCount: selection.excludedSecretsCount,
        unchangedCount,
        changedFiles,
        diffByPath,
        allConflicts,
        patch,
      }
    }

    if (options.instance !== undefined) {
      return runWarmAnalysis(options.instance)
    }
    const lease = entry.leaseManager.acquireLease('tool')
    try {
      const instance = await entry.leaseManager.ensureAwake(signal)
      return await runWarmAnalysis(instance)
    } finally {
      lease.release()
    }
  }

  private async isHostBaseStaleForWorkspace(
    entry: ManagedSandboxSession,
    plan: AnalyzedImportPlan,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!plan.hasHostBase) return true
    const sandboxRels = [...plan.hostHashes.keys()]
    const baseRes = await this.fetchBranchHashes(entry, HOST_BASE_BRANCH, sandboxRels, signal, {
      countSubdir: plan.cleanTargetDir ?? '',
    })
    if (!baseRes.available) return false
    if (baseRes.rootFileCount !== undefined && baseRes.rootFileCount !== sandboxRels.length) {
      return true
    }
    for (const [sandboxRel, hostHash] of plan.hostHashes.entries()) {
      if ((baseRes.hashes.get(sandboxRel) ?? null) !== hostHash) {
        return true
      }
    }
    return false
  }

  private async syncHostBaseFromTargetWorkspace(
    entry: ManagedSandboxSession,
    instance: SandboxInstance,
    targetMount: { readonly workspaceKey: string, readonly mountPath: string },
    selectionFiles: readonly string[],
    cleanTargetDir: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const stagingDir = resolveSharedStagingDir(targetMount.mountPath)
    const remoteArchivePath = `${stagingDir}/${makeTempTag('mayfly-hb-sync')}.tar.gz`
    const sourceRoot = cleanTargetDir === undefined
      ? targetMount.mountPath
      : `${targetMount.mountPath}/${cleanTargetDir}`
    try {
      const tarExec = await this.runTarCreateFromMount(
        entry,
        instance,
        { workspaceKey: targetMount.workspaceKey, mountPath: sourceRoot },
        selectionFiles,
        remoteArchivePath,
        signal,
        stagingDir,
      )
      assertWorkspaceExecSucceeded(tarExec, `Stage host-base mirror from "${sourceRoot}"`)
      await this.syncHostBaseFromArchive(entry, remoteArchivePath, cleanTargetDir, signal, { pruneExisting: true })
    } finally {
      await entry.driver.exec(instance, {
        command: 'rm -f "$MAYFLY_ARCHIVE_PATH"',
        env: { MAYFLY_ARCHIVE_PATH: remoteArchivePath },
        timeoutMs: CLEANUP_EXEC_TIMEOUT_MS,
      }).catch(ignoreRejection)
    }
  }

  private async previewImportForEntry(
    entry: ManagedSandboxSession,
    request: SandboxImportRequest,
    signal: AbortSignal,
  ): Promise<SandboxImportResult> {
    const plan = await this.analyzeImportPlanForEntry(entry, request, signal, { allowColdFastPath: true })
    const changedPaths = plan.changedFiles.map(f => f.path)
    const archiveBytes = changedPaths.length === 0
      ? 0
      : (await createImportTarGz(entry.hostRoot, changedPaths, signal)).byteLength
    const cappedFiles = capTransferFiles(changedPaths)
    const cappedDetails = capTransferFiles(plan.changedFiles)
    const cappedConflicts = capTransferFiles(plan.allConflicts)

    return {
      dryRun: true,
      mode: plan.mode,
      branch: plan.targetBranch,
      hostRoot: entry.hostRoot,
      targetDir: plan.cleanTargetDir ?? null,
      fileCount: changedPaths.length,
      archiveBytes,
      unchangedCount: plan.unchangedCount,
      conflictCount: plan.allConflicts.length,
      conflicts: cappedConflicts.files,
      files: cappedFiles.files,
      fileDetails: cappedDetails.files,
      truncated: cappedFiles.truncated,
      excludedSecretsCount: plan.excludedSecretsCount,
      skipped: [],
      patch: plan.patch,
      commitId: null,
      head: plan.targetHead,
      mainHead: plan.mainHead,
    }
  }

  private async applyImportForEntry(
    entry: ManagedSandboxSession,
    request: SandboxImportRequest,
    signal: AbortSignal,
  ): Promise<SandboxImportResult> {
    const onConflict = normalizeConflictPolicy(request.onConflict)
    if (request.dryRun === true) {
      return this.previewImportForEntry(entry, request, signal)
    }

    const snapBefore = entry.leaseManager.snapshot()
    const targetBranch = this.resolveTargetImportBranch(entry, request.branch)
    const wasColdBeforeWake = snapBefore.state === 'cold'
      && snapBefore.sandboxId === null
      && targetBranch === entry.currentBranch

    const lease = entry.leaseManager.acquireLease('tool')
    try {
      const instance = await entry.leaseManager.ensureAwake(signal)
      const plan = await this.analyzeImportPlanForEntry(entry, request, signal, {
        allowColdFastPath: false,
        instance,
        wasColdBeforeWake,
      })
      const shouldSyncHostBase = plan.targetBranch === entry.currentBranch

      let appliedDetails: readonly SandboxImportFileDiff[]
      let skipped: readonly string[]
      if (onConflict === 'overwrite') {
        appliedDetails = plan.changedFiles
        skipped = []
      } else if (onConflict === 'skip') {
        appliedDetails = plan.changedFiles.filter(f => f.disposition !== 'conflict')
        skipped = plan.allConflicts
      } else {
        if (plan.allConflicts.length > 0) {
          const conflictHeader = formatConflictMessage('import', plan.allConflicts)
          const conflictDetail = plan.patch !== '' ? `${conflictHeader}\n\n${plan.patch}` : conflictHeader
          throw new SandboxImportExportError('TRANSFER_CONFLICT', conflictDetail)
        }
        appliedDetails = plan.changedFiles
        skipped = []
      }

      const filesToUpload = appliedDetails.map(f => f.path)
      const cappedConflicts = capTransferFiles(plan.allConflicts)

      // Empty local workspace in workspace mode still initializes targetDir and clears host-base.
      if (plan.mode === 'workspace' && plan.selectionFiles.length === 0) {
        const targetMount = await this.resolveWorkspaceMountForBranch(entry, plan.targetBranch, signal)
        let commitId: string | null = null
        try {
          if (!wasColdBeforeWake) {
            await entry.bridge.workspaceCommit(targetMount.workspaceKey, 'mayfly: pre-import checkpoint', signal)
          }
          if (plan.cleanTargetDir !== undefined) {
            const destPath = `${targetMount.mountPath}/${plan.cleanTargetDir}`
            const mkdirRes = await entry.bridge.workspaceExec(
              targetMount.workspaceKey,
              ['sh', '-c', 'mkdir -p "$1"', 'sh', destPath],
              { signal },
            )
            assertWorkspaceExecSucceeded(mkdirRes, `Create target import directory "${destPath}"`)
          }
          const commit = await entry.bridge.workspaceCommit(targetMount.workspaceKey, 'mayfly: import local workspace', signal)
          commitId = commit?.id ?? null
        } finally {
          await targetMount.release()
        }

        if (shouldSyncHostBase) {
          await this.clearHostBaseDir(entry, plan.cleanTargetDir, signal)
        }

        return {
          dryRun: false,
          mode: plan.mode,
          branch: plan.targetBranch,
          hostRoot: entry.hostRoot,
          targetDir: plan.cleanTargetDir ?? null,
          fileCount: 0,
          archiveBytes: 0,
          unchangedCount: 0,
          conflictCount: 0,
          conflicts: [],
          files: [],
          fileDetails: [],
          truncated: false,
          excludedSecretsCount: plan.excludedSecretsCount,
          skipped: [],
          patch: '',
          commitId,
          head: commitId ?? plan.targetHead,
          mainHead: plan.mainHead,
        }
      }

      // Skip uploading/committing target branch when every file was unchanged or skipped due to onConflict: 'skip'.
      if (filesToUpload.length === 0) {
        // On full-workspace re-import with nothing skipped, refresh host-base if it is stale or missing.
        if (plan.mode === 'workspace' && shouldSyncHostBase && skipped.length === 0 && plan.selectionFiles.length > 0) {
          if (await this.isHostBaseStaleForWorkspace(entry, plan, signal)) {
            const targetMount = await this.resolveWorkspaceMountForBranch(entry, plan.targetBranch, signal)
            try {
              await this.syncHostBaseFromTargetWorkspace(entry, instance, targetMount, plan.selectionFiles, plan.cleanTargetDir, signal)
            } finally {
              await targetMount.release()
            }
          }
        }
        return {
          dryRun: false,
          mode: plan.mode,
          branch: plan.targetBranch,
          hostRoot: entry.hostRoot,
          targetDir: plan.cleanTargetDir ?? null,
          fileCount: 0,
          archiveBytes: 0,
          unchangedCount: plan.unchangedCount,
          conflictCount: plan.allConflicts.length,
          conflicts: cappedConflicts.files,
          files: [],
          fileDetails: [],
          truncated: false,
          excludedSecretsCount: plan.excludedSecretsCount,
          skipped,
          patch: '',
          commitId: null,
          head: plan.targetHead,
          mainHead: plan.mainHead,
        }
      }

      const appliedDiffEntries = appliedDetails
        .map(f => ({ path: f.path, disposition: f.disposition, diff: plan.diffByPath.get(f.path) }))
        .filter((f): f is { path: string, disposition: SandboxImportFileDiff['disposition'], diff: string } => f.diff !== undefined)
      const appliedPatch = request.includeDiff === false || appliedDiffEntries.length === 0
        ? ''
        : formatCombinedPatch(prioritizeConflictsForPatch(appliedDiffEntries))
      const cappedFiles = capTransferFiles(filesToUpload)
      const cappedDetails = capTransferFiles(appliedDetails)

      // Unified archive upload into the shared LayerFS runDir staging tmp so
      // extraction runs inside the LayerFS private mount namespace (`workspaceExec`).
      const archive = await createImportTarGz(entry.hostRoot, filesToUpload, signal)
      const targetMount = await this.resolveWorkspaceMountForBranch(entry, plan.targetBranch, signal)
      const stagingDir = resolveSharedStagingDir(targetMount.mountPath)
      const remoteArchivePath = `${stagingDir}/${makeTempTag('mayfly-import')}.tar.gz`
      let uploaded = false

      let commitId: string | null = null
      try {
        try {
          await entry.driver.uploadBytes(instance, remoteArchivePath, archive, signal)
          uploaded = true
          if (!wasColdBeforeWake) {
            await entry.bridge.workspaceCommit(targetMount.workspaceKey, 'mayfly: pre-import checkpoint', signal)
          }
          const destPath = plan.cleanTargetDir === undefined
            ? targetMount.mountPath
            : `${targetMount.mountPath}/${plan.cleanTargetDir}`
          const extractRes = await entry.bridge.workspaceExec(
            targetMount.workspaceKey,
            ['sh', '-c', 'mkdir -p "$MAYFLY_DEST" && tar --no-same-owner --unlink-first -xzf "$MAYFLY_ARCHIVE" -C "$MAYFLY_DEST"'],
            {
              env: {
                MAYFLY_ARCHIVE: remoteArchivePath,
                MAYFLY_DEST: destPath,
              },
              signal,
            },
          )
          assertWorkspaceExecSucceeded(extractRes, `Extract import archive into "${destPath}"`)
          const commit = await entry.bridge.workspaceCommit(
            targetMount.workspaceKey,
            plan.mode === 'workspace' ? 'mayfly: import local workspace' : 'mayfly: import selected paths',
            signal,
          )
          commitId = commit?.id ?? null

          if (shouldSyncHostBase && plan.mode === 'workspace' && skipped.length === 0 && plan.unchangedCount > 0) {
            await this.syncHostBaseFromTargetWorkspace(entry, instance, targetMount, plan.selectionFiles, plan.cleanTargetDir, signal)
          }
        } finally {
          await targetMount.release()
        }

        if (shouldSyncHostBase && plan.mode === 'workspace' && skipped.length === 0 && plan.unchangedCount === 0) {
          await this.syncHostBaseFromArchive(entry, remoteArchivePath, plan.cleanTargetDir, signal, { pruneExisting: true })
        } else if (shouldSyncHostBase && (plan.mode !== 'workspace' || skipped.length > 0)) {
          await this.syncHostBaseFromArchive(entry, remoteArchivePath, plan.cleanTargetDir, signal, { pruneExisting: false })
        }
      } finally {
        if (uploaded) {
          await entry.driver.exec(instance, {
            command: 'rm -f "$MAYFLY_ARCHIVE_PATH"',
            env: { MAYFLY_ARCHIVE_PATH: remoteArchivePath },
            timeoutMs: CLEANUP_EXEC_TIMEOUT_MS,
          }).catch(ignoreRejection)
        }
      }

      return {
        dryRun: false,
        mode: plan.mode,
        branch: plan.targetBranch,
        hostRoot: entry.hostRoot,
        targetDir: plan.cleanTargetDir ?? null,
        fileCount: filesToUpload.length,
        archiveBytes: archive.byteLength,
        unchangedCount: plan.unchangedCount,
        conflictCount: plan.allConflicts.length,
        conflicts: cappedConflicts.files,
        files: cappedFiles.files,
        fileDetails: cappedDetails.files,
        truncated: cappedFiles.truncated,
        excludedSecretsCount: plan.excludedSecretsCount,
        skipped,
        patch: appliedPatch,
        commitId,
        head: commitId ?? plan.targetHead,
        mainHead: plan.mainHead,
      }
    } finally {
      lease.release()
    }
  }

  private async clearHostBaseDir(
    entry: ManagedSandboxSession,
    cleanTargetDir: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    await ensureBranchForked(entry.bridge, HOST_BASE_BRANCH, 'main', signal)
    const mounted = await entry.bridge.workspaceMount(HOST_BASE_BRANCH, makeTempTag('ws-host-base'), signal)
    try {
      const destPath = cleanTargetDir === undefined
        ? mounted.mountPath
        : `${mounted.mountPath}/${cleanTargetDir}`
      const clearCmd = 'mkdir -p "$MAYFLY_DEST" && (chmod -R u+w "$MAYFLY_DEST" 2>/dev/null || true) && find "$MAYFLY_DEST" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +'
      const clearRes = await entry.bridge.workspaceExec(
        mounted.workspaceKey,
        ['sh', '-c', clearCmd],
        {
          env: { MAYFLY_DEST: destPath },
          signal,
        },
      )
      assertWorkspaceExecSucceeded(clearRes, `Clear host-base baseline at "${destPath}"`)
      await entry.bridge.workspaceCommit(mounted.workspaceKey, 'mayfly: sync host-base after workspace import', signal)
    } finally {
      await entry.bridge.workspaceUnmount(mounted.workspaceKey).catch(ignoreRejection)
    }
  }

  private async syncHostBaseFromArchive(
    entry: ManagedSandboxSession,
    remoteArchivePath: string,
    cleanTargetDir: string | undefined,
    signal: AbortSignal,
    options: { readonly pruneExisting?: boolean } = {},
  ): Promise<void> {
    await ensureBranchForked(entry.bridge, HOST_BASE_BRANCH, 'main', signal)
    const mounted = await entry.bridge.workspaceMount(HOST_BASE_BRANCH, makeTempTag('ws-host-base'), signal)
    try {
      const destPath = cleanTargetDir === undefined
        ? mounted.mountPath
        : `${mounted.mountPath}/${cleanTargetDir}`
      const extractCmd = options.pruneExisting === true
        ? 'mkdir -p "$MAYFLY_DEST" && (chmod -R u+w "$MAYFLY_DEST" 2>/dev/null || true) && find "$MAYFLY_DEST" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + && tar --no-same-owner --unlink-first -xzf "$MAYFLY_ARCHIVE" -C "$MAYFLY_DEST"'
        : 'mkdir -p "$MAYFLY_DEST" && tar --no-same-owner --unlink-first -xzf "$MAYFLY_ARCHIVE" -C "$MAYFLY_DEST"'
      const extractRes = await entry.bridge.workspaceExec(
        mounted.workspaceKey,
        ['sh', '-c', extractCmd],
        {
          env: {
            MAYFLY_ARCHIVE: remoteArchivePath,
            MAYFLY_DEST: destPath,
          },
          signal,
        },
      )
      assertWorkspaceExecSucceeded(extractRes, `Sync host-base import at "${destPath}"`)
      const commitMsg = options.pruneExisting === true
        ? 'mayfly: sync host-base after workspace import'
        : 'mayfly: sync host-base after targeted import'
      await entry.bridge.workspaceCommit(mounted.workspaceKey, commitMsg, signal)
    } finally {
      await entry.bridge.workspaceUnmount(mounted.workspaceKey).catch(ignoreRejection)
    }
  }

  private async diffAgainstBaseline(
    bridge: LayerFsBridge,
    hasHostBase: boolean,
    targetBranch: string,
    signal: AbortSignal,
  ): Promise<LayerFsDiffResult> {
    if (!hasHostBase) {
      return bridge.branchDiff('main', targetBranch, undefined, signal)
    }
    try {
      return await bridge.branchDiff(HOST_BASE_BRANCH, targetBranch, undefined, signal)
    } catch (error) {
      if (error instanceof LayerFsBridgeError && error.code === 'NOT_FOUND') {
        return bridge.branchDiff('main', targetBranch, undefined, signal)
      }
      throw error
    }
  }

  private async statRemotePathNoSymlinks(
    bridge: LayerFsBridge,
    resolvedScope: ResolvedBranchScope,
    rel: string,
    signal: AbortSignal,
  ): Promise<LayerFsFileStat | undefined> {
    const segments = rel.split('/')
    let currentRel = ''
    let lastStat: LayerFsFileStat | undefined
    for (const segment of segments) {
      signal.throwIfAborted()
      currentRel = currentRel === '' ? segment : `${currentRel}/${segment}`
      const currentRemote = resolvedScope.prefix === '' ? `/${currentRel}` : `${resolvedScope.prefix}/${currentRel}`
      const st = await bridge.fileStat(resolvedScope.scope, currentRemote, { followSymlinks: false, signal })
      if (st === undefined) return undefined
      if (st.type === 'symlink') {
        throw new SandboxImportExportError('SYMLINK_ESCAPE', `Refusing to export symbolic link "${rel}"`)
      }
      lastStat = st
    }
    return lastStat
  }

  private async expandRequestedSandboxPaths(
    entry: ManagedSandboxSession,
    targetBranch: string,
    requestedPaths: readonly string[],
    signal: AbortSignal,
  ): Promise<readonly string[]> {
    const resolvedScope = this.resolveBranchScope(entry, targetBranch)
    const collected = new Set<string>()

    const walkDir = async (dirRel: string): Promise<void> => {
      signal.throwIfAborted()
      const dirRemote = resolvedScope.prefix === '' ? `/${dirRel}` : `${resolvedScope.prefix}/${dirRel}`
      const entries = await entry.bridge.fileList(resolvedScope.scope, dirRemote, signal)
      for (const item of entries) {
        signal.throwIfAborted()
        const childRel = `${dirRel}/${item.name}`
        if (isWorkspaceMetadataPath(childRel)) continue
        if (item.type === 'directory') {
          await walkDir(childRel)
        } else if (item.type === 'file') {
          collected.add(childRel)
        }
      }
    }

    for (const rawPath of requestedPaths) {
      signal.throwIfAborted()
      const rel = assertSafeRelativePath(rawPath)
      if (isWorkspaceMetadataPath(rel)) {
        throw new SandboxImportExportError('INVALID_PATH', `Refusing to export workspace metadata path "${rel}"`)
      }
      const st = await this.statRemotePathNoSymlinks(entry.bridge, resolvedScope, rel, signal)
      if (st === undefined) {
        throw new SandboxImportExportError('PATH_NOT_FOUND', `Path "${rel}" not found on branch "${targetBranch}"`)
      }
      if (st.type === 'directory') {
        await walkDir(rel)
      } else if (st.type === 'file') {
        collected.add(rel)
      } else {
        throw new SandboxImportExportError('INVALID_PATH', `Unsupported sandbox entry type at "${rel}"`)
      }
    }

    return [...collected].sort((a, b) => a.localeCompare(b))
  }

  private async computeExportPlanForEntry(
    entry: ManagedSandboxSession,
    request: SandboxExportRequest,
    signal: AbortSignal,
  ): Promise<ComputedExportPlan> {
    normalizeConflictPolicy(request.onConflict)
    const mode = resolveTransferMode(request.paths, 'branch')
    const targetBranch = request.branch === undefined ? entry.currentBranch : request.branch.trim()
    if (targetBranch === '') {
      throw new SandboxTransferError('SANDBOX_BRANCH_NOT_FOUND', 'Source LayerFS branch name must be non-empty')
    }
    const cleanTargetDir = normalizeTargetDir(request.targetDir)
    const diffMode = resolveTransferDiffMode(request.includeDiff)

    const lease = entry.leaseManager.acquireLease('tool')
    try {
      const instance = await entry.leaseManager.ensureAwake(signal)
      await this.commitBranchIfMounted(entry, targetBranch, 'mayfly: export checkpoint', signal)
      const listRes = await this.assertTargetBranchExists(entry, targetBranch, signal)
      const hasHostBase = listRes.branches.some(b => b.name === HOST_BASE_BRANCH)

      const candidates: Array<{ readonly rel: string, readonly deleted: boolean }> = []
      if (mode === 'paths') {
        const expanded = await this.expandRequestedSandboxPaths(entry, targetBranch, request.paths!, signal)
        for (const rel of expanded) {
          candidates.push({ rel, deleted: false })
        }
      } else {
        const diff = await this.diffAgainstBaseline(entry.bridge, hasHostBase, targetBranch, signal)
        const seen = new Set<string>()
        for (const file of diff.files) {
          const rel = assertSafeRelativePath(file.path.replace(/^\/+/u, ''))
          if (shouldExcludeExportPath(rel, request.includeIgnored === true)) continue
          if (seen.has(rel)) continue
          seen.add(rel)
          candidates.push({ rel, deleted: file.status === 'deleted' })
        }
      }

      const presentPaths = candidates.filter(c => !c.deleted).map(c => c.rel)
      const sandboxRead = await this.readSandboxFiles(entry, instance, targetBranch, presentPaths, signal)
      const contentMap = sandboxRead.files

      const canonicalRoot = await realpath(entry.hostRoot)
      let unchangedCount = 0
      const changed: Array<{
        readonly rel: string
        readonly destRel: string
        readonly sourceBytes: Uint8Array | null
        readonly destBytes: Uint8Array | null
        readonly sourceHash: string | null
        readonly destHash: string | null
      }> = []
      const needBasePaths: string[] = []

      for (const candidate of candidates) {
        signal.throwIfAborted()
        const destRel = cleanTargetDir === undefined ? candidate.rel : `${cleanTargetDir}/${candidate.rel}`
        const sourceBytes = candidate.deleted ? null : (contentMap.get(candidate.rel)?.content ?? null)
        const destBytes = await readHostFileBytesSafe(entry.hostRoot, destRel, canonicalRoot)
        const sourceHash = sourceBytes === null ? null : sha256Hex(sourceBytes)
        const destHash = destBytes === null ? null : sha256Hex(destBytes)
        if (sourceHash === destHash) {
          unchangedCount += 1
          continue
        }
        // Only compare against host-base when exporting directly into hostRoot (no targetDir remapping).
        if (destHash !== null && cleanTargetDir === undefined) {
          needBasePaths.push(candidate.rel)
        }
        changed.push({
          rel: candidate.rel,
          destRel,
          sourceBytes,
          destBytes,
          sourceHash,
          destHash,
        })
      }

      const baseHashRes = hasHostBase && needBasePaths.length > 0
        ? await this.fetchBranchHashes(entry, HOST_BASE_BRANCH, needBasePaths, signal)
        : { available: false, hashes: new Map<string, string | null>() }

      const classified: Array<{
        readonly rel: string
        readonly destRel: string
        readonly sourceBytes: Uint8Array | null
        readonly destBytes: Uint8Array | null
        readonly status: 'added' | 'modified' | 'deleted'
        readonly disposition: SandboxTransferDisposition
      }> = []
      const allConflicts: string[] = []

      for (const item of changed) {
        const baseHash = cleanTargetDir === undefined && baseHashRes.available
          ? (baseHashRes.hashes.get(item.rel) ?? null)
          : null
        const cls = classifyTransferFile({
          sourceHash: item.sourceHash,
          destHash: item.destHash,
          baseHash,
        })
        const disposition: SandboxTransferDisposition = cls === 'unchanged' ? 'fast-forward' : cls
        const status: 'added' | 'modified' | 'deleted' = item.sourceBytes === null
          ? 'deleted'
          : (item.destBytes === null ? 'added' : 'modified')
        if (disposition === 'conflict') {
          allConflicts.push(item.rel)
        }
        classified.push({
          rel: item.rel,
          destRel: item.destRel,
          sourceBytes: item.sourceBytes,
          destBytes: item.destBytes,
          status,
          disposition,
        })
      }

      const rawEligible = diffMode === 'none' ? new Set<number>() : selectDiffEligibleIndices(classified, MAX_TRANSFER_RESULT_FILES)
      const diffEligible = new Set<number>()
      for (const idx of rawEligible) {
        const item = classified[idx]
        if (item !== undefined && shouldComputeTransferDiff(diffMode, item.disposition)) {
          diffEligible.add(idx)
        }
      }
      const allFiles: SandboxExportFileDiff[] = []
      const diffBlocks: Array<{ readonly path: string, readonly disposition: string, readonly diff: string }> = []
      for (let i = 0; i < classified.length; i += 1) {
        const item = classified[i]!
        if (diffEligible.has(i)) {
          const { binary, diff } = computeUnifiedDiff(item.rel, item.destBytes, item.sourceBytes, {
            oldLabel: item.destBytes === null ? '/dev/null' : `host/${item.destRel}`,
            newLabel: item.sourceBytes === null ? '/dev/null' : `sandbox:${targetBranch}/${item.rel}`,
          })
          allFiles.push({
            path: item.rel,
            status: item.status,
            disposition: item.disposition,
            ...(item.sourceBytes === null ? {} : { sizeBytes: item.sourceBytes.byteLength }),
            binary,
          })
          diffBlocks.push({ path: item.rel, disposition: item.disposition, diff })
        } else {
          const binary = (item.destBytes !== null && isBinaryBytes(item.destBytes))
            || (item.sourceBytes !== null && isBinaryBytes(item.sourceBytes))
          allFiles.push({
            path: item.rel,
            status: item.status,
            disposition: item.disposition,
            ...(item.sourceBytes === null ? {} : { sizeBytes: item.sourceBytes.byteLength }),
            binary,
          })
        }
      }

      const patch = diffBlocks.length > 0 ? formatCombinedPatch(prioritizeConflictsForPatch(diffBlocks)) : ''
      const basePreview = await previewExportFromSandbox(entry.hostRoot, allFiles, patch, {
        mode,
        branch: targetBranch,
        ...(cleanTargetDir === undefined ? {} : { targetDir: cleanTargetDir }),
        includeIgnored: request.includeIgnored === true,
        unchangedCount,
        signal,
        ...(this.options.gitStatusRunner === undefined ? {} : { gitStatusRunner: this.options.gitStatusRunner }),
      })
      const cappedConflicts = capTransferFiles(allConflicts)
      const overwriteCount = basePreview.overwriteCount!
      const preview: SandboxExportPreview = {
        ...basePreview,
        unchangedCount,
        conflictCount: allConflicts.length,
        conflicts: cappedConflicts.files,
      }
      return {
        mode,
        targetBranch,
        cleanTargetDir,
        overwriteCount,
        cappedConflicts: cappedConflicts.files,
        preview,
        allFiles,
        allConflicts,
        unchangedCount,
        contentMap,
      }
    } finally {
      lease.release()
    }
  }

  private async computeExportPreviewForEntry(
    entry: ManagedSandboxSession,
    request: SandboxExportRequest,
    signal: AbortSignal,
  ): Promise<SandboxExportPreview> {
    const plan = await this.computeExportPlanForEntry(entry, request, signal)
    return plan.preview
  }

  private async previewExportResultForEntry(
    entry: ManagedSandboxSession,
    request: SandboxExportRequest,
    signal: AbortSignal,
  ): Promise<SandboxExportResult> {
    const plan = await this.computeExportPlanForEntry(entry, request, signal)
    const counts = computeExportCounts(plan.allFiles, plan.unchangedCount)
    const capped = capTransferFiles(plan.allFiles)
    return {
      dryRun: true,
      mode: plan.mode,
      branch: plan.targetBranch,
      hostRoot: plan.preview.hostRoot,
      targetDir: plan.cleanTargetDir ?? null,
      localDirty: plan.preview.localDirty,
      overwriteCount: plan.overwriteCount,
      unchangedCount: plan.unchangedCount,
      conflictCount: plan.allConflicts.length,
      conflicts: plan.cappedConflicts,
      fileCount: counts.total,
      counts,
      files: capped.files,
      truncated: capped.truncated,
      patch: plan.preview.patch,
      applied: [],
      deleted: [],
      skipped: [],
    }
  }

  private async applyExportResultForEntry(
    entry: ManagedSandboxSession,
    request: SandboxExportRequest,
    signal: AbortSignal,
  ): Promise<SandboxExportResult> {
    const onConflict = normalizeConflictPolicy(request.onConflict)
    if (request.dryRun === true) {
      return this.previewExportResultForEntry(entry, request, signal)
    }

    const lease = entry.leaseManager.acquireLease('tool')
    try {
      const plan = await this.computeExportPlanForEntry(entry, request, signal)
      const { preview, mode, targetBranch, cleanTargetDir } = plan

      let filesToApply: readonly SandboxExportFileDiff[]
      let skippedConflicts: readonly string[]
      if (onConflict === 'overwrite') {
        filesToApply = plan.allFiles
        skippedConflicts = []
      } else if (onConflict === 'skip') {
        filesToApply = plan.allFiles.filter(f => f.disposition !== 'conflict')
        skippedConflicts = plan.allConflicts
      } else {
        if (plan.allConflicts.length > 0) {
          const conflictHeader = formatConflictMessage('export', plan.allConflicts)
          const conflictDetail = preview.patch !== '' ? `${conflictHeader}\n\n${preview.patch}` : conflictHeader
          throw new SandboxImportExportError('TRANSFER_CONFLICT', conflictDetail)
        }
        filesToApply = plan.allFiles
        skippedConflicts = []
      }

      const counts = computeExportCounts(plan.allFiles, plan.unchangedCount)
      const capped = capTransferFiles(plan.allFiles)

      if (filesToApply.length === 0) {
        return {
          dryRun: false,
          mode,
          branch: targetBranch,
          hostRoot: preview.hostRoot,
          targetDir: cleanTargetDir ?? null,
          localDirty: preview.localDirty,
          overwriteCount: plan.overwriteCount,
          unchangedCount: plan.unchangedCount,
          conflictCount: plan.allConflicts.length,
          conflicts: plan.cappedConflicts,
          fileCount: counts.total,
          counts,
          files: capped.files,
          truncated: capped.truncated,
          patch: '',
          applied: [],
          deleted: [],
          skipped: skippedConflicts,
        }
      }

      if (mode === 'branch' && !request.allowDirty && preview.localDirty) {
        throw new SandboxImportExportError(
          'LOCAL_DIRTY',
          'Local workspace has uncommitted changes; commit/stash first or pass allowDirty: true',
        )
      }

      const changes: SandboxExportChange[] = []
      for (const file of filesToApply) {
        if (file.status === 'deleted') {
          changes.push({ path: file.path, status: 'deleted', disposition: file.disposition })
          continue
        }
        const entryContent = plan.contentMap.get(file.path)
        if (entryContent === undefined) continue
        changes.push({
          path: file.path,
          status: file.status,
          disposition: file.disposition,
          content: entryContent.content,
          ...(entryContent.mode === undefined ? {} : { mode: entryContent.mode }),
        })
      }

      const applied = await applyExportToHost(entry.hostRoot, changes, {
        allowDirty: request.allowDirty === true,
        skipDirtyCheck: mode === 'paths',
        ...(cleanTargetDir === undefined ? {} : { targetDir: cleanTargetDir }),
        onConflict,
        signal,
        ...(this.options.gitStatusRunner === undefined ? {} : { gitStatusRunner: this.options.gitStatusRunner }),
      })

      return {
        dryRun: false,
        mode,
        branch: targetBranch,
        hostRoot: preview.hostRoot,
        targetDir: cleanTargetDir ?? null,
        localDirty: preview.localDirty,
        overwriteCount: plan.overwriteCount,
        unchangedCount: plan.unchangedCount,
        conflictCount: plan.allConflicts.length,
        conflicts: plan.cappedConflicts,
        fileCount: counts.total,
        counts,
        files: capped.files,
        truncated: capped.truncated,
        patch: preview.patch,
        applied: applied.applied,
        deleted: applied.deleted,
        skipped: [...skippedConflicts, ...applied.skipped],
      }
    } finally {
      lease.release()
    }
  }

  private performSaveConfig(
    sessionId: string,
    request: MayflySandboxActionRequest,
  ): MayflySandboxActionResult {
    const boundEntry = this.resolveManagedSession(sessionId)
    const rawHostRoot = boundEntry?.hostRoot ?? this.resolveSessionHostRoot(sessionId)
    if (rawHostRoot === undefined) {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        `Session "${sessionId}" has no local Host working directory`,
        { sessionId: request.sessionId },
      )
    }
    const hostRoot = normalizeWorkspaceRoot(rawHostRoot)
    try {
      const savedConfig = writeWorkspaceSandboxConfig(hostRoot, request.workspaceConfig ?? {})
      const workspaceEntry = boundEntry ?? this.workspaces.get(hostRoot)
      if (workspaceEntry !== undefined) {
        workspaceEntry.workspaceConfig = savedConfig
        const effective = mergeWorkspaceSandboxSettings(this.readSandboxSettings(), savedConfig)
        workspaceEntry.loopImageSizeGb = effective.loopImageSizeGb ?? DEFAULT_LOOP_IMAGE_SIZE_GB
        workspaceEntry.leaseManager.updateTimeouts({
          idlePauseMs: effective.idlePauseMs ?? DEFAULT_IDLE_PAUSE_MS,
          approvalHoldTimeoutMs: effective.approvalHoldTimeoutMs ?? DEFAULT_APPROVAL_HOLD_TIMEOUT_MS,
        })
      }
      return {
        action: 'save-config',
        status: this.getStatus(sessionId),
        message: 'Workspace sandbox configuration saved to .mayfly/sandbox.json',
      }
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error)
      throw new RemoteError(
        'mayflyHost/sandbox-action-failed',
        redactSecrets(rawMessage),
        { sessionId: request.sessionId, action: request.action },
      )
    }
  }

  private performConfigureSwarm(
    sessionId: string,
    request: MayflySandboxActionRequest,
  ): MayflySandboxActionResult {
    const boundEntry = this.resolveManagedSession(sessionId)
    const rawHostRoot = boundEntry?.hostRoot ?? this.resolveSessionHostRoot(sessionId)
    if (rawHostRoot === undefined) {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        `Session "${sessionId}" has no local Host working directory`,
        { sessionId: request.sessionId },
      )
    }
    const agents = this.ownerCtx.get('agents') as { get?: (id: string) => Agent | undefined } | undefined
    const liveAgent = agents?.get?.(sessionId)
    const sessions = this.ownerCtx.get('sessions') as {
      get?: (id: string) => { readonly header?: { readonly origin?: string, readonly parentSession?: string } } | undefined
    } | undefined
    const sessionHeader = (liveAgent as {
      readonly session?: { readonly header?: { readonly origin?: string, readonly parentSession?: string } }
    } | undefined)?.session?.header ?? sessions?.get?.(sessionId)?.header
    if (this.subagentToParent.has(sessionId) || sessionHeader?.origin === 'subagent' || sessionHeader?.parentSession !== undefined) {
      throw new RemoteError(
        'mayflyHost/sandbox-action-failed',
        'Change Swarm Mode from the root Session',
        { sessionId: request.sessionId, action: 'configure-swarm' },
      )
    }

    const enabled = request.swarmEnabled !== false
    if (enabled) {
      const support = checkSwarmSessionSupport(this.ownerCtx, sessionId, liveAgent)
      if (!support.supported) {
        throw new RemoteError(
          'mayflyHost/sandbox-action-failed',
          support.reason,
          { sessionId: request.sessionId, action: 'configure-swarm' },
        )
      }
      if (liveAgent !== undefined) {
        const ctx = this.ownerCtx
        const agentTeams = ctx.get('agentTeams') as { isEnabled?: (target: Agent) => boolean } | undefined
        if (typeof agentTeams?.isEnabled === 'function') {
          let teamActive = false
          try {
            teamActive = agentTeams.isEnabled(liveAgent) === true
          } catch {
            teamActive = false
          }
          if (teamActive) {
            throw new RemoteError(
              'mayflyHost/sandbox-action-failed',
              'Cannot enable Swarm Mode while Agent Teams is enabled on this session',
              { sessionId: request.sessionId, action: 'configure-swarm' },
            )
          }
        }
      }
    }

    const normalizedRoot = normalizeWorkspaceRoot(rawHostRoot)
    const presetId = resolveSwarmSessionPreset(this.ownerCtx, sessionId, liveAgent)
    const isCloudPreset = boundEntry !== undefined || presetId === MAYFLY_CLOUD_PRESET_ID
    if (enabled && isCloudPreset && boundEntry === undefined) {
      this.bindSession({
        sessionId,
        hostRoot: normalizedRoot,
        ...(liveAgent === undefined ? {} : { agent: liveAgent }),
      })
    }

    const rootSessionId = this.resolveRootSessionId(sessionId) ?? sessionId
    this.autoSwarmEvaluated.add(rootSessionId)
    this.swarm.configureSession(rootSessionId, {
      enabled,
      title: request.swarmTitle,
      hostRoot: normalizedRoot,
    })
    this.toolPolicy.syncSessionTree(rootSessionId)
    return {
      action: 'configure-swarm',
      status: this.getStatus(sessionId),
      message: enabled
        ? (isCloudPreset ? 'Cloud Swarm Mode enabled for session' : 'Swarm Mode enabled for session')
        : 'Swarm Mode disabled for session',
    }
  }

  private async ensureSessionForAction(
    sessionId: string,
    request: MayflySandboxActionRequest,
    signal: AbortSignal,
  ): Promise<ManagedSandboxSession> {
    const existing = this.resolveManagedSession(sessionId)
    if (existing !== undefined) return existing
    if (
      request.action !== 'wake'
      && request.action !== 'import'
      && request.action !== 'import-preview'
      && request.action !== 'destroy'
    ) {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        `Session "${sessionId}" is not bound to a cloud sandbox`,
        { sessionId: request.sessionId },
      )
    }
    const rawHostRoot = this.resolveSessionHostRoot(sessionId)
    if (rawHostRoot === undefined) {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        `Session "${sessionId}" has no local Host working directory`,
        { sessionId: request.sessionId },
      )
    }
    const hostRoot = normalizeWorkspaceRoot(rawHostRoot)
    const existingWorkspace = this.workspaces.get(hostRoot)
    if (request.action === 'destroy' && existingWorkspace === undefined && readWorkspaceSandboxState(hostRoot) === null) {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        `Session "${sessionId}" is not bound to a cloud sandbox`,
        { sessionId: request.sessionId },
      )
    }
    if (existingWorkspace !== undefined) {
      return this.bindSession({ sessionId, hostRoot })
    }
    const apiKey = await this.resolveApiKey()
    if (apiKey === undefined || apiKey.trim() === '') {
      throw new RemoteError(
        'mayflyHost/sandbox-unavailable',
        'E2B_API_KEY credential is required to start a cloud sandbox',
        { sessionId: request.sessionId },
      )
    }
    signal.throwIfAborted()
    return this.bindSession({ sessionId, hostRoot })
  }

  private async resolveApiKey(): Promise<string | undefined> {
    if (this.options.resolveApiKey !== undefined) {
      return this.options.resolveApiKey()
    }
    const credentials = this.ownerCtx.get('credentials') as {
      resolve?: (ref: CredentialRef) => Promise<{ readonly value?: string } | undefined>
      get?: (key: string) => Promise<string | undefined> | string | undefined
    } | undefined
    if (credentials !== undefined) {
      if (typeof credentials.resolve === 'function') {
        const resolved = await Promise.resolve(credentials.resolve(credentialRef('E2B_API_KEY'))).catch(ignoreRejection)
        if (typeof resolved?.value === 'string' && resolved.value.trim() !== '') return resolved.value.trim()
      } else if (typeof credentials.get === 'function') {
        const fromCreds = await Promise.resolve(credentials.get('E2B_API_KEY')).catch(ignoreRejection)
        if (typeof fromCreds === 'string' && fromCreds.trim() !== '') return fromCreds.trim()
      }
    }
    const fromEnv = process.env['E2B_API_KEY']
    return typeof fromEnv === 'string' && fromEnv.trim() !== '' ? fromEnv.trim() : undefined
  }

  private readSandboxSettings(): MayflySandboxSettings {
    if (this.options.resolveSettings !== undefined) {
      return this.options.resolveSettings()
    }
    const fromSource = this.settingsSource !== undefined ? unwrapSetting(this.settingsSource()) : undefined
    const settingsSvc = this.ownerCtx.get('settings') as { get?: (key: string) => unknown } | undefined
    const fromService = typeof settingsSvc?.get === 'function' ? settingsSvc.get('mayfly') : undefined
    const sandboxObj = isRecord(fromSource)
      ? fromSource
      : (isRecord(fromService) && isRecord(fromService['sandbox']) ? fromService['sandbox'] : {})
    const apiUrl = readSettingsString(sandboxObj, 'apiUrl')
    const sandboxUrl = readSettingsString(sandboxObj, 'sandboxUrl')
    const domain = readSettingsString(sandboxObj, 'domain')
    const template = readSettingsString(sandboxObj, 'template')
    const idlePauseMs = readSettingsNumber(sandboxObj, 'idlePauseMs')
    const approvalHoldTimeoutMs = readSettingsNumber(sandboxObj, 'approvalHoldTimeoutMs')
    const loopImageSizeGb = readSettingsNumber(sandboxObj, 'loopImageSizeGb')
    return {
      ...(apiUrl === undefined ? {} : { apiUrl }),
      ...(sandboxUrl === undefined ? {} : { sandboxUrl }),
      ...(domain === undefined ? {} : { domain }),
      ...(template === undefined ? {} : { template }),
      ...(idlePauseMs === undefined ? {} : { idlePauseMs }),
      ...(approvalHoldTimeoutMs === undefined ? {} : { approvalHoldTimeoutMs }),
      ...(loopImageSizeGb === undefined ? {} : { loopImageSizeGb }),
    }
  }

  private resolveSessionHostRoot(sessionId: string): string | undefined {
    const sessions = this.ownerCtx.get('sessions') as { get?: (id: string) => { readonly header?: { readonly cwd?: string } } | undefined } | undefined
    const cwd = sessions?.get?.(sessionId)?.header?.cwd
    return typeof cwd === 'string' && cwd.trim() !== '' ? cwd : undefined
  }

  private resolveAgentPreset(agent: {
    readonly ctx?: Context
    readonly session?: { readonly header?: { readonly agentPreset?: string } }
  }): string | undefined {
    const ctx = this.ownerCtx
    const presets = ctx.get('agentPresets') as { composedPreset?: (agentCtx: Context) => string | undefined } | undefined
    const composed = agent.ctx !== undefined && typeof presets?.composedPreset === 'function'
      ? presets.composedPreset(agent.ctx)
      : undefined
    return composed ?? agent.session?.header?.agentPreset
  }

  private createDefaultDriver(
    settings: MayflySandboxSettings,
    templateOverride?: string,
    getWorkspaceConfig?: () => MayflySandboxWorkspaceConfig | null,
  ): SandboxDriver {
    let cached: { readonly cacheKey: string, readonly driver: SandboxDriver } | undefined
    const ensureDriver = async (): Promise<SandboxDriver> => {
      const apiKey = await this.resolveApiKey()
      if (apiKey === undefined || apiKey.trim() === '') {
        throw new SandboxDriverError(
          'SANDBOX_CONFIG_INVALID',
          'E2B_API_KEY credential is required to start a cloud sandbox',
        )
      }
      const trimmedKey = apiKey.trim()
      const effectiveSettings = mergeWorkspaceSandboxSettings(this.readSandboxSettings(), getWorkspaceConfig?.())
      const cacheKey = JSON.stringify([
        trimmedKey,
        effectiveSettings.apiUrl ?? '',
        effectiveSettings.sandboxUrl ?? '',
        effectiveSettings.domain ?? '',
        templateOverride ?? effectiveSettings.template ?? 'base',
      ])
      if (cached !== undefined && cached.cacheKey === cacheKey) {
        return cached.driver
      }
      const driver = this.createDriverWithKey(effectiveSettings, trimmedKey, templateOverride)
      cached = { cacheKey, driver }
      return driver
    }
    return {
      kind: 'e2b',
      capabilities: Object.freeze({
        pauseResume: true,
        preservesMemoryAcrossPause: true,
        preservesFuseAcrossPause: true,
        supportsFileTransfer: true,
      }),
      create: async opts => (await ensureDriver()).create(opts),
      connect: async (id, opts) => (await ensureDriver()).connect(id, opts),
      pause: async (inst, sig) => (await ensureDriver()).pause(inst, sig),
      kill: async (inst, sig) => (await ensureDriver()).kill(inst, sig),
      exec: async (inst, req) => (await ensureDriver()).exec(inst, req),
      uploadBytes: async (inst, remotePath, bytes, sig) => (await ensureDriver()).uploadBytes(inst, remotePath, bytes, sig),
      downloadBytes: async (inst, remotePath, sig) => (await ensureDriver()).downloadBytes(inst, remotePath, sig),
      startSession: async (inst, req) => {
        const underlying = await ensureDriver()
        if (typeof underlying.startSession !== 'function') {
          throw Object.assign(
            new Error('Underlying sandbox driver does not support persistent sessions'),
            { code: 'SANDBOX_UNSUPPORTED' as const },
          )
        }
        return underlying.startSession(inst, req)
      },
      getPortUrl: (inst, port) => cached !== undefined
        ? cached.driver.getPortUrl(inst, port)
        : `https://${String(port)}-${inst.id}.${mergeWorkspaceSandboxSettings(this.readSandboxSettings(), getWorkspaceConfig?.()).domain ?? settings.domain ?? 'e2b.app'}`,
    }
  }

  private createDriverWithKey(settings: MayflySandboxSettings, apiKey: string, templateOverride?: string): SandboxDriver {
    const config: E2bDriverConfig = {
      apiKey,
      template: templateOverride ?? settings.template ?? 'base',
      ...(settings.apiUrl === undefined ? {} : { apiUrl: settings.apiUrl }),
      ...(settings.sandboxUrl === undefined ? {} : { sandboxUrl: settings.sandboxUrl }),
      ...(settings.domain === undefined ? {} : { domain: settings.domain }),
    }
    return this.options.driverFactory !== undefined
      ? this.options.driverFactory(config)
      : new E2bCompatibleDriver(config)
  }

  private resolveWorkspaceForSession(sessionId: string): ManagedSandboxSession | undefined {
    const hostRoot = this.sessionToWorkspace.get(sessionId)
    return hostRoot === undefined ? undefined : this.workspaces.get(hostRoot)
  }

  private resolveRootSessionId(sessionId: string): string | undefined {
    if (this.sessionToWorkspace.has(sessionId)) return sessionId
    let current: string | undefined = sessionId
    const visited = new Set<string>()
    while (current !== undefined && !visited.has(current)) {
      visited.add(current)
      const parentId = this.subagentToParent.get(current)
      if (parentId === undefined) break
      if (this.sessionToWorkspace.has(parentId)) return parentId
      current = parentId
    }
    return undefined
  }

  private resolveBranchForSession(sessionId: string): string | null {
    const sub = this.subagentRuntimes.get(sessionId)
    if (sub !== undefined) return sub.runtime.binding.branchName
    const entry = this.resolveWorkspaceForSession(sessionId)
    return entry === undefined ? null : entry.currentBranch
  }

  private bindInheritedSubagent(
    entry: ManagedSandboxSession,
    parentSessionId: string,
    parentBinding: SandboxAgentBinding,
    childAgent: Agent,
  ): void {
    const childId = String(childAgent.id)
    this.inheritedSubagents.add(childId)
    this.subagentToParent.set(childId, parentSessionId)
    const subCtx = new Context()
    const isRootWorkspace = parentBinding.workspaceKey === entry.workspaceKey
    const subMapper = isRootWorkspace
      ? entry.mapper
      : new WorkspacePathMapper(parentBinding.hostRoot, parentBinding.workspaceMountPath || DEFAULT_SANDBOX_ROOT)
    const ensureSandboxRoot = isRootWorkspace
      ? async (signal?: AbortSignal): Promise<void> => {
        if (
          entry.leaseManager.snapshot().state !== 'running'
          || entry.workspaceMountPath === DEFAULT_SANDBOX_ROOT
        ) {
          await entry.leaseManager.ensureAwake(signal)
        }
      }
      : undefined
    const subFs = new SandboxFileSystem(subCtx, {
      bridge: entry.bridge,
      mapper: subMapper,
      scope: { workspaceKey: parentBinding.workspaceKey },
      ...(ensureSandboxRoot === undefined ? {} : { ensureSandboxRoot }),
    })
    const subProc = new SandboxSubprocessRuntime(subCtx, {
      bridge: entry.bridge,
      mapper: subMapper,
      workspaceKey: parentBinding.workspaceKey,
      ...(ensureSandboxRoot === undefined ? {} : { ensureSandboxRoot }),
    })
    const binding: SandboxAgentBinding = {
      sessionId: childId,
      agent: childAgent,
      isMainAgent: false,
      hostRoot: parentBinding.hostRoot,
      sandboxName: parentBinding.sandboxName,
      branchName: parentBinding.branchName,
      workspaceName: parentBinding.workspaceName,
      workspaceKey: parentBinding.workspaceKey,
      workspaceMountPath: parentBinding.workspaceMountPath,
    }
    this.subagentRuntimes.set(childId, {
      ctx: subCtx,
      runtime: { binding, fileSystem: subFs, subprocess: subProc },
    })
  }

  private releaseInheritedSubagent(childSessionId: string): void {
    this.inheritedSubagents.delete(childSessionId)
    this.subagentToParent.delete(childSessionId)
    const sub = this.subagentRuntimes.get(childSessionId)
    this.subagentRuntimes.delete(childSessionId)
    if (sub !== undefined) {
      void sub.ctx.fiber.dispose()
    }
  }

  private resolveManagedSession(sessionId: string): ManagedSandboxSession | undefined {
    const rootId = this.resolveRootSessionId(sessionId)
    return rootId === undefined ? undefined : this.resolveWorkspaceForSession(rootId)
  }

  private resolveAgentBindingForAgent(agent: Agent): SandboxAgentBinding | undefined {
    const key = String(agent.id)
    const sub = this.subagentRuntimes.get(key)
    if (sub !== undefined) return sub.runtime.binding
    const entry = this.resolveWorkspaceForSession(key)
    return entry === undefined ? undefined : this.toMainBinding(entry, key, agent)
  }

  private toMainBinding(
    entry: ManagedSandboxSession,
    sessionId: string = entry.sessionId,
    agent: Agent | undefined = entry.agent,
  ): SandboxAgentBinding {
    return {
      sessionId,
      agent: agent ?? ({ id: sessionId } as unknown as Agent),
      isMainAgent: true,
      hostRoot: entry.hostRoot,
      sandboxName: entry.sandboxName,
      branchName: entry.currentBranch,
      workspaceName: entry.workspaceName,
      workspaceKey: entry.workspaceKey,
      workspaceMountPath: entry.workspaceMountPath,
    }
  }

  private createBranchController(): SandboxBranchController {
    return {
      resolveAgentBinding: agent => this.resolveAgentBindingForAgent(agent),
      resolvePromptState: agent => {
        const binding = this.resolveAgentBindingForAgent(agent)
        if (binding === undefined) return undefined
        const entry = this.requireManagedSession(binding.sessionId)
        const swarmActor = this.swarm.resolveActor(agent)
        const activeSubagentBranches = swarmActor !== undefined && swarmActor.activeWorkerBranches.length > 0
          ? swarmActor.activeWorkerBranches
          : entry.subagents
            .listBindings()
            .map(sub => sub.branchName)
            .sort((a, b) => a.localeCompare(b))
        return {
          binding,
          currentBranch: entry.currentBranch,
          publishedLayer: entry.publishedLayer,
          activeSubagentBranches,
          mainMutationCount: entry.mainMutationCount,
          spawnedSubagentCount: entry.spawnedSubagentBranches.size,
          ...(swarmActor === undefined
            ? {}
            : {
              swarm: {
                enabled: true,
                role: swarmActor.role,
                memberName: swarmActor.name,
                workspace: swarmActor.workspace,
                title: swarmActor.swarmTitle,
                headSeq: swarmActor.headSeq,
                workerCount: swarmActor.workerCount,
              },
            }),
        }
      },
      branchList: async (binding, includeCommits, signal) => {
        const entry = this.requireManagedSession(binding.sessionId)
        await this.drainPendingTurnEnds(entry)
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          const listed = await entry.bridge.branchList(includeCommits, signal)
          entry.knownMainHead = listed.mainHead ?? null
          return listed
        } finally {
          lease.release()
        }
      },
      branchDiff: async (binding, from, to, pathFilter, signal, options) => {
        const entry = this.requireManagedSession(binding.sessionId)
        await this.drainPendingTurnEnds(entry)
        const trimmedFrom = from.trim()
        const trimmedTo = to.trim()
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          await this.commitReferencedWorkspaces(entry, binding, [trimmedFrom, trimmedTo], 'mayfly: pre-diff checkpoint', signal)
          const res = await entry.bridge.branchDiff(trimmedFrom, trimmedTo, pathFilter, signal)
          if (res.patch !== '' || res.files.length === 0) {
            return res
          }
          const patch = await this.synthesizeBranchDiffPatch(
            entry,
            trimmedFrom,
            trimmedTo,
            res,
            options?.includeIgnored === true,
            signal,
          )
          return patch === '' ? res : { ...res, patch }
        } finally {
          lease.release()
        }
      },
      branchCheckout: async (binding, branch, create, signal) => {
        const targetBranch = assertMutableBranch(branch, 'check out')
        const entry = this.requireManagedSession(binding.sessionId)
        await this.drainPendingTurnEnds(entry)
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          const previousBranch = entry.currentBranch
          await entry.bridge.workspaceCommit(
            entry.workspaceKey,
            `mayfly: checkout from ${previousBranch}`,
            signal,
          ).catch(error => {
            if (isWorkspaceNotMountedError(error)) return
            throw error
          })
          let head: string | null = null
          if (create) {
            const forked = await entry.bridge.branchFork(targetBranch, previousBranch, signal)
            head = forked.head
          } else {
            const listed = await entry.bridge.branchList(false, signal)
            entry.knownMainHead = listed.mainHead ?? null
            const existing = listed.branches.find(b => b.name === targetBranch)
            if (existing === undefined) {
              throw new LayerFsBridgeError(
                'NOT_FOUND',
                `LayerFS branch "${targetBranch}" does not exist; pass create: true to fork it or inspect branch_list first`,
              )
            }
            head = existing.head ?? null
          }
          const mounted = await this.switchMainWorkspaceBranch(entry, targetBranch, signal)
          entry.mainMutationCount = Math.max(entry.mainMutationCount, 3)
          return {
            branch: targetBranch,
            previousBranch,
            workspaceKey: mounted.workspaceKey,
            created: create,
            head,
            mainHead: entry.knownMainHead,
          }
        } finally {
          lease.release()
        }
      },
      branchMerge: async (binding, source, target, into, signal) => {
        const trimmedSource = source.trim()
        const trimmedTarget = target.trim()
        const rawInto = into === undefined ? undefined : into.trim()
        const trimmedInto = rawInto === undefined || rawInto === ''
          ? undefined
          : assertMutableBranch(rawInto, 'merge into')
        const entry = this.requireManagedSession(binding.sessionId)
        if (
          trimmedInto !== undefined
          && entry.subagents.listBindings().some(sub => sub.branchName === trimmedInto)
        ) {
          throw new BranchPermissionError(
            `Cannot merge into branch "${trimmedInto}" while it is mounted by an active subagent`,
          )
        }
        await this.drainPendingTurnEnds(entry)
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          await this.commitReferencedWorkspaces(entry, binding, [trimmedSource, trimmedTarget], 'mayfly: pre-merge checkpoint', signal)
          const inPlaceCurrentBranch = trimmedInto !== undefined && trimmedInto === entry.currentBranch
          const outcome = await entry.bridge.branchMerge(trimmedSource, trimmedTarget, {
            ...(trimmedInto === undefined ? {} : { into: trimmedInto }),
            ...(inPlaceCurrentBranch ? { intoWorkspaceKey: entry.workspaceKey } : {}),
            signal,
          })
          if (outcome.status === 'merged') {
            entry.mainMutationCount = Math.max(entry.mainMutationCount, 3)
            const nextMainHead = outcome.mainHead !== undefined ? outcome.mainHead : entry.knownMainHead
            if (outcome.mainHead !== undefined) {
              entry.knownMainHead = outcome.mainHead
            }
            const shouldAutoCheckout = trimmedTarget === entry.currentBranch
              && typeof outcome.branch === 'string'
              && outcome.branch !== ''
              && outcome.branch !== entry.currentBranch
            if (shouldAutoCheckout) {
              await this.switchMainWorkspaceBranch(entry, outcome.branch!, signal)
            }
            return {
              ...outcome,
              mainHead: nextMainHead,
              checkedOut: (inPlaceCurrentBranch && outcome.branch === entry.currentBranch) || shouldAutoCheckout,
              currentBranch: entry.currentBranch,
            }
          }
          const conflictPatch = outcome.files.length > 0
            ? await this.synthesizeBranchDiffPatch(
              entry,
              trimmedTarget,
              trimmedSource,
              {
                from: trimmedTarget,
                to: trimmedSource,
                files: outcome.files.map(file => ({ path: file.path, status: 'modified' })),
                patch: '',
              },
              true,
              signal,
            )
            : ''
          return {
            ...outcome,
            sourceBranch: trimmedSource,
            targetBranch: trimmedTarget,
            currentBranch: entry.currentBranch,
            mainHead: entry.knownMainHead,
            ...(conflictPatch === '' ? {} : { patch: conflictPatch }),
            resolutionHint: `Active workspace remains on "${entry.currentBranch}". Reconcile the conflicting sections on "${entry.currentBranch}" using the inline diff above, run targeted checks, and continue without re-merging "${trimmedSource}".`,
          }
        } finally {
          lease.release()
        }
      },
      branchRewind: async (binding, branch, toCommit, signal) => {
        const targetBranch = assertMutableBranch(branch, 'rewind')
        const entry = this.requireManagedSession(binding.sessionId)
        await this.drainPendingTurnEnds(entry)
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          return await entry.bridge.branchRewind(targetBranch, toCommit, signal)
        } finally {
          lease.release()
        }
      },
      branchPublish: async (binding, branch, expectedBase, expectedHead, signal) => {
        const targetBranch = assertMutableBranch(branch, 'publish')
        const entry = this.requireManagedSession(binding.sessionId)
        await this.drainPendingTurnEnds(entry)
        const lease = entry.leaseManager.acquireLease('tool')
        try {
          await this.commitReferencedWorkspaces(entry, binding, [targetBranch], 'mayfly: pre-publish checkpoint', signal)
          const outcome = await entry.bridge.branchPublish(targetBranch, expectedBase, expectedHead, signal)
          if (outcome.status === 'published') {
            entry.mainMutationCount = Math.max(entry.mainMutationCount, 3)
            if (outcome.layer !== null) {
              entry.publishedLayer = outcome.layer
              this.persistWorkspaceState(entry)
            }
            const nextMainHead = outcome.mainHead ?? outcome.layer ?? entry.knownMainHead
            entry.knownMainHead = nextMainHead
            return { ...outcome, mainHead: nextMainHead }
          }
          if (outcome.mainHead !== undefined) {
            entry.knownMainHead = outcome.mainHead
            return outcome
          }
          return { ...outcome, mainHead: entry.knownMainHead }
        } finally {
          lease.release()
        }
      },
    }
  }

  private async switchMainWorkspaceBranch(
    entry: ManagedSandboxSession,
    targetBranch: string,
    signal?: AbortSignal,
  ): Promise<{ readonly workspaceKey: string, readonly mountPath: string }> {
    const previousBranch = entry.currentBranch
    await entry.bridge.workspaceUnmount(entry.workspaceKey, signal).catch(error => {
      if (isWorkspaceNotMountedError(error)) return
      throw error
    })
    try {
      const mounted = await entry.bridge.workspaceMount(targetBranch, entry.workspaceName, signal)
      entry.currentBranch = targetBranch
      entry.workspaceMountPath = mounted.mountPath || DEFAULT_SANDBOX_ROOT
      entry.mapper.setSandboxRoot(entry.workspaceMountPath)
      this.persistWorkspaceState(entry)
      return mounted
    } catch (mountError) {
      await entry.bridge.workspaceMount(previousBranch, entry.workspaceName).then(restored => {
        entry.currentBranch = previousBranch
        entry.workspaceMountPath = restored.mountPath || DEFAULT_SANDBOX_ROOT
        entry.mapper.setSandboxRoot(entry.workspaceMountPath)
        this.persistWorkspaceState(entry)
      }, ignoreRejection)
      throw mountError
    }
  }

  private async synthesizeBranchDiffPatch(
    entry: ManagedSandboxSession,
    fromBranch: string,
    toBranch: string,
    diffRes: LayerFsDiffResult,
    includeIgnored: boolean,
    signal: AbortSignal,
  ): Promise<string> {
    const filterIgnored = diffRes.path === undefined && !includeIgnored
    const candidateFiles: Array<{ readonly rel: string, readonly status: 'added' | 'modified' | 'deleted' }> = []
    for (const file of diffRes.files) {
      const rel = file.path.replace(/^\/+/u, '')
      if (rel === '') continue
      if (filterIgnored && shouldExcludeExportPath(rel, false)) continue
      const status: 'added' | 'modified' | 'deleted' = file.status === 'added' || file.status === 'deleted'
        ? file.status
        : 'modified'
      candidateFiles.push({ rel, status })
      if (candidateFiles.length >= 60) break
    }
    if (candidateFiles.length === 0) return ''

    const fromPaths = candidateFiles.filter(f => f.status !== 'added').map(f => f.rel)
    const toPaths = candidateFiles.filter(f => f.status !== 'deleted').map(f => f.rel)

    try {
      const instance = await entry.leaseManager.ensureAwake(signal)
      const [fromRead, toRead] = await Promise.all([
        fromPaths.length > 0
          ? this.readSandboxFiles(entry, instance, fromBranch, fromPaths, signal, {
            allowMissing: true,
            maxFileBytes: MAX_DIFF_INPUT_BYTES,
          })
          : Promise.resolve({ files: new Map(), oversized: new Map<string, number>() }),
        toPaths.length > 0
          ? this.readSandboxFiles(entry, instance, toBranch, toPaths, signal, {
            allowMissing: true,
            maxFileBytes: MAX_DIFF_INPUT_BYTES,
          })
          : Promise.resolve({ files: new Map(), oversized: new Map<string, number>() }),
      ])

      const entries: Array<{ readonly path: string, readonly diff: string }> = []
      for (const item of candidateFiles) {
        const oldOversize = fromRead.oversized.get(item.rel)
        const newOversize = toRead.oversized.get(item.rel)
        if (oldOversize !== undefined || newOversize !== undefined) {
          const oldLabel = item.status === 'added' ? '/dev/null' : `a/${item.rel}`
          const newLabel = item.status === 'deleted' ? '/dev/null' : `b/${item.rel}`
          const oldDesc = item.status === 'added' ? 'absent' : `${String(oldOversize ?? fromRead.files.get(item.rel)?.content.byteLength ?? 0)} bytes`
          const newDesc = item.status === 'deleted' ? 'absent' : `${String(newOversize ?? toRead.files.get(item.rel)?.content.byteLength ?? 0)} bytes`
          entries.push({
            path: item.rel,
            diff: `--- ${oldLabel}\n+++ ${newLabel}\n@@ large file diff omitted (${oldDesc} -> ${newDesc}) @@`,
          })
          continue
        }
        const oldBytes = item.status === 'added' ? null : (fromRead.files.get(item.rel)?.content ?? null)
        const newBytes = item.status === 'deleted' ? null : (toRead.files.get(item.rel)?.content ?? null)
        const computed = computeUnifiedDiff(item.rel, oldBytes, newBytes)
        if (computed.diff !== '') {
          entries.push({ path: item.rel, diff: computed.diff })
        }
      }
      return formatCombinedPatch(entries)
    } catch (error) {
      if (signal.aborted) throw error
      return ''
    }
  }

  private async commitReferencedWorkspaces(
    entry: ManagedSandboxSession,
    binding: SandboxAgentBinding,
    branches: readonly string[],
    message: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const committedKeys = new Set<string>()
    const commitOnce = async (workspaceKey: string): Promise<void> => {
      if (committedKeys.has(workspaceKey)) return
      committedKeys.add(workspaceKey)
      await entry.bridge.workspaceCommit(workspaceKey, message, signal)
    }
    if (branches.includes(entry.currentBranch)) {
      await commitOnce(entry.workspaceKey)
    }
    if (!binding.isMainAgent && branches.includes(binding.branchName)) {
      await commitOnce(binding.workspaceKey)
    }
    for (const sub of entry.subagents.listBindings()) {
      if (branches.includes(sub.branchName)) {
        await commitOnce(sub.workspaceKey)
      }
    }
  }

  private requireManagedSession(sessionId: string): ManagedSandboxSession {
    const entry = this.resolveManagedSession(sessionId)
    if (entry === undefined) {
      throw new Error(`No managed cloud sandbox session for "${sessionId}"`)
    }
    return entry
  }

  private assertActive(): void {
    if (this.disposed) {
      throw new Error('MayflySandboxService has been disposed')
    }
  }

  private nowMs(): number {
    return (this.options.now ?? Date.now)()
  }

  private persistWorkspaceState(entry: ManagedSandboxSession, stateOverride?: 'running' | 'paused'): void {
    const snap = entry.leaseManager.snapshot()
    if (snap.sandboxId === null) return
    const state = stateOverride ?? (snap.state === 'running' ? 'running' : snap.state === 'paused' ? 'paused' : undefined)
    if (state === undefined) return
    writeWorkspaceSandboxState(entry.hostRoot, {
      version: 1,
      sandboxId: snap.sandboxId,
      template: entry.sandboxTemplate,
      currentBranch: entry.currentBranch,
      publishedLayer: entry.publishedLayer,
      storageTier: entry.storageTier,
      state,
      updatedAt: new Date(this.nowMs()).toISOString(),
    })
  }

  private assertNotStale(capturedGen: number, sessionId: string, brandedSessionId: MayflySandboxActionRequest['sessionId']): void {
    if (this.disposed || this.generation !== capturedGen || !this.isSessionBound(sessionId)) {
      throw new RemoteError('mayflyHost/session-stale', `Sandbox session "${sessionId}" changed before action completed`, {
        sessionId: brandedSessionId,
      })
    }
  }
}

export default MayflySandboxService
