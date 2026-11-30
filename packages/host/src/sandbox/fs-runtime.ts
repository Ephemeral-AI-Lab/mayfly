/**
 * Transparent cloud-sandbox execution-world services (`FileSystem` and
 * `SubprocessRuntime`), bidirectional `WorkspacePathMapper`, compound-RPC
 * LayerFS-backed optimistic-locking filesystem with `dsh-fs-patch` support,
 * ripgrep path rewriting, and Host-plane routing proxies (including read-only
 * Host skill directory passthrough).
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/fs-runtime
 */

import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import {
  FileSystem,
  FsError,
  FsTargetKey,
  FsVersion,
  fsErrorFromErrno,
  type FsDeleteOutcome,
  type FsDirEntry,
  type FsEditOutcome,
  type FsEditRequest,
  type FsErrorCode,
  type FsInfo,
  type FsMoveOutcome,
  type FsPathInfo,
  type FsTarget,
  type FsWriteIntent,
  type FsWriteOutcome,
} from '@deepseek-ai/dsh-fs'
import { applyHunks, type PatchHunk } from '@deepseek-ai/dsh-fs-patch'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import {
  SENSITIVE_ENV_PATTERN,
  SubprocessError,
  SubprocessExecutableNotFoundError,
  SubprocessRuntime,
  type SubprocessCollect,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessOutputRead,
  type SubprocessOutputReader,
  type SubprocessSpawnSpec,
  type SubprocessTerminalEnvironment,
  type SubprocessTerminalHandle,
  type SubprocessTerminalSpawnSpec,
} from '@deepseek-ai/dsh-subprocess'
import type { SandboxAgentBinding } from './contracts.ts'
import {
  LayerFsBridgeError,
  type LayerFsBridge,
  type LayerFsFileScope,
  type LayerFsFileStat,
} from './layerfs-bridge.ts'

const DEFAULT_DIFF_BASIS_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_STREAM_CHUNK_BYTES = 1024 * 1024
const MAX_TIMER_DELAY_MS = 2_147_483_647
const HOST_RG_PATTERN = /(?:^|[\\/])@vscode[\\/]ripgrep(?:-[^\\/]+)?[\\/].*rg(?:\.exe)?$/iu
const HOST_LOCAL_ENV_PATTERN = /^DSH_(?:HOME|INSTALL_DIR|NODE_EXECUTABLE|PROFILE_DIR|BIN)$/iu

/** Per-session sandbox execution-world runtime resolved by routing proxies. */
export interface SandboxSessionRuntime {
  readonly binding: SandboxAgentBinding
  readonly fileSystem: FileSystem
  readonly subprocess: SubprocessRuntime
}

/** Narrow bridge surface required by `SandboxFileSystem` (with optional compound atomic fast-paths). */
export type SandboxFileSystemBridge = Pick<
  LayerFsBridge,
  'fileRead' | 'fileWrite' | 'fileEdit' | 'fileStat' | 'fileList' | 'fileDelete' | 'fileMove'
> & Partial<Pick<LayerFsBridge, 'fileWriteAtomic' | 'fileEditAtomic' | 'fileDeleteAtomic'>>

/** Narrow bridge surface required by `SandboxSubprocessRuntime`. */
export type SandboxSubprocessBridge = Pick<LayerFsBridge, 'workspaceExec'>

/** Configuration for `SandboxFileSystem`. */
export interface SandboxFileSystemOptions {
  readonly bridge: SandboxFileSystemBridge
  readonly mapper: WorkspacePathMapper
  readonly scope: LayerFsFileScope
  readonly ensureSandboxRoot?: (signal?: AbortSignal) => Promise<void>
  readonly onMutate?: () => void
  readonly sandboxEpoch?: string
  readonly defaultSandboxMode?: SandboxMode
  readonly diffBasisMaxBytes?: number
  readonly streamChunkBytes?: number
}

/** Configuration for `SandboxSubprocessRuntime`. */
export interface SandboxSubprocessRuntimeOptions {
  readonly bridge: SandboxSubprocessBridge
  readonly mapper: WorkspacePathMapper
  readonly workspaceKey: string
  readonly ensureSandboxRoot?: (signal?: AbortSignal) => Promise<void>
  readonly sandboxRgPath?: string
  readonly defaultShell?: string
}

/** Options for `SandboxRoutingFileSystem`, including read-only Host skill directory passthrough. */
export interface SandboxRoutingFileSystemOptions {
  readonly readonlyHostDirs?: readonly string[]
}

function normalizePosix(input: string): string {
  const unified = input.replace(/\\/gu, '/')
  const resolved = path.posix.resolve('/', unified)
  return resolved.length > 1 && resolved.endsWith('/') ? resolved.slice(0, -1) : resolved
}

function isWithinRoot(root: string, candidate: string): boolean {
  if (candidate === root) return true
  if (root === '/') return candidate.startsWith('/')
  return candidate.startsWith(`${root}/`)
}

/**
 * Bidirectional path mapper between a local Host workspace root and its
 * corresponding cloud sandbox / LayerFS workspace root.
 */
export class WorkspacePathMapper {
  readonly hostRoot: string
  private currentSandboxRoot: string

  constructor(hostRoot: string, sandboxRoot: string) {
    this.hostRoot = normalizePosix(hostRoot)
    this.currentSandboxRoot = normalizePosix(sandboxRoot)
  }

  /** Current normalized sandbox workspace root path. */
  get sandboxRoot(): string {
    return this.currentSandboxRoot
  }

  /** Update the normalized sandbox workspace root path after mounting LayerFS. */
  setSandboxRoot(nextRoot: string): void {
    this.currentSandboxRoot = normalizePosix(nextRoot)
  }

  /** Return true when `candidatePath` is `hostRoot` or a descendant of it. */
  isInsideHostRoot(candidatePath: string): boolean {
    const normalized = normalizePosix(candidatePath)
    return isWithinRoot(this.hostRoot, normalized)
  }

  /** Map a Host absolute path into the sandbox execution world when it lies inside `hostRoot`. */
  processPathFromHostPath(hostPath: string): string | undefined {
    const normalized = normalizePosix(hostPath)
    if (!isWithinRoot(this.hostRoot, normalized)) return undefined
    const rel = path.posix.relative(this.hostRoot, normalized)
    return rel === '' ? this.sandboxRoot : path.posix.join(this.sandboxRoot, rel)
  }

  /** Map a sandbox absolute path back to its Host-facing display path when inside `sandboxRoot`. */
  toDisplayPath(sandboxPath: string): string {
    const normalized = normalizePosix(sandboxPath)
    if (!isWithinRoot(this.sandboxRoot, normalized)) return normalized
    const rel = path.posix.relative(this.sandboxRoot, normalized)
    return rel === '' ? this.hostRoot : path.posix.join(this.hostRoot, rel)
  }

  /** Resolve a model- or tool-supplied path (relative or absolute) to sandbox and display paths. */
  resolveToSandbox(inputPath: string, cwd?: string): { readonly sandboxPath: string, readonly displayPath: string } {
    const unified = inputPath.replace(/\\/gu, '/')
    if (unified.startsWith('/')) {
      const normalized = normalizePosix(unified)
      const mapped = this.processPathFromHostPath(normalized)
      if (mapped !== undefined) {
        return { sandboxPath: mapped, displayPath: normalized }
      }
      return { sandboxPath: normalized, displayPath: this.toDisplayPath(normalized) }
    }

    const base = cwd === undefined ? this.hostRoot : normalizePosix(cwd)
    const baseInSandbox = this.processPathFromHostPath(base)
    if (baseInSandbox !== undefined) {
      const joinedHost = normalizePosix(path.posix.resolve(base, unified))
      const mappedHost = this.processPathFromHostPath(joinedHost)
      if (mappedHost !== undefined) {
        return { sandboxPath: mappedHost, displayPath: joinedHost }
      }
      const joinedSandbox = normalizePosix(path.posix.resolve(baseInSandbox, unified))
      return { sandboxPath: joinedSandbox, displayPath: this.toDisplayPath(joinedSandbox) }
    }

    const joinedSandbox = normalizePosix(path.posix.resolve(base, unified))
    return { sandboxPath: joinedSandbox, displayPath: this.toDisplayPath(joinedSandbox) }
  }
}

function buildFsVersion(epoch: string, stat: LayerFsFileStat): FsVersion {
  return FsVersion(`${epoch}:${String(stat.dev)}:${String(stat.ino)}:${String(stat.size)}:${stat.mtimeNs}:${stat.ctimeNs}`)
}

function normalizeToLf(text: string): { readonly text: string, readonly eol: '\n' | '\r\n' } {
  const hasCrlf = text.includes('\r\n')
  return {
    text: hasCrlf ? text.replace(/\r\n/gu, '\n') : text,
    eol: hasCrlf ? '\r\n' : '\n',
  }
}

function restoreEol(lfText: string, eol: '\n' | '\r\n'): string {
  return eol === '\r\n' ? lfText.replace(/\n/gu, '\r\n') : lfText
}

function optionalSignal(signal: AbortSignal | undefined): { readonly signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

function decodeStrictUtf8(bytes: Uint8Array, displayPath: string): string {
  if (bytes.includes(0)) {
    throw new FsError(`"${displayPath}" appears to be binary (contains NUL bytes)`, 'FS_NOT_TEXT')
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch (cause) {
    throw new FsError(`"${displayPath}" is not valid UTF-8 text`, 'FS_NOT_TEXT', { cause })
  }
}

function decodeOptionalBasis(bytes: Uint8Array | null | undefined, maxBytes: number): string | null {
  if (bytes === null || bytes === undefined || bytes.byteLength >= maxBytes) return null
  if (bytes.includes(0)) return null
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    const normalized = normalizeToLf(raw).text
    return Buffer.byteLength(normalized, 'utf8') < maxBytes ? normalized : null
  } catch {
    return null
  }
}

/** Map bridge, errno, and abort failures onto the 16 canonical `FsErrorCode` values. */
export function mapToFsError(operation: string, displayPath: string, error: unknown): FsError {
  if (error instanceof FsError) return error
  if (error instanceof DOMException && error.name === 'AbortError') {
    return new FsError(`${operation} "${displayPath}" aborted`, 'FS_ABORTED', { cause: error })
  }
  if (error instanceof Error && error.name === 'AbortError') {
    return new FsError(`${operation} "${displayPath}" aborted`, 'FS_ABORTED', { cause: error })
  }
  if (error instanceof LayerFsBridgeError) {
    if (error.code === 'ABORTED') {
      return new FsError(`${operation} "${displayPath}" aborted`, 'FS_ABORTED', { cause: error })
    }
    if (error.code === 'NOT_FOUND') {
      return new FsError(`cannot ${operation} "${displayPath}": not found`, 'FS_NOT_FOUND', { cause: error })
    }
    if (error.code === 'UNAUTHORIZED') {
      return new FsError(`cannot ${operation} "${displayPath}": permission denied`, 'FS_PERMISSION_DENIED', { cause: error })
    }
    const msg = error.message
    const codeTable: readonly [RegExp, FsErrorCode][] = [
      [/\bFS_TOO_LARGE\b/u, 'FS_TOO_LARGE'],
      [/\bFS_NOT_TEXT\b/u, 'FS_NOT_TEXT'],
      [/\bFS_NOT_DIRECTORY\b|\bENOTDIR\b/u, 'FS_NOT_DIRECTORY'],
      [/\bFS_NOT_REGULAR_FILE\b|\bEISDIR\b|\bELOOP\b/u, 'FS_NOT_REGULAR_FILE'],
      [/\bFS_PERMISSION_DENIED\b|\bEACCES\b|\bEPERM\b/u, 'FS_PERMISSION_DENIED'],
      [/\bFS_SANDBOX_DENIED\b/u, 'FS_SANDBOX_DENIED'],
      [/\bFS_STALE_VERSION\b/u, 'FS_STALE_VERSION'],
      [/\bFS_NOT_OBSERVED\b/u, 'FS_NOT_OBSERVED'],
      [/\bFS_AMBIGUOUS_EDIT\b/u, 'FS_AMBIGUOUS_EDIT'],
      [/\bFS_EDIT_NOT_FOUND\b/u, 'FS_EDIT_NOT_FOUND'],
      [/\bFS_PATCH_MISMATCH\b/u, 'FS_PATCH_MISMATCH'],
      [/\bFS_SAME_TARGET\b/u, 'FS_SAME_TARGET'],
      [/\bFS_ALREADY_EXISTS\b|\bEEXIST\b/u, 'FS_ALREADY_EXISTS'],
      [/\bFS_NOT_FOUND\b|\bENOENT\b/u, 'FS_NOT_FOUND'],
    ]
    for (const [pattern, code] of codeTable) {
      if (pattern.test(msg)) {
        return new FsError(`cannot ${operation} "${displayPath}": ${msg}`, code, { cause: error })
      }
    }
    return new FsError(`cannot ${operation} "${displayPath}": ${msg}`, 'FS_IO_ERROR', { cause: error })
  }

  const classified = fsErrorFromErrno(operation, displayPath, error)
  if (classified instanceof FsError) return classified
  const message = error instanceof Error ? error.message : String(error)
  return new FsError(`cannot ${operation} "${displayPath}": ${message}`, 'FS_IO_ERROR', { cause: error })
}

/**
 * Cloud-sandbox `FileSystem` backed by `LayerFsBridge` compound atomic
 * operations, per-target locking, `FsVersion` optimistic guards,
 * `sandboxPolicy` fencing, and `@deepseek-ai/dsh-fs-patch` hunk application.
 */
export class SandboxFileSystem extends FileSystem {
  private readonly bridge: SandboxFileSystemBridge
  private readonly mapper: WorkspacePathMapper
  private readonly scope: LayerFsFileScope
  private readonly ensureSandboxRoot: ((signal?: AbortSignal) => Promise<void>) | undefined
  private readonly onMutate: (() => void) | undefined
  private readonly sandboxEpoch: string
  private readonly defaultSandboxMode: SandboxMode | undefined
  private readonly diffBasisMaxBytes: number
  private readonly streamChunkBytes: number
  private readonly locks = new Map<string, Promise<void>>()

  constructor(ctx: Context, options: SandboxFileSystemOptions) {
    super(ctx)
    this.bridge = options.bridge
    this.mapper = options.mapper
    this.scope = options.scope
    this.ensureSandboxRoot = options.ensureSandboxRoot
    this.onMutate = options.onMutate
    this.sandboxEpoch = options.sandboxEpoch ?? 'v1'
    this.defaultSandboxMode = options.defaultSandboxMode
    this.diffBasisMaxBytes = options.diffBasisMaxBytes ?? DEFAULT_DIFF_BASIS_MAX_BYTES
    this.streamChunkBytes = options.streamChunkBytes ?? DEFAULT_STREAM_CHUNK_BYTES
  }

  override get sandboxMode(): SandboxMode | undefined {
    return this.defaultSandboxMode
  }

  override async resolve(
    inputPath: string,
    opts?: { readonly cwd?: string, readonly signal?: AbortSignal },
  ): Promise<FsTarget> {
    this.checkAborted('resolve', inputPath, opts?.signal)
    try {
      await this.ensureSandboxRoot?.(opts?.signal)
    } catch (error) {
      throw mapToFsError('resolve', inputPath, error)
    }
    const { sandboxPath, displayPath } = this.mapper.resolveToSandbox(inputPath, opts?.cwd)
    return {
      targetKey: FsTargetKey(sandboxPath),
      displayPath,
    }
  }

  override processPath(target: FsTarget): string {
    return String(target.targetKey)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    return this.mapper.processPathFromHostPath(hostPath)
  }

  override fileUrl(target: FsTarget): string {
    return `file://${encodeURI(String(target.targetKey))}`
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    return isWithinRoot(normalizePosix(String(parent.targetKey)), normalizePosix(String(child.targetKey)))
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    this.checkAborted('stat', target.displayPath, signal)
    try {
      const st = await this.bridge.fileStat(this.scope, String(target.targetKey), {
        followSymlinks: true,
        ...optionalSignal(signal),
      })
      if (st === undefined) return undefined
      const type: FsInfo['type'] = st.type === 'file' || st.type === 'directory' ? st.type : 'other'
      return {
        version: buildFsVersion(this.sandboxEpoch, st),
        type,
        ...(type === 'file' ? { size: st.size } : {}),
      }
    } catch (error) {
      throw mapToFsError('stat', target.displayPath, error)
    }
  }

  override async lstat(
    inputPath: string,
    opts?: { readonly cwd?: string },
    signal?: AbortSignal,
  ): Promise<FsPathInfo | undefined> {
    this.checkAborted('lstat', inputPath, signal)
    let displayPath = inputPath
    try {
      await this.ensureSandboxRoot?.(signal)
      const resolved = this.mapper.resolveToSandbox(inputPath, opts?.cwd)
      displayPath = resolved.displayPath
      const st = await this.bridge.fileStat(this.scope, resolved.sandboxPath, {
        followSymlinks: false,
        ...optionalSignal(signal),
      })
      if (st === undefined) return undefined
      return {
        version: buildFsVersion(this.sandboxEpoch, st),
        type: st.type,
        ...(st.type === 'file' ? { size: st.size } : {}),
      }
    } catch (error) {
      throw mapToFsError('lstat', displayPath, error)
    }
  }

  override async readBytes(
    target: FsTarget,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array> {
    this.checkAborted('read', target.displayPath, signal)
    try {
      const res = await this.bridge.fileRead(this.scope, String(target.targetKey), {
        encoding: 'base64',
        maxBytes,
        ...optionalSignal(signal),
      })
      const bytes = Buffer.from(res.content, 'base64')
      if (bytes.byteLength > maxBytes) {
        throw new FsError(`"${target.displayPath}" exceeds ${String(maxBytes)} bytes`, 'FS_TOO_LARGE')
      }
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } catch (error) {
      throw mapToFsError('read', target.displayPath, error)
    }
  }

  override async readByteRange(
    target: FsTarget,
    range: { readonly offset: number, readonly length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.checkAborted('read', target.displayPath, signal)
    if (!Number.isInteger(range.offset) || range.offset < 0 || !Number.isInteger(range.length) || range.length < 0) {
      throw new FsError(`Invalid byte range for "${target.displayPath}"`, 'FS_IO_ERROR')
    }
    if (range.length === 0) return new Uint8Array(0)
    try {
      const res = await this.bridge.fileRead(this.scope, String(target.targetKey), {
        encoding: 'base64',
        offset: range.offset,
        length: range.length,
        ...optionalSignal(signal),
      })
      const bytes = Buffer.from(res.content, 'base64')
      return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    } catch (error) {
      throw mapToFsError('read', target.displayPath, error)
    }
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    this.checkAborted('read', target.displayPath, signal)
    try {
      const res = await this.bridge.fileRead(this.scope, String(target.targetKey), {
        encoding: 'base64',
        followSymlinks: true,
        ...optionalSignal(signal),
      })
      if (res.stat !== undefined && res.stat.type !== 'file') {
        throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      const bytes = Buffer.from(res.content, 'base64')
      return decodeStrictUtf8(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), target.displayPath)
    } catch (error) {
      throw mapToFsError('read', target.displayPath, error)
    }
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    this.checkAborted('read', target.displayPath, signal)
    const info = await this.stat(target, signal)
    if (info === undefined) {
      throw new FsError(`cannot read "${target.displayPath}": not found`, 'FS_NOT_FOUND')
    }
    if (info.type !== 'file') {
      throw new FsError(`cannot read "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }

    const totalSize = info.size ?? 0
    const chunkBytes = this.streamChunkBytes
    const readRange = (offset: number, length: number): Promise<Uint8Array> =>
      this.readByteRange(target, { offset, length }, signal)
    const ensureNotAborted = (): void => {
      this.checkAborted('read', target.displayPath, signal)
    }

    async function* generate(): AsyncIterable<string> {
      const decoder = new TextDecoder('utf-8', { fatal: true })
      let offset = 0
      while (offset < totalSize) {
        ensureNotAborted()
        const slice = await readRange(offset, Math.min(chunkBytes, totalSize - offset))
        if (slice.byteLength === 0) break
        if (slice.includes(0)) {
          throw new FsError(`"${target.displayPath}" appears to be binary (contains NUL bytes)`, 'FS_NOT_TEXT')
        }
        let decoded: string
        try {
          decoded = decoder.decode(slice, { stream: true })
        } catch (cause) {
          throw new FsError(`"${target.displayPath}" is not valid UTF-8 text`, 'FS_NOT_TEXT', { cause })
        }
        offset += slice.byteLength
        if (decoded !== '') yield decoded
      }
      let tail: string
      try {
        tail = decoder.decode()
      } catch (cause) {
        throw new FsError(`"${target.displayPath}" is not valid UTF-8 text`, 'FS_NOT_TEXT', { cause })
      }
      if (tail !== '') yield tail
    }

    return generate()
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    this.checkAborted('list', target.displayPath, signal)
    try {
      const entries = await this.bridge.fileList(this.scope, String(target.targetKey), signal)
      return entries.map(entry => {
        const childSandboxPath = path.posix.join(String(target.targetKey), entry.name)
        return {
          name: entry.name,
          type: entry.type,
          target: {
            targetKey: FsTargetKey(childSandboxPath),
            displayPath: this.mapper.toDisplayPath(childSandboxPath),
          },
          ...(entry.version === undefined ? {} : { version: FsVersion(entry.version) }),
          ...(entry.size === undefined ? {} : { size: entry.size }),
        }
      })
    } catch (error) {
      throw mapToFsError('list', target.displayPath, error)
    }
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    this.enforceSandboxPolicy('write', target, sandboxPolicy)
    const outcome = await this.withLocks([String(target.targetKey)], () => this.writeTextUnlocked(target, content, expected, signal))
    this.onMutate?.()
    return outcome
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { readonly version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    this.enforceSandboxPolicy('edit', target, sandboxPolicy)
    const outcome = await this.withLocks<FsEditOutcome>([String(target.targetKey)], async () => {
      this.checkAborted('edit', target.displayPath, signal)
      const oldLf = normalizeToLf(edit.oldString).text
      if (oldLf === '') {
        throw new FsError(`cannot edit "${target.displayPath}": oldString must be non-empty`, 'FS_EDIT_NOT_FOUND')
      }

      if (this.bridge.fileEditAtomic !== undefined) {
        try {
          const atomic = await this.bridge.fileEditAtomic(this.scope, String(target.targetKey), edit, {
            sandboxEpoch: this.sandboxEpoch,
            ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
            ...optionalSignal(signal),
          })
          const version = await this.resolveResultVersion(target, atomic.stat, atomic.commitId, signal)
          return { version, before: atomic.before, after: atomic.after }
        } catch (error) {
          throw mapToFsError('edit', target.displayPath, error)
        }
      }

      const current = await this.readObservedRegularText(target, expected, signal, 'edit')
      const { text: beforeLf, eol } = normalizeToLf(current.rawText)
      const newLf = normalizeToLf(edit.newString).text

      const parts = beforeLf.split(oldLf)
      const matches = parts.length - 1
      if (matches === 0) {
        throw new FsError(`cannot edit "${target.displayPath}": oldString not found`, 'FS_EDIT_NOT_FOUND')
      }
      if (!edit.replaceAll && matches > 1) {
        throw new FsError(`cannot edit "${target.displayPath}": oldString matched ${String(matches)} times`, 'FS_AMBIGUOUS_EDIT')
      }

      const afterLf = edit.replaceAll ? parts.join(newLf) : beforeLf.replace(oldLf, newLf)
      const storedAfter = restoreEol(afterLf, eol)
      const version = await this.commitWrite(target, storedAfter, signal)
      return { version, before: beforeLf, after: afterLf }
    })
    this.onMutate?.()
    return outcome
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { readonly version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    this.enforceSandboxPolicy('patch', target, sandboxPolicy)
    const outcome = await this.withLocks<FsEditOutcome>([String(target.targetKey)], async () => {
      this.checkAborted('patch', target.displayPath, signal)
      const current = await this.readObservedRegularText(target, expected, signal, 'patch')
      const { text: beforeLf, eol } = normalizeToLf(current.rawText)
      const applied = applyHunks(beforeLf, hunks)
      if (!applied.ok) {
        throw new FsError(
          `cannot patch "${target.displayPath}": hunk at line ${String(applied.failure.hunkLineNumber)} did not match (${applied.failure.stage})`,
          'FS_PATCH_MISMATCH',
        )
      }
      const storedAfter = restoreEol(applied.after, eol)
      if (this.bridge.fileWriteAtomic !== undefined) {
        try {
          const written = await this.bridge.fileWriteAtomic(this.scope, String(target.targetKey), storedAfter, {
            encoding: 'utf8',
            expected: { kind: 'replaceIfVersion', version: current.info.version },
            sandboxEpoch: this.sandboxEpoch,
            readBefore: false,
            ...optionalSignal(signal),
          })
          const version = await this.resolveResultVersion(target, written.stat, written.commitId, signal)
          return { version, before: beforeLf, after: applied.after }
        } catch (error) {
          throw mapToFsError('patch', target.displayPath, error)
        }
      }
      const version = await this.commitWrite(target, storedAfter, signal)
      return { version, before: beforeLf, after: applied.after }
    })
    this.onMutate?.()
    return outcome
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { readonly version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    this.enforceSandboxPolicy('delete', target, sandboxPolicy)
    const outcome = await this.withLocks<FsDeleteOutcome>([String(target.targetKey)], async () => {
      this.checkAborted('delete', target.displayPath, signal)
      if (this.bridge.fileDeleteAtomic !== undefined) {
        try {
          const deleted = await this.bridge.fileDeleteAtomic(this.scope, String(target.targetKey), {
            sandboxEpoch: this.sandboxEpoch,
            diffBasisMaxBytes: this.diffBasisMaxBytes,
            ...(expected === undefined ? {} : { expectedVersion: String(expected.version) }),
            ...optionalSignal(signal),
          })
          return { before: decodeOptionalBasis(deleted.beforeBytes, this.diffBasisMaxBytes) }
        } catch (error) {
          throw mapToFsError('delete', target.displayPath, error)
        }
      }

      const info = await this.stat(target, signal)
      if (info === undefined) {
        if (expected !== undefined) {
          throw new FsError(`cannot delete "${target.displayPath}": target no longer exists`, 'FS_STALE_VERSION')
        }
        throw new FsError(`cannot delete "${target.displayPath}": not found`, 'FS_NOT_FOUND')
      }
      if (info.type !== 'file') {
        throw new FsError(`cannot delete "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && info.version !== expected.version) {
        throw new FsError(`cannot delete "${target.displayPath}": version changed`, 'FS_STALE_VERSION')
      }
      const before = await this.readBoundedBasis(target, info.size, signal)
      try {
        await this.bridge.fileDelete(this.scope, String(target.targetKey), signal)
      } catch (error) {
        throw mapToFsError('delete', target.displayPath, error)
      }
      return { before }
    })
    this.onMutate?.()
    return outcome
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      readonly hunks?: readonly PatchHunk[]
      readonly expectedSource?: { readonly version: FsVersion }
      readonly expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    if (String(source.targetKey) === String(destination.targetKey)) {
      throw new FsError(`cannot move "${source.displayPath}" onto itself`, 'FS_SAME_TARGET')
    }
    this.enforceSandboxPolicy('move', source, sandboxPolicy)
    this.enforceSandboxPolicy('move', destination, sandboxPolicy)
    const outcome = await this.withLocks<FsMoveOutcome>([String(source.targetKey), String(destination.targetKey)], async () => {
      this.checkAborted('move', source.displayPath, signal)
      const current = await this.readObservedRegularText(source, options.expectedSource, signal, 'move')
      const { text: sourceLf, eol } = normalizeToLf(current.rawText)
      let nextLf = sourceLf
      if (options.hunks !== undefined && options.hunks.length > 0) {
        const applied = applyHunks(sourceLf, options.hunks)
        if (!applied.ok) {
          throw new FsError(
            `cannot move "${source.displayPath}": patch hunk at line ${String(applied.failure.hunkLineNumber)} did not match`,
            'FS_PATCH_MISMATCH',
          )
        }
        nextLf = applied.after
      }

      const sourceBefore = Buffer.byteLength(sourceLf, 'utf8') < this.diffBasisMaxBytes ? sourceLf : null
      const storedDest = restoreEol(nextLf, eol)
      const destOutcome = await this.writeTextUnlocked(destination, storedDest, options.expectedDestination, signal)

      try {
        await this.bridge.fileDelete(this.scope, String(source.targetKey), signal)
        return {
          sourceBefore,
          destination: destOutcome,
          sourceDeleted: true,
        }
      } catch (error) {
        const mapped = mapToFsError('delete', source.displayPath, error)
        return {
          sourceBefore,
          destination: destOutcome,
          sourceDeleted: false,
          sourceFailure: {
            code: mapped.code,
            message: mapped.message,
          },
        }
      }
    })
    this.onMutate?.()
    return outcome
  }

  private async writeTextUnlocked(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
  ): Promise<FsWriteOutcome> {
    this.checkAborted('write', target.displayPath, signal)
    const afterLf = normalizeToLf(content).text
    const afterExceeds = Buffer.byteLength(afterLf, 'utf8') >= this.diffBasisMaxBytes

    if (this.bridge.fileWriteAtomic !== undefined) {
      try {
        const written = await this.bridge.fileWriteAtomic(this.scope, String(target.targetKey), content, {
          encoding: 'utf8',
          sandboxEpoch: this.sandboxEpoch,
          readBefore: !afterExceeds,
          diffBasisMaxBytes: this.diffBasisMaxBytes,
          ...(expected === undefined ? {} : { expected }),
          ...optionalSignal(signal),
        })
        const version = await this.resolveResultVersion(target, written.stat, written.commitId, signal)
        const before = !written.existed || afterExceeds
          ? null
          : decodeOptionalBasis(written.beforeBytes, this.diffBasisMaxBytes)
        return {
          operation: written.existed ? 'update' : 'create',
          version,
          before,
          after: afterLf,
        }
      } catch (error) {
        throw mapToFsError('write', target.displayPath, error)
      }
    }

    const existing = await this.stat(target, signal)
    if (expected?.kind === 'createIfAbsent' && existing !== undefined) {
      throw new FsError(`cannot create "${target.displayPath}": file already exists`, 'FS_NOT_OBSERVED')
    }
    if (expected?.kind === 'replaceIfVersion') {
      if (existing === undefined || existing.version !== expected.version) {
        throw new FsError(`cannot write "${target.displayPath}": stale version`, 'FS_STALE_VERSION')
      }
    }
    if (existing !== undefined && existing.type !== 'file') {
      throw new FsError(`cannot write "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
    }

    const before = existing === undefined || afterExceeds
      ? null
      : await this.readBoundedBasis(target, existing.size, signal)

    const version = await this.commitWrite(target, content, signal)
    return {
      operation: existing === undefined ? 'create' : 'update',
      version,
      before,
      after: afterLf,
    }
  }

  private async readObservedRegularText(
    target: FsTarget,
    expected: { readonly version: FsVersion } | undefined,
    signal: AbortSignal | undefined,
    operation: string,
  ): Promise<{ readonly info: FsInfo, readonly rawText: string }> {
    try {
      const res = await this.bridge.fileRead(this.scope, String(target.targetKey), {
        encoding: 'base64',
        followSymlinks: true,
        ...optionalSignal(signal),
      })
      const info: FsInfo | undefined = res.stat !== undefined
        ? { version: buildFsVersion(this.sandboxEpoch, res.stat), type: 'file', size: res.stat.size }
        : await this.stat(target, signal)
      if (info === undefined) {
        if (expected !== undefined) {
          throw new FsError(`cannot ${operation} "${target.displayPath}": target no longer exists`, 'FS_STALE_VERSION')
        }
        throw new FsError(`cannot ${operation} "${target.displayPath}": not found`, 'FS_NOT_FOUND')
      }
      if (info.type !== 'file') {
        throw new FsError(`cannot ${operation} "${target.displayPath}": not a regular file`, 'FS_NOT_REGULAR_FILE')
      }
      if (expected !== undefined && info.version !== expected.version) {
        throw new FsError(`cannot ${operation} "${target.displayPath}": stale version`, 'FS_STALE_VERSION')
      }
      const bytes = Buffer.from(res.content, 'base64')
      const rawText = decodeStrictUtf8(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), target.displayPath)
      return { info, rawText }
    } catch (error) {
      const mapped = mapToFsError(operation, target.displayPath, error)
      if (mapped.code === 'FS_NOT_FOUND' && expected !== undefined) {
        throw new FsError(`cannot ${operation} "${target.displayPath}": target no longer exists`, 'FS_STALE_VERSION', { cause: error })
      }
      throw mapped
    }
  }

  private async readBoundedBasis(
    target: FsTarget,
    size: number | undefined,
    signal?: AbortSignal,
  ): Promise<string | null> {
    if (size !== undefined && size >= this.diffBasisMaxBytes) return null
    try {
      const text = await this.readText(target, signal)
      const normalized = normalizeToLf(text).text
      return Buffer.byteLength(normalized, 'utf8') < this.diffBasisMaxBytes ? normalized : null
    } catch {
      return null
    }
  }

  private async resolveResultVersion(
    target: FsTarget,
    stat: LayerFsFileStat | undefined,
    commitId: string | null | undefined,
    signal?: AbortSignal,
  ): Promise<FsVersion> {
    if (stat !== undefined) {
      return buildFsVersion(this.sandboxEpoch, stat)
    }
    const refreshed = await this.stat(target, signal)
    if (refreshed !== undefined) return refreshed.version
    return FsVersion(`${this.sandboxEpoch}:commit:${commitId ?? String(Date.now())}`)
  }

  private async commitWrite(target: FsTarget, content: string, signal?: AbortSignal): Promise<FsVersion> {
    try {
      const written = await this.bridge.fileWrite(this.scope, String(target.targetKey), content, {
        encoding: 'utf8',
        ...optionalSignal(signal),
      })
      return await this.resolveResultVersion(target, written.stat, written.commitId, signal)
    } catch (error) {
      throw mapToFsError('write', target.displayPath, error)
    }
  }

  private enforceSandboxPolicy(
    operation: string,
    target: FsTarget,
    policy?: SandboxExecutionPolicy,
  ): void {
    const mode = policy?.mode ?? this.defaultSandboxMode
    if (mode === undefined || mode === 'danger-full-access') return
    if (mode === 'read-only') {
      throw new FsError(`cannot ${operation} "${target.displayPath}": denied by read-only sandbox policy`, 'FS_SANDBOX_DENIED')
    }
    const targetSandboxPath = normalizePosix(String(target.targetKey))
    const allowedRoots: string[] = ['/tmp']
    const rootInput = policy?.workspaceRoot ?? this.mapper.hostRoot
    allowedRoots.push(this.mapper.resolveToSandbox(rootInput).sandboxPath)
    for (const extra of policy?.additionalWritableRoots ?? []) {
      allowedRoots.push(this.mapper.resolveToSandbox(extra).sandboxPath)
    }
    if (!allowedRoots.some(root => isWithinRoot(normalizePosix(root), targetSandboxPath))) {
      throw new FsError(
        `cannot ${operation} "${target.displayPath}": outside writable sandbox roots`,
        'FS_SANDBOX_DENIED',
      )
    }
  }

  private checkAborted(operation: string, displayPath: string, signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new FsError(`${operation} "${displayPath}" aborted`, 'FS_ABORTED', { cause: signal.reason })
    }
  }

  private async withLocks<T>(rawKeys: readonly string[], fn: () => Promise<T>): Promise<T> {
    const keys = [...new Set(rawKeys)].sort((a, b) => a.localeCompare(b))
    const releases: Array<() => void> = []
    for (const key of keys) {
      const prior = this.locks.get(key)
      let releaseSelf!: () => void
      const current = new Promise<void>(resolve => {
        releaseSelf = resolve
      })
      const tail = prior === undefined ? current : prior.then(() => current)
      this.locks.set(key, tail)
      if (prior !== undefined) await prior
      releases.push(() => {
        releaseSelf()
        if (this.locks.get(key) === tail) {
          this.locks.delete(key)
        }
      })
    }
    try {
      return await fn()
    } finally {
      for (const release of releases.reverse()) {
        release()
      }
    }
  }
}

/** Rewrite Host `@vscode/ripgrep` binary paths to the sandbox's native `rg` executable. */
export function rewriteSandboxExecutable(program: string, sandboxRgPath: string = 'rg'): string {
  if (HOST_RG_PATTERN.test(program)) return sandboxRgPath
  return program
}

class BoundedOutputCollector implements SubprocessOutputReader {
  private readonly maxBytes: number
  private buffer: Buffer = Buffer.alloc(0)
  private totalBytes = 0

  constructor(collect: SubprocessCollect) {
    this.maxBytes = Math.max(0, collect.maxBytes)
  }

  append(text: string): void {
    if (text === '') return
    const chunk = Buffer.from(text, 'utf8')
    this.totalBytes += chunk.byteLength
    if (this.maxBytes === 0) {
      this.buffer = Buffer.alloc(0)
      return
    }
    const combined = Buffer.concat([this.buffer, chunk])
    this.buffer = combined.byteLength > this.maxBytes
      ? combined.subarray(combined.byteLength - this.maxBytes)
      : combined
  }

  readFrom(fromByte: number): SubprocessOutputRead {
    const startOffset = Math.max(0, fromByte)
    const windowStart = this.totalBytes - this.buffer.byteLength
    if (startOffset < windowStart) {
      return {
        text: this.buffer.toString('utf8'),
        nextOffset: this.totalBytes,
        lossy: true,
      }
    }
    if (startOffset >= this.totalBytes) {
      return {
        text: '',
        nextOffset: this.totalBytes,
        lossy: false,
      }
    }
    const sliceOffset = startOffset - windowStart
    return {
      text: this.buffer.subarray(sliceOffset).toString('utf8'),
      nextOffset: this.totalBytes,
      lossy: false,
    }
  }
}

function buildSanitizedChildEnv(explicit?: NodeJS.ProcessEnv): Record<string, string> | undefined {
  if (explicit === undefined) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(explicit)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_PATTERN.test(key) || HOST_LOCAL_ENV_PATTERN.test(key)) continue
    out[key] = value
  }
  return Object.keys(out).length === 0 ? undefined : out
}

/**
 * Cloud-sandbox `SubprocessRuntime` routing command execution and executable
 * lookup through `LayerFsBridge.workspaceExec` inside the private namespace.
 */
export class SandboxSubprocessRuntime extends SubprocessRuntime {
  private readonly bridge: SandboxSubprocessBridge
  private readonly mapper: WorkspacePathMapper
  private readonly workspaceKey: string
  private readonly ensureSandboxRoot: ((signal?: AbortSignal) => Promise<void>) | undefined
  private readonly sandboxRgPath: string
  private readonly defaultShell: string
  private readonly activeHandles = new Set<SubprocessHandle>()

  constructor(ctx: Context, options: SandboxSubprocessRuntimeOptions) {
    super(ctx)
    this.bridge = options.bridge
    this.mapper = options.mapper
    this.workspaceKey = options.workspaceKey
    this.ensureSandboxRoot = options.ensureSandboxRoot
    this.sandboxRgPath = options.sandboxRgPath ?? 'rg'
    this.defaultShell = options.defaultShell ?? '/bin/bash'
    ctx.effect(() => async () => {
      const handles = [...this.activeHandles]
      for (const handle of handles) {
        handle.terminate()
      }
      await Promise.allSettled(handles.map(handle => handle.waitForExit()))
    })
  }

  override async resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted()
    if (command.trim() === '') {
      throw new SubprocessExecutableNotFoundError('Executable name must be non-empty')
    }
    const rewritten = rewriteSandboxExecutable(command, this.sandboxRgPath)
    if (!rewritten.startsWith('/') && (rewritten.includes('/') || rewritten.includes('\\'))) {
      throw new SubprocessExecutableNotFoundError(
        `Relative executable paths with separators are forbidden: "${command}"`,
      )
    }
    const sanitizedEnv = buildSanitizedChildEnv(env)
    const res = await this.bridge.workspaceExec(
      this.workspaceKey,
      ['sh', '-c', 'command -v -- "$1"', 'sh', rewritten],
      {
        ...(sanitizedEnv === undefined ? {} : { env: sanitizedEnv }),
        ...(signal === undefined ? {} : { signal }),
      },
    )
    const resolved = res.stdout.trim().split(/\r?\n/u)[0]?.trim() ?? ''
    if (res.exitCode !== 0 || resolved === '') {
      throw new SubprocessExecutableNotFoundError(`Executable "${rewritten}" not found in sandbox workspace`)
    }
    return resolved
  }

  override async terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    signal?.throwIfAborted()
    return {
      platform: 'posix',
      defaultShell: this.defaultShell,
    }
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    if (spec.signal?.aborted) {
      throw new SubprocessError('Subprocess spawn aborted before start', 'SUBPROCESS_SPAWN_FAILED', {
        cause: spec.signal.reason,
      })
    }
    if (spec.argv.length === 0 || (spec.argv[0]?.trim() ?? '') === '') {
      throw new SubprocessError('Subprocess argv must contain a non-empty program at argv[0]', 'SUBPROCESS_INVALID_ARGV')
    }
    if (!Number.isFinite(spec.graceMs) || spec.graceMs <= 0 || spec.graceMs > MAX_TIMER_DELAY_MS) {
      throw new SubprocessError(`Invalid graceMs: ${String(spec.graceMs)}`, 'SUBPROCESS_SPAWN_FAILED')
    }

    const rewrittenProgram = rewriteSandboxExecutable(spec.argv[0] as string, this.sandboxRgPath)
    const sanitizedEnv = buildSanitizedChildEnv(spec.env)

    const internalAbort = new AbortController()
    let settled = false
    const onExternalAbort = (): void => {
      if (!settled && !internalAbort.signal.aborted) {
        internalAbort.abort(spec.signal?.reason ?? new Error('Subprocess terminated'))
      }
    }
    spec.signal?.addEventListener('abort', onExternalAbort, { once: true })

    const stdoutCollector = typeof spec.stdio.stdout === 'object'
      ? new BoundedOutputCollector(spec.stdio.stdout)
      : undefined
    const stderrCollector = typeof spec.stdio.stderr === 'object'
      ? new BoundedOutputCollector(spec.stdio.stderr)
      : undefined
    const stdoutPipe = spec.stdio.stdout === 'pipe' ? new PassThrough() : undefined
    const stderrPipe = spec.stdio.stderr === 'pipe' ? new PassThrough() : undefined
    const stdinPipe = spec.stdio.stdin === 'pipe' ? new PassThrough() : undefined

    const stdinPromise: Promise<string | undefined> = typeof spec.stdio.stdin === 'object'
      ? Promise.resolve(spec.stdio.stdin.data)
      : stdinPipe !== undefined
        ? new Promise<string>((resolve, reject) => {
          const chunks: Buffer[] = []
          stdinPipe.on('data', chunk => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))) })
          stdinPipe.on('end', () => { resolve(Buffer.concat(chunks).toString('utf8')) })
          stdinPipe.on('error', reject)
        })
        : Promise.resolve(undefined)

    const pushStdout = (chunk: string): void => {
      stdoutCollector?.append(chunk)
      stdoutPipe?.write(chunk)
    }
    const pushStderr = (chunk: string): void => {
      stderrCollector?.append(chunk)
      stderrPipe?.write(chunk)
    }

    let resolveRangeEmpty!: () => void
    const rangeEmpty = new Promise<void>(resolve => {
      resolveRangeEmpty = resolve
    })
    let registeredHandle: SubprocessHandle | undefined

    const done: Promise<SubprocessOutcome> = (async (): Promise<SubprocessOutcome> => {
      try {
        await this.ensureSandboxRoot?.(internalAbort.signal)
        const rewrittenArgv = [
          rewrittenProgram,
          ...spec.argv.slice(1).map(arg => this.mapper.processPathFromHostPath(arg) ?? arg),
        ]
        const sandboxCwd = this.mapper.resolveToSandbox(spec.cwd).sandboxPath
        const stdinData = await stdinPromise
        let streamedStdout = false
        let streamedStderr = false
        const result = await this.bridge.workspaceExec(this.workspaceKey, rewrittenArgv, {
          cwd: sandboxCwd,
          ...(sanitizedEnv === undefined ? {} : { env: sanitizedEnv }),
          ...(stdinData === undefined ? {} : { stdin: stdinData }),
          signal: internalAbort.signal,
          onStdout: chunk => {
            streamedStdout = true
            pushStdout(chunk)
          },
          onStderr: chunk => {
            streamedStderr = true
            pushStderr(chunk)
          },
        })
        if (!streamedStdout && result.stdout !== '') pushStdout(result.stdout)
        if (!streamedStderr && result.stderr !== '') pushStderr(result.stderr)
        if (result.aborted || internalAbort.signal.aborted) {
          return { exitCode: null, signal: 'SIGTERM' }
        }
        return { exitCode: result.exitCode, signal: null }
      } catch (error) {
        if (internalAbort.signal.aborted) {
          return { exitCode: null, signal: 'SIGTERM' }
        }
        throw new SubprocessError(
          `Sandbox subprocess "${rewrittenProgram}" failed: ${error instanceof Error ? error.message : String(error)}`,
          'SUBPROCESS_SPAWN_FAILED',
          { cause: error },
        )
      } finally {
        settled = true
        spec.signal?.removeEventListener('abort', onExternalAbort)
        stdoutPipe?.end()
        stderrPipe?.end()
        if (registeredHandle !== undefined) {
          this.activeHandles.delete(registeredHandle)
        }
        resolveRangeEmpty()
      }
    })()

    const handle: SubprocessHandle = {
      stdin: stdinPipe,
      stdout: stdoutPipe,
      stderr: stderrPipe,
      control: undefined,
      collected: {
        ...(stdoutCollector === undefined ? {} : { stdout: stdoutCollector }),
        ...(stderrCollector === undefined ? {} : { stderr: stderrCollector }),
      },
      done,
      terminate: () => {
        if (settled) return
        stdinPipe?.end()
        if (!internalAbort.signal.aborted) {
          internalAbort.abort(new Error('Subprocess terminated'))
        }
      },
      waitForExit: async (waitSignal?: AbortSignal): Promise<boolean> => {
        if (settled) return true
        if (waitSignal?.aborted) return false
        if (waitSignal === undefined) {
          await rangeEmpty
          return true
        }
        return new Promise<boolean>(resolve => {
          const onAbort = (): void => { resolve(false) }
          waitSignal.addEventListener('abort', onAbort, { once: true })
          void rangeEmpty.then(() => {
            waitSignal.removeEventListener('abort', onAbort)
            resolve(true)
          })
        })
      },
    }

    registeredHandle = handle
    if (!settled) {
      this.activeHandles.add(handle)
    }
    return handle
  }

  override async spawnTerminal(_spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    throw new SubprocessError(
      'Interactive PTY terminals are unavailable in LayerFS workspace exec mode',
      'SUBPROCESS_PTY_UNAVAILABLE',
    )
  }
}

interface ReadonlyHostRootEntry {
  readonly lexicalRoot: string
  readonly canonicalRoot: string
}

function resolveReadonlyHostRoots(dirs: readonly string[] | undefined): readonly ReadonlyHostRootEntry[] {
  if (dirs === undefined || dirs.length === 0) return []
  const out: ReadonlyHostRootEntry[] = []
  for (const raw of dirs) {
    const lexicalRoot = normalizePosix(raw)
    let canonicalRoot = lexicalRoot
    try {
      canonicalRoot = normalizePosix(realpathSync(raw))
    } catch {
      // Keep lexical path when directory has not been materialized yet.
    }
    out.push({ lexicalRoot, canonicalRoot })
  }
  return out
}

function verifyCanonicalContainment(candidatePath: string, entry: ReadonlyHostRootEntry, displayPath: string): void {
  const segs = candidatePath.split('/').filter(Boolean)
  let current = ''
  let deepestExisting = '/'
  for (const seg of segs) {
    current = `${current}/${seg}`
    try {
      const st = lstatSync(current)
      deepestExisting = current
      if (st.isSymbolicLink()) {
        const resolvedLink = normalizePosix(realpathSync(current))
        if (!isWithinRoot(entry.canonicalRoot, resolvedLink)) {
          throw new FsError(
            `cannot access "${displayPath}": symbolic link escapes read-only Host directory`,
            'FS_SANDBOX_DENIED',
          )
        }
      }
    } catch (err) {
      if (err instanceof FsError) throw err
      const code = (err as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') break
      throw err
    }
  }
  if (deepestExisting !== '/') {
    const realDeepest = normalizePosix(realpathSync(deepestExisting))
    if (!isWithinRoot(entry.canonicalRoot, realDeepest) && !isWithinRoot(realDeepest, entry.canonicalRoot)) {
      throw new FsError(
        `cannot access "${displayPath}": path resolves outside read-only Host directory`,
        'FS_SANDBOX_DENIED',
      )
    }
  }
}

/**
 * Transparent Host-plane `FileSystem` proxy: zero-overhead passthrough to
 * `localFs` when `resolveBinding()` returns `undefined`, read-only zero-wake
 * `localFs` passthrough for strictly confined `readonlyHostDirs` (e.g. cloud
 * skill `references/`), and seamless routing to the bound cloud sandbox
 * `FileSystem` otherwise.
 */
export class SandboxRoutingFileSystem extends FileSystem {
  private readonly localFs: FileSystem
  private readonly resolveBinding: () => SandboxSessionRuntime | undefined
  private readonly readonlyRoots: readonly ReadonlyHostRootEntry[]

  constructor(
    ctx: Context,
    localFs: FileSystem,
    resolveBinding: () => SandboxSessionRuntime | undefined,
    options?: SandboxRoutingFileSystemOptions,
  ) {
    super(ctx)
    this.localFs = localFs
    this.resolveBinding = resolveBinding
    this.readonlyRoots = resolveReadonlyHostRoots(options?.readonlyHostDirs)
  }

  private matchReadonlyPath(candidatePosix: string): ReadonlyHostRootEntry | undefined {
    for (const entry of this.readonlyRoots) {
      if (isWithinRoot(entry.lexicalRoot, candidatePosix) || isWithinRoot(entry.canonicalRoot, candidatePosix)) {
        return entry
      }
    }
    return undefined
  }

  private resolveInputToReadonlyRoot(pathInput: string, cwd?: string): ReadonlyHostRootEntry | undefined {
    if (this.readonlyRoots.length === 0) return undefined
    const unified = pathInput.replace(/\\/gu, '/')
    const resolved = unified.startsWith('/')
      ? normalizePosix(unified)
      : (cwd !== undefined ? normalizePosix(path.posix.resolve(cwd, unified)) : undefined)
    if (resolved === undefined) return undefined
    const matched = this.matchReadonlyPath(resolved)
    if (matched !== undefined) {
      verifyCanonicalContainment(resolved, matched, pathInput)
    }
    return matched
  }

  private matchReadonlyTarget(target: FsTarget): ReadonlyHostRootEntry | undefined {
    if (this.readonlyRoots.length === 0) return undefined
    for (const raw of [target.displayPath, String(target.targetKey)]) {
      if (!raw.startsWith('/')) continue
      const normalized = normalizePosix(raw)
      const matched = this.matchReadonlyPath(normalized)
      if (matched !== undefined) {
        verifyCanonicalContainment(normalized, matched, target.displayPath)
        return matched
      }
    }
    return undefined
  }

  private targetFs(target?: FsTarget): FileSystem {
    const runtime = this.resolveBinding()
    if (runtime === undefined) return this.localFs
    if (target !== undefined && this.matchReadonlyTarget(target) !== undefined) {
      return this.localFs
    }
    return runtime.fileSystem
  }

  private assertWritableTarget(operation: string, target: FsTarget): FileSystem {
    const runtime = this.resolveBinding()
    if (runtime === undefined) return this.localFs
    if (this.matchReadonlyTarget(target) !== undefined) {
      throw new FsError(
        `cannot ${operation} "${target.displayPath}": denied by read-only Host directory policy`,
        'FS_SANDBOX_DENIED',
      )
    }
    return runtime.fileSystem
  }

  override get sandboxMode(): SandboxMode | undefined {
    return this.targetFs().sandboxMode
  }

  override watch(
    target: FsTarget,
    changed: (error?: Error) => void,
    signal: AbortSignal,
  ): Promise<() => Promise<void>> {
    return this.targetFs(target).watch(target, changed, signal)
  }

  override async resolve(pathInput: string, opts?: { cwd?: string, signal?: AbortSignal }): Promise<FsTarget> {
    const runtime = this.resolveBinding()
    if (runtime === undefined || this.resolveInputToReadonlyRoot(pathInput, opts?.cwd) !== undefined) {
      return this.localFs.resolve(pathInput, opts)
    }
    return runtime.fileSystem.resolve(pathInput, opts)
  }

  override processPath(target: FsTarget): string {
    return this.targetFs(target).processPath(target)
  }

  override processPathFromHostPath(hostPath: string): string | undefined {
    const runtime = this.resolveBinding()
    if (runtime === undefined) return this.localFs.processPathFromHostPath(hostPath)
    const normalized = normalizePosix(hostPath)
    if (this.matchReadonlyPath(normalized) !== undefined) {
      return this.localFs.processPathFromHostPath(hostPath)
    }
    return runtime.fileSystem.processPathFromHostPath(hostPath)
  }

  override fileUrl(target: FsTarget): string {
    return this.targetFs(target).fileUrl(target)
  }

  override contains(parent: FsTarget, child: FsTarget): boolean {
    const runtime = this.resolveBinding()
    if (runtime === undefined) return this.localFs.contains(parent, child)
    if (this.matchReadonlyTarget(parent) !== undefined || this.matchReadonlyTarget(child) !== undefined) {
      return this.localFs.contains(parent, child)
    }
    return runtime.fileSystem.contains(parent, child)
  }

  override async stat(target: FsTarget, signal?: AbortSignal): Promise<FsInfo | undefined> {
    return this.targetFs(target).stat(target, signal)
  }

  override async lstat(pathInput: string, opts?: { cwd?: string }, signal?: AbortSignal): Promise<FsPathInfo | undefined> {
    const runtime = this.resolveBinding()
    if (runtime === undefined || this.resolveInputToReadonlyRoot(pathInput, opts?.cwd) !== undefined) {
      return this.localFs.lstat(pathInput, opts, signal)
    }
    return runtime.fileSystem.lstat(pathInput, opts, signal)
  }

  override async readText(target: FsTarget, signal?: AbortSignal): Promise<string> {
    return this.targetFs(target).readText(target, signal)
  }

  override async streamText(target: FsTarget, signal?: AbortSignal): Promise<AsyncIterable<string>> {
    return this.targetFs(target).streamText(target, signal)
  }

  override async readBytes(target: FsTarget, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array> {
    return this.targetFs(target).readBytes(target, signal, maxBytes)
  }

  override async readByteRange(
    target: FsTarget,
    range: { offset: number, length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    return this.targetFs(target).readByteRange(target, range, signal)
  }

  override async listDir(target: FsTarget, signal?: AbortSignal): Promise<FsDirEntry[]> {
    return this.targetFs(target).listDir(target, signal)
  }

  override async writeText(
    target: FsTarget,
    content: string,
    expected?: FsWriteIntent,
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsWriteOutcome> {
    return this.assertWritableTarget('write', target).writeText(target, content, expected, signal, sandboxPolicy)
  }

  override async editText(
    target: FsTarget,
    edit: FsEditRequest,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return this.assertWritableTarget('edit', target).editText(target, edit, expected, signal, sandboxPolicy)
  }

  override async patchText(
    target: FsTarget,
    hunks: readonly PatchHunk[],
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsEditOutcome> {
    return this.assertWritableTarget('patch', target).patchText(target, hunks, expected, signal, sandboxPolicy)
  }

  override async deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsDeleteOutcome> {
    return this.assertWritableTarget('delete', target).deleteFile(target, expected, signal, sandboxPolicy)
  }

  override async moveFile(
    source: FsTarget,
    destination: FsTarget,
    options: {
      hunks?: readonly PatchHunk[]
      expectedSource?: { version: FsVersion }
      expectedDestination?: FsWriteIntent
    },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<FsMoveOutcome> {
    const fs = this.assertWritableTarget('move', source)
    this.assertWritableTarget('move', destination)
    return fs.moveFile(source, destination, options, signal, sandboxPolicy)
  }
}

/**
 * Transparent Host-plane `SubprocessRuntime` proxy: zero-overhead passthrough
 * to `localSubprocess` for local sessions and seamless routing to the bound
 * cloud sandbox `SubprocessRuntime` otherwise.
 */
export class SandboxRoutingSubprocessRuntime extends SubprocessRuntime {
  private readonly localSubprocess: SubprocessRuntime
  private readonly resolveBinding: () => SandboxSessionRuntime | undefined

  constructor(
    ctx: Context,
    localSubprocess: SubprocessRuntime,
    resolveBinding: () => SandboxSessionRuntime | undefined,
  ) {
    super(ctx)
    this.localSubprocess = localSubprocess
    this.resolveBinding = resolveBinding
  }

  private targetSubprocess(): SubprocessRuntime {
    return this.resolveBinding()?.subprocess ?? this.localSubprocess
  }

  override resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.targetSubprocess().resolveExecutable(command, env, signal)
  }

  override terminalEnvironment(signal?: AbortSignal): Promise<SubprocessTerminalEnvironment> {
    return this.targetSubprocess().terminalEnvironment(signal)
  }

  override spawn(spec: SubprocessSpawnSpec): SubprocessHandle {
    return this.targetSubprocess().spawn(spec)
  }

  override spawnTerminal(spec: SubprocessTerminalSpawnSpec): Promise<SubprocessTerminalHandle> {
    return this.targetSubprocess().spawnTerminal(spec)
  }
}
