/**
 * Local Host workspace isolation (`workspace: "share"` Git worktrees and
 * `workspace: "branch"` repository/directory clones) for Swarm Mode on
 * non-cloud presets (`standard`, `mayfly-cordis`, `cordis`, `ptc`).
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/local-swarm-workspace
 */

import { execFile } from 'node:child_process'
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

/** Sanitized Git environment variables preventing parent repo/index leakage. */
const SANITIZED_GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_CEILING_DIRECTORIES',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_REPLACE_REF_BASE',
  'GIT_ATTR_SOURCE',
] as const

const DIRECTORY_COPY_EXCLUDES = new Set(['.git', 'node_modules', '.mayfly'])
const GIT_TIMEOUT_MS = 60_000
const GIT_MAX_BUFFER_BYTES = 4 * 1024 * 1024

/** Isolated local checkout metadata allocated for one Swarm worker. */
export interface LocalWorkerWorkspaceRecord {
  readonly rootSessionId: string
  readonly childSessionId: string
  readonly rosterName: string
  readonly mode: 'share' | 'branch'
  readonly cwd: string
  readonly checkoutRoot: string
  readonly repoRoot: string | null
  readonly branch: string | null
}

/** Parameters for allocating an isolated local workspace for a Swarm worker. */
export interface AllocateLocalWorkerWorkspaceOptions {
  readonly rootSessionId: string
  readonly childSessionId: string
  readonly rosterName: string
  readonly mode: 'share' | 'branch'
  readonly parentCwd: string
  readonly signal?: AbortSignal | undefined
}

/** Error raised when a local Git worktree or clone workspace cannot be created. */
export class LocalSwarmWorkspaceError extends Error {
  readonly code: 'GIT_REQUIRED' | 'ALLOCATION_FAILED'

  constructor(code: 'GIT_REQUIRED' | 'ALLOCATION_FAILED', message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'LocalSwarmWorkspaceError'
    this.code = code
  }
}

function buildGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_NO_LAZY_FETCH: '1',
  }
  for (const key of SANITIZED_GIT_ENV_KEYS) {
    delete env[key]
  }
  return env
}

function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<{ readonly stdout: string, readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...args],
      {
        cwd,
        env: buildGitEnv(),
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        signal,
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim() || error.message
          reject(new Error(detail, { cause: error }))
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

async function probeGitRepoWithCommit(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const top = await runGit(cwd, ['rev-parse', '--show-toplevel'], signal)
    const repoRoot = await realpath(top.stdout.trim())
    await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], signal)
    return repoRoot
  } catch {
    return null
  }
}

function buildWorkerSlug(rosterName: string, childSessionId: string): string {
  const shortId = childSessionId.replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8).toLowerCase() || 'worker'
  return `${rosterName}-${shortId}`
}

function ignoreRejection(): undefined {
  return undefined
}

function formatErrorMessage(error: unknown): string {
  return (error as Error).message
}

function shouldCopyEntry(rootDir: string, candidatePath: string): boolean {
  if (candidatePath === rootDir) return true
  const base = path.basename(candidatePath)
  return !DIRECTORY_COPY_EXCLUDES.has(base)
}

/**
 * Manages temporary local Git worktrees (`workspace: "share"`) and directory/Git
 * clones (`workspace: "branch"`) owned by local Swarm sessions.
 */
export class LocalSwarmWorkspaceManager {
  private readonly sessionBaseDirs = new Map<string, Promise<string>>()
  private readonly resolvedBaseDirs = new Map<string, string>()
  private readonly workers = new Map<string, LocalWorkerWorkspaceRecord>()
  private disposed = false

  /** Allocate an isolated local `share` (Git worktree) or `branch` (clone/copy) directory. */
  async allocateWorkerWorkspace(
    options: AllocateLocalWorkerWorkspaceOptions,
  ): Promise<LocalWorkerWorkspaceRecord> {
    if (this.disposed) {
      throw new LocalSwarmWorkspaceError('ALLOCATION_FAILED', 'LocalSwarmWorkspaceManager has been disposed')
    }
    options.signal?.throwIfAborted()

    const canonicalParentCwd = await realpath(options.parentCwd)
    const baseDir = await this.ensureSessionBaseDir(options.rootSessionId)
    const slug = buildWorkerSlug(options.rosterName, options.childSessionId)
    const checkoutRoot = path.join(baseDir, slug)
    const repoRoot = await probeGitRepoWithCommit(canonicalParentCwd, options.signal)

    if (options.mode === 'share') {
      if (repoRoot === null) {
        throw new LocalSwarmWorkspaceError(
          'GIT_REQUIRED',
          'workspace "share" requires a local Git repository with at least one commit; omit workspace (defaults to "inherit") or use workspace: "branch" instead',
        )
      }
      const branch = `swarm/${slug}`
      const relSubdir = path.relative(repoRoot, canonicalParentCwd)
      try {
        await runGit(
          repoRoot,
          [
            '-c', 'filter.lfs.smudge=',
            '-c', 'filter.lfs.process=',
            '-c', 'filter.lfs.required=false',
            'worktree', 'add', '-b', branch, checkoutRoot, 'HEAD',
          ],
          options.signal,
        )
      } catch (error) {
        await rm(checkoutRoot, { recursive: true, force: true }).catch(ignoreRejection)
        throw new LocalSwarmWorkspaceError(
          'ALLOCATION_FAILED',
          `Failed to create Git worktree for worker "${options.rosterName}": ${formatErrorMessage(error)}`,
          { cause: error },
        )
      }
      const workerCwd = relSubdir === '' ? checkoutRoot : path.join(checkoutRoot, relSubdir)
      const record: LocalWorkerWorkspaceRecord = {
        rootSessionId: options.rootSessionId,
        childSessionId: options.childSessionId,
        rosterName: options.rosterName,
        mode: 'share',
        cwd: workerCwd,
        checkoutRoot,
        repoRoot,
        branch,
      }
      this.workers.set(options.childSessionId, record)
      return record
    }

    if (repoRoot !== null) {
      const branch = `swarm/${slug}`
      const relSubdir = path.relative(repoRoot, canonicalParentCwd)
      try {
        await runGit(
          repoRoot,
          [
            '-c', 'filter.lfs.smudge=',
            '-c', 'filter.lfs.process=',
            '-c', 'filter.lfs.required=false',
            'clone', '--quiet', '--local', '--no-hardlinks', repoRoot, checkoutRoot,
          ],
          options.signal,
        )
        await runGit(checkoutRoot, ['checkout', '-q', '-b', branch], options.signal)
      } catch (error) {
        await rm(checkoutRoot, { recursive: true, force: true }).catch(ignoreRejection)
        throw new LocalSwarmWorkspaceError(
          'ALLOCATION_FAILED',
          `Failed to clone repository for worker "${options.rosterName}": ${formatErrorMessage(error)}`,
          { cause: error },
        )
      }
      const workerCwd = relSubdir === '' ? checkoutRoot : path.join(checkoutRoot, relSubdir)
      const record: LocalWorkerWorkspaceRecord = {
        rootSessionId: options.rootSessionId,
        childSessionId: options.childSessionId,
        rosterName: options.rosterName,
        mode: 'branch',
        cwd: workerCwd,
        checkoutRoot,
        repoRoot,
        branch,
      }
      this.workers.set(options.childSessionId, record)
      return record
    }

    try {
      await cp(canonicalParentCwd, checkoutRoot, {
        recursive: true,
        verbatimSymlinks: true,
        filter: src => shouldCopyEntry(canonicalParentCwd, src),
      })
    } catch (error) {
      await rm(checkoutRoot, { recursive: true, force: true }).catch(ignoreRejection)
      throw new LocalSwarmWorkspaceError(
        'ALLOCATION_FAILED',
        `Failed to copy directory for worker "${options.rosterName}": ${formatErrorMessage(error)}`,
        { cause: error },
      )
    }
    const record: LocalWorkerWorkspaceRecord = {
      rootSessionId: options.rootSessionId,
      childSessionId: options.childSessionId,
      rosterName: options.rosterName,
      mode: 'branch',
      cwd: checkoutRoot,
      checkoutRoot,
      repoRoot: null,
      branch: null,
    }
    this.workers.set(options.childSessionId, record)
    return record
  }

  /** Read the allocated local workspace record for a worker Session, if any. */
  getWorkerWorkspace(childSessionId: string): LocalWorkerWorkspaceRecord | undefined {
    return this.workers.get(childSessionId)
  }

  /** Read the resolved temp base directory allocated for a root Session, if any. */
  getSessionBaseDir(rootSessionId: string): string | undefined {
    return this.resolvedBaseDirs.get(rootSessionId)
  }

  /** Remove one worker's isolated local worktree or clone directory. */
  async releaseWorkerWorkspace(childSessionId: string, signal?: AbortSignal): Promise<void> {
    const record = this.workers.get(childSessionId)
    if (record === undefined) return
    this.workers.delete(childSessionId)
    if (record.mode === 'share') {
      await runGit(record.repoRoot!, ['worktree', 'remove', '--force', '--', record.checkoutRoot], signal)
        .catch(ignoreRejection)
      await runGit(record.repoRoot!, ['worktree', 'prune'], signal)
        .catch(ignoreRejection)
    }
    await rm(record.checkoutRoot, { recursive: true, force: true }).catch(ignoreRejection)
  }

  /** Remove all isolated worker checkouts and the temp base directory for a root Session. */
  async releaseSession(rootSessionId: string): Promise<void> {
    const pendingBase = this.sessionBaseDirs.get(rootSessionId)
    this.sessionBaseDirs.delete(rootSessionId)
    this.resolvedBaseDirs.delete(rootSessionId)

    const matchingWorkerIds = [...this.workers.values()]
      .filter(item => item.rootSessionId === rootSessionId)
      .map(item => item.childSessionId)
    for (const workerId of matchingWorkerIds) {
      await this.releaseWorkerWorkspace(workerId)
    }

    if (pendingBase !== undefined) {
      const baseDir = await pendingBase
      this.resolvedBaseDirs.delete(rootSessionId)
      await rm(baseDir, { recursive: true, force: true }).catch(ignoreRejection)
    }
  }

  /** Dispose all tracked local Swarm workspaces across all Sessions. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const sessionIds = new Set<string>([
      ...this.sessionBaseDirs.keys(),
      ...[...this.workers.values()].map(w => w.rootSessionId),
    ])
    for (const rootId of sessionIds) {
      await this.releaseSession(rootId)
    }
  }

  private ensureSessionBaseDir(rootSessionId: string): Promise<string> {
    const existing = this.sessionBaseDirs.get(rootSessionId)
    if (existing !== undefined) return existing
    const creation = (async () => {
      const rawDir = await mkdtemp(path.join(os.tmpdir(), 'mayfly-swarm-'))
      const canonicalDir = await realpath(rawDir)
      this.resolvedBaseDirs.set(rootSessionId, canonicalDir)
      return canonicalDir
    })()
    this.sessionBaseDirs.set(rootSessionId, creation)
    return creation
  }
}
