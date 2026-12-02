/**
 * Unit tests for the 6 native LayerFS `branch_*` tools (Main Agent vs Subagent
 * permission isolation) and `SubagentBranchCoordinator` (automatic branch fork,
 * workspace mount, turn-end commit summary, and stale-generation/dispose safety).
 *
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolRegistrationOptions, ToolRunContext } from '@deepseek-ai/dsh-tools'
import { ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import type { SandboxAgentBinding, SandboxPromptState } from '../../src/sandbox/contracts.ts'
import {
  BranchPermissionError,
  SANDBOX_BRANCH_TOOL_NAMES,
  SANDBOX_PROMPT_CONTEXT_NAME,
  SANDBOX_PROMPT_SECTION_NAME,
  SubagentBranchCoordinator,
  registerSandboxBranchTools,
  registerSandboxPromptContributions,
  type SandboxAssembleContextLike,
  type SandboxBranchController,
  type SandboxSystemPromptLike,
  type SubagentBranchBridge,
} from '../../src/sandbox/tools.ts'

function fakeAgent(id: string): Agent {
  return { id: id as SessionId } as Agent
}

function makeBinding(agent: Agent, isMainAgent: boolean, branchName: string): SandboxAgentBinding {
  return {
    sessionId: String(agent.id),
    agent,
    isMainAgent,
    hostRoot: '/host/repo',
    sandboxName: 'main',
    branchName,
    workspaceName: isMainAgent ? 'ws-root' : `ws-${String(agent.id)}`,
    workspaceKey: isMainAgent ? 'main:ws-root' : `main:ws-${String(agent.id)}`,
    workspaceMountPath: '/var/lib/layerfs/ws/1',
  }
}

function makeRunContext(agent?: Agent): ToolRunContext {
  return {
    callId: 'call-1' as ToolRunContext['callId'],
    rootCallId: 'call-1' as ToolRunContext['rootCallId'],
    name: 'test',
    arguments: {},
    ...(agent === undefined ? {} : { agent }),
    signal: new AbortController().signal,
    token: Symbol('tok') as ToolRunContext['token'],
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  }
}

describe('registerSandboxBranchTools', () => {
  it('registers all 6 branch_* tools with Main Agent vs Subagent visibility and permission enforcement', async () => {
    const registered = new Map<string, { def: ToolDefinition, opts?: ToolRegistrationOptions }>()
    const ctx = new Context()
    ctx.provide('tools')
    ctx.set('tools', {
      register(def: ToolDefinition, opts?: ToolRegistrationOptions) {
        registered.set(def.name, { def, ...(opts === undefined ? {} : { opts }) })
        return () => { registered.delete(def.name) }
      },
    } as never)

    const mainAgent = fakeAgent('sess-main')
    const subAgent = fakeAgent('sess-sub-1')
    const unboundAgent = fakeAgent('sess-local')
    const mainBinding = makeBinding(mainAgent, true, 'main')
    const subBinding = makeBinding(subAgent, false, 'subagent/worker-1')

    const controller: SandboxBranchController = {
      resolveAgentBinding: agent => {
        if (agent === mainAgent) return mainBinding
        if (agent === subAgent) return subBinding
        return undefined
      },
      branchList: vi.fn(async (_b, includeCommits) => ({
        branches: [
          { name: 'main', head: 'c1', base: null, isMain: true, workspace: 'main:ws-root', dirty: false },
          { name: 'subagent/worker-1', head: 'c2', base: 'c1', isMain: false, workspace: 'main:ws-sub' },
        ],
        ...(includeCommits
          ? {
            commits: {
              main: [
                { id: 'c1', message: 'init', createdAt: '2026-01-01', via: 'init' },
                { id: 'c0' },
              ],
            },
          }
          : {}),
      })),
      branchDiff: vi.fn(async (_b, from, to, pathFilter) => ({
        from,
        to,
        ...(pathFilter === undefined ? {} : { path: pathFilter }),
        files: [{ path: 'src/a.ts', status: 'modified' }],
        patch: 'diff --git a/src/a.ts',
      })),
      branchCheckout: vi.fn(async (b, branch, create) => ({
        branch,
        previousBranch: b.branchName,
        workspaceKey: b.workspaceKey,
        created: create,
      })),
      branchMerge: vi.fn(async (_b, source, target) => {
        if (source === 'conflict-src') {
          return {
            status: 'conflict' as const,
            message: 'conflict in 2 files',
            files: [
              { path: 'src/shared.ts', line: 10, ours: ['a'], theirs: ['b'], detail: 'content' },
              { path: 'src/minimal.ts' },
            ],
          }
        }
        return { status: 'merged' as const, commitId: 'm1', summary: `merged ${source} into ${target}`, branch: 'merged-1' }
      }),
      branchRewind: vi.fn(async (_b, branch, toCommit) => ({ branch, commitId: toCommit })),
      branchPublish: vi.fn(async (_b, branch, expectedBase) => {
        if (expectedBase === 'stale') {
          return { status: 'head_moved' as const, message: 'main moved' }
        }
        return { status: 'published' as const, layer: 'layer-2', commitId: `pub-${branch}` }
      }),
    }

    const dispose = registerSandboxBranchTools(ctx, controller)
    expect([...registered.keys()]).toEqual([...SANDBOX_BRANCH_TOOL_NAMES])

    // Activation condition checks (`when`)
    const modelSelection = { provider: 'test', model: 'm' }
    const signal = new AbortController().signal
    const visibleFor = (agent: Agent): string[] => [...registered.entries()]
      .filter(([, entry]) => entry.opts?.when?.({ agent, modelSelection, signal }) === true)
      .map(([name]) => name)

    expect(visibleFor(unboundAgent)).toEqual([])
    expect(visibleFor(subAgent)).toEqual(['branch_list', 'branch_diff', 'branch_rewind'])
    expect(visibleFor(mainAgent)).toEqual([...SANDBOX_BRANCH_TOOL_NAMES])

    // Main Agent executes all 6 tools and renders single-line compact JSON
    const listTool = registered.get('branch_list')!.def
    expect(listTool.isConcurrencySafe?.({})).toBe(true)
    const listOut = await listTool.execute({ includeCommits: true }, makeRunContext(mainAgent))
    expect(listOut).toMatchObject({ currentBranch: 'main', mainHead: 'c1' })
    const renderedText = (block: unknown): string => String((block as { readonly text?: string }).text ?? '')
    const listRendered = listTool.output.render({}, listOut as never)[0]!
    expect(listRendered.type).toBe('text')
    expect(renderedText(listRendered)).not.toContain('\n')

    const listSimple = await listTool.execute({}, makeRunContext(subAgent))
    expect(listSimple).toMatchObject({ currentBranch: 'subagent/worker-1', mainHead: 'c1' })
    vi.mocked(controller.branchList).mockResolvedValueOnce({ branches: [] })
    expect(await listTool.execute({}, makeRunContext(mainAgent))).toMatchObject({ mainHead: null })
    vi.mocked(controller.branchList).mockResolvedValueOnce({
      branches: [
        { name: 'main', head: 'layer-explicit', base: null, isMain: true, workspace: null },
        { name: 'host-base', head: 'hb-1', base: 'layer-explicit', isMain: false, workspace: null },
        { name: 'work', head: 'w1', base: 'm0', isMain: false, workspace: 'main:ws-root' },
        { name: 'subagent-alpha', head: 'layer-explicit', base: 'layer-explicit', isMain: false, workspace: 'main:ws-a' },
      ],
      mainHead: 'layer-explicit',
    } as never)
    expect(await listTool.execute({}, makeRunContext(mainAgent))).toMatchObject({
      mainHead: 'layer-explicit',
      branches: [
        { name: 'main', isCurrent: true, role: 'published', aheadOfMain: false, divergedFromBase: false },
        { name: 'host-base', isCurrent: false, role: 'baseline', aheadOfMain: false, divergedFromBase: true },
        { name: 'work', isCurrent: false, role: 'working', aheadOfMain: true, divergedFromBase: true },
        { name: 'subagent-alpha', isCurrent: false, role: 'subagent', aheadOfMain: false, divergedFromBase: false },
      ],
    })

    const diffTool = registered.get('branch_diff')!.def
    expect(diffTool.isConcurrencySafe?.({ from: 'main', to: 'subagent/worker-1' })).toBe(true)
    const diffOut = await diffTool.execute({ from: 'main', to: 'subagent/worker-1', path: 'src/a.ts' }, makeRunContext(subAgent))
    expect(diffOut).toEqual({
      from: 'main',
      to: 'subagent/worker-1',
      path: 'src/a.ts',
      fileCount: 1,
      counts: { added: 0, modified: 1, deleted: 0 },
      files: [{ path: 'src/a.ts', status: 'modified' }],
      patch: 'diff --git a/src/a.ts',
    })
    const diffNoPath = await diffTool.execute({ from: 'main', to: 'subagent/worker-1' }, makeRunContext(subAgent))
    expect(diffNoPath).toMatchObject({
      from: 'main',
      to: 'subagent/worker-1',
      fileCount: 1,
      counts: { added: 0, modified: 1, deleted: 0 },
    })
    expect(renderedText(diffTool.output.render({}, diffOut as never)[0])).not.toContain('\n')

    // branch_diff filters DEFAULT_EXPORT_EXCLUDES + strips ignored patch blocks by default, honors includeIgnored: true, and caps oversized diffs
    const mixedFiles = [
      { path: 'src/lib.rs', status: 'added' },
      { path: 'src/old.rs', status: 'deleted' },
      { path: 'target/debug/deps/lib.d', status: 'added' },
      { path: '/node_modules/pkg/index.js', status: 'modified' },
    ]
    const mixedPatch = [
      '--- /dev/null',
      '+++ b/src/lib.rs',
      '@@ -0,0 +1,1 @@',
      '+pub fn ok() {}',
      '--- /dev/null',
      '+++ b/target/debug/deps/lib.d',
      '@@ -0,0 +1,1 @@',
      '+artifact',
    ].join('\n')
    vi.mocked(controller.branchDiff).mockResolvedValueOnce({
      from: 'main',
      to: 'work',
      files: mixedFiles,
      patch: mixedPatch,
    })
    const filteredDiff = await diffTool.execute({ from: 'main', to: 'work' }, makeRunContext(mainAgent))
    expect(filteredDiff).toEqual({
      from: 'main',
      to: 'work',
      fileCount: 2,
      counts: { added: 1, modified: 0, deleted: 1 },
      ignoredCount: 2,
      files: [
        { path: 'src/lib.rs', status: 'added' },
        { path: 'src/old.rs', status: 'deleted' },
      ],
      patch: '--- /dev/null\n+++ b/src/lib.rs\n@@ -0,0 +1,1 @@\n+pub fn ok() {}',
    })

    // Only ignored changes -> emits ignoredCount + hint
    vi.mocked(controller.branchDiff).mockResolvedValueOnce({
      from: 'main',
      to: 'work',
      files: [{ path: 'target/debug/bin', status: 'added' }],
      patch: '',
    })
    expect(await diffTool.execute({ from: 'main', to: 'work' }, makeRunContext(mainAgent))).toMatchObject({
      fileCount: 0,
      ignoredCount: 1,
      hint: expect.stringContaining('includeIgnored: true'),
    })

    // includeIgnored: true passes options to controller and keeps build/VCS paths
    vi.mocked(controller.branchDiff).mockResolvedValueOnce({
      from: 'main',
      to: 'work',
      files: mixedFiles,
      patch: mixedPatch,
    })
    const unfilteredDiff = await diffTool.execute(
      { from: 'main', to: 'work', includeIgnored: true },
      makeRunContext(mainAgent),
    )
    expect(controller.branchDiff).toHaveBeenLastCalledWith(
      mainBinding,
      'main',
      'work',
      undefined,
      expect.any(AbortSignal),
      { includeIgnored: true },
    )
    expect(unfilteredDiff).toMatchObject({ fileCount: 4 })

    // Oversized file list (>60) and patch (>8000 chars) are bounded cleanly
    vi.mocked(controller.branchDiff).mockResolvedValueOnce({
      from: 'main',
      to: 'work',
      files: Array.from({ length: 65 }, (_, i) => ({ path: `src/f-${String(i)}.ts`, status: 'modified' })),
      patch: 'x'.repeat(8500),
    })
    const boundedDiff = await diffTool.execute({ from: 'main', to: 'work' }, makeRunContext(mainAgent)) as Record<string, unknown>
    expect(boundedDiff.fileCount).toBe(65)
    expect((boundedDiff.files as unknown[]).length).toBe(60)
    expect(boundedDiff.truncated).toBe(true)
    expect(String(boundedDiff.patch)).toContain('[diff truncated; pass "path" filter to inspect specific files]')
    expect(String(boundedDiff.hint)).toContain('Pass "path"')

    const checkoutTool = registered.get('branch_checkout')!.def
    const checkoutOut = await checkoutTool.execute({ branch: 'feat-x', create: true }, makeRunContext(mainAgent))
    expect(checkoutOut).toEqual({ branch: 'feat-x', previousBranch: 'main', workspaceKey: 'main:ws-root', created: true })
    vi.mocked(controller.branchCheckout).mockResolvedValueOnce({
      branch: 'feat-y',
      previousBranch: 'feat-x',
      workspaceKey: 'main:ws-root',
      created: true,
      head: 'c-feat-y',
      mainHead: 'c1',
    })
    expect(await checkoutTool.execute({ branch: 'feat-y', create: true }, makeRunContext(mainAgent))).toEqual({
      branch: 'feat-y',
      previousBranch: 'feat-x',
      workspaceKey: 'main:ws-root',
      created: true,
      head: 'c-feat-y',
      mainHead: 'c1',
    })
    expect(renderedText(checkoutTool.output.render({}, checkoutOut as never)[0])).not.toContain('\n')

    const mergeTool = registered.get('branch_merge')!.def
    const mergeOk = await mergeTool.execute({ source: 'subagent/worker-1', target: 'main' }, makeRunContext(mainAgent))
    expect(mergeOk).toMatchObject({ status: 'merged', commitId: 'm1', head: 'm1', branch: 'merged-1' })
    vi.mocked(controller.branchMerge).mockResolvedValueOnce({
      status: 'merged',
      commitId: 'm2',
      summary: 'merged with mainHead',
      mainHead: 'layer-1',
      checkedOut: false,
      currentBranch: 'work',
    })
    expect(await mergeTool.execute({ source: 'subagent/worker-1', target: 'work', into: 'work' }, makeRunContext(mainAgent))).toEqual({
      status: 'merged',
      commitId: 'm2',
      head: 'm2',
      mainHead: 'layer-1',
      checkedOut: false,
      currentBranch: 'work',
      summary: 'merged with mainHead',
    })
    vi.mocked(controller.branchMerge).mockResolvedValueOnce({
      status: 'merged',
      commitId: 'm3',
      summary: 'auto-checked-out merge',
      branch: 'merge-sub-work-1',
      mainHead: 'layer-1',
      checkedOut: true,
      currentBranch: 'merge-sub-work-1',
    })
    expect(await mergeTool.execute({ source: 'subagent/worker-2' }, makeRunContext(mainAgent))).toEqual({
      status: 'merged',
      commitId: 'm3',
      head: 'm3',
      branch: 'merge-sub-work-1',
      mainHead: 'layer-1',
      checkedOut: true,
      currentBranch: 'merge-sub-work-1',
      summary: 'auto-checked-out merge',
    })
    expect(controller.branchMerge).toHaveBeenLastCalledWith(
      expect.objectContaining({ branchName: 'main' }),
      'subagent/worker-2',
      'main',
      undefined,
      expect.any(AbortSignal),
    )
    const mergeConflict = await mergeTool.execute({ source: 'conflict-src', target: 'main' }, makeRunContext(mainAgent))
    expect(mergeConflict).toMatchObject({
      status: 'conflict',
      sourceBranch: 'conflict-src',
      targetBranch: 'main',
      currentBranch: 'main',
      resolutionHint: expect.stringContaining('Active workspace remains on "main"'),
      files: [
        { path: 'src/shared.ts', line: 10, ours: ['a'], theirs: ['b'], detail: 'content' },
        { path: 'src/minimal.ts' },
      ],
    })
    expect((mergeConflict as Record<string, unknown>)['patch']).toBeUndefined()
    expect(renderedText(mergeTool.output.render({}, mergeConflict as never)[0])).not.toContain('\n')

    // Enriched conflict with oversized inline patch (>8000 chars) + explicit mainHead & resolutionHint
    vi.mocked(controller.branchMerge).mockResolvedValueOnce({
      status: 'conflict',
      message: 'conflict with inline patch',
      sourceBranch: 'subagent-a',
      targetBranch: 'work',
      currentBranch: 'work',
      mainHead: 'layer-9',
      files: [{ path: 'src/big.ts' }],
      patch: 'p'.repeat(8500),
      resolutionHint: 'Custom conflict hint',
    })
    const enrichedConflict = await mergeTool.execute({ source: 'subagent-a', target: 'work' }, makeRunContext(mainAgent)) as Record<string, unknown>
    expect(enrichedConflict).toMatchObject({
      status: 'conflict',
      sourceBranch: 'subagent-a',
      targetBranch: 'work',
      currentBranch: 'work',
      mainHead: 'layer-9',
      resolutionHint: 'Custom conflict hint',
    })
    expect(String(enrichedConflict['patch'])).toContain('[conflict diff truncated; call branch_diff with "path" to inspect full file]')

    // Enriched conflict with short inline patch and empty-patch omission
    vi.mocked(controller.branchMerge).mockResolvedValueOnce({
      status: 'conflict',
      message: 'short patch conflict',
      files: [{ path: 'src/short.ts' }],
      patch: '--- a/src/short.ts\n+++ b/src/short.ts\n@@ -1 +1 @@\n-old\n+new',
    })
    expect(await mergeTool.execute({ source: 'subagent-b', target: 'work' }, makeRunContext(mainAgent))).toMatchObject({
      status: 'conflict',
      patch: '--- a/src/short.ts\n+++ b/src/short.ts\n@@ -1 +1 @@\n-old\n+new',
    })
    vi.mocked(controller.branchMerge).mockResolvedValueOnce({
      status: 'conflict',
      message: 'empty patch conflict',
      files: [{ path: 'src/empty.ts' }],
      patch: '',
    })
    const emptyPatchConflict = await mergeTool.execute({ source: 'subagent-c', target: 'work' }, makeRunContext(mainAgent)) as Record<string, unknown>
    expect(emptyPatchConflict['patch']).toBeUndefined()

    const rewindTool = registered.get('branch_rewind')!.def
    expect(await rewindTool.execute({ branch: ' work ', toCommit: 'c0' }, makeRunContext(mainAgent))).toEqual({
      branch: 'work',
      commitId: 'c0',
      head: 'c0',
    })
    vi.mocked(controller.branchRewind).mockResolvedValueOnce({ branch: 'work', commitId: 'c0', mainHead: 'layer-1' } as never)
    expect(await rewindTool.execute({ branch: 'work', toCommit: 'c0' }, makeRunContext(mainAgent))).toEqual({
      branch: 'work',
      commitId: 'c0',
      head: 'c0',
      mainHead: 'layer-1',
    })
    // Subagent CAN rewind its own branch
    const subRewind = await rewindTool.execute({ branch: 'subagent/worker-1', toCommit: 'c1' }, makeRunContext(subAgent))
    expect(subRewind).toEqual({ branch: 'subagent/worker-1', commitId: 'c1', head: 'c1' })
    expect(renderedText(rewindTool.output.render({}, subRewind as never)[0])).not.toContain('\n')

    const publishTool = registered.get('branch_publish')!.def
    expect(checkoutTool.description).toContain('host-base')
    expect(mergeTool.description).toContain('host-base')
    expect(rewindTool.description).toContain('host-base')
    expect(publishTool.description).toContain('host-base')
    expect(publishTool.parameters).toMatchObject({
      properties: {
        expectedBase: {
          description: 'Expected current published main layer id (from mainHead) for optimistic locking.',
        },
        expectedHead: {
          description: 'Expected source branch head commit id (from head) for optimistic locking.',
        },
      },
    })
    const pubOk = await publishTool.execute({ branch: 'feat-x', expectedBase: 'c1', expectedHead: 'c1' }, makeRunContext(mainAgent))
    expect(pubOk).toEqual({
      status: 'published',
      branch: 'feat-x',
      layer: 'layer-2',
      commitId: 'pub-feat-x',
      head: 'pub-feat-x',
      mainHead: 'layer-2',
    })
    vi.mocked(controller.branchPublish).mockResolvedValueOnce({
      status: 'published',
      layer: 'layer-3',
      commitId: 'pub-explicit',
      mainHead: 'layer-explicit',
    })
    expect(await publishTool.execute({ branch: 'feat-x' }, makeRunContext(mainAgent))).toMatchObject({
      mainHead: 'layer-explicit',
    })
    const pubMoved = await publishTool.execute({ branch: 'feat-x', expectedBase: 'stale' }, makeRunContext(mainAgent))
    expect(pubMoved).toEqual({ status: 'head_moved', branch: 'feat-x', message: 'main moved' })
    vi.mocked(controller.branchPublish).mockResolvedValueOnce({
      status: 'head_moved',
      message: 'main moved with cursors',
      head: 'c-cur',
      mainHead: 'layer-new',
    } as never)
    expect(await publishTool.execute({ branch: 'feat-x', expectedBase: 'stale' }, makeRunContext(mainAgent))).toEqual({
      status: 'head_moved',
      branch: 'feat-x',
      message: 'main moved with cursors',
      head: 'c-cur',
      mainHead: 'layer-new',
    })
    expect(renderedText(publishTool.output.render({}, pubMoved as never)[0])).not.toContain('\n')

    // Immutable branch protection (main & host-base, including whitespace padding)
    for (const protectedBranch of ['main', ' main ', 'host-base', ' host-base ']) {
      await expect(checkoutTool.execute({ branch: protectedBranch }, makeRunContext(mainAgent))).rejects.toBeInstanceOf(BranchPermissionError)
      await expect(mergeTool.execute({ source: 'feat-x', target: 'work', into: protectedBranch }, makeRunContext(mainAgent))).rejects.toBeInstanceOf(BranchPermissionError)
      await expect(rewindTool.execute({ branch: protectedBranch, toCommit: 'c0' }, makeRunContext(mainAgent))).rejects.toBeInstanceOf(BranchPermissionError)
      await expect(publishTool.execute({ branch: protectedBranch }, makeRunContext(mainAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    }
    // Blank into string is treated as omitted (auto-generated merge branch)
    await expect(mergeTool.execute({ source: 'feat-x', target: 'main', into: '   ' }, makeRunContext(mainAgent)))
      .resolves.toMatchObject({ status: 'merged' })

    // Defense-in-depth permission and context errors
    await expect(listTool.execute({}, makeRunContext(undefined))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(listTool.execute({}, makeRunContext(unboundAgent))).rejects.toBeInstanceOf(ToolContextUnavailableError)
    await expect(checkoutTool.execute({ branch: 'x' }, makeRunContext(subAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(mergeTool.execute({ source: 'a', target: 'main' }, makeRunContext(subAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(publishTool.execute({ branch: 'subagent/worker-1' }, makeRunContext(subAgent))).rejects.toBeInstanceOf(BranchPermissionError)
    await expect(rewindTool.execute({ branch: 'main', toCommit: 'c0' }, makeRunContext(subAgent))).rejects.toBeInstanceOf(BranchPermissionError)

    // Dispose unregisters all 6 tools idempotently
    dispose()
    expect(registered.size).toBe(0)
    dispose()
    expect(registered.size).toBe(0)
  })

  it('registers role-aware CoW systemPrompt section and dynamic context with KV-cache-stable prefixes and clean disposal', () => {
    const sections = new Map<string, { order: number, interpolate?: boolean, text: string | ((c: SandboxAssembleContextLike) => string) }>()
    const contexts = new Map<string, { order: number, interpolate?: boolean, required?: boolean, text: string | ((c: SandboxAssembleContextLike) => string) }>()

    const systemPrompt: SandboxSystemPromptLike = {
      section(entry) {
        sections.set(entry.name, entry)
        return () => { sections.delete(entry.name) }
      },
      context(entry) {
        contexts.set(entry.name, entry)
        return () => { contexts.delete(entry.name) }
      },
      getSectionOrder: name => (name === 'TOOL_SUBAGENT' ? 2800 : 0),
      getContextOrder: name => (name === 'SUBAGENT_DELEGATION' ? 120 : 0),
    }

    const ctx = new Context()
    ctx.provide('systemPrompt')
    ctx.set('systemPrompt', systemPrompt as never)

    const mainAgent = fakeAgent('sess-main')
    const subAgent = fakeAgent('sess-sub-1')
    const unboundAgent = fakeAgent('sess-unbound')

    let mainState: SandboxPromptState = {
      binding: makeBinding(mainAgent, true, 'work'),
      currentBranch: 'work',
      publishedLayer: null,
      activeSubagentBranches: [],
      mainMutationCount: 0,
      spawnedSubagentCount: 0,
    }
    const subState: SandboxPromptState = {
      binding: makeBinding(subAgent, false, 'subagent-worker-1'),
      currentBranch: 'work',
      publishedLayer: 'layer-1',
      activeSubagentBranches: ['subagent-worker-1'],
      mainMutationCount: 1,
      spawnedSubagentCount: 1,
    }

    const baseController: SandboxBranchController = {
      resolveAgentBinding: () => undefined,
      branchList: vi.fn(),
      branchDiff: vi.fn(),
      branchCheckout: vi.fn(),
      branchMerge: vi.fn(),
      branchRewind: vi.fn(),
      branchPublish: vi.fn(),
    }

    // Controller without resolvePromptState returns empty strings safely
    const disposeNoResolver = registerSandboxPromptContributions(ctx, baseController)
    const evalEntry = (map: Map<string, { text: string | ((c: SandboxAssembleContextLike) => string) }>, key: string, c: SandboxAssembleContextLike): string => {
      const fn = map.get(key)!.text
      return typeof fn === 'function' ? fn(c) : fn
    }
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })).toBe('')
    expect(evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })).toBe('')
    disposeNoResolver()
    expect(sections.size).toBe(0)
    expect(contexts.size).toBe(0)

    const controller: SandboxBranchController = {
      ...baseController,
      resolvePromptState: agent => {
        if (agent === mainAgent) return mainState
        if (agent === subAgent) return subState
        return undefined
      },
    }

    const dispose = registerSandboxPromptContributions(ctx, controller)
    expect(sections.get(SANDBOX_PROMPT_SECTION_NAME)).toMatchObject({ order: 2810, interpolate: false })
    expect(contexts.get(SANDBOX_PROMPT_CONTEXT_NAME)).toMatchObject({ order: 125, interpolate: false, required: true })

    // Missing or unbound agent -> empty
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, {})).toBe('')
    expect(evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, {})).toBe('')
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: unboundAgent })).toBe('')
    expect(evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: unboundAgent })).toBe('')

    // Main Agent pre-edit state: static section + dynamic context with pre-edit topology gate
    const mainSectionBefore = evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })
    expect(mainSectionBefore).toContain('supersedes any generic shared-directory overwrite or disjoint-scope warnings above')
    expect(mainSectionBefore).toContain('Parallel CoW subagents')
    expect(mainSectionBefore).toContain('branch_publish')

    const mainCtxPreEdit = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(mainCtxPreEdit).toContain('currentBranch="work", publishedMainLayer=none, activeSubagentBranches=[none]')
    expect(mainCtxPreEdit).toContain('Pre-edit topology check:')

    // Main Agent after spawning subagents & switching branches: section stays 100% identical (KV-cache preserved!), context drops pre-edit gate
    mainState = {
      ...mainState,
      binding: makeBinding(mainAgent, true, 'merge-1'),
      currentBranch: 'merge-1',
      publishedLayer: 'layer-2',
      activeSubagentBranches: ['subagent-a', 'subagent-b'],
      spawnedSubagentCount: 2,
    }
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })).toBe(mainSectionBefore)
    const mainCtxActive = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(mainCtxActive).toBe(
      'LayerFS sandbox state: currentBranch="merge-1", publishedMainLayer=layer-2, activeSubagentBranches=[subagent-a, subagent-b].',
    )

    // Main Agent committing to direct single-branch implementation (mainMutationCount >= 3, 0 subagents) also drops pre-edit gate
    mainState = {
      ...mainState,
      activeSubagentBranches: [],
      spawnedSubagentCount: 0,
      mainMutationCount: 3,
    }
    expect(evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })).not.toContain('Pre-edit topology check:')

    // Agent Teams Lead mode (`teamEnabled: true`): overrides shared-filesystem TEAM_POLICY and guides parallel CoW + branch_merge
    mainState = {
      ...mainState,
      mainMutationCount: 0,
      spawnedSubagentCount: 0,
      teamEnabled: true,
    }
    const teamSection = evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })
    expect(teamSection).toContain('Mayfly Cloud LayerFS CoW Agent Teams override')
    expect(teamSection).toContain('Overlapping write scopes ARE safe')
    expect(teamSection).toContain('NEVER spawn wait-only QA teammates')
    const teamCtxPreSpawn = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(teamCtxPreSpawn).toContain('Agent Teams CoW workflow (0 teammates spawned yet):')
    expect(teamCtxPreSpawn).toContain('launch ALL `subagent` calls together in ONE response')

    mainState = {
      ...mainState,
      activeSubagentBranches: ['subagent-feat-1', 'subagent-feat-2'],
      spawnedSubagentCount: 2,
      teamEnabled: true,
    }
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })).toBe(teamSection)
    const teamCtxPostSpawn = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(teamCtxPostSpawn).toContain('Agent Teams CoW integration reminder:')
    expect(teamCtxPostSpawn).toContain('branch_merge')

    // Swarm Coordinator mode (`swarm.enabled: true, role: 'coordinator'`)
    mainState = {
      ...mainState,
      activeSubagentBranches: [],
      spawnedSubagentCount: 0,
      teamEnabled: false,
      swarm: {
        enabled: true,
        role: 'coordinator',
        memberName: 'coordinator',
        workspace: 'inherit',
        title: 'Bench Swarm',
        headSeq: 0,
        workerCount: 0,
      },
    }
    const swarmCoordSection = evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: mainAgent })
    expect(swarmCoordSection).toContain('Mayfly Cloud LayerFS CoW Swarm Mode')
    expect(swarmCoordSection).toContain('shared message board')
    const swarmCoordPre = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(swarmCoordPre).toContain('Swarm CoW workflow (0 workers spawned yet):')
    expect(swarmCoordPre).toContain('title="Bench Swarm"')

    mainState = {
      ...mainState,
      activeSubagentBranches: ['subagent-solver-1'],
      swarm: {
        enabled: true,
        role: 'coordinator',
        memberName: 'coordinator',
        workspace: 'inherit',
        title: null,
        headSeq: 4,
        workerCount: 2,
      },
    }
    const swarmCoordPost = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: mainAgent })
    expect(swarmCoordPost).toContain('Swarm CoW integration reminder:')
    expect(swarmCoordPost).toContain('boardHeadSeq=4')

    // Swarm Worker (`share` vs `inherit`)
    let subSwarmState: SandboxPromptState | undefined = {
      ...subState,
      swarm: {
        enabled: true,
        role: 'worker',
        memberName: 'solver-1',
        workspace: 'share',
        title: null,
        headSeq: 3,
        workerCount: 1,
      },
    }
    const origResolve = controller.resolvePromptState!
    controller.resolvePromptState = a => (a === subAgent && subSwarmState !== undefined ? subSwarmState : origResolve(a))
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: subAgent })).toContain('you are `@solver-1`')
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: subAgent })).toContain('isolated CoW branch "subagent-worker-1"')
    expect(evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: subAgent })).toContain('member="@solver-1", workspace="share"')

    subSwarmState = {
      ...subSwarmState,
      swarm: { ...subSwarmState.swarm!, workspace: 'inherit' },
    }
    expect(evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: subAgent })).toContain('Workspace mode "inherit"')
    subSwarmState = undefined

    // Child Subagent gets focused CoW worker contract (zero artificial timeout + branch summary prefix + anti-deadlock rules)
    const subSection = evalEntry(sections, SANDBOX_PROMPT_SECTION_NAME, { agent: subAgent })
    expect(subSection).toContain('Mayfly Cloud CoW subagent worker contract (branch "subagent-worker-1")')
    expect(subSection).toContain('LayerFS branch: "subagent-worker-1"')
    expect(subSection).toContain('Never block on sibling branches')
    expect(subSection).toContain('job_output({ wait: true, timeout_ms })')
    expect(subSection).toContain('delete any temporary debug, scratch, or reproduction files')
    const subCtx = evalEntry(contexts, SANDBOX_PROMPT_CONTEXT_NAME, { agent: subAgent })
    expect(subCtx).toContain('LayerFS worker context: isolated CoW branch "subagent-worker-1"')
    expect(subCtx).toContain('never wait/sleep for other teammates')

    dispose()
    expect(sections.size).toBe(0)
    expect(contexts.size).toBe(0)
    dispose()
    expect(sections.size).toBe(0)
  })
})

describe('SubagentBranchCoordinator', () => {
  it('automatically forks + mounts on spawn and commits + summarizes on turn end', async () => {
    const bindings = new Map<string, SandboxAgentBinding>()
    const callOrder: string[] = []
    const bridge: SubagentBranchBridge = {
      branchFork: vi.fn(async name => {
        callOrder.push(`fork:${name}`)
        return { name, head: 'c1', base: 'c1', isMain: false, workspace: null }
      }),
      workspaceMount: vi.fn(async (branch, workspaceName) => {
        callOrder.push(`mount:${branch}`)
        return {
          workspaceKey: `main:${workspaceName}`,
          sandboxName: 'main',
          workspaceName,
          branch,
          mountPath: `/var/lib/layerfs/ws/${workspaceName}`,
        }
      }),
      workspaceCommit: vi.fn(async (wsKey, message) => {
        callOrder.push(`commit:${wsKey}:${String(message)}`)
        return { id: 'c2', message: 'subagent commit' }
      }),
      workspaceUnmount: vi.fn(async () => undefined),
      branchDiff: vi.fn(async (from, to) => ({
        from,
        to,
        files: [{ path: 'src/feature.ts', status: 'added' }],
        patch: '+export const ok = true',
      })),
    }

    const coordinator = new SubagentBranchCoordinator({
      bridge,
      registerBinding: b => { bindings.set(b.sessionId, b) },
      unregisterBinding: id => { bindings.delete(id) },
    })

    const mainAgent = fakeAgent('main-1')
    const childAgent = fakeAgent('Child_01')
    const parentBinding = makeBinding(mainAgent, true, 'main')

    const childBinding = await coordinator.onSubagentSpawn({
      parentBinding,
      childAgent,
      childLabel: 'UI Worker!',
    })
    expect(callOrder.slice(0, 3)).toEqual([
      'commit:main:ws-root:mayfly: pre-subagent checkpoint (ui-worker-child-01)',
      'fork:subagent-ui-worker-child-01',
      'mount:subagent-ui-worker-child-01',
    ])
    expect(childBinding.isMainAgent).toBe(false)
    expect(childBinding.branchName).toBe('subagent-ui-worker-child-01')
    expect(childBinding.workspaceKey).toBe('main:ws-sub-child-01')
    expect(coordinator.getBinding('Child_01')).toEqual(childBinding)
    expect(coordinator.listBindings()).toHaveLength(1)
    expect(bindings.has('Child_01')).toBe(true)

    const summary = await coordinator.onSubagentTurnEnd('Child_01')
    expect(summary).not.toBeNull()
    expect(summary?.commit?.id).toBe('c2')
    expect(summary?.changedFiles).toEqual([{ path: 'src/feature.ts', status: 'added' }])
    expect(summary?.summaryText).toContain('subagent-ui-worker-child-01')
    expect(summary?.summaryText).toContain('added: src/feature.ts')

    // Turn end with no diff, null commit, and unmount with signal
    vi.mocked(bridge.workspaceCommit).mockResolvedValueOnce(null)
    const turnSignal = new AbortController().signal
    const summary2 = await coordinator.onSubagentTurnEnd('Child_01', { includeDiff: false, unmount: true, signal: turnSignal })
    expect(summary2?.commit).toBeNull()
    expect(summary2?.summaryText).toContain('no new commit')
    expect(summary2?.summaryText).toContain('no changed files')
    expect(bridge.workspaceUnmount).toHaveBeenCalledWith('main:ws-sub-child-01', turnSignal)
    expect(bindings.has('Child_01')).toBe(false)

    // Deduplicated slug when childLabel matches shortId + tolerates benign pre-fork workspaceCommit error
    vi.mocked(bridge.workspaceCommit).mockRejectedValueOnce(new Error('nothing to commit'))
    const uuidChild = fakeAgent('629f7a40-2345-6789-abcd')
    const dedupBinding = await coordinator.onSubagentSpawn({
      parentBinding,
      childAgent: uuidChild,
      childLabel: '629f7a40-234',
    })
    expect(dedupBinding.branchName).toBe('subagent-629f7a40-234')
    expect(dedupBinding.workspaceKey).toBe('main:ws-sub-629f7a40-234')
    await coordinator.releaseSubagent('629f7a40-2345-6789-abcd')

    // Rethrows pre-fork workspaceCommit error when signal is aborted
    const abortCtrl = new AbortController()
    vi.mocked(bridge.workspaceCommit).mockImplementationOnce(async () => {
      abortCtrl.abort(new Error('spawn aborted'))
      throw new Error('aborted during pre-subagent commit')
    })
    await expect(coordinator.onSubagentSpawn({
      parentBinding,
      childAgent: fakeAgent('Child_Aborted'),
      signal: abortCtrl.signal,
    })).rejects.toThrow('aborted during pre-subagent commit')

    // Spawn without childLabel and release without unmount
    const child2 = fakeAgent('Child_02')
    const noLabelBinding = await coordinator.onSubagentSpawn({ parentBinding, childAgent: child2 })
    expect(noLabelBinding.branchName).toBe('subagent-child-02')
    // Re-entrant spawn while active refreshes binding without re-forking
    const forksBeforeRefresh = vi.mocked(bridge.branchFork).mock.calls.length
    const refreshedBinding = await coordinator.onSubagentSpawn({ parentBinding, childAgent: child2 })
    expect(refreshedBinding.branchName).toBe('subagent-child-02')
    expect(vi.mocked(bridge.branchFork).mock.calls.length).toBe(forksBeforeRefresh)
    // Releasing with unmount BEFORE turn-end performs final safety commit (tolerating commit errors) then unmounts
    vi.mocked(bridge.workspaceCommit).mockRejectedValueOnce(new Error('transient commit err'))
    const commitsBeforeFinal = vi.mocked(bridge.workspaceCommit).mock.calls.length
    await coordinator.releaseSubagent('Child_02', { unmount: true })
    expect(vi.mocked(bridge.workspaceCommit).mock.calls.length).toBe(commitsBeforeFinal + 1)
    expect(bindings.has('Child_02')).toBe(false)
    // Continuable subagent waking for Turn 2 remounts its existing branch without calling branchFork again!
    const remountedBinding = await coordinator.onSubagentSpawn({ parentBinding, childAgent: child2 })
    expect(remountedBinding.branchName).toBe('subagent-child-02')
    expect(vi.mocked(bridge.branchFork).mock.calls.length).toBe(forksBeforeRefresh)
    await coordinator.releaseSubagent('Child_02')

    // Tolerates AlreadyExists on branchFork and rethrows non-AlreadyExists / non-Error fork failures
    const existsErr = Object.assign(new Error('branch already exists'), { code: 'AlreadyExists' })
    vi.mocked(bridge.branchFork).mockRejectedValueOnce(existsErr)
    const resumedChild = await coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('Child_Resume') })
    expect(resumedChild.branchName).toBe('subagent-child-resume')
    await coordinator.releaseSubagent('Child_Resume')

    vi.mocked(bridge.branchFork).mockRejectedValueOnce(new Error('disk full'))
    await expect(coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('Child_DiskFull') })).rejects.toThrow('disk full')
    vi.mocked(bridge.branchFork).mockRejectedValueOnce('raw-fork-err')
    await expect(coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('Child_RawErr') })).rejects.toBe('raw-fork-err')

    // Unknown child returns null / no-ops safely
    expect(await coordinator.onSubagentTurnEnd('unknown')).toBeNull()
    await coordinator.releaseSubagent('unknown', { unmount: true })
  })

  it('prevents stale-generation registration and cleans up mounted workspaces on dispose', async () => {
    const bindings = new Map<string, SandboxAgentBinding>()
    const commitGate = Promise.withResolvers<void>()
    const forkGate = Promise.withResolvers<void>()
    const mountGate = Promise.withResolvers<void>()

    const bridge: SubagentBranchBridge = {
      branchFork: vi.fn(async name => {
        if (name.includes('fork-race')) await forkGate.promise
        return { name, head: 'c1', base: 'c1', isMain: false, workspace: null }
      }),
      workspaceMount: vi.fn(async (branch, workspaceName) => {
        if (branch.includes('mount-race')) await mountGate.promise
        return {
          workspaceKey: `main:${workspaceName}`,
          sandboxName: 'main',
          workspaceName,
          branch,
          mountPath: `/ws/${workspaceName}`,
        }
      }),
      workspaceCommit: vi.fn(async (_ws, message) => {
        if (message?.includes('commit-race')) await commitGate.promise
        return null
      }),
      workspaceUnmount: vi.fn(async () => undefined),
      branchDiff: vi.fn(async (from, to) => ({ from, to, files: [], patch: '' })),
    }

    const coordinator = new SubagentBranchCoordinator({
      bridge,
      registerBinding: b => { bindings.set(b.sessionId, b) },
      unregisterBinding: id => { bindings.delete(id) },
    })

    const parentBinding = makeBinding(fakeAgent('main'), true, 'main')

    // Active child tracked before dispose
    await coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('!!!') })
    expect(coordinator.listBindings()).toHaveLength(1)

    // Start three spawns that will become stale when dispose() fires mid-flight
    const pendingCommit = coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('commit-race') })
    const pendingFork = coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('fork-race') })
    const pendingMount = coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('mount-race') })
    // Yield microtasks so pendingMount reaches workspaceMount
    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve()
    }

    await coordinator.dispose({ unmount: true })
    await coordinator.dispose({ unmount: true }) // idempotent

    commitGate.resolve()
    forkGate.resolve()
    mountGate.resolve()

    await expect(pendingCommit).rejects.toThrow(/cancelled/u)
    await expect(pendingFork).rejects.toThrow(/cancelled/u)
    await expect(pendingMount).rejects.toThrow(/cancelled/u)

    expect(bindings.size).toBe(0)
    expect(bridge.workspaceUnmount).toHaveBeenCalledWith('main:ws-sub-mount-race')
    await expect(coordinator.onSubagentSpawn({ parentBinding, childAgent: fakeAgent('after') })).rejects.toThrow(/disposed/u)
    expect(await coordinator.onSubagentTurnEnd('any')).toBeNull()
  })
})

describe('LayerFS branch tool presenters', () => {
  function registerPresenters(): Map<string, ToolDefinition> {
    const registered = new Map<string, ToolDefinition>()
    const ctx = new Context()
    ctx.provide('tools')
    ctx.set('tools', {
      register(def: ToolDefinition) {
        registered.set(def.name, def)
        return () => { registered.delete(def.name) }
      },
    } as never)
    const noopController: SandboxBranchController = {
      resolveAgentBinding: () => undefined,
      branchList: vi.fn(async () => ({ branches: [] })),
      branchDiff: vi.fn(async (_b, from, to) => ({ from, to, files: [], patch: '' })),
      branchCheckout: vi.fn(async (_b, branch, create) => ({ branch, previousBranch: 'work', workspaceKey: 'ws', created: create })),
      branchMerge: vi.fn(async () => ({ status: 'merged' as const, commitId: 'c1', summary: 'ok' })),
      branchRewind: vi.fn(async (_b, branch, toCommit) => ({ branch, commitId: toCommit })),
      branchPublish: vi.fn(async () => ({ status: 'published' as const, layer: 'l1', commitId: 'c1' })),
    }
    registerSandboxBranchTools(ctx, noopController)
    return registered
  }

  const okJson = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], isError: false })
  const errResult = { content: [{ type: 'text' as const, text: 'failed' }], isError: true }
  const badJson = { content: [{ type: 'text' as const, text: '{not-json' }], isError: false }
  const nonText = { content: [], isError: false }

  it('presents branch_list calls and formatted branch/commit tables', () => {
    const tools = registerPresenters()
    const tool = tools.get('branch_list')!
    expect(tool.presentCall?.({})).toEqual({ card: 'generic', title: 'List branches', kind: 'read' })
    expect(tool.presentCall?.({ includeCommits: true })).toEqual({ card: 'generic', title: 'List branches (with commits)', kind: 'read' })
    expect(tool.presentCall?.(null)).toBeUndefined()

    const view = tool.presentResult?.({}, okJson({
      branches: [
        { name: 'main', role: 'published', head: 'c1', isCurrent: false },
        { name: 'work', role: 'working', head: 'c3', isCurrent: true, aheadOfMain: true, dirty: true },
        { name: 'bare' },
        { name: '' },
      ],
      commits: {
        work: [{ id: 'c3', message: 'feat' }, { id: 'c2' }, { id: '' }],
        empty: [],
      },
    }))
    expect(view).toMatchObject({ card: 'generic', title: 'Branches (4)' })
    const text = view?.card === 'generic' && view.content?.[0]?.type === 'text' ? view.content[0].text : ''
    expect(text).toContain('  main  (published, head c1)')
    expect(text).toContain('* work  (working, ahead of main, dirty, head c3)')
    expect(text).toContain('  bare')
    expect(text).toContain('  work commits: c3 feat, c2')

    const emptyView = tool.presentResult?.({}, okJson({ branches: [] }))
    expect(emptyView).toMatchObject({ card: 'generic', title: 'Branches (0)', content: [{ type: 'text', text: 'No branches found' }] })
    expect(tool.presentResult?.({}, errResult)).toBeUndefined()
    expect(tool.presentResult?.({}, badJson)).toBeUndefined()
    expect(tool.presentResult?.({}, nonText)).toBeUndefined()
    expect(tool.presentResult?.({}, okJson({}))).toBeUndefined()
  })

  it('presents branch_diff calls and structured file stats + patch output', () => {
    const tools = registerPresenters()
    const tool = tools.get('branch_diff')!
    const validArgs = { from: 'main', to: 'work' }
    expect(tool.presentCall?.(validArgs)).toEqual({ card: 'generic', title: 'Diff main..work', kind: 'read' })
    expect(tool.presentCall?.({ from: 'main', to: 'work', path: 'src/' })).toEqual({ card: 'generic', title: 'Diff main..work (src/)', kind: 'read' })
    expect(tool.presentCall?.({ from: ' ', to: ' ' })).toEqual({ card: 'generic', title: 'Diff branches', kind: 'read' })
    expect(tool.presentCall?.({})).toBeUndefined()

    const view = tool.presentResult?.(validArgs, okJson({
      from: 'main',
      to: 'work',
      path: 'src/',
      fileCount: 3,
      counts: { added: 1, modified: 1, deleted: 1 },
      ignoredCount: 2,
      files: [
        { path: 'src/add.ts', status: 'added' },
        { path: 'src/mod.ts', status: 'modified' },
        { path: 'src/del.ts', status: 'deleted' },
        { path: '' },
      ],
      patch: '--- a/src/mod.ts\n+++ b/src/mod.ts',
      hint: 'Pass path for more.',
    }))
    expect(view).toMatchObject({ card: 'generic', title: 'Diff main..work (src/) (3 files)' })
    const text = view?.card === 'generic' && view.content?.[0]?.type === 'text' ? view.content[0].text : ''
    expect(text).toContain('main..work (src/): 3 files (+1 / ~1 / -1), 2 ignored')
    expect(text).toContain('  + src/add.ts')
    expect(text).toContain('  ~ src/mod.ts')
    expect(text).toContain('  - src/del.ts')
    expect(text).toContain('--- a/src/mod.ts')
    expect(text).toContain('Pass path for more.')

    const emptyDiff = tool.presentResult?.(validArgs, okJson({ from: 'main', to: 'work', fileCount: 0, ignoredCount: 1 }))
    const emptyText = emptyDiff?.card === 'generic' && emptyDiff.content?.[0]?.type === 'text' ? emptyDiff.content[0].text : ''
    expect(emptyText).toBe('main..work: no changed files (1 ignored)')
    const cleanEmpty = tool.presentResult?.(validArgs, okJson({ from: 'main', to: 'work', fileCount: 0 }))
    expect(cleanEmpty).toMatchObject({ card: 'generic', content: [{ type: 'text', text: 'main..work: no changed files' }] })
    expect(tool.presentResult?.(validArgs, okJson({ from: 'main' }))).toBeUndefined()
  })

  it('presents branch_checkout calls and results', () => {
    const tools = registerPresenters()
    const tool = tools.get('branch_checkout')!
    const validArgs = { branch: 'work' }
    expect(tool.presentCall?.(validArgs)).toEqual({ card: 'generic', title: 'Checkout work', kind: 'move' })
    expect(tool.presentCall?.({ branch: 'feat', create: true })).toEqual({ card: 'generic', title: 'Checkout new branch feat', kind: 'move' })
    expect(tool.presentCall?.({ branch: '  ' })).toEqual({ card: 'generic', title: 'Checkout branch', kind: 'move' })
    expect(tool.presentCall?.({})).toBeUndefined()

    expect(tool.presentResult?.(validArgs, okJson({ branch: 'feat', previousBranch: 'work', created: true, head: 'c5' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Checked out work -> feat (created, head c5)' }],
    })
    expect(tool.presentResult?.(validArgs, okJson({ branch: 'work' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Checked out work' }],
    })
    expect(tool.presentResult?.(validArgs, okJson({}))).toBeUndefined()
  })

  it('presents branch_merge calls, merged outcomes, and clearly surfaces conflicts with files and patch', () => {
    const tools = registerPresenters()
    const tool = tools.get('branch_merge')!
    const validArgs = { source: 'sub-1', target: 'work' }
    expect(tool.presentCall?.(validArgs)).toEqual({ card: 'generic', title: 'Merge sub-1 -> work', kind: 'edit' })
    expect(tool.presentCall?.({ source: 'sub-1', target: 'work', into: 'release' })).toEqual({ card: 'generic', title: 'Merge sub-1 -> work into release', kind: 'edit' })
    expect(tool.presentCall?.({ source: 'sub-1' })).toEqual({ card: 'generic', title: 'Merge sub-1', kind: 'edit' })
    expect(tool.presentCall?.({ source: ' ' })).toEqual({ card: 'generic', title: 'Merge branches', kind: 'edit' })
    expect(tool.presentCall?.({})).toBeUndefined()

    const conflict = tool.presentResult?.(validArgs, okJson({
      status: 'conflict',
      message: 'overlapping edits in 2 files',
      sourceBranch: 'sub-1',
      targetBranch: 'work',
      currentBranch: 'work',
      files: [
        { path: 'src/a.ts', line: 42, detail: 'both modified' },
        { path: 'src/b.ts' },
        { path: '' },
      ],
      patch: '<<<<<<< ours\nfoo\n=======\nbar\n>>>>>>> theirs',
      resolutionHint: 'Reconcile on work.',
    }))
    expect(conflict).toMatchObject({ card: 'generic', title: 'Merge conflict: sub-1 -> work (3 files)' })
    const conflictText = conflict?.card === 'generic' && conflict.content?.[0]?.type === 'text' ? conflict.content[0].text : ''
    expect(conflictText).toContain('CONFLICT (sub-1 -> work): overlapping edits in 2 files')
    expect(conflictText).toContain('Active branch: work')
    expect(conflictText).toContain('  ! src/a.ts:42 — both modified')
    expect(conflictText).toContain('  ! src/b.ts')
    expect(conflictText).toContain('<<<<<<< ours')
    expect(conflictText).toContain('Hint: Reconcile on work.')

    const minimalConflict = tool.presentResult?.(validArgs, okJson({ status: 'conflict' }))
    expect(minimalConflict).toMatchObject({
      card: 'generic',
      title: 'Merge conflict: source -> target',
      content: [{ type: 'text', text: 'CONFLICT (source -> target): Merge conflict' }],
    })

    const merged = tool.presentResult?.(validArgs, okJson({
      status: 'merged',
      branch: 'work',
      commitId: 'c9',
      checkedOut: true,
      summary: 'Clean 3-way merge',
    }))
    expect(merged).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Merged into work (commit c9, checked out)\nClean 3-way merge' }],
    })
    const bareMerged = tool.presentResult?.(validArgs, okJson({ status: 'merged' }))
    expect(bareMerged).toEqual({ card: 'generic', content: [{ type: 'text', text: 'Merged' }] })
    expect(tool.presentResult?.(validArgs, okJson({ status: 'unknown' }))).toBeUndefined()
  })

  it('presents branch_rewind and branch_publish calls, success, and head_moved conflicts', () => {
    const tools = registerPresenters()
    const rewind = tools.get('branch_rewind')!
    const validRewind = { branch: 'work', toCommit: 'c2' }
    expect(rewind.presentCall?.(validRewind)).toEqual({ card: 'generic', title: 'Rewind work to c2', kind: 'edit' })
    expect(rewind.presentCall?.({ branch: 'work', toCommit: ' ' })).toEqual({ card: 'generic', title: 'Rewind work', kind: 'edit' })
    expect(rewind.presentCall?.({ branch: ' ', toCommit: ' ' })).toEqual({ card: 'generic', title: 'Rewind branch', kind: 'edit' })
    expect(rewind.presentCall?.({})).toBeUndefined()
    expect(rewind.presentResult?.(validRewind, okJson({ branch: 'work', commitId: 'c2', mainHead: 'm1' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Rewound work to c2 (main m1)' }],
    })
    expect(rewind.presentResult?.(validRewind, okJson({ branch: 'work', commitId: 'c2' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Rewound work to c2' }],
    })
    expect(rewind.presentResult?.(validRewind, okJson({ branch: 'work' }))).toBeUndefined()

    const publish = tools.get('branch_publish')!
    const validPublish = { branch: 'work' }
    expect(publish.presentCall?.(validPublish)).toEqual({ card: 'generic', title: 'Publish work -> main', kind: 'edit' })
    expect(publish.presentCall?.({ branch: ' ' })).toEqual({ card: 'generic', title: 'Publish branch', kind: 'edit' })
    expect(publish.presentCall?.({})).toBeUndefined()
    expect(publish.presentResult?.(validPublish, okJson({ status: 'published', branch: 'work', layer: 'l9', commitId: 'c9' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Published work -> main (layer l9, commit c9)' }],
    })
    expect(publish.presentResult?.(validPublish, okJson({ status: 'published' }))).toEqual({
      card: 'generic',
      content: [{ type: 'text', text: 'Published branch -> main' }],
    })
    const headMoved = publish.presentResult?.(validPublish, okJson({
      status: 'head_moved',
      branch: 'work',
      message: 'main advanced concurrently',
      head: 'c8',
      mainHead: 'm2',
    }))
    expect(headMoved).toEqual({
      card: 'generic',
      title: 'Publish blocked: work (head moved)',
      content: [{ type: 'text', text: 'HEAD MOVED (work): main advanced concurrently\nCursors: head c8, main m2' }],
    })
    expect(publish.presentResult?.(validPublish, okJson({ status: 'head_moved' }))).toEqual({
      card: 'generic',
      title: 'Publish blocked: branch (head moved)',
      content: [{ type: 'text', text: 'HEAD MOVED (branch): Branch head moved before publish' }],
    })
    expect(publish.presentResult?.(validPublish, okJson({ status: 'other' }))).toBeUndefined()
  })
})
