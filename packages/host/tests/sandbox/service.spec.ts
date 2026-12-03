/**
 * Unit tests for MayflySandboxService: passive sandboxStatus, explicit
 * sandboxAction (wake/pause/import/export-preview/export-apply/rebuild),
 * streaming tool-call prewarm, turn-end workspaceCommit, approval 45s lease
 * expiry, gitStatus zero-wake bypass, branch_* tool wiring, subagent runtime
 * isolation, and Fiber unload / stale-generation cleanup.
 *
 * @module
 */

import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as sandboxPresetPlugin from '../../src/sandbox-preset.ts'
import * as sandboxBarrel from '../../src/sandbox/index.ts'
import type {
  SandboxDriver,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxInstance,
} from '../../src/sandbox/contracts.ts'
import { MAX_DIFF_INPUT_BYTES, createImportTarGz, extractTarGzEntries, sha256Hex } from '../../src/sandbox/import-export.ts'
import {
  LAYERFS_RESULT_SENTINEL,
  LayerFsBridge,
} from '../../src/sandbox/layerfs-bridge.ts'
import {
  HOST_BASE_BRANCH,
  MAYFLY_CLOUD_PRESET_ID,
  MayflySandboxService,
  emptySandboxStatus,
  resolveSharedStagingDir,
} from '../../src/sandbox/service.ts'
import {
  BranchPermissionError,
  SANDBOX_PROMPT_CONTEXT_NAME,
  SANDBOX_PROMPT_SECTION_NAME,
  type SandboxAssembleContextLike,
  type SandboxSystemPromptLike,
} from '../../src/sandbox/tools.ts'
import { SANDBOX_TRANSFER_TOOL_NAMES, SandboxTransferError } from '../../src/sandbox/transfer-tools.ts'
import {
  readWorkspaceSandboxConfig,
  readWorkspaceSandboxState,
  workspaceSandboxConfigPath,
  workspaceSandboxStatePath,
  writeWorkspaceSandboxConfig,
  writeWorkspaceSandboxState,
} from '../../src/sandbox/workspace-config.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'mayfly-sbx-svc-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  vi.useRealTimers()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function okRpc(result: unknown): SandboxExecResult {
  return {
    exitCode: 0,
    stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: true, result })}\n`,
    stderr: '',
    timedOut: false,
    aborted: false,
  }
}

function makeFakeDriver(options: {
  preservesFuse?: boolean
  mountPathPrefix?: string
  onRpc?: (action: string, params: Record<string, unknown>) => unknown
} = {}): {
  driver: SandboxDriver
  createdCount: () => number
  pausedCount: () => number
  execLog: SandboxExecRequest[]
  uploads: Array<{ path: string, size: number }>
} {
  let seq = 0
  let paused = 0
  const execLog: SandboxExecRequest[] = []
  const uploads: Array<{ path: string, size: number }> = []
  const mountPathPrefix = options.mountPathPrefix ?? '/var/lib/layerfs/sbx/workspaces'

  const knownBranches = new Set<string>(['main'])

  const instance = (id: string): SandboxInstance => ({
    id,
    driver: 'e2b',
    template: 'base',
    createdAt: Date.now(),
  })

  const driver: SandboxDriver = {
    kind: 'e2b',
    capabilities: {
      pauseResume: true,
      preservesMemoryAcrossPause: true,
      preservesFuseAcrossPause: options.preservesFuse ?? true,
      supportsFileTransfer: true,
    },
    async create() {
      seq += 1
      return instance(`sbx-${String(seq)}`)
    },
    async connect(id) {
      return instance(id)
    },
    async pause() {
      paused += 1
    },
    async kill() {},
    async exec(_inst, req) {
      execLog.push(req)
      if (req.command.includes('MAYFLY_STORAGE_TIER')) {
        return { exitCode: 0, stdout: 'MAYFLY_STORAGE_TIER=loop-ext4\n', stderr: '', timedOut: false, aborted: false }
      }
      if (
        req.command.includes('chmod 0700')
        || req.command.includes('fstrim')
        || req.command.includes('tar -xzf')
        || req.command.includes('tar --no-same-owner -xzf')
        || req.command.includes('tar -czf')
        || req.command.includes('cp -a')
      ) {
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
      }
      if (req.stdin !== undefined) {
        const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
        if (options.onRpc !== undefined) {
          const custom = options.onRpc(parsed.action, parsed.params)
          if (custom !== undefined) return okRpc(custom)
        }
        switch (parsed.action) {
          case 'ensureInitialized': return okRpc({ initialized: true })
          case 'workspaceMount': {
            const wsName = String(parsed.params['workspaceName'])
            const mountPath = mountPathPrefix === '' ? '' : `${mountPathPrefix}/${wsName}`
            return okRpc({ ws: `main:${wsName}`, path: mountPath })
          }
          case 'workspaceUnmount': return okRpc({})
          case 'workspaceCommit': return okRpc({ id: 'c-commit', message: parsed.params['message'] })
          case 'branchFork': {
            const forkedName = String(parsed.params['name'])
            knownBranches.add(forkedName)
            return okRpc({ name: forkedName, head: 'c1', base: 'c1', isMain: false, workspace: null })
          }
          case 'branchList': return okRpc({
            branches: [...knownBranches].map(name => ({
              name,
              head: 'c1',
              base: name === 'main' ? null : 'c1',
              isMain: name === 'main',
              workspace: name === 'main' ? 'main:ws-root' : null,
            })),
          })
          case 'branchDiff': return okRpc({
            files: [
              { path: 'added.txt', status: 'added' },
              { path: 'remove.txt', status: 'deleted' },
            ],
            patch: 'diff --git a/added.txt',
          })
          case 'branchMerge': {
            if (typeof parsed.params['into'] === 'string' && parsed.params['into'] !== '') {
              knownBranches.add(parsed.params['into'])
            }
            return okRpc({ commit: 'c-merge', summary: 'merged ok' })
          }
          case 'branchRewind': return okRpc({ commit: parsed.params['toCommit'] })
          case 'branchPublish': return okRpc({ layer: 'layer-42', commit: 'c-pub' })
          case 'workspaceFileOp': {
            const op = parsed.params['opPayload'] as { op: string }
            if (op.op === 'read') {
              return okRpc({ content: Buffer.from('exported-content', 'utf8').toString('base64'), encoding: 'base64', size: 16 })
            }
            return okRpc({})
          }
          default: return okRpc({})
        }
      }
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
    },
    async uploadBytes(_inst, remotePath, bytes) {
      uploads.push({ path: remotePath, size: bytes.byteLength })
    },
    async downloadBytes() {
      return new Uint8Array()
    },
    getPortUrl(inst, port) {
      return `https://${String(port)}-${inst.id}.e2b.app`
    },
  }

  return {
    driver,
    createdCount: () => seq,
    pausedCount: () => paused,
    execLog,
    uploads,
  }
}

function makeToolRunContext(agent: Agent): ToolRunContext {
  return {
    callId: 'c1' as ToolRunContext['callId'],
    rootCallId: 'c1' as ToolRunContext['rootCallId'],
    name: 'branch',
    arguments: {},
    agent,
    signal: new AbortController().signal,
    token: Symbol('t') as ToolRunContext['token'],
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  }
}

describe('MayflySandboxService', () => {
  it('exports full sandbox surface from barrel and returns passive emptySandboxStatus for unbound sessions', () => {
    expect(sandboxBarrel.MayflySandboxService).toBe(MayflySandboxService)
    expect(emptySandboxStatus()).toEqual({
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
      hostRoot: null,
      workspaceConfigPath: null,
      workspaceConfig: null,
    })
  })

  it('handles wake, pause, import, export-preview, guarded export-apply, rebuild, gitStatus bypass, and branch_* tools', async () => {
    const hostRoot = await makeTempDir()
    await writeFile(path.join(hostRoot, 'seed.txt'), 'initial')
    await writeFile(path.join(hostRoot, 'remove.txt'), 'old')

    const registeredTools = new Map<string, { def: ToolDefinition, opts?: ToolRegistrationOptions }>()
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
    const ctx = new Context()
    ctx.provide('tools', {
      register(def: ToolDefinition, opts?: ToolRegistrationOptions) {
        registeredTools.set(def.name, { def, ...(opts === undefined ? {} : { opts }) })
        return () => { registeredTools.delete(def.name) }
      },
    } as never)
    const mainAgent = { id: 'sess-1' as SessionId } as Agent
    ctx.provide('agents', {
      currentInitiator: () => mainAgent,
    } as never)

    const origOn = ctx.on.bind(ctx)
    ;(ctx as unknown as { on: (name: string, fn: (...args: unknown[]) => void) => () => void }).on = (name, fn) => {
      if (name === 'agent/assistant-stream' || name === 'agent/turn-end' || name === 'session/event') {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {
          const cur = listeners.get(name)
          if (cur !== undefined) listeners.set(name, cur.filter(item => item !== fn))
        }
      }
      return origOn(name as never, fn as never)
    }

    const fake = makeFakeDriver({ preservesFuse: false })
    const service = new MayflySandboxService(ctx, {
      driverFactory: () => fake.driver,
      gitStatusRunner: async () => false,
    })

    // Passive status on unbound session never wakes
    expect(service.getStatus('sess-1').enabled).toBe(false)
    expect(service.shouldBypassGitProbe('sess-1')).toBe(false)
    expect(fake.createdCount()).toBe(0)

    const bound = service.bindSession({
      sessionId: 'sess-1',
      hostRoot,
      agent: mainAgent,
      driver: fake.driver,
      idlePauseMs: 60_000,
      approvalHoldTimeoutMs: 45_000,
    })
    // Idempotent re-bind returns same entry
    expect(service.bindSession({ sessionId: 'sess-1', hostRoot, agent: mainAgent })).toBe(bound)
    expect(service.isSessionBound('sess-1')).toBe(true)
    expect(service.resolveSessionRuntime()?.binding.sessionId).toBe('sess-1')

    // Cold session bypasses git probe with zero wake
    expect(service.shouldBypassGitProbe('sess-1')).toBe(true)
    const cachedGit = { branch: 'main', dirty: false, ahead: 0, behind: 0, diffAdded: 0, diffDeleted: 0 }
    service.setCachedGitStatus('sess-1', cachedGit)
    expect(service.getCachedGitStatus('sess-1')).toEqual(cachedGit)
    expect(fake.createdCount()).toBe(0)

    const sig = new AbortController().signal

    // Wake -> runs onCreated (storage mount -> loop-ext4 + ensureInitialized + fork work + workspaceMount)
    const wakeRes = await service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'wake' }, sig)
    expect(wakeRes.status).toMatchObject({
      enabled: true, state: 'running', sandboxId: 'sbx-1', storageTier: 'loop-ext4', currentBranch: 'work',
    })
    expect(bound.workspaceMountPath).toBe('/var/lib/layerfs/sbx/workspaces/ws-root')
    expect(bound.mapper.sandboxRoot).toBe('/var/lib/layerfs/sbx/workspaces/ws-root')
    expect(service.shouldBypassGitProbe('sess-1')).toBe(false)

    // Execute all 6 branch_* tools + 2 sandbox_* transfer tools + 4 swarm tools registered on ctx.tools
    expect(registeredTools.size).toBe(12)
    for (const transferTool of SANDBOX_TRANSFER_TOOL_NAMES) {
      expect(registeredTools.has(transferTool)).toBe(true)
    }
    await registeredTools.get('branch_list')!.def.execute({ includeCommits: false }, makeToolRunContext(mainAgent))
    await registeredTools.get('branch_diff')!.def.execute({ from: 'main', to: 'work' }, makeToolRunContext(mainAgent))
    const checkout = await registeredTools.get('branch_checkout')!.def.execute({ branch: 'feat-1', create: true }, makeToolRunContext(mainAgent))
    expect(checkout).toMatchObject({ branch: 'feat-1', previousBranch: 'work', created: true })
    await registeredTools.get('branch_checkout')!.def.execute({ branch: 'work', create: false }, makeToolRunContext(mainAgent))
    await registeredTools.get('branch_merge')!.def.execute({ source: 'feat-1', target: 'main', into: 'merged-feat' }, makeToolRunContext(mainAgent))
    await registeredTools.get('branch_merge')!.def.execute({ source: 'feat-1', target: 'main' }, makeToolRunContext(mainAgent))
    await registeredTools.get('branch_rewind')!.def.execute({ branch: 'feat-1', toCommit: 'c1' }, makeToolRunContext(mainAgent))
    await registeredTools.get('branch_publish')!.def.execute({ branch: 'feat-1' }, makeToolRunContext(mainAgent))
    expect(service.getStatus('sess-1').publishedLayer).toBe('layer-42')
    // Immutable main & host-base rejected upfront BEFORE unmounting active workspace
    const unmountsBefore = fake.execLog.filter(r => r.stdin?.includes('"workspaceUnmount"')).length
    for (const immutable of ['main', ' main ', HOST_BASE_BRANCH, ` ${HOST_BASE_BRANCH} `]) {
      await expect(registeredTools.get('branch_checkout')!.def.execute({ branch: immutable, create: false }, makeToolRunContext(mainAgent)))
        .rejects.toBeInstanceOf(BranchPermissionError)
      await expect(registeredTools.get('branch_merge')!.def.execute({ source: 'feat-1', target: 'work', into: immutable }, makeToolRunContext(mainAgent)))
        .rejects.toBeInstanceOf(BranchPermissionError)
      await expect(registeredTools.get('branch_rewind')!.def.execute({ branch: immutable, toCommit: 'c1' }, makeToolRunContext(mainAgent)))
        .rejects.toBeInstanceOf(BranchPermissionError)
      await expect(registeredTools.get('branch_publish')!.def.execute({ branch: immutable }, makeToolRunContext(mainAgent)))
        .rejects.toBeInstanceOf(BranchPermissionError)
    }
    expect(fake.execLog.filter(r => r.stdin?.includes('"workspaceUnmount"')).length).toBe(unmountsBefore)
    // Unbound agent visibility check via `when`
    const otherAgent = { id: 'unbound-agent' as SessionId } as Agent
    expect(registeredTools.get('branch_list')!.opts?.when?.({
      agent: otherAgent,
      modelSelection: { provider: 'p', model: 'm' },
      signal: sig,
    })).toBe(false)

    // Subagent branch spawn + runtime resolution + real mountPath mapper + tool binding + turn-end commit
    const subAgent = { id: 'sub-1' as SessionId } as Agent
    const subBinding = await bound.subagents.onSubagentSpawn({
      parentBinding: service.resolveSessionRuntime('sess-1')!.binding,
      childAgent: subAgent,
      childLabel: 'worker',
    })
    expect(service.isSessionBound('sub-1')).toBe(true)
    const subRuntime = service.resolveSessionRuntime('sub-1')
    expect(subRuntime?.binding.branchName).toBe(subBinding.branchName)
    expect(subRuntime?.fileSystem.processPathFromHostPath(path.join(hostRoot, 'src/a.ts')))
      .toBe('/var/lib/layerfs/sbx/workspaces/ws-sub-sub-1/src/a.ts')
    await registeredTools.get('branch_list')!.def.execute({}, makeToolRunContext(subAgent))
    await service.handleTurnEnd('sub-1')
    await bound.subagents.releaseSubagent('sub-1')
    expect(service.resolveSessionRuntime('sub-1')).toBeUndefined()
    expect(service.resolveSessionRuntime('unknown')).toBeUndefined()
    expect(service.getCachedGitStatus('unknown')).toBeNull()
    service.setCachedGitStatus('unknown', null)

    // Main turn-end event commits active workspace; session/event tracks approval lease; malformed payloads ignored
    for (const fn of listeners.get('agent/turn-end') ?? []) {
      fn(null)
      fn({ agent: mainAgent })
    }
    for (const fn of listeners.get('session/event') ?? []) {
      fn(null, null)
      fn({ id: 'sess-1' }, { type: 'approval/asked', id: 'ev-1' })
      fn({ id: 'sess-1' }, { type: 'approval/decided', id: 'ev-1' })
    }
    for (const fn of listeners.get('agent/assistant-stream') ?? []) {
      fn(null)
      fn({ agent: mainAgent, frame: { type: 'other' } })
      fn({ agent: mainAgent, frame: { type: 'chunk', chunk: null } })
    }
    await new Promise(resolve => setTimeout(resolve, 10))

    // Import action uploads workspace archive into shared runDir/tmp and extracts inside LayerFS workspaceExec
    const importRes = await service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'import' }, sig)
    expect(importRes.importedFiles).toBe(2)
    expect(fake.uploads.length).toBe(1)
    expect(fake.uploads[0]?.path).toMatch(/^\/var\/lib\/layerfs\/sbx\/tmp\/mayfly-import-.*\.tar\.gz$/u)
    const wsExecCommands = fake.execLog
      .filter(req => req.stdin !== undefined)
      .map(req => JSON.parse(req.stdin!) as { action: string, params: Record<string, unknown> })
      .filter(p => p.action === 'workspaceExec')
      .map(p => String(p.params['shellCommand'] ?? ''))
    expect(wsExecCommands.some(
      cmd => cmd.includes('tar --no-same-owner --unlink-first -xzf') && cmd.includes("MAYFLY_DEST='/var/lib/layerfs/sbx/workspaces/ws-root'"),
    )).toBe(true)
    expect(fake.execLog.some(req => req.env?.['MAYFLY_DEST'] !== undefined)).toBe(false)
    expect(resolveSharedStagingDir('/var/lib/layerfs/home/machine/native/run/layerfs-abc-main/workspaces/1/'))
      .toBe('/var/lib/layerfs/home/machine/native/run/layerfs-abc-main/tmp')
    expect(resolveSharedStagingDir('/workspace')).toBe('/tmp')
    expect(resolveSharedStagingDir('/workspaces/1')).toBe('/tmp')

    // Export preview
    const previewRes = await service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'export-preview' }, sig)
    expect(previewRes.exportPreview?.files.map(f => f.path)).toEqual(['added.txt', 'remove.txt'])

    // Export apply requires confirm: true
    await expect(service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'export-apply' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-confirm-required' })

    // Default export-apply (onConflict: 'fail') blocks when Host file conflicts with deletion without host-base
    await expect(service.performAction('sess-1', {
      sessionId: 'sess-1' as SessionId,
      action: 'export-apply',
      confirm: true,
      allowDirty: true,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })

    // Export apply with confirm: true & onConflict: 'overwrite' reads from real LayerFS workspaceMountPath and writes/deletes on Host
    const applyRes = await service.performAction('sess-1', {
      sessionId: 'sess-1' as SessionId,
      action: 'export-apply',
      confirm: true,
      allowDirty: true,
      onConflict: 'overwrite',
    }, sig)
    expect(applyRes.appliedFiles).toEqual(['added.txt'])
    expect(applyRes.deletedFiles).toEqual(['remove.txt'])
    expect(await readFile(path.join(hostRoot, 'added.txt'), 'utf8')).toBe('exported-content')
    const exportRead = fake.execLog
      .filter(req => req.stdin !== undefined && !req.command.includes('tar -czf'))
      .map(req => JSON.parse(req.stdin!) as { action: string, params: Record<string, unknown> })
      .find(p => p.action === 'workspaceFileOp' && (p.params['opPayload'] as { op?: string })?.op === 'read')
    expect((exportRead?.params['opPayload'] as { filePath?: string })?.filePath)
      .toBe('/var/lib/layerfs/sbx/workspaces/ws-root/added.txt')

    // Pause action runs onPrePause (commit + fstrim) and transitions to paused
    const pauseRes = await service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'pause' }, sig)
    expect(pauseRes.status.state).toBe('paused')
    expect(fake.pausedCount()).toBe(1)
    expect(fake.execLog.some(e => e.command.includes('fstrim'))).toBe(true)
    expect(service.shouldBypassGitProbe('sess-1')).toBe(true)

    // Streaming tool-call chunk triggers prewarm from paused -> running (and onPostResume remounts since preservesFuse=false)
    for (const fn of listeners.get('agent/assistant-stream') ?? []) {
      fn({ agent: mainAgent, frame: { type: 'chunk', chunk: { type: 'text-delta', text: 'hi' } } })
      fn({ agent: mainAgent, frame: { type: 'chunk', chunk: { type: 'block-start', blockType: 'tool-call' } } })
    }
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(service.getStatus('sess-1').state).toBe('running')

    // Rebuild action
    const rebuildRes = await service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'rebuild' }, sig)
    expect(rebuildRes.status.sandboxId).toBe('sbx-2')

    // Fiber dispose cleans up tools, listeners, and bound sessions
    await ctx.fiber.dispose()
    expect(registeredTools.size).toBe(0)
    expect(service.getStatus('sess-1').enabled).toBe(false)
    expect(() => service.bindSession({ sessionId: 'after', hostRoot })).toThrow(/disposed/u)
    await service.handleTurnEnd('sess-1')
    service.handleStreamEvent('sess-1', { type: 'chunk', chunk: { type: 'tool-call-delta' } })
    service.handleSessionEvent('sess-1', { type: 'approval/asked' })
    await expect(service.performAction('sess-1', { sessionId: 'sess-1' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })
  })

  it('covers env API key fallback, volatile settings cells, default driver, stale-session fence, and preservesFuse resume', async () => {
    const hostRoot = await makeTempDir()
    vi.stubEnv('E2B_API_KEY', 'env-secret-key')
    try {
      const ctx = new Context()
      ctx.provide('sessions', {
        get: (id: string) => ({ id, header: { cwd: hostRoot } }),
      } as never)
      ctx.provide('settings', {
        get: () => ({
          sandbox: {
            domain: { get: () => 'custom.e2b.app' },
            idlePauseMs: { get: () => 30_000 },
          },
        }),
      } as never)

      const fake = makeFakeDriver({ preservesFuse: true })
      let resolveCreate!: () => void
      const createGate = new Promise<void>(resolve => { resolveCreate = resolve })
      const gatedDriver: SandboxDriver = {
        ...fake.driver,
        async create() {
          await createGate
          return fake.driver.create()
        },
      }
      const svc = new MayflySandboxService(ctx, {
        driverFactory: () => gatedDriver,
      })

      // Default driver path via bindSession without explicit driver
      const defaultCtx = new Context()
      const defaultSvc = new MayflySandboxService(defaultCtx)
      const defaultBound = defaultSvc.bindSession({ sessionId: 's-def', hostRoot })
      expect(defaultBound.driver.kind).toBe('e2b')
      await defaultSvc.dispose()

      // Stale session detection when unbound mid-flight
      const wakePromise = svc.performAction('s-stale', { sessionId: 's-stale' as SessionId, action: 'wake' }, new AbortController().signal)
      await Promise.resolve()
      await Promise.resolve()
      resolveCreate()
      await svc.unbindSession('s-stale')
      await expect(wakePromise).rejects.toMatchObject({ code: 'mayflyHost/session-stale' })

      // Preserves FUSE across pause/resume (skips remount on post-resume)
      const commitFailDriver = makeFakeDriver({
        preservesFuse: true,
        onRpc: action => {
          if (action === 'workspaceCommit') throw new Error('commit skipped')
          return undefined
        },
      })
      const svc2 = new MayflySandboxService(new Context(), {
        driverFactory: () => commitFailDriver.driver,
        resolveSettings: () => ({ template: 'tpl-2' }),
      })
      expect(svc2.resolveSessionRuntime()).toBeUndefined()
      svc2.bindSession({ sessionId: 's-fuse', hostRoot, driver: commitFailDriver.driver })
      const sig = new AbortController().signal
      await svc2.performAction('s-fuse', { sessionId: 's-fuse' as SessionId, action: 'wake' }, sig)
      svc2.handleSessionEvent('s-fuse', { type: 'approval/decided', requestId: 'missing' })
      svc2.handleSessionEvent('s-fuse', { type: 'other/event' })
      await svc2.performAction('s-fuse', { sessionId: 's-fuse' as SessionId, action: 'pause' }, sig)
      await svc2.performAction('s-fuse', { sessionId: 's-fuse' as SessionId, action: 'wake' }, sig)
      await svc2.handleTurnEnd('unbound-id')
      svc2.handleSessionEvent('unbound-id', { type: 'approval/asked' })
      svc2.handleStreamEvent('unbound-id', { type: 'chunk', chunk: { type: 'tool-call-delta' } })
      // Aborted mid-flight action rethrows abort error
      const abortCtrl = new AbortController()
      const abortDriver: SandboxDriver = {
        ...fake.driver,
        async create() {
          abortCtrl.abort(new Error('user cancel'))
          return fake.driver.create()
        },
      }
      const abortHostRoot = await makeTempDir()
      svc2.bindSession({ sessionId: 's-abort', hostRoot: abortHostRoot, driver: abortDriver })
      await expect(svc2.performAction('s-abort', { sessionId: 's-abort' as SessionId, action: 'wake' }, abortCtrl.signal))
        .rejects.toThrow(/user cancel/u)
      await svc2.dispose()
      await svc.dispose()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('auto-releases approval hold leases after timeout and auto-binds unbound sessions via credentials/settings', async () => {
    vi.useFakeTimers()
    const hostRoot = await makeTempDir()
    const ctx = new Context()
    ctx.provide('sessions', {
      get: (id: string) => id === 'sess-auto' ? { id, header: { cwd: hostRoot } } : undefined,
    } as never)
    ctx.provide('credentials', {
      get: async (key: string) => key === 'E2B_API_KEY' ? 'secret-key-xyz' : undefined,
    } as never)
    ctx.provide('settings', {
      get: () => ({
        sandbox: {
          apiUrl: 'http://127.0.0.1:30030',
          sandboxUrl: 'http://127.0.0.1:30080',
          domain: 'cube.local',
          template: 'tpl-1',
          idlePauseMs: 20_000,
          approvalHoldTimeoutMs: 5_000,
          loopImageSizeGb: 8,
        },
      }),
    } as never)

    const fake = makeFakeDriver({ preservesFuse: true })
    const createdConfigs: unknown[] = []
    const service = new MayflySandboxService(ctx, {
      driverFactory: cfg => {
        createdConfigs.push(cfg)
        return fake.driver
      },
      bridgeFactory: (exec, cfg) => new LayerFsBridge(exec, cfg),
    })

    const sig = new AbortController().signal
    // Unbound pause rejects
    await expect(service.performAction('sess-auto', { sessionId: 'sess-auto' as SessionId, action: 'pause' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })

    // Unbound wake auto-binds using credentials + settings + session cwd
    const wakeRes = await service.performAction('sess-auto', { sessionId: 'sess-auto' as SessionId, action: 'wake' }, sig)
    expect(wakeRes.status.state).toBe('running')
    expect(createdConfigs[0]).toMatchObject({
      apiUrl: 'http://127.0.0.1:30030',
      sandboxUrl: 'http://127.0.0.1:30080',
      domain: 'cube.local',
      template: 'tpl-1',
    })

    // Approval asked -> lease held -> auto-released after 5s; approval/decided also releases immediately
    service.handleSessionEvent('sess-auto', { type: 'approval/asked', requestId: 'req-1' })
    expect(service.getStatus('sess-auto').activeLeases).toBe(1)
    service.handleSessionEvent('sess-auto', { type: 'approval/decided', requestId: 'req-1' })
    expect(service.getStatus('sess-auto').activeLeases).toBe(0)

    service.handleSessionEvent('sess-auto', { type: 'approval/asked', requestId: 'req-2' })
    expect(service.getStatus('sess-auto').activeLeases).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.getStatus('sess-auto').activeLeases).toBe(0)

    // Missing API key and missing cwd errors on another unbound session
    const ctxNoKey = new Context()
    const svcNoKey = new MayflySandboxService(ctxNoKey, { resolveApiKey: () => undefined })
    await expect(svcNoKey.performAction('s-x', { sessionId: 's-x' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })

    const ctxNoCwd = new Context()
    const svcNoCwd = new MayflySandboxService(ctxNoCwd, { resolveApiKey: () => 'tok-1' })
    await expect(svcNoCwd.performAction('s-y', { sessionId: 's-y' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })

    // Action error redacts auth tokens
    const ctxErr = new Context()
    const badDriver: SandboxDriver = {
      ...fake.driver,
      async create() { throw new Error('failed with authorization: Bearer supersecret') },
    }
    const svcErr = new MayflySandboxService(ctxErr, { driverFactory: () => badDriver })
    const errRoot = await makeTempDir()
    svcErr.bindSession({ sessionId: 's-err', hostRoot: errRoot, driver: badDriver })
    await expect(svcErr.performAction('s-err', { sessionId: 's-err' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })

    await service.unbindSession('non-existent')
    await service.dispose()
    await service.dispose() // idempotent
    await svcNoKey.dispose()
    await svcNoCwd.dispose()
    await svcErr.dispose()
  })

  it('auto-binds mayfly-cloud agents, mounts isolated preset runtime, forks subagents, and resolves lazy default driver', async () => {
    const hostRoot = await makeTempDir()
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const ctx = new Context()
    const origOn = ctx.on.bind(ctx)
    ;(ctx as unknown as { on: (name: string, fn: (...args: unknown[]) => unknown) => () => void }).on = (name, fn) => {
      if (['agent/created', 'agent/disposed', 'agent-preset/selected'].includes(name)) {
        const list = listeners.get(name) ?? []
        list.push(fn)
        listeners.set(name, list)
        return () => {
          const cur = listeners.get(name)
          if (cur !== undefined) listeners.set(name, cur.filter(item => item !== fn))
        }
      }
      return origOn(name as never, fn as never)
    }

    const fake = makeFakeDriver({ preservesFuse: true })
    const localFs = { resolve: vi.fn(async (p: string) => ({ targetKey: `local:${p}`, displayPath: p })) }
    const localSubprocess = {
      terminalEnvironment: vi.fn(async () => ({ platform: 'posix' as const, defaultShell: '/bin/sh' })),
    }
    let activeInitiator: Agent | undefined
    const liveAgents = new Map<string, Agent>()
    ctx.provide('fs', localFs as never)
    ctx.provide('subprocess', localSubprocess as never)
    ctx.provide('agents', {
      currentInitiator: () => activeInitiator,
      get: (id: string) => liveAgents.get(id),
    } as never)
    ctx.provide('agentPresets', {
      composedPreset: (agentCtx: { readonly preset?: string }) => agentCtx.preset,
    } as never)

    let currentKey: string | undefined = 'lazy-secret-key'
    const service = new MayflySandboxService(ctx, {
      driverFactory: () => fake.driver,
      resolveApiKey: () => currentKey,
    })

    // Preset plugin mounts isolated fs/subprocess routing
    expect(sandboxPresetPlugin.name).toBe('mayfly-sandbox-preset')
    expect(sandboxPresetPlugin.inject).toEqual(['mayflySandbox'])
    const isolatedCtx = ctx.isolate('fs').isolate('subprocess')
    sandboxPresetPlugin.apply(isolatedCtx)
    const routedFs = isolatedCtx.get('fs') as { resolve: (p: string) => Promise<{ targetKey: string, displayPath: string }> }
    const routedProc = isolatedCtx.get('subprocess') as { terminalEnvironment: () => Promise<{ defaultShell: string }> }

    // Unbound agent falls back to local root fs/subprocess
    expect((await routedFs.resolve('README.md')).targetKey).toBe('local:README.md')
    expect((await routedProc.terminalEnvironment()).defaultShell).toBe('/bin/sh')

    // agent/created for non-e2b preset or malformed payload is ignored
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn(null)
      await fn({ agent: { id: '' } })
      await fn({ agent: { id: 'std-1', ctx: { preset: 'standard' }, session: { header: { cwd: hostRoot } } } })
    }
    expect(service.isSessionBound('std-1')).toBe(false)

    // agent/created for mayfly-cloud auto-binds synchronously in cold state (zero wake)
    const mainAgent = {
      id: 'e2b-main' as SessionId,
      ctx: { preset: MAYFLY_CLOUD_PRESET_ID },
      session: { header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    liveAgents.set('e2b-main', mainAgent)
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent: mainAgent })
    }
    expect(service.isSessionBound('e2b-main')).toBe(true)
    expect(service.getStatus('e2b-main').state).toBe('cold')
    expect(service.getStatus('e2b-main').swarmEnabled).toBe(true)
    expect(fake.createdCount()).toBe(0)

    // Routed fs/subprocess wakes cold sandbox on first resolve/spawn and maps to real LayerFS mountPath
    activeInitiator = mainAgent
    expect((await routedProc.terminalEnvironment()).defaultShell).toBe('/bin/bash')
    expect(fake.createdCount()).toBe(0)

    const unregisterSettings = service.registerSettingsSource(() => ({
      get: () => ({
        apiUrl: 'http://127.0.0.1:30030',
        sandboxUrl: 'http://127.0.0.1:30080',
        template: 'tpl-cube',
      }),
    }))
    expect((await routedFs.resolve('README.md')).targetKey).toBe('/var/lib/layerfs/sbx/workspaces/ws-root/README.md')
    expect(fake.createdCount()).toBe(1)
    // Second resolve while running with real mountPath skips ensureAwake fast-path
    expect((await routedFs.resolve('src/index.ts')).targetKey).toBe('/var/lib/layerfs/sbx/workspaces/ws-root/src/index.ts')

    // Lazy default driver delegates all methods and caches resolved driver
    const bound = service.bindSession({ sessionId: 'e2b-main', hostRoot })
    const inst = await bound.driver.create()
    unregisterSettings()
    expect(bound.driver.getPortUrl(inst, 3000)).toContain('3000-')
    await bound.driver.connect(inst.id)
    await bound.driver.exec(inst, { command: 'true' })
    await bound.driver.uploadBytes(inst, '/tmp/a', new Uint8Array([1]))
    await bound.driver.downloadBytes(inst, '/tmp/a')
    await bound.driver.pause(inst.id)
    await bound.driver.kill(inst.id)

    // Lazy default driver rejects cleanly when E2B_API_KEY is missing at wake time
    currentKey = undefined
    const noKeyBound = service.bindSession({ sessionId: 'e2b-nokey', hostRoot })
    expect(noKeyBound.driver.getPortUrl({ id: 'sbx-0', driver: 'e2b', template: 'base', createdAt: 0 }, 8080))
      .toBe('https://8080-sbx-0.e2b.app')
    await expect(noKeyBound.driver.create()).rejects.toThrow(/E2B_API_KEY credential is required/u)
    currentKey = 'lazy-secret-key'

    // agent/created for subagent of bound mayfly-cloud parent automatically forks deduplicated branch
    const subAgent = {
      id: 'e2b-sub-1' as SessionId,
      session: { header: { cwd: hostRoot, parentSession: 'e2b-main', agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent: subAgent })
    }
    expect(service.isSessionBound('e2b-sub-1')).toBe(true)
    expect(service.resolveSessionRuntime('e2b-sub-1')?.binding.branchName).toBe('subagent-e2b-sub-1')

    // agent/disposed releases subagent branch then unbinds main agent
    for (const fn of listeners.get('agent/disposed') ?? []) {
      await fn(null)
      await fn({ agent: { id: '' } })
      await fn({ agent: subAgent })
      await fn({ agent: mainAgent })
    }
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(service.isSessionBound('e2b-sub-1')).toBe(false)
    expect(service.isSessionBound('e2b-main')).toBe(false)

    // agent-preset/selected binds on switch to mayfly-cloud and unbinds on switch away
    for (const fn of listeners.get('agent-preset/selected') ?? []) {
      fn(123, MAYFLY_CLOUD_PRESET_ID)
      fn('e2b-main', MAYFLY_CLOUD_PRESET_ID)
      fn('e2b-main', MAYFLY_CLOUD_PRESET_ID) // idempotent
      fn('e2b-no-agent', MAYFLY_CLOUD_PRESET_ID)
    }
    expect(service.isSessionBound('e2b-main')).toBe(true)
    expect(service.isSessionBound('e2b-no-agent')).toBe(true)
    for (const fn of listeners.get('agent-preset/selected') ?? []) {
      fn('e2b-main', 'standard')
      fn('e2b-no-agent', null)
      fn('never-bound', 'standard')
    }
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(service.isSessionBound('e2b-main')).toBe(false)
    expect(service.isSessionBound('e2b-no-agent')).toBe(false)

    // agent/created without cwd falls back to process.cwd() and header.agentPreset
    const headerOnlyAgent = {
      id: 'e2b-header-only' as SessionId,
      session: { header: { agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    for (const fn of listeners.get('agent/created') ?? []) {
      await fn({ agent: headerOnlyAgent })
    }
    expect(service.isSessionBound('e2b-header-only')).toBe(true)
    await service.unbindSession('e2b-header-only')

    // registerSettingsSource ignores stale disposer after replacement
    const unregA = service.registerSettingsSource(() => ({ template: 'a' }))
    const unregB = service.registerSettingsSource(() => ({ template: 'b' }))
    unregA()
    unregB()

    // Native dsh-credentials.resolve(CredentialRef) path (including rejection fallback to env)
    const credHostRoot2 = await makeTempDir()
    const credCtx = new Context()
    let failCred = false
    credCtx.provide('credentials', {
      resolve: async (ref: string) => {
        if (failCred) throw new Error('store unavailable')
        return ref === 'E2B_API_KEY' ? { value: 'cred-resolved-key', source: 'store' } : undefined
      },
    } as never)
    credCtx.provide('sessions', {
      get: (id: string) => ({ id, header: { cwd: id === 's-cred-2' ? credHostRoot2 : hostRoot } }),
    } as never)
    const credConfigs: unknown[] = []
    const credSvc = new MayflySandboxService(credCtx, {
      driverFactory: cfg => {
        credConfigs.push(cfg)
        return fake.driver
      },
    })
    await credSvc.performAction('s-cred', { sessionId: 's-cred' as SessionId, action: 'wake' }, new AbortController().signal)
    expect(credConfigs[0]).toMatchObject({ apiKey: 'cred-resolved-key' })
    failCred = true
    vi.stubEnv('E2B_API_KEY', 'fallback-env-key')
    try {
      await credSvc.performAction('s-cred-2', { sessionId: 's-cred-2' as SessionId, action: 'wake' }, new AbortController().signal)
      expect(credConfigs[1]).toMatchObject({ apiKey: 'fallback-env-key' })
    } finally {
      vi.unstubAllEnvs()
    }
    await credSvc.dispose()

    // Missing root fs/subprocess fails loudly when mounting preset runtime
    const bareCtx = new Context()
    const bareSvc = new MayflySandboxService(bareCtx)
    expect(() => bareSvc.mountPresetRuntime(new Context())).toThrow(/requires root fs and subprocess/u)
    await bareSvc.dispose()

    // ensureBranchAndMount tolerates CONFLICT on already-existing branch/mount and rethrows non-CONFLICT
    const conflictDriver = makeFakeDriver({
      onRpc: action => {
        if (action === 'branchFork' || action === 'workspaceMount') {
          throw new Error('NameTaken')
        }
        return undefined
      },
    })
    const conflictBridgeDriver: SandboxDriver = {
      ...conflictDriver.driver,
      async exec(inst, req) {
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string }
          if (parsed.action === 'branchFork' || parsed.action === 'workspaceMount') {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'Exists', message: 'already exists' } })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
        }
        return conflictDriver.driver.exec(inst, req)
      },
    }
    const conflictRoot = await makeTempDir()
    const conflictSvc = new MayflySandboxService(new Context(), { driverFactory: () => conflictBridgeDriver })
    const conflictEntry = conflictSvc.bindSession({ sessionId: 's-conflict', hostRoot: conflictRoot, driver: conflictBridgeDriver })
    const conflictWake = await conflictSvc.performAction('s-conflict', { sessionId: 's-conflict' as SessionId, action: 'wake' }, new AbortController().signal)
    expect(conflictWake.status.state).toBe('running')
    // When workspaceMountPath fell back to DEFAULT_SANDBOX_ROOT (/workspace), ensureSandboxRoot also exercises RHS check
    expect((await conflictEntry.fileSystem.resolve('a.txt')).targetKey).toBe('/workspace/a.txt')
    // Also exercise empty mountPath fallbacks on onCreated, onPostResume, branchCheckout, and subagent registerBinding
    const emptyMountFake = makeFakeDriver({ preservesFuse: false, mountPathPrefix: '' })
    const emptyMountCtx = new Context()
    const emptyMountTools = new Map<string, ToolDefinition>()
    emptyMountCtx.provide('tools', {
      register(def: ToolDefinition) {
        emptyMountTools.set(def.name, def)
        return () => { emptyMountTools.delete(def.name) }
      },
    } as never)
    const emptyMountAgent = { id: 's-empty-mount' as SessionId } as Agent
    const emptyMountRoot = await makeTempDir()
    const emptyMountSvc = new MayflySandboxService(emptyMountCtx, { driverFactory: () => emptyMountFake.driver })
    const emptyEntry = emptyMountSvc.bindSession({ sessionId: 's-empty-mount', hostRoot: emptyMountRoot, agent: emptyMountAgent, driver: emptyMountFake.driver })
    await emptyMountSvc.performAction('s-empty-mount', { sessionId: 's-empty-mount' as SessionId, action: 'wake' }, new AbortController().signal)
    expect(emptyEntry.workspaceMountPath).toBe('/workspace')
    await emptyMountSvc.performAction('s-empty-mount', { sessionId: 's-empty-mount' as SessionId, action: 'pause' }, new AbortController().signal)
    await emptyMountSvc.performAction('s-empty-mount', { sessionId: 's-empty-mount' as SessionId, action: 'wake' }, new AbortController().signal)
    expect(emptyEntry.workspaceMountPath).toBe('/workspace')
    await emptyMountTools.get('branch_checkout')!.execute({ branch: 'work', create: false }, makeToolRunContext(emptyMountAgent))
    const emptySub = await emptyEntry.subagents.onSubagentSpawn({
      parentBinding: emptyMountSvc.resolveSessionRuntime('s-empty-mount')!.binding,
      childAgent: { id: 'sub-empty' as SessionId } as Agent,
    })
    expect(emptySub.workspaceMountPath).toBe('')
    expect(emptyMountSvc.resolveSessionRuntime('sub-empty')?.fileSystem.processPathFromHostPath(path.join(emptyMountRoot, 'x.ts')))
      .toBe('/workspace/x.ts')
    await emptyMountCtx.fiber.dispose()
    await conflictSvc.dispose()

    const failForkDriver: SandboxDriver = {
      ...fake.driver,
      async exec(inst, req) {
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string }
          if (parsed.action === 'branchFork') {
            throw new Error('network down')
          }
        }
        return fake.driver.exec(inst, req)
      },
    }
    const failForkRoot = await makeTempDir()
    const failForkSvc = new MayflySandboxService(new Context(), { driverFactory: () => failForkDriver })
    failForkSvc.bindSession({ sessionId: 's-failfork', hostRoot: failForkRoot, driver: failForkDriver })
    await expect(failForkSvc.performAction('s-failfork', { sessionId: 's-failfork' as SessionId, action: 'wake' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    await failForkSvc.dispose()

    const failMountDriver: SandboxDriver = {
      ...fake.driver,
      async exec(inst, req) {
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string }
          if (parsed.action === 'workspaceMount') {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'IOError', message: 'mount failed' } })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
        }
        return fake.driver.exec(inst, req)
      },
    }
    const failMountRoot = await makeTempDir()
    const failMountSvc = new MayflySandboxService(new Context(), { driverFactory: () => failMountDriver })
    failMountSvc.bindSession({ sessionId: 's-failmount', hostRoot: failMountRoot, driver: failMountDriver })
    await expect(failMountSvc.performAction('s-failmount', { sessionId: 's-failmount' as SessionId, action: 'wake' }, new AbortController().signal))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    await failMountSvc.dispose()

    await service.dispose()
    await service.handleAgentCreated({ agent: mainAgent })
    await service.handleAgentDisposed({ agent: mainAgent })
    service.handlePresetSelected('e2b-main', MAYFLY_CLOUD_PRESET_ID)
  })

  it('commits active workspaces before branchCheckout fork, branchDiff, branchMerge, and branchPublish', async () => {
    const hostRoot = await makeTempDir()
    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)

    const fake = makeFakeDriver({ preservesFuse: true })
    const service = new MayflySandboxService(ctx, { driverFactory: () => fake.driver })
    const mainAgent = { id: 'sess-order' as SessionId } as Agent
    const bound = service.bindSession({ sessionId: 'sess-order', hostRoot, agent: mainAgent, driver: fake.driver })
    await service.performAction('sess-order', { sessionId: 'sess-order' as SessionId, action: 'wake' }, new AbortController().signal)

    const rpcHistory = (): { action: string, params: Record<string, unknown> }[] =>
      fake.execLog
        .filter(req => req.stdin !== undefined)
        .map(req => JSON.parse(req.stdin!) as { action: string, params: Record<string, unknown> })

    // 1. branch_checkout(..., create: true) commits active workspace BEFORE branchFork
    const beforeCheckout = rpcHistory().length
    await registeredTools.get('branch_checkout')!.execute(
      { branch: 'feat-order', create: true },
      makeToolRunContext(mainAgent),
    )
    const checkoutOps = rpcHistory().slice(beforeCheckout).map(p => p.action)
    expect(checkoutOps.indexOf('workspaceCommit')).toBeGreaterThanOrEqual(0)
    expect(checkoutOps.indexOf('branchFork')).toBeGreaterThan(checkoutOps.indexOf('workspaceCommit'))

    // 2. branch_diff referencing currentBranch commits main workspace first; unrelated branches do not
    const beforeDiffCurrent = rpcHistory().length
    await registeredTools.get('branch_diff')!.execute(
      { from: 'work', to: 'feat-order' },
      makeToolRunContext(mainAgent),
    )
    const diffCurrentOps = rpcHistory().slice(beforeDiffCurrent).map(p => p.action)
    expect(diffCurrentOps).toEqual(['workspaceCommit', 'branchDiff'])

    const beforeDiffOther = rpcHistory().length
    await registeredTools.get('branch_diff')!.execute(
      { from: 'main', to: 'work' },
      makeToolRunContext(mainAgent),
    )
    expect(rpcHistory().slice(beforeDiffOther).map(p => p.action)).toEqual(['branchDiff'])

    // 3. Subagent branch_diff referencing its own branch commits its own workspace first
    const subAgent = { id: 'sub-order' as SessionId } as Agent
    const subBinding = await bound.subagents.onSubagentSpawn({
      parentBinding: service.resolveSessionRuntime('sess-order')!.binding,
      childAgent: subAgent,
      childLabel: 'worker',
    })
    const beforeSubDiff = rpcHistory().length
    await registeredTools.get('branch_diff')!.execute(
      { from: 'main', to: subBinding.branchName },
      makeToolRunContext(subAgent),
    )
    const subDiffEntries = rpcHistory().slice(beforeSubDiff)
    expect(subDiffEntries.map(p => p.action)).toEqual(['workspaceCommit', 'branchDiff'])
    expect(subDiffEntries[0]?.params['workspaceKey']).toBe(subBinding.workspaceKey)

    // 4. branch_merge and branch_publish commit currentBranch when referenced
    const beforeMerge = rpcHistory().length
    await registeredTools.get('branch_merge')!.execute(
      { source: 'feat-order', target: 'work' },
      makeToolRunContext(mainAgent),
    )
    expect(rpcHistory().slice(beforeMerge).map(p => p.action)).toEqual(['workspaceCommit', 'branchMerge'])

    const beforePublish = rpcHistory().length
    await registeredTools.get('branch_publish')!.execute(
      { branch: 'feat-order' },
      makeToolRunContext(mainAgent),
    )
    expect(rpcHistory().slice(beforePublish).map(p => p.action)).toEqual(['workspaceCommit', 'branchPublish'])

    await ctx.fiber.dispose()
  })

  it('reuses cached default driver when config is unchanged and rebuilds immediately when E2B_API_KEY or settings change', async () => {
    const hostRoot = await makeTempDir()
    let apiKey: string | undefined = 'wrong-key-401'
    let liveSettings: {
      apiUrl?: string
      sandboxUrl?: string
      domain?: string
      template?: string
    } = {
      apiUrl: 'https://api-one.example.com',
      sandboxUrl: 'https://sbx-one.example.com',
      domain: 'one.e2b.app',
      template: 'tpl-one',
    }

    const builtConfigs: Array<{
      apiKey: string
      apiUrl?: string
      sandboxUrl?: string
      domain?: string
      template?: string
    }> = []
    const builtDrivers: SandboxDriver[] = []

    const ctx = new Context()
    const service = new MayflySandboxService(ctx, {
      resolveApiKey: () => apiKey,
      resolveSettings: () => liveSettings,
      driverFactory: cfg => {
        builtConfigs.push({ ...cfg })
        const fake = makeFakeDriver({ preservesFuse: true })
        const drv: SandboxDriver = {
          ...fake.driver,
          async create(opts) {
            if (cfg.apiKey === 'wrong-key-401') {
              throw new Error('401 Unauthorized')
            }
            return fake.driver.create(opts)
          },
          getPortUrl(inst, port) {
            return `https://${String(port)}-${inst.id}.${cfg.domain ?? 'e2b.app'}`
          },
        }
        builtDrivers.push(drv)
        return drv
      },
    })

    const sig = new AbortController().signal
    const bound = service.bindSession({ sessionId: 'sess-cache', hostRoot })
    const dummyInst: SandboxInstance = { id: 'sbx-pre', driver: 'e2b', template: 'tpl-one', createdAt: 0 }

    // Before first ensureDriver(), getPortUrl uses initial settings.domain fallback
    expect(bound.driver.getPortUrl(dummyInst, 8080)).toBe('https://8080-sbx-pre.one.e2b.app')

    // 1. Initial wake with bad key builds driver #1 and fails with 401
    await expect(service.performAction('sess-cache', { sessionId: 'sess-cache' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    expect(builtConfigs).toHaveLength(1)
    expect(builtConfigs[0]?.apiKey).toBe('wrong-key-401')

    // Retrying with the exact same key/settings reuses driver #1 without calling driverFactory again
    await expect(service.performAction('sess-cache', { sessionId: 'sess-cache' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    expect(builtConfigs).toHaveLength(1)

    // 2. Updating E2B_API_KEY invalidates the cache, builds driver #2, and wakes cleanly
    apiKey = '  valid-key-1  '
    const wakeRes = await service.performAction('sess-cache', { sessionId: 'sess-cache' as SessionId, action: 'wake' }, sig)
    expect(wakeRes.status.state).toBe('running')
    expect(builtConfigs).toHaveLength(2)
    expect(builtConfigs[1]).toEqual({
      apiKey: 'valid-key-1',
      apiUrl: 'https://api-one.example.com',
      sandboxUrl: 'https://sbx-one.example.com',
      domain: 'one.e2b.app',
      template: 'tpl-one',
    })
    expect(bound.driver.getPortUrl(dummyInst, 3000)).toBe('https://3000-sbx-pre.one.e2b.app')

    // Subsequent exec/pause/wake with unchanged key & settings reuse driver #2
    await bound.driver.exec(dummyInst, { command: 'true' })
    await service.performAction('sess-cache', { sessionId: 'sess-cache' as SessionId, action: 'pause' }, sig)
    await service.performAction('sess-cache', { sessionId: 'sess-cache' as SessionId, action: 'wake' }, sig)
    expect(builtConfigs).toHaveLength(2)
    expect(builtDrivers).toHaveLength(2)

    // 3. Updating sandbox settings (including clearing apiUrl/sandboxUrl and changing domain/template) rebuilds driver #3
    liveSettings = {
      domain: 'two.e2b.app',
      template: 'tpl-two',
    }
    await bound.driver.exec(dummyInst, { command: 'true' })
    expect(builtConfigs).toHaveLength(3)
    expect(builtConfigs[2]).toEqual({
      apiKey: 'valid-key-1',
      domain: 'two.e2b.app',
      template: 'tpl-two',
    })
    expect(bound.driver.getPortUrl(dummyInst, 3000)).toBe('https://3000-sbx-pre.two.e2b.app')

    // 4. Explicit templateOverride on bindSession takes precedence in cacheKey & config, and blank API key rejects
    liveSettings = {}
    const overrideRoot = await makeTempDir()
    const overrideBound = service.bindSession({ sessionId: 'sess-override', hostRoot: overrideRoot, template: 'tpl-override' })
    await overrideBound.driver.exec(dummyInst, { command: 'true' })
    expect(builtConfigs).toHaveLength(4)
    expect(builtConfigs[3]).toEqual({
      apiKey: 'valid-key-1',
      template: 'tpl-override',
    })

    apiKey = '   '
    await expect(overrideBound.driver.create()).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' })

    await service.dispose()
  })

  it('scopes sandboxes per workspace across /new sessions, isolates distinct workspaces, and persists/recovers state across Host restarts', async () => {
    const wsA = await makeTempDir()
    const wsB = await makeTempDir()
    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)

    const fakeA = makeFakeDriver({ preservesFuse: true })
    const fakeB = makeFakeDriver({ preservesFuse: true })
    const svc = new MayflySandboxService(ctx)

    const agent1 = { id: 'sess-a1' as SessionId } as Agent
    const agent2 = { id: 'sess-a2' as SessionId } as Agent
    const agentB = { id: 'sess-b1' as SessionId } as Agent
    const sig = new AbortController().signal

    // Passive bindSession does not touch disk
    const entry1 = svc.bindSession({ sessionId: 'sess-a1', hostRoot: wsA, agent: agent1, driver: fakeA.driver })
    expect(existsSync(path.join(wsA, '.mayfly'))).toBe(false)

    await svc.performAction('sess-a1', { sessionId: 'sess-a1' as SessionId, action: 'wake' }, sig)
    await registeredTools.get('branch_checkout')!.execute({ branch: 'feat-ws', create: true }, makeToolRunContext(agent1))
    await registeredTools.get('branch_publish')!.execute({ branch: 'feat-ws' }, makeToolRunContext(agent1))

    expect(readWorkspaceSandboxState(wsA)).toMatchObject({
      version: 1,
      sandboxId: 'sbx-1',
      currentBranch: 'feat-ws',
      publishedLayer: 'layer-42',
      storageTier: 'loop-ext4',
      state: 'running',
    })
    expect(await readFile(path.join(wsA, '.mayfly', '.gitignore'), 'utf8')).toContain('sandbox.state.json')

    // /new session in the same workspace shares the exact sandbox without creating a duplicate VM
    const entry2 = svc.bindSession({ sessionId: 'sess-a2', hostRoot: `${wsA}${path.sep}.`, agent: agent2, driver: fakeA.driver })
    expect(entry2).toBe(entry1)
    expect(fakeA.createdCount()).toBe(1)
    expect(svc.getStatus('sess-a2')).toMatchObject({
      enabled: true,
      state: 'running',
      sandboxId: 'sbx-1',
      currentBranch: 'feat-ws',
      publishedLayer: 'layer-42',
      hostRoot: wsA,
      workspaceConfigPath: workspaceSandboxConfigPath(wsA),
    })

    // Subagent spawned by sess-a2 is tracked under sess-a2; unbinding sess-a1 keeps workspace & sess-a2's subagent alive
    const subA2 = { id: 'sub-a2' as SessionId } as Agent
    await entry2.subagents.onSubagentSpawn({
      parentBinding: svc.resolveSessionRuntime('sess-a2')!.binding,
      childAgent: subA2,
      childLabel: 'worker',
    })
    svc.handleSessionEvent('sess-a1', { type: 'approval/asked', requestId: 'req-a1' })
    expect(svc.getStatus('sess-a2').activeLeases).toBe(1)

    await svc.unbindSession('sess-a1')
    expect(svc.isSessionBound('sess-a1')).toBe(false)
    expect(svc.isSessionBound('sess-a2')).toBe(true)
    expect(svc.isSessionBound('sub-a2')).toBe(true)
    expect(svc.getStatus('sess-a2').activeLeases).toBe(0)
    expect(svc.getStatus('sess-a2').state).toBe('running')

    // Unbinding sess-a2 releases its own subagent sub-a2 while preserving workspace state
    await svc.unbindSession('sess-a2')
    expect(svc.isSessionBound('sess-a2')).toBe(false)
    expect(svc.isSessionBound('sub-a2')).toBe(false)

    // Distinct workspace gets its own independent sandbox
    svc.bindSession({ sessionId: 'sess-b1', hostRoot: wsB, agent: agentB, driver: fakeB.driver })
    await svc.performAction('sess-b1', { sessionId: 'sess-b1' as SessionId, action: 'wake' }, sig)
    expect(fakeA.createdCount()).toBe(1)
    expect(fakeB.createdCount()).toBe(1)
    expect(svc.getStatus('sess-b1').hostRoot).toBe(wsB)

    // Disposing Host pauses & persists state='paused' on disk
    await svc.dispose()
    expect(readWorkspaceSandboxState(wsA)?.state).toBe('paused')

    // Host restart: new MayflySandboxService reads .mayfly/sandbox.state.json and reconnects on wake
    let connectCalls = 0
    let failConnectWith: unknown
    const restartFake = makeFakeDriver({ preservesFuse: true })
    const restartDriver: SandboxDriver = {
      ...restartFake.driver,
      async connect(id, opts) {
        connectCalls += 1
        if (failConnectWith !== undefined) throw failConnectWith
        return restartFake.driver.connect(id, opts)
      },
    }
    const ctx2 = new Context()
    const svcRestart = new MayflySandboxService(ctx2)
    const entryRestart = svcRestart.bindSession({ sessionId: 'sess-a3', hostRoot: wsA, driver: restartDriver })
    expect(svcRestart.getStatus('sess-a3')).toMatchObject({
      enabled: true,
      state: 'paused',
      sandboxId: 'sbx-1',
      currentBranch: 'feat-ws',
      publishedLayer: 'layer-42',
      storageTier: 'loop-ext4',
    })
    expect(connectCalls).toBe(0)
    expect(restartFake.createdCount()).toBe(0)

    await svcRestart.performAction('sess-a3', { sessionId: 'sess-a3' as SessionId, action: 'wake' }, sig)
    expect(connectCalls).toBe(1)
    expect(restartFake.createdCount()).toBe(0)
    expect(entryRestart.workspaceMountPath).toBe('/var/lib/layerfs/sbx/workspaces/ws-root')
    expect(readWorkspaceSandboxState(wsA)?.state).toBe('running')
    await svcRestart.dispose()

    // Stale SANDBOX_NOT_FOUND on connect after Host restart falls back cleanly to create()
    failConnectWith = Object.assign(new Error('expired'), { code: 'SANDBOX_NOT_FOUND' })
    const svcFallback = new MayflySandboxService(new Context())
    svcFallback.bindSession({ sessionId: 'sess-a4', hostRoot: wsA, driver: restartDriver })
    const fallbackWake = await svcFallback.performAction('sess-a4', { sessionId: 'sess-a4' as SessionId, action: 'wake' }, sig)
    expect(fallbackWake.status).toMatchObject({ state: 'running', sandboxId: 'sbx-1', publishedLayer: null })
    expect(restartFake.createdCount()).toBe(1)
    expect(readWorkspaceSandboxState(wsA)?.sandboxId).toBe('sbx-1')
    await svcFallback.dispose()
  })

  it('supports save-config, destroy with confirm guard, unbound auto-destroy, and unsupported action rejection', async () => {
    vi.useFakeTimers()
    const ws = await makeTempDir()
    const noCwdSvc = new MayflySandboxService(new Context())
    const sig = new AbortController().signal

    // save-config without session cwd rejects
    await expect(noCwdSvc.performAction('no-cwd', {
      sessionId: 'no-cwd' as SessionId,
      action: 'save-config',
      workspaceConfig: { template: 'tpl-x' },
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })
    await noCwdSvc.dispose()

    const builtConfigs: Array<{ template: string, domain?: string }> = []
    let killedIds: string[] = []
    const fake = makeFakeDriver({ preservesFuse: true })
    const ctx = new Context()
    ctx.provide('sessions', {
      get: (id: string) => id.startsWith('s-') ? { id, header: { cwd: ws } } : undefined,
    } as never)

    const svc = new MayflySandboxService(ctx, {
      resolveApiKey: () => 'tok-ws',
      resolveSettings: () => ({ template: 'global-tpl', domain: 'global.e2b.app', idlePauseMs: 60_000 }),
      driverFactory: cfg => {
        builtConfigs.push({ template: cfg.template, ...(cfg.domain === undefined ? {} : { domain: cfg.domain }) })
        return {
          ...fake.driver,
          async kill(id, s) {
            killedIds.push(id)
            await fake.driver.kill(id, s)
          },
        }
      },
    })

    // Unbound passive status still resolves hostRoot & workspaceConfig when cwd exists
    expect(svc.getStatus('s-unbound')).toMatchObject({
      enabled: false,
      hostRoot: ws,
      workspaceConfigPath: workspaceSandboxConfigPath(ws),
      workspaceConfig: null,
    })

    // save-config rejects secret fields
    await expect(svc.performAction('s-unbound', {
      sessionId: 's-unbound' as SessionId,
      action: 'save-config',
      workspaceConfig: { apiKey: 'leaked-secret', template: 'bad' } as never,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })

    // save-config works on unbound session without creating sandbox.state.json
    const saveUnbound = await svc.performAction('s-unbound', {
      sessionId: 's-unbound' as SessionId,
      action: 'save-config',
      workspaceConfig: { template: 'ws-tpl-1', domain: 'ws.e2b.app', idlePauseMs: 10_000, loopImageSizeGb: 24 },
    }, sig)
    expect(saveUnbound.status).toMatchObject({
      enabled: false,
      hostRoot: ws,
      workspaceConfig: { template: 'ws-tpl-1', domain: 'ws.e2b.app', idlePauseMs: 10_000, loopImageSizeGb: 24 },
    })
    expect(readWorkspaceSandboxConfig(ws)).toMatchObject({ template: 'ws-tpl-1' })
    expect(existsSync(workspaceSandboxStatePath(ws))).toBe(false)

    // Unbound destroy without persisted state rejects
    await expect(svc.performAction('s-unbound', {
      sessionId: 's-unbound' as SessionId,
      action: 'destroy',
      confirm: true,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-unavailable' })

    // Bind & wake uses workspace config from .mayfly/sandbox.json
    const bound = svc.bindSession({ sessionId: 's-main', hostRoot: ws })
    await svc.performAction('s-main', { sessionId: 's-main' as SessionId, action: 'wake' }, sig)
    expect(builtConfigs.at(-1)).toEqual({ template: 'ws-tpl-1', domain: 'ws.e2b.app' })
    expect(fake.execLog.some(e => e.command.includes('REQ_BYTES=$(( 24576 * 1024 * 1024 ))'))).toBe(true)

    // Live save-config updates running workspace entry & idle timeout immediately
    await svc.performAction('s-main', {
      sessionId: 's-main' as SessionId,
      action: 'save-config',
      workspaceConfig: { template: 'ws-tpl-2', idlePauseMs: 5_000, approvalHoldTimeoutMs: 6_000 },
    }, sig)
    expect(svc.getStatus('s-main').workspaceConfig).toEqual({
      template: 'ws-tpl-2',
      idlePauseMs: 5_000,
      approvalHoldTimeoutMs: 6_000,
    })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(svc.getStatus('s-main').state).toBe('paused')

    // Resume and spawn a subagent + approval lease before destroy
    await svc.performAction('s-main', { sessionId: 's-main' as SessionId, action: 'wake' }, sig)
    const sub = { id: 'sub-destroy' as SessionId } as Agent
    await bound.subagents.onSubagentSpawn({
      parentBinding: svc.resolveSessionRuntime('s-main')!.binding,
      childAgent: sub,
      childLabel: 'worker',
    })
    svc.handleSessionEvent('s-main', { type: 'approval/asked', requestId: 'ap-1' })

    // destroy requires confirm: true
    await expect(svc.performAction('s-main', {
      sessionId: 's-main' as SessionId,
      action: 'destroy',
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-confirm-required' })

    // destroy kills remote sandbox, clears subagents/leases, deletes sandbox.state.json, preserves sandbox.json
    const destroyRes = await svc.performAction('s-main', {
      sessionId: 's-main' as SessionId,
      action: 'destroy',
      confirm: true,
    }, sig)
    expect(killedIds).toEqual(['sbx-1'])
    expect(svc.isSessionBound('sub-destroy')).toBe(false)
    expect(existsSync(workspaceSandboxStatePath(ws))).toBe(false)
    expect(readWorkspaceSandboxConfig(ws)).toMatchObject({ template: 'ws-tpl-2' })
    expect(destroyRes.status).toMatchObject({
      enabled: true,
      state: 'cold',
      sandboxId: null,
      storageTier: null,
      activeLeases: 0,
      currentBranch: 'work',
      publishedLayer: null,
      workspaceConfig: { template: 'ws-tpl-2', idlePauseMs: 5_000, approvalHoldTimeoutMs: 6_000 },
    })

    // Next wake after destroy recreates cleanly using updated workspace config
    await svc.performAction('s-main', { sessionId: 's-main' as SessionId, action: 'wake' }, sig)
    expect(builtConfigs.at(-1)).toEqual({ template: 'ws-tpl-2', domain: 'global.e2b.app' })
    expect(readWorkspaceSandboxState(ws)?.sandboxId).toBe('sbx-2')

    // Unsupported action fails explicitly
    await expect(svc.performAction('s-main', {
      sessionId: 's-main' as SessionId,
      action: 'unknown-action' as never,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })

    await svc.dispose()

    // Fresh Host restart with persisted state: unbound session can run destroy directly via auto-bind
    killedIds = []
    const ws2 = await makeTempDir()
    writeWorkspaceSandboxConfig(ws2, { template: 'tpl-persist' })
    writeWorkspaceSandboxState(ws2, {
      version: 1,
      sandboxId: 'sbx-persisted-99',
      template: 'tpl-persist',
      currentBranch: 'work',
      publishedLayer: null,
      storageTier: 'loop-ext4',
      state: 'paused',
      updatedAt: '2026-11-27T00:00:00.000Z',
    })
    const ctxRestart = new Context()
    ctxRestart.provide('sessions', {
      get: (id: string) => id === 's-fresh' ? { id, header: { cwd: ws2 } } : undefined,
    } as never)
    const svcRestartDestroy = new MayflySandboxService(ctxRestart, {
      resolveApiKey: () => 'tok-ws',
      driverFactory: () => ({
        ...fake.driver,
        async kill(id, s) {
          killedIds.push(id)
          await fake.driver.kill(id, s)
        },
      }),
    })
    const autoDestroyRes = await svcRestartDestroy.performAction('s-fresh', {
      sessionId: 's-fresh' as SessionId,
      action: 'destroy',
      confirm: true,
    }, sig)
    expect(killedIds).toEqual(['sbx-persisted-99'])
    expect(existsSync(workspaceSandboxStatePath(ws2))).toBe(false)
    expect(readWorkspaceSandboxConfig(ws2)).toEqual({ template: 'tpl-persist' })
    expect(autoDestroyRes.status).toMatchObject({ state: 'cold', sandboxId: null })
    await svcRestartDestroy.dispose()

    // onPostResume CONFLICT fallback and non-CONFLICT rethrow coverage
    const crRoot = await makeTempDir()
    let failResumeMount = false
    const conflictResumeFake = makeFakeDriver({ preservesFuse: false })
    const conflictResumeDriver: SandboxDriver = {
      ...conflictResumeFake.driver,
      async exec(inst, req) {
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string }
          if (parsed.action === 'workspaceMount' && conflictResumeFake.pausedCount() > 0) {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({
                ok: false,
                error: failResumeMount
                  ? { code: 'IOError', message: 'remount failed' }
                  : { code: 'Conflict', message: 'already mounted' },
              })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
        }
        return conflictResumeFake.driver.exec(inst, req)
      },
    }
    const conflictResumeSvc = new MayflySandboxService(new Context(), { driverFactory: () => conflictResumeDriver })
    conflictResumeSvc.bindSession({ sessionId: 's-cr', hostRoot: crRoot, driver: conflictResumeDriver })
    await conflictResumeSvc.performAction('s-cr', { sessionId: 's-cr' as SessionId, action: 'wake' }, sig)
    await conflictResumeSvc.performAction('s-cr', { sessionId: 's-cr' as SessionId, action: 'pause' }, sig)
    await conflictResumeSvc.performAction('s-cr', { sessionId: 's-cr' as SessionId, action: 'wake' }, sig)
    await conflictResumeSvc.performAction('s-cr', { sessionId: 's-cr' as SessionId, action: 'pause' }, sig)
    failResumeMount = true
    await expect(conflictResumeSvc.performAction('s-cr', { sessionId: 's-cr' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    await conflictResumeSvc.dispose()
  })

  it('maintains host-base baseline, supports dual-granularity import/export, batch tar+x export, fallback fileRead, 200-cap, and SandboxTransferError mapping', async () => {
    const hostRoot = await makeTempDir()
    await mkdir(path.join(hostRoot, 'src'), { recursive: true })
    await mkdir(path.join(hostRoot, 'dist'), { recursive: true })
    await mkdir(path.join(hostRoot, 'empty-dir'), { recursive: true })
    await writeFile(path.join(hostRoot, 'src', 'app.ts'), 'export const app = 1\n')
    await writeFile(path.join(hostRoot, 'dist', 'out.js'), 'built\n')
    await writeFile(path.join(hostRoot, '.env'), 'SECRET=1\n')

    const tarStageDir = await makeTempDir()
    await mkdir(path.join(tarStageDir, 'bin'), { recursive: true })
    await writeFile(path.join(tarStageDir, 'bin', 'cli.sh'), '#!/bin/sh\necho hi\n')
    await chmod(path.join(tarStageDir, 'bin', 'cli.sh'), 0o755)
    await writeFile(path.join(tarStageDir, 'src-out.ts'), 'export const out = true\n')
    const exportArchive = await createImportTarGz(tarStageDir, ['bin/cli.sh', 'src-out.ts'])

    const rpcCalls: Array<{ action: string, params: Record<string, unknown> }> = []
    let hasHostBase = true
    let failHostBaseDiff = false
    let returnRealTar = false
    let localDirty = false
    let failNextExec = false

    const baseFake = makeFakeDriver({
      preservesFuse: true,
      onRpc: (action, params) => {
        rpcCalls.push({ action, params })
        if (action === 'branchList') {
          return {
            branches: [
              { name: 'main', head: 'c0', base: null, isMain: true, workspace: null },
              ...(hasHostBase ? [{ name: HOST_BASE_BRANCH, head: 'c0', base: 'c0', isMain: false, workspace: null }] : []),
              { name: 'work', head: 'c1', base: 'c0', isMain: false, workspace: 'main:ws-root' },
              { name: 'feat-1', head: 'c2', base: 'c1', isMain: false, workspace: null },
            ],
          }
        }
        if (action === 'branchDiff') {
          if (failHostBaseDiff && params['from'] === HOST_BASE_BRANCH) {
            return undefined
          }
          return {
            files: returnRealTar
              ? [
                { path: 'bin/cli.sh', status: 'added' },
                { path: 'src-out.ts', status: 'modified' },
              ]
              : [
                { path: 'src/new.ts', status: 'added' },
                { path: '.git/HEAD', status: 'modified' },
                { path: 'dist/ignored.js', status: 'added' },
                { path: '.mayfly/sandbox.json', status: 'modified' },
              ],
            patch: 'diff --git a/src/new.ts',
          }
        }
        if (
          action === 'workspaceExec'
          && failNextExec
          && !String(params['shellCommand'] ?? '').includes('__MAYFLY_HASH_RESULT__')
          && !String(params['shellCommand'] ?? '').includes('__MAYFLY_SYMLINK_CHECK__')
        ) {
          failNextExec = false
          return { exitCode: 1, stdout: '', stderr: 'extract boom', timedOut: false, aborted: false }
        }
        if (action === 'fileStat') {
          const fp = String(params['filePath'])
          if (fp.endsWith('/missing.ts')) return undefined
          if (fp.endsWith('/sym.ts') || fp.endsWith('/linkdir')) return { type: 'symlink', size: 0, dev: 1, ino: 2, mtimeNs: '0', ctimeNs: '0' }
          if (fp.endsWith('/other.sock')) return { type: 'other', size: 0, dev: 1, ino: 2, mtimeNs: '0', ctimeNs: '0' }
          if (fp.endsWith('/dir')) return { type: 'directory', size: 0, dev: 1, ino: 3, mtimeNs: '0', ctimeNs: '0' }
          return { type: 'file', size: 16, dev: 1, ino: 4, mtimeNs: '0', ctimeNs: '0', mode: 0o644 }
        }
        if (action === 'fileList') {
          const fp = String(params['filePath'])
          if (fp.endsWith('/dir')) {
            return {
              items: [
                { name: '.mayfly', type: 'directory' },
                { name: 'sub', type: 'directory' },
                { name: 'a.ts', type: 'file', size: 10 },
                { name: 'link', type: 'other' },
              ],
            }
          }
          if (fp.endsWith('/dir/sub')) {
            return { items: [{ name: 'b.ts', type: 'file', size: 20 }] }
          }
          return { items: [] }
        }
        if (action === 'fileRead') {
          return { text: 'from-branch-direct' }
        }
        if (action === 'workspaceFileOp') {
          const op = params['opPayload'] as { op: string, filePath?: string }
          if (op.op === 'stat') {
            const fp = op.filePath ?? ''
            if (fp.endsWith('/missing.ts')) return null
            if (fp.endsWith('/sym.ts') || fp.endsWith('/linkdir')) return { type: 'symlink', size: 0, dev: 1, ino: 2, mtimeNs: '0', ctimeNs: '0' }
            if (fp.endsWith('/other.sock')) return { type: 'other', size: 0, dev: 1, ino: 2, mtimeNs: '0', ctimeNs: '0' }
            if (fp.endsWith('/dir')) return { type: 'directory', size: 0, dev: 1, ino: 3, mtimeNs: '0', ctimeNs: '0' }
            return { type: 'file', size: 12, dev: 1, ino: 4, mtimeNs: '0', ctimeNs: '0', mode: 0o755 }
          }
          if (op.op === 'list') {
            const fp = op.filePath ?? ''
            if (fp.endsWith('/dir')) {
              return [
                { name: '.mayfly', type: 'directory' },
                { name: 'sub', type: 'directory' },
                { name: 'a.ts', type: 'file', size: 10 },
              ]
            }
            if (fp.endsWith('/dir/sub')) {
              return [{ name: 'b.ts', type: 'file', size: 20 }]
            }
            return []
          }
          if (op.op === 'read') {
            return {
              content: Buffer.from('ws-read-exec', 'utf8').toString('base64'),
              encoding: 'base64',
              size: 12,
              stat: { type: 'file', size: 12, dev: 1, ino: 4, mtimeNs: '0', ctimeNs: '0', mode: 0o755 },
            }
          }
        }
        return undefined
      },
    })

    const customDriver: SandboxDriver = {
      ...baseFake.driver,
      async exec(inst, req) {
        if (failHostBaseDiff && req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
          if (parsed.action === 'branchDiff' && parsed.params['from'] === HOST_BASE_BRANCH) {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'NotFound', message: 'host-base missing' } })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
          if (parsed.action === 'fileStat' && String(parsed.params['filePath'] ?? '').endsWith('/missing.ts')) {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'NotFound', message: 'missing' } })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
        }
        return baseFake.driver.exec(inst, req)
      },
      async downloadBytes() {
        return returnRealTar ? exportArchive : new Uint8Array()
      },
    }

    const ctx = new Context()
    const registered = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      register(def: ToolDefinition) {
        registered.set(def.name, def)
        return () => { registered.delete(def.name) }
      },
    } as never)

    const svc = new MayflySandboxService(ctx, {
      driverFactory: () => customDriver,
      gitStatusRunner: async () => localDirty,
    })
    const mainAgent = { id: 'sess-xfer' as SessionId } as Agent
    const bound = svc.bindSession({ sessionId: 'sess-xfer', hostRoot, agent: mainAgent, driver: customDriver })
    const sig = new AbortController().signal
    const ctrl = svc.createTransferController()

    expect(sandboxBarrel.SANDBOX_TRANSFER_TOOL_NAMES).toEqual(['sandbox_import', 'sandbox_export'])
    expect(ctrl.resolveAgentBinding(mainAgent)?.isMainAgent).toBe(true)

    // Preview import on currentBranch works without waking cold sandbox
    const coldPreview = await ctrl.previewImport(ctrl.resolveAgentBinding(mainAgent)!, {}, sig)
    expect(coldPreview).toMatchObject({
      dryRun: true,
      mode: 'workspace',
      branch: 'work',
      fileCount: 1,
      excludedSecretsCount: 1,
      files: ['src/app.ts'],
      truncated: false,
      commitId: null,
    })
    expect(baseFake.createdCount()).toBe(0)

    // Wake forks host-base from main
    await svc.performAction('sess-xfer', { sessionId: 'sess-xfer' as SessionId, action: 'wake' }, sig)
    expect(rpcCalls.some(c => c.action === 'branchFork' && c.params['name'] === HOST_BASE_BRANCH && c.params['from'] === 'main')).toBe(true)

    const binding = ctrl.resolveAgentBinding(mainAgent)!

    // Subagent binding rejected by controller
    const subAgent = { id: 'sub-xfer' as SessionId } as Agent
    const subBinding = await bound.subagents.onSubagentSpawn({
      parentBinding: binding,
      childAgent: subAgent,
      childLabel: 'worker',
    })
    await expect(ctrl.previewImport(subBinding, {}, sig)).rejects.toBeInstanceOf(BranchPermissionError)

    // Import rejections: main, host-base (including whitespace-padded), missing branch, blank branch, empty paths: [], secret, outside, missing path
    await expect(ctrl.previewImport(binding, { branch: 'main' }, sig)).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(ctrl.previewImport(binding, { branch: ' main ' }, sig)).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(ctrl.previewImport(binding, { branch: HOST_BASE_BRANCH }, sig)).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(ctrl.previewImport(binding, { branch: ` ${HOST_BASE_BRANCH} ` }, sig)).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(ctrl.previewImport(binding, { branch: '' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_BRANCH_NOT_FOUND' })
    await expect(ctrl.previewImport(binding, { branch: '   ' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_BRANCH_NOT_FOUND' })
    await expect(ctrl.previewImport(binding, { branch: 'missing-branch' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_BRANCH_NOT_FOUND' })
    await expect(ctrl.previewImport(binding, { paths: [] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.previewImport(binding, { paths: ['.env'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_SECRET_BLOCKED' })
    await expect(ctrl.previewImport(binding, { paths: ['.ENV'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_SECRET_BLOCKED' })
    await expect(ctrl.previewImport(binding, { paths: ['../escape'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.previewImport(binding, { paths: ['does-not-exist.ts'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_NOT_FOUND' })

    // targetDir '' and '.' normalize to null (root)
    expect((await ctrl.previewImport(binding, { targetDir: '' }, sig)).targetDir).toBeNull()
    expect((await ctrl.previewImport(binding, { targetDir: './' }, sig)).targetDir).toBeNull()

    // dryRun passed to applyImport/applyExport delegates cleanly
    expect((await ctrl.applyImport(binding, { dryRun: true }, sig)).dryRun).toBe(true)
    expect((await ctrl.applyExport(binding, { dryRun: true }, sig)).dryRun).toBe(true)

    // Workspace import on active branch syncs both current branch and host-base inside workspaceExec (clearing stale files)
    rpcCalls.length = 0
    const wsImport = await ctrl.applyImport(binding, { extraExcludes: ['*.log'] }, sig)
    expect(wsImport).toMatchObject({ dryRun: false, mode: 'workspace', branch: 'work', fileCount: 1, commitId: 'c-commit' })
    expect(rpcCalls.filter(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toHaveLength(1)
    expect(rpcCalls.filter(c => c.action === 'workspaceUnmount')).toHaveLength(1)
    const wsTransferCmds = rpcCalls
      .filter(c => c.action === 'workspaceExec')
      .map(c => String(c.params['shellCommand'] ?? ''))
      .filter(cmd => cmd.includes('MAYFLY_DEST='))
    expect(wsTransferCmds.length).toBeGreaterThanOrEqual(2)
    expect(wsTransferCmds.every(cmd => cmd.includes('tar --no-same-owner --unlink-first -xzf'))).toBe(true)
    expect(wsTransferCmds.some(cmd => cmd.includes('find "$MAYFLY_DEST" -mindepth 1 -maxdepth 1 -exec rm -rf'))).toBe(true)
    expect(baseFake.execLog.some(req => req.env?.['MAYFLY_DEST'] !== undefined)).toBe(false)

    // Non-active branch import mounts & unmounts feat-1 and NEVER mutates shared host-base
    rpcCalls.length = 0
    const wsTargetDirImport = await ctrl.applyImport(binding, { branch: 'feat-1', targetDir: 'vendor' }, sig)
    expect(wsTargetDirImport).toMatchObject({ mode: 'workspace', branch: 'feat-1', targetDir: 'vendor' })
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toBe(false)
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === 'feat-1')).toBe(true)

    // Workspace import into subagent branch reuses subagent workspace mount and does NOT mutate host-base
    rpcCalls.length = 0
    await ctrl.applyImport(binding, { branch: subBinding.branchName }, sig)
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toBe(false)

    // Targeted paths import on active branch mirrors into host-base (both in-place and with targetDir)
    rpcCalls.length = 0
    const pathsImportInPlace = await ctrl.applyImport(binding, { paths: ['dist'] }, sig)
    expect(pathsImportInPlace).toMatchObject({ dryRun: false, mode: 'paths', files: ['dist/out.js'], targetDir: null })
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toBe(true)

    rpcCalls.length = 0
    const pathsImportSubdir = await ctrl.applyImport(binding, { paths: ['src/app.ts'], targetDir: 'sub-dest' }, sig)
    expect(pathsImportSubdir).toMatchObject({ mode: 'paths', targetDir: 'sub-dest' })
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toBe(true)
    expect(rpcCalls.some(
      c => c.action === 'workspaceExec' && String(c.params['shellCommand'] ?? '').includes('sub-dest'),
    )).toBe(true)

    // Targeted paths import on non-active branch ('feat-1') does NOT mutate host-base
    rpcCalls.length = 0
    await ctrl.applyImport(binding, { branch: 'feat-1', paths: ['src/app.ts'] }, sig)
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === HOST_BASE_BRANCH)).toBe(false)

    // Empty targeted directory import returns 0 cleanly
    const emptyImport = await ctrl.applyImport(binding, { paths: ['empty-dir'] }, sig)
    expect(emptyImport).toMatchObject({ fileCount: 0, files: [], commitId: null })

    // Failed workspaceExec throws IMPORT_FAILED
    failNextExec = true
    await expect(ctrl.applyImport(binding, { paths: ['src/app.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    failNextExec = true
    await expect(ctrl.applyImport(binding, {}, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    // Branch export diffs against host-base, filters DEFAULT_EXPORT_EXCLUDES, falls back cleanly when host-base missing or NotFound
    const branchPreview = await ctrl.previewExport(binding, {}, sig)
    expect(branchPreview.files.map(f => f.path)).toEqual(['src/new.ts'])
    expect(branchPreview.branch).toBe('work')
    expect(branchPreview.fileCount).toBe(1)
    expect(branchPreview.counts).toEqual({ total: 1, added: 1, modified: 0, deleted: 0, conflicts: 0, unchanged: 0 })

    const branchPreviewIgnored = await ctrl.previewExport(binding, { includeIgnored: true }, sig)
    expect(branchPreviewIgnored.files.map(f => f.path)).toEqual(['src/new.ts', '.git/HEAD', 'dist/ignored.js'])

    failHostBaseDiff = true
    const fallbackOnNotFound = await ctrl.previewExport(binding, {}, sig)
    expect(fallbackOnNotFound.files.map(f => f.path)).toEqual(['src/new.ts'])
    failHostBaseDiff = false

    hasHostBase = false
    const fallbackNoHostBase = await ctrl.previewExport(binding, {}, sig)
    expect(fallbackNoHostBase.files.map(f => f.path)).toEqual(['src/new.ts'])
    hasHostBase = true

    // Branch export missing/blank branch, empty paths: [], & local dirty rejection
    await expect(ctrl.previewExport(binding, { branch: '' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_BRANCH_NOT_FOUND' })
    await expect(ctrl.previewExport(binding, { branch: 'nonexistent' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_BRANCH_NOT_FOUND' })
    await expect(ctrl.previewExport(binding, { paths: [] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    localDirty = true
    await expect(ctrl.applyExport(binding, {}, sig)).rejects.toMatchObject({ code: 'SANDBOX_LOCAL_DIRTY' })
    localDirty = false

    // Batch tar.gz + downloadBytes export uses NUL-delimited --null --no-recursion -T - and preserves +x mode (0o755)
    rpcCalls.length = 0
    returnRealTar = true
    const tarExported = await ctrl.applyExport(binding, { targetDir: 'tar-out' }, sig)
    expect(tarExported.applied).toEqual(['tar-out/bin/cli.sh', 'tar-out/src-out.ts'])
    expect(tarExported.fileCount).toBe(2)
    expect(tarExported.counts).toEqual({ total: 2, added: 2, modified: 0, deleted: 0, conflicts: 0, unchanged: 0 })
    expect((await stat(path.join(hostRoot, 'tar-out', 'bin', 'cli.sh'))).mode & 0o777).toBe(0o755)
    expect(await readFile(path.join(hostRoot, 'tar-out', 'src-out.ts'), 'utf8')).toBe('export const out = true\n')
    const tarCall = rpcCalls.findLast(
      c => c.action === 'workspaceExec' && String(c.params['shellCommand'] ?? '').includes('tar -czf'),
    )
    const tarShell = String(tarCall?.params['shellCommand'] ?? '')
    expect(tarShell).toContain('--ignore-failed-read --null --no-recursion -T -')
    const tarStdinMatch = /printf '%s' '([^']+)' \| base64 -d/u.exec(tarShell)
    expect(tarStdinMatch?.[1] ? Buffer.from(tarStdinMatch[1], 'base64').toString('utf8') : '').toBe('bin/cli.sh\0src-out.ts')
    expect(baseFake.execLog.some(req => req.command.includes('tar -czf'))).toBe(false)
    returnRealTar = false

    // Paths mode export: skips whole-repo dirty check, expands dirs, computes overwriteCount, reads from non-active branch, maps errors
    localDirty = true
    await writeFile(path.join(hostRoot, 'single.ts'), 'old-single')
    const pathsPreview = await ctrl.previewExport(binding, { paths: ['single.ts', 'dir'] }, sig)
    expect(pathsPreview).toMatchObject({
      mode: 'paths',
      branch: 'work',
      overwriteCount: 1,
      conflictCount: 1,
      conflicts: ['single.ts'],
      unchangedCount: 0,
      fileCount: 3,
      counts: { total: 3, added: 2, modified: 1, deleted: 0, conflicts: 1, unchanged: 0 },
    })
    expect(pathsPreview.files.map(f => ({ path: f.path, status: f.status, disposition: f.disposition, sizeBytes: f.sizeBytes, binary: f.binary }))).toEqual([
      { path: 'dir/a.ts', status: 'added', disposition: 'added', sizeBytes: 12, binary: false },
      { path: 'dir/sub/b.ts', status: 'added', disposition: 'added', sizeBytes: 12, binary: false },
      { path: 'single.ts', status: 'modified', disposition: 'conflict', sizeBytes: 12, binary: false },
    ])

    const pathsApplied = await ctrl.applyExport(binding, { paths: ['single.ts', 'dir'], targetDir: 'paths-out' }, sig)
    expect(pathsApplied.applied).toEqual(['paths-out/dir/a.ts', 'paths-out/dir/sub/b.ts', 'paths-out/single.ts'])
    expect((await stat(path.join(hostRoot, 'paths-out', 'single.ts'))).mode & 0o777).toBe(0o755)

    // Exporting paths from immutable branch ('main') NEVER attempts workspaceMount('main') and reads via branch direct
    rpcCalls.length = 0
    const mainExport = await ctrl.applyExport(binding, { branch: 'main', paths: ['dir'], targetDir: 'main-out' }, sig)
    expect(rpcCalls.some(c => c.action === 'workspaceMount' && c.params['branch'] === 'main')).toBe(false)
    expect(mainExport.applied).toEqual(['main-out/dir/a.ts', 'main-out/dir/sub/b.ts'])
    expect(await readFile(path.join(hostRoot, 'main-out', 'dir', 'a.ts'), 'utf8')).toBe('from-branch-direct')

    // Exporting paths from subagent branch commits & reads subagent workspace
    await ctrl.previewExport(binding, { branch: subBinding.branchName, paths: ['single.ts'] }, sig)

    // Path / symlink errors in sandbox paths mode export (including ancestor symlink directory escape)
    await expect(ctrl.previewExport(binding, { paths: ['missing.ts'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_NOT_FOUND' })
    await expect(ctrl.previewExport(binding, { paths: ['sym.ts'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    await expect(ctrl.previewExport(binding, { paths: ['linkdir/secret.txt'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    await expect(ctrl.previewExport(binding, { branch: 'main', paths: ['linkdir/secret.txt'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    await expect(ctrl.previewExport(binding, { paths: ['.mayfly/sandbox.json'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.previewExport(binding, { paths: ['other.sock'] }, sig)).rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })

    // performAction forwards branch, paths, targetDir, includeIgnored, extraExcludes
    const actionPreview = await svc.performAction('sess-xfer', {
      sessionId: 'sess-xfer' as SessionId,
      action: 'export-preview',
      branch: 'main',
      paths: ['dir'],
      targetDir: 'via-action',
    }, sig)
    expect(actionPreview.exportPreview).toMatchObject({ mode: 'paths', branch: 'main', targetDir: 'via-action' })

    const actionApply = await svc.performAction('sess-xfer', {
      sessionId: 'sess-xfer' as SessionId,
      action: 'export-apply',
      confirm: true,
      branch: 'main',
      paths: ['dir'],
      targetDir: 'via-action',
    }, sig)
    expect(actionApply.appliedFiles).toEqual(['via-action/dir/a.ts', 'via-action/dir/sub/b.ts'])

    const actionImport = await svc.performAction('sess-xfer', {
      sessionId: 'sess-xfer' as SessionId,
      action: 'import',
      branch: 'work',
      paths: ['src/app.ts'],
      targetDir: 'via-import',
      extraExcludes: ['*.bak'],
    }, sig)
    expect(actionImport.importedFiles).toBe(1)

    // 200-file truncation cap preserves uncapped fileCount and per-status counts (including deletions past index 200)
    const bulkRoot = await makeTempDir()
    const bulkFiles = Array.from({ length: 205 }, (_, i) => `f-${String(i).padStart(3, '0')}.txt`)
    await Promise.all(bulkFiles.map(name => writeFile(path.join(bulkRoot, name), 'x')))
    const bulkDriver = makeFakeDriver({
      onRpc: action => action === 'branchDiff'
        ? {
          files: bulkFiles.map((p, idx) => ({
            path: p,
            status: idx >= 202 ? 'deleted' : (idx >= 198 ? 'modified' : 'added'),
          })),
          patch: '',
        }
        : undefined,
    })
    const bulkSvc = new MayflySandboxService(new Context(), {
      driverFactory: () => bulkDriver.driver,
      gitStatusRunner: async () => false,
    })
    const bulkAgent = { id: 'sess-bulk' as SessionId } as Agent
    bulkSvc.bindSession({ sessionId: 'sess-bulk', hostRoot: bulkRoot, agent: bulkAgent, driver: bulkDriver.driver })
    const bulkCtrl = bulkSvc.createTransferController()
    const bulkBinding = bulkCtrl.resolveAgentBinding(bulkAgent)!
    const bulkImp = await bulkCtrl.previewImport(bulkBinding, {}, sig)
    expect(bulkImp.fileCount).toBe(205)
    expect(bulkImp.files).toHaveLength(200)
    expect(bulkImp.truncated).toBe(true)

    await bulkSvc.performAction('sess-bulk', { sessionId: 'sess-bulk' as SessionId, action: 'wake' }, sig)
    const bulkExp = await bulkCtrl.previewExport(bulkBinding, {}, sig)
    expect(bulkExp.files).toHaveLength(200)
    expect(bulkExp.truncated).toBe(true)
    expect(bulkExp.fileCount).toBe(205)
    expect(bulkExp.counts).toEqual({ total: 205, added: 0, modified: 202, deleted: 3, conflicts: 205, unchanged: 0 })
    expect(bulkExp.conflictCount).toBe(205)
    expect(bulkExp.conflicts).toHaveLength(200)
    await expect(bulkCtrl.applyExport(bulkBinding, {}, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT', message: expect.stringContaining('(+193 more)') })

    // Empty workspace import (0 files) clears host-base cleanly & handles targetDir; tarExec abort/timeout & fallback symlink guard
    const emptyWsRoot = await makeTempDir()
    let tarMode: 'ok' | 'aborted' | 'timedOut' | 'symlinkFallback' = 'ok'
    let cleanupUnmountCount = 0
    let cleanupRmCount = 0
    let fallbackReads = 0
    const edgeBase = makeFakeDriver({
      onRpc: (action, params) => {
        if (action === 'branchList') {
          return {
            branches: [
              { name: 'main', head: 'c0', base: null, isMain: true, workspace: null },
              { name: HOST_BASE_BRANCH, head: 'c0', base: 'c0', isMain: false, workspace: null },
              { name: 'work', head: 'c1', base: 'c0', isMain: false, workspace: 'main:ws-root' },
              { name: 'feat-edge', head: 'c2', base: 'c1', isMain: false, workspace: null },
            ],
          }
        }
        if (action === 'branchDiff') {
          return { files: [{ path: 'edge.txt', status: 'added' }], patch: '' }
        }
        if (action === 'workspaceUnmount') {
          cleanupUnmountCount += 1
          return {}
        }
        if (action === 'workspaceExec') {
          const cmd = String(params['shellCommand'] ?? '')
          if (cmd.includes('tar -czf')) {
            if (tarMode === 'aborted') return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true }
            if (tarMode === 'timedOut') return { exitCode: null, stdout: '', stderr: '', timedOut: true, aborted: false }
          }
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        if (action === 'workspaceFileOp') {
          const op = params['opPayload'] as { op: string }
          if (op.op === 'stat' && tarMode === 'symlinkFallback') {
            return { type: 'symlink', size: 0, dev: 1, ino: 2, mtimeNs: '0', ctimeNs: '0' }
          }
          if (op.op === 'read') {
            fallbackReads += 1
            return { content: Buffer.from('x').toString('base64'), encoding: 'base64', size: 1 }
          }
        }
        return undefined
      },
    })
    const edgeDriver: SandboxDriver = {
      ...edgeBase.driver,
      async exec(inst, req) {
        if (req.command === 'rm -f "$MAYFLY_ARCHIVE_PATH"') {
          cleanupRmCount += 1
          expect(req.signal).toBeUndefined()
        }
        return edgeBase.driver.exec(inst, req)
      },
    }
    const edgeSvc = new MayflySandboxService(new Context(), {
      driverFactory: () => edgeDriver,
      gitStatusRunner: async () => false,
    })
    const edgeAgent = { id: 'sess-edge' as SessionId } as Agent
    edgeSvc.bindSession({ sessionId: 'sess-edge', hostRoot: emptyWsRoot, agent: edgeAgent, driver: edgeDriver })
    const edgeCtrl = edgeSvc.createTransferController()
    const edgeBinding = edgeCtrl.resolveAgentBinding(edgeAgent)!

    // Empty workspace import (both root and targetDir) succeeds without cp errors
    expect((await edgeCtrl.applyImport(edgeBinding, {}, sig)).fileCount).toBe(0)
    expect((await edgeCtrl.applyImport(edgeBinding, { targetDir: 'empty-sub' }, sig)).fileCount).toBe(0)

    // tarExec aborted/timedOut fail immediately without falling back to per-file fileRead, and clean up temp mount + archive
    tarMode = 'aborted'
    cleanupUnmountCount = 0
    cleanupRmCount = 0
    fallbackReads = 0
    await expect(edgeCtrl.applyExport(edgeBinding, { branch: 'feat-edge' }, sig)).rejects.toMatchObject({ code: 'ABORTED' })
    expect(fallbackReads).toBe(0)
    expect(cleanupUnmountCount).toBe(1)
    expect(cleanupRmCount).toBe(1)

    tarMode = 'timedOut'
    await expect(edgeCtrl.applyExport(edgeBinding, { branch: 'feat-edge' }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    expect(fallbackReads).toBe(0)

    // Fallback fileRead rejects symlink via lstat guard
    tarMode = 'symlinkFallback'
    await expect(edgeCtrl.applyExport(edgeBinding, {}, sig)).rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    expect(fallbackReads).toBe(0)

    await edgeSvc.dispose()
    await bulkSvc.dispose()
    await svc.dispose()
    expect(SandboxTransferError).toBeDefined()
  }, 45_000)

  it('supports 3-way conflict detection, unchanged dedup, real Host-vs-Sandbox diffs, pre-import checkpoints, and onConflict policies for Import and Export', async () => {
    const hostRoot = await makeTempDir()
    await mkdir(path.join(hostRoot, 'src'), { recursive: true })

    // Stateful in-memory LayerFS mock storing per-branch files as Uint8Array
    const branches = new Map<string, Map<string, Uint8Array>>([
      ['main', new Map()],
      [HOST_BASE_BRANCH, new Map()],
      ['work', new Map()],
      ['feat-extra', new Map()],
    ])
    const mountToBranch = new Map<string, { branch: string, mountPath: string }>()
    const commitLog: Array<{ workspaceKey: string, message: string }> = []
    const uploadedArchives = new Map<string, Uint8Array>()
    const uploadPaths: string[] = []
    const mountedBranches: string[] = []
    const virtualSymlinks = new Set<string>()
    const hashChunkSizes: number[] = []
    const symlinkCheckChunkSizes: number[] = []
    let tarInvokedCount = 0
    let tarListFileUsed = false
    let listCleanupRmCount = 0
    let forceHashExecAbort = false
    let forceHashExecTimeout = false
    let forceHashExecMalformed = false
    let forceHashExecNonRecord = false
    let forceHashExecMissingSentinel = false
    let forceHashExecError = false
    let forceHashExecEmptyOnce = false
    let forceSymlinkCheckMalformed = false
    let forceSymlinkCheckNonRecord = false
    let forceSymlinkCheckMissingSentinel = false
    let forceFileReadNonNotFound = false
    let forceFileReadEisdir = false
    let unlinkDuringHashPath: string | undefined
    let forceRemoteOversizedFallback = false
    let hideHostBaseBranch = false

    const setBranchFile = (branch: string, rel: string, content: string | Uint8Array): void => {
      const map = branches.get(branch) ?? new Map<string, Uint8Array>()
      branches.set(branch, map)
      map.set(rel, typeof content === 'string' ? new Uint8Array(Buffer.from(content, 'utf8')) : new Uint8Array(content))
    }

    const hasSymlinkSegment = (rel: string): boolean => {
      const segs = rel.split('/').filter(Boolean)
      let cur = ''
      for (const seg of segs) {
        cur = cur === '' ? seg : `${cur}/${seg}`
        if (virtualSymlinks.has(cur)) return true
      }
      return false
    }

    const extractStdinText = (shellCommand: string): string | undefined => {
      const match = /printf '%s' '([^']+)' \| base64 -d/u.exec(shellCommand)
      if (!match?.[1]) return undefined
      return Buffer.from(match[1], 'base64').toString('utf8')
    }

    const extractStdinJson = (shellCommand: string): Record<string, unknown> | undefined => {
      const raw = extractStdinText(shellCommand)
      return raw === undefined ? undefined : JSON.parse(raw) as Record<string, unknown>
    }

    const virtualDriver: SandboxDriver = {
      kind: 'e2b',
      capabilities: {
        pauseResume: true,
        preservesMemoryAcrossPause: true,
        preservesFuseAcrossPause: true,
        supportsFileTransfer: true,
      },
      async create() {
        return { id: 'sbx-3way', driver: 'e2b', template: 'base', createdAt: Date.now() }
      },
      async connect(id) {
        return { id, driver: 'e2b', template: 'base', createdAt: Date.now() }
      },
      async pause() {},
      async kill() {},
      async uploadBytes(_inst, remotePath, bytes) {
        uploadPaths.push(remotePath)
        uploadedArchives.set(remotePath, new Uint8Array(bytes))
      },
      async downloadBytes() {
        return new Uint8Array()
      },
      getPortUrl(inst, port) {
        return `https://${String(port)}-${inst.id}.e2b.app`
      },
      async exec(_inst, req) {
        if (req.command.includes('MAYFLY_STORAGE_TIER')) {
          return { exitCode: 0, stdout: 'MAYFLY_STORAGE_TIER=native-fs\n', stderr: '', timedOut: false, aborted: false }
        }
        if (req.command === 'rm -f "$MAYFLY_LIST_PATH"') {
          listCleanupRmCount += 1
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        if (
          req.command.includes('tar -czf')
          || req.command.includes('tar --no-same-owner')
          || req.command.includes('cp -a')
        ) {
          throw new Error(`Workspace mount transfer command must run via bridge.workspaceExec, not outer driver.exec: ${req.command}`)
        }
        if (req.command.includes('chmod 0700') || req.command.startsWith('rm -f')) {
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        if (req.stdin === undefined) {
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
        const p = parsed.params
        switch (parsed.action) {
          case 'ensureInitialized':
            return okRpc({ initialized: true })
          case 'branchFork': {
            const name = String(p['name'])
            const from = String(p['from'] ?? 'main')
            if (!branches.has(name)) {
              branches.set(name, new Map(branches.get(from) ?? []))
            }
            return okRpc({ name, head: 'c1', base: 'c1', isMain: false, workspace: null })
          }
          case 'branchDelete': {
            branches.delete(String(p['name']))
            return okRpc({})
          }
          case 'fileHashBatch': {
            if (forceHashExecEmptyOnce) {
              forceHashExecEmptyOnce = false
              return okRpc({})
            }
            const br = String(p['branch'])
            const brFiles = branches.get(br) ?? new Map<string, Uint8Array>()
            const reqPaths = (p['paths'] as string[] | undefined) ?? []
            const out: Record<string, string | null> = Object.create(null) as Record<string, string | null>
            const symlinks: string[] = []
            for (const rel of reqPaths) {
              if (hasSymlinkSegment(rel)) {
                symlinks.push(rel)
                continue
              }
              const bytes = brFiles.get(rel)
              out[rel] = bytes === undefined ? null : sha256Hex(bytes)
            }
            const countSubdir = typeof p['countSubdir'] === 'string' ? p['countSubdir'] : undefined
            const rootFileCount = countSubdir === undefined
              ? undefined
              : (countSubdir === ''
                ? brFiles.size
                : [...brFiles.keys()].filter(k => k.startsWith(`${countSubdir}/`)).length)
            return okRpc({ hashes: out, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) })
          }
          case 'branchList':
            return okRpc({
              branches: [...branches.keys()]
                .filter(name => !(hideHostBaseBranch && name === HOST_BASE_BRANCH))
                .map(name => ({
                  name,
                  head: 'c1',
                  base: name === 'main' ? null : 'c0',
                  isMain: name === 'main',
                  workspace: name === 'work' ? 'main:ws-root' : null,
                })),
            })
          case 'workspaceMount': {
            const branch = String(p['branch'])
            const wsName = String(p['workspaceName'])
            const wsKey = `main:${wsName}`
            const mountPath = `/mnt/${wsName}`
            mountedBranches.push(branch)
            mountToBranch.set(wsKey, { branch, mountPath })
            return okRpc({ ws: wsKey, path: mountPath })
          }
          case 'workspaceUnmount': {
            mountToBranch.delete(String(p['workspaceKey']))
            return okRpc({})
          }
          case 'workspaceCommit': {
            const wsKey = String(p['workspaceKey'])
            const message = String(p['message'] ?? '')
            commitLog.push({ workspaceKey: wsKey, message })
            return okRpc({ id: `c-${String(commitLog.length)}`, message })
          }
          case 'branchDiff': {
            const from = String(p['from'])
            const to = String(p['to'])
            const fromFiles = branches.get(from) ?? new Map<string, Uint8Array>()
            const toFiles = branches.get(to) ?? new Map<string, Uint8Array>()
            const allKeys = new Set([...fromFiles.keys(), ...toFiles.keys()])
            const files: Array<{ path: string, status: string }> = []
            for (const rel of [...allKeys].sort((a, b) => a.localeCompare(b))) {
              const a = fromFiles.get(rel)
              const b = toFiles.get(rel)
              if (a === undefined && b !== undefined) files.push({ path: rel, status: 'added' })
              else if (a !== undefined && b === undefined) files.push({ path: rel, status: 'deleted' })
              else if (a !== undefined && b !== undefined && Buffer.compare(a, b) !== 0) files.push({ path: rel, status: 'modified' })
            }
            return okRpc({ files, patch: 'STALE-BRANCH-DIFF-SHOULD-NOT-BE-USED' })
          }
          case 'workspaceExec': {
            const wsKey = String(p['workspaceKey'])
            const cmd = String(p['shellCommand'] ?? '')
            const info = mountToBranch.get(wsKey)
            const branchName = info?.branch ?? 'work'
            const branchFiles = branches.get(branchName) ?? new Map<string, Uint8Array>()
            if (cmd.includes('__MAYFLY_HASH_RESULT__')) {
              if (unlinkDuringHashPath !== undefined) {
                const victim = unlinkDuringHashPath
                unlinkDuringHashPath = undefined
                await rm(victim, { force: true })
              }
              if (forceHashExecAbort) {
                forceHashExecAbort = false
                return okRpc({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true })
              }
              if (forceHashExecTimeout) {
                forceHashExecTimeout = false
                return okRpc({ exitCode: null, stdout: '', stderr: '', timedOut: true, aborted: false })
              }
              if (forceHashExecError) {
                forceHashExecError = false
                return okRpc({ exitCode: 1, stdout: '', stderr: 'node err', timedOut: false, aborted: false })
              }
              if (forceHashExecMalformed) {
                forceHashExecMalformed = false
                return okRpc({ exitCode: 0, stdout: '__MAYFLY_HASH_RESULT__:not-json\n', stderr: '', timedOut: false, aborted: false })
              }
              if (forceHashExecNonRecord) {
                forceHashExecNonRecord = false
                return okRpc({ exitCode: 0, stdout: '__MAYFLY_HASH_RESULT__:[]\n', stderr: '', timedOut: false, aborted: false })
              }
              if (forceHashExecMissingSentinel) {
                forceHashExecMissingSentinel = false
                return okRpc({ exitCode: 0, stdout: 'unexpected noise\n', stderr: '', timedOut: false, aborted: false })
              }
              if (forceHashExecEmptyOnce) {
                forceHashExecEmptyOnce = false
                return okRpc({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false })
              }
              const payload = extractStdinJson(cmd) as { root: string, paths: string[], countRoot?: string }
              hashChunkSizes.push(payload.paths.length)
              const out: Record<string, string | null> = Object.create(null) as Record<string, string | null>
              const symlinks: string[] = []
              for (const rel of payload.paths) {
                if (hasSymlinkSegment(rel)) {
                  symlinks.push(rel)
                  continue
                }
                const bytes = branchFiles.get(rel)
                out[rel] = bytes === undefined ? null : sha256Hex(bytes)
              }
              const countRoot = payload.countRoot
              const rootFileCount = countRoot === undefined
                ? undefined
                : (countRoot === info?.mountPath
                  ? branchFiles.size
                  : [...branchFiles.keys()].filter(k => k.startsWith(`${countRoot.slice((info?.mountPath.length ?? 0) + 1)}/`)).length)
              return okRpc({
                exitCode: 0,
                stdout: `__MAYFLY_HASH_RESULT__:${JSON.stringify({ hashes: out, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              })
            }
            if (cmd.includes('__MAYFLY_SYMLINK_CHECK__')) {
              if (forceSymlinkCheckMalformed) {
                forceSymlinkCheckMalformed = false
                return okRpc({ exitCode: 0, stdout: '__MAYFLY_SYMLINK_CHECK__:bad-json\n', stderr: '', timedOut: false, aborted: false })
              }
              if (forceSymlinkCheckNonRecord) {
                forceSymlinkCheckNonRecord = false
                return okRpc({ exitCode: 0, stdout: '__MAYFLY_SYMLINK_CHECK__:[]\n', stderr: '', timedOut: false, aborted: false })
              }
              if (forceSymlinkCheckMissingSentinel) {
                forceSymlinkCheckMissingSentinel = false
                return okRpc({ exitCode: 0, stdout: 'bad stdout\n', stderr: '', timedOut: false, aborted: false })
              }
              const payload = extractStdinJson(cmd) as { paths: string[], maxFileBytes?: number }
              symlinkCheckChunkSizes.push(payload.paths.length)
              const symlinks: string[] = []
              const oversized: Record<string, number> = Object.create(null) as Record<string, number>
              for (const rel of payload.paths) {
                if (hasSymlinkSegment(rel)) {
                  symlinks.push(rel)
                  continue
                }
                const bytes = branchFiles.get(rel)
                if (payload.maxFileBytes !== undefined && bytes !== undefined && bytes.byteLength > payload.maxFileBytes) {
                  oversized[rel] = bytes.byteLength
                }
              }
              return okRpc({
                exitCode: 0,
                stdout: `__MAYFLY_SYMLINK_CHECK__:${JSON.stringify({ symlinks, oversized })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              })
            }
            if (cmd.includes('tar -czf')) {
              tarInvokedCount += 1
              const archiveMatch = /MAYFLY_ARCHIVE_PATH='([^']+\.tar\.gz)'/u.exec(cmd)
              const listMatch = /MAYFLY_LIST_PATH='([^']+\.lst)'/u.exec(cmd)
              let rawList = extractStdinText(cmd)
              if (listMatch?.[1] !== undefined) {
                tarListFileUsed = true
                const listBytes = uploadedArchives.get(listMatch[1])
                rawList = listBytes === undefined ? '' : Buffer.from(listBytes).toString('utf8')
              }
              if (archiveMatch?.[1] !== undefined && rawList !== undefined) {
                const relList = rawList.split('\0').filter(Boolean)
                const stage = await makeTempDir()
                const existingRels = relList.filter(rel => branchFiles.has(rel))
                const uniqueDirs = new Set(existingRels.map(rel => path.dirname(path.join(stage, rel))))
                await Promise.all([...uniqueDirs].map(dir => mkdir(dir, { recursive: true })))
                await Promise.all(existingRels.map(rel => writeFile(path.join(stage, rel), branchFiles.get(rel)!)))
                const tgz = await createImportTarGz(stage, existingRels)
                uploadedArchives.set(archiveMatch[1], tgz)
              }
              return okRpc({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false })
            }
            if (cmd.includes('find "$MAYFLY_DEST" -mindepth 1 -maxdepth 1 -exec rm -rf')) {
              branchFiles.clear()
            }
            if (cmd.includes('-xzf "$MAYFLY_ARCHIVE"')) {
              const archPathMatch = /MAYFLY_ARCHIVE='([^']+\.tar\.gz)'/u.exec(cmd)
              const arch = archPathMatch?.[1] ? uploadedArchives.get(archPathMatch[1]) : undefined
              if (arch !== undefined) {
                const entries = await extractTarGzEntries(arch)
                for (const entry of entries) {
                  branchFiles.set(entry.path, entry.content)
                }
              }
              return okRpc({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false })
            }
            return okRpc({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false })
          }
          case 'workspaceFileOp': {
            const wsKey = String(p['workspaceKey'])
            const info = mountToBranch.get(wsKey)
            const branchName = info?.branch ?? 'work'
            const mountPath = info?.mountPath ?? '/mnt/ws-root'
            const branchFiles = branches.get(branchName) ?? new Map<string, Uint8Array>()
            const op = p['opPayload'] as { op: string, filePath?: string }
            const rel = (op.filePath ?? '').replace(new RegExp(`^${mountPath}/?`, 'u'), '').replace(/^\/+/u, '')
            if (op.op === 'stat') {
              const bytes = branchFiles.get(rel)
              if (bytes !== undefined) {
                const size = forceRemoteOversizedFallback ? MAX_DIFF_INPUT_BYTES + 500 : bytes.byteLength
                return okRpc({ type: 'file', size, dev: 1, ino: 1, mtimeNs: '0', ctimeNs: '0', mode: 0o644 })
              }
              if ([...branchFiles.keys()].some(k => k.startsWith(`${rel}/`))) {
                return okRpc({ type: 'directory', size: 0, dev: 1, ino: 1, mtimeNs: '0', ctimeNs: '0', mode: 0o755 })
              }
              return okRpc(null)
            }
            if (op.op === 'read') {
              const bytes = branchFiles.get(rel)
              if (bytes === undefined) {
                return {
                  exitCode: 0,
                  stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'ExecFailed', message: 'ENOENT' } })}\n`,
                  stderr: '',
                  timedOut: false,
                  aborted: false,
                }
              }
              return okRpc({
                content: Buffer.from(bytes).toString('base64'),
                encoding: 'base64',
                size: bytes.byteLength,
                stat: { type: 'file', size: bytes.byteLength, dev: 1, ino: 1, mtimeNs: '0', ctimeNs: '0', mode: 0o644 },
              })
            }
            return okRpc({})
          }
          case 'fileRead': {
            if (forceFileReadNonNotFound) {
              forceFileReadNonNotFound = false
              return {
                exitCode: 0,
                stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'Unauthorized', message: 'denied' } })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              }
            }
            if (forceFileReadEisdir) {
              forceFileReadEisdir = false
              return {
                exitCode: 0,
                stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'ExecFailed', message: 'EISDIR: illegal operation on a directory' } })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              }
            }
            const branch = String(p['branch'])
            const rel = String(p['filePath']).replace(/^\/+/u, '')
            const bytes = branches.get(branch)?.get(rel)
            if (bytes === undefined) {
              return {
                exitCode: 0,
                stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'NotFound', message: `missing ${rel}` } })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              }
            }
            return okRpc({ content: Buffer.from(bytes).toString('base64'), encoding: 'base64', size: bytes.byteLength })
          }
          case 'fileStat': {
            const branch = String(p['branch'])
            const rel = String(p['filePath']).replace(/^\/+/u, '')
            const branchFiles = branches.get(branch) ?? new Map<string, Uint8Array>()
            const bytes = branchFiles.get(rel)
            if (bytes !== undefined) {
              const size = forceRemoteOversizedFallback ? MAX_DIFF_INPUT_BYTES + 500 : bytes.byteLength
              return okRpc({ type: 'file', size, dev: 1, ino: 1, mtimeNs: '0', ctimeNs: '0', mode: 0o644 })
            }
            if ([...branchFiles.keys()].some(k => k.startsWith(`${rel}/`))) {
              return okRpc({ type: 'directory', size: 0, dev: 1, ino: 1, mtimeNs: '0', ctimeNs: '0', mode: 0o755 })
            }
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code: 'NotFound', message: `missing ${rel}` } })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
          default:
            return okRpc({})
        }
      },
    }

    let gitDirtyFlag = false
    const svc = new MayflySandboxService(new Context(), {
      driverFactory: () => virtualDriver,
      gitStatusRunner: async () => gitDirtyFlag,
    })
    const mainAgent = { id: 'sess-3way' as SessionId } as Agent
    const bound = svc.bindSession({ sessionId: 'sess-3way', hostRoot, agent: mainAgent, driver: virtualDriver })
    const ctrl = svc.createTransferController()
    const sig = new AbortController().signal

    // --- 1. Cold import-preview fast-path (no wake!) ---
    await writeFile(path.join(hostRoot, 'src', 'same.ts'), 'export const same = 1\n')
    await writeFile(path.join(hostRoot, 'src', 'ff.ts'), 'export const ff = "host-v2"\n')
    await writeFile(path.join(hostRoot, 'src', 'both.ts'), 'export const both = "host-edit"\n')
    await writeFile(path.join(hostRoot, 'src', 'brand-new.ts'), 'export const added = true\n')

    const coldActionPreview = await svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'import-preview',
    }, sig)
    expect(coldActionPreview.status.state).toBe('cold')
    expect(coldActionPreview.importPreview).toMatchObject({
      mode: 'workspace',
      branch: 'work',
      fileCount: 4,
      unchangedCount: 0,
      conflictCount: 0,
      conflicts: [],
    })
    expect(coldActionPreview.importPreview?.files.every(f => f.disposition === 'added')).toBe(true)
    expect(coldActionPreview.importPreview?.patch).toContain('+export const same = 1')

    const coldNoDiff = await svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'import-preview',
      includeDiff: false,
    }, sig)
    expect(coldNoDiff.importPreview?.patch).toBe('')
    expect(coldNoDiff.importPreview?.files.every(f => f.binary === false)).toBe(true)

    // --- 2. Wake & seed 3-way diverged state on host-base and work ---
    await svc.performAction('sess-3way', { sessionId: 'sess-3way' as SessionId, action: 'wake' }, sig)
    const binding = ctrl.resolveAgentBinding(mainAgent)!

    // Baseline (host-base)
    setBranchFile(HOST_BASE_BRANCH, 'src/same.ts', 'export const same = 1\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/ff.ts', 'export const ff = "v1"\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/both.ts', 'export const both = "v1"\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/stale-deleted-on-host.ts', 'stale\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/del-clean.ts', 'delete-me\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/del-conflict.ts', 'base-del\n')

    // Sandbox (work): same untouched, ff untouched, both edited, export-only added, del-clean & del-conflict deleted
    setBranchFile('work', 'src/same.ts', 'export const same = 1\n')
    setBranchFile('work', 'src/ff.ts', 'export const ff = "v1"\n')
    setBranchFile('work', 'src/both.ts', 'export const both = "sandbox-edit"\n')
    setBranchFile('work', 'src/sbx-only.ts', 'export const sbx = 42\n')
    setBranchFile('work', 'src/sbx-ff.ts', 'export const sbxFf = "sandbox-v2"\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/sbx-ff.ts', 'export const sbxFf = "v1"\n')
    setBranchFile('work', 'src/bin.dat', new Uint8Array([0x00, 0x01, 0x02, 0x03]))
    setBranchFile(HOST_BASE_BRANCH, 'src/bin.dat', new Uint8Array([0x00, 0x01]))

    // Host files for export test too:
    await writeFile(path.join(hostRoot, 'src', 'sbx-ff.ts'), 'export const sbxFf = "v1"\n')
    await writeFile(path.join(hostRoot, 'src', 'del-clean.ts'), 'delete-me\n')
    await writeFile(path.join(hostRoot, 'src', 'del-conflict.ts'), 'host-modified-after-import\n')
    await writeFile(path.join(hostRoot, 'src', 'bin.dat'), new Uint8Array([0x00, 0x01]))

    // --- 3. Import 3-way preview & conflict policies ---
    const warmImportPreview = await svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'import-preview',
      paths: ['src/same.ts', 'src/ff.ts', 'src/both.ts', 'src/brand-new.ts'],
    }, sig)
    expect(warmImportPreview.importPreview).toMatchObject({
      mode: 'paths',
      fileCount: 3, // src/same.ts deduped!
      unchangedCount: 1,
      conflictCount: 1,
      conflicts: ['src/both.ts'],
    })
    const byPathImp = new Map(warmImportPreview.importPreview!.files.map(f => [f.path, f]))
    expect(byPathImp.has('src/same.ts')).toBe(false)
    expect(byPathImp.get('src/brand-new.ts')?.disposition).toBe('added')
    expect(byPathImp.get('src/ff.ts')?.disposition).toBe('fast-forward')
    expect(byPathImp.get('src/both.ts')?.disposition).toBe('conflict')
    // Real Sandbox-vs-Host unified diff on conflict in combined patch!
    expect(warmImportPreview.importPreview!.patch).toContain('-export const both = "sandbox-edit"')
    expect(warmImportPreview.importPreview!.patch).toContain('+export const both = "host-edit"')
    expect(warmImportPreview.importPreview!.patch.indexOf('src/both.ts'))
      .toBeLessThan(warmImportPreview.importPreview!.patch.indexOf('src/brand-new.ts'))

    // Import onConflict: 'fail' (default) rejects with SANDBOX_CONFLICT without uploading or committing
    const uploadsBeforeFail = uploadPaths.length
    const commitsBeforeFail = commitLog.length
    await expect(ctrl.applyImport(binding, { paths: ['src/same.ts', 'src/ff.ts', 'src/both.ts'] }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })
    expect(uploadPaths.length).toBe(uploadsBeforeFail)
    expect(commitLog.length).toBe(commitsBeforeFail)

    // Import onConflict: 'skip' when ALL selected changed files are conflicts -> zero-upload no-op
    const allSkipImp = await ctrl.applyImport(binding, { paths: ['src/same.ts', 'src/both.ts'], onConflict: 'skip' }, sig)
    expect(allSkipImp).toMatchObject({
      dryRun: false,
      fileCount: 0,
      archiveBytes: 0,
      unchangedCount: 1,
      conflictCount: 1,
      conflicts: ['src/both.ts'],
      skipped: ['src/both.ts'],
      commitId: null,
    })
    expect(uploadPaths.length).toBe(uploadsBeforeFail)

    // Import onConflict: 'skip' (partial) skips conflict, uploads only ff + brand-new, creates pre-import checkpoint BEFORE import commit, returns skippedFiles via Remote
    commitLog.length = 0
    const skipImpAction = await svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'import',
      paths: ['src/same.ts', 'src/ff.ts', 'src/both.ts', 'src/brand-new.ts'],
      onConflict: 'skip',
    }, sig)
    expect(skipImpAction.importedFiles).toBe(2)
    expect(skipImpAction.skippedFiles).toEqual(['src/both.ts'])
    expect(commitLog.map(c => c.message)).toEqual([
      'mayfly: pre-import checkpoint',
      'mayfly: import selected paths',
      'mayfly: sync host-base after targeted import',
    ])
    // Sandbox src/both.ts preserved!
    expect(Buffer.from(branches.get('work')!.get('src/both.ts')!).toString('utf8')).toBe('export const both = "sandbox-edit"\n')
    expect(Buffer.from(branches.get('work')!.get('src/ff.ts')!).toString('utf8')).toBe('export const ff = "host-v2"\n')

    // Re-importing identical files skips upload & creates NO spurious commit
    const uploadsBeforeDedup = uploadPaths.length
    const commitsBeforeDedup = commitLog.length
    const dedupImp = await ctrl.applyImport(binding, { paths: ['src/same.ts', 'src/ff.ts', 'src/brand-new.ts'] }, sig)
    expect(dedupImp).toMatchObject({ fileCount: 0, unchangedCount: 3, conflictCount: 0, commitId: null })
    expect(uploadPaths.length).toBe(uploadsBeforeDedup)
    expect(commitLog.length).toBe(commitsBeforeDedup)

    // Workspace re-import with onConflict: 'skip' uploads only non-conflicting files without overwriting/clearing skipped conflict in host-base
    await writeFile(path.join(hostRoot, 'src', 'extra-ws.ts'), 'export const extra = 1\n')
    const skipWsImp = await ctrl.applyImport(binding, { onConflict: 'skip', includeDiff: false }, sig)
    expect(skipWsImp.skipped).toContain('src/both.ts')
    expect(skipWsImp.files).toContain('src/extra-ws.ts')
    expect(skipWsImp.patch).toBe('')
    expect(branches.get(HOST_BASE_BRANCH)!.has('src/stale-deleted-on-host.ts')).toBe(true)
    expect(Buffer.from(branches.get(HOST_BASE_BRANCH)!.get('src/both.ts')!).toString('utf8')).toBe('export const both = "v1"\n')

    // Workspace re-import with onConflict: 'overwrite' skips unchanged files, creates pre-import checkpoint, and mirrors ALL selectionFiles into host-base (pruning stale files!)
    commitLog.length = 0
    const overwriteWsImp = await ctrl.applyImport(binding, { onConflict: 'overwrite' }, sig)
    expect(overwriteWsImp.unchangedCount).toBeGreaterThanOrEqual(3)
    expect(overwriteWsImp.conflictCount).toBeGreaterThanOrEqual(1)
    expect(overwriteWsImp.skipped).toEqual([])
    expect(commitLog[0]?.message).toBe('mayfly: pre-import checkpoint')
    expect(branches.get(HOST_BASE_BRANCH)!.has('src/stale-deleted-on-host.ts')).toBe(false)
    expect(Buffer.from(branches.get('work')!.get('src/both.ts')!).toString('utf8')).toBe('export const both = "host-edit"\n')
    expect(Buffer.from(branches.get(HOST_BASE_BRANCH)!.get('src/both.ts')!).toString('utf8')).toBe('export const both = "host-edit"\n')
    expect(Buffer.from(branches.get(HOST_BASE_BRANCH)!.get('src/same.ts')!).toString('utf8')).toBe('export const same = 1\n')

    // Fix 5: Full-workspace re-import when ALL files are unchanged still refreshes stale/missing host-base without uploading from Host!
    setBranchFile(HOST_BASE_BRANCH, 'src/same.ts', 'stale-base-version\n')
    setBranchFile(HOST_BASE_BRANCH, 'src/orphaned-stale.ts', 'must-be-pruned\n')
    const uploadsBeforeHbRefresh = uploadPaths.length
    commitLog.length = 0
    const hbRefreshImp = await ctrl.applyImport(binding, {}, sig)
    expect(hbRefreshImp).toMatchObject({ fileCount: 0, archiveBytes: 0, commitId: null })
    expect(hbRefreshImp.unchangedCount).toBeGreaterThanOrEqual(4)
    expect(uploadPaths.length).toBe(uploadsBeforeHbRefresh)
    expect(commitLog.map(c => c.message)).toEqual(['mayfly: sync host-base after workspace import'])
    expect(Buffer.from(branches.get(HOST_BASE_BRANCH)!.get('src/same.ts')!).toString('utf8')).toBe('export const same = 1\n')
    expect(branches.get(HOST_BASE_BRANCH)!.has('src/orphaned-stale.ts')).toBe(false)

    // Repeating full-workspace re-import when host-base ALREADY matches selectionFiles & count does 0 uploads and 0 commits!
    commitLog.length = 0
    const idempotentWsImp = await ctrl.applyImport(binding, {}, sig)
    expect(idempotentWsImp).toMatchObject({ fileCount: 0, commitId: null })
    expect(commitLog).toEqual([])

    // Legacy sandbox missing host-base: full-workspace re-import with 0 uploads still forks & seeds host-base!
    hideHostBaseBranch = true
    commitLog.length = 0
    const legacyRefreshImp = await ctrl.applyImport(binding, {}, sig)
    expect(legacyRefreshImp).toMatchObject({ fileCount: 0, commitId: null })
    expect(commitLog.map(c => c.message)).toEqual(['mayfly: sync host-base after workspace import'])
    hideHostBaseBranch = false

    // --- 4. Export 3-way preview & conflict policies (including localDirty === false, deletion conflict, binary diff, batch host-base mount >=4 files) ---
    // Reset work & host-base to clean 3-way export scenario with >= 4 Host-existing files so host-base batch mount triggers!
    setBranchFile(HOST_BASE_BRANCH, 'src/same.ts', 'export const same = 1\n')
    setBranchFile('work', 'src/same.ts', 'export const same = 1\n')

    // 1) Host === host-base, Sandbox changed -> fast-forward
    setBranchFile(HOST_BASE_BRANCH, 'src/sbx-ff.ts', 'export const sbxFf = "v1"\n')
    setBranchFile('work', 'src/sbx-ff.ts', 'export const sbxFf = "sandbox-v2"\n')
    await writeFile(path.join(hostRoot, 'src', 'sbx-ff.ts'), 'export const sbxFf = "v1"\n')

    // 2) Host !== host-base AND Host !== Sandbox (and localDirty === false!) -> conflict!
    setBranchFile(HOST_BASE_BRANCH, 'src/both.ts', 'export const both = "v1"\n')
    setBranchFile('work', 'src/both.ts', 'export const both = "sandbox-v2"\n')
    await writeFile(path.join(hostRoot, 'src', 'both.ts'), 'export const both = "host-committed-v2"\n')

    // 3) Sandbox deleted, Host === host-base -> clean deleted
    setBranchFile(HOST_BASE_BRANCH, 'src/del-clean.ts', 'delete-me\n')
    branches.get('work')!.delete('src/del-clean.ts')
    await writeFile(path.join(hostRoot, 'src', 'del-clean.ts'), 'delete-me\n')

    // 4) Sandbox deleted, Host !== host-base -> deletion conflict!
    setBranchFile(HOST_BASE_BRANCH, 'src/del-conflict.ts', 'base-del\n')
    branches.get('work')!.delete('src/del-conflict.ts')
    await writeFile(path.join(hostRoot, 'src', 'del-conflict.ts'), 'host-modified-after-import\n')

    // 5) Binary fast-forward
    setBranchFile(HOST_BASE_BRANCH, 'src/bin.dat', new Uint8Array([0x00, 0x01]))
    setBranchFile('work', 'src/bin.dat', new Uint8Array([0x00, 0x01, 0x02, 0x03]))
    await writeFile(path.join(hostRoot, 'src', 'bin.dat'), new Uint8Array([0x00, 0x01]))

    // 6) Sandbox-only added file
    branches.get(HOST_BASE_BRANCH)!.delete('src/sbx-only.ts')
    setBranchFile('work', 'src/sbx-only.ts', 'export const sbx = 42\n')

    // 7) Sandbox modified to exact same content as Host -> unchanged dedup!
    setBranchFile(HOST_BASE_BRANCH, 'src/converged.ts', 'base\n')
    setBranchFile('work', 'src/converged.ts', 'converged\n')
    await writeFile(path.join(hostRoot, 'src', 'converged.ts'), 'converged\n')

    // Export 3-way preview & conflict policies (including localDirty === false, deletion conflict, binary diff, 1-RPC fileHashBatch on host-base)
    const expPreview = await ctrl.previewExport(binding, {}, sig)
    expect(expPreview.localDirty).toBe(false)
    expect(expPreview.unchangedCount).toBe(1) // src/converged.ts deduped!
    expect(expPreview.conflictCount).toBe(2)
    expect(expPreview.conflicts).toEqual(['src/both.ts', 'src/del-conflict.ts'])
    expect(expPreview.counts).toEqual({
      total: 6,
      added: 1,
      modified: 3,
      deleted: 2,
      conflicts: 2,
      unchanged: 1,
    })
    const expByPath = new Map(expPreview.files.map(f => [f.path, f]))
    expect(expByPath.has('src/converged.ts')).toBe(false)
    expect(expByPath.get('src/sbx-only.ts')?.disposition).toBe('added')
    expect(expByPath.get('src/sbx-ff.ts')?.disposition).toBe('fast-forward')
    expect(expByPath.get('src/both.ts')?.disposition).toBe('conflict')
    expect(expByPath.get('src/del-clean.ts')).toMatchObject({ status: 'deleted', disposition: 'deleted' })
    expect(expByPath.get('src/del-conflict.ts')).toMatchObject({ status: 'deleted', disposition: 'conflict' })
    expect(expByPath.get('src/bin.dat')).toMatchObject({ binary: true, disposition: 'fast-forward' })
    // Default includeDiff ('conflicts') computes unified diffs ONLY for conflicts!
    expect(expPreview.patch).not.toContain('STALE-BRANCH-DIFF-SHOULD-NOT-BE-USED')
    expect(expPreview.patch).not.toContain('src/sbx-ff.ts')
    expect(expPreview.patch).toContain('-export const both = "host-committed-v2"')
    expect(expPreview.patch).toContain('+export const both = "sandbox-v2"')

    // includeDiff: true computes diffs for all changed files including binary fast-forward
    const expAllDiff = await ctrl.previewExport(binding, { includeDiff: true }, sig)
    expect(expAllDiff.patch).toContain('Binary files differ')
    expect(expAllDiff.patch).toContain('src/sbx-ff.ts')

    // Export preview with includeDiff: false omits patch
    const expNoDiff = await ctrl.previewExport(binding, { includeDiff: false }, sig)
    expect(expNoDiff.patch).toBe('')

    // Export paths mode also detects conflict on src/both.ts
    const pathsConflictPreview = await ctrl.previewExport(binding, { paths: ['src/both.ts'] }, sig)
    expect(pathsConflictPreview.conflictCount).toBe(1)
    expect(pathsConflictPreview.conflicts).toEqual(['src/both.ts'])
    await expect(ctrl.applyExport(binding, { paths: ['src/both.ts'] }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })

    // Fix 1: Invalid onConflict strings fail closed everywhere without overwriting conflicts
    await expect(ctrl.previewImport(binding, { onConflict: 'force' as never }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.applyImport(binding, { onConflict: 'FAIL' as never }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.previewExport(binding, { onConflict: 'force' as never }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(ctrl.applyExport(binding, { onConflict: 'force' as never }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE' })
    await expect(svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'export-apply',
      confirm: true,
      onConflict: 'force' as never,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })
    await expect(svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'import',
      onConflict: 'force' as never,
    }, sig)).rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed' })

    // Fix 7: TRANSFER_CONFLICT precedes LOCAL_DIRTY, and 0-effective-files skip bypasses LOCAL_DIRTY
    gitDirtyFlag = true
    await expect(ctrl.applyExport(binding, {}, sig)).rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })
    const zeroEffectiveDirtySkip = await ctrl.applyExport(binding, { paths: ['src/both.ts'], onConflict: 'skip' }, sig)
    expect(zeroEffectiveDirtySkip).toMatchObject({ applied: [], deleted: [], skipped: ['src/both.ts'], patch: '' })
    gitDirtyFlag = false

    // Fix 4: targetDir export NEVER uses host-base/targetDir/rel as baseHash (unrelated Host file at docs/ must flag conflict!)
    await mkdir(path.join(hostRoot, 'docs', 'src'), { recursive: true })
    await writeFile(path.join(hostRoot, 'docs', 'src', 'sbx-ff.ts'), 'unrelated-host-doc\n')
    await writeFile(path.join(hostRoot, 'docs', 'src', 'del-clean.ts'), 'unrelated-host-doc-del\n')
    setBranchFile(HOST_BASE_BRANCH, 'docs/src/sbx-ff.ts', 'unrelated-host-doc\n')
    setBranchFile(HOST_BASE_BRANCH, 'docs/src/del-clean.ts', 'unrelated-host-doc-del\n')
    const targetDirPreview = await ctrl.previewExport(binding, { targetDir: 'docs' }, sig)
    expect(targetDirPreview.conflicts).toContain('src/sbx-ff.ts')
    expect(targetDirPreview.conflicts).toContain('src/del-clean.ts')
    await expect(ctrl.applyExport(binding, { targetDir: 'docs' }, sig)).rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })
    expect(await readFile(path.join(hostRoot, 'docs', 'src', 'sbx-ff.ts'), 'utf8')).toBe('unrelated-host-doc\n')
    expect(await readFile(path.join(hostRoot, 'docs', 'src', 'del-clean.ts'), 'utf8')).toBe('unrelated-host-doc-del\n')
    branches.get(HOST_BASE_BRANCH)!.delete('docs/src/sbx-ff.ts')
    branches.get(HOST_BASE_BRANCH)!.delete('docs/src/del-clean.ts')
    await rm(path.join(hostRoot, 'docs'), { recursive: true, force: true })

    // Export onConflict: 'fail' (default) rejects even when localDirty === false!
    await expect(ctrl.applyExport(binding, {}, sig)).rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })
    expect(existsSync(path.join(hostRoot, 'src', 'sbx-only.ts'))).toBe(false)

    // Export onConflict: 'skip' applies non-conflicts, skips both conflicts, leaves conflicted Host files untouched!
    const expSkipAction = await svc.performAction('sess-3way', {
      sessionId: 'sess-3way' as SessionId,
      action: 'export-apply',
      confirm: true,
      onConflict: 'skip',
    }, sig)
    expect(expSkipAction.appliedFiles).toEqual(['src/bin.dat', 'src/sbx-ff.ts', 'src/sbx-only.ts'])
    expect(expSkipAction.deletedFiles).toEqual(['src/del-clean.ts'])
    expect(expSkipAction.skippedFiles).toEqual(['src/both.ts', 'src/del-conflict.ts'])
    expect(await readFile(path.join(hostRoot, 'src', 'both.ts'), 'utf8')).toBe('export const both = "host-committed-v2"\n')
    expect(await readFile(path.join(hostRoot, 'src', 'del-conflict.ts'), 'utf8')).toBe('host-modified-after-import\n')
    expect(await readFile(path.join(hostRoot, 'src', 'sbx-ff.ts'), 'utf8')).toBe('export const sbxFf = "sandbox-v2"\n')
    expect(existsSync(path.join(hostRoot, 'src', 'del-clean.ts'))).toBe(false)

    // Export onConflict: 'overwrite' applies the remaining conflicts (modifies src/both.ts and deletes src/del-conflict.ts)
    const expOverwrite = await ctrl.applyExport(binding, { onConflict: 'overwrite' }, sig)
    expect(expOverwrite.applied).toEqual(['src/both.ts'])
    expect(expOverwrite.deleted).toEqual(['src/del-conflict.ts'])
    expect(expOverwrite.skipped).toEqual([])
    expect(await readFile(path.join(hostRoot, 'src', 'both.ts'), 'utf8')).toBe('export const both = "sandbox-v2"\n')
    expect(existsSync(path.join(hostRoot, 'src', 'del-conflict.ts'))).toBe(false)

    // --- 5. Subagent mounted branch + unmounted branch + hash fallback / abort / error edges ---
    const subAgent = { id: 'sub-3way' as SessionId } as Agent
    const subBinding = await bound.subagents.onSubagentSpawn({
      parentBinding: binding,
      childAgent: subAgent,
      childLabel: 'worker',
    })
    setBranchFile(subBinding.branchName, 'src/same.ts', 'export const same = 1\n')
    const subImpPreview = await ctrl.previewImport(binding, { branch: subBinding.branchName, paths: ['src/same.ts'] }, sig)
    expect(subImpPreview.unchangedCount).toBe(1)
    expect(subImpPreview.fileCount).toBe(0)

    // Unmounted branch ('feat-extra') with 1 file uses 1-RPC binary-safe fileHashBatch (BATCH_HASH_MOUNT_THRESHOLD = 1)
    const featPreview = await ctrl.previewImport(binding, { branch: 'feat-extra', paths: ['src/same.ts'] }, sig)
    expect(featPreview.fileCount).toBe(1)
    expect(featPreview.fileDetails[0]?.disposition).toBe('added')

    // Fallback fileRead when batch hash returns empty stdout: non-NOT_FOUND propagates; EISDIR treats path as absent
    forceHashExecEmptyOnce = true
    forceFileReadNonNotFound = true
    await expect(ctrl.previewImport(binding, { branch: 'feat-extra', paths: ['src/same.ts'] }, sig))
      .rejects.toThrow(/denied/u)

    forceHashExecEmptyOnce = true
    forceFileReadEisdir = true
    expect((await ctrl.previewImport(binding, { branch: 'feat-extra', paths: ['src/same.ts'] }, sig)).fileCount).toBe(1)

    // Fix 3: Hash script abort throws ABORTED; error / timeout / malformed / non-record / missing sentinel ALL FAIL CLOSED!
    forceHashExecAbort = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'ABORTED' })

    forceHashExecTimeout = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    forceHashExecError = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    forceHashExecMalformed = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    forceHashExecNonRecord = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    forceHashExecMissingSentinel = true
    await expect(ctrl.previewImport(binding, { paths: ['src/same.ts'] }, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    // Fix 2: Ancestor symlink escape rejected in BOTH BATCH_HASH_SCRIPT and readSandboxFiles BEFORE tar!
    await mkdir(path.join(hostRoot, 'linkdir'), { recursive: true })
    await writeFile(path.join(hostRoot, 'linkdir', 'secret.txt'), 'host-val\n')
    setBranchFile('work', 'linkdir/secret.txt', 'sandbox-secret\n')
    virtualSymlinks.add('linkdir')
    await expect(ctrl.previewImport(binding, { paths: ['linkdir/secret.txt'] }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })

    tarInvokedCount = 0
    await expect(ctrl.previewExport(binding, {}, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    expect(tarInvokedCount).toBe(0)
    virtualSymlinks.clear()
    branches.get('work')!.delete('linkdir/secret.txt')
    await rm(path.join(hostRoot, 'linkdir'), { recursive: true, force: true })

    // VALIDATE_SYMLINKS_SCRIPT fail-closed checks on malformed / non-record / missing sentinel output
    setBranchFile('work', 'src/sym-check-target.ts', 'v2\n')
    forceSymlinkCheckMalformed = true
    await expect(ctrl.previewExport(binding, {}, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    forceSymlinkCheckNonRecord = true
    await expect(ctrl.previewExport(binding, {}, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    forceSymlinkCheckMissingSentinel = true
    await expect(ctrl.previewExport(binding, {}, sig)).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
    branches.get('work')!.delete('src/sym-check-target.ts')

    // Fix 6: Oversized files (>256 KiB) on Host (cold & warm) and Sandbox (batch check & fallback) emit bounded summaries without OOM
    await writeFile(path.join(hostRoot, 'src', 'huge-host.txt'), 'H'.repeat(MAX_DIFF_INPUT_BYTES + 256))
    setBranchFile('work', 'src/huge-remote.txt', 'R'.repeat(MAX_DIFF_INPUT_BYTES + 256))
    setBranchFile(HOST_BASE_BRANCH, 'src/huge-remote.txt', 'R0\n')
    await writeFile(path.join(hostRoot, 'src', 'huge-remote.txt'), 'local-small\n')
    const oversizedWarmImp = await ctrl.previewImport(binding, { paths: ['src/huge-host.txt', 'src/huge-remote.txt'], includeDiff: true }, sig)
    expect(oversizedWarmImp.patch).toContain('src/huge-host.txt')
    expect(oversizedWarmImp.patch).toContain('src/huge-remote.txt')
    expect(oversizedWarmImp.patch).toContain('large text diff omitted')
    // Fallback oversized stat guard when downloadBytes returns empty
    setBranchFile('feat-extra', 'src/small-host.txt', 'remote-small\n')
    await writeFile(path.join(hostRoot, 'src', 'small-host.txt'), 'host-small\n')
    forceRemoteOversizedFallback = true
    const fallbackOversized = await ctrl.previewImport(binding, { branch: 'feat-extra', paths: ['src/small-host.txt'], includeDiff: true }, sig)
    forceRemoteOversizedFallback = false
    expect(fallbackOversized.patch).toContain('large text diff omitted')
    await rm(path.join(hostRoot, 'src', 'huge-host.txt'), { force: true })
    await rm(path.join(hostRoot, 'src', 'huge-remote.txt'), { force: true })
    await rm(path.join(hostRoot, 'src', 'small-host.txt'), { force: true })
    branches.get('work')!.delete('src/huge-remote.txt')
    branches.get(HOST_BASE_BRANCH)!.delete('src/huge-remote.txt')
    branches.get('feat-extra')!.delete('src/small-host.txt')

    // Fix 7: Vanished-file race during warm import skips in workspace mode and throws PATH_NOT_FOUND in paths mode (never fabricates 0 bytes!)
    const vanishedPath = path.join(hostRoot, 'src', 'vanishing.ts')
    await writeFile(vanishedPath, 'temporary\n')
    unlinkDuringHashPath = vanishedPath
    await expect(ctrl.previewImport(binding, { paths: ['src/vanishing.ts'] }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_PATH_NOT_FOUND' })
    await writeFile(vanishedPath, 'temporary\n')
    unlinkDuringHashPath = vanishedPath
    const wsVanishPreview = await ctrl.previewImport(binding, {}, sig)
    expect(wsVanishPreview.files).not.toContain('src/vanishing.ts')

    // Fix 3: Large path batches (>24 KiB stdin) chunk BATCH_HASH_SCRIPT & VALIDATE_SYMLINKS_SCRIPT and use temp list file for tar -czf (no E2BIG!)
    const longBatchDir = path.join(hostRoot, 'batch-' + 'a'.repeat(55))
    await mkdir(longBatchDir, { recursive: true })
    const longRelPrefix = `batch-${'a'.repeat(55)}`
    await Promise.all(Array.from({ length: 360 }, (_, i) => {
      const name = `file-${String(i).padStart(4, '0')}-${'b'.repeat(20)}.txt`
      setBranchFile('work', `${longRelPrefix}/${name}`, `sbx-${String(i)}\n`)
      return writeFile(path.join(longBatchDir, name), `v-${String(i)}\n`)
    }))
    hashChunkSizes.length = 0
    symlinkCheckChunkSizes.length = 0
    tarListFileUsed = false
    listCleanupRmCount = 0
    const largeBatchPreview = await ctrl.previewImport(binding, { paths: [longRelPrefix], includeDiff: false }, sig)
    expect(largeBatchPreview.fileCount).toBe(360)
    expect(hashChunkSizes.length).toBeGreaterThanOrEqual(2)

    const largeExportPreview = await ctrl.previewExport(binding, { includeDiff: false }, sig)
    expect(largeExportPreview.fileCount).toBeGreaterThanOrEqual(360)
    expect(symlinkCheckChunkSizes.length).toBeGreaterThanOrEqual(2)
    expect(tarListFileUsed).toBe(true)
    expect(listCleanupRmCount).toBeGreaterThanOrEqual(1)
    await rm(longBatchDir, { recursive: true, force: true })

    // Unbound session auto-binds cold on Remote import-preview without waking when workspace has no persisted sandbox (including oversized binary cold diff!)
    const freshAutoRoot = await makeTempDir()
    await writeFile(path.join(freshAutoRoot, 'fresh.txt'), 'hello\n')
    await writeFile(path.join(freshAutoRoot, 'big.bin'), Buffer.concat([Buffer.from([0x00, 0x01]), Buffer.alloc(MAX_DIFF_INPUT_BYTES + 64, 0x42)]))
    const autoCtx = new Context()
    autoCtx.provide('sessions', {
      get: (id: string) => id === 'sess-auto-preview' ? { id, header: { cwd: freshAutoRoot } } : undefined,
    } as never)
    const autoSvc = new MayflySandboxService(autoCtx, {
      resolveApiKey: () => 'tok-auto',
      driverFactory: () => virtualDriver,
    })
    const autoPreview = await autoSvc.performAction('sess-auto-preview', {
      sessionId: 'sess-auto-preview' as SessionId,
      action: 'import-preview',
    }, sig)
    expect(autoPreview.status.state).toBe('cold')
    expect(autoPreview.importPreview?.fileCount).toBe(2)
    expect(autoPreview.importPreview?.patch).toContain('Binary files differ')
    await autoSvc.dispose()

    await svc.dispose()
  }, 45_000)

  it('skips redundant current-branch workspaceMount on transfer and recovers mount path when LayerFS reports already has a Workspace named', async () => {
    const sig = new AbortController().signal
    const hostRoot = await makeTempDir()
    await writeFile(path.join(hostRoot, 'hello.txt'), 'world\n')

    // 1. After onCreated mounts work:ws-root, transfer on currentBranch must NOT redundantly call workspaceMount
    let currentBranchMountCalls = 0
    const baseFake = makeFakeDriver({
      onRpc: (action, params) => {
        if (action === 'workspaceMount' && params['branch'] === 'work') {
          currentBranchMountCalls += 1
        }
        return undefined
      },
    })
    const svc = new MayflySandboxService(new Context(), {
      resolveApiKey: () => 'tok-mount',
      driverFactory: () => baseFake.driver,
    })
    const bound = svc.bindSession({ sessionId: 's-no-remount', hostRoot, driver: baseFake.driver })
    await svc.performAction('s-no-remount', { sessionId: 's-no-remount' as SessionId, action: 'wake' }, sig)
    expect(currentBranchMountCalls).toBe(1)
    expect(bound.workspaceMountPath).toBe('/var/lib/layerfs/sbx/workspaces/ws-root')

    await svc.performAction('s-no-remount', { sessionId: 's-no-remount' as SessionId, action: 'import' }, sig)
    expect(currentBranchMountCalls).toBe(1)
    await svc.dispose()

    // 2. Resuming a persisted sandbox where LayerFS reports "already has a Workspace named ws-root"
    //    recovers the real mount path via workspaceExec('pwd') when workspaceMountPath was DEFAULT_SANDBOX_ROOT
    const resumeRoot = await makeTempDir()
    await writeWorkspaceSandboxState(resumeRoot, {
      version: 1,
      sandboxId: 'sbx-persisted-mount',
      template: 'base',
      currentBranch: 'work',
      publishedLayer: null,
      storageTier: 'loop-ext4',
      state: 'paused',
      updatedAt: new Date().toISOString(),
    })
    let pwdMode: 'ok' | 'fail' = 'ok'
    const resumeBase = makeFakeDriver({ preservesFuse: false })
    const resumeDriver: SandboxDriver = {
      ...resumeBase.driver,
      async exec(inst, req) {
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
          if (parsed.action === 'workspaceMount') {
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({
                ok: false,
                error: {
                  code: 'INTERNAL',
                  message: 'Sandbox main already has a Workspace named ws-root: pick another name, or unmount `main:ws-root` first',
                },
              })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          }
          if (parsed.action === 'workspaceExec' && parsed.params['shellCommand'] === 'pwd') {
            expect(parsed.params['workspaceKey']).toBe('main:ws-root')
            if (pwdMode === 'fail') {
              return {
                exitCode: 0,
                stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({
                  ok: false,
                  error: { code: 'INTERNAL', message: 'pwd unavailable' },
                })}\n`,
                stderr: '',
                timedOut: false,
                aborted: false,
              }
            }
            return okRpc({ exitCode: 0, stdout: '/mnt/layerfs/workspaces/work/ws-root\n', stderr: '' })
          }
        }
        return resumeBase.driver.exec(inst, req)
      },
    }
    const resumeSvc = new MayflySandboxService(new Context(), {
      resolveApiKey: () => 'tok-resume',
      driverFactory: () => resumeDriver,
    })
    const resumedEntry = resumeSvc.bindSession({ sessionId: 's-resume-pwd', hostRoot: resumeRoot, driver: resumeDriver })
    await resumeSvc.performAction('s-resume-pwd', { sessionId: 's-resume-pwd' as SessionId, action: 'wake' }, sig)
    expect(resumedEntry.workspaceMountPath).toBe('/mnt/layerfs/workspaces/work/ws-root')
    await resumeSvc.dispose()

    // 3. When pwd probe fails under already-mounted fallback, keep DEFAULT_SANDBOX_ROOT without throwing
    pwdMode = 'fail'
    const fallbackSvc = new MayflySandboxService(new Context(), {
      resolveApiKey: () => 'tok-fallback',
      driverFactory: () => resumeDriver,
    })
    const fallbackEntry = fallbackSvc.bindSession({ sessionId: 's-resume-fallback', hostRoot: resumeRoot, driver: resumeDriver })
    await fallbackSvc.performAction('s-resume-fallback', { sessionId: 's-resume-fallback' as SessionId, action: 'wake' }, sig)
    expect(fallbackEntry.workspaceMountPath).toBe('/workspace')
    await fallbackSvc.dispose()
  })

  it('handles <4 binary files across warm transfers + main export, smart includeDiff, cursor hints, readonlyHostDirs, resident session lifecycle, and pendingTurnEnds race', async () => {
    const sig = new AbortController().signal
    const hostRoot = await makeTempDir()
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a, 0xff, 0xfe])
    const wasmBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    await mkdir(path.join(hostRoot, 'assets'), { recursive: true })
    await writeFile(path.join(hostRoot, 'assets', 'logo.png'), pngBytes)
    await writeFile(path.join(hostRoot, 'assets', 'mod.wasm'), wasmBytes)

    // 1. Resident worker lifecycle, zero idle-lease hold, cold-wake import fast-path, cursor hints, and pendingTurnEnds race
    let residentSessionsOpened = 0
    let residentSessionsClosed = 0
    let maxLeasesObservedInSession = 0
    const actionLog: string[] = []
    const branches = new Map<string, Map<string, Uint8Array>>([
      ['main', new Map([['assets/main-icon.png', pngBytes], ['assets/main.wasm', wasmBytes]])],
    ])
    const mountToBranch = new Map<string, { branch: string, mountPath: string }>()
    const archives = new Map<string, Uint8Array>()
    let delaySubagentCommitMs = 0

    let entryRefForLeaseCheck: { readonly leaseManager: { snapshot: () => { readonly activeLeases: number } } } | undefined

    const residentDriver: SandboxDriver = {
      kind: 'e2b',
      capabilities: {
        pauseResume: true,
        preservesMemoryAcrossPause: true,
        preservesFuseAcrossPause: true,
        supportsFileTransfer: true,
      },
      async create() {
        return { id: 'sbx-res-1', driver: 'e2b', template: 'base', createdAt: 1 }
      },
      async connect(id) {
        return { id, driver: 'e2b', template: 'base', createdAt: 1 }
      },
      async pause() {},
      async kill() {},
      async uploadBytes(_inst, remotePath, bytes) {
        archives.set(remotePath, new Uint8Array(bytes))
      },
      async downloadBytes(_inst, remotePath) {
        return archives.get(remotePath) ?? new Uint8Array()
      },
      getPortUrl(inst, port) {
        return `http://${String(port)}-${inst.id}.e2b.local`
      },
      async exec(_inst, req) {
        if (req.command.includes('MAYFLY_STORAGE_TIER')) {
          return { exitCode: 0, stdout: 'MAYFLY_STORAGE_TIER=loop-ext4\n', stderr: '', timedOut: false, aborted: false }
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
      },
      async startSession(_inst, req) {
        residentSessionsOpened += 1
        let alive = true
        let resolveClosed!: () => void
        const closed = new Promise<void>(r => { resolveClosed = r })
        req.onStdout?.(`${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ready: true })}\n`)
        return {
          pid: 700 + residentSessionsOpened,
          get alive() { return alive },
          closed,
          writeStdin: async data => {
            const active = entryRefForLeaseCheck?.leaseManager.snapshot().activeLeases ?? 0
            if (active > maxLeasesObservedInSession) maxLeasesObservedInSession = active
            const msg = JSON.parse(String(data)) as { id: number, action: string, params: Record<string, unknown> }
            const p = msg.params
            actionLog.push(msg.action)
            const reply = (result: unknown) => {
              req.onStdout?.(`${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ id: msg.id, ok: true, result })}\n`)
            }
            const replyErr = (code: string, message: string, detail?: unknown) => {
              req.onStdout?.(`${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ id: msg.id, ok: false, error: { code, message, detail } })}\n`)
            }

            switch (msg.action) {
              case 'ensureInitialized':
                reply({ initialized: true })
                return
              case 'branchFork': {
                const name = String(p['name'])
                const from = String(p['from'] ?? 'main')
                branches.set(name, new Map(branches.get(from) ?? []))
                reply({ name, head: `c-${name}`, base: 'layer-1', isMain: false, workspace: null })
                return
              }
              case 'branchDelete': {
                branches.delete(String(p['name']))
                reply({})
                return
              }
              case 'branchList': {
                reply({
                  mainHead: 'layer-1',
                  branches: [...branches.keys()].map(name => ({
                    name,
                    head: name === 'main' ? 'layer-1' : `c-${name}`,
                    base: name === 'main' ? null : 'layer-1',
                    isMain: name === 'main',
                    workspace: null,
                  })),
                })
                return
              }
              case 'workspaceMount': {
                const br = String(p['branch'])
                if (br === 'main') {
                  replyErr('InvalidInput', 'Cannot mount immutable main directly')
                  return
                }
                const wsName = String(p['workspaceName'])
                const wsKey = `main:${wsName}`
                const mp = `/var/lib/layerfs/sbx/workspaces/${wsName}`
                mountToBranch.set(wsKey, { branch: br, mountPath: mp })
                reply({ ws: wsKey, path: mp })
                return
              }
              case 'workspaceUnmount': {
                mountToBranch.delete(String(p['workspaceKey']))
                reply({})
                return
              }
              case 'workspaceCommit': {
                if (delaySubagentCommitMs > 0 && String(p['workspaceKey']).includes('ws-sub-')) {
                  const ms = delaySubagentCommitMs
                  delaySubagentCommitMs = 0
                  await new Promise(r => setTimeout(r, ms))
                }
                actionLog.push(`commit:${String(p['message'] ?? '')}`)
                reply({ id: 'c-after', message: p['message'] })
                return
              }
              case 'branchDiff': {
                const from = String(p['from'])
                const to = String(p['to'])
                const fromMap = branches.get(from) ?? new Map()
                const toMap = branches.get(to) ?? new Map()
                const all = new Set([...fromMap.keys(), ...toMap.keys()])
                const files: Array<{ path: string, status: string }> = []
                for (const rel of all) {
                  const a = fromMap.get(rel)
                  const b = toMap.get(rel)
                  if (a === undefined && b !== undefined) files.push({ path: rel, status: 'added' })
                  else if (a !== undefined && b === undefined) files.push({ path: rel, status: 'deleted' })
                  else if (a !== undefined && b !== undefined && Buffer.compare(a, b) !== 0) files.push({ path: rel, status: 'modified' })
                }
                reply({ files, patch: '' })
                return
              }
              case 'branchMerge': {
                if (p['source'] === 'conflict-br') {
                  replyErr('Conflict', 'merge conflict', { conflicts: [{ path: 'assets/mod.wasm' }] })
                  return
                }
                reply({ branch: p['into'], head: 'c-merged', summary: 'ok', mainHead: 'layer-1' })
                return
              }
              case 'branchPublish': {
                if (p['expectedBase'] === 'stale-base') {
                  replyErr('HeadMoved', 'main moved', { mainHead: 'layer-2' })
                  return
                }
                if (p['expectedBase'] === 'stale-no-detail') {
                  replyErr('HeadMoved', 'main moved without detail')
                  return
                }
                if (p['expectedHead'] === 'null-layer') {
                  reply({ layer: null, commit: 'c-pub-null' })
                  return
                }
                reply({ layer: 'layer-2', commit: 'c-pub', mainHead: 'layer-2' })
                return
              }
              case 'fileRead': {
                // Simulate real LayerFS UTF-8-only lfs.file.read rejecting binary bytes!
                replyErr('ExecFailed', 'text contains NUL or invalid UTF-8')
                return
              }
              case 'fileHashBatch': {
                const br = String(p['branch'])
                const brFiles = branches.get(br) ?? new Map<string, Uint8Array>()
                const reqPaths = (p['paths'] as string[] | undefined) ?? []
                const symlinks = reqPaths.filter(rel => rel.includes('symlink-escape'))
                const out: Record<string, string | null> = {}
                for (const rel of reqPaths) {
                  if (rel.includes('symlink-escape')) continue
                  const b = brFiles.get(rel)
                  out[rel] = b === undefined ? null : sha256Hex(b)
                }
                const countSubdir = typeof p['countSubdir'] === 'string' ? p['countSubdir'] : undefined
                const rootFileCount = countSubdir !== undefined ? brFiles.size : undefined
                reply({ hashes: out, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) })
                return
              }
              case 'workspaceExec': {
                const wsKey = String(p['workspaceKey'])
                const spec = p['execSpec'] as { command?: string, argv?: string[], env?: Record<string, string>, stdinBase64?: string } | undefined
                const info = mountToBranch.get(wsKey)
                const brFiles = branches.get(info?.branch ?? 'work') ?? new Map<string, Uint8Array>()
                const stdinStr = spec?.stdinBase64 !== undefined ? Buffer.from(spec.stdinBase64, 'base64').toString('utf8') : ''
                const joinedCmd = spec?.command ?? (spec?.argv ?? []).join(' ')

                if (joinedCmd.includes('__MAYFLY_HASH_RESULT__')) {
                  const parsed = JSON.parse(stdinStr) as { paths: string[], countRoot?: string }
                  const out: Record<string, string | null> = {}
                  for (const rel of parsed.paths) {
                    const b = brFiles.get(rel)
                    out[rel] = b === undefined ? null : sha256Hex(b)
                  }
                  const rootFileCount = parsed.countRoot !== undefined ? brFiles.size : undefined
                  reply({
                    exitCode: 0,
                    stdout: `__MAYFLY_HASH_RESULT__:${JSON.stringify({ hashes: out, symlinks: [], ...(rootFileCount === undefined ? {} : { rootFileCount }) })}\n`,
                    stderr: '',
                  })
                  return
                }
                if (joinedCmd.includes('__MAYFLY_SYMLINK_CHECK__')) {
                  reply({ exitCode: 0, stdout: `__MAYFLY_SYMLINK_CHECK__:${JSON.stringify({ symlinks: [], oversized: {} })}\n`, stderr: '' })
                  return
                }
                if (joinedCmd.includes('tar -czf')) {
                  const archivePath = spec?.env?.['MAYFLY_ARCHIVE_PATH'] ?? ''
                  const relList = stdinStr.split('\0').filter(Boolean)
                  const stage = await makeTempDir()
                  const present: string[] = []
                  for (const rel of relList) {
                    const b = brFiles.get(rel)
                    if (b !== undefined) {
                      const dst = path.join(stage, rel)
                      await mkdir(path.dirname(dst), { recursive: true })
                      await writeFile(dst, b)
                      present.push(rel)
                    }
                  }
                  archives.set(archivePath, await createImportTarGz(stage, present))
                  reply({ exitCode: 0, stdout: '', stderr: '' })
                  return
                }
                if (joinedCmd.includes('find "$MAYFLY_DEST" -mindepth 1')) {
                  brFiles.clear()
                }
                if (joinedCmd.includes('-xzf "$MAYFLY_ARCHIVE"')) {
                  const arch = archives.get(spec?.env?.['MAYFLY_ARCHIVE'] ?? '')
                  if (arch !== undefined) {
                    for (const entry of await extractTarGzEntries(arch)) {
                      brFiles.set(entry.path, entry.content)
                    }
                  }
                  reply({ exitCode: 0, stdout: '', stderr: '' })
                  return
                }
                reply({ exitCode: 0, stdout: '', stderr: '' })
                return
              }
              default:
                reply({})
            }
          },
          closeStdin: async () => {
            residentSessionsClosed += 1
            alive = false
            resolveClosed()
          },
          kill: async () => {
            residentSessionsClosed += 1
            alive = false
            resolveClosed()
          },
        }
      },
    }

    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)
    const localReadSpy = vi.fn(async (target: { targetKey: string }) => {
      return readFile(String(target.targetKey), 'utf8')
    })
    const localFs = {
      sandboxMode: undefined,
      resolve: vi.fn(async (p: string) => ({ targetKey: p, displayPath: p })),
      readText: localReadSpy,
    }
    const localSub = {
      terminalEnvironment: vi.fn(async () => ({ platform: 'posix' as const, defaultShell: '/bin/sh' })),
    }
    const mainAgent = { id: 'sess-wave2' as SessionId } as Agent
    ctx.provide('fs', localFs as never)
    ctx.provide('subprocess', localSub as never)
    ctx.provide('agents', { currentInitiator: () => mainAgent } as never)

    const svc = new MayflySandboxService(ctx, {
      resolveApiKey: () => 'tok-res',
      driverFactory: () => residentDriver,
      gitStatusRunner: async () => false,
    })

    // Preset runtime wires readonlyHostDirs to shipped mayfly-cloud skills -> zero sandbox wake on skill reference read!
    const presetCtx = ctx.isolate('fs').isolate('subprocess')
    svc.mountPresetRuntime(presetCtx)
    const routedFs = presetCtx.get('fs')!

    const bound = svc.bindSession({ sessionId: 'sess-wave2', hostRoot })
    entryRefForLeaseCheck = bound

    const realSkillRef = path.resolve(
      process.cwd(),
      'packages/host/presets/mayfly-cloud/skills/cloud-sandbox-environment/references/transfer-and-storage-troubleshooting.md',
    )
    const skillTarget = await routedFs.resolve(realSkillRef)
    const skillText = await routedFs.readText(skillTarget)
    expect(skillText.length).toBeGreaterThan(50)
    expect(residentSessionsOpened).toBe(0) // ZERO sandbox wake!
    await expect(routedFs.writeText(skillTarget, 'tamper')).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

    const ctrl = svc.createTransferController()
    const binding = ctrl.resolveAgentBinding(mainAgent)!

    // Cold-wake first import: uses shared resident session, skips branchList & pre-import checkpoint, populates { head, mainHead }, holds 0 idle leases!
    const firstImp = await ctrl.applyImport(binding, {}, sig)
    expect(residentSessionsOpened).toBe(1)
    expect(actionLog.includes('branchList')).toBe(false)
    expect(actionLog.includes('commit:mayfly: pre-import checkpoint')).toBe(false)
    expect(firstImp).toMatchObject({
      fileCount: 2,
      patch: '', // smart includeDiff ('conflicts') omits patch on clean import!
      head: 'c-after',
      mainHead: 'layer-1',
    })
    expect(maxLeasesObservedInSession).toBeGreaterThanOrEqual(1)
    expect(svc.getStatus('sess-wave2').activeLeases).toBe(0) // zero idle-lease hold!

    // Warm binary import (< 4 binary files: 2 files, 1 modified on Host + 1 modified on both -> conflict!)
    // Never touches UTF-8 fileRead (which throws "text contains NUL or invalid UTF-8" in residentDriver)!
    await writeFile(path.join(hostRoot, 'assets', 'logo.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99]))
    branches.get('work')!.set('assets/mod.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x99]))
    await writeFile(path.join(hostRoot, 'assets', 'mod.wasm'), new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x77]))

    await expect(ctrl.applyImport(binding, {}, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT', message: expect.stringContaining('Binary files differ') })
    await expect(ctrl.applyImport(binding, { includeDiff: false }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })
    await expect(ctrl.applyExport(binding, { includeDiff: false }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_CONFLICT' })

    // Exporting binary files from immutable 'main' (< 4 files: 2 binary files) forks ephemeral mf-ro-main-*, tars, downloads, unmounts & deletes temp branch!
    const mainExportDir = 'from-main'
    const mainExportRes = await ctrl.applyExport(binding, { branch: 'main', targetDir: mainExportDir }, sig)
    expect(mainExportRes.applied).toEqual(['from-main/assets/main-icon.png', 'from-main/assets/main.wasm'])
    expect(mainExportRes.patch).toBe('') // clean export with default includeDiff omits patch!
    expect(new Uint8Array(await readFile(path.join(hostRoot, 'from-main', 'assets', 'main-icon.png')))).toEqual(pngBytes)
    expect([...branches.keys()].some(b => b.startsWith('mf-ro-main'))).toBe(false)

    // Cursor hints on branch_checkout, branch_merge, and branch_publish (published & head_moved)
    const coCreate = await registeredTools.get('branch_checkout')!.execute({ branch: 'feat-cur', create: true }, makeToolRunContext(mainAgent))
    expect(coCreate).toMatchObject({ branch: 'feat-cur', head: 'c-feat-cur', mainHead: 'layer-1' })
    const coSwitch = await registeredTools.get('branch_checkout')!.execute({ branch: 'work', create: false }, makeToolRunContext(mainAgent))
    expect(coSwitch).toMatchObject({ branch: 'work', head: 'c-work', mainHead: 'layer-1' })
    const mergeOut = await registeredTools.get('branch_merge')!.execute({ source: 'feat-cur', target: 'work', into: 'm-cur' }, makeToolRunContext(mainAgent))
    expect(mergeOut).toMatchObject({ status: 'merged', mainHead: 'layer-1' })
    const mergeConflict = await registeredTools.get('branch_merge')!.execute({ source: 'conflict-br', target: 'work' }, makeToolRunContext(mainAgent))
    expect(mergeConflict).toMatchObject({ status: 'conflict' })
    const pubMoved = await registeredTools.get('branch_publish')!.execute({ branch: 'feat-cur', expectedBase: 'stale-base' }, makeToolRunContext(mainAgent))
    expect(pubMoved).toMatchObject({ status: 'head_moved', mainHead: 'layer-2' })
    const pubMovedNoDetail = await registeredTools.get('branch_publish')!.execute({ branch: 'feat-cur', expectedBase: 'stale-no-detail' }, makeToolRunContext(mainAgent))
    expect(pubMovedNoDetail).toMatchObject({ status: 'head_moved', mainHead: 'layer-2' })
    const pubNullLayer = await registeredTools.get('branch_publish')!.execute({ branch: 'feat-cur', expectedHead: 'null-layer' }, makeToolRunContext(mainAgent))
    expect(pubNullLayer).toMatchObject({ status: 'published', layer: null, mainHead: 'layer-2' })
    const pubOk = await registeredTools.get('branch_publish')!.execute({ branch: 'feat-cur' }, makeToolRunContext(mainAgent))
    expect(pubOk).toMatchObject({ status: 'published', layer: 'layer-2', mainHead: 'layer-2' })

    // fileHashBatch symlink escape rejection + performAction optional field forwarding
    await writeFile(path.join(hostRoot, 'assets', 'symlink-escape.txt'), 'x')
    await expect(ctrl.previewImport(binding, { branch: 'feat-cur', paths: ['assets/symlink-escape.txt'] }, sig))
      .rejects.toMatchObject({ code: 'SANDBOX_SYMLINK_ESCAPE' })
    await rm(path.join(hostRoot, 'assets', 'symlink-escape.txt'), { force: true })

    // Reconcile Host & work so host-base stale-hash & targetDir refresh + performAction options are exercised cleanly
    branches.get('work')!.set('assets/logo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99]))
    branches.get('work')!.set('assets/mod.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x77]))
    // Same file count in host-base (2) as selectionFiles (2), but stale hash on logo.png -> refreshes host-base!
    await ctrl.applyImport(binding, {}, sig)
    // Also exercise syncHostBaseFromTargetWorkspace with non-empty targetDir
    branches.get('work')!.set('sub/assets/logo.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x99]))
    branches.get('work')!.set('sub/assets/mod.wasm', new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x77]))
    await ctrl.applyImport(binding, { targetDir: 'sub' }, sig)

    const impPrevOpts = await svc.performAction('sess-wave2', {
      sessionId: 'sess-wave2' as SessionId,
      action: 'import-preview',
      branch: 'feat-cur',
      targetDir: 'opt-dir',
      extraExcludes: ['*.bak'],
      includeDiff: true,
    }, sig)
    expect(impPrevOpts.importPreview?.branch).toBe('feat-cur')

    await svc.performAction('sess-wave2', {
      sessionId: 'sess-wave2' as SessionId,
      action: 'import',
      branch: 'feat-cur',
      includeDiff: false,
      onConflict: 'overwrite',
    }, sig)

    const expPrevOpts = await svc.performAction('sess-wave2', {
      sessionId: 'sess-wave2' as SessionId,
      action: 'export-preview',
      branch: 'feat-cur',
      includeIgnored: true,
    }, sig)
    expect(expPrevOpts.exportPreview?.branch).toBe('feat-cur')

    await svc.performAction('sess-wave2', {
      sessionId: 'sess-wave2' as SessionId,
      action: 'export-apply',
      confirm: true,
      branch: 'feat-cur',
      targetDir: 'exp-opt-out',
      includeIgnored: true,
      includeDiff: false,
      onConflict: 'overwrite',
    }, sig)

    await svc.performAction('sess-wave2', {
      sessionId: 'sess-wave2' as SessionId,
      action: 'save-config',
    }, sig)

    // Multi-session unbind replacement agent & approval lease isolation
    const secondAgent = { id: 'sess-wave2-b' as SessionId } as Agent
    svc.bindSession({ sessionId: 'sess-wave2-b', hostRoot, agent: secondAgent })
    svc.handleSessionEvent('sess-wave2', { type: 'approval/asked', requestId: 'r-a' })
    svc.handleSessionEvent('sess-wave2-b', { type: 'approval/asked', requestId: 'r-b' })
    await svc.unbindSession('sess-wave2-b')
    svc.handleSessionEvent('sess-wave2', { type: 'approval/decided', requestId: 'r-a' })

    // Non-Error string throw in performAction maps to redacted RemoteError
    const strThrowDriver: SandboxDriver = {
      ...residentDriver,
      async create() { throw 'string-boom' },
    }
    const strSvc = new MayflySandboxService(new Context(), { driverFactory: () => strThrowDriver })
    const strRoot = await makeTempDir()
    strSvc.bindSession({ sessionId: 's-str', hostRoot: strRoot, driver: strThrowDriver })
    await expect(strSvc.performAction('s-str', { sessionId: 's-str' as SessionId, action: 'wake' }, sig))
      .rejects.toMatchObject({ code: 'mayflyHost/sandbox-action-failed', message: 'string-boom' })
    await strSvc.dispose()

    // Subagent turn-end concurrency race fix: branch_diff awaits in-flight handleTurnEnd commit BEFORE diffing!
    const subAgent = { id: 'sub-race' as SessionId } as Agent
    const subBinding = await bound.subagents.onSubagentSpawn({
      parentBinding: svc.resolveSessionRuntime('sess-wave2')!.binding,
      childAgent: subAgent,
      childLabel: 'racer',
    })
    actionLog.length = 0
    delaySubagentCommitMs = 40
    const turnEndFlight = svc.handleTurnEnd('sub-race')
    await registeredTools.get('branch_diff')!.execute({ from: 'work', to: subBinding.branchName }, makeToolRunContext(mainAgent))
    await turnEndFlight
    const subCommitIdx = actionLog.findIndex(a => a.startsWith('commit:subagent(sub-race):'))
    const diffIdx = actionLog.indexOf('branchDiff')
    expect(subCommitIdx).toBeGreaterThanOrEqual(0)
    expect(diffIdx).toBeGreaterThan(subCommitIdx)
    await bound.subagents.releaseSubagent('sub-race')

    // Turn-start auto-prewarm: no-op when unconfigured & cold; wakes when workspaceConfig/sandboxId present; explicit prewarm action works!
    const uncfgRoot = await makeTempDir()
    svc.bindSession({ sessionId: 'sess-uncfg', hostRoot: uncfgRoot, driver: residentDriver })
    svc.handleSessionEvent('sess-uncfg', { type: 'turn/start' })
    expect(svc.getStatus('sess-uncfg').state).toBe('cold')
    await svc.unbindSession('sess-uncfg')

    await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'pause' }, sig)
    expect(svc.getStatus('sess-wave2').state).toBe('paused')
    svc.handleSessionEvent('sess-wave2', { type: 'turn/start' })
    await expect.poll(() => svc.getStatus('sess-wave2').state).toBe('running')

    await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'pause' }, sig)
    const prewarmRes = await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'prewarm' }, sig)
    expect(prewarmRes.action).toBe('prewarm')
    await expect.poll(() => svc.getStatus('sess-wave2').state).toBe('running')

    // Pause closes resident session cleanly BEFORE VM freeze; next wake respawns cleanly; destroy & dispose also close!
    const closedBeforePause = residentSessionsClosed
    await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'pause' }, sig)
    expect(residentSessionsClosed).toBeGreaterThan(closedBeforePause)
    expect(bound.bridge.hasResidentSession).toBe(false)

    await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'wake' }, sig)
    await registeredTools.get('branch_list')!.execute({}, makeToolRunContext(mainAgent))
    expect(bound.bridge.hasResidentSession).toBe(true)

    await svc.performAction('sess-wave2', { sessionId: 'sess-wave2' as SessionId, action: 'destroy', confirm: true }, sig)
    expect(bound.bridge.hasResidentSession).toBe(false)

    await ctx.fiber.dispose()
  })

  it('enforces transactional branch_checkout rollback, auto-advances branch_merge on currentBranch, synthesizes branch_diff patches, and unmounts disposed subagents', async () => {
    const hostRoot = await makeTempDir()
    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    ctx.provide('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)

    const branchFiles = new Map<string, Map<string, Uint8Array>>([
      ['main', new Map([['src/app.py', Buffer.from('x = 1\n', 'utf8')], ['src/old.py', Buffer.from('old = True\n', 'utf8')]])],
    ])
    const wsToBranch = new Map<string, string>()
    let failMountForBranch: string | null = null
    let throwNotMountedOnCommitOnce = false
    let throwNotMountedOnUnmountOnce = false
    let failDiffReadOnce = false
    const rpcLog: Array<{ action: string, params: Record<string, unknown> }> = []

    const driver: SandboxDriver = {
      kind: 'e2b',
      capabilities: {
        pauseResume: true,
        preservesMemoryAcrossPause: true,
        preservesFuseAcrossPause: true,
        supportsFileTransfer: false,
      },
      async create() { return { id: 'sbx-tx', driver: 'e2b', template: 'base', createdAt: 1 } },
      async connect(id) { return { id, driver: 'e2b', template: 'base', createdAt: 1 } },
      async pause() {},
      async kill() {},
      async uploadBytes() {},
      async downloadBytes() { return new Uint8Array() },
      getPortUrl(inst, port) { return `https://${String(port)}-${inst.id}.e2b.app` },
      async exec(_inst, req) {
        if (req.command.includes('MAYFLY_STORAGE_TIER')) {
          return { exitCode: 0, stdout: 'MAYFLY_STORAGE_TIER=loop-ext4\n', stderr: '', timedOut: false, aborted: false }
        }
        if (req.stdin === undefined) {
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
        rpcLog.push(parsed)
        const ok = (result: unknown) => ({
          exitCode: 0,
          stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: true, result })}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
        })
        const err = (code: string, message: string) => ({
          exitCode: 0,
          stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code, message } })}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
        })

        switch (parsed.action) {
          case 'ensureInitialized':
            return ok({ initialized: true })
          case 'branchFork': {
            const name = String(parsed.params['name'])
            const from = String(parsed.params['from'] ?? 'main')
            branchFiles.set(name, new Map(branchFiles.get(from) ?? []))
            return ok({ name, head: `c-${name}`, base: `c-${from}`, isMain: false, workspace: null })
          }
          case 'branchDelete': {
            branchFiles.delete(String(parsed.params['name']))
            return ok({})
          }
          case 'branchList':
            return ok({
              branches: [...branchFiles.keys()].map(name => ({
                name,
                head: `c-${name}`,
                base: name === 'main' ? null : 'c-main',
                isMain: name === 'main',
                workspace: null,
              })),
            })
          case 'workspaceMount': {
            const br = String(parsed.params['branch'])
            if (failMountForBranch === br) {
              failMountForBranch = null
              return err('MountFailed', `failed to mount ${br}`)
            }
            const wsName = String(parsed.params['workspaceName'])
            wsToBranch.set(`main:${wsName}`, br)
            return ok({ ws: `main:${wsName}`, path: `/var/lib/layerfs/sbx/workspaces/${wsName}` })
          }
          case 'workspaceUnmount': {
            wsToBranch.delete(String(parsed.params['workspaceKey']))
            if (throwNotMountedOnUnmountOnce) {
              throwNotMountedOnUnmountOnce = false
              return err('NotMounted', 'workspace main:ws-root is not mounted')
            }
            return ok({})
          }
          case 'workspaceCommit': {
            if (throwNotMountedOnCommitOnce) {
              throwNotMountedOnCommitOnce = false
              return err('NotMounted', 'workspace main:ws-root is not mounted')
            }
            return ok({ id: 'c-commit' })
          }
          case 'branchMerge': {
            const into = String(parsed.params['into'])
            const src = String(parsed.params['source'])
            const tgt = String(parsed.params['target'])
            const mergedMap = new Map(branchFiles.get(tgt) ?? [])
            for (const [k, v] of branchFiles.get(src) ?? []) {
              mergedMap.set(k, v)
            }
            branchFiles.set(into, mergedMap)
            return ok({ branch: into, head: `c-${into}`, summary: `${src}+${tgt}` })
          }
          case 'branchDiff': {
            const from = String(parsed.params['from'])
            const to = String(parsed.params['to'])
            const a = branchFiles.get(from) ?? new Map()
            const b = branchFiles.get(to) ?? new Map()
            const all = new Set([...a.keys(), ...b.keys()])
            const files: Array<{ path: string, status: string }> = []
            for (const rel of all) {
              const av = a.get(rel)
              const bv = b.get(rel)
              if (av === undefined && bv !== undefined) files.push({ path: rel, status: 'added' })
              else if (av !== undefined && bv === undefined) files.push({ path: rel, status: 'deleted' })
              else if (av !== undefined && bv !== undefined && Buffer.compare(av, bv) !== 0) files.push({ path: rel, status: 'modified' })
            }
            // Return empty patch: '' just like real @layerfs/node!
            return ok({ files, patch: '' })
          }
          case 'fileStat':
          case 'workspaceFileOp': {
            if (failDiffReadOnce) {
              failDiffReadOnce = false
              return err('IOError', 'simulated read error')
            }
            const opPayload = parsed.params['opPayload'] as { op?: string, filePath?: string } | undefined
            const rawPath = String(parsed.params['filePath'] ?? opPayload?.filePath ?? '')
            const rel = rawPath.replace(/^\/var\/lib\/layerfs\/sbx\/workspaces\/[^/]+\//u, '').replace(/^\/+/u, '')
            const wsKey = typeof parsed.params['workspaceKey'] === 'string' ? parsed.params['workspaceKey'] : undefined
            const brName = (wsKey === undefined ? undefined : wsToBranch.get(wsKey))
              ?? String(parsed.params['branch'] ?? 'work')
            const map = branchFiles.get(brName) ?? branchFiles.get('work') ?? new Map()
            const buf = map.get(rel)
            if (parsed.action === 'fileStat' || opPayload?.op === 'stat') {
              if (buf !== undefined) {
                return ok({ type: 'file', size: buf.byteLength, dev: 1, ino: 1, mtimeNs: '1', ctimeNs: '1', mode: 0o100644 })
              }
              if ([...map.keys()].some(k => k.startsWith(`${rel}/`))) {
                return ok({ type: 'directory', size: 0, dev: 1, ino: 1, mtimeNs: '1', ctimeNs: '1', mode: 0o040755 })
              }
              return ok(null)
            }
            if (buf === undefined) return err('NoSuchPath', 'missing')
            return ok({ content: Buffer.from(buf).toString('base64'), encoding: 'base64', size: buf.byteLength })
          }
          case 'fileRead': {
            if (failDiffReadOnce) {
              failDiffReadOnce = false
              return err('IOError', 'simulated read error')
            }
            const rel = String(parsed.params['filePath'] ?? '').replace(/^\/+/u, '')
            const brName = String(parsed.params['branch'] ?? 'work')
            const buf = branchFiles.get(brName)?.get(rel)
            if (buf === undefined) return err('NoSuchPath', 'missing')
            return ok({ content: Buffer.from(buf).toString('base64'), encoding: 'base64', size: buf.byteLength })
          }
          default:
            return ok({})
        }
      },
    }

    const service = new MayflySandboxService(ctx, { driverFactory: () => driver })
    const mainAgent = { id: 'sess-tx' as SessionId } as Agent
    const entry = service.bindSession({ sessionId: 'sess-tx', hostRoot, agent: mainAgent, driver })
    await service.performAction('sess-tx', { sessionId: 'sess-tx' as SessionId, action: 'wake' }, new AbortController().signal)
    expect(entry.currentBranch).toBe('work')

    // 1. Non-existent branch_checkout (create: false) fails BEFORE unmounting main:ws-root!
    const unmountsBeforeMissing = rpcLog.filter(r => r.action === 'workspaceUnmount').length
    await expect(
      registeredTools.get('branch_checkout')!.execute({ branch: 'non-existent', create: false }, makeToolRunContext(mainAgent)),
    ).rejects.toThrow(/does not exist/u)
    expect(rpcLog.filter(r => r.action === 'workspaceUnmount').length).toBe(unmountsBeforeMissing)
    expect(entry.currentBranch).toBe('work')

    // 2. Mount failure during branch_checkout rolls back and remounts previousBranch ('work')!
    await registeredTools.get('branch_checkout')!.execute({ branch: 'feat-rb', create: true }, makeToolRunContext(mainAgent))
    expect(entry.currentBranch).toBe('feat-rb')
    failMountForBranch = 'work'
    await expect(
      registeredTools.get('branch_checkout')!.execute({ branch: 'work', create: false }, makeToolRunContext(mainAgent)),
    ).rejects.toThrow(/failed to mount work/u)
    expect(entry.currentBranch).toBe('feat-rb')
    expect(rpcLog.at(-1)).toMatchObject({ action: 'workspaceMount', params: { branch: 'feat-rb', workspaceName: 'ws-root' } })

    // 3. Self-healing checkout when workspace was previously unmounted (NotMounted on commit & unmount)
    throwNotMountedOnCommitOnce = true
    throwNotMountedOnUnmountOnce = true
    const healed = await registeredTools.get('branch_checkout')!.execute({ branch: 'work', create: false }, makeToolRunContext(mainAgent))
    expect(healed).toMatchObject({ branch: 'work', previousBranch: 'feat-rb' })
    expect(entry.currentBranch).toBe('work')

    // 4. Spawn 2 subagents, modify files, synthesize unified diff patch (added + modified + deleted + oversized + ignored), and commit mounted subagent!
    const sub1 = { id: 'sub-tx-1' as SessionId } as Agent
    const sub2 = { id: 'sub-tx-2' as SessionId } as Agent
    const sub1Binding = await entry.subagents.onSubagentSpawn({
      parentBinding: service.resolveSessionRuntime('sess-tx')!.binding,
      childAgent: sub1,
      childLabel: 'w1',
    })
    const sub2Binding = await entry.subagents.onSubagentSpawn({
      parentBinding: service.resolveSessionRuntime('sess-tx')!.binding,
      childAgent: sub2,
      childLabel: 'w2',
    })
    const sub1Map = branchFiles.get(sub1Binding.branchName)!
    sub1Map.set('src/app.py', Buffer.from('x = 2\n', 'utf8'))
    sub1Map.set('src/new.py', Buffer.from('added = True\n', 'utf8'))
    sub1Map.delete('src/old.py')
    sub1Map.set('src/huge.txt', Buffer.alloc(MAX_DIFF_INPUT_BYTES + 16, 0x61))
    sub1Map.set('.pytest_cache/v/cache/nodeids', Buffer.from('[]', 'utf8'))
    branchFiles.get(sub2Binding.branchName)!.set('src/w2.py', Buffer.from('w2 = 1\n', 'utf8'))

    rpcLog.length = 0
    const diffOut = await registeredTools.get('branch_diff')!.execute(
      { from: 'work', to: sub1Binding.branchName },
      makeToolRunContext(mainAgent),
    ) as { patch: string, fileCount: number, ignoredCount?: number }
    // Main Agent diffing sub1Binding.branchName committed BOTH 'work' and mounted sub1Binding.workspaceKey!
    const committedWsKeys = rpcLog.filter(r => r.action === 'workspaceCommit').map(r => r.params['workspaceKey'])
    expect(committedWsKeys).toContain('main:ws-root')
    expect(committedWsKeys).toContain(sub1Binding.workspaceKey)
    expect(diffOut.fileCount).toBe(4)
    expect(diffOut.ignoredCount).toBe(1)
    expect(diffOut.patch).toContain('-x = 1')
    expect(diffOut.patch).toContain('+x = 2')
    expect(diffOut.patch).toContain('+added = True')
    expect(diffOut.patch).toContain('-old = True')
    expect(diffOut.patch).toContain('large file diff omitted')

    // Read error during synthesis degrades gracefully to returning file list with empty patch
    failDiffReadOnce = true
    const degradedDiff = await registeredTools.get('branch_diff')!.execute(
      { from: 'work', to: sub2Binding.branchName },
      makeToolRunContext(mainAgent),
    ) as { patch: string, fileCount: number }
    expect(degradedDiff.fileCount).toBe(1)
    expect(degradedDiff.patch).toBe('')

    // 5. Chained branch_merge without target/into auto-advances currentBranch across both subagents!
    // Also reject merging `into` an actively mounted subagent branch.
    await expect(registeredTools.get('branch_merge')!.execute(
      { source: sub2Binding.branchName, into: sub1Binding.branchName },
      makeToolRunContext(mainAgent),
    )).rejects.toThrow(/mounted by an active subagent/u)

    const merge1 = await registeredTools.get('branch_merge')!.execute(
      { source: sub1Binding.branchName },
      makeToolRunContext(mainAgent),
    ) as { status: string, branch: string, checkedOut: boolean, currentBranch: string }
    expect(merge1.status).toBe('merged')
    expect(merge1.checkedOut).toBe(true)
    expect(entry.currentBranch).toBe(merge1.branch)
    expect(merge1.currentBranch).toBe(merge1.branch)

    // Merging from an auto-advanced merge-* branch with explicit `into: "work"` updates "work" and auto-checks it out!
    const mergeBackToWork = await registeredTools.get('branch_merge')!.execute(
      { source: sub2Binding.branchName, into: 'work' },
      makeToolRunContext(mainAgent),
    ) as { status: string, branch: string, checkedOut: boolean, currentBranch: string }
    expect(mergeBackToWork).toMatchObject({
      status: 'merged',
      branch: 'work',
      checkedOut: true,
      currentBranch: 'work',
    })
    expect(entry.currentBranch).toBe('work')
    expect(branchFiles.get('work')?.has('src/new.py')).toBe(true)
    expect(branchFiles.get('work')?.has('src/w2.py')).toBe(true)

    // Merging with `into: "work"` while ALREADY on "work" updates "work" in place and keeps currentBranch === "work"!
    branchFiles.set('extra-feat', new Map([['src/extra.py', Buffer.from('z = 3\n', 'utf8')]]))
    const mergeInPlaceOnWork = await registeredTools.get('branch_merge')!.execute(
      { source: 'extra-feat', into: 'work' },
      makeToolRunContext(mainAgent),
    ) as { status: string, branch: string, checkedOut: boolean, currentBranch: string }
    expect(mergeInPlaceOnWork).toMatchObject({
      status: 'merged',
      branch: 'work',
      checkedOut: true,
      currentBranch: 'work',
    })
    expect(entry.currentBranch).toBe('work')
    expect(branchFiles.get('work')?.has('src/new.py')).toBe(true)
    expect(branchFiles.get('work')?.has('src/w2.py')).toBe(true)
    expect(branchFiles.get('work')?.has('src/extra.py')).toBe(true)

    // 6. handleAgentDisposed unmounts subagent workspace when running, and skips remote unmount when paused!
    rpcLog.length = 0
    await service.handleAgentDisposed({ agent: sub1 })
    expect(rpcLog.some(r => r.action === 'workspaceUnmount' && r.params['workspaceKey'] === sub1Binding.workspaceKey)).toBe(true)

    await service.performAction('sess-tx', { sessionId: 'sess-tx' as SessionId, action: 'pause' }, new AbortController().signal)
    rpcLog.length = 0
    await service.handleAgentDisposed({ agent: sub2 })
    expect(rpcLog.some(r => r.action === 'workspaceUnmount')).toBe(false)

    await ctx.fiber.dispose()
  })

  it('wires systemPrompt role/topology contributions, tracks main mutations & subagents across rebuild/destroy, and synthesizes inline conflict patches', async () => {
    const hostRoot = await makeTempDir()
    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    const registeredSections = new Map<string, { order: number, text: string | ((c: SandboxAssembleContextLike) => string) }>()
    const registeredContexts = new Map<string, { order: number, text: string | ((c: SandboxAssembleContextLike) => string) }>()

    ctx.provide('tools')
    ctx.set('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)

    const systemPromptMock: SandboxSystemPromptLike = {
      section(entry) {
        registeredSections.set(entry.name, entry)
        return () => { registeredSections.delete(entry.name) }
      },
      context(entry) {
        registeredContexts.set(entry.name, entry)
        return () => { registeredContexts.delete(entry.name) }
      },
      getSectionOrder: () => 2800,
      getContextOrder: () => 120,
    }
    ctx.provide('systemPrompt')
    ctx.set('systemPrompt', systemPromptMock as never)

    const branchFiles = new Map<string, Map<string, Buffer>>([
      ['main', new Map([['src/shared.py', Buffer.from('val = 0\n', 'utf8')]])],
    ])
    const mountedWorkspaces = new Map<string, string>()
    let returnEmptyConflictFiles = false

    const driver: SandboxDriver = {
      kind: 'e2b',
      capabilities: {
        pauseResume: true,
        preservesMemoryAcrossPause: true,
        preservesFuseAcrossPause: true,
        supportsFileTransfer: false,
      },
      create: vi.fn(async () => ({ id: 'sbx-prompt-1', driver: 'e2b' as const, template: 'base', createdAt: 1 })),
      connect: vi.fn(async id => ({ id, driver: 'e2b' as const, template: 'base', createdAt: 1 })),
      pause: vi.fn(async () => undefined),
      kill: vi.fn(async () => undefined),
      uploadBytes: vi.fn(async () => undefined),
      downloadBytes: vi.fn(async () => new Uint8Array()),
      getPortUrl: (inst, port) => `https://${String(port)}-${inst.id}.e2b.app`,
      exec: vi.fn(async (_inst: SandboxInstance, req: SandboxExecRequest): Promise<SandboxExecResult> => {
        if (req.stdin === undefined) {
          return { exitCode: 0, stdout: 'MAYFLY_STORAGE_TIER=native-fs\n', stderr: '', timedOut: false, aborted: false }
        }
        const parsed = JSON.parse(req.stdin) as { action: string, params: Record<string, unknown> }
        const ok = (result: unknown): SandboxExecResult => ({
          exitCode: 0,
          stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: true, result })}\n`,
          stderr: '',
          timedOut: false,
          aborted: false,
        })
        switch (parsed.action) {
          case 'ensureInitialized':
            return ok({ initialized: true })
          case 'branchFork': {
            const name = String(parsed.params['name'])
            const from = String(parsed.params['from'] ?? 'main')
            branchFiles.set(name, new Map(branchFiles.get(from) ?? []))
            return ok({ name, head: `c-${name}`, base: `c-${from}`, isMain: false, workspace: null })
          }
          case 'branchDelete': {
            branchFiles.delete(String(parsed.params['name']))
            return ok({})
          }
          case 'branchList':
            return ok({
              mainHead: 'layer-base',
              branches: [...branchFiles.keys()].map(name => ({
                name,
                head: `c-${name}`,
                base: name === 'main' ? null : 'c-main',
                isMain: name === 'main',
                workspace: null,
              })),
            })
          case 'workspaceMount': {
            const branch = String(parsed.params['branch'])
            const ws = String(parsed.params['workspaceName'])
            const workspaceKey = `main:${ws}`
            mountedWorkspaces.set(workspaceKey, branch)
            return ok({
              workspaceKey,
              sandboxName: 'main',
              workspaceName: ws,
              branch,
              mountPath: `/var/lib/layerfs/sbx/workspaces/${ws}`,
            })
          }
          case 'workspaceUnmount':
            mountedWorkspaces.delete(String(parsed.params['workspaceKey']))
            return ok({ unmounted: true })
          case 'workspaceCommit':
            return ok({ id: 'c-commit' })
          case 'fileStat':
          case 'workspaceFileOp': {
            const wsKey = typeof parsed.params['workspaceKey'] === 'string' ? parsed.params['workspaceKey'] : undefined
            const branch = (wsKey === undefined ? undefined : mountedWorkspaces.get(wsKey))
              ?? String(parsed.params['branch'] ?? 'work')
            let map = branchFiles.get(branch)
            if (map === undefined) {
              map = new Map()
              branchFiles.set(branch, map)
            }
            const opPayload = parsed.params['opPayload'] as {
              op?: string
              filePath?: string
              content?: string
              encoding?: string
              oldString?: string
              newString?: string
            } | undefined
            const op = parsed.action === 'fileStat' ? 'stat' : String(opPayload?.op ?? '')
            const rawPath = String(parsed.params['filePath'] ?? opPayload?.filePath ?? '')
            const rel = rawPath.replace(/^\/var\/lib\/layerfs\/sbx\/workspaces\/[^/]+\//u, '').replace(/^\/+/u, '')
            const makeStat = (size: number) => ({
              type: 'file',
              size,
              mode: 0o100644,
              dev: 1,
              ino: 1,
              mtimeNs: String(size + 1),
              ctimeNs: String(size + 1),
            })
            if (op === 'stat') {
              const buf = map.get(rel)
              if (buf !== undefined) return ok(makeStat(buf.byteLength))
              if ([...map.keys()].some(k => k.startsWith(`${rel}/`))) {
                return ok({ type: 'directory', size: 0, mode: 0o040755, dev: 1, ino: 1, mtimeNs: '1', ctimeNs: '1' })
              }
              return ok(null)
            }
            if (op === 'read') {
              const buf = map.get(rel) ?? Buffer.from('', 'utf8')
              return ok({ content: buf.toString('base64'), encoding: 'base64', size: buf.byteLength, stat: makeStat(buf.byteLength) })
            }
            if (op === 'write' || op === 'writeAtomic') {
              const prev = map.get(rel)
              const rawContent = String(opPayload?.content ?? '')
              const nextBuf = opPayload?.encoding === 'base64' ? Buffer.from(rawContent, 'base64') : Buffer.from(rawContent, 'utf8')
              map.set(rel, nextBuf)
              return ok({
                existed: prev !== undefined,
                beforeBytes: prev === undefined ? null : prev.toString('base64'),
                stat: makeStat(nextBuf.byteLength),
                commitId: 'c-w',
              })
            }
            if (op === 'editAtomic') {
              const prevText = (map.get(rel) ?? Buffer.from('', 'utf8')).toString('utf8')
              const nextText = prevText.replace(String(opPayload?.oldString ?? ''), String(opPayload?.newString ?? ''))
              const nextBuf = Buffer.from(nextText, 'utf8')
              map.set(rel, nextBuf)
              return ok({ before: prevText, after: nextText, stat: makeStat(nextBuf.byteLength), commitId: 'c-e' })
            }
            if (op === 'delete' || op === 'deleteAtomic') {
              const prev = map.get(rel)
              map.delete(rel)
              return ok({ beforeBytes: prev === undefined ? null : prev.toString('base64') })
            }
            return ok({})
          }
          case 'fileRead': {
            const branch = String(parsed.params['branch'] ?? 'work')
            const rel = String(parsed.params['filePath'] ?? '').replace(/^\/+/u, '')
            const buf = branchFiles.get(branch)?.get(rel) ?? Buffer.from('', 'utf8')
            return ok({
              content: buf.toString('base64'),
              encoding: 'base64',
              size: buf.byteLength,
              stat: { type: 'file', size: buf.byteLength, mode: 0o100644, dev: 1, ino: 1, mtimeNs: '1', ctimeNs: '1' },
            })
          }
          case 'branchMerge':
            return {
              exitCode: 0,
              stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({
                ok: false,
                error: {
                  code: 'Conflict',
                  message: 'merge conflict on src/shared.py',
                  detail: {
                    conflicts: returnEmptyConflictFiles
                      ? []
                      : [{ path: 'src/shared.py', line: 1, ours: ['val = 1'], theirs: ['val = 2'] }],
                  },
                },
              })}\n`,
              stderr: '',
              timedOut: false,
              aborted: false,
            }
          default:
            return ok({})
        }
      }),
    }

    const service = new MayflySandboxService(ctx, {
      driverFactory: () => driver,
      resolveApiKey: () => 'e2b-key',
    })
    await Promise.resolve()

    const evalSection = (agent?: Agent): string => {
      const fn = registeredSections.get(SANDBOX_PROMPT_SECTION_NAME)!.text
      return typeof fn === 'function' ? fn(agent === undefined ? {} : { agent }) : fn
    }
    const evalContext = (agent?: Agent): string => {
      const fn = registeredContexts.get(SANDBOX_PROMPT_CONTEXT_NAME)!.text
      return typeof fn === 'function' ? fn(agent === undefined ? {} : { agent }) : fn
    }

    const unbound = { id: 'sess-unbound' as SessionId } as Agent
    expect(evalSection(unbound)).toBe('')
    expect(evalContext(unbound)).toBe('')

    const mainAgent = { id: 'sess-prompt' as SessionId } as Agent
    const entry = service.bindSession({ sessionId: 'sess-prompt', hostRoot, agent: mainAgent, driver })
    expect(evalSection(mainAgent)).toContain('Mayfly Cloud LayerFS single-branch policy')
    expect(evalContext(mainAgent)).toContain('Single-branch LayerFS workflow (Swarm Mode is off):')

    // 1-2 file mutations via SandboxFileSystem keep workflow hint active; 3rd mutation transitions to concise status
    const target1 = await entry.fileSystem.resolve(path.join(hostRoot, 'src/shared.py'))
    await entry.fileSystem.writeText(target1, 'val = 1\n')
    await entry.fileSystem.editText(target1, { oldString: 'val = 1', newString: 'val = 10', replaceAll: false })
    expect(entry.mainMutationCount).toBe(2)
    expect(evalContext(mainAgent)).toContain('Single-branch LayerFS workflow (Swarm Mode is off):')

    const target2 = await entry.fileSystem.resolve(path.join(hostRoot, 'src/extra.py'))
    await entry.fileSystem.writeText(target2, 'extra = True\n')
    await entry.fileSystem.patchText(target2, [])
    const target3 = await entry.fileSystem.resolve(path.join(hostRoot, 'src/moved.py'))
    await entry.fileSystem.moveFile(target2, target3, {})
    await entry.fileSystem.deleteFile(target3)
    expect(entry.mainMutationCount).toBe(6)
    expect(evalContext(mainAgent)).not.toContain('Single-branch LayerFS workflow')

    // Rebuild resets mainMutationCount & spawnedSubagentBranches back to initial pre-edit state
    await service.performAction('sess-prompt', { sessionId: 'sess-prompt' as SessionId, action: 'rebuild' }, new AbortController().signal)
    expect(entry.mainMutationCount).toBe(0)
    expect(evalContext(mainAgent)).toContain('Single-branch LayerFS workflow (Swarm Mode is off):')

    // Spawn two subagents out of alphabetical order -> sorted activeSubagentBranches + worker prompt state
    branchFiles.get('work')!.set('src/shared.py', Buffer.from('val = 1\n', 'utf8'))
    const subB = { id: 'sub-zeta' as SessionId, session: { header: { parentSession: 'sess-prompt' } } } as unknown as Agent
    const subA = { id: 'sub-alpha' as SessionId, session: { header: { parentSession: 'sess-prompt' } } } as unknown as Agent
    await service.handleAgentCreated({ agent: subB })
    await service.handleAgentCreated({ agent: subA })
    const subABranch = entry.subagents.getBinding('sub-alpha')!.branchName
    const subBBranch = entry.subagents.getBinding('sub-zeta')!.branchName
    branchFiles.get(subABranch)!.set('src/shared.py', Buffer.from('val = 2\n', 'utf8'))

    expect(evalContext(mainAgent)).toContain(`activeSubagentBranches=[${subABranch}, ${subBBranch}]`)
    expect(evalContext(mainAgent)).not.toContain('Single-branch LayerFS workflow')
    expect(evalSection(subA)).toContain(`Mayfly Cloud CoW worker contract (branch "${subABranch}")`)
    expect(evalContext(subA)).toContain(`isolated CoW branch "${subABranch}"`)

    // Enabling Cloud Swarm switches prompt section/context to CoW Swarm Coordinator mode and back cleanly
    await service.performAction(
      'sess-prompt',
      { sessionId: 'sess-prompt' as SessionId, action: 'configure-swarm', swarmEnabled: true },
      new AbortController().signal,
    )
    expect(evalSection(mainAgent)).toContain('Mayfly Cloud LayerFS CoW Swarm Mode')
    expect(evalContext(mainAgent)).toContain('Swarm CoW workflow (0 workers spawned yet):')
    await service.performAction(
      'sess-prompt',
      { sessionId: 'sess-prompt' as SessionId, action: 'configure-swarm', swarmEnabled: false },
      new AbortController().signal,
    )
    expect(evalSection(mainAgent)).toContain('Mayfly Cloud LayerFS single-branch policy')

    // branch_merge conflict synthesizes inline unified diff comparing target (work) -> source (subABranch)
    const conflictOut = await registeredTools.get('branch_merge')!.execute(
      { source: subABranch, target: 'work' },
      makeToolRunContext(mainAgent),
    ) as Record<string, unknown>
    expect(conflictOut).toMatchObject({
      status: 'conflict',
      sourceBranch: subABranch,
      targetBranch: 'work',
      currentBranch: 'work',
      resolutionHint: expect.stringContaining('Active workspace remains on "work"'),
    })
    expect(String(conflictOut['patch'])).toContain('-val = 1')
    expect(String(conflictOut['patch'])).toContain('+val = 2')

    // Conflict with empty files array skips patch synthesis cleanly
    returnEmptyConflictFiles = true
    const emptyFilesConflict = await registeredTools.get('branch_merge')!.execute(
      { source: subBBranch, target: 'work' },
      makeToolRunContext(mainAgent),
    ) as Record<string, unknown>
    expect(emptyFilesConflict['patch']).toBeUndefined()

    // Destroy resets mainMutationCount & spawnedSubagentBranches cleanly
    await service.performAction(
      'sess-prompt',
      { sessionId: 'sess-prompt' as SessionId, action: 'destroy', confirm: true },
      new AbortController().signal,
    )
    expect(entry.mainMutationCount).toBe(0)
    expect(entry.spawnedSubagentBranches.size).toBe(0)

    // Unloading fiber disposes systemPrompt section and context registrations
    await ctx.fiber.dispose()
    expect(registeredSections.size).toBe(0)
    expect(registeredContexts.size).toBe(0)
  })

  it('supports configure-swarm action, share/inherit Swarm worker bindings, checkpoints, and kill cleanup', async () => {
    const hostRoot = await makeTempDir()
    const fake = makeFakeDriver()
    const ctx = new Context()
    const registeredTools = new Map<string, ToolDefinition>()
    const registeredSections = new Map<string, SandboxSystemPromptLike['section'] extends (s: infer S) => unknown ? S : never>()
    const liveAgents = new Map<string, Agent>()
    const sessions = new Map<string, { header?: { cwd?: string } }>([
      ['sess-swarm', { header: { cwd: hostRoot } }],
    ])

    ctx.provide('tools')
    ctx.set('tools', {
      register(def: ToolDefinition) {
        registeredTools.set(def.name, def)
        return () => { registeredTools.delete(def.name) }
      },
    } as never)
    ctx.provide('systemPrompt')
    ctx.set('systemPrompt', {
      section(s: { name: string, order: number, text: string | ((c: SandboxAssembleContextLike) => string) }) {
        registeredSections.set(s.name, s as never)
        return () => { registeredSections.delete(s.name) }
      },
      context() {
        return () => undefined
      },
      getSectionOrder: () => 50,
      getContextOrder: () => 50,
    } as never)
    ctx.provide('agents')
    ctx.set('agents', { get: (id: string) => liveAgents.get(String(id)) } as never)
    ctx.provide('sessions')
    ctx.set('sessions', { get: (id: string) => sessions.get(String(id)) } as never)

    const service = new MayflySandboxService(ctx, {
      driverFactory: () => fake.driver,
      resolveApiKey: async () => 'e2b-key',
    })

    // Rejects configure-swarm when session has no local Host working directory
    await expect(
      service.performAction(
        'unknown-sess',
        { sessionId: 'unknown-sess' as SessionId, action: 'configure-swarm', swarmEnabled: true },
        new AbortController().signal,
      ),
    ).rejects.toThrow('no local Host working directory')

    const rootAgent = {
      id: 'sess-swarm' as SessionId,
      status: 'running',
      options: { provider: 'deepseek', model: 'deepseek-flash' },
      session: { header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    liveAgents.set('sess-swarm', rootAgent)

    // Enable Swarm Mode via sandboxAction on unbound blank session (auto-binds in cold state with zero VM wake!)
    const enabledRes = await service.performAction(
      'sess-swarm',
      { sessionId: 'sess-swarm' as SessionId, action: 'configure-swarm', swarmEnabled: true, swarmTitle: 'Cloud Swarm' },
      new AbortController().signal,
    )
    expect(enabledRes.action).toBe('configure-swarm')
    expect(enabledRes.status.swarmEnabled).toBe(true)
    expect(enabledRes.status.state).toBe('cold')
    expect(fake.createdCount()).toBe(0)
    expect(registeredTools.has('swarm')).toBe(true)
    expect(registeredTools.has('post_message')).toBe(true)
    expect(registeredTools.has('read_board')).toBe(true)
    expect(registeredTools.has('swarm_wait')).toBe(true)

    // Wake sandbox so LayerFS branches/mounts run against fake driver
    await service.performAction(
      'sess-swarm',
      { sessionId: 'sess-swarm' as SessionId, action: 'wake' },
      new AbortController().signal,
    )

    // Wire subagents.startActivation to emit handleAgentCreated synchronously like real Harness
    ctx.provide('subagents')
    ctx.set('subagents', {
      startActivation: async (spec: { childId?: SessionId, parent: Agent, name?: string }) => {
        const cid = String(spec.childId ?? 'w-1')
        const child = {
          id: cid as SessionId,
          status: 'running',
          session: { header: { parentSession: String(spec.parent.id), cwd: hostRoot } },
        } as unknown as Agent
        liveAgents.set(cid, child)
        await service.handleAgentCreated({ agent: child })
        const done = Promise.withResolvers<{ output: never[], stopReason: 'completed' }>()
        return {
          childId: cid as SessionId,
          name: spec.name ?? cid,
          result: done.promise,
          dispose: async () => {
            liveAgents.delete(cid)
            await service.handleAgentDisposed({ agent: child })
            done.resolve({ output: [], stopReason: 'completed' })
          },
        }
      },
      interrupt: vi.fn(),
      sendMessage: vi.fn(async () => 'm-1'),
    } as never)

    const swarmCoord = service.getSwarmCoordinator()
    const sig = new AbortController().signal

    // Spawn 1 CoW "share" worker and 1 "inherit" verifier worker
    const shareRes = await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'coder', brief: 'Edit feature', workspace: 'share' },
      sig,
    )
    const inheritRes = await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'checker', brief: 'Inspect workspace', workspace: 'inherit' },
      sig,
    )
    const coderInfo = (shareRes['added'] as Array<Record<string, unknown>>)[0]!
    const checkerInfo = (inheritRes['added'] as Array<Record<string, unknown>>)[0]!
    const coderId = String(coderInfo['sessionId'])
    const checkerId = String(checkerInfo['sessionId'])

    expect(String(coderInfo['branch'])).toContain('subagent-coder-')
    expect(checkerInfo['branch']).toBe('work')

    // Inherited runtime routes to root workspaceKey without creating a separate LayerFS branch
    const checkerRuntime = service.resolveSessionRuntime(checkerId)
    expect(checkerRuntime?.binding.branchName).toBe('work')
    expect(checkerRuntime?.binding.isMainAgent).toBe(false)

    // Prompt section reflects Swarm Coordinator and Swarm Worker roles
    const secEntry = registeredSections.get(SANDBOX_PROMPT_SECTION_NAME)!
    const evalSec = (a: Agent) => (typeof secEntry.text === 'function' ? secEntry.text({ agent: a }) : secEntry.text)
    expect(evalSec(rootAgent)).toContain('Mayfly Cloud LayerFS CoW Swarm Mode')
    expect(evalSec(liveAgents.get(checkerId)!)).toContain('Workspace mode "inherit"')

    // Turn-end and pre-wait checkpoints commit both share and inherit workers cleanly
    await swarmCoord.postMessage(rootAgent, '@coder @checker Ready for checkpoint', sig)
    const coderFastWait = await swarmCoord.waitForBoard(liveAgents.get(coderId)!, { since: 0, mentionsOnly: true }, sig)
    expect(coderFastWait['woke']).toBe('message')
    // Park both inherit and share workers so checkpointWorkerWorkspace exercises running + paused paths
    const checkerWait = swarmCoord.waitForBoard(liveAgents.get(checkerId)!, { since: 99, mentionsOnly: true }, sig)
    await new Promise(resolve => { setTimeout(resolve, 20) })
    await swarmCoord.postMessage(rootAgent, '@checker Inspect again', sig)
    await expect(checkerWait).resolves.toMatchObject({ woke: 'message' })

    const coderWait = swarmCoord.waitForBoard(liveAgents.get(coderId)!, { since: 99, mentionsOnly: true }, sig)
    await new Promise(resolve => { setTimeout(resolve, 20) })
    await swarmCoord.postMessage(liveAgents.get(checkerId)!, '@coder Inspected workspace', sig)
    await expect(coderWait).resolves.toMatchObject({ woke: 'message' })

    await service.handleTurnEnd(checkerId)
    await service.handleTurnEnd(coderId)

    // Spawn extra workers with non-disposing handle so releaseKilledWorkerWorkspace and unbindSession exercise direct cleanup paths
    ctx.set('subagents', {
      startActivation: async (spec: { childId?: SessionId, parent: Agent, name?: string }) => {
        const cid = String(spec.childId ?? 'w-2')
        const child = {
          id: cid as SessionId,
          status: 'idle',
          session: { header: { parentSession: String(spec.parent.id), cwd: hostRoot } },
        } as unknown as Agent
        liveAgents.set(cid, child)
        await service.handleAgentCreated({ agent: child })
        return {
          childId: cid as SessionId,
          name: spec.name ?? cid,
          result: Promise.resolve({ output: [], stopReason: 'completed' as const }),
          dispose: async () => {},
        }
      },
      interrupt: vi.fn(),
      sendMessage: vi.fn(async () => 'm-2'),
    } as never)

    await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'cold-coder', brief: 'Cold share worker', workspace: 'share' },
      sig,
    )
    await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'cold-checker', brief: 'Cold inherit worker', workspace: 'inherit' },
      sig,
    )
    const extraInheritKeep = await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'unbind-checker', brief: 'Unbind inherit worker', workspace: 'inherit' },
      sig,
    )
    await swarmCoord.executeSwarm(
      rootAgent,
      { action: 'add', name: 'live-kill-coder', brief: 'Kill while running', workspace: 'branch' },
      sig,
    )
    const unbindCheckerId = String((extraInheritKeep['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])
    await new Promise(resolve => { setTimeout(resolve, 10) })

    // Passive Swarm snapshot and guarded worker kill through MayflySandboxService
    const cloudSnap = service.getSwarmStatus(coderId)
    expect(cloudSnap).toMatchObject({
      enabled: true,
      rootSessionId: 'sess-swarm',
      title: 'Cloud Swarm',
      backend: 'cloud',
      current: { name: 'coder', role: 'worker', workspace: 'share' },
    })
    await expect(service.killSwarmWorker('sess-swarm', 'missing-worker', sig)).rejects.toMatchObject({
      code: 'mayflyHost/swarm-action-failed',
    })
    const afterServiceKill = await service.killSwarmWorker('sess-swarm', 'cold-checker', sig)
    expect(afterServiceKill?.members.find(m => m.name === 'cold-checker')?.state).toBe('killed')

    // Kill both running inherit and running share workers directly while sandbox is running
    await swarmCoord.executeSwarm(rootAgent, { action: 'kill', name: 'live-kill-coder' }, sig)
    await swarmCoord.executeSwarm(rootAgent, { action: 'kill', name: 'checker' }, sig)

    // Pause sandbox and test checkpoint + kill while sandbox is paused (unmount: false)
    await service.performAction('sess-swarm', { sessionId: 'sess-swarm' as SessionId, action: 'pause' }, sig)
    const pausedWait = swarmCoord.waitForBoard(liveAgents.get(coderId)!, { since: 999, mentionsOnly: true }, sig)
    await new Promise(resolve => { setTimeout(resolve, 20) })
    await swarmCoord.postMessage(rootAgent, '@coder Wake while paused', sig)
    await expect(pausedWait).resolves.toMatchObject({ woke: 'message' })
    await swarmCoord.executeSwarm(rootAgent, { action: 'kill', name: 'cold-coder' }, sig)
    await swarmCoord.executeSwarm(rootAgent, { action: 'kill', name: 'coder' }, sig)
    expect(service.resolveSessionRuntime(checkerId)).toBeUndefined()

    // Disable Swarm Mode via configure-swarm, then unbind session with active inherit subagent
    const disabledRes = await service.performAction(
      'sess-swarm',
      { sessionId: 'sess-swarm' as SessionId, action: 'configure-swarm', swarmEnabled: false },
      sig,
    )
    expect(disabledRes.status.swarmEnabled).toBeUndefined()
    expect(service.isSessionBound(unbindCheckerId)).toBe(true)
    await service.unbindSession('sess-swarm')
    expect(service.isSessionBound(unbindCheckerId)).toBe(false)

    await service.dispose()
    expect(service.getSwarmStatus('sess-swarm')).toBeNull()
    await expect(service.killSwarmWorker('sess-swarm', 'coder', sig)).rejects.toMatchObject({
      code: 'mayflyHost/sandbox-unavailable',
    })
    await ctx.fiber.dispose()
  })

  it('supports standard preset Swarm without binding cloud sandbox, protects minimal preset, and cleans up on session-archived', async () => {
    const hostRoot = await makeTempDir()
    const fake = makeFakeDriver()
    const ctx = new Context()
    const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
    const liveAgents = new Map<string, Agent>()
    const sessions = new Map<string, { header?: { cwd?: string, agentPreset?: string, origin?: string, parentSession?: string } }>([
      ['sess-std', { header: { cwd: hostRoot, agentPreset: 'standard' } }],
      ['sess-min', { header: { cwd: hostRoot, agentPreset: 'minimal' } }],
      ['sess-sub', { header: { cwd: hostRoot, agentPreset: 'standard', origin: 'subagent', parentSession: 'sess-std' } }],
    ])
    let teamActive = false

    ;(ctx as unknown as { on: (name: string, fn: (...args: unknown[]) => unknown) => () => void }).on = (name, fn) => {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    }
    ctx.provide('agents')
    ctx.set('agents', { get: (id: string) => liveAgents.get(String(id)) } as never)
    ctx.provide('sessions')
    ctx.set('sessions', { get: (id: string) => sessions.get(String(id)) } as never)
    ctx.provide('agentTeams')
    ctx.set('agentTeams', { isEnabled: () => teamActive } as never)

    const service = new MayflySandboxService(ctx, {
      driverFactory: () => fake.driver,
      resolveApiKey: async () => undefined, // Even WITHOUT E2B_API_KEY, standard preset Swarm works!
    })
    const sig = new AbortController().signal

    // 1. Minimal preset is strictly rejected by configure-swarm
    await expect(
      service.performAction(
        'sess-min',
        { sessionId: 'sess-min' as SessionId, action: 'configure-swarm', swarmEnabled: true },
        sig,
      ),
    ).rejects.toThrow('preset "minimal"')
    expect(service.isSessionBound('sess-min')).toBe(false)

    // 2. Subagent session is rejected by configure-swarm
    await expect(
      service.performAction(
        'sess-sub',
        { sessionId: 'sess-sub' as SessionId, action: 'configure-swarm', swarmEnabled: true },
        sig,
      ),
    ).rejects.toThrow('root Session')

    // 3. Standard preset enables Swarm WITHOUT binding a cloud sandbox or needing E2B_API_KEY
    const stdRoot = {
      id: 'sess-std' as SessionId,
      status: 'running',
      ctx: {
        tools: {
          get: (name: string) => (name === 'subagent' ? { name } : undefined),
          restrict: vi.fn(() => () => {}),
        },
      },
      session: { header: { cwd: hostRoot, agentPreset: 'standard' } },
    } as unknown as Agent
    liveAgents.set('sess-std', stdRoot)

    teamActive = true
    await expect(
      service.performAction(
        'sess-std',
        { sessionId: 'sess-std' as SessionId, action: 'configure-swarm', swarmEnabled: true },
        sig,
      ),
    ).rejects.toThrow('Agent Teams is enabled')
    teamActive = false

    const stdRes = await service.performAction(
      'sess-std',
      { sessionId: 'sess-std' as SessionId, action: 'configure-swarm', swarmEnabled: true, swarmTitle: 'Local Std' },
      sig,
    )
    expect(stdRes.message).toBe('Swarm Mode enabled for session')
    expect(stdRes.status.enabled).toBe(false)
    expect(stdRes.status.swarmEnabled).toBe(true)
    expect(service.isSessionBound('sess-std')).toBe(false)
    expect(fake.createdCount()).toBe(0)

    // handleAgentCreated on local root & local child restricts legacy tools without binding cloud sandbox
    await service.handleAgentCreated({ agent: stdRoot })
    const localChild = {
      id: 'sess-sub' as SessionId,
      status: 'running',
      ctx: {
        tools: {
          get: (name: string) => (name === 'subagent' ? { name } : undefined),
          restrict: vi.fn(() => () => {}),
        },
      },
      session: { header: { cwd: hostRoot, agentPreset: 'standard', origin: 'subagent', parentSession: 'sess-std' } },
    } as unknown as Agent
    await service.handleAgentCreated({ agent: localChild })
    expect(service.isSessionBound('sess-sub')).toBe(false)

    // Switching preset to minimal automatically disables Swarm
    service.handlePresetSelected('sess-std', 'minimal')
    expect(service.getStatus('sess-std').swarmEnabled).toBeUndefined()

    // Re-enable via configure-swarm and verify workspace/session-archived cleans up Swarm state
    await service.performAction(
      'sess-std',
      { sessionId: 'sess-std' as SessionId, action: 'configure-swarm', swarmEnabled: true },
      sig,
    )
    expect(service.getStatus('sess-std').swarmEnabled).toBe(true)
    for (const fn of listeners.get('workspace/session-archived') ?? []) {
      fn({ sessionId: 'sess-std' })
    }
    expect(service.getStatus('sess-std').swarmEnabled).toBeUndefined()

    // 4. mayfly-standard enables Swarm by default (mayfly.tools.swarm defaults to true),
    // respects explicit /swarm off, auto-enables on preset switch, and respects mayfly.tools.swarm = false
    const msRoot = {
      id: 'sess-ms-auto' as SessionId,
      status: 'running',
      ctx: {
        tools: {
          get: () => undefined,
          restrict: vi.fn(() => () => {}),
        },
      },
      session: { id: 'sess-ms-auto' as SessionId, header: { cwd: hostRoot, agentPreset: 'mayfly-standard' } },
    } as unknown as Agent
    liveAgents.set('sess-ms-auto', msRoot)
    sessions.set('sess-ms-auto', { header: { cwd: hostRoot, agentPreset: 'mayfly-standard' } })
    await service.handleAgentCreated({ agent: msRoot })
    expect(service.getStatus('sess-ms-auto').swarmEnabled).toBe(true)

    // Explicit /swarm off is respected and not re-enabled on subsequent handleAgentCreated
    await service.performAction(
      'sess-ms-auto',
      { sessionId: 'sess-ms-auto' as SessionId, action: 'configure-swarm', swarmEnabled: false },
      sig,
    )
    expect(service.getStatus('sess-ms-auto').swarmEnabled).toBeUndefined()
    await service.handleAgentCreated({ agent: msRoot })
    expect(service.getStatus('sess-ms-auto').swarmEnabled).toBeUndefined()

    // Switching a root session TO mayfly-standard auto-enables Swarm once when mayfly.tools.swarm is true
    sessions.set('sess-switch-ms', { header: { cwd: hostRoot, agentPreset: 'standard' } })
    service.handlePresetSelected('sess-switch-ms', 'mayfly-standard')
    expect(service.getStatus('sess-switch-ms').swarmEnabled).toBe(true)

    // Non-mayfly-standard root is not auto-enabled
    await service.handleAgentCreated({ agent: stdRoot })
    expect(service.getStatus('sess-std').swarmEnabled).toBeUndefined()

    // Explicit mayfly.tools.swarm = false keeps new mayfly-standard and mayfly-cloud sessions without Swarm
    const unregisterToolsSource = service.registerToolsSettingsSource(() => ({
      todo: true, schedule: true, web: true, goal: true, swarm: false,
    }))
    const msOptOut = {
      id: 'sess-ms-optout' as SessionId,
      status: 'running',
      ctx: { tools: { get: () => undefined, restrict: vi.fn(() => () => {}) } },
      session: { id: 'sess-ms-optout' as SessionId, header: { cwd: hostRoot, agentPreset: 'mayfly-standard' } },
    } as unknown as Agent
    liveAgents.set('sess-ms-optout', msOptOut)
    sessions.set('sess-ms-optout', { header: { cwd: hostRoot, agentPreset: 'mayfly-standard' } })
    await service.handleAgentCreated({ agent: msOptOut })
    expect(service.getStatus('sess-ms-optout').swarmEnabled).toBeUndefined()

    const cloudOptOut = {
      id: 'sess-cloud-optout' as SessionId,
      status: 'running',
      ctx: { tools: { get: () => undefined, restrict: vi.fn(() => () => {}) } },
      session: { id: 'sess-cloud-optout' as SessionId, header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    liveAgents.set('sess-cloud-optout', cloudOptOut)
    sessions.set('sess-cloud-optout', { header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } })
    await service.handleAgentCreated({ agent: cloudOptOut })
    expect(service.isSessionBound('sess-cloud-optout')).toBe(true)
    expect(service.getStatus('sess-cloud-optout').swarmEnabled).toBeUndefined()
    unregisterToolsSource()

    // 5. mayfly-cloud auto-enables CoW Swarm on handleAgentCreated & handlePresetSelected,
    // preserves default-on across mayfly-cloud <-> mayfly-standard / minimal round-trips, and respects /swarm off
    const cloudAuto = {
      id: 'sess-cloud-auto' as SessionId,
      status: 'running',
      ctx: { tools: { get: () => undefined, restrict: vi.fn(() => () => {}) } },
      session: { id: 'sess-cloud-auto' as SessionId, header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } },
    } as unknown as Agent
    liveAgents.set('sess-cloud-auto', cloudAuto)
    sessions.set('sess-cloud-auto', { header: { cwd: hostRoot, agentPreset: MAYFLY_CLOUD_PRESET_ID } })
    await service.handleAgentCreated({ agent: cloudAuto })
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBe(true)

    // Switching mayfly-cloud -> mayfly-standard -> minimal -> mayfly-cloud preserves default-on Swarm
    service.handlePresetSelected('sess-cloud-auto', 'mayfly-standard')
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBe(true)
    service.handlePresetSelected('sess-cloud-auto', 'minimal')
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBeUndefined()
    service.handlePresetSelected('sess-cloud-auto', MAYFLY_CLOUD_PRESET_ID)
    expect(service.isSessionBound('sess-cloud-auto')).toBe(true)
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBe(true)

    // Explicit /swarm off on mayfly-cloud is respected across preset switches and re-creation
    await service.performAction(
      'sess-cloud-auto',
      { sessionId: 'sess-cloud-auto' as SessionId, action: 'configure-swarm', swarmEnabled: false },
      sig,
    )
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBeUndefined()
    service.handlePresetSelected('sess-cloud-auto', 'mayfly-standard')
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBeUndefined()
    await service.handleAgentCreated({ agent: cloudAuto })
    expect(service.getStatus('sess-cloud-auto').swarmEnabled).toBeUndefined()

    await service.dispose()
    expect(service.getSwarmStatus('sess-swarm')).toBeNull()
    await expect(service.killSwarmWorker('sess-swarm', 'coder', sig)).rejects.toMatchObject({
      code: 'mayflyHost/sandbox-unavailable',
    })
    await ctx.fiber.dispose()
  })
})
