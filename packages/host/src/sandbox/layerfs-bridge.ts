/**
 * LayerFS 2.0 sandbox bridge supporting multiplexed persistent resident workers
 * (with per-workspace UDS `ws-helper`) and one-shot `exec` fallback.
 *
 * Enforces private Mount Namespace isolation, `machine = 'native'`, `0700`
 * `LAYERFS_HOME`, explicit `XDG_CACHE_HOME`, `<sandbox>:<name>` workspace keys,
 * control-plane serialization, binary-safe branch fallbacks, and deterministic
 * `await lfs.close()` cleanup.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/layerfs-bridge
 */

import type { FsWriteIntent } from '@deepseek-ai/dsh-fs'
import type {
  LayerFsBranchSummary,
  LayerFsCommitSummary,
  LayerFsConflictFile,
  LayerFsMergeOutcome,
  LayerFsPublishOutcome,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxInstance,
} from './contracts.ts'
import {
  LAYERFS_WORKER_SENTINEL,
  LayerFsResidentClient,
  buildOneshotRpcCommand,
  type ResidentRpcEnvelope,
  type ResidentSessionStarter,
} from './resident-worker.ts'

export const DEFAULT_LAYERFS_HOME = '/var/lib/mayfly/storage/layerfs-home'
export const DEFAULT_LAYERFS_CACHE_DIR = '/var/lib/layerfs/cache'
export const DEFAULT_LAYERFS_UV_THREADPOOL_SIZE = '64'
export const DEFAULT_LAYERFS_SDK_PATH = '/opt/layerfs/sdk/node/src/index.js'
export const DEFAULT_LAYERFS_STORE_NAME = 'mayfly'
export const DEFAULT_LAYERFS_PROJECT_NAME = 'workspace'
export const DEFAULT_LAYERFS_SANDBOX_NAME = 'main'
export const MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS = 60_000
export const DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS = 90_000
export const DEFAULT_LAYERFS_TIMEOUT_MS = 30_000
export const DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS = 600_000
export const LAYERFS_RESULT_SENTINEL = LAYERFS_WORKER_SENTINEL

const SECRET_KEY_PATTERN = /(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|credential|authorization|private[_-]?key|bearer)/iu

/** Callback used by LayerFsBridge to execute commands inside a cloud sandbox. */
export type LayerFsExecCallback = (req: SandboxExecRequest, instance?: SandboxInstance) => Promise<SandboxExecResult>

/** Configuration for LayerFsBridge. */
export interface LayerFsBridgeConfig {
  readonly home?: string
  readonly cacheDir?: string
  readonly sdkPath?: string
  readonly storeName?: string
  readonly projectName?: string
  readonly sandboxName?: string
  readonly firstSandboxCreateTimeoutMs?: number
  readonly defaultTimeoutMs?: number
  readonly startSession?: ResidentSessionStarter
  readonly withRpcScope?: <T>(signal: AbortSignal | undefined, fn: (instance: SandboxInstance) => Promise<T>) => Promise<T>
  readonly workerStartupTimeoutMs?: number
  readonly workerCloseGraceMs?: number
}

/** Stable error codes produced by LayerFsBridge. */
export type LayerFsErrorCode =
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'HEAD_MOVED'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'EXEC_FAILED'
  | 'PROTOCOL_ERROR'
  | 'ABORTED'
  | 'TIMEOUT'

/** Typed error raised by LayerFsBridge operations. */
export class LayerFsBridgeError extends Error {
  readonly code: LayerFsErrorCode
  readonly detail?: unknown

  constructor(code: LayerFsErrorCode, message: string, options?: { readonly cause?: unknown, readonly detail?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LayerFsBridgeError'
    this.code = code
    if (options?.detail !== undefined) {
      this.detail = options.detail
    }
  }
}

/** Target scope for file operations: either a LayerFS branch or a mounted workspace. */
export type LayerFsFileScope =
  | { readonly branch: string }
  | { readonly workspaceKey: string }

/** Result of idempotent LayerFS initialization. */
export interface LayerFsInitResult {
  readonly storeName: string
  readonly projectRef: string
  readonly sandboxName: string
  readonly machine: 'native'
  readonly initialized: boolean
}

/** Result of listing branches, main head cursor, and optional per-branch commit history. */
export interface LayerFsBranchListResult {
  readonly branches: readonly LayerFsBranchSummary[]
  readonly mainHead?: string | null
  readonly commits?: Readonly<Record<string, readonly LayerFsCommitSummary[]>>
}

/** Result of diffing two LayerFS branches. */
export interface LayerFsDiffResult {
  readonly from: string
  readonly to: string
  readonly path?: string
  readonly files: readonly { readonly path: string, readonly status: string }[]
  readonly patch: string
}

/** Result of rewinding a branch head to a prior commit. */
export interface LayerFsRewindResult {
  readonly branch: string
  readonly commitId: string
}

/** Metadata returned when mounting a LayerFS workspace inside the sandbox. */
export interface LayerFsWorkspaceMount {
  readonly workspaceKey: string
  readonly sandboxName: string
  readonly workspaceName: string
  readonly branch: string
  readonly mountPath: string
}

/** Options for executing a command inside a LayerFS workspace namespace. */
export interface LayerFsWorkspaceExecOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

/** Metadata for a file or directory inside a LayerFS branch or workspace. */
export interface LayerFsFileStat {
  readonly type: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly dev: number
  readonly ino: number
  readonly mtimeNs: string
  readonly ctimeNs: string
  readonly mode?: number
}

/** Directory listing entry from LayerFS. */
export interface LayerFsDirEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
  readonly version?: string
}

/** Options for reading file content through LayerFsBridge. */
export interface LayerFsFileReadOptions {
  readonly encoding?: 'utf8' | 'base64'
  readonly offset?: number
  readonly length?: number
  readonly maxBytes?: number
  readonly followSymlinks?: boolean
  readonly signal?: AbortSignal
}

/** File read response from LayerFsBridge. */
export interface LayerFsFileReadResult {
  readonly content: string
  readonly encoding: 'utf8' | 'base64'
  readonly size: number
  readonly stat?: LayerFsFileStat
}

/** Options for writing file content through LayerFsBridge. */
export interface LayerFsFileWriteOptions {
  readonly encoding?: 'utf8' | 'base64'
  readonly createOnly?: boolean
  readonly mode?: number
  readonly signal?: AbortSignal
}

/** File write response from LayerFsBridge. */
export interface LayerFsFileWriteResult {
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for compound atomic optimistic-guarded file write. */
export interface LayerFsAtomicWriteOptions {
  readonly encoding?: 'utf8' | 'base64'
  readonly expected?: FsWriteIntent
  readonly sandboxEpoch?: string
  readonly readBefore?: boolean
  readonly diffBasisMaxBytes?: number
  readonly mode?: number
  readonly signal?: AbortSignal
}

/** Result of compound atomic optimistic-guarded file write. */
export interface LayerFsAtomicWriteResult {
  readonly existed: boolean
  readonly beforeBytes?: Uint8Array | null
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for editing file text through LayerFsBridge. */
export interface LayerFsFileEditOptions {
  readonly replaceAll?: boolean
  readonly signal?: AbortSignal
}

/** File edit response from LayerFsBridge. */
export interface LayerFsFileEditResult {
  readonly replacements: number
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for compound atomic optimistic-guarded text edit. */
export interface LayerFsAtomicEditOptions {
  readonly expectedVersion?: string
  readonly sandboxEpoch?: string
  readonly signal?: AbortSignal
}

/** Result of compound atomic optimistic-guarded text edit. */
export interface LayerFsAtomicEditResult {
  readonly replacements: number
  readonly before: string
  readonly after: string
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for compound atomic optimistic-guarded file deletion. */
export interface LayerFsAtomicDeleteOptions {
  readonly expectedVersion?: string
  readonly sandboxEpoch?: string
  readonly diffBasisMaxBytes?: number
  readonly signal?: AbortSignal
}

/** Result of compound atomic optimistic-guarded file deletion. */
export interface LayerFsAtomicDeleteResult {
  readonly beforeBytes?: Uint8Array | null
}

/** Result of reading multiple files from a branch in a single batch RPC. */
export interface LayerFsBatchReadResult {
  readonly files: ReadonlyMap<string, { readonly content: Uint8Array, readonly mode?: number }>
  readonly oversized: ReadonlyMap<string, number>
  readonly symlinks: readonly string[]
}

/** Result of SHA-256 hashing multiple files on a branch in a single batch RPC. */
export interface LayerFsBatchHashResult {
  readonly hashes: ReadonlyMap<string, string | null>
  readonly symlinks: readonly string[]
  readonly rootFileCount?: number
}

/** Options for merging two LayerFS branches. */
export interface LayerFsBranchMergeOptions {
  readonly into?: string
  readonly intoWorkspaceKey?: string
  readonly signal?: AbortSignal
}

/** Build the required LayerFS environment variables for every sandbox command. */
export function buildLayerFsEnv(
  home: string = DEFAULT_LAYERFS_HOME,
  cacheDir: string = DEFAULT_LAYERFS_CACHE_DIR,
): Readonly<Record<string, string>> {
  return {
    LAYERFS_HOME: home,
    XDG_CACHE_HOME: cacheDir,
    UV_THREADPOOL_SIZE: DEFAULT_LAYERFS_UV_THREADPOOL_SIZE,
  }
}

/** Format a canonical `<sandbox>:<name>` workspace key. */
export function formatWorkspaceKey(sandboxName: string, workspaceName: string): string {
  const sbx = sandboxName.trim()
  const ws = workspaceName.trim()
  if (sbx === '' || ws === '' || sbx.includes(':') || ws.includes(':')) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `Invalid LayerFS workspace key parts: sandbox="${sandboxName}", workspace="${workspaceName}"`,
    )
  }
  return `${sbx}:${ws}`
}

/** Validate that a workspace key strictly matches `<sandbox>:<name>`. */
export function assertWorkspaceKey(workspaceKey: string): string {
  const separator = workspaceKey.indexOf(':')
  if (
    separator <= 0
    || separator === workspaceKey.length - 1
    || workspaceKey.indexOf(':', separator + 1) !== -1
  ) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `LayerFS workspace key must be formatted as "<sandbox>:<name>", received "${workspaceKey}"`,
    )
  }
  return workspaceKey
}

/** Recursively detect any credential- or secret-shaped object key. */
export function hasSecretField(value: unknown, path: string = ''): string | undefined {
  if (value === null || value === undefined || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = hasSecretField(value[i], `${path}[${String(i)}]`)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path === '' ? key : `${path}.${key}`
    if (SECRET_KEY_PATTERN.test(key)) return nextPath
    const hit = hasSecretField(entry, nextPath)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Throw INVALID_INPUT if an object tree carries any secret-shaped parameter keys. */
export function assertNoSecretFields(value: unknown, context: string = 'LayerFS RPC payload'): void {
  const hit = hasSecretField(value)
  if (hit !== undefined) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `Refused to forward sensitive field "${hit}" in ${context}`,
    )
  }
}

/** Parse structured LayerFS `Conflict` error detail into `LayerFsConflictFile[]`. */
export function parseLayerFsConflict(errorPayload: Readonly<Record<string, unknown>>): readonly LayerFsConflictFile[] {
  const detail = errorPayload['detail']
  const rawConflicts = (
    typeof detail === 'object'
    && detail !== null
    && Array.isArray((detail as Record<string, unknown>)['conflicts'])
  )
    ? (detail as Record<string, unknown>)['conflicts'] as unknown[]
    : []

  const files: LayerFsConflictFile[] = []
  for (const item of rawConflicts) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const path = typeof rec['path'] === 'string' ? rec['path'] : ''
    if (path === '') continue
    const hunks = Array.isArray(rec['hunks']) ? rec['hunks'] : []
    const firstHunk = hunks.length > 0 && typeof hunks[0] === 'object' && hunks[0] !== null
      ? hunks[0] as Record<string, unknown>
      : undefined
    const line = typeof firstHunk?.['line'] === 'number'
      ? firstHunk['line']
      : (typeof rec['line'] === 'number' ? rec['line'] : undefined)
    const ours = Array.isArray(firstHunk?.['ours'])
      ? firstHunk['ours'].filter((v): v is string => typeof v === 'string')
      : (Array.isArray(rec['ours']) ? rec['ours'].filter((v): v is string => typeof v === 'string') : undefined)
    const theirs = Array.isArray(firstHunk?.['theirs'])
      ? firstHunk['theirs'].filter((v): v is string => typeof v === 'string')
      : (Array.isArray(rec['theirs']) ? rec['theirs'].filter((v): v is string => typeof v === 'string') : undefined)
    const kind = typeof rec['kind'] === 'string' ? rec['kind'] : undefined
    files.push({
      path,
      ...(line === undefined ? {} : { line }),
      ...(ours === undefined ? {} : { ours }),
      ...(theirs === undefined ? {} : { theirs }),
      ...(kind === undefined ? {} : { detail: kind }),
    })
  }
  return files
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function mapRpcErrorCode(rawCode: unknown): LayerFsErrorCode {
  if (rawCode === 'Conflict') return 'CONFLICT'
  if (rawCode === 'HeadMoved') return 'HEAD_MOVED'
  if (rawCode === 'NotFound' || rawCode === 'NoSuchPath') return 'NOT_FOUND'
  if (rawCode === 'Unauthorized') return 'UNAUTHORIZED'
  if (rawCode === 'InvalidInput') return 'INVALID_INPUT'
  return 'EXEC_FAILED'
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u

function sanitizeBranchToken(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 16)
  return cleaned === '' ? 'b' : cleaned
}

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`
}

/** Build a single POSIX-safe shell command string for `lfs.workspace.exec(ws, command)`. */
export function buildWorkspaceShellCommand(
  command: string | readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: Readonly<Record<RecordKey, string>>
    readonly stdin?: string
  } = {},
): string {
  const prefixes: string[] = []
  if (options.cwd !== undefined) {
    prefixes.push(`cd ${posixSingleQuote(options.cwd)}`)
  }
  if (options.env !== undefined) {
    const exports: string[] = []
    for (const [key, val] of Object.entries(options.env)) {
      if (!VALID_ENV_KEY_RE.test(key)) {
        throw new LayerFsBridgeError('INVALID_INPUT', `Invalid environment variable name "${key}"`)
      }
      exports.push(`${key}=${posixSingleQuote(val)}`)
    }
    if (exports.length > 0) {
      prefixes.push(`export ${exports.join(' ')}`)
    }
  }
  const cmdPart = typeof command === 'string'
    ? command
    : command.map(arg => posixSingleQuote(arg)).join(' ')
  const body = prefixes.length > 0 ? `${prefixes.join(' && ')} && ${cmdPart}` : cmdPart
  if (options.stdin === undefined) return body
  const encoded = Buffer.from(options.stdin, 'utf8').toString('base64')
  return `printf '%s' ${posixSingleQuote(encoded)} | base64 -d | ( ${body} )`
}

type RecordKey = string

const NODE_RPC_COMMAND = buildOneshotRpcCommand()
const PREPARE_HOME_COMMAND = 'install -d -m 0700 "$LAYERFS_HOME" && chmod 0700 "$LAYERFS_HOME" && install -d -m 0755 "$XDG_CACHE_HOME"'

function parseSentinelOutput(stdout: string): ResidentRpcEnvelope {
  const lines = stdout.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith(LAYERFS_RESULT_SENTINEL)) {
      const jsonText = line.slice(LAYERFS_RESULT_SENTINEL.length)
      try {
        const parsed: unknown = JSON.parse(jsonText)
        if (isRecord(parsed) && typeof parsed['ok'] === 'boolean') {
          return parsed as unknown as ResidentRpcEnvelope
        }
      } catch (cause) {
        throw new LayerFsBridgeError('PROTOCOL_ERROR', 'Malformed LayerFS JSON sentinel response', { cause })
      }
    }
  }
  throw new LayerFsBridgeError('PROTOCOL_ERROR', 'Missing LayerFS result sentinel in sandbox stdout')
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function optionalSignal(signal?: AbortSignal): { readonly signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

function normalizeBranchDiffPath(rawPath: string | undefined): string | undefined {
  if (rawPath === undefined) return undefined
  const trimmed = rawPath.trim()
  if (trimmed === '') return undefined
  const segments: string[] = []
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      throw new LayerFsBridgeError(
        'INVALID_INPUT',
        `Invalid LayerFS branchDiff path "${rawPath}": parent directory ("..") segments are not allowed`,
      )
    }
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : `/${segments.join('/')}`
}

function normalizeBranchSummary(raw: unknown, fallbackName = ''): LayerFsBranchSummary {
  const rec = asRecord(raw)
  const name = asString(rec['name'] ?? rec['branch'], fallbackName)
  const isMain = typeof rec['isMain'] === 'boolean' ? rec['isMain'] : name === 'main'
  const dirty = typeof rec['dirty'] === 'boolean' ? rec['dirty'] : undefined
  const savedHead = isRecord(rec['saved_head']) ? rec['saved_head']['id'] : null
  return {
    name,
    head: asNullableString(rec['head'] ?? savedHead),
    base: asNullableString(rec['base']),
    isMain,
    workspace: asNullableString(rec['workspace']),
    ...(dirty === undefined ? {} : { dirty }),
  }
}

function normalizeCommitSummary(raw: unknown): LayerFsCommitSummary {
  const rec = asRecord(raw)
  const inner = isRecord(rec['commit']) ? rec['commit'] : rec
  const id = asString(inner['id'] ?? rec['head'] ?? rec['commit'])
  const message = asNullableString(inner['message'] ?? rec['message'])
  const rawTime = inner['time']
  const createdAt = typeof rawTime === 'number'
    ? new Date(rawTime).toISOString()
    : asNullableString(inner['createdAt'] ?? inner['created_at'])
  const via = asNullableString(inner['via'])
  return {
    id,
    ...(message === null ? {} : { message }),
    ...(createdAt === null ? {} : { createdAt }),
    ...(via === null ? {} : { via }),
  }
}

function normalizeFileStat(raw: unknown): LayerFsFileStat | undefined {
  if (!isRecord(raw)) return undefined
  const rawType = raw['type']
  const type: LayerFsFileStat['type'] = rawType === 'dir' || rawType === 'directory'
    ? 'directory'
    : (rawType === 'file' || rawType === 'symlink' ? rawType : 'other')
  const mtimeNs = String(raw['mtimeNs'] ?? raw['mtime'] ?? '0')
  const ctimeNs = String(raw['ctimeNs'] ?? mtimeNs)
  const mode = typeof raw['mode'] === 'number' ? raw['mode'] : undefined
  const rawIno = raw['ino'] ?? raw['inode']
  return {
    type,
    size: typeof raw['size'] === 'number' ? raw['size'] : 0,
    dev: typeof raw['dev'] === 'number' ? raw['dev'] : 0,
    ino: typeof rawIno === 'number' ? rawIno : 0,
    mtimeNs,
    ctimeNs,
    ...(mode === undefined ? {} : { mode }),
  }
}

function formatBridgeFsVersion(epoch: string, stat: LayerFsFileStat): string {
  return `${epoch}:${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function decodeBase64Optional(raw: unknown): Uint8Array | null {
  if (typeof raw !== 'string') return null
  const buf = Buffer.from(raw, 'base64')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

interface SharedBridgeState {
  residentClient: LayerFsResidentClient | null
  controlTail: Promise<void>
}

/**
 * High-level LayerFS 2.0 client executing inside an isolated cloud sandbox via
 * either a multiplexed `LayerFsResidentClient` or an injected `exec` callback.
 */
export class LayerFsBridge {
  readonly home: string
  readonly cacheDir: string
  readonly sdkPath: string
  readonly storeName: string
  readonly projectName: string
  readonly sandboxName: string
  readonly firstSandboxCreateTimeoutMs: number
  readonly defaultTimeoutMs: number
  private readonly exec: LayerFsExecCallback
  private readonly config: LayerFsBridgeConfig
  private readonly shared: SharedBridgeState
  private readonly boundInstance: SandboxInstance | undefined

  constructor(
    exec: LayerFsExecCallback,
    config: LayerFsBridgeConfig = {},
    internal?: { readonly shared: SharedBridgeState, readonly instance?: SandboxInstance },
  ) {
    this.exec = exec
    this.config = config
    this.home = config.home ?? DEFAULT_LAYERFS_HOME
    this.cacheDir = config.cacheDir ?? DEFAULT_LAYERFS_CACHE_DIR
    this.sdkPath = config.sdkPath ?? DEFAULT_LAYERFS_SDK_PATH
    this.storeName = config.storeName ?? DEFAULT_LAYERFS_STORE_NAME
    this.projectName = config.projectName ?? DEFAULT_LAYERFS_PROJECT_NAME
    this.sandboxName = config.sandboxName ?? DEFAULT_LAYERFS_SANDBOX_NAME
    this.firstSandboxCreateTimeoutMs = Math.max(
      MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
      config.firstSandboxCreateTimeoutMs ?? DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
    )
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_LAYERFS_TIMEOUT_MS
    this.boundInstance = internal?.instance
    this.shared = internal?.shared ?? {
      residentClient: config.startSession === undefined
        ? null
        : new LayerFsResidentClient({
          startSession: config.startSession,
          sdkPath: this.sdkPath,
          env: buildLayerFsEnv(this.home, this.cacheDir),
          ...(config.workerStartupTimeoutMs === undefined ? {} : { startupTimeoutMs: config.workerStartupTimeoutMs }),
          ...(config.workerCloseGraceMs === undefined ? {} : { closeGraceMs: config.workerCloseGraceMs }),
        }),
      controlTail: Promise.resolve(),
    }
  }

  /** Canonical `<store>/<project>` reference used by LayerFS 2.0 SDK calls. */
  get projectRef(): string {
    return `${this.storeName}/${this.projectName}`
  }

  /** Whether a live persistent resident worker session is currently connected. */
  get hasResidentSession(): boolean {
    return this.shared.residentClient?.isConnected === true
  }

  /**
   * Return a view bound to an explicit `SandboxInstance` that shares the exact
   * same resident worker client and control-plane lock (used inside lifecycle
   * hooks such as `onCreated`, `onPrePause`, and `onPostResume`).
   */
  withInstance(instance: SandboxInstance): LayerFsBridge {
    return new LayerFsBridge(this.exec, this.config, {
      shared: this.shared,
      instance,
    })
  }

  /** Cleanly shut down any active resident worker session and its workspace helpers. */
  async closeResidentSession(): Promise<void> {
    if (this.shared.residentClient !== null) {
      await this.shared.residentClient.close()
    }
  }

  /** Idempotently ensure `LAYERFS_HOME` (`0700`), store, project, and `native` sandbox exist. */
  async ensureInitialized(seedDir: string, signal?: AbortSignal): Promise<LayerFsInitResult> {
    if (seedDir.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'seedDir must be a non-empty sandbox directory path')
    }
    signal?.throwIfAborted()
    if (this.shared.residentClient === null) {
      await this.runInScope(signal, async resolvedInstance => {
        const prep = await this.exec({
          command: PREPARE_HOME_COMMAND,
          env: buildLayerFsEnv(this.home, this.cacheDir),
          timeoutMs: this.defaultTimeoutMs,
          ...optionalSignal(signal),
        }, resolvedInstance)
        this.assertExecSucceeded(prep, 'prepare LAYERFS_HOME')
      })
    }

    const raw = await this.invokeRpc(
      'ensureInitialized',
      {
        storeName: this.storeName,
        projectRef: this.projectRef,
        seedDir,
        sandboxName: this.sandboxName,
      },
      { timeoutMs: this.firstSandboxCreateTimeoutMs, ...optionalSignal(signal) },
    )
    const rec = asRecord(raw)
    return {
      storeName: asString(rec['storeName'], this.storeName),
      projectRef: asString(rec['projectRef'], this.projectRef),
      sandboxName: asString(rec['sandboxName'], this.sandboxName),
      machine: 'native',
      initialized: rec['initialized'] !== false,
    }
  }

  /** Delete an unmounted non-main LayerFS branch. */
  async branchDelete(name: string, signal?: AbortSignal): Promise<void> {
    if (name.trim() === '' || name.trim() === 'main') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'Cannot delete empty or main branch')
    }
    await this.invokeRpc('branchDelete', { projectRef: this.projectRef, name: name.trim() }, optionalSignal(signal))
  }

  /** Fork a LayerFS branch from `main` or an explicit source branch. */
  async branchFork(name: string, from?: string, signal?: AbortSignal): Promise<LayerFsBranchSummary> {
    if (name.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'Branch name must be non-empty')
    }
    const raw = await this.invokeRpc(
      'branchFork',
      {
        projectRef: this.projectRef,
        name,
        ...(from === undefined ? {} : { from }),
      },
      optionalSignal(signal),
    )
    return normalizeBranchSummary(raw, name)
  }

  /** List branches, extract `mainHead`, and optionally include each branch's commit history. */
  async branchList(includeCommits: boolean = false, signal?: AbortSignal): Promise<LayerFsBranchListResult> {
    const raw = await this.invokeRpc(
      'branchList',
      { projectRef: this.projectRef, includeCommits },
      optionalSignal(signal),
    )
    const rec = asRecord(raw)
    const rawBranches = Array.isArray(rec['branches'])
      ? rec['branches']
      : (Array.isArray(rec['items']) ? rec['items'] : (Array.isArray(raw) ? raw : []))
    const branches = rawBranches.map(item => normalizeBranchSummary(item))
    const mainHead = branches.find(b => b.isMain || b.name === 'main')?.head ?? null
    if (!includeCommits) return { branches, mainHead }

    const rawCommits = asRecord(rec['commits'])
    const commits: Record<string, readonly LayerFsCommitSummary[]> = {}
    for (const [branchName, list] of Object.entries(rawCommits)) {
      commits[branchName] = Array.isArray(list) ? list.map(entry => normalizeCommitSummary(entry)) : []
    }
    return { branches, mainHead, commits }
  }

  /** Compute a structural diff between two branches, optionally scoped to one path. */
  async branchDiff(from: string, to: string, path?: string, signal?: AbortSignal): Promise<LayerFsDiffResult> {
    const normalizedPath = normalizeBranchDiffPath(path)
    const raw = await this.invokeRpc(
      'branchDiff',
      {
        projectRef: this.projectRef,
        from,
        to,
        ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      },
      optionalSignal(signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const rawFiles = Array.isArray(rec['items'])
      ? rec['items']
      : (Array.isArray(rec['files']) ? rec['files'] : [])
    const files = rawFiles
      .filter((item): item is Record<string, unknown> => {
        if (!isRecord(item) || typeof item['path'] !== 'string' || item['type'] === 'dir') return false
        const rawStatus = asString(item['kind'] ?? item['status'], 'modified').toLowerCase()
        if (
          rawStatus === 'modified'
          && item['content'] === false
          && item['metadata'] === false
          && item['identity'] === true
        ) {
          const beforeType = isRecord(item['before']) ? item['before']['type'] : undefined
          const afterType = isRecord(item['after']) ? item['after']['type'] : undefined
          if (beforeType === afterType) return false
        }
        return true
      })
      .map(item => {
        const rawStatus = asString(item['kind'] ?? item['status'], 'modified').toLowerCase()
        const status = rawStatus === 'added'
          ? 'added'
          : (rawStatus === 'removed' || rawStatus === 'deleted' ? 'deleted' : 'modified')
        return {
          path: item['path'] as string,
          status,
        }
      })
    const patch = asString(rec['patch'] ?? raw)
    return {
      from,
      to,
      ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      files,
      patch,
    }
  }

  /** Merge `source` and `target`, returning structured conflict details instead of throwing on `Conflict`. */
  async branchMerge(
    source: string,
    target: string,
    optionsOrSignal?: LayerFsBranchMergeOptions | AbortSignal,
  ): Promise<LayerFsMergeOutcome> {
    const isSignal = optionsOrSignal instanceof AbortSignal
    const signal = isSignal ? optionsOrSignal : optionsOrSignal?.signal
    const rawInto = isSignal ? undefined : optionsOrSignal?.into?.trim()
    const requestedInto = rawInto !== undefined && rawInto !== '' ? rawInto : undefined
    const intoWorkspaceKey = isSignal ? undefined : optionsOrSignal?.intoWorkspaceKey
    const into = requestedInto !== undefined
      ? requestedInto
      : `merge-${sanitizeBranchToken(source)}-${sanitizeBranchToken(target)}-${Date.now().toString(36)}`
    const envelope = await this.invokeRpcRaw(
      'branchMerge',
      {
        projectRef: this.projectRef,
        sandboxName: this.sandboxName,
        into,
        source,
        target,
        ...(intoWorkspaceKey === undefined ? {} : { intoWorkspaceKey }),
      },
      optionalSignal(signal),
    )
    if (!envelope.ok) {
      const err = asRecord(envelope.error)
      const code = err['code']
      const message = asString(err['message'], 'LayerFS branch merge failed')
      if (code === 'Conflict') {
        return {
          status: 'conflict',
          files: parseLayerFsConflict(err),
          message,
        }
      }
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: err['detail'] })
    }
    const rec = asRecord(envelope.result)
    const mergedBranch = asString(rec['branch'], into)
    const commitId = asNullableString(rec['head'] ?? rec['commitId'] ?? rec['commit'])
    const summary = asString(rec['summary'], `Merged ${source} + ${target} into ${mergedBranch}`)
    const hasMainHead = 'mainHead' in rec
    return {
      status: 'merged',
      commitId,
      summary,
      branch: mergedBranch,
      ...(hasMainHead ? { mainHead: asNullableString(rec['mainHead']) } : {}),
    }
  }

  /** Publish a branch to `main` with optional CAS expectations, returning `head_moved` on `HeadMoved`. */
  async branchPublish(
    branch: string,
    expectedBase?: string,
    expectedHead?: string,
    signal?: AbortSignal,
  ): Promise<LayerFsPublishOutcome> {
    const envelope = await this.invokeRpcRaw(
      'branchPublish',
      {
        projectRef: this.projectRef,
        branch,
        ...(expectedBase === undefined ? {} : { expectedBase }),
        ...(expectedHead === undefined ? {} : { expectedHead }),
      },
      optionalSignal(signal),
    )
    if (!envelope.ok) {
      const err = asRecord(envelope.error)
      const code = err['code']
      const message = asString(err['message'], 'LayerFS branch publish failed')
      if (code === 'HeadMoved') {
        const detailRec = asRecord(err['detail'])
        const hasMainHead = 'mainHead' in detailRec
        return {
          status: 'head_moved',
          message,
          ...(hasMainHead ? { mainHead: asNullableString(detailRec['mainHead']) } : {}),
        }
      }
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: err['detail'] })
    }
    const rec = asRecord(envelope.result)
    const pubLayer = asRecord(rec['published_layer'])
    const pubSource = asRecord(rec['source'])
    const hasMainHead = 'mainHead' in rec
    return {
      status: 'published',
      layer: asNullableString(pubLayer['id'] ?? rec['layer']),
      commitId: asNullableString(pubSource['commit'] ?? pubLayer['source_commit'] ?? rec['commitId'] ?? rec['commit']),
      ...(hasMainHead ? { mainHead: asNullableString(rec['mainHead']) } : {}),
    }
  }

  /** Rewind a branch head to an earlier commit id (forks a clean rewound branch on SDKs without `branch.rewind`). */
  async branchRewind(branch: string, toCommit: string, signal?: AbortSignal): Promise<LayerFsRewindResult> {
    if (branch.trim() === '' || toCommit.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'branch and toCommit must be non-empty')
    }
    const rewoundBranch = `${sanitizeBranchToken(branch)}-rewind-${sanitizeBranchToken(toCommit.slice(0, 8))}`
    const raw = await this.invokeRpc(
      'branchRewind',
      { projectRef: this.projectRef, branch, toCommit, rewoundBranch },
      optionalSignal(signal),
    )
    const rec = asRecord(raw)
    return {
      branch: asString(rec['branch'], branch),
      commitId: asString(rec['head'] ?? rec['commitId'] ?? rec['commit'], toCommit),
    }
  }

  /** Mount a branch into a named workspace inside the sandbox's private mount namespace. */
  async workspaceMount(branch: string, workspaceName: string, signal?: AbortSignal): Promise<LayerFsWorkspaceMount> {
    const expectedKey = formatWorkspaceKey(this.sandboxName, workspaceName)
    const raw = await this.invokeRpc(
      'workspaceMount',
      { sandboxName: this.sandboxName, branch, workspaceName },
      optionalSignal(signal),
    )
    const rec = asRecord(raw)
    const rawWs = asString(rec['ws'])
    const workspaceKey = rawWs.includes(':') ? rawWs : expectedKey
    const mountPath = asString(rec['path'] ?? rec['mountPath'])
    return {
      workspaceKey,
      sandboxName: this.sandboxName,
      workspaceName,
      branch,
      mountPath,
    }
  }

  /** Unmount a mounted `<sandbox>:<name>` workspace (stopping any active `ws-helper` first). */
  async workspaceUnmount(workspaceKey: string, signal?: AbortSignal): Promise<void> {
    assertWorkspaceKey(workspaceKey)
    await this.invokeRpc('workspaceUnmount', { workspaceKey }, optionalSignal(signal))
  }

  /** Commit workspace changes in `<sandbox>:<name>` to its LayerFS branch. */
  async workspaceCommit(
    workspaceKey: string,
    message?: string,
    signal?: AbortSignal,
  ): Promise<LayerFsCommitSummary | null> {
    assertWorkspaceKey(workspaceKey)
    const raw = await this.invokeRpc(
      'workspaceCommit',
      { workspaceKey, ...(message === undefined ? {} : { message }) },
      optionalSignal(signal),
    )
    if (raw === null || raw === undefined) return null
    const summary = normalizeCommitSummary(raw)
    return summary.id === '' ? null : summary
  }

  /** Execute a command inside the private mount/pid namespace of `<sandbox>:<name>`. */
  async workspaceExec(
    workspaceKey: string,
    command: string | readonly string[],
    options: LayerFsWorkspaceExecOptions = {},
  ): Promise<SandboxExecResult> {
    assertWorkspaceKey(workspaceKey)
    if (options.env !== undefined) {
      assertNoSecretFields(options.env, 'workspaceExec env')
    }
    const shellCommand = buildWorkspaceShellCommand(command, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    })

    const timeoutMs = options.timeoutMs ?? DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS
    if (this.shared.residentClient !== null) {
      const residentClient = this.shared.residentClient
      let streamedOut = ''
      let streamedErr = ''
      const execSpec: Record<string, unknown> = {
        ...(typeof command === 'string' ? { command } : { argv: [...command] }),
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.stdin === undefined ? {} : { stdinBase64: Buffer.from(options.stdin, 'utf8').toString('base64') }),
        timeoutMs,
      }
      let fallbackToOneshot = false
      const res = await this.runInScope(options.signal, async resolvedInstance => {
        try {
          return await residentClient.request(
            'workspaceExec',
            { workspaceKey, shellCommand, execSpec },
            {
              timeoutMs,
              ...(options.signal === undefined ? {} : { signal: options.signal }),
              ...(resolvedInstance === undefined ? {} : { instance: resolvedInstance }),
              onStdout: chunk => {
                streamedOut += chunk
                options.onStdout?.(chunk)
              },
              onStderr: chunk => {
                streamedErr += chunk
                options.onStderr?.(chunk)
              },
            },
          )
        } catch (err) {
          if ((err as { readonly code?: unknown })?.code === 'SANDBOX_UNSUPPORTED') {
            this.shared.residentClient = null
            fallbackToOneshot = true
            return { aborted: false }
          }
          throw err
        }
      })
      if (!fallbackToOneshot) {
        if (res.aborted) {
          return { exitCode: null, stdout: streamedOut, stderr: streamedErr, timedOut: false, aborted: true }
        }
        if (res.timedOut) {
          return { exitCode: null, stdout: streamedOut, stderr: streamedErr, timedOut: true, aborted: false }
        }
        const envelope = res.envelope!
        if (!envelope.ok) {
          const err = asRecord(envelope.error)
          const message = asString(err['message'], 'LayerFS workspaceExec failed')
          throw new LayerFsBridgeError(mapRpcErrorCode(err['code']), message, { detail: err['detail'] })
        }
        const rec = asRecord(envelope.result)
        const rawExit = rec['exit_code'] ?? rec['exitCode']
        const timedOut = rec['timedOut'] === true
        const aborted = rec['aborted'] === true
        const exitCode = (timedOut || aborted) ? null : (typeof rawExit === 'number' ? rawExit : 0)
        const stdout = asString(rec['stdout'], streamedOut)
        const stderr = asString(rec['stderr'], streamedErr)
        if (streamedOut === '' && stdout !== '') options.onStdout?.(stdout)
        if (streamedErr === '' && stderr !== '') options.onStderr?.(stderr)
        return { exitCode, stdout, stderr, timedOut, aborted }
      }
    }

    const raw = await this.invokeRpc(
      'workspaceExec',
      {
        workspaceKey,
        shellCommand,
      },
      {
        timeoutMs,
        ...optionalSignal(options.signal),
      },
    )
    const rec = isRecord(raw) ? raw : {}
    const rawExit = rec['exit_code'] ?? rec['exitCode']
    const exitCode = typeof rawExit === 'number' ? rawExit : 0
    const stdout = asString(rec['stdout'])
    const stderr = asString(rec['stderr'])
    if (stdout !== '') options.onStdout?.(stdout)
    if (stderr !== '') options.onStderr?.(stderr)
    return {
      exitCode,
      stdout,
      stderr,
      timedOut: rec['timedOut'] === true,
      aborted: rec['aborted'] === true,
    }
  }

  /** Read a file from a LayerFS branch (`lfs.file.read` with binary fallback) or mounted workspace namespace. */
  async fileRead(
    scope: LayerFsFileScope,
    filePath: string,
    options: LayerFsFileReadOptions = {},
  ): Promise<LayerFsFileReadResult> {
    const encoding = options.encoding ?? 'utf8'
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'read',
            filePath,
            encoding,
            ...(options.offset === undefined ? {} : { offset: options.offset }),
            ...(options.length === undefined ? {} : { length: options.length }),
            ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
            ...(options.followSymlinks === undefined ? {} : { followSymlinks: options.followSymlinks }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = isRecord(raw) ? raw : {}
      const content = asString(rec['content'])
      const stat = normalizeFileStat(rec['stat'])
      const size = typeof rec['size'] === 'number' ? rec['size'] : Buffer.byteLength(content, encoding)
      return { content, encoding, size, ...(stat === undefined ? {} : { stat }) }
    }

    const raw = await this.invokeRpc(
      'fileRead',
      {
        projectRef: this.projectRef,
        sandboxName: this.sandboxName,
        branch: scope.branch,
        filePath,
        ...(options.followSymlinks === undefined ? {} : { followSymlinks: options.followSymlinks }),
        ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
        ...(options.offset === undefined ? {} : { offset: options.offset }),
        ...(options.length === undefined ? {} : { length: options.length }),
      },
      optionalSignal(options.signal),
    )
    let rawBuf: Buffer
    let stat: LayerFsFileStat | undefined
    if (isRecord(raw)) {
      stat = normalizeFileStat(raw['stat']) ?? (typeof raw['mode'] === 'number'
        ? normalizeFileStat({ type: 'file', size: raw['size'], mode: raw['mode'] })
        : undefined)
      if (raw['encoding'] === 'base64' && typeof (raw['content'] ?? raw['data']) === 'string') {
        rawBuf = Buffer.from(asString(raw['content'] ?? raw['data']), 'base64')
      } else if (raw['type'] === 'Buffer' && Array.isArray(raw['data'])) {
        rawBuf = Buffer.from(raw['data'] as number[])
      } else if (Array.isArray(raw['bytes'])) {
        rawBuf = Buffer.from(raw['bytes'] as number[])
      } else {
        rawBuf = Buffer.from(asString(raw['text'] ?? raw['content']), 'utf8')
      }
    } else {
      rawBuf = Buffer.from(asString(raw), 'utf8')
    }
    if (options.maxBytes !== undefined && rawBuf.byteLength > options.maxBytes) {
      throw new LayerFsBridgeError('EXEC_FAILED', `FS_TOO_LARGE: ${filePath} exceeds ${String(options.maxBytes)} bytes`)
    }
    const alreadySliced = isRecord(raw) && raw['encoding'] === 'base64' && typeof raw['size'] === 'number' && rawBuf.byteLength !== raw['size']
    const start = alreadySliced ? 0 : (options.offset ?? 0)
    const end = alreadySliced ? undefined : (options.length === undefined ? undefined : start + options.length)
    const slice = rawBuf.subarray(start, end)
    const totalSize = isRecord(raw) && typeof raw['size'] === 'number' ? raw['size'] : rawBuf.byteLength
    return {
      content: slice.toString(encoding),
      encoding,
      size: totalSize,
      ...(stat === undefined ? {} : { stat }),
    }
  }

  /** Atomically write a file in a LayerFS branch (`lfs.file.write`) or workspace namespace. */
  async fileWrite(
    scope: LayerFsFileScope,
    filePath: string,
    content: string,
    options: LayerFsFileWriteOptions = {},
  ): Promise<LayerFsFileWriteResult> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'write',
            filePath,
            content,
            encoding: options.encoding ?? 'utf8',
            ...(options.createOnly === undefined ? {} : { createOnly: options.createOnly }),
            ...(options.mode === undefined ? {} : { mode: options.mode }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = asRecord(raw)
      const stat = normalizeFileStat(rec['stat'])
      return stat === undefined ? {} : { stat }
    }

    const raw = await this.invokeRpc(
      'fileWrite',
      {
        projectRef: this.projectRef,
        sandboxName: this.sandboxName,
        branch: scope.branch,
        filePath,
        content,
        ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
        ...(options.createOnly === undefined ? {} : { createOnly: options.createOnly }),
        ...(options.mode === undefined ? {} : { mode: options.mode }),
      },
      optionalSignal(options.signal),
    )
    const rec = asRecord(raw)
    const stat = normalizeFileStat(rec['stat'])
    const innerCommit = isRecord(rec['commit']) ? rec['commit']['id'] : rec['commit']
    return {
      ...(stat === undefined ? {} : { stat }),
      commitId: asNullableString(innerCommit ?? rec['head'] ?? rec['commitId']),
    }
  }

  /** Compound 1-RPC optimistic-guarded file write returning pre-write basis bytes and post-write stat. */
  async fileWriteAtomic(
    scope: LayerFsFileScope,
    filePath: string,
    content: string,
    options: LayerFsAtomicWriteOptions = {},
  ): Promise<LayerFsAtomicWriteResult> {
    const epoch = options.sandboxEpoch ?? 'v1'
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'writeAtomic',
            filePath,
            content,
            encoding: options.encoding ?? 'utf8',
            sandboxEpoch: epoch,
            readBefore: options.readBefore !== false,
            ...(options.diffBasisMaxBytes === undefined ? {} : { diffBasisMaxBytes: options.diffBasisMaxBytes }),
            ...(options.mode === undefined ? {} : { mode: options.mode }),
            ...(options.expected === undefined
              ? {}
              : options.expected.kind === 'createIfAbsent'
                ? { expectedKind: 'createIfAbsent' }
                : { expectedKind: 'replaceIfVersion', expectedVersion: String(options.expected.version) }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = asRecord(raw)
      const stat = normalizeFileStat(rec['stat'])
      return {
        existed: rec['existed'] === true,
        beforeBytes: decodeBase64Optional(rec['beforeBase64']),
        ...(stat === undefined ? {} : { stat }),
      }
    }

    const stBefore = await this.fileStat(scope, filePath, optionalSignal(options.signal))
    if (options.expected?.kind === 'createIfAbsent' && stBefore !== undefined) {
      throw new LayerFsBridgeError('EXEC_FAILED', 'FS_NOT_OBSERVED')
    }
    if (options.expected?.kind === 'replaceIfVersion') {
      if (stBefore === undefined || formatBridgeFsVersion(epoch, stBefore) !== String(options.expected.version)) {
        throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION')
      }
    }
    if (stBefore !== undefined && stBefore.type !== 'file') {
      throw new LayerFsBridgeError('EXEC_FAILED', 'EISDIR')
    }
    let beforeBytes: Uint8Array | null = null
    const maxBasis = options.diffBasisMaxBytes ?? 10 * 1024 * 1024
    if (stBefore !== undefined && options.readBefore !== false && stBefore.size < maxBasis) {
      const readRes = await this.fileRead(scope, filePath, { encoding: 'base64', ...optionalSignal(options.signal) })
      beforeBytes = decodeBase64Optional(readRes.content)
    }
    const written = await this.fileWrite(scope, filePath, content, {
      ...(options.encoding === undefined ? {} : { encoding: options.encoding }),
      ...(options.mode === undefined ? {} : { mode: options.mode }),
      ...optionalSignal(options.signal),
    })
    return {
      existed: stBefore !== undefined,
      beforeBytes,
      ...(written.stat === undefined ? {} : { stat: written.stat }),
      ...(written.commitId === undefined ? {} : { commitId: written.commitId }),
    }
  }

  /** Perform a literal search/replace edit in a LayerFS branch or workspace namespace. */
  async fileEdit(
    scope: LayerFsFileScope,
    filePath: string,
    oldString: string,
    newString: string,
    options: LayerFsFileEditOptions = {},
  ): Promise<LayerFsFileEditResult> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'edit',
            filePath,
            oldString,
            newString,
            replaceAll: options.replaceAll === true,
          },
        },
        optionalSignal(options.signal),
      )
      const rec = asRecord(raw)
      const stat = normalizeFileStat(rec['stat'])
      return {
        replacements: typeof rec['replacements'] === 'number' ? rec['replacements'] : 1,
        ...(stat === undefined ? {} : { stat }),
      }
    }

    const raw = await this.invokeRpc(
      'fileEdit',
      {
        projectRef: this.projectRef,
        branch: scope.branch,
        filePath,
        oldString,
        newString,
        replaceAll: options.replaceAll === true,
      },
      optionalSignal(options.signal),
    )
    const rec = asRecord(raw)
    const innerCommit = isRecord(rec['commit']) ? rec['commit']['id'] : rec['commit']
    return {
      replacements: typeof rec['replacements'] === 'number' ? rec['replacements'] : 1,
      commitId: asNullableString(innerCommit ?? rec['head'] ?? rec['commitId']),
    }
  }

  /** Compound 1-RPC optimistic-guarded CRLF-preserving text edit in a workspace or branch. */
  async fileEditAtomic(
    scope: LayerFsFileScope,
    filePath: string,
    edit: { readonly oldString: string, readonly newString: string, readonly replaceAll?: boolean },
    options: LayerFsAtomicEditOptions = {},
  ): Promise<LayerFsAtomicEditResult> {
    const epoch = options.sandboxEpoch ?? 'v1'
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'editAtomic',
            filePath,
            oldString: edit.oldString,
            newString: edit.newString,
            replaceAll: edit.replaceAll === true,
            sandboxEpoch: epoch,
            ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = asRecord(raw)
      const stat = normalizeFileStat(rec['stat'])
      return {
        replacements: typeof rec['replacements'] === 'number' ? rec['replacements'] : 1,
        before: asString(rec['before']),
        after: asString(rec['after']),
        ...(stat === undefined ? {} : { stat }),
      }
    }

    const stBefore = await this.fileStat(scope, filePath, optionalSignal(options.signal))
    if (stBefore === undefined) {
      throw new LayerFsBridgeError(
        options.expectedVersion !== undefined ? 'EXEC_FAILED' : 'NOT_FOUND',
        options.expectedVersion !== undefined ? 'FS_STALE_VERSION' : 'ENOENT',
      )
    }
    if (stBefore.type !== 'file') {
      throw new LayerFsBridgeError('EXEC_FAILED', 'EISDIR')
    }
    if (options.expectedVersion !== undefined && formatBridgeFsVersion(epoch, stBefore) !== options.expectedVersion) {
      throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION')
    }
    const readRes = await this.fileRead(scope, filePath, { encoding: 'base64', ...optionalSignal(options.signal) })
    const rawBuf = Buffer.from(readRes.content, 'base64')
    if (rawBuf.includes(0)) {
      throw new LayerFsBridgeError('EXEC_FAILED', 'FS_NOT_TEXT')
    }
    let rawText: string
    try {
      rawText = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf)
    } catch {
      throw new LayerFsBridgeError('EXEC_FAILED', 'FS_NOT_TEXT')
    }
    const hasCrlf = rawText.includes('\r\n')
    const beforeLf = hasCrlf ? rawText.replace(/\r\n/gu, '\n') : rawText
    const oldLf = edit.oldString.replace(/\r\n/gu, '\n')
    const newLf = edit.newString.replace(/\r\n/gu, '\n')
    if (oldLf === '') throw new LayerFsBridgeError('EXEC_FAILED', 'FS_EDIT_NOT_FOUND')
    const parts = beforeLf.split(oldLf)
    const count = parts.length - 1
    if (count === 0) throw new LayerFsBridgeError('EXEC_FAILED', 'FS_EDIT_NOT_FOUND')
    if (!edit.replaceAll && count > 1) throw new LayerFsBridgeError('EXEC_FAILED', 'FS_AMBIGUOUS_EDIT')
    const afterLf = edit.replaceAll ? parts.join(newLf) : beforeLf.replace(oldLf, newLf)
    const stored = hasCrlf ? afterLf.replace(/\n/gu, '\r\n') : afterLf
    const written = await this.fileWrite(scope, filePath, stored, optionalSignal(options.signal))
    return {
      replacements: edit.replaceAll ? count : 1,
      before: beforeLf,
      after: afterLf,
      ...(written.stat === undefined ? {} : { stat: written.stat }),
      ...(written.commitId === undefined ? {} : { commitId: written.commitId }),
    }
  }

  /** Inspect metadata for a file or directory, returning `undefined` when absent. */
  async fileStat(
    scope: LayerFsFileScope,
    filePath: string,
    options: { readonly followSymlinks?: boolean, readonly signal?: AbortSignal } = {},
  ): Promise<LayerFsFileStat | undefined> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'stat',
            filePath,
            followSymlinks: options.followSymlinks !== false,
          },
        },
        optionalSignal(options.signal),
      )
      return normalizeFileStat(raw)
    }

    const envelope = await this.invokeRpcRaw(
      'fileStat',
      { projectRef: this.projectRef, branch: scope.branch, filePath },
      optionalSignal(options.signal),
    )
    if (!envelope.ok) {
      const code = envelope.error?.['code']
      if (code === 'NotFound' || code === 'NoSuchPath') return undefined
      const message = asString(envelope.error?.['message'], 'LayerFS fileStat failed')
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: envelope.error?.['detail'] })
    }
    return normalizeFileStat(envelope.result)
  }

  /** List direct directory entries in deterministic name order. */
  async fileList(
    scope: LayerFsFileScope,
    dirPath: string,
    signal?: AbortSignal,
  ): Promise<readonly LayerFsDirEntry[]> {
    const raw = 'workspaceKey' in scope
      ? await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: assertWorkspaceKey(scope.workspaceKey), opPayload: { op: 'list', filePath: dirPath } },
        optionalSignal(signal),
      )
      : await this.invokeRpc(
        'fileList',
        { projectRef: this.projectRef, branch: scope.branch, filePath: dirPath },
        optionalSignal(signal),
      )

    const items = Array.isArray(raw)
      ? raw
      : (isRecord(raw) && Array.isArray(raw['items']) ? raw['items'] : [])
    return items
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item['name'] === 'string')
      .map(item => {
        const rawType = item['type']
        const type: LayerFsDirEntry['type'] = rawType === 'dir' || rawType === 'directory'
          ? 'directory'
          : (rawType === 'file' ? 'file' : 'other')
        return {
          name: item['name'] as string,
          type,
          ...(typeof item['size'] === 'number' ? { size: item['size'] } : {}),
          ...(typeof item['version'] === 'string' ? { version: item['version'] } : {}),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Delete a file from a LayerFS branch or workspace namespace. */
  async fileDelete(scope: LayerFsFileScope, filePath: string, signal?: AbortSignal): Promise<void> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: scope.workspaceKey, opPayload: { op: 'delete', filePath } },
        optionalSignal(signal),
      )
      return
    }
    await this.invokeRpc(
      'fileDelete',
      { projectRef: this.projectRef, branch: scope.branch, filePath },
      optionalSignal(signal),
    )
  }

  /** Compound 1-RPC optimistic-guarded file deletion returning pre-delete basis bytes. */
  async fileDeleteAtomic(
    scope: LayerFsFileScope,
    filePath: string,
    options: LayerFsAtomicDeleteOptions = {},
  ): Promise<LayerFsAtomicDeleteResult> {
    const epoch = options.sandboxEpoch ?? 'v1'
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'deleteAtomic',
            filePath,
            sandboxEpoch: epoch,
            ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
            ...(options.diffBasisMaxBytes === undefined ? {} : { diffBasisMaxBytes: options.diffBasisMaxBytes }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = asRecord(raw)
      return { beforeBytes: decodeBase64Optional(rec['beforeBase64']) }
    }

    const stBefore = await this.fileStat(scope, filePath, optionalSignal(options.signal))
    if (stBefore === undefined) {
      throw new LayerFsBridgeError(
        options.expectedVersion !== undefined ? 'EXEC_FAILED' : 'NOT_FOUND',
        options.expectedVersion !== undefined ? 'FS_STALE_VERSION' : 'ENOENT',
      )
    }
    if (stBefore.type !== 'file') {
      throw new LayerFsBridgeError('EXEC_FAILED', 'EISDIR')
    }
    if (options.expectedVersion !== undefined && formatBridgeFsVersion(epoch, stBefore) !== options.expectedVersion) {
      throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION')
    }
    let beforeBytes: Uint8Array | null = null
    const maxBasis = options.diffBasisMaxBytes ?? 10 * 1024 * 1024
    if (stBefore.size < maxBasis) {
      const readRes = await this.fileRead(scope, filePath, { encoding: 'base64', ...optionalSignal(options.signal) })
      beforeBytes = decodeBase64Optional(readRes.content)
    }
    await this.fileDelete(scope, filePath, options.signal)
    return { beforeBytes }
  }

  /** Move or rename a file in a LayerFS branch or workspace namespace. */
  async fileMove(
    scope: LayerFsFileScope,
    fromPath: string,
    toPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: scope.workspaceKey, opPayload: { op: 'move', fromPath, toPath } },
        optionalSignal(signal),
      )
      return
    }
    await this.invokeRpc(
      'fileMove',
      { projectRef: this.projectRef, branch: scope.branch, fromPath, toPath },
      optionalSignal(signal),
    )
  }

  /** Read multiple relative file paths from any branch (including immutable `main`) binary-safely in one RPC. */
  async fileReadBatch(
    branch: string,
    relPaths: readonly string[],
    options: { readonly allowMissing?: boolean, readonly maxFileBytes?: number, readonly signal?: AbortSignal } = {},
  ): Promise<LayerFsBatchReadResult> {
    if (relPaths.length === 0) {
      return { files: new Map(), oversized: new Map(), symlinks: [] }
    }
    const raw = await this.invokeRpc(
      'fileReadBatch',
      {
        projectRef: this.projectRef,
        sandboxName: this.sandboxName,
        branch,
        paths: [...relPaths],
        allowMissing: options.allowMissing === true,
        ...(options.maxFileBytes === undefined ? {} : { maxFileBytes: options.maxFileBytes }),
      },
      optionalSignal(options.signal),
    )
    const rec = asRecord(raw)
    const files = new Map<string, { readonly content: Uint8Array, readonly mode?: number }>()
    const rawFiles = asRecord(rec['files'])
    for (const [rel, item] of Object.entries(rawFiles)) {
      if (!isRecord(item) || typeof item['content'] !== 'string') continue
      const buf = Buffer.from(item['content'], 'base64')
      const mode = typeof item['mode'] === 'number' ? item['mode'] : undefined
      files.set(rel, {
        content: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        ...(mode === undefined ? {} : { mode }),
      })
    }
    const oversized = new Map<string, number>()
    const rawOversized = asRecord(rec['oversized'])
    for (const [rel, sz] of Object.entries(rawOversized)) {
      if (typeof sz === 'number' && Number.isFinite(sz)) {
        oversized.set(rel, sz)
      }
    }
    const symlinks = Array.isArray(rec['symlinks'])
      ? rec['symlinks'].filter((v): v is string => typeof v === 'string')
      : []
    return { files, oversized, symlinks }
  }

  /** Compute SHA-256 hashes for multiple relative file paths on any branch binary-safely in one RPC. */
  async fileHashBatch(
    branch: string,
    relPaths: readonly string[],
    options: { readonly countSubdir?: string, readonly signal?: AbortSignal } = {},
  ): Promise<LayerFsBatchHashResult> {
    if (relPaths.length === 0 && options.countSubdir === undefined) {
      return { hashes: new Map(), symlinks: [] }
    }
    const raw = await this.invokeRpc(
      'fileHashBatch',
      {
        projectRef: this.projectRef,
        sandboxName: this.sandboxName,
        branch,
        paths: [...relPaths],
        ...(options.countSubdir === undefined ? {} : { countSubdir: options.countSubdir }),
      },
      optionalSignal(options.signal),
    )
    const rec = asRecord(raw)
    const hashes = new Map<string, string | null>()
    const rawHashes = asRecord(rec['hashes'])
    for (const [rel, h] of Object.entries(rawHashes)) {
      hashes.set(rel, typeof h === 'string' ? h : null)
    }
    const symlinks = Array.isArray(rec['symlinks'])
      ? rec['symlinks'].filter((v): v is string => typeof v === 'string')
      : []
    const rootFileCount = typeof rec['rootFileCount'] === 'number' ? rec['rootFileCount'] : undefined
    return {
      hashes,
      symlinks,
      ...(rootFileCount === undefined ? {} : { rootFileCount }),
    }
  }

  private withHostControlLock<T>(action: string, fn: () => Promise<T>): Promise<T> {
    if (action === 'workspaceExec' || action === 'workspaceFileOp') {
      return fn()
    }
    const run = this.shared.controlTail.then(fn, fn)
    this.shared.controlTail = run.then(() => undefined, () => undefined)
    return run
  }

  private async invokeRpc(
    action: string,
    params: Record<string, unknown>,
    options: { readonly timeoutMs?: number, readonly signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const envelope = await this.invokeRpcRaw(action, params, options)
    if (!envelope.ok) {
      const err = envelope.error ?? {}
      const message = asString(err['message'], `LayerFS ${action} failed`)
      throw new LayerFsBridgeError(mapRpcErrorCode(err['code']), message, { detail: err['detail'] })
    }
    return envelope.result
  }

  private runInScope<T>(
    signal: AbortSignal | undefined,
    fn: (instance: SandboxInstance | undefined) => Promise<T>,
  ): Promise<T> {
    if (this.boundInstance !== undefined || this.config.withRpcScope === undefined) {
      return fn(this.boundInstance)
    }
    return this.config.withRpcScope(signal, instance => fn(instance))
  }

  private invokeRpcRaw(
    action: string,
    params: Record<string, unknown>,
    options: { readonly timeoutMs?: number, readonly signal?: AbortSignal } = {},
  ): Promise<ResidentRpcEnvelope> {
    if (options.signal?.aborted) {
      return Promise.reject(
        new LayerFsBridgeError('ABORTED', `LayerFS ${action} aborted before dispatch`, { cause: options.signal.reason }),
      )
    }
    assertNoSecretFields(params, `LayerFS ${action}`)

    return this.withHostControlLock(action, () => this.runInScope(options.signal, async resolvedInstance => {
      if (options.signal?.aborted) {
        throw new LayerFsBridgeError('ABORTED', `LayerFS ${action} aborted before dispatch`, { cause: options.signal.reason })
      }

      if (this.shared.residentClient !== null) {
        try {
          const res = await this.shared.residentClient.request(action, params, {
            timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
            ...(resolvedInstance === undefined ? {} : { instance: resolvedInstance }),
          })
          if (res.aborted) {
            throw new LayerFsBridgeError('ABORTED', `LayerFS ${action} was aborted`)
          }
          if (res.timedOut) {
            throw new LayerFsBridgeError('TIMEOUT', `LayerFS ${action} timed out`)
          }
          return res.envelope!
        } catch (err) {
          if ((err as { readonly code?: unknown })?.code === 'SANDBOX_UNSUPPORTED') {
            this.shared.residentClient = null
            if (action === 'ensureInitialized') {
              const prep = await this.exec({
                command: PREPARE_HOME_COMMAND,
                env: buildLayerFsEnv(this.home, this.cacheDir),
                timeoutMs: this.defaultTimeoutMs,
                ...optionalSignal(options.signal),
              }, resolvedInstance)
              this.assertExecSucceeded(prep, 'prepare LAYERFS_HOME')
            }
          } else {
            if (err instanceof LayerFsBridgeError) throw err
            const msg = err instanceof Error ? err.message : String(err)
            throw new LayerFsBridgeError('EXEC_FAILED', `LayerFS ${action} failed: ${msg}`, { cause: err })
          }
        }
      }

      const stdin = JSON.stringify({
        sdkPath: this.sdkPath,
        action,
        params,
      })
      const execResult = await this.exec({
        command: NODE_RPC_COMMAND,
        env: buildLayerFsEnv(this.home, this.cacheDir),
        stdin,
        timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
        ...optionalSignal(options.signal),
      }, resolvedInstance)
      this.assertExecSucceeded(execResult, `LayerFS ${action}`)
      return parseSentinelOutput(execResult.stdout)
    }))
  }

  private assertExecSucceeded(result: SandboxExecResult, operation: string): void {
    if (result.aborted) {
      throw new LayerFsBridgeError('ABORTED', `${operation} was aborted`)
    }
    if (result.timedOut) {
      throw new LayerFsBridgeError('TIMEOUT', `${operation} timed out`)
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${String(result.exitCode)}`
      throw new LayerFsBridgeError('EXEC_FAILED', `${operation} failed: ${detail}`)
    }
  }
}
