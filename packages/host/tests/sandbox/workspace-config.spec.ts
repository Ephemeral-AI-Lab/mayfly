/**
 * Unit tests for per-workspace `.mayfly/` config (`sandbox.json`), git-ignored
 * runtime state (`sandbox.state.json`), secret refusal, validation bounds,
 * atomic persistence, and global/workspace settings merging.
 *
 * @module
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as sandboxBarrel from '../../src/sandbox/index.ts'
import {
  MAYFLY_WORKSPACE_DIR,
  SANDBOX_CONFIG_FILENAME,
  SANDBOX_GITIGNORE_FILENAME,
  SANDBOX_STATE_FILENAME,
  deleteWorkspaceSandboxState,
  ensureWorkspaceMayflyDir,
  mergeWorkspaceSandboxSettings,
  normalizeWorkspaceRoot,
  readWorkspaceSandboxConfig,
  readWorkspaceSandboxState,
  workspaceMayflyDir,
  workspaceSandboxConfigPath,
  workspaceSandboxStatePath,
  writeWorkspaceSandboxConfig,
  writeWorkspaceSandboxState,
  type PersistedWorkspaceSandboxState,
} from '../../src/sandbox/workspace-config.ts'

const tempDirs: string[] = []

async function makeTempDir(prefix = 'mayfly-ws-cfg-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('workspace-config', () => {
  it('exports constants, barrel symbols, and normalized workspace paths', async () => {
    expect(MAYFLY_WORKSPACE_DIR).toBe('.mayfly')
    expect(SANDBOX_CONFIG_FILENAME).toBe('sandbox.json')
    expect(SANDBOX_STATE_FILENAME).toBe('sandbox.state.json')
    expect(SANDBOX_GITIGNORE_FILENAME).toBe('.gitignore')
    expect(sandboxBarrel.writeWorkspaceSandboxConfig).toBe(writeWorkspaceSandboxConfig)

    const root = await makeTempDir()
    const unnormalized = `${root}${path.sep}sub${path.sep}..`
    expect(normalizeWorkspaceRoot(unnormalized)).toBe(root)
    expect(workspaceMayflyDir(unnormalized)).toBe(path.join(root, '.mayfly'))
    expect(workspaceSandboxConfigPath(unnormalized)).toBe(path.join(root, '.mayfly', 'sandbox.json'))
    expect(workspaceSandboxStatePath(unnormalized)).toBe(path.join(root, '.mayfly', 'sandbox.state.json'))
  })

  it('creates .mayfly/.gitignore idempotently without clobbering user entries', async () => {
    const root = await makeTempDir()
    ensureWorkspaceMayflyDir(root)
    const gitignorePath = path.join(root, '.mayfly', '.gitignore')
    expect(await readFile(gitignorePath, 'utf8')).toBe('sandbox.state.json\n')

    // Calling again is an idempotent no-op
    ensureWorkspaceMayflyDir(root)
    expect(await readFile(gitignorePath, 'utf8')).toBe('sandbox.state.json\n')

    // Preserves existing lines without trailing newline
    await writeFile(gitignorePath, 'custom.log', 'utf8')
    ensureWorkspaceMayflyDir(root)
    expect(await readFile(gitignorePath, 'utf8')).toBe('custom.log\nsandbox.state.json\n')

    // Preserves existing lines with trailing newline
    await writeFile(gitignorePath, 'other.tmp\n', 'utf8')
    ensureWorkspaceMayflyDir(root)
    expect(await readFile(gitignorePath, 'utf8')).toBe('other.tmp\nsandbox.state.json\n')
  })

  it('writes, validates, and reads sandbox.json while refusing secret keys and ignoring bad fields on read', async () => {
    const root = await makeTempDir()
    expect(readWorkspaceSandboxConfig(root)).toBeNull()

    // Refuses secret keys
    expect(() => writeWorkspaceSandboxConfig(root, { apiKey: 'secret' } as never)).toThrow(/sensitive field/iu)
    expect(() => writeWorkspaceSandboxConfig(root, { E2B_API_KEY: 'secret' } as never)).toThrow(/sensitive field/iu)

    // Strict write validation rejects wrong types and out-of-bounds numbers
    expect(() => writeWorkspaceSandboxConfig(root, { template: 42 } as never)).toThrow(TypeError)
    expect(() => writeWorkspaceSandboxConfig(root, { idlePauseMs: 4_999 })).toThrow(RangeError)
    expect(() => writeWorkspaceSandboxConfig(root, { approvalHoldTimeoutMs: Number.NaN })).toThrow(RangeError)
    expect(() => writeWorkspaceSandboxConfig(root, { loopImageSizeGb: 0 })).toThrow(RangeError)

    // Valid write normalizes/trims strings, omits blanks/undefined, formats pretty JSON with trailing newline
    const written = writeWorkspaceSandboxConfig(root, {
      apiUrl: '  https://api.example.com  ',
      sandboxUrl: '   ',
      domain: 'cube.local',
      template: '  tpl-1  ',
      idlePauseMs: 90_000,
      approvalHoldTimeoutMs: 30_000,
      loopImageSizeGb: 24,
      ignoredExtra: 'ignored',
    } as never)
    expect(written).toEqual({
      apiUrl: 'https://api.example.com',
      domain: 'cube.local',
      template: 'tpl-1',
      idlePauseMs: 90_000,
      approvalHoldTimeoutMs: 30_000,
      loopImageSizeGb: 24,
    })

    const raw = await readFile(workspaceSandboxConfigPath(root), 'utf8')
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw).toContain('  "template": "tpl-1"')
    expect(readWorkspaceSandboxConfig(root)).toEqual(written)

    // Lenient read handles invalid JSON, non-object JSON, unknown/secret/invalid-bound fields
    await writeFile(workspaceSandboxConfigPath(root), '{broken', 'utf8')
    expect(readWorkspaceSandboxConfig(root)).toBeNull()

    await writeFile(workspaceSandboxConfigPath(root), '["not-an-object"]', 'utf8')
    expect(readWorkspaceSandboxConfig(root)).toBeNull()

    await writeFile(workspaceSandboxConfigPath(root), JSON.stringify({
      apiKey: 'leaked',
      unknown: true,
      apiUrl: 123,
      sandboxUrl: '',
      template: ' valid-tpl ',
      idlePauseMs: 1_000,
      approvalHoldTimeoutMs: 10_000,
      loopImageSizeGb: 0,
    }), 'utf8')
    expect(readWorkspaceSandboxConfig(root)).toEqual({
      template: 'valid-tpl',
      approvalHoldTimeoutMs: 10_000,
    })
  })

  it('persists, reads, validates, and deletes sandbox.state.json safely', async () => {
    const root = await makeTempDir()
    expect(readWorkspaceSandboxState(root)).toBeNull()

    const state: PersistedWorkspaceSandboxState = {
      version: 1,
      sandboxId: ' sbx-1 ',
      template: ' tpl-1 ',
      currentBranch: ' feat-1 ',
      publishedLayer: ' layer-1 ',
      storageTier: 'loop-ext4',
      state: 'running',
      updatedAt: '2026-11-27T00:00:00.000Z',
    }

    // Non-existent mock hostRoot is a safe no-op
    writeWorkspaceSandboxState('/non-existent-mock-mayfly-root/repo', state)
    expect(readWorkspaceSandboxState('/non-existent-mock-mayfly-root/repo')).toBeNull()

    writeWorkspaceSandboxConfig(root, { template: 'tpl-1' })
    writeWorkspaceSandboxState(root, state)
    expect(readWorkspaceSandboxState(root)).toEqual({
      version: 1,
      sandboxId: 'sbx-1',
      template: 'tpl-1',
      currentBranch: 'feat-1',
      publishedLayer: 'layer-1',
      storageTier: 'loop-ext4',
      state: 'running',
      updatedAt: '2026-11-27T00:00:00.000Z',
    })

    // Null optional fields
    writeWorkspaceSandboxState(root, {
      version: 1,
      sandboxId: 'sbx-2',
      template: null,
      currentBranch: 'work',
      publishedLayer: null,
      storageTier: null,
      state: 'paused',
      updatedAt: '2026-11-27T00:01:00.000Z',
    })
    expect(readWorkspaceSandboxState(root)).toEqual({
      version: 1,
      sandboxId: 'sbx-2',
      template: null,
      currentBranch: 'work',
      publishedLayer: null,
      storageTier: null,
      state: 'paused',
      updatedAt: '2026-11-27T00:01:00.000Z',
    })

    // Invalid JSON or invalid shape returns null
    await writeFile(workspaceSandboxStatePath(root), '{bad', 'utf8')
    expect(readWorkspaceSandboxState(root)).toBeNull()
    await writeFile(workspaceSandboxStatePath(root), JSON.stringify({ version: 2, sandboxId: 'x' }), 'utf8')
    expect(readWorkspaceSandboxState(root)).toBeNull()
    await writeFile(workspaceSandboxStatePath(root), JSON.stringify({
      version: 1,
      sandboxId: '',
      currentBranch: 'work',
      state: 'running',
      updatedAt: '2026-11-27T00:01:00.000Z',
    }), 'utf8')
    expect(readWorkspaceSandboxState(root)).toBeNull()
    await writeFile(workspaceSandboxStatePath(root), JSON.stringify({
      version: 1,
      sandboxId: 'sbx-3',
      template: '',
      currentBranch: 'work',
      publishedLayer: '',
      storageTier: 'invalid-tier',
      state: 'paused',
      updatedAt: '2026-11-27T00:01:00.000Z',
    }), 'utf8')
    expect(readWorkspaceSandboxState(root)).toEqual({
      version: 1,
      sandboxId: 'sbx-3',
      template: null,
      currentBranch: 'work',
      publishedLayer: null,
      storageTier: null,
      state: 'paused',
      updatedAt: '2026-11-27T00:01:00.000Z',
    })

    // Delete removes only sandbox.state.json, preserving sandbox.json and .gitignore
    deleteWorkspaceSandboxState(root)
    expect(readWorkspaceSandboxState(root)).toBeNull()
    expect(readWorkspaceSandboxConfig(root)).toEqual({ template: 'tpl-1' })
    expect(await readFile(path.join(root, '.mayfly', '.gitignore'), 'utf8')).toContain('sandbox.state.json')

    // Idempotent no-op when already absent
    deleteWorkspaceSandboxState(root)

    // Non-ENOENT errors propagate
    await mkdir(workspaceSandboxStatePath(root))
    expect(() => deleteWorkspaceSandboxState(root)).toThrow()
  })

  it('merges global settings with non-empty workspace overrides', () => {
    const merged = mergeWorkspaceSandboxSettings(
      {
        apiUrl: 'https://global-api.example.com',
        sandboxUrl: 'https://global-sbx.example.com',
        domain: 'e2b.app',
        template: 'base',
        idlePauseMs: 60_000,
        approvalHoldTimeoutMs: 45_000,
        loopImageSizeGb: 16,
      },
      {
        apiUrl: '  https://ws-api.example.com ',
        sandboxUrl: '',
        template: 'ws-template',
        idlePauseMs: 120_000,
      },
    )
    expect(merged).toEqual({
      apiUrl: 'https://ws-api.example.com',
      sandboxUrl: 'https://global-sbx.example.com',
      domain: 'e2b.app',
      template: 'ws-template',
      idlePauseMs: 120_000,
      approvalHoldTimeoutMs: 45_000,
      loopImageSizeGb: 16,
    })

    expect(mergeWorkspaceSandboxSettings({}, null)).toEqual({})
    expect(mergeWorkspaceSandboxSettings({ domain: '   ', idlePauseMs: Number.NaN }, undefined)).toEqual({})
  })
})
