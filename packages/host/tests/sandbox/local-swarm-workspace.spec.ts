/**
 * Unit tests for `LocalSwarmWorkspaceManager` (`workspace: "share"` Git
 * worktrees and `workspace: "branch"` repository/directory clones), covering
 * real Git repositories, monorepo subdirectories, non-Git directories, error
 * rollbacks, and full cleanup on kill / session release / service dispose.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  LocalSwarmWorkspaceError,
  LocalSwarmWorkspaceManager,
} from '../../src/sandbox/local-swarm-workspace.ts'

const trackedTempDirs: string[] = []

async function makeTempDir(prefix = 'mayfly-local-swarm-test-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  trackedTempDirs.push(dir)
  return dir
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', [...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'bot@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.com',
      GIT_TERMINAL_PROMPT: '0',
    },
  }).trim()
}

async function initCommittedGitRepo(): Promise<string> {
  const repoDir = await makeTempDir('mayfly-swarm-git-')
  git(repoDir, ['init', '-b', 'main'])
  await mkdir(path.join(repoDir, 'packages', 'pkg-a'), { recursive: true })
  await writeFile(path.join(repoDir, 'README.md'), '# Root\n', 'utf8')
  await writeFile(path.join(repoDir, 'packages', 'pkg-a', 'index.ts'), 'export const v = 1\n', 'utf8')
  git(repoDir, ['add', '.'])
  git(repoDir, ['commit', '-m', 'init'])
  return repoDir
}

afterEach(async () => {
  while (trackedTempDirs.length > 0) {
    const dir = trackedTempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('LocalSwarmWorkspaceManager', () => {
  it('creates isolated Git worktrees for "share" (including subdirectories), supports git merge, and cleans up on release', async () => {
    const repoDir = await initCommittedGitRepo()
    const subDir = path.join(repoDir, 'packages', 'pkg-a')
    const manager = new LocalSwarmWorkspaceManager()

    const liveController = new AbortController()
    const allocated = await manager.allocateWorkerWorkspace({
      rootSessionId: 'root-git-1',
      childSessionId: 'child-12345678-aaaa',
      rosterName: 'solver-a',
      mode: 'share',
      parentCwd: subDir,
      signal: liveController.signal,
    })

    const abortedController = new AbortController()
    abortedController.abort()
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'root-git-1',
        childSessionId: 'aborted-child',
        rosterName: 'aborted-worker',
        mode: 'share',
        parentCwd: subDir,
        signal: abortedController.signal,
      }),
    ).rejects.toThrow()

    expect(allocated.mode).toBe('share')
    expect(allocated.branch).toBe('swarm/solver-a-child123')
    expect(allocated.cwd.endsWith(path.join('packages', 'pkg-a'))).toBe(true)
    expect(existsSync(allocated.checkoutRoot)).toBe(true)
    expect(manager.getWorkerWorkspace('child-12345678-aaaa')).toEqual(allocated)
    expect(manager.getSessionBaseDir('root-git-1')).toBeDefined()

    // Worker edits and commits inside its isolated worktree without touching parent working tree
    await writeFile(path.join(allocated.cwd, 'index.ts'), 'export const v = 2\n', 'utf8')
    expect(await readFile(path.join(subDir, 'index.ts'), 'utf8')).toBe('export const v = 1\n')
    git(allocated.checkoutRoot, ['add', '.'])
    git(allocated.checkoutRoot, ['commit', '-m', 'worker update'])

    // Coordinator merges worker branch into main working copy BEFORE killing worker
    git(repoDir, ['merge', '--no-edit', allocated.branch!])
    expect(await readFile(path.join(subDir, 'index.ts'), 'utf8')).toBe('export const v = 2\n')

    // Release worker removes worktree directory
    await manager.releaseWorkerWorkspace('child-12345678-aaaa')
    expect(existsSync(allocated.checkoutRoot)).toBe(false)
    expect(manager.getWorkerWorkspace('child-12345678-aaaa')).toBeUndefined()
    // Repeat release is a safe no-op
    await manager.releaseWorkerWorkspace('child-12345678-aaaa')

    // Re-allocating the exact same branch name fails cleanly with ALLOCATION_FAILED
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'root-git-1',
        childSessionId: 'child-12345678-aaaa',
        rosterName: 'solver-a',
        mode: 'share',
        parentCwd: repoDir,
      }),
    ).rejects.toMatchObject({ code: 'ALLOCATION_FAILED' })

    const baseDir = manager.getSessionBaseDir('root-git-1')!
    await manager.dispose()
    expect(existsSync(baseDir)).toBe(false)
    await manager.dispose()

    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'root-git-1',
        childSessionId: 'after-dispose',
        rosterName: 'w',
        mode: 'share',
        parentCwd: repoDir,
      }),
    ).rejects.toThrow('disposed')
  })

  it('rejects "share" in non-Git or uncommitted Git directories and supports "branch" clones and directory copies', async () => {
    const plainDir = await makeTempDir('mayfly-swarm-plain-')
    await mkdir(path.join(plainDir, 'node_modules', 'dep'), { recursive: true })
    await mkdir(path.join(plainDir, '.mayfly'), { recursive: true })
    await writeFile(path.join(plainDir, 'app.txt'), 'hello\n', 'utf8')
    await writeFile(path.join(plainDir, 'node_modules', 'dep', 'x.js'), '1\n', 'utf8')
    await writeFile(path.join(plainDir, '.mayfly', 'sandbox.json'), '{}\n', 'utf8')

    const emptyGitDir = await makeTempDir('mayfly-swarm-emptygit-')
    git(emptyGitDir, ['init', '-b', 'main'])

    const manager = new LocalSwarmWorkspaceManager()

    // "share" rejected on plain non-Git directory and uncommitted git init
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'r1',
        childSessionId: 'c1',
        rosterName: 'w1',
        mode: 'share',
        parentCwd: plainDir,
      }),
    ).rejects.toBeInstanceOf(LocalSwarmWorkspaceError)
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'r1',
        childSessionId: 'c2',
        rosterName: 'w2',
        mode: 'share',
        parentCwd: emptyGitDir,
      }),
    ).rejects.toMatchObject({ code: 'GIT_REQUIRED' })

    // "branch" on non-Git directory copies workspace files while excluding node_modules and .mayfly
    const copied = await manager.allocateWorkerWorkspace({
      rootSessionId: 'r1',
      childSessionId: '---',
      rosterName: 'copy-worker',
      mode: 'branch',
      parentCwd: plainDir,
    })
    expect(copied.mode).toBe('branch')
    expect(copied.branch).toBeNull()
    expect(copied.repoRoot).toBeNull()
    expect(await readFile(path.join(copied.cwd, 'app.txt'), 'utf8')).toBe('hello\n')
    expect(existsSync(path.join(copied.cwd, 'node_modules'))).toBe(false)
    expect(existsSync(path.join(copied.cwd, '.mayfly'))).toBe(false)

    // "branch" on Git repository clones onto isolated branch (both repo root and subdirectory cwd) + clone error rollback
    const repoDir = await initCommittedGitRepo()
    const rootCloned = await manager.allocateWorkerWorkspace({
      rootSessionId: 'r2',
      childSessionId: 'root-clone-1',
      rosterName: 'root-cloner',
      mode: 'branch',
      parentCwd: repoDir,
    })
    expect(rootCloned.cwd).toBe(rootCloned.checkoutRoot)

    const cloned = await manager.allocateWorkerWorkspace({
      rootSessionId: 'r2',
      childSessionId: 'clone-9999',
      rosterName: 'clone-worker',
      mode: 'branch',
      parentCwd: path.join(repoDir, 'packages', 'pkg-a'),
    })
    expect(cloned.mode).toBe('branch')
    expect(cloned.branch).toBe('swarm/clone-worker-clone999')
    expect(cloned.cwd.endsWith(path.join('packages', 'pkg-a'))).toBe(true)
    expect(git(cloned.checkoutRoot, ['branch', '--show-current'])).toBe('swarm/clone-worker-clone999')

    // Pre-existing non-empty checkoutRoot triggers git clone failure & rollback
    const r2Base = manager.getSessionBaseDir('r2')!
    await mkdir(path.join(r2Base, 'collide-clone111'), { recursive: true })
    await writeFile(path.join(r2Base, 'collide-clone111', 'conflict.txt'), 'x\n', 'utf8')
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'r2',
        childSessionId: 'clone111',
        rosterName: 'collide',
        mode: 'branch',
        parentCwd: repoDir,
      }),
    ).rejects.toThrow('Failed to clone repository')

    // Pre-existing regular file at checkoutRoot triggers directory copy failure & rollback
    const r1Base = manager.getSessionBaseDir('r1')!
    await writeFile(path.join(r1Base, 'badcopy-copy1111'), 'blocking-file\n', 'utf8')
    await expect(
      manager.allocateWorkerWorkspace({
        rootSessionId: 'r1',
        childSessionId: 'copy1111',
        rosterName: 'badcopy',
        mode: 'branch',
        parentCwd: plainDir,
      }),
    ).rejects.toThrow('Failed to copy directory')

    // Deleting worktree checkout manually before releaseWorkerWorkspace exercises ignoreRejection cleanly
    const earlyRemoved = await manager.allocateWorkerWorkspace({
      rootSessionId: 'r2',
      childSessionId: 'early-2222',
      rosterName: 'early',
      mode: 'share',
      parentCwd: repoDir,
    })
    await rm(earlyRemoved.checkoutRoot, { recursive: true, force: true })
    await rm(repoDir, { recursive: true, force: true })
    await manager.releaseWorkerWorkspace('early-2222')

    await manager.releaseSession('unknown-session')
    await manager.releaseSession('r1')
    expect(existsSync(copied.checkoutRoot)).toBe(false)
    await manager.dispose()
    expect(existsSync(cloned.checkoutRoot)).toBe(false)
  })
})
