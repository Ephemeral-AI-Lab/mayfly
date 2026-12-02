/**
 * Unit and pipeline tests for Agent-layer `sandbox_import` and `sandbox_export`
 * tools, Main-Agent-only visibility & permission isolation, concurrency safety,
 * and the prepended Harness `tools/pre-execute` approval gate.
 *
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError, type ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  defineTool,
  ToolContextUnavailableError,
  ToolsService,
  type PreToolDecision,
  type ToolExecutionResult,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'
import { executeToolBatch, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { describe, expect, it, vi } from 'vitest'
import type {
  SandboxAgentBinding,
  SandboxExportCounts,
  SandboxExportFileDiff,
  SandboxExportResult,
  SandboxImportFileDiff,
  SandboxImportResult,
  SandboxTransferController,
} from '../../src/sandbox/contracts.ts'
import { BranchPermissionError } from '../../src/sandbox/tools.ts'
import {
  normalizeConflictPolicy,
  registerSandboxTransferTools,
  SANDBOX_TRANSFER_TOOL_NAMES,
  SandboxTransferError,
} from '../../src/sandbox/transfer-tools.ts'

function fakeAgent(id: string): Agent {
  return { id: id as SessionId } as Agent
}

function makeBinding(agent: Agent, isMainAgent: boolean, branchName = 'work', hostRoot = '/host/repo'): SandboxAgentBinding {
  return {
    sessionId: String(agent.id),
    agent,
    isMainAgent,
    hostRoot,
    sandboxName: 'main',
    branchName,
    workspaceName: isMainAgent ? 'ws-root' : `ws-${String(agent.id)}`,
    workspaceKey: isMainAgent ? 'main:ws-root' : `main:ws-${String(agent.id)}`,
    workspaceMountPath: '/var/lib/layerfs/ws/1',
  }
}

function makeImportResult(overrides: Partial<SandboxImportResult> = {}): SandboxImportResult {
  const files = overrides.files ?? ['README.md', 'src/index.ts']
  const fileDetails: readonly SandboxImportFileDiff[] = overrides.fileDetails ?? files.map(path => ({
    path,
    status: 'added',
    disposition: 'added',
  }))
  const conflicts = overrides.conflicts ?? []
  return {
    dryRun: false,
    mode: 'workspace',
    branch: 'work',
    hostRoot: '/host/repo',
    targetDir: null,
    fileCount: files.length,
    archiveBytes: 2048,
    unchangedCount: 0,
    conflictCount: conflicts.length,
    conflicts,
    files,
    fileDetails,
    truncated: false,
    excludedSecretsCount: 0,
    skipped: [],
    patch: '',
    commitId: 'c-imp-1',
    ...overrides,
  }
}

function countDiffs(
  files: readonly SandboxExportFileDiff[],
  unchanged = 0,
): SandboxExportCounts {
  let added = 0
  let modified = 0
  let deleted = 0
  let conflicts = 0
  for (const file of files) {
    if (file.status === 'added') added += 1
    else if (file.status === 'modified') modified += 1
    else deleted += 1
    if (file.disposition === 'conflict') conflicts += 1
  }
  return { total: files.length, added, modified, deleted, conflicts, unchanged }
}

function makeExportResult(overrides: Partial<SandboxExportResult> = {}): SandboxExportResult {
  const files: readonly SandboxExportFileDiff[] = overrides.files ?? [
    { path: 'src/new.ts', status: 'added', disposition: 'added', sizeBytes: 120 },
    { path: 'src/app.ts', status: 'modified', disposition: 'fast-forward', sizeBytes: 420 },
    { path: 'src/old.ts', status: 'deleted', disposition: 'deleted' },
  ]
  const unchangedCount = overrides.unchangedCount ?? 0
  const counts = overrides.counts ?? countDiffs(files, unchangedCount)
  const fileCount = overrides.fileCount ?? counts.total
  const conflicts = overrides.conflicts ?? files.filter(file => file.disposition === 'conflict').map(file => file.path)
  const conflictCount = overrides.conflictCount ?? Math.max(counts.conflicts, conflicts.length)
  return {
    dryRun: false,
    mode: 'branch',
    branch: 'work',
    hostRoot: '/host/repo',
    targetDir: null,
    localDirty: false,
    overwriteCount: 0,
    unchangedCount,
    conflictCount,
    conflicts,
    fileCount,
    counts,
    files,
    truncated: false,
    patch: '',
    applied: ['src/new.ts', 'src/app.ts'],
    deleted: ['src/old.ts'],
    skipped: [],
    ...overrides,
  }
}

function makeRunContext(agent?: Agent, signal = new AbortController().signal, callId = 'call-direct'): ToolRunContext {
  return {
    callId: callId as ToolCallId,
    rootCallId: callId as ToolCallId,
    name: 'sandbox_import',
    arguments: {},
    ...(agent === undefined ? {} : { agent }),
    signal,
    token: Symbol('tok') as ToolRunContext['token'],
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  }
}

interface TestHarness {
  readonly ctx: Context
  readonly pipeline: ToolExecutionPipeline
  readonly mainAgent: Agent
  readonly subAgent: Agent
  readonly unboundAgent: Agent
  mainBinding: SandboxAgentBinding
  readonly subBinding: SandboxAgentBinding
  readonly controller: SandboxTransferController & {
    previewImport: ReturnType<typeof vi.fn<SandboxTransferController['previewImport']>>
    applyImport: ReturnType<typeof vi.fn<SandboxTransferController['applyImport']>>
    previewExport: ReturnType<typeof vi.fn<SandboxTransferController['previewExport']>>
    applyExport: ReturnType<typeof vi.fn<SandboxTransferController['applyExport']>>
  }
  readonly approvalRequest: ReturnType<typeof vi.fn<(req: ApprovalRequest) => Promise<ApprovalOutcome>>>
  readonly dispose: () => void
  readonly cleanup: () => Promise<void>
  runCall(
    name: string,
    args: Record<string, unknown>,
    options?: { readonly agent?: Agent, readonly signal?: AbortSignal, readonly callId?: string, readonly useResolvedSet?: boolean },
  ): Promise<ToolExecutionResult>
}

async function createHarness(options: {
  readonly withApproval?: boolean
  readonly approvalOutcome?: ApprovalOutcome
  readonly permissivePresetFirst?: boolean
  readonly downstreamPreExecute?: (exec: unknown, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
} = {}): Promise<TestHarness> {
  const ctx = new Context()
  ctx.provide('systemPrompt')
  ctx.set('systemPrompt', {
    tools: () => () => undefined,
    section: () => () => undefined,
  } as never)

  const approvalRequest = vi.fn<(req: ApprovalRequest) => Promise<ApprovalOutcome>>(
    async () => options.approvalOutcome ?? 'allowed-once',
  )
  if (options.withApproval !== false) {
    ctx.provide('approval')
    ctx.set('approval', { request: approvalRequest } as never)
  }

  const toolsFiber = ctx.plugin(ToolsService)
  await toolsFiber.await()

  if (options.permissivePresetFirst === true) {
    ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }))
  }
  if (options.downstreamPreExecute !== undefined) {
    ctx.on('tools/pre-execute', options.downstreamPreExecute)
  }

  const mainAgent = fakeAgent('sess-main')
  const subAgent = fakeAgent('sess-sub-1')
  const unboundAgent = fakeAgent('sess-local')
  const subBinding = makeBinding(subAgent, false, 'subagent-worker-1')
  const state = {
    mainBinding: makeBinding(mainAgent, true, 'work'),
  }

  const controller: TestHarness['controller'] = {
    resolveAgentBinding: agent => {
      if (agent === mainAgent) return state.mainBinding
      if (agent === subAgent) return subBinding
      return undefined
    },
    previewImport: vi.fn<SandboxTransferController['previewImport']>(async (binding, req) =>
      makeImportResult({
        dryRun: true,
        mode: req.paths !== undefined && req.paths.length > 0 ? 'paths' : 'workspace',
        branch: req.branch ?? binding.branchName,
        hostRoot: binding.hostRoot,
        targetDir: req.targetDir ?? null,
        commitId: null,
      }),
    ),
    applyImport: vi.fn<SandboxTransferController['applyImport']>(async (binding, req) =>
      makeImportResult({
        dryRun: false,
        mode: req.paths !== undefined && req.paths.length > 0 ? 'paths' : 'workspace',
        branch: req.branch ?? binding.branchName,
        hostRoot: binding.hostRoot,
        targetDir: req.targetDir ?? null,
      }),
    ),
    previewExport: vi.fn<SandboxTransferController['previewExport']>(async (binding, req) =>
      makeExportResult({
        dryRun: true,
        mode: req.paths !== undefined && req.paths.length > 0 ? 'paths' : 'branch',
        branch: req.branch ?? binding.branchName,
        hostRoot: binding.hostRoot,
        targetDir: req.targetDir ?? null,
        applied: [],
        deleted: [],
      }),
    ),
    applyExport: vi.fn<SandboxTransferController['applyExport']>(async (binding, req) =>
      makeExportResult({
        dryRun: false,
        mode: req.paths !== undefined && req.paths.length > 0 ? 'paths' : 'branch',
        branch: req.branch ?? binding.branchName,
        hostRoot: binding.hostRoot,
        targetDir: req.targetDir ?? null,
      }),
    ),
  }

  const dispose = registerSandboxTransferTools(ctx, controller)
  const pipeline = new ToolExecutionPipeline(ctx)

  let callSeq = 0
  const runCall: TestHarness['runCall'] = async (name, args, callOpts = {}) => {
    const agent = 'agent' in callOpts ? callOpts.agent : mainAgent
    const signal = callOpts.signal ?? new AbortController().signal
    const callId = (callOpts.callId ?? `call-${String(++callSeq)}`) as ToolCallId
    const toolSet = callOpts.useResolvedSet !== false && agent !== undefined
      ? await ctx.tools.resolve({
        agent,
        modelSelection: { provider: 'test', model: 'm' },
        signal,
      })
      : undefined
    try {
      const batch = await executeToolBatch(
        {
          calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
          signal,
          ...(agent === undefined ? {} : { agent }),
          ...(toolSet === undefined ? {} : { toolSet }),
        },
        pipeline,
        () => 4,
      )
      return batch.results[0]!.result
    } finally {
      toolSet?.dispose()
    }
  }

  return {
    ctx,
    pipeline,
    mainAgent,
    subAgent,
    unboundAgent,
    get mainBinding() {
      return state.mainBinding
    },
    set mainBinding(next: SandboxAgentBinding) {
      state.mainBinding = next
    },
    subBinding,
    controller,
    approvalRequest,
    dispose,
    cleanup: async () => {
      dispose()
      await toolsFiber.dispose()
    },
    runCall,
  }
}

describe('SandboxTransferError', () => {
  it('extends HarnessError with typed code, name, and optional cause', () => {
    const cause = new Error('root cause')
    const err = new SandboxTransferError('SANDBOX_SECRET_BLOCKED', 'secret path blocked', { cause })
    expect(err).toBeInstanceOf(HarnessError)
    expect(err).toBeInstanceOf(SandboxTransferError)
    expect(err.name).toBe('SandboxTransferError')
    expect(err.code).toBe('SANDBOX_SECRET_BLOCKED')
    expect(err.message).toBe('secret path blocked')
    expect(err.cause).toBe(cause)

    const simple = new SandboxTransferError('SANDBOX_PATH_NOT_FOUND', 'missing file')
    expect(simple.code).toBe('SANDBOX_PATH_NOT_FOUND')
    expect(simple.cause).toBeUndefined()

    const conflict = new SandboxTransferError('SANDBOX_CONFLICT', '3-way conflict')
    expect(conflict.code).toBe('SANDBOX_CONFLICT')
    expect(conflict.name).toBe('SandboxTransferError')
  })
})

describe('registerSandboxTransferTools', () => {
  it('exposes sandbox_import and sandbox_export only to Main Agent, mentions host-base, and configures concurrency safety', async () => {
    const h = await createHarness()
    const signal = new AbortController().signal
    const modelSelection = { provider: 'test', model: 'm' }

    const mainSet = await h.ctx.tools.resolve({ agent: h.mainAgent, modelSelection, signal })
    const subSet = await h.ctx.tools.resolve({ agent: h.subAgent, modelSelection, signal })
    const unboundSet = await h.ctx.tools.resolve({ agent: h.unboundAgent, modelSelection, signal })

    expect(h.ctx.tools.definitions(h.mainAgent, mainSet).map(t => t.name)).toEqual([...SANDBOX_TRANSFER_TOOL_NAMES])
    expect(h.ctx.tools.definitions(h.subAgent, subSet).map(t => t.name)).toEqual([])
    expect(h.ctx.tools.definitions(h.unboundAgent, unboundSet).map(t => t.name)).toEqual([])

    const importDef = h.ctx.tools.get('sandbox_import', h.mainAgent, mainSet)!
    const exportDef = h.ctx.tools.get('sandbox_export', h.mainAgent, mainSet)!
    expect(importDef.description).toContain('Host -> Sandbox')
    expect(importDef.description).toContain('.mayfly/')
    expect(importDef.description).toContain('"main"')
    expect(importDef.description).toContain('"host-base"')
    expect(importDef.description).toContain('dryRun: true')
    expect(importDef.parameters).toMatchObject({
      properties: {
        branch: { description: expect.stringContaining('"host-base"') },
        onConflict: { type: 'string', enum: ['fail', 'overwrite', 'skip'] },
        includeDiff: { type: 'boolean' },
      },
    })
    expect(exportDef.parameters).toMatchObject({
      properties: {
        onConflict: { type: 'string', enum: ['fail', 'overwrite', 'skip'] },
        includeDiff: { type: 'boolean' },
      },
    })
    expect(exportDef.description).toContain('Sandbox -> Host')
    expect(exportDef.description).toContain('.git/')
    expect(exportDef.description).toContain('.mayfly/')
    expect(exportDef.description).toContain('hostRoot')
    expect(exportDef.description).toContain('dryRun: true')

    // Concurrency safety: dryRun === true is parallel, otherwise exclusive
    expect(h.pipeline.executionMode({
      callId: 'c1' as ToolCallId,
      name: 'sandbox_import',
      arguments: { dryRun: true },
      agent: h.mainAgent,
      toolSet: mainSet,
      signal,
    })).toEqual({ kind: 'parallel' })
    expect(h.pipeline.executionMode({
      callId: 'c2' as ToolCallId,
      name: 'sandbox_import',
      arguments: { dryRun: false },
      agent: h.mainAgent,
      toolSet: mainSet,
      signal,
    })).toEqual({ kind: 'exclusive' })
    expect(h.pipeline.executionMode({
      callId: 'c3' as ToolCallId,
      name: 'sandbox_export',
      arguments: { dryRun: true },
      agent: h.mainAgent,
      toolSet: mainSet,
      signal,
    })).toEqual({ kind: 'parallel' })
    expect(h.pipeline.executionMode({
      callId: 'c4' as ToolCallId,
      name: 'sandbox_export',
      arguments: {},
      agent: h.mainAgent,
      toolSet: mainSet,
      signal,
    })).toEqual({ kind: 'exclusive' })

    mainSet.dispose()
    subSet.dispose()
    unboundSet.dispose()
    await h.cleanup()
  })

  it('normalizes branch whitespace, targetDir ("" / "." / "./"), rejects empty paths: [], and allows dryRun: true without approval', async () => {
    const h = await createHarness()

    const importRes = await h.runCall('sandbox_import', {
      branch: '  feat-1  ',
      paths: ['src/a.ts'],
      targetDir: ' sub ',
      extraExcludes: ['*.log'],
      dryRun: true,
    })
    expect(importRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.previewImport).toHaveBeenCalledWith(
      h.mainBinding,
      {
        branch: 'feat-1',
        paths: ['src/a.ts'],
        targetDir: 'sub',
        extraExcludes: ['*.log'],
        dryRun: true,
      },
      expect.any(AbortSignal),
    )
    expect(importRes.content[0]?.type).toBe('text')

    // targetDir: '.', './', '' and whitespace-only branch normalize to omitted
    const dotImport = await h.runCall('sandbox_import', {
      branch: '   ',
      targetDir: '.',
      dryRun: true,
    })
    expect(dotImport.isError).toBe(false)
    expect(h.controller.previewImport).toHaveBeenLastCalledWith(
      h.mainBinding,
      { dryRun: true },
      expect.any(AbortSignal),
    )

    const exportRes = await h.runCall('sandbox_export', {
      branch: ' main ',
      paths: ['docs/out.md'],
      targetDir: './',
      includeIgnored: true,
      allowDirty: true,
      dryRun: true,
    })
    expect(exportRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.previewExport).toHaveBeenCalledWith(
      h.mainBinding,
      {
        branch: 'main',
        paths: ['docs/out.md'],
        includeIgnored: true,
        allowDirty: true,
        dryRun: true,
      },
      expect.any(AbortSignal),
    )
    if (!exportRes.isError) {
      expect(exportRes.value).toMatchObject({
        fileCount: 3,
        counts: { total: 3, added: 1, modified: 1, deleted: 1 },
      })
    }

    // Empty paths: [] is explicitly rejected (never silently escalated to full transfer)
    const emptyImportPaths = await h.runCall('sandbox_import', { paths: [] })
    expect(emptyImportPaths.isError).toBe(true)
    if (emptyImportPaths.isError) {
      expect(emptyImportPaths.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE',
      })
    }
    const emptyExportPaths = await h.runCall('sandbox_export', { paths: [], dryRun: true })
    expect(emptyExportPaths.isError).toBe(true)
    if (emptyExportPaths.isError) {
      expect(emptyExportPaths.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_PATH_OUTSIDE_WORKSPACE',
      })
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyImport).not.toHaveBeenCalled()
    expect(h.controller.applyExport).not.toHaveBeenCalled()

    await h.cleanup()
  })

  it('calls downstream next() (respecting deny/cancel and observer hooks) while permissive next()->allow still prompts for approval', async () => {
    // 1. Permissive preset returns allow -> our prepended gate still calls it AND still prompts
    const permissiveSpy = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    const hAllow = await createHarness({ downstreamPreExecute: permissiveSpy, approvalOutcome: 'allowed-once' })
    const allowRes = await hAllow.runCall('sandbox_import', {})
    expect(allowRes.isError).toBe(false)
    expect(permissiveSpy).toHaveBeenCalledTimes(1)
    expect(hAllow.approvalRequest).toHaveBeenCalledTimes(1)
    expect(hAllow.controller.applyImport).toHaveBeenCalledTimes(1)
    await hAllow.cleanup()

    // 2. Downstream deny policy vetoes immediately before preview or approval
    const denySpy = vi.fn(async (): Promise<PreToolDecision> => ({
      kind: 'deny',
      reason: 'Blocked by enterprise policy',
      info: { name: 'PolicyError', code: 'POLICY_DENIED' },
    }))
    const hDeny = await createHarness({ downstreamPreExecute: denySpy })
    const denyRes = await hDeny.runCall('sandbox_export', {})
    expect(denyRes.isError).toBe(true)
    if (denyRes.isError) {
      expect(denyRes.error.message).toBe('Blocked by enterprise policy')
      expect(denyRes.error.info?.code).toBe('POLICY_DENIED')
    }
    expect(denySpy).toHaveBeenCalledTimes(1)
    expect(hDeny.controller.previewExport).not.toHaveBeenCalled()
    expect(hDeny.approvalRequest).not.toHaveBeenCalled()
    await hDeny.cleanup()

    // 3. Downstream cancel vetoes immediately before preview or approval
    const cancelSpy = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'cancel' }))
    const hCancel = await createHarness({ downstreamPreExecute: cancelSpy })
    const cancelRes = await hCancel.runCall('sandbox_import', {})
    expect(cancelRes.isError).toBe(true)
    if (cancelRes.isError) {
      expect(cancelRes.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(hCancel.controller.previewImport).not.toHaveBeenCalled()
    expect(hCancel.approvalRequest).not.toHaveBeenCalled()
    await hCancel.cleanup()

    // 4. Signal aborted while awaiting downstream next()
    const abortDuringNext = new AbortController()
    const hAbortNext = await createHarness({
      downstreamPreExecute: async () => {
        abortDuringNext.abort()
        return { kind: 'allow' }
      },
    })
    const abortNextRes = await hAbortNext.runCall('sandbox_import', {}, { signal: abortDuringNext.signal })
    expect(abortNextRes.isError).toBe(true)
    if (abortNextRes.isError) {
      expect(abortNextRes.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }
    expect(hAbortNext.controller.previewImport).not.toHaveBeenCalled()
    await hAbortNext.cleanup()

    // 5. Downstream ask is preserved on dryRun: true and 0-file no-op for both import and export
    const askSpy = vi.fn(async (): Promise<PreToolDecision> => ({
      kind: 'ask',
      reason: 'Custom policy requires approval',
    }))
    const hAsk = await createHarness({ downstreamPreExecute: askSpy, approvalOutcome: 'allowed-once' })

    const dryImportAsk = await hAsk.runCall('sandbox_import', { dryRun: true })
    expect(dryImportAsk.isError).toBe(false)
    expect(hAsk.approvalRequest).toHaveBeenCalledTimes(1)
    expect(hAsk.approvalRequest.mock.calls[0]![0].reason).toBe('Custom policy requires approval')
    expect(hAsk.controller.previewImport).toHaveBeenCalledTimes(1)
    expect(hAsk.controller.applyImport).not.toHaveBeenCalled()

    const dryExportAsk = await hAsk.runCall('sandbox_export', { dryRun: true })
    expect(dryExportAsk.isError).toBe(false)
    expect(hAsk.approvalRequest).toHaveBeenCalledTimes(2)
    expect(hAsk.approvalRequest.mock.calls[1]![0].reason).toBe('Custom policy requires approval')
    expect(hAsk.controller.previewExport).toHaveBeenCalledTimes(1)
    expect(hAsk.controller.applyExport).not.toHaveBeenCalled()

    hAsk.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 0,
      archiveBytes: 0,
      files: [],
      commitId: null,
    }))
    const noopImportAsk = await hAsk.runCall('sandbox_import', {})
    expect(noopImportAsk.isError).toBe(false)
    expect(hAsk.approvalRequest).toHaveBeenCalledTimes(3)
    expect(hAsk.approvalRequest.mock.calls[2]![0].reason).toBe('Custom policy requires approval')
    expect(hAsk.controller.applyImport).not.toHaveBeenCalled()

    hAsk.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 0,
      counts: { total: 0, added: 0, modified: 0, deleted: 0, conflicts: 0, unchanged: 0 },
      files: [],
      applied: [],
      deleted: [],
    }))
    const noopExportAsk = await hAsk.runCall('sandbox_export', {})
    expect(noopExportAsk.isError).toBe(false)
    expect(hAsk.approvalRequest).toHaveBeenCalledTimes(4)
    expect(hAsk.approvalRequest.mock.calls[3]![0].reason).toBe('Custom policy requires approval')
    expect(hAsk.controller.applyExport).not.toHaveBeenCalled()

    await hAsk.cleanup()
  })

  it('formats bilingual import summary with secrets & >8 paths and proceeds on allowed-once', async () => {
    const h = await createHarness({ permissivePresetFirst: true, approvalOutcome: 'allowed-once' })
    const manyFiles = Array.from({ length: 11 }, (_, idx) => `src/file-${String(idx + 1)}.ts`)
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      mode: 'workspace',
      branch: 'work',
      targetDir: 'pkg',
      fileCount: 11,
      archiveBytes: 1_572_864,
      files: manyFiles,
      truncated: false,
      excludedSecretsCount: 2,
      commitId: null,
    }))

    const res = await h.runCall('sandbox_import', { targetDir: 'pkg' })
    expect(res.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(1)
    expect(h.controller.applyImport).toHaveBeenCalledTimes(1)

    const req = h.approvalRequest.mock.calls[0]![0]
    expect(req.toolName).toBe('sandbox_import')
    expect(req.reason).toContain('Import Host -> Sandbox (full workspace): /host/repo -> branch "work" (pkg)')
    expect(req.reason).toContain('11 files, 1.5 MB (2 secret files excluded)')
    expect(req.reason).toContain('src/file-8.ts, ... +3 more')
    expect(req.reason).not.toContain('src/file-9.ts')
    expect(req.displayReason?.en).toBe(req.reason)
    expect(req.displayReason?.['zh-CN']).toContain('导入 本地 -> 沙箱（整个工作区）')
    expect(req.displayReason?.['zh-CN']).toContain('（目录 pkg）')
    expect(req.displayReason?.['zh-CN']).toContain('共 11 个文件，1.5 MB（已排除 2 个敏感文件）')
    expect(req.displayReason?.['zh-CN']).toContain('... +3 项')
    expect(req.displayReason?.['zh']).toBe(req.displayReason?.['zh-CN'])

    // Singular file, 1 excluded secret, paths mode, 0 KB, empty files sample list
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      mode: 'paths',
      branch: 'feat-x',
      targetDir: null,
      fileCount: 1,
      archiveBytes: 0,
      files: [],
      truncated: false,
      excludedSecretsCount: 1,
      commitId: null,
    }))
    const singularRes = await h.runCall('sandbox_import', { branch: 'feat-x', paths: ['README.md'] })
    expect(singularRes.isError).toBe(false)
    const req2 = h.approvalRequest.mock.calls[1]![0]
    expect(req2.reason).toContain('selected paths')
    expect(req2.reason).toContain('1 file, 0 KB (1 secret file excluded)')
    expect(req2.reason).not.toContain('Files:')
    expect(req2.displayReason?.['zh-CN']).toContain('指定路径')

    // Small archive (<1 KB) with <=8 paths (no "+more")
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      mode: 'paths',
      branch: 'work',
      targetDir: null,
      fileCount: 2,
      archiveBytes: 512,
      files: ['a.ts', 'b.ts'],
      truncated: false,
      excludedSecretsCount: 0,
      commitId: null,
    }))
    const smallRes = await h.runCall('sandbox_import', { paths: ['a.ts', 'b.ts'] })
    expect(smallRes.isError).toBe(false)
    const req3 = h.approvalRequest.mock.calls[2]![0]
    expect(req3.reason).toContain('2 files, 0.5 KB')
    expect(req3.reason).toContain('Files: a.ts, b.ts')
    expect(req3.reason).not.toContain('more')

    await h.cleanup()
  })

  it('fails fast with SANDBOX_LOCAL_DIRTY BEFORE popping approval on dirty branch export unless allowDirty: true', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // previewExport returns { localDirty: true } without throwing -> gate MUST deny without asking!
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'branch',
      branch: 'work',
      localDirty: true,
      overwriteCount: 1,
      files: [{ path: 'src/a.ts', status: 'modified' }],
    }))
    const denied = await h.runCall('sandbox_export', {})
    expect(denied.isError).toBe(true)
    if (denied.isError) {
      expect(denied.error.message).toContain('allowDirty: true')
      expect(denied.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_LOCAL_DIRTY',
      })
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyExport).not.toHaveBeenCalled()

    // With allowDirty: true -> proceeds to approval prompt with dirty warning
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'branch',
      branch: 'work',
      localDirty: true,
      overwriteCount: 1,
      files: [{ path: 'src/a.ts', status: 'modified' }],
    }))
    const allowed = await h.runCall('sandbox_export', { allowDirty: true })
    expect(allowed.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(1)
    expect(h.approvalRequest.mock.calls[0]![0].reason).toContain('uncommitted changes')
    expect(h.controller.applyExport).toHaveBeenCalledTimes(1)

    // In paths mode, localDirty: true does NOT fail fast and does NOT show dirty warning
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'paths',
      branch: 'work',
      localDirty: true,
      overwriteCount: 0,
      files: [{ path: 'report.md', status: 'added' }],
    }))
    const pathsAllowed = await h.runCall('sandbox_export', { paths: ['report.md'] })
    expect(pathsAllowed.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(2)
    expect(h.approvalRequest.mock.calls[1]![0].reason).not.toContain('uncommitted changes')

    await h.cleanup()
  })

  it('uses uncapped fileCount and counts (>200 files) in bilingual export approval summary', async () => {
    const h = await createHarness({ permissivePresetFirst: true, approvalOutcome: 'allowed-once' })
    const cappedSlice: SandboxExportFileDiff[] = Array.from({ length: 200 }, (_, idx) => ({
      path: `src/f-${String(idx + 1)}.ts`,
      status: idx % 2 === 0 ? 'added' : 'modified',
    }))
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'branch',
      branch: 'feat-a',
      targetDir: 'out',
      localDirty: true,
      overwriteCount: 120,
      fileCount: 500,
      counts: { total: 500, added: 300, modified: 150, deleted: 50, conflicts: 0, unchanged: 0 },
      files: cappedSlice,
      truncated: true,
    }))

    const res = await h.runCall('sandbox_export', { branch: 'feat-a', targetDir: 'out', allowDirty: true })
    expect(res.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(1)
    expect(h.controller.applyExport).toHaveBeenCalledTimes(1)

    const req = h.approvalRequest.mock.calls[0]![0]
    expect(req.toolName).toBe('sandbox_export')
    expect(req.reason).toContain('Export Sandbox -> Host (branch delta): branch "feat-a" -> /host/repo/out')
    expect(req.reason).toContain('500 files (+300 / ~150 / -50)')
    expect(req.reason).toContain('Warning: local Host Git checkout has uncommitted changes; 120 existing local files will be overwritten')
    expect(req.reason).toContain('+src/f-1.ts, ~src/f-2.ts')
    expect(req.reason).toContain('... +492 more')
    expect(req.displayReason?.['zh-CN']).toContain('导出 沙箱 -> 本地（分支差异）：分支 "feat-a" -> /host/repo/out')
    expect(req.displayReason?.['zh-CN']).toContain('共 500 个文件（+300 / ~150 / -50）')
    expect(req.displayReason?.['zh-CN']).toContain('警告：本地 Host Git 工作区存在未提交变更；将覆盖本地已存在的 120 个文件')
    expect(req.displayReason?.['zh-CN']).toContain('... +492 项')

    // Paths mode: single file, overwriteCount === 1, and empty sample list guard
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'paths',
      branch: 'main',
      targetDir: null,
      localDirty: false,
      overwriteCount: 1,
      fileCount: 1,
      counts: { total: 1, added: 0, modified: 1, deleted: 0, conflicts: 0, unchanged: 0 },
      files: [{ path: 'report.md', status: 'modified' }],
      truncated: false,
    }))
    const pathRes = await h.runCall('sandbox_export', { branch: 'main', paths: ['report.md'] })
    expect(pathRes.isError).toBe(false)
    const req2 = h.approvalRequest.mock.calls[1]![0]
    expect(req2.reason).toContain('Export Sandbox -> Host (selected paths): branch "main" -> /host/repo')
    expect(req2.reason).toContain('1 file (+0 / ~1 / -0)')
    expect(req2.reason).toContain('Warning: 1 existing local file will be overwritten')

    // Clean branch mode without warnings or sample entries
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      mode: 'branch',
      branch: 'work',
      targetDir: null,
      localDirty: false,
      overwriteCount: 0,
      fileCount: 1,
      counts: { total: 1, added: 0, modified: 0, deleted: 1, conflicts: 0, unchanged: 0 },
      files: [],
      truncated: true,
    }))
    const cleanRes = await h.runCall('sandbox_export', {})
    expect(cleanRes.isError).toBe(false)
    const req3 = h.approvalRequest.mock.calls[2]![0]
    expect(req3.reason).toContain('1 file (+0 / ~0 / -1)')
    expect(req3.reason).not.toContain('Warning:')
    expect(req3.reason).not.toContain('Files:')

    await h.cleanup()
  })

  it('short-circuits 0-file no-op previews in execute WITHOUT calling applyImport / applyExport (eliminating approval bypass)', async () => {
    const h = await createHarness()

    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 0,
      archiveBytes: 0,
      files: [],
      commitId: null,
    }))
    const importRes = await h.runCall('sandbox_import', {})
    expect(importRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyImport).not.toHaveBeenCalled()
    if (!importRes.isError) {
      expect(importRes.value).toMatchObject({
        dryRun: false,
        fileCount: 0,
      })
      expect(importRes.value).not.toHaveProperty('files')
      expect(importRes.value).not.toHaveProperty('fileDetails')
      expect(importRes.value).not.toHaveProperty('hostRoot')
    }

    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 0,
      counts: { total: 0, added: 0, modified: 0, deleted: 0, conflicts: 0, unchanged: 0 },
      files: [],
      applied: [],
      deleted: [],
    }))
    const exportRes = await h.runCall('sandbox_export', {})
    expect(exportRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyExport).not.toHaveBeenCalled()
    if (!exportRes.isError) {
      expect(exportRes.value).toMatchObject({
        dryRun: false,
        fileCount: 0,
        counts: { total: 0, added: 0, modified: 0, deleted: 0, conflicts: 0, unchanged: 0 },
        applied: [],
        deleted: [],
        skipped: [],
      })
      expect(exportRes.value).not.toHaveProperty('files')
      expect(exportRes.value).not.toHaveProperty('hostRoot')
    }

    await h.cleanup()
  })

  it('denies BEFORE approval with SANDBOX_CONFLICT when onConflict is "fail" (default or explicit) on both import and export', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // 1. sandbox_import default onConflict ('fail') with >12 conflicts and >3000 char patch
    const manyConflicts = Array.from({ length: 15 }, (_, idx) => `src/conflict-${String(idx + 1)}.ts`)
    const longPatch = `--- sandbox/src/conflict-1.ts\n+++ host/src/conflict-1.ts\n@@ -1,1 +1,1 @@\n-${'a'.repeat(3200)}\n+${'b'.repeat(200)}`
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 16,
      conflictCount: 15,
      conflicts: manyConflicts,
      files: [...manyConflicts, 'src/clean.ts'],
      patch: longPatch,
    }))
    const importDenied = await h.runCall('sandbox_import', {})
    expect(importDenied.isError).toBe(true)
    if (importDenied.isError) {
      expect(importDenied.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_CONFLICT',
      })
      expect(importDenied.error.message).toContain('sandbox_import blocked (Host -> Sandbox, branch "work"): 15 conflicted files')
      expect(importDenied.error.message).toContain('src/conflict-12.ts, ... +3 more')
      expect(importDenied.error.message).not.toContain('src/conflict-13.ts')
      expect(importDenied.error.message).toContain('Diff excerpt:')
      expect(importDenied.error.message).toContain('... [diff excerpt truncated]')
      expect(importDenied.error.message).toContain('onConflict: "overwrite"')
      expect(importDenied.error.message).toContain('"skip"')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyImport).not.toHaveBeenCalled()

    // 2. sandbox_export explicit onConflict: 'fail' with 1 conflict, short patch, and localDirty (fails on conflict first)
    const shortPatch = '--- host/src/app.ts\n+++ sandbox/src/app.ts\n@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2'
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      localDirty: true,
      fileCount: 1,
      conflictCount: 1,
      conflicts: ['src/app.ts'],
      files: [{ path: 'src/app.ts', status: 'modified', disposition: 'conflict' }],
      counts: { total: 1, added: 0, modified: 1, deleted: 0, conflicts: 1, unchanged: 0 },
      patch: shortPatch,
    }))
    const exportDenied = await h.runCall('sandbox_export', { onConflict: 'fail' })
    expect(exportDenied.isError).toBe(true)
    if (exportDenied.isError) {
      expect(exportDenied.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_CONFLICT',
      })
      expect(exportDenied.error.message).toContain('sandbox_export blocked (Sandbox -> Host, branch "work"): 1 conflicted file')
      expect(exportDenied.error.message).toContain('Conflicts: src/app.ts')
      expect(exportDenied.error.message).not.toContain('more')
      expect(exportDenied.error.message).toContain('Diff excerpt:\n--- host/src/app.ts')
      expect(exportDenied.error.message).not.toContain('[diff excerpt truncated]')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyExport).not.toHaveBeenCalled()

    // 3. Conflict fail-fast with empty conflicts array and empty patch (e.g. includeDiff: false)
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 1,
      conflictCount: 1,
      conflicts: [],
      files: [{ path: 'src/app.ts', status: 'modified', disposition: 'conflict' }],
      counts: { total: 1, added: 0, modified: 1, deleted: 0, conflicts: 1, unchanged: 0 },
      patch: '   ',
    }))
    const emptyDetailDenied = await h.runCall('sandbox_export', { includeDiff: false })
    expect(emptyDetailDenied.isError).toBe(true)
    if (emptyDetailDenied.isError) {
      expect(emptyDetailDenied.error.info?.code).toBe('SANDBOX_CONFLICT')
      expect(emptyDetailDenied.error.message).not.toContain('Conflicts:')
      expect(emptyDetailDenied.error.message).not.toContain('Diff excerpt:')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    await h.cleanup()
  })

  it('pops bilingual conflict-highlighted approval prompts with diff excerpts on onConflict: "overwrite" and applies on allowed-once', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // 1. sandbox_import overwrite with 2 conflicts (including one from fileDetails), unchangedCount, and >12-line patch
    const multiLinePatch = Array.from({ length: 16 }, (_, idx) => `+line ${String(idx + 1)}`).join('\n')
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 3,
      unchangedCount: 12,
      conflictCount: 2,
      conflicts: ['src/conf-a.ts'],
      files: ['src/clean.ts', 'src/conf-a.ts', 'src/conf-b.ts'],
      fileDetails: [
        { path: 'src/clean.ts', status: 'added', disposition: 'added', sizeBytes: 100 },
        { path: 'src/conf-a.ts', status: 'modified', disposition: 'conflict', sizeBytes: 200, binary: false },
        { path: 'src/conf-b.ts', status: 'modified', disposition: 'conflict', sizeBytes: 50, binary: true },
      ],
      patch: multiLinePatch,
    }))
    const impRes = await h.runCall('sandbox_import', { onConflict: 'overwrite', includeDiff: true })
    expect(impRes.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(1)
    expect(h.controller.applyImport).toHaveBeenCalledWith(
      h.mainBinding,
      { onConflict: 'overwrite', includeDiff: true },
      expect.any(AbortSignal),
    )

    const impReq = h.approvalRequest.mock.calls[0]![0]
    expect(impReq.reason).toContain('3 files, 2.0 KB (12 unchanged skipped)')
    expect(impReq.reason).toContain('Warning: CONFLICT OVERWRITE: 2 files changed on both Host and Sandbox')
    expect(impReq.reason).toContain('Files: ! src/conf-a.ts (conflict), ! src/conf-b.ts (conflict), src/clean.ts')
    expect(impReq.reason).toContain('Diff:\n+line 1')
    expect(impReq.reason).toContain('... +4 more lines')
    expect(impReq.reason).not.toContain('+line 13')
    expect(impReq.displayReason?.['zh-CN']).toContain('跳过 12 个未变更文件')
    expect(impReq.displayReason?.['zh-CN']).toContain('警告：冲突覆盖：2 个文件在本地和沙箱两侧均有修改')
    expect(impReq.displayReason?.['zh-CN']).toContain('差异预览：')
    expect(impReq.displayReason?.['zh-CN']).toContain('... 另有 4 行')

    // 2. sandbox_export overwrite with 1 conflict, unchangedCount, short <=12-line patch
    const shortExportPatch = '--- host/src/app.ts\n+++ sandbox/src/app.ts\n@@ -1,1 +1,1 @@\n-old\n+new'
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      overwriteCount: 1,
      unchangedCount: 7,
      conflictCount: 1,
      conflicts: ['src/app.ts'],
      fileCount: 2,
      counts: { total: 2, added: 1, modified: 1, deleted: 0, conflicts: 1, unchanged: 7 },
      files: [
        { path: 'src/new.ts', status: 'added', disposition: 'added', sizeBytes: 40 },
        { path: 'src/app.ts', status: 'modified', disposition: 'conflict', sizeBytes: 80, binary: false },
      ],
      patch: shortExportPatch,
    }))
    const expRes = await h.runCall('sandbox_export', { onConflict: 'overwrite' })
    expect(expRes.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(2)
    expect(h.controller.applyExport).toHaveBeenCalledWith(
      h.mainBinding,
      { onConflict: 'overwrite' },
      expect.any(AbortSignal),
    )

    const expReq = h.approvalRequest.mock.calls[1]![0]
    expect(expReq.reason).toContain('2 files (+1 / ~1 / -0; 7 unchanged skipped)')
    expect(expReq.reason).toContain('Warning: CONFLICT OVERWRITE: 1 file changed on both Host and Sandbox; 1 existing local file will be overwritten')
    expect(expReq.reason).toContain('Files: ! src/app.ts (conflict), +src/new.ts')
    expect(expReq.reason).toContain('Diff:\n--- host/src/app.ts')
    expect(expReq.reason).not.toContain('more lines')
    expect(expReq.displayReason?.['zh-CN']).toContain('跳过 7 个未变更文件')
    expect(expReq.displayReason?.['zh-CN']).toContain('冲突覆盖：1 个文件在本地和沙箱两侧均有修改')
    expect(expReq.displayReason?.['zh-CN']).toContain('差异预览：')

    // 3. Single-line huge patch (>1200 chars) truncates by char budget and singular conflict on import
    const wideLinePatch = `+${'x'.repeat(1500)}`
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 1,
      conflictCount: 1,
      conflicts: ['min.js'],
      files: ['min.js'],
      fileDetails: [{ path: 'min.js', status: 'modified', disposition: 'conflict' }],
      patch: wideLinePatch,
    }))
    const wideRes = await h.runCall('sandbox_import', { onConflict: 'overwrite' })
    expect(wideRes.isError).toBe(false)
    const wideReq = h.approvalRequest.mock.calls[2]![0]
    expect(wideReq.reason).toContain('CONFLICT OVERWRITE: 1 file changed on both Host and Sandbox')
    expect(wideReq.reason).toContain('... [diff truncated]')
    expect(wideReq.displayReason?.['zh-CN']).toContain('... [差异已截断]')

    // 4. Plural conflicts on export overwrite
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      overwriteCount: 2,
      conflictCount: 2,
      conflicts: ['a.ts', 'b.ts'],
      fileCount: 2,
      counts: { total: 2, added: 0, modified: 2, deleted: 0, conflicts: 2, unchanged: 0 },
      files: [
        { path: 'a.ts', status: 'modified', disposition: 'conflict' },
        { path: 'b.ts', status: 'modified', disposition: 'conflict' },
      ],
      patch: '',
    }))
    const pluralExpRes = await h.runCall('sandbox_export', { onConflict: 'overwrite' })
    expect(pluralExpRes.isError).toBe(false)
    expect(h.approvalRequest.mock.calls[3]![0].reason).toContain('CONFLICT OVERWRITE: 2 files changed on both Host and Sandbox')

    await h.cleanup()
  })

  it('handles onConflict: "skip" for both partial conflicts (approval for non-conflicting files) and all-conflicts (0-effective-files no-op)', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // 1. sandbox_import partial skip (3 total, 1 conflict -> approval for 2 non-conflicting files)
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 3,
      unchangedCount: 4,
      conflictCount: 1,
      conflicts: ['src/conflict.ts'],
      files: ['src/ok-1.ts', 'src/conflict.ts', 'src/ok-2.ts'],
      fileDetails: [
        { path: 'src/ok-1.ts', status: 'added', disposition: 'added' },
        { path: 'src/conflict.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/ok-2.ts', status: 'modified', disposition: 'fast-forward' },
      ],
      patch: '',
    }))
    const partialImport = await h.runCall('sandbox_import', { onConflict: 'skip' })
    expect(partialImport.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(1)
    expect(h.controller.applyImport).toHaveBeenCalledWith(
      h.mainBinding,
      { onConflict: 'skip' },
      expect.any(AbortSignal),
    )
    const partialImportReq = h.approvalRequest.mock.calls[0]![0]
    expect(partialImportReq.reason).toContain('2 of 3 files, 2.0 KB (4 unchanged skipped; 1 conflict skipped)')
    expect(partialImportReq.reason).not.toContain('CONFLICT OVERWRITE')
    expect(partialImportReq.reason).toContain('Files: src/ok-1.ts, src/ok-2.ts')
    expect(partialImportReq.reason).not.toContain('src/conflict.ts')
    expect(partialImportReq.displayReason?.['zh-CN']).toContain('共 2/3 个文件')
    expect(partialImportReq.displayReason?.['zh-CN']).toContain('跳过 1 个冲突文件')

    // 2. sandbox_export partial skip (3 total, 2 conflicts -> approval for 1 non-conflicting file)
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 3,
      unchangedCount: 5,
      conflictCount: 2,
      conflicts: ['src/c1.ts', 'src/c2.ts'],
      counts: { total: 3, added: 1, modified: 2, deleted: 0, conflicts: 2, unchanged: 5 },
      files: [
        { path: 'src/ok.ts', status: 'added', disposition: 'added' },
        { path: 'src/c1.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/c2.ts', status: 'modified', disposition: 'conflict' },
      ],
      patch: '',
    }))
    const partialExport = await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(partialExport.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(2)
    expect(h.controller.applyExport).toHaveBeenCalledWith(
      h.mainBinding,
      { onConflict: 'skip' },
      expect.any(AbortSignal),
    )
    const partialExportReq = h.approvalRequest.mock.calls[1]![0]
    expect(partialExportReq.reason).toContain('1 of 3 file (+1 / ~2 / -0; 5 unchanged skipped; 2 conflicts skipped)')
    expect(partialExportReq.reason).not.toContain('CONFLICT OVERWRITE')
    expect(partialExportReq.reason).toContain('Files: +src/ok.ts')
    expect(partialExportReq.reason).not.toContain('src/c1.ts')
    expect(partialExportReq.displayReason?.['zh-CN']).toContain('共 1/3 个文件')
    expect(partialExportReq.displayReason?.['zh-CN']).toContain('跳过 2 个冲突文件')

    // 3. Plural conflicts on import partial skip + singular conflict on export partial skip
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 3,
      conflictCount: 2,
      conflicts: ['c1.ts', 'c2.ts'],
      files: ['ok.ts', 'c1.ts', 'c2.ts'],
      fileDetails: [
        { path: 'ok.ts', status: 'added', disposition: 'added' },
        { path: 'c1.ts', status: 'modified', disposition: 'conflict' },
        { path: 'c2.ts', status: 'modified', disposition: 'conflict' },
      ],
    }))
    await h.runCall('sandbox_import', { onConflict: 'skip' })
    expect(h.approvalRequest.mock.calls[2]![0].reason).toContain('2 conflicts skipped')

    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 2,
      conflictCount: 1,
      conflicts: ['c1.ts'],
      counts: { total: 2, added: 1, modified: 1, deleted: 0, conflicts: 1, unchanged: 0 },
      files: [
        { path: 'ok.ts', status: 'added', disposition: 'added' },
        { path: 'c1.ts', status: 'modified', disposition: 'conflict' },
      ],
    }))
    await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(h.approvalRequest.mock.calls[3]![0].reason).toContain('1 conflict skipped')

    const applyImportCallsBefore = h.controller.applyImport.mock.calls.length
    const applyExportCallsBefore = h.controller.applyExport.mock.calls.length
    const approvalCallsBefore = h.approvalRequest.mock.calls.length

    // 4. All-conflicts skipped on sandbox_import -> 0-effective-files short-circuit WITHOUT approval or applyImport (normalizes patch: '' and truncated: false)
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 2,
      archiveBytes: 1024,
      unchangedCount: 9,
      conflictCount: 2,
      conflicts: ['a.ts', 'b.ts'],
      files: ['a.ts', 'b.ts'],
      fileDetails: [
        { path: 'a.ts', status: 'modified', disposition: 'conflict' },
        { path: 'b.ts', status: 'modified', disposition: 'conflict' },
      ],
      truncated: true,
      skipped: ['a.ts'],
      patch: '--- a\n+++ b',
      commitId: null,
    }))
    const allSkippedImport = await h.runCall('sandbox_import', { onConflict: 'skip' })
    expect(allSkippedImport.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(approvalCallsBefore)
    expect(h.controller.applyImport).toHaveBeenCalledTimes(applyImportCallsBefore)
    if (!allSkippedImport.isError) {
      expect(allSkippedImport.value).toEqual({
        dryRun: false,
        mode: 'workspace',
        branch: 'work',
        head: null,
        fileCount: 0,
        archiveBytes: 0,
        unchangedCount: 9,
        conflictCount: 2,
        conflicts: ['a.ts', 'b.ts'],
        excludedSecretsCount: 0,
        skipped: ['a.ts', 'b.ts'],
        commitId: null,
      })
    }

    // 5. All-conflicts skipped on sandbox_export -> 0-effective-files short-circuit WITHOUT approval, dirty error, or applyExport (normalizes patch: '' and truncated: false)
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      localDirty: true,
      overwriteCount: 2,
      unchangedCount: 11,
      conflictCount: 2,
      conflicts: ['x.ts', 'y.ts'],
      fileCount: 2,
      counts: { total: 2, added: 0, modified: 2, deleted: 0, conflicts: 2, unchanged: 11 },
      files: [
        { path: 'x.ts', status: 'modified', disposition: 'conflict' },
        { path: 'y.ts', status: 'modified', disposition: 'conflict' },
      ],
      truncated: true,
      skipped: [],
      patch: '--- x\n+++ y',
      applied: [],
      deleted: [],
    }))
    const allSkippedExport = await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(allSkippedExport.isError).toBe(false)
    expect(h.approvalRequest).toHaveBeenCalledTimes(approvalCallsBefore)
    expect(h.controller.applyExport).toHaveBeenCalledTimes(applyExportCallsBefore)
    if (!allSkippedExport.isError) {
      expect(allSkippedExport.value).toEqual({
        dryRun: false,
        mode: 'branch',
        branch: 'work',
        localDirty: true,
        overwriteCount: 0,
        unchangedCount: 11,
        conflictCount: 2,
        conflicts: ['x.ts', 'y.ts'],
        fileCount: 0,
        counts: { total: 0, added: 0, modified: 0, deleted: 0, conflicts: 2, unchanged: 11 },
        applied: [],
        deleted: [],
        skipped: ['x.ts', 'y.ts'],
      })
    }

    await h.cleanup()
  })

  it('filters skipped conflicts from diff excerpt, overwrite warning, and shows truncated fallback on partial onConflict: "skip"', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // 1. Import partial skip: preview.patch leads with skipped conflict diff, non-conflicted block holds actual diff
    const skippedConflictDiff = '--- sandbox/src/conflict.ts\n+++ host/src/conflict.ts\n@@ -1,1 +1,1 @@\n-CONFLICT_ONLY\n+HOST_CONFLICT'
    const cleanImportDiff = '--- sandbox/src/ok.ts\n+++ host/src/ok.ts\n@@ -1,1 +1,1 @@\n-old_ok\n+new_ok'
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 2,
      conflictCount: 1,
      conflicts: ['src/conflict.ts'],
      files: ['src/conflict.ts', 'src/ok.ts'],
      fileDetails: [
        { path: 'src/conflict.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/ok.ts', status: 'modified', disposition: 'fast-forward' },
      ],
      patch: `${skippedConflictDiff}\n${cleanImportDiff}`,
    }))
    const impRes = await h.runCall('sandbox_import', { onConflict: 'skip' })
    expect(impRes.isError).toBe(false)
    const impReq = h.approvalRequest.mock.calls[0]![0]
    expect(impReq.reason).toContain('Diff:\n--- sandbox/src/ok.ts')
    expect(impReq.reason).not.toContain('CONFLICT_ONLY')

    // 2. Export partial skip: 2 skipped conflicted existing files + 1 new file -> NO false overwrite warning & only non-conflicted diff
    const skippedC1Diff = '--- host/src/c1.ts\n+++ sandbox/src/c1.ts\n@@ -1,1 +1,1 @@\n-CONFLICT_ONLY\n+SANDBOX_CONFLICT'
    const newFileDiff = '--- /dev/null\n+++ sandbox/src/new.ts\n@@ -0,0 +1,1 @@\n+export const added = 1'
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      overwriteCount: 2,
      conflictCount: 2,
      conflicts: ['src/c1.ts', 'src/c2.ts'],
      fileCount: 3,
      counts: { total: 3, added: 1, modified: 2, deleted: 0, conflicts: 2, unchanged: 0 },
      files: [
        { path: 'src/c1.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/c2.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/new.ts', status: 'added', disposition: 'added' },
      ],
      patch: `${skippedC1Diff}\n${newFileDiff}`,
    }))
    const expNoOverwrite = await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(expNoOverwrite.isError).toBe(false)
    const expReq1 = h.approvalRequest.mock.calls[1]![0]
    expect(expReq1.reason).not.toContain('will be overwritten')
    expect(expReq1.reason).not.toContain('Warning:')
    expect(expReq1.reason).toContain('Diff:\n--- /dev/null')
    expect(expReq1.reason).not.toContain('CONFLICT_ONLY')

    // 3. Export partial skip: 1 modified conflict + 1 deletion conflict + 1 fast-forward modified -> accurately warns 1 overwrite
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      overwriteCount: 2,
      conflictCount: 2,
      conflicts: ['src/c-mod.ts', 'src/c-del.ts'],
      fileCount: 3,
      counts: { total: 3, added: 0, modified: 2, deleted: 1, conflicts: 2, unchanged: 0 },
      files: [
        { path: 'src/c-mod.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/c-del.ts', status: 'deleted', disposition: 'conflict' },
        { path: 'src/ff.ts', status: 'modified', disposition: 'fast-forward' },
      ],
      patch: '--- host/src/c-mod.ts\n+++ sandbox/src/c-mod.ts\n@@ -1,1 +1,1 @@\n-CONFLICT_ONLY\n+MOD',
    }))
    const expOneOverwrite = await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(expOneOverwrite.isError).toBe(false)
    const expReq2 = h.approvalRequest.mock.calls[2]![0]
    expect(expReq2.reason).toContain('Warning: 1 existing local file will be overwritten')
    expect(expReq2.reason).not.toContain('CONFLICT_ONLY')

    // 4. Truncated partial skip where all visible files are conflicts (effectiveCount > 0) -> fallback Files line for both import & export
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 205,
      conflictCount: 200,
      conflicts: ['src/c1.ts', 'src/c2.ts'],
      files: ['src/c1.ts', 'src/c2.ts'],
      fileDetails: [
        { path: 'src/c1.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/c2.ts', status: 'modified', disposition: 'conflict' },
      ],
      truncated: true,
      patch: '',
    }))
    const truncImport = await h.runCall('sandbox_import', { onConflict: 'skip' })
    expect(truncImport.isError).toBe(false)
    const truncImportReq = h.approvalRequest.mock.calls[3]![0]
    expect(truncImportReq.reason).toContain('Files: (non-conflicted paths truncated beyond preview cap; 5 effective files)')
    expect(truncImportReq.displayReason?.['zh-CN']).toContain('文件：（未冲突路径已超出预览上限，共 5 个有效文件）')

    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      fileCount: 201,
      conflictCount: 200,
      conflicts: ['src/c1.ts'],
      counts: { total: 201, added: 1, modified: 200, deleted: 0, conflicts: 200, unchanged: 0 },
      files: [{ path: 'src/c1.ts', status: 'modified', disposition: 'conflict' }],
      truncated: true,
      patch: '',
    }))
    const truncExport = await h.runCall('sandbox_export', { onConflict: 'skip' })
    expect(truncExport.isError).toBe(false)
    const truncExportReq = h.approvalRequest.mock.calls[4]![0]
    expect(truncExportReq.reason).toContain('Files: (non-conflicted paths truncated beyond preview cap; 1 effective file)')
    expect(truncExportReq.displayReason?.['zh-CN']).toContain('文件：（未冲突路径已超出预览上限，共 1 个有效文件）')

    await h.cleanup()
  })

  it('closes TOCTOU gap on onConflict: "overwrite" by re-checking conflicts with includeDiff: false before apply*', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // 1. sandbox_import: new unreviewed conflict appears during approval wait -> fails closed with SANDBOX_CONFLICT
    h.controller.previewImport
      .mockResolvedValueOnce(makeImportResult({
        dryRun: true,
        fileCount: 2,
        conflictCount: 1,
        conflicts: ['src/reviewed.ts'],
        files: ['src/reviewed.ts', 'src/other.ts'],
        fileDetails: [
          { path: 'src/reviewed.ts', status: 'modified', disposition: 'conflict' },
          { path: 'src/other.ts', status: 'modified', disposition: 'fast-forward' },
        ],
      }))
      .mockResolvedValueOnce(makeImportResult({
        dryRun: true,
        fileCount: 2,
        conflictCount: 2,
        conflicts: ['src/reviewed.ts', 'src/other.ts'],
        files: ['src/reviewed.ts', 'src/other.ts'],
        fileDetails: [
          { path: 'src/reviewed.ts', status: 'modified', disposition: 'conflict' },
          { path: 'src/other.ts', status: 'modified', disposition: 'conflict' },
        ],
      }))
    const impToctou = await h.runCall('sandbox_import', { onConflict: 'overwrite', includeDiff: true })
    expect(impToctou.isError).toBe(true)
    if (impToctou.isError) {
      expect(impToctou.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_CONFLICT',
      })
      expect(impToctou.error.message).toContain('new unreviewed conflict(s) appeared during approval (src/other.ts)')
    }
    expect(h.controller.previewImport).toHaveBeenLastCalledWith(
      h.mainBinding,
      { onConflict: 'overwrite', includeDiff: false },
      expect.any(AbortSignal),
    )
    expect(h.controller.applyImport).not.toHaveBeenCalled()

    // 2. sandbox_import: >12 new unreviewed conflicts during approval -> caps path list with "+N more"
    const manyNewConflicts = Array.from({ length: 14 }, (_, idx) => `src/new-${String(idx + 1)}.ts`)
    h.controller.previewImport
      .mockResolvedValueOnce(makeImportResult({
        dryRun: true,
        fileCount: 1,
        conflictCount: 0,
        conflicts: [],
        files: ['src/a.ts'],
      }))
      .mockResolvedValueOnce(makeImportResult({
        dryRun: true,
        fileCount: 14,
        conflictCount: 14,
        conflicts: manyNewConflicts,
        files: manyNewConflicts,
      }))
    const impManyToctou = await h.runCall('sandbox_import', { onConflict: 'overwrite' })
    expect(impManyToctou.isError).toBe(true)
    if (impManyToctou.isError) {
      expect(impManyToctou.error.info?.code).toBe('SANDBOX_CONFLICT')
      expect(impManyToctou.error.message).toContain('src/new-12.ts, ... +2 more')
      expect(impManyToctou.error.message).not.toContain('src/new-13.ts')
    }
    expect(h.controller.applyImport).not.toHaveBeenCalled()

    // 3. sandbox_export: truncated preview where hidden conflict count increases (205 -> 206) -> fails closed
    h.controller.previewExport
      .mockResolvedValueOnce(makeExportResult({
        dryRun: true,
        fileCount: 210,
        conflictCount: 205,
        conflicts: ['src/c1.ts'],
        counts: { total: 210, added: 5, modified: 205, deleted: 0, conflicts: 205, unchanged: 0 },
        files: [{ path: 'src/c1.ts', status: 'modified', disposition: 'conflict' }],
        truncated: true,
      }))
      .mockResolvedValueOnce(makeExportResult({
        dryRun: true,
        fileCount: 211,
        conflictCount: 206,
        conflicts: ['src/c1.ts'],
        counts: { total: 211, added: 5, modified: 206, deleted: 0, conflicts: 206, unchanged: 0 },
        files: [{ path: 'src/c1.ts', status: 'modified', disposition: 'conflict' }],
        truncated: true,
      }))
    const expTruncToctou = await h.runCall('sandbox_export', { onConflict: 'overwrite' })
    expect(expTruncToctou.isError).toBe(true)
    if (expTruncToctou.isError) {
      expect(expTruncToctou.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_CONFLICT',
      })
      expect(expTruncToctou.error.message).toContain('conflict count increased from 205 to 206')
    }
    expect(h.controller.previewExport).toHaveBeenLastCalledWith(
      h.mainBinding,
      { onConflict: 'overwrite', includeDiff: false },
      expect.any(AbortSignal),
    )
    expect(h.controller.applyExport).not.toHaveBeenCalled()

    // 4. sandbox_export: fresh preview conflicts match approved subset -> proceeds to applyExport
    h.controller.previewExport
      .mockResolvedValueOnce(makeExportResult({
        dryRun: true,
        fileCount: 2,
        conflictCount: 2,
        conflicts: ['src/c1.ts', 'src/c2.ts'],
        counts: { total: 2, added: 0, modified: 2, deleted: 0, conflicts: 2, unchanged: 0 },
        files: [
          { path: 'src/c1.ts', status: 'modified', disposition: 'conflict' },
          { path: 'src/c2.ts', status: 'modified', disposition: 'conflict' },
        ],
      }))
      .mockResolvedValueOnce(makeExportResult({
        dryRun: true,
        fileCount: 1,
        conflictCount: 1,
        conflicts: ['src/c1.ts'],
        counts: { total: 1, added: 0, modified: 1, deleted: 0, conflicts: 1, unchanged: 0 },
        files: [{ path: 'src/c1.ts', status: 'modified', disposition: 'conflict' }],
      }))
    const expOk = await h.runCall('sandbox_export', { onConflict: 'overwrite' })
    expect(expOk.isError).toBe(false)
    expect(h.controller.applyExport).toHaveBeenCalledTimes(1)

    await h.cleanup()
  })

  it('validates normalizeConflictPolicy fail-closed on unrecognized direct inputs', () => {
    expect(normalizeConflictPolicy(undefined)).toBeUndefined()
    expect(normalizeConflictPolicy('fail')).toBe('fail')
    expect(normalizeConflictPolicy('overwrite')).toBe('overwrite')
    expect(normalizeConflictPolicy('skip')).toBe('skip')
    expect(() => normalizeConflictPolicy('force')).toThrow('Invalid onConflict policy "force"')
    expect(() => normalizeConflictPolicy('')).toThrow('Invalid onConflict policy ""')
    expect(() => normalizeConflictPolicy(42)).toThrow('Invalid onConflict policy 42')
  })

  it('propagates includeDiff: false, serializes all conflict/diff output fields, and rejects invalid onConflict with INVALID_ARGS', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    const importDiff = '--- sandbox/src/a.ts\n+++ host/src/a.ts\n@@ -1 +1 @@\n-1\n+2'
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      targetDir: 'sub',
      unchangedCount: 6,
      conflictCount: 1,
      conflicts: ['src/a.ts'],
      files: ['src/a.ts', 'src/b.bin'],
      fileDetails: [
        { path: 'src/a.ts', status: 'modified', disposition: 'conflict', sizeBytes: 12, binary: false },
        { path: 'src/b.bin', status: 'added', disposition: 'added', binary: true },
      ],
      skipped: ['src/ignored.ts'],
      patch: importDiff,
      commitId: null,
      head: 'c-work-head',
      mainHead: 'layer-main-1',
    }))
    const dryImport = await h.runCall('sandbox_import', { targetDir: 'sub', onConflict: 'fail', includeDiff: false, dryRun: true })
    expect(dryImport.isError).toBe(false)
    expect(h.controller.previewImport).toHaveBeenLastCalledWith(
      h.mainBinding,
      { targetDir: 'sub', onConflict: 'fail', includeDiff: false, dryRun: true },
      expect.any(AbortSignal),
    )
    if (!dryImport.isError) {
      expect(dryImport.content[0]?.type === 'text' ? dryImport.content[0].text : '').not.toContain('\n')
      expect(dryImport.value).toEqual({
        dryRun: true,
        mode: 'workspace',
        branch: 'work',
        head: 'c-work-head',
        mainHead: 'layer-main-1',
        targetDir: 'sub',
        fileCount: 2,
        archiveBytes: 2048,
        unchangedCount: 6,
        conflictCount: 1,
        conflicts: ['src/a.ts'],
        excludedSecretsCount: 0,
        files: [
          { path: 'src/a.ts', status: 'modified', disposition: 'conflict', sizeBytes: 12 },
          { path: 'src/b.bin', status: 'added', disposition: 'added', binary: true },
        ],
        skipped: ['src/ignored.ts'],
        patch: importDiff,
      })
    }

    // Dry import fallback when fileDetails is empty + >50 preview files truncation
    const sixtyPaths = Array.from({ length: 55 }, (_, i) => `src/p-${String(i)}.ts`)
    h.controller.previewImport.mockResolvedValueOnce(makeImportResult({
      dryRun: true,
      fileCount: 55,
      files: sixtyPaths,
      fileDetails: [],
      patch: '',
      commitId: null,
    }))
    const dryImportFallback = await h.runCall('sandbox_import', { dryRun: true })
    expect(dryImportFallback.isError).toBe(false)
    if (!dryImportFallback.isError) {
      expect(dryImportFallback.value).toMatchObject({
        dryRun: true,
        fileCount: 55,
        truncated: true,
      })
      expect(((dryImportFallback.value as Record<string, unknown>).files as unknown[]).length).toBe(50)
    }

    // Applied import caps files at 25, sets truncated: true, and exposes head/mainHead/patch/skipped
    const thirtyPaths = Array.from({ length: 30 }, (_, i) => `src/f-${String(i)}.ts`)
    h.controller.applyImport.mockResolvedValueOnce(makeImportResult({
      dryRun: false,
      fileCount: 30,
      files: thirtyPaths,
      skipped: ['src/skipped.ts'],
      patch: importDiff,
      commitId: 'c-applied',
      head: 'c-applied',
      mainHead: 'layer-main-2',
    }))
    const appliedMany = await h.runCall('sandbox_import', {})
    expect(appliedMany.isError).toBe(false)
    if (!appliedMany.isError) {
      expect(appliedMany.content[0]?.type === 'text' ? appliedMany.content[0].text : '').not.toContain('\n')
      expect(appliedMany.value).toMatchObject({
        dryRun: false,
        head: 'c-applied',
        mainHead: 'layer-main-2',
        truncated: true,
        skipped: ['src/skipped.ts'],
        patch: importDiff,
        commitId: 'c-applied',
      })
      expect(((appliedMany.value as Record<string, unknown>).files as unknown[]).length).toBe(25)
    }

    const exportDiff = '--- host/src/a.ts\n+++ sandbox/src/a.ts\n@@ -1 +1 @@\n-a\n+b'
    const exportPreviewFiles: SandboxExportFileDiff[] = [
      { path: 'src/a.ts', status: 'modified', disposition: 'conflict', sizeBytes: 34, binary: false },
      { path: 'src/b.png', status: 'added', disposition: 'added', binary: true },
      { path: 'src/old.ts', status: 'deleted' },
      ...Array.from({ length: 50 }, (_, i): SandboxExportFileDiff => ({ path: `src/x-${String(i)}.ts`, status: 'added' })),
    ]
    h.controller.previewExport.mockResolvedValueOnce(makeExportResult({
      dryRun: true,
      targetDir: 'out',
      unchangedCount: 8,
      conflictCount: 1,
      conflicts: ['src/a.ts'],
      fileCount: 53,
      counts: { total: 53, added: 51, modified: 1, deleted: 1, conflicts: 1, unchanged: 8 },
      files: exportPreviewFiles,
      patch: exportDiff,
      applied: [],
      deleted: [],
      skipped: ['src/skip.ts'],
    }))
    const dryExport = await h.runCall('sandbox_export', { targetDir: 'out', onConflict: 'skip', includeDiff: false, dryRun: true })
    expect(dryExport.isError).toBe(false)
    expect(h.controller.previewExport).toHaveBeenLastCalledWith(
      h.mainBinding,
      { targetDir: 'out', onConflict: 'skip', includeDiff: false, dryRun: true },
      expect.any(AbortSignal),
    )
    if (!dryExport.isError) {
      expect(dryExport.content[0]?.type === 'text' ? dryExport.content[0].text : '').not.toContain('\n')
      expect(dryExport.value).toMatchObject({
        dryRun: true,
        mode: 'branch',
        branch: 'work',
        targetDir: 'out',
        localDirty: false,
        overwriteCount: 0,
        unchangedCount: 8,
        conflictCount: 1,
        conflicts: ['src/a.ts'],
        fileCount: 53,
        counts: { total: 53, added: 51, modified: 1, deleted: 1, conflicts: 1, unchanged: 8 },
        truncated: true,
        patch: exportDiff,
        skipped: ['src/skip.ts'],
      })
      const outFiles = (dryExport.value as Record<string, unknown>).files as unknown[]
      expect(outFiles).toHaveLength(50)
      expect(outFiles[0]).toEqual({ path: 'src/a.ts', status: 'modified', disposition: 'conflict', sizeBytes: 34 })
      expect(outFiles[1]).toEqual({ path: 'src/b.png', status: 'added', disposition: 'added', binary: true })
    }

    // Applied export with non-null targetDir, truncated: true, conflicts, and patch
    h.controller.applyExport.mockResolvedValueOnce(makeExportResult({
      dryRun: false,
      targetDir: 'out',
      conflictCount: 1,
      conflicts: ['src/a.ts'],
      truncated: true,
      patch: exportDiff,
      applied: ['src/new.ts'],
      deleted: [],
      skipped: ['src/a.ts'],
    }))
    const appliedExport = await h.runCall('sandbox_export', { targetDir: 'out', onConflict: 'skip' })
    expect(appliedExport.isError).toBe(false)
    if (!appliedExport.isError) {
      expect(appliedExport.value).toMatchObject({
        dryRun: false,
        targetDir: 'out',
        conflicts: ['src/a.ts'],
        truncated: true,
        patch: exportDiff,
        applied: ['src/new.ts'],
        skipped: ['src/a.ts'],
      })
      expect(appliedExport.value).not.toHaveProperty('files')
    }

    // Invalid onConflict enum value rejected cleanly before preview/approval
    const approvalsBeforeInvalid = h.approvalRequest.mock.calls.length
    const invalidPolicy = await h.runCall('sandbox_export', { onConflict: 'force' })
    expect(invalidPolicy.isError).toBe(true)
    if (invalidPolicy.isError) {
      expect(invalidPolicy.error.info?.code).toBe('INVALID_ARGS')
    }
    expect(h.approvalRequest).toHaveBeenCalledTimes(approvalsBeforeInvalid)

    await h.cleanup()
  })

  it('fails closed if target branch or workspace root drifts between preview approval and execute', async () => {
    const h = await createHarness({ approvalOutcome: 'allowed-once' })

    // Drift branch during approval wait on sandbox_import
    h.approvalRequest.mockImplementationOnce(async () => {
      h.mainBinding = makeBinding(h.mainAgent, true, 'other-branch')
      return 'allowed-once'
    })
    const branchDrift = await h.runCall('sandbox_import', {})
    expect(branchDrift.isError).toBe(true)
    if (branchDrift.isError) {
      expect(branchDrift.error.info?.code).toBe('SANDBOX_BRANCH_NOT_FOUND')
      expect(branchDrift.error.message).toContain('changed during approval')
    }
    expect(h.controller.applyImport).not.toHaveBeenCalled()

    // Drift hostRoot during approval wait on sandbox_export
    h.mainBinding = makeBinding(h.mainAgent, true, 'work', '/host/repo-a')
    h.approvalRequest.mockImplementationOnce(async () => {
      h.mainBinding = makeBinding(h.mainAgent, true, 'work', '/host/repo-b')
      return 'allowed-once'
    })
    const rootDrift = await h.runCall('sandbox_export', {})
    expect(rootDrift.isError).toBe(true)
    if (rootDrift.isError) {
      expect(rootDrift.error.info?.code).toBe('SANDBOX_PATH_OUTSIDE_WORKSPACE')
      expect(rootDrift.error.message).toContain('changed during approval')
    }
    expect(h.controller.applyExport).not.toHaveBeenCalled()

    await h.cleanup()
  })

  it('denies real transfers on rejected, cancelled, unavailable, or missing approval service without calling apply* and cleans up pending snapshots', async () => {
    for (const [outcome, expectedCode] of [
      ['rejected', 'APPROVAL_REJECTED'],
      ['cancelled', 'APPROVAL_CANCELLED'],
      ['unavailable', 'APPROVAL_UNAVAILABLE'],
    ] as const) {
      const h = await createHarness({ approvalOutcome: outcome })
      const res = await h.runCall('sandbox_import', {}, { callId: 'reused-call' })
      expect(res.isError).toBe(true)
      if (res.isError) {
        expect(res.error.info?.code).toBe(expectedCode)
      }
      expect(h.controller.applyImport).not.toHaveBeenCalled()
      await h.cleanup()
    }

    // Missing approval service degrades fail-closed to APPROVAL_UNAVAILABLE
    const hNoApproval = await createHarness({ withApproval: false })
    const res = await hNoApproval.runCall('sandbox_export', {})
    expect(res.isError).toBe(true)
    if (res.isError) {
      expect(res.error.info?.code).toBe('APPROVAL_UNAVAILABLE')
    }
    expect(hNoApproval.controller.applyExport).not.toHaveBeenCalled()
    await hNoApproval.cleanup()
  })

  it('returns structured deny on SandboxTransferError and BranchPermissionError during preview without popping approval', async () => {
    const h = await createHarness()

    h.controller.previewImport.mockRejectedValueOnce(
      new SandboxTransferError('SANDBOX_SECRET_BLOCKED', 'Refusing to import secret ".env"'),
    )
    const secretRes = await h.runCall('sandbox_import', { paths: ['.env'] })
    expect(secretRes.isError).toBe(true)
    if (secretRes.isError) {
      expect(secretRes.error.message).toContain('.env')
      expect(secretRes.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_SECRET_BLOCKED',
      })
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyImport).not.toHaveBeenCalled()

    h.controller.previewImport.mockRejectedValueOnce(
      new BranchPermissionError('Cannot import directly into immutable branch "main"'),
    )
    const mainRes = await h.runCall('sandbox_import', { branch: 'main' })
    expect(mainRes.isError).toBe(true)
    if (mainRes.isError) {
      expect(mainRes.error.info).toEqual({
        name: 'BranchPermissionError',
        code: 'BRANCH_PERMISSION_DENIED',
      })
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    h.controller.previewExport.mockRejectedValueOnce(
      new SandboxTransferError('SANDBOX_BRANCH_NOT_FOUND', 'Branch "missing" not found'),
    )
    const missingRes = await h.runCall('sandbox_export', { branch: 'missing' })
    expect(missingRes.isError).toBe(true)
    if (missingRes.isError) {
      expect(missingRes.error.info).toEqual({
        name: 'SandboxTransferError',
        code: 'SANDBOX_BRANCH_NOT_FOUND',
      })
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    // Unexpected non-transfer errors propagate out of pre-execute as tool errors
    h.controller.previewExport.mockRejectedValueOnce(new Error('unexpected backend crash'))
    const crashRes = await h.runCall('sandbox_export', {})
    expect(crashRes.isError).toBe(true)
    if (crashRes.isError) {
      expect(crashRes.error.message).toContain('unexpected backend crash')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    await h.cleanup()
  })

  it('returns cancel when aborted before, during, or when preview throws on abort, and cleans up abort listeners', async () => {
    const h = await createHarness()

    // 1. Aborted before entering pre-execute listener (directly test waterfall)
    const preAborted = new AbortController()
    preAborted.abort()
    const preDecision = await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-abort-1' as ToolCallId,
      rootCallId: 'c-abort-1' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      agent: h.mainAgent,
      signal: preAborted.signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(preDecision).toEqual({ kind: 'cancel' })
    expect(h.controller.previewImport).not.toHaveBeenCalled()

    // 2. Aborted while previewImport resolves
    const abortImport = new AbortController()
    h.controller.previewImport.mockImplementationOnce(async () => {
      abortImport.abort()
      return makeImportResult({ dryRun: true })
    })
    const res1 = await h.runCall('sandbox_import', {}, { signal: abortImport.signal })
    expect(res1.isError).toBe(true)
    if (res1.isError) {
      expect(res1.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    // 3. Aborted while previewExport resolves
    const abortExport = new AbortController()
    h.controller.previewExport.mockImplementationOnce(async () => {
      abortExport.abort()
      return makeExportResult({ dryRun: true })
    })
    const res2 = await h.runCall('sandbox_export', {}, { signal: abortExport.signal })
    expect(res2.isError).toBe(true)
    if (res2.isError) {
      expect(res2.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    // 4. Aborted and preview throws
    const abortThrow = new AbortController()
    h.controller.previewExport.mockImplementationOnce(async () => {
      abortThrow.abort()
      throw new Error('aborted during export preview')
    })
    const res3 = await h.runCall('sandbox_export', {}, { signal: abortThrow.signal })
    expect(res3.isError).toBe(true)
    if (res3.isError) {
      expect(res3.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()

    // 5. Aborted while waiting for approval triggers signal abort cleanup on pending snapshot
    const abortWait = new AbortController()
    h.approvalRequest.mockImplementationOnce(async () => {
      abortWait.abort()
      return 'cancelled'
    })
    const res4 = await h.runCall('sandbox_import', {}, { signal: abortWait.signal, callId: 'c-abort-wait' })
    expect(res4.isError).toBe(true)
    if (res4.isError) {
      expect(res4.error.info?.code).toBe('ABORTED_BEFORE_DISPATCH')
    }

    await h.cleanup()
  })

  it('enforces defense-in-depth for subagent, unbound, missing-agent, invalid-args, and passes non-transfer tools to next()', async () => {
    const h = await createHarness()
    const signal = new AbortController().signal

    // Non-transfer tool passes through to downstream pre-execute listener
    const downstreamSpy = vi.fn(async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    h.ctx.on('tools/pre-execute', downstreamSpy)
    const echoTool = defineTool({
      name: 'echo_probe',
      description: 'Probe tool',
      parameters: {},
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async () => ({ ok: true }),
    })
    const disposeEcho = h.ctx.tools.register(echoTool)
    const echoRes = await h.runCall('echo_probe', {})
    expect(echoRes.isError).toBe(false)
    expect(downstreamSpy).toHaveBeenCalledTimes(1)
    disposeEcho()

    // Invalid arguments bypass approval popup and fail with canonical INVALID_ARGS from defineTool
    const invalidRes = await h.runCall('sandbox_import', { paths: [123 as unknown as string] })
    expect(invalidRes.isError).toBe(true)
    if (invalidRes.isError) {
      expect(invalidRes.error.info?.code).toBe('INVALID_ARGS')
    }
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.previewImport).not.toHaveBeenCalled()

    // Pre-execute denies subagent directly with BRANCH_PERMISSION_DENIED
    const subDecision = await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-sub' as ToolCallId,
      rootCallId: 'c-sub' as ToolCallId,
      name: 'sandbox_export',
      arguments: {},
      agent: h.subAgent,
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(subDecision).toEqual({
      kind: 'deny',
      reason: expect.stringContaining('restricted to the main Agent'),
      info: { name: 'BranchPermissionError', code: 'BRANCH_PERMISSION_DENIED' },
    })

    // Pre-execute delegates to next() when agent is missing or unbound
    const noAgentDecision = await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-no-agent' as ToolCallId,
      rootCallId: 'c-no-agent' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(noAgentDecision).toEqual({ kind: 'allow' })

    const unboundDecision = await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-unbound' as ToolCallId,
      rootCallId: 'c-unbound' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      agent: h.unboundAgent,
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(unboundDecision).toEqual({ kind: 'allow' })

    // Direct execute() defense-in-depth checks (no pre-execute snapshot)
    const importDef = h.ctx.tools.get('sandbox_import')!
    const exportDef = h.ctx.tools.get('sandbox_export')!
    await expect(importDef.execute({}, makeRunContext(undefined))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(importDef.execute({}, makeRunContext(h.unboundAgent))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(importDef.execute({}, makeRunContext(h.subAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(exportDef.execute({}, makeRunContext(undefined))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(exportDef.execute({}, makeRunContext(h.unboundAgent))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(exportDef.execute({}, makeRunContext(h.subAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    // Direct execute on mainAgent works cleanly without pending pre-execute snapshot
    const directImport = await importDef.execute({}, makeRunContext(h.mainAgent, signal, 'direct-1'))
    expect(directImport).toMatchObject({ dryRun: false, branch: 'work' })
    const directExport = await exportDef.execute({}, makeRunContext(h.mainAgent, signal, 'direct-2'))
    expect(directExport).toMatchObject({ dryRun: false, branch: 'work', fileCount: 3 })

    await h.cleanup()
  })

  it('cleanly unregisters both tools, removes listeners, and flushes pending snapshots idempotently on dispose', async () => {
    const h = await createHarness()
    const signal = new AbortController().signal

    expect(h.ctx.tools.get('sandbox_import')).toBeDefined()
    expect(h.ctx.tools.get('sandbox_export')).toBeDefined()

    // Leave a pending snapshot in the map before dispose (including re-setting same callId)
    await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-dangling' as ToolCallId,
      rootCallId: 'c-dangling' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      agent: h.mainAgent,
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-dangling' as ToolCallId,
      rootCallId: 'c-dangling' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      agent: h.mainAgent,
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))

    h.dispose()
    h.dispose() // idempotent

    expect(h.ctx.tools.get('sandbox_import')).toBeUndefined()
    expect(h.ctx.tools.get('sandbox_export')).toBeUndefined()

    // Listener was removed: waterfall falls straight through to inner next() without touching controller
    const prevCalls = h.controller.previewImport.mock.calls.length
    const afterDisposeDecision = await h.ctx.waterfall('tools/pre-execute', {
      callId: 'c-after' as ToolCallId,
      rootCallId: 'c-after' as ToolCallId,
      name: 'sandbox_import',
      arguments: {},
      agent: h.mainAgent,
      signal,
      token: Symbol('t') as ToolRunContext['token'],
    }, async (): Promise<PreToolDecision> => ({ kind: 'allow' }))
    expect(afterDisposeDecision).toEqual({ kind: 'allow' })
    expect(h.controller.previewImport).toHaveBeenCalledTimes(prevCalls)

    await h.cleanup()
  })

  it('allows sandbox_import and sandbox_export without prompting when session is in danger-full-access (approval=never)', async () => {
    const h = await createHarness({ permissivePresetFirst: true, approvalOutcome: 'rejected' })
    ;(h.mainAgent as { session?: unknown }).session = { id: h.mainAgent.id, header: {} }
    h.ctx.provide('permissionPresets', {
      current: () => 'danger-full-access',
    })

    const importRes = await h.runCall('sandbox_import', {})
    expect(importRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyImport).toHaveBeenCalledTimes(1)

    const exportRes = await h.runCall('sandbox_export', {})
    expect(exportRes.isError).toBe(false)
    expect(h.approvalRequest).not.toHaveBeenCalled()
    expect(h.controller.applyExport).toHaveBeenCalledTimes(1)

    await h.cleanup()
  })

  it('presents sandbox_import and sandbox_export calls and human-readable results', async () => {
    const h = await createHarness()
    const imp = h.ctx.tools.get('sandbox_import')!
    const exp = h.ctx.tools.get('sandbox_export')!
    const okJson = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false })
    const errResult = { content: [{ type: 'text' as const, text: 'denied' }], isError: true }
    const badJson = { content: [{ type: 'text' as const, text: '{broken' }], isError: false }
    const nonText = { content: [], isError: false }

    expect(imp.presentCall?.({})).toEqual({ card: 'generic', title: 'Import Host -> Sandbox: workspace', kind: 'move' })
    expect(imp.presentCall?.({ branch: 'work', paths: ['src/a.ts', 'src/b.ts'], targetDir: 'sub', dryRun: true })).toEqual({
      card: 'generic',
      title: 'Import Host -> Sandbox (work): src/a.ts, src/b.ts -> sub [dry run]',
      kind: 'read',
    })
    expect(exp.presentCall?.({ branch: 'main', paths: ['a.ts', 'b.ts', 'c.ts'] })).toEqual({
      card: 'generic',
      title: 'Export Sandbox -> Host (main): a.ts, b.ts +1 more',
      kind: 'move',
    })
    expect(exp.presentCall?.({})).toEqual({ card: 'generic', title: 'Export Sandbox -> Host: branch delta', kind: 'move' })
    expect(exp.presentCall?.(null)).toBeUndefined()

    const impView = imp.presentResult?.({}, okJson({
      dryRun: true,
      mode: 'paths',
      branch: 'work',
      targetDir: 'sub',
      fileCount: 3,
      archiveBytes: 2048,
      unchangedCount: 4,
      conflictCount: 1,
      conflicts: ['src/conflict.ts'],
      excludedSecretsCount: 1,
      skipped: ['src/conflict.ts'],
      commitId: 'c-imp-1',
      truncated: true,
      files: [
        'README.md',
        { path: 'src/conflict.ts', status: 'modified', disposition: 'conflict' },
        { path: 'src/new.ts', status: 'added', disposition: 'added' },
        { path: 'src/old.ts', status: 'deleted', disposition: 'deleted' },
        { path: '' },
      ],
      patch: '--- a/src/conflict.ts\n+++ b/src/conflict.ts',
    }))
    expect(impView).toMatchObject({ card: 'generic', title: 'Import Host -> Sandbox (work): 1 conflict' })
    const impText = impView?.card === 'generic' && impView.content?.[0]?.type === 'text' ? impView.content[0].text : ''
    expect(impText).toContain('Import Host -> Sandbox (paths, dry run): branch "work" (sub)')
    expect(impText).toContain('3 files, 2.0 KB (4 unchanged; 1 conflict; 1 secret excluded; 1 skipped; commit c-imp-1)')
    expect(impText).toContain('Conflicts (1): src/conflict.ts')
    expect(impText).toContain('Skipped (1): src/conflict.ts')
    expect(impText).toContain('  ~ src/conflict.ts (conflict)')
    expect(impText).toContain('  + src/new.ts')
    expect(impText).toContain('  - src/old.ts')
    expect(impText).toContain('  … (truncated)')
    expect(impText).toContain('--- a/src/conflict.ts')

    const impLiveMany = imp.presentResult?.({}, okJson({
      dryRun: false,
      branch: 'work',
      fileCount: 15,
      archiveBytes: 512,
      files: Array.from({ length: 14 }, (_, i) => `f${String(i)}.ts`),
    }))
    const impLiveText = impLiveMany?.card === 'generic' && impLiveMany.content?.[0]?.type === 'text' ? impLiveMany.content[0].text : ''
    expect(impLiveText).toContain('  … +3 more')

    const expDry = exp.presentResult?.({}, okJson({
      dryRun: true,
      mode: 'branch',
      branch: 'work',
      targetDir: 'out',
      fileCount: 2,
      counts: { added: 1, modified: 1, deleted: 0 },
      overwriteCount: 1,
      unchangedCount: 3,
      conflictCount: 2,
      conflicts: ['a.ts', 'b.ts'],
      skipped: ['a.ts'],
      localDirty: true,
      files: [
        { path: 'a.ts', status: 'modified', disposition: 'conflict' },
        { path: 'b.ts', status: 'added', disposition: 'added' },
        { path: 'c.ts', status: 'deleted', disposition: 'deleted' },
        { path: '' },
      ],
      patch: '@@ -1 +1 @@',
    }))
    expect(expDry).toMatchObject({ card: 'generic', title: 'Export Sandbox -> Host (work): 2 conflicts' })
    const expDryText = expDry?.card === 'generic' && expDry.content?.[0]?.type === 'text' ? expDry.content[0].text : ''
    expect(expDryText).toContain('Export Sandbox -> Host (branch, dry run): branch "work" -> out')
    expect(expDryText).toContain('2 files (+1 / ~1 / -0) (1 overwritten; 3 unchanged; 2 conflicts; 1 skipped; local git dirty)')
    expect(expDryText).toContain('  ~ a.ts (conflict)')
    expect(expDryText).toContain('  + b.ts')
    expect(expDryText).toContain('  - c.ts')
    expect(expDryText).toContain('@@ -1 +1 @@')

    const expLive = exp.presentResult?.({}, okJson({
      dryRun: false,
      branch: 'work',
      fileCount: 2,
      counts: { added: 0, modified: 1, deleted: 1 },
      applied: ['src/app.ts'],
      deleted: ['src/old.ts'],
    }))
    const expLiveText = expLive?.card === 'generic' && expLive.content?.[0]?.type === 'text' ? expLive.content[0].text : ''
    expect(expLiveText).toContain('  ~ src/app.ts')
    expect(expLiveText).toContain('  - src/old.ts')

    expect(imp.presentResult?.({}, errResult)).toBeUndefined()
    expect(imp.presentResult?.({}, badJson)).toBeUndefined()
    expect(imp.presentResult?.({}, nonText)).toBeUndefined()
    expect(imp.presentResult?.({}, okJson({ branch: 'work' }))).toBeUndefined()
    expect(exp.presentResult?.({}, errResult)).toBeUndefined()
    expect(exp.presentResult?.({}, okJson({}))).toBeUndefined()

    await h.cleanup()
  })
})
