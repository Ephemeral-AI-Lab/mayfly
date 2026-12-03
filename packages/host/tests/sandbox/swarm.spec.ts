/**
 * Unit tests for `SandboxSwarmCoordinator` and `registerSandboxSwarmTools`:
 * roster lifecycle (`status`, `models`, `add`, `model`, `kill`, `title`),
 * shared message board (`post_message`, `read_board`), zero-token reactive
 * `swarm_wait` (immediate fast-path, CoW checkpoint before parking, quiescence
 * anti-deadlock wakeup, `@mention` / `@all` / `mentions_only: false`), cold
 * worker resume, idle coordinator wakeup, tool restrictions/guards, and
 * cancellation / session-unbind / service-dispose cleanup.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentActivation, SubagentActivationSpec, SubagentResult } from '@deepseek-ai/dsh-subagent'
import { ToolContextUnavailableError, type ToolDefinition, type ToolGuard, type ToolRegistrationOptions, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  LOCAL_SWARM_PROMPT_CONTEXT_NAME,
  LOCAL_SWARM_PROMPT_SECTION_NAME,
  SANDBOX_SWARM_TOOL_NAMES,
  SWARM_HIDDEN_DELEGATION_TOOLS,
  SandboxSwarmCoordinator,
  SwarmError,
  checkSwarmPresetSupport,
  checkSwarmSessionSupport,
  parseBoardMentions,
  registerLocalSwarmPromptContributions,
  registerSandboxSwarmTools,
  resolveSwarmSessionPreset,
  validateSwarmWorkerName,
} from '../../src/sandbox/swarm.ts'

const trackedTempDirs: string[] = []

afterEach(async () => {
  while (trackedTempDirs.length > 0) {
    const dir = trackedTempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

interface FakeAgent extends Agent {
  status: 'idle' | 'running'
  selectedModel: { provider: string, model: string } | undefined
  options: { provider?: string, model?: string }
  followupMessages: unknown[]
  restrictedTools: string[]
  ctx: Context
  model: {
    current: () => { provider: string, model: string } | undefined
    select: (sel: { provider: string, model: string }) => void
  }
  followup: (msg: unknown) => void
}

function makeFakeAgent(
  id: string,
  opts: {
    status?: 'idle' | 'running'
    provider?: string
    model?: string
    availableLegacyTools?: readonly string[]
    throwOnRestrict?: boolean
  } = {},
): FakeAgent {
  const restrictedTools: string[] = []
  const followupMessages: unknown[] = []
  let selectedModel = opts.provider !== undefined && opts.model !== undefined
    ? { provider: opts.provider, model: opts.model }
    : undefined
  const availableSet = new Set(opts.availableLegacyTools ?? ['subagent', 'wait_agent', 'send_message'])
  const agentCtx = new Context()
  ;(agentCtx as unknown as { tools: unknown }).tools = {
    get: (name: string) => (availableSet.has(name) ? { name } : undefined),
    restrict: (filter: { readonly deny: readonly string[] }) => {
      if (opts.throwOnRestrict === true) {
        throw new Error('scope-local tool')
      }
      restrictedTools.push(...filter.deny)
      return () => {
        for (const item of filter.deny) {
          const idx = restrictedTools.indexOf(item)
          if (idx >= 0) restrictedTools.splice(idx, 1)
        }
      }
    },
  }
  return {
    id: id as SessionId,
    status: opts.status ?? 'running',
    selectedModel,
    options: {
      ...(opts.provider === undefined ? {} : { provider: opts.provider }),
      ...(opts.model === undefined ? {} : { model: opts.model }),
    },
    followupMessages,
    restrictedTools,
    ctx: agentCtx,
    model: {
      current: () => selectedModel,
      select: (sel: { provider: string, model: string }) => { selectedModel = { provider: sel.provider, model: sel.model } },
    },
    followup: (msg: unknown) => { followupMessages.push(msg) },
  } as unknown as FakeAgent
}

function makeRunCtx(agent?: Agent, signal?: AbortSignal): ToolRunContext {
  return {
    callId: 'call-1' as ToolRunContext['callId'],
    rootCallId: 'call-1' as ToolRunContext['rootCallId'],
    name: 'swarm-test',
    arguments: {},
    ...(agent === undefined ? {} : { agent }),
    signal: signal ?? new AbortController().signal,
    token: Symbol('tok') as ToolRunContext['token'],
    deferContext: vi.fn(),
    concludeTurn: vi.fn(),
  }
}

function createSwarmHarness() {
  const hostCtx = new Context()
  const liveAgents = new Map<string, FakeAgent>()
  const boundSessions = new Set<string>(['root-1'])
  const sessionRoots = new Map<string, string>([['root-1', 'root-1']])
  const branches = new Map<string, string>([['root-1', 'work']])
  const activationRecords = new Map<string, {
    spec: SubagentActivationSpec
    settle: (res?: SubagentResult) => void
    fail: (err: Error) => void
    dispose: ReturnType<typeof vi.fn>
  }>()

  const startActivation = vi.fn(async (spec: SubagentActivationSpec): Promise<SubagentActivation> => {
    const childId = String(spec.childId ?? `child-${String(activationRecords.size + 1)}`)
    const deferred = Promise.withResolvers<SubagentResult>()
    const childAgent = makeFakeAgent(childId, {
      status: 'running',
      provider: spec.agentOptions?.provider ?? 'deepseek',
      model: spec.agentOptions?.model ?? 'deepseek-flash',
    })
    liveAgents.set(childId, childAgent)
    boundSessions.add(childId)
    sessionRoots.set(childId, 'root-1')
    const pending = coordinator.consumePendingSpawn(childId)
    const branchName = pending?.workspaceMode === 'inherit'
      ? (branches.get(pending.parentSessionId) ?? 'work')
      : `subagent-${pending?.rosterName ?? 'worker'}-${childId.slice(0, 6)}`
    branches.set(childId, branchName)
    coordinator.recordWorkerBranch(childId, branchName)
    coordinator.onAgentCreated(childAgent)

    const dispose = vi.fn(async () => {
      liveAgents.delete(childId)
      deferred.resolve({ output: [], stopReason: 'aborted' })
    })
    activationRecords.set(childId, {
      spec,
      settle: (res = { output: [], stopReason: 'completed' }) => {
        liveAgents.delete(childId)
        deferred.resolve(res)
      },
      fail: err => {
        liveAgents.delete(childId)
        deferred.reject(err)
      },
      dispose,
    })

    return {
      childId: childId as SessionId,
      name: spec.name ?? childId,
      result: deferred.promise,
      dispose,
    }
  })

  const sendMessage = vi.fn(async (_sender: Agent, targetId: SessionId) => {
    const id = String(targetId)
    let agent = liveAgents.get(id)
    if (agent === undefined) {
      agent = makeFakeAgent(id, { status: 'running', provider: 'deepseek', model: 'deepseek-flash' })
      liveAgents.set(id, agent)
    } else {
      agent.status = 'running'
    }
    return 'msg-1'
  })

  const interrupt = vi.fn()
  const selectModel = vi.fn(async () => ({ ok: true }))

  hostCtx.provide('agents')
  hostCtx.set('agents', { get: (id: string) => liveAgents.get(String(id)) } as never)
  hostCtx.provide('subagents')
  hostCtx.set('subagents', { startActivation, sendMessage, interrupt } as never)
  hostCtx.provide('sessionController')
  hostCtx.set('sessionController', { selectModel } as never)
  hostCtx.provide('llm')
  hostCtx.set('llm', {
    listProviders: () => [
      { id: 'deepseek', name: 'DeepSeek' },
      { id: 'other', name: 'Other' },
    ],
    listModels: async (providerId: string) => providerId === 'deepseek'
      ? [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', description: 'Fast model' },
        { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
      ]
      : [{ id: 'other-pro', name: 'Other Pro' }],
  } as never)

  let clock = 1_000
  const checkpointWorkerWorkspace = vi.fn(async () => undefined)
  const releaseKilledWorkerWorkspace = vi.fn(async () => undefined)

  const coordinator = new SandboxSwarmCoordinator({
    hostCtx,
    isCloudSessionBound: id => boundSessions.has(id),
    resolveRootSessionId: id => sessionRoots.get(id),
    resolveBranchForSession: id => branches.get(id) ?? null,
    checkpointWorkerWorkspace,
    releaseKilledWorkerWorkspace,
    now: () => {
      clock += 10
      return clock
    },
  })

  const rootAgent = makeFakeAgent('root-1', {
    status: 'running',
    provider: 'deepseek',
    model: 'deepseek-flash',
  })
  liveAgents.set('root-1', rootAgent)

  return {
    hostCtx,
    coordinator,
    rootAgent,
    liveAgents,
    boundSessions,
    sessionRoots,
    branches,
    activationRecords,
    startActivation,
    sendMessage,
    interrupt,
    selectModel,
    checkpointWorkerWorkspace,
    releaseKilledWorkerWorkspace,
  }
}

describe('parseBoardMentions & validateSwarmWorkerName', () => {
  it('parses @mentions accurately and enforces worker naming rules', () => {
    expect(parseBoardMentions('Hey @solver-1 and @Verifier_2, ping @lead and @all! email@test.com @solver-1')).toEqual([
      'solver-1',
      'verifier_2',
      'coordinator',
      'all',
    ])
    expect(validateSwarmWorkerName('solver-1')).toBe('solver-1')
    expect(validateSwarmWorkerName('9_worker')).toBe('9_worker')

    for (const bad of ['', 'UpperCase', '-leading-dash', '_leading', 'a'.repeat(25), 'all', 'lead', 'coordinator', 'coordinator-2']) {
      expect(() => validateSwarmWorkerName(bad)).toThrow(SwarmError)
    }
  })
})

describe('SandboxSwarmCoordinator', () => {
  it('manages lifecycle, roster actions, sharded/copied workers, forks, model switches, and kills', async () => {
    const h = createSwarmHarness()
    const sig = new AbortController().signal

    expect(h.coordinator.isSwarmEnabled('root-1')).toBe(false)
    expect(h.coordinator.isSwarmAgent(h.rootAgent)).toBe(false)

    h.coordinator.configureSession('root-1', { enabled: true, title: '  Alpha Swarm  ' })
    expect(h.coordinator.isSwarmEnabled('root-1')).toBe(true)
    expect(h.coordinator.isSwarmAgent(h.rootAgent)).toBe(true)
    expect(h.rootAgent.restrictedTools).toEqual(['subagent', 'wait_agent', 'send_message'])

    // Title updates & worker permission refusal
    const retitled = await h.coordinator.executeSwarm(
      h.rootAgent,
      { action: 'title', title: 'Chi-56 Swarm' },
      sig,
    )
    expect(retitled).toEqual({ action: 'title', title: 'Chi-56 Swarm', headSeq: 0 })
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'title', title: '   ' }, sig),
    ).rejects.toThrow('non-empty title')

    // Models listing (current provider vs all: true)
    const curModels = await h.coordinator.executeSwarm(h.rootAgent, { action: 'models' }, sig)
    expect(curModels).toMatchObject({
      action: 'models',
      current: 'deepseek/deepseek-flash',
    })
    expect((curModels['models'] as unknown[]).length).toBe(2)

    const allModels = await h.coordinator.executeSwarm(h.rootAgent, { action: 'models', all: true }, sig)
    expect((allModels['models'] as unknown[]).length).toBe(3)

    // Add single worker (default workspace: "share" -> isolated CoW branch)
    const addRes = await h.coordinator.executeSwarm(
      h.rootAgent,
      { action: 'add', name: '9_parser', brief: 'Implement parser rules' },
      sig,
    )
    expect(addRes['headSeq']).toBe(1)
    const addedParser = (addRes['added'] as Array<Record<string, unknown>>)[0]!
    expect(addedParser).toMatchObject({
      name: '9_parser',
      state: 'working',
      workspace: 'share',
      boardSeq: 1,
    })
    expect(String(addedParser['branch'])).toContain('subagent-9_parser-')
    const parserId = String(addedParser['sessionId'])
    const parserAgent = h.liveAgents.get(parserId)!

    // Duplicate name rejected
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: '9_parser', brief: 'dup' }, sig),
    ).rejects.toThrow('already exists')

    // Sharded tasks group (<name>-1 .. <name>-2) with workspace: "inherit" and fork: "coordinator"
    const sharded = await h.coordinator.executeSwarm(
      h.rootAgent,
      {
        action: 'add',
        name: 'verifier-',
        brief: 'Verify edge cases',
        tasks: ['Check empty input', 'Check unicode'],
        workspace: 'inherit',
        fork: 'coordinator',
        model: 'deepseek-reasoner',
      },
      sig,
    )
    const shardedAdded = sharded['added'] as Array<Record<string, unknown>>
    expect(shardedAdded.map(x => x['name'])).toEqual(['verifier-1', 'verifier-2'])
    expect(shardedAdded[0]).toMatchObject({
      workspace: 'inherit',
      branch: 'work',
      model: 'deepseek/deepseek-reasoner',
    })
    expect(h.startActivation).toHaveBeenLastCalledWith(expect.objectContaining({
      provider: 'fork',
      parent: h.rootAgent,
      delivery: 'caller',
      agentOptions: { provider: 'deepseek', model: 'deepseek-reasoner' },
    }))

    // Homogeneous copies (n: 2) added by a worker (9_parser spawns helpers!) + fork from active worker
    const helperRes = await h.coordinator.executeSwarm(
      parserAgent,
      {
        action: 'add',
        name: 'helper',
        brief: 'Check AST helpers',
        n: 2,
        fork: '9_parser',
        model: 'other/other-pro',
      },
      sig,
    )
    const helpers = helperRes['added'] as Array<Record<string, unknown>>
    expect(helpers.map(x => x['name'])).toEqual(['helper-1', 'helper-2'])

    // Worker cannot change title or coordinator's model or kill sibling it didn't add
    await expect(
      h.coordinator.executeSwarm(parserAgent, { action: 'title', title: 'Hijack' }, sig),
    ).rejects.toThrow('Only coordinator')
    await expect(
      h.coordinator.executeSwarm(parserAgent, { action: 'model', name: 'coordinator', model: 'deepseek/deepseek-flash' }, sig),
    ).rejects.toThrow('Workers cannot change coordinator')
    await expect(
      h.coordinator.executeSwarm(parserAgent, { action: 'kill', name: 'verifier-1' }, sig),
    ).rejects.toThrow('may only kill workers it added')

    // Worker CAN switch its own model while working, and Coordinator can switch its own model
    const selfSwitch = await h.coordinator.executeSwarm(
      parserAgent,
      { action: 'model', model: 'deepseek/deepseek-reasoner' },
      sig,
    )
    expect(selfSwitch).toMatchObject({ name: '9_parser', model: 'deepseek/deepseek-reasoner' })
    const coordSwitch = await h.coordinator.executeSwarm(
      h.rootAgent,
      { action: 'model', model: 'deepseek/deepseek-reasoner' },
      sig,
    )
    expect(coordSwitch).toMatchObject({ name: 'coordinator', model: 'deepseek/deepseek-reasoner' })

    // Switching another worker while it is working fails with SWARM_BUSY; once settled to waiting, succeeds via sessionController fallback!
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'model', name: 'verifier-1', model: 'deepseek/deepseek-flash' }, sig),
    ).rejects.toThrow('currently working')

    const v1Id = String(shardedAdded[0]!['sessionId'])
    h.activationRecords.get(v1Id)!.settle()
    await Promise.resolve()
    await Promise.resolve()

    const coldSwitch = await h.coordinator.executeSwarm(
      h.rootAgent,
      { action: 'model', name: 'verifier-1', model: 'deepseek/deepseek-flash' },
      sig,
    )
    expect(coldSwitch).toMatchObject({ name: 'verifier-1', state: 'waiting', model: 'deepseek/deepseek-flash' })
    expect(h.selectModel).toHaveBeenCalledOnce()

    // Fork from inactive worker fails with actionable error
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'late-fork', brief: 'x', fork: 'verifier-1' }, sig),
    ).rejects.toThrow('currently inactive')

    // Worker kills helper-1 (which it added); Coordinator kills 9_parser (idempotent on repeat kill)
    const killHelper = await h.coordinator.executeSwarm(parserAgent, { action: 'kill', name: 'helper-1' }, sig)
    expect(killHelper).toMatchObject({ action: 'kill', name: 'helper-1', state: 'killed' })
    expect(h.releaseKilledWorkerWorkspace).toHaveBeenCalledOnce()

    const killParser = await h.coordinator.executeSwarm(h.rootAgent, { action: 'kill', name: '9_parser' }, sig)
    expect(killParser).toMatchObject({ action: 'kill', name: '9_parser', state: 'killed' })
    const killParserAgain = await h.coordinator.executeSwarm(h.rootAgent, { action: 'kill', name: '9_parser' }, sig)
    expect(killParserAgain['state']).toBe('killed')

    // Killed worker cannot be revived under the same name, forked from, or model-switched
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: '9_parser', brief: 'revive' }, sig),
    ).rejects.toThrow('killed worker cannot be revived')
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'f2', brief: 'x', fork: '9_parser' }, sig),
    ).rejects.toThrow('killed worker')
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'model', name: '9_parser', model: 'deepseek/deepseek-flash' }, sig),
    ).rejects.toThrow('was killed')

    // Status & read_board({ status: true })
    const statusRes = await h.coordinator.executeSwarm(h.rootAgent, { action: 'status' }, sig)
    expect(statusRes['title']).toBe('Chi-56 Swarm')
    expect(h.coordinator.readBoard(h.rootAgent, { status: true })).toEqual(statusRes)
  })

  it('coordinates peer messages, parked swarm_wait wakeups, CoW checkpoints, quiescence anti-deadlock, and idle wakeups', async () => {
    const h = createSwarmHarness()
    const sig = new AbortController().signal
    h.coordinator.configureSession('root-1', { enabled: true })

    const added = await h.coordinator.executeSwarm(
      h.rootAgent,
      {
        action: 'add',
        name: 'coder',
        brief: 'Implement module',
        tasks: ['Part A', 'Part B'],
      },
      sig,
    )
    const workers = added['added'] as Array<Record<string, unknown>>
    const coder1Id = String(workers[0]!['sessionId'])
    const coder2Id = String(workers[1]!['sessionId'])
    const coder1 = h.liveAgents.get(coder1Id)!
    const coder2 = h.liveAgents.get(coder2Id)!
    const initialHead = Number(added['headSeq'])
    expect(initialHead).toBe(2)

    // Coordinator parks on swarm_wait({ since: 2 }) while coder-1 and coder-2 work
    const coordWaitPromise = h.coordinator.waitForBoard(
      h.rootAgent,
      { since: initialHead, mentionsOnly: true },
      sig,
    )

    // coder-1 parks on swarm_wait waiting for @coder-1 (triggers checkpointWorkerWorkspace!)
    const coder1WaitPromise = h.coordinator.waitForBoard(
      coder1,
      { since: initialHead, mentionsOnly: true },
      sig,
    )
    await vi.waitFor(() => { expect(h.checkpointWorkerWorkspace).toHaveBeenCalledWith(coder1Id, sig) })

    // coder-2 posts a peer message mentioning @coder-1 (does NOT mention @coordinator!)
    const peerPost = await h.coordinator.postMessage(
      coder2,
      '@coder-1 Shared schema uses snake_case keys',
      sig,
    )
    expect(peerPost).toMatchObject({
      seq: 3,
      author: 'coder-2',
      mentions: ['coder-1'],
      woken: ['coder-1'],
    })

    // coder-1 wakes immediately with message #3, while Coordinator stays asleep!
    const coder1Woke = await coder1WaitPromise
    expect(coder1Woke).toMatchObject({
      woke: 'message',
      headSeq: 3,
    })
    expect((coder1Woke['messages'] as unknown[]).length).toBe(1)

    // Read board pagination, seqs, empty matches, and tail modes
    expect(h.coordinator.readBoard(coder2, { seqs: [1, 3] })).toMatchObject({ count: 2 })
    expect(h.coordinator.readBoard(coder2, { seqs: [999] })).toMatchObject({ count: 0 })
    expect(h.coordinator.readBoard(coder2, { since: 0, limit: 2 })).toMatchObject({
      count: 2,
      hasMore: true,
    })
    expect(h.coordinator.readBoard(coder2, { since: 999 })).toMatchObject({
      count: 0,
      hasMore: false,
    })
    expect(h.coordinator.readBoard(coder2, { limit: 5 })).toMatchObject({ count: 3 })
    await expect(
      h.coordinator.postMessage(coder2, 'Status update with no mentions', sig),
    ).resolves.toMatchObject({ woken: [] })

    // Now coder-1 and coder-2 both finish WITHOUT mentioning @coordinator -> quiescence wakes Coordinator automatically!
    await h.coordinator.postMessage(coder1, 'Finished Part A cleanly', sig)
    h.activationRecords.get(coder1Id)!.settle()
    h.activationRecords.get(coder2Id)!.settle()

    const coordWoke = await coordWaitPromise
    expect(coordWoke).toMatchObject({
      woke: 'quiescent',
      headSeq: 5,
    })
    expect((coordWoke['messages'] as unknown[]).length).toBe(3)

    // Calling swarm_wait again when 0 workers are working returns quiescent immediately!
    const instantQuiescent = await h.coordinator.waitForBoard(
      h.rootAgent,
      { since: 5, mentionsOnly: true },
      sig,
    )
    expect(instantQuiescent['woke']).toBe('quiescent')

    // Coordinator posts @coder-1 while coder-1 is waiting (inactive) -> cold-wakes coder-1 via subagents.sendMessage!
    const wakeCoder1 = await h.coordinator.postMessage(
      h.rootAgent,
      '@coder-1 Please also export the helper type',
      sig,
    )
    expect(wakeCoder1['woken']).toEqual(['coder-1'])
    expect(h.sendMessage).toHaveBeenCalledOnce()

    // Immediate fast-path when matching message already exists > since
    const coder1Resumed = h.liveAgents.get(coder1Id)!
    await h.coordinator.postMessage(h.rootAgent, '@all Reminder: run unit tests', sig)
    const fastWait = await h.coordinator.waitForBoard(
      coder1Resumed,
      { since: 6, mentionsOnly: true },
      sig,
    )
    expect(fastWait).toMatchObject({ woke: 'message', headSeq: 7 })

    // Idle Coordinator fallback wakeup when Coordinator ended its turn instead of calling swarm_wait
    h.rootAgent.status = 'idle'
    await h.coordinator.postMessage(
      coder1Resumed,
      '@coordinator Exported helper type and verified tests pass!',
      sig,
    )
    expect(h.rootAgent.followupMessages).toHaveLength(1)
  })

  it('handles validation errors, cancellation, turn-end unread mentions, unbind, and dispose cleanly', async () => {
    const h = createSwarmHarness()
    const sig = new AbortController().signal

    // Unconfigured / disabled errors
    expect(() => h.coordinator.readBoard(h.rootAgent, {})).toThrow(ToolContextUnavailableError)

    h.coordinator.configureSession('root-1', { enabled: true })

    // Validation branches
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', brief: 'x' }, sig)).rejects.toThrow('requires a worker "name"')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: '  ' }, sig)).rejects.toThrow('non-empty "brief"')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', tasks: ['a'], n: 2 }, sig)).rejects.toThrow('cannot combine')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', tasks: [] }, sig)).rejects.toThrow('tasks must contain')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', tasks: ['   '] }, sig)).rejects.toThrow('non-empty')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', n: 0 }, sig)).rejects.toThrow('n must be an integer')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', fork: '  ' }, sig)).rejects.toThrow('fork must name')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', fork: 'ghost' }, sig)).rejects.toThrow('Unknown fork source')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w1', brief: 'ok', model: '/bad' }, sig)).rejects.toThrow('Invalid model route')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'model', model: '   ' }, sig)).rejects.toThrow('non-empty model')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'model', name: 'ghost', model: 'deepseek/m' }, sig)).rejects.toThrow('Unknown swarm worker')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'kill' }, sig)).rejects.toThrow('requires a target worker')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'kill', name: 'coordinator' }, sig)).rejects.toThrow('Cannot kill coordinator')
    await expect(h.coordinator.executeSwarm(h.rootAgent, { action: 'kill', name: 'ghost' }, sig)).rejects.toThrow('Unknown swarm worker')
    await expect(h.coordinator.postMessage(h.rootAgent, '   ', sig)).rejects.toThrow('non-empty message text')
    expect(() => h.coordinator.readBoard(h.rootAgent, { limit: 0 })).toThrow('limit must be')
    expect(() => h.coordinator.readBoard(h.rootAgent, { since: -1 })).toThrow('since must be')
    await expect(h.coordinator.waitForBoard(h.rootAgent, { since: -1, mentionsOnly: true }, sig)).rejects.toThrow('since must be')

    // Startup failure cleans up pending worker entry cleanly
    h.startActivation.mockRejectedValueOnce(new Error('capacity full'))
    await expect(
      h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'rollback-w', brief: 'test' }, sig),
    ).rejects.toThrow('capacity full')
    // Name 'rollback-w' can be reused after failed startActivation!
    const okAdd = await h.coordinator.executeSwarm(
      h.rootAgent,
      { action: 'add', name: 'rollback-w', brief: 'retry ok' },
      sig,
    )
    const wId = String((okAdd['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])

    // AbortSignal cancels parked swarm_wait cleanly
    const waitAbort = new AbortController()
    const parked = h.coordinator.waitForBoard(h.rootAgent, { since: 99, mentionsOnly: true }, waitAbort.signal)
    waitAbort.abort(new Error('caller cancelled wait'))
    await expect(parked).rejects.toThrow('caller cancelled wait')

    // Unread mention arriving while worker is busy triggers auto-wakeup on turn settlement!
    await h.coordinator.postMessage(h.rootAgent, '@rollback-w Follow-up while busy', sig)
    expect(h.sendMessage).not.toHaveBeenCalled()
    h.liveAgents.delete(wId)
    h.coordinator.onAgentTurnEnd(wId)
    await vi.waitFor(() => { expect(h.sendMessage).toHaveBeenCalledOnce() })

    // Failed sendMessage during wake rolls worker state back to waiting cleanly
    h.activationRecords.get(wId)!.fail(new Error('model error'))
    await Promise.resolve()
    await Promise.resolve()
    h.sendMessage.mockRejectedValueOnce(new Error('delivery unavailable'))
    const failedWake = await h.coordinator.postMessage(h.rootAgent, '@rollback-w Try wake on error', sig)
    expect(failedWake['woken']).toEqual([])

    // Disabling Swarm aborts any parked waiters
    // Spawn one active worker so waitForBoard parks instead of immediate quiescence
    await h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'active-w', brief: 'keep busy' }, sig)
    const parkedBeforeDisable = h.coordinator.waitForBoard(h.rootAgent, { since: 99, mentionsOnly: false }, sig)
    h.coordinator.configureSession('root-1', { enabled: false })
    await expect(parkedBeforeDisable).rejects.toThrow('disabled')
    expect(h.rootAgent.restrictedTools).toEqual([])

    // Unbound / non-swarm / disposed lifecycle no-ops
    const unboundAgent = makeFakeAgent('unbound-99')
    expect(h.coordinator.isSwarmEnabled('unbound-99')).toBe(false)
    expect(h.coordinator.isSwarmAgent(undefined)).toBe(false)
    expect(h.coordinator.consumePendingSpawn('unbound-99')).toBeUndefined()
    h.coordinator.recordWorkerBranch('unbound-99', 'work')
    h.coordinator.onAgentCreated(unboundAgent)
    h.coordinator.onAgentTurnEnd('unbound-99')
    h.coordinator.onAgentTurnEnd('root-1')
    h.coordinator.unbindRootSession('unbound-99')

    // Re-enable, then dispose coordinator
    h.coordinator.configureSession('root-1', { enabled: true })
    h.coordinator.onAgentDisposed('root-1')
    h.coordinator.dispose()
    h.coordinator.onAgentCreated(unboundAgent)
    h.coordinator.onAgentTurnEnd('root-1')
    expect(h.coordinator.resolveActor(h.rootAgent)).toBeUndefined()
    h.coordinator.dispose() // idempotent
    expect(() => h.coordinator.configureSession('root-1', { enabled: true })).toThrow('disposed')
    expect(() => h.coordinator.readBoard(h.rootAgent, {})).toThrow('disposed')
  })

  it('covers catalog name collisions, providerless/fallback routes, checkpoint message races, and parked kills', async () => {
    const h = createSwarmHarness()
    const sig = new AbortController().signal

    // Reconfigure title on existing record (empty string clears to null, non-empty updates)
    h.coordinator.configureSession('root-1', { enabled: true, title: 'Initial' })
    h.coordinator.configureSession('root-1', { enabled: true, title: '   ' })
    expect((await h.coordinator.executeSwarm(h.rootAgent, { action: 'status' }, sig))['title']).toBeNull()
    h.coordinator.configureSession('root-1', { enabled: true, title: 'Updated' })
    expect((await h.coordinator.executeSwarm(h.rootAgent, { action: 'status' }, sig))['title']).toBe('Updated')

    // Catalog name collisions (`1` -> `w-1`, `w-1` -> `w-1-2`, `w_1` -> `w-1-3` exercising while-loop increment)
    const c1 = await h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: '1', brief: '1' }, sig)
    const c2 = await h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w-1', brief: '2' }, sig)
    const c3 = await h.coordinator.executeSwarm(h.rootAgent, { action: 'add', name: 'w_1', brief: '3' }, sig)
    const w1Id = String((c1['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])
    const w2Id = String((c2['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])
    const w3Id = String((c3['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])
    expect(h.coordinator.getWorkerWorkspaceMode(w1Id)).toEqual({ rosterName: '1', workspace: 'share' })
    expect(h.coordinator.getWorkerWorkspaceMode('unknown-child')).toBeUndefined()

    const w1Agent = h.liveAgents.get(w1Id)!
    const w2Agent = h.liveAgents.get(w2Id)!

    // Worker model switch permission check against sibling added by coordinator
    await expect(
      h.coordinator.executeSwarm(w1Agent, { action: 'model', name: 'w-1', model: 'deepseek/deepseek-flash' }, sig),
    ).rejects.toThrow('only switch models on itself or workers it added')

    // Worker spawns a helper and switches model on that live waiting helper
    const hAdd = await h.coordinator.executeSwarm(w1Agent, { action: 'add', name: 'sub_h', brief: 'help' }, sig)
    const subHId = String((hAdd['added'] as Array<Record<string, unknown>>)[0]!['sessionId'])
    const subHAgent = h.liveAgents.get(subHId)!
    subHAgent.status = 'idle'
    h.activationRecords.get(subHId)!.settle()
    await Promise.resolve()
    await Promise.resolve()
    // Put subHAgent back in liveAgents as idle to exercise liveWorker.model.select branch
    h.liveAgents.set(subHId, subHAgent)
    const liveSwitch = await h.coordinator.executeSwarm(
      w1Agent,
      { action: 'model', name: 'sub_h', model: 'deepseek/deepseek-reasoner' },
      sig,
    )
    expect(liveSwitch).toMatchObject({ name: 'sub_h', model: 'deepseek/deepseek-reasoner' })

    // Message arriving DURING checkpointWorkerWorkspace resolves immediately on recheck without parking!
    h.checkpointWorkerWorkspace.mockImplementationOnce(async () => {
      await h.coordinator.postMessage(w2Agent, '@1 Arrived mid-checkpoint!', sig)
    })
    const midCheckpointWait = await h.coordinator.waitForBoard(
      w1Agent,
      { since: 4, mentionsOnly: true },
      sig,
    )
    expect(midCheckpointWait['woke']).toBe('message')

    // Killing a worker while it is parked in swarm_wait rejects its wait promise with SWARM_UNAVAILABLE (tolerates dispose/release errors)!
    const w3Agent = h.liveAgents.get(w3Id)!
    h.activationRecords.get(w3Id)!.dispose.mockRejectedValueOnce(new Error('dispose err'))
    h.releaseKilledWorkerWorkspace.mockRejectedValueOnce(new Error('release err'))
    const w3Parked = h.coordinator.waitForBoard(w3Agent, { since: 999, mentionsOnly: true }, sig)
    await vi.waitFor(() => { expect(h.checkpointWorkerWorkspace).toHaveBeenCalledTimes(2) })
    await h.coordinator.executeSwarm(h.rootAgent, { action: 'kill', name: 'w_1' }, sig)
    await expect(w3Parked).rejects.toThrow('Worker "w_1" was killed')

    // Idle coordinator: (1) non-mention post while peer w2 is still working does NOT wake coordinator (1418);
    // (2) @coordinator mention while peer w2 runs wakes coordinator & tolerates followup throw;
    // (3) final peer w2 settling with unread non-mention post wakes coordinator with quiescentNote (340);
    // (4) subsequent turn-end with no new posts hits headSeq <= coordinatorLastSeenSeq no-op (1412)!
    h.rootAgent.status = 'idle'
    await h.coordinator.postMessage(w1Agent, 'Peer note without coordinator mention', sig)
    h.activationRecords.get(w1Id)!.settle()
    await Promise.resolve()
    await Promise.resolve()

    h.rootAgent.followup = () => { throw new Error('session closed') }
    await h.coordinator.postMessage(w2Agent, '@coordinator Progress update while running', sig)

    // Non-Error abort reason in swarm_wait while w2 is still working wraps into SwarmError
    const strAbort = new AbortController()
    const parkedCoord = h.coordinator.waitForBoard(h.rootAgent, { since: 999, mentionsOnly: false }, strAbort.signal)
    strAbort.abort('string-abort-reason')
    await expect(parkedCoord).rejects.toThrow('swarm_wait aborted')

    const wokeFollowups: unknown[] = []
    h.rootAgent.followup = (msg: unknown) => { wokeFollowups.push(msg) }
    await h.coordinator.postMessage(w2Agent, 'Finished w2 scope cleanly', sig)
    h.activationRecords.get(w2Id)!.settle()
    await Promise.resolve()
    await Promise.resolve()
    expect(wokeFollowups).toHaveLength(1)

    h.coordinator.onAgentTurnEnd('root-1')
    await Promise.resolve()
    await Promise.resolve()

    // Tolerates listModels & selectModel rejections gracefully
    h.hostCtx.set('llm', {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => { throw new Error('catalog offline') },
    } as never)
    expect(await h.coordinator.executeSwarm(h.rootAgent, { action: 'models' }, sig)).toMatchObject({
      models: [{ route: 'deepseek/deepseek-flash' }],
    })
    expect(await h.coordinator.executeSwarm(h.rootAgent, { action: 'models', all: true }, sig)).toMatchObject({
      models: [],
    })
    h.liveAgents.delete(subHId)
    h.selectModel.mockRejectedValueOnce(new Error('selectModel err'))
    await expect(
      h.coordinator.executeSwarm(w1Agent, { action: 'model', name: 'sub_h', model: 'deepseek/deepseek-flash' }, sig),
    ).resolves.toMatchObject({ name: 'sub_h' })

    // Fork from coordinator when rootAgent is absent from liveAgents throws SWARM_UNAVAILABLE
    h.liveAgents.delete('root-1')
    const statusWithoutRoot = await h.coordinator.executeSwarm(w1Agent, { action: 'status' }, sig)
    expect((statusWithoutRoot['members'] as Array<Record<string, unknown>>)[0]!['state']).toBe('stopped')
    await expect(
      h.coordinator.executeSwarm(w1Agent, { action: 'add', name: 'f-root', brief: 'x', fork: 'coordinator' }, sig),
    ).rejects.toThrow('Coordinator agent is not currently resident')

    // Unbound session resolves as local Swarm backend; switching preset to minimal returns undefined actor
    h.boundSessions.clear()
    expect(h.coordinator.resolveActor(w1Agent)?.backend).toBe('local')
    h.hostCtx.provide('agentPresets')
    h.hostCtx.set('agentPresets', { defaultId: 'minimal' } as never)
    expect(h.coordinator.resolveActor(w1Agent)).toBeUndefined()
    expect(h.coordinator.isSwarmEnabled('root-1')).toBe(false)

    // Providerless agent + missing llm / subagents services branches
    const bareCtx = new Context()
    const bareRoot = makeFakeAgent('bare-root', { throwOnRestrict: true })
    bareCtx.provide('agents')
    bareCtx.set('agents', { get: (id: string) => (id === 'bare-root' ? bareRoot : undefined) } as never)
    const bareCoord = new SandboxSwarmCoordinator({
      hostCtx: bareCtx,
      isCloudSessionBound: () => true,
      resolveRootSessionId: id => (id === 'bare-root' ? 'bare-root' : undefined),
      resolveBranchForSession: () => 'work',
    })
    bareCoord.configureSession('bare-root', { enabled: true })
    const noLlmModels = await bareCoord.executeSwarm(bareRoot, { action: 'models' }, sig)
    expect(noLlmModels).toEqual({ action: 'models', current: null, models: [] })
    await expect(
      bareCoord.executeSwarm(bareRoot, { action: 'model', model: 'bare-model-only' }, sig),
    ).rejects.toThrow('explicit "provider/model" route')
    await expect(
      bareCoord.executeSwarm(bareRoot, { action: 'add', name: 'w1', brief: 'hi' }, sig),
    ).rejects.toThrow('subagents runtime is unavailable')
  })
})

describe('registerSandboxSwarmTools', () => {
  it('registers all 4 Swarm tools with step-time activation conditions, legacy delegation guard, and clean disposal', async () => {
    const h = createSwarmHarness()
    h.coordinator.configureSession('root-1', { enabled: true })

    const registered = new Map<string, { def: ToolDefinition, opts?: ToolRegistrationOptions }>()
    const guards: ToolGuard[] = []
    const toolCtx = new Context()
    toolCtx.provide('tools')
    toolCtx.set('tools', {
      register(def: ToolDefinition, opts?: ToolRegistrationOptions) {
        registered.set(def.name, { def, ...(opts === undefined ? {} : { opts }) })
        return () => { registered.delete(def.name) }
      },
      guard(fn: ToolGuard) {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      },
    } as never)

    const dispose = registerSandboxSwarmTools(toolCtx, h.coordinator)
    expect([...registered.keys()]).toEqual([...SANDBOX_SWARM_TOOL_NAMES])
    expect(guards).toHaveLength(1)

    const outsider = makeFakeAgent('outsider-1')
    for (const name of SANDBOX_SWARM_TOOL_NAMES) {
      const entry = registered.get(name)!
      expect(entry.opts?.when?.({
        agent: h.rootAgent,
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
        signal: new AbortController().signal,
      })).toBe(true)
      expect(entry.opts?.when?.({
        agent: outsider,
        modelSelection: { provider: 'deepseek', model: 'deepseek-flash' },
        signal: new AbortController().signal,
      })).toBe(false)

      // Missing exec.agent throws ToolContextUnavailableError
      await expect(entry.def.execute(
        name === 'swarm'
          ? { action: 'status' }
          : name === 'post_message'
            ? { text: 'hi' }
            : name === 'read_board'
              ? {}
              : { since: 0 },
        makeRunCtx(undefined),
      )).rejects.toThrow(ToolContextUnavailableError)
    }

    // Guard blocks legacy delegation tools for Swarm agents, allows Swarm tools and non-Swarm agents
    for (const hidden of SWARM_HIDDEN_DELEGATION_TOOLS) {
      expect(guards[0]!({
        ...makeRunCtx(h.rootAgent),
        name: hidden,
      })).toMatchObject({ reason: expect.stringContaining('disabled in Swarm Mode') })
      expect(guards[0]!({
        ...makeRunCtx(outsider),
        name: hidden,
      })).toBeUndefined()
    }
    expect(guards[0]!({ ...makeRunCtx(h.rootAgent), name: 'swarm' })).toBeUndefined()

    // Execute all 4 tools end-to-end through their registered definitions + renderers
    const statusVal = await registered.get('swarm')!.def.execute({ action: 'status' }, makeRunCtx(h.rootAgent))
    expect(registered.get('swarm')!.def.output.render({ action: 'status' }, statusVal as never)[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"action":"status"'),
    })

    const postVal = await registered.get('post_message')!.def.execute({ text: '@all Kickoff!' }, makeRunCtx(h.rootAgent))
    expect(registered.get('post_message')!.def.isConcurrencySafe?.({ text: 'ok' })).toBe(true)
    expect(registered.get('post_message')!.def.output.render({ text: '@all Kickoff!' }, postVal as never)[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"seq":1'),
    })

    const readVal = await registered.get('read_board')!.def.execute({ since: 0 }, makeRunCtx(h.rootAgent))
    expect(registered.get('read_board')!.def.isConcurrencySafe?.({})).toBe(true)
    expect(registered.get('read_board')!.def.output.render({ since: 0 }, readVal as never)[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('Kickoff!'),
    })

    const waitVal = await registered.get('swarm_wait')!.def.execute({ since: 1 }, makeRunCtx(h.rootAgent))
    expect(registered.get('swarm_wait')!.def.output.render({ since: 1 }, waitVal as never)[0]).toMatchObject({
      type: 'text',
      text: expect.stringContaining('"woke":"quiescent"'),
    })

    dispose()
    expect(registered.size).toBe(0)
    expect(guards).toHaveLength(0)
    dispose() // idempotent
  })

  it('supports local standard Swarm (inherit/share/branch), strictly protects minimal preset, and wires local prompts + /swarm command', async () => {
    const gitRepo = await mkdtemp(path.join(os.tmpdir(), 'mayfly-swarm-std-git-'))
    trackedTempDirs.push(gitRepo)
    execFileSync('git', ['init', '-b', 'main'], { cwd: gitRepo })
    await writeFile(path.join(gitRepo, 'index.ts'), 'export const x = 1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: gitRepo })
    execFileSync(
      'git',
      ['-c', 'user.name=Bot', '-c', 'user.email=bot@example.com', 'commit', '-m', 'init'],
      { cwd: gitRepo },
    )

    const plainDir = await mkdtemp(path.join(os.tmpdir(), 'mayfly-swarm-std-plain-'))
    trackedTempDirs.push(plainDir)
    await writeFile(path.join(plainDir, 'notes.txt'), 'plain\n', 'utf8')

    const hostCtx = new Context()
    const liveAgents = new Map<string, FakeAgent>()
    const sessions = new Map<string, { header?: { cwd?: string, agentPreset?: string, origin?: string, parentSession?: string } }>()
    const sessionPresets = new Map<string, string | null>()
    const projectedDirs = new Map<string, string>()

    hostCtx.provide('agents')
    hostCtx.set('agents', { get: (id: string) => liveAgents.get(String(id)) } as never)
    hostCtx.provide('sessions')
    hostCtx.set('sessions', { get: (id: string) => sessions.get(String(id)) } as never)
    hostCtx.provide('sessionProjections')
    hostCtx.set('sessionProjections', {
      snapshot: (session: { id?: string }) => ({
        values: {
          workingDirectory: session.id === undefined ? undefined : projectedDirs.get(session.id),
        },
      }),
    } as never)
    hostCtx.provide('agentPresets')
    hostCtx.set('agentPresets', {
      defaultId: 'standard',
      composedPreset: (agentCtx: Context) => (agentCtx as unknown as { __presetId?: string }).__presetId,
      presetForSession: (session: { id?: string }) => (session.id === undefined ? null : (sessionPresets.get(session.id) ?? null)),
      inspectCompositions: () => [
        { id: 'standard', modules: [{ moduleName: '@deepseek-ai/dsh-tool-subagent' }] },
        { id: 'minimal', modules: [{ moduleName: '@deepseek-ai/dsh-tool-bash-persistent' }] },
        { id: 'custom-no-subagent', modules: [{ moduleName: '@deepseek-ai/dsh-tool-fs' }] },
      ],
    } as never)

    const startActivation = vi.fn(async (spec: SubagentActivationSpec): Promise<SubagentActivation> => {
      const childId = String(spec.childId ?? 'local-child')
      const deferred = Promise.withResolvers<SubagentResult>()
      const childAgent = makeFakeAgent(childId, {
        status: 'running',
        provider: 'deepseek',
        model: 'deepseek-flash',
      })
      ;(childAgent as unknown as { session: unknown }).session = {
        id: childId,
        header: {
          cwd: spec.cwd ?? gitRepo,
          agentPreset: 'standard',
          origin: 'subagent',
          parentSession: String(spec.parent.id),
        },
      }
      liveAgents.set(childId, childAgent)
      sessions.set(childId, (childAgent as unknown as { session: { header: Record<string, string> } }).session)
      coordinator.consumePendingSpawn(childId)
      coordinator.onAgentCreated(childAgent)
      return {
        childId: childId as SessionId,
        name: spec.name ?? childId,
        result: deferred.promise,
        dispose: vi.fn(async () => {
          liveAgents.delete(childId)
          deferred.resolve({ output: [], stopReason: 'aborted' })
        }),
      }
    })
    const sendMessage = vi.fn(async (_sender: Agent, targetId: SessionId) => {
      const agent = liveAgents.get(String(targetId))
      if (agent !== undefined) agent.status = 'running'
      return 'msg-local'
    })
    hostCtx.provide('subagents')
    hostCtx.set('subagents', {
      startActivation,
      sendMessage,
      interrupt: vi.fn(),
    } as never)

    const coordinator = new SandboxSwarmCoordinator({
      hostCtx,
      isCloudSessionBound: () => false,
      resolveRootSessionId: () => undefined,
      resolveBranchForSession: () => null,
      resolveSessionHostRoot: id => sessions.get(id)?.header?.cwd,
    })

    // 1. Preset support checks strictly reject `minimal` and custom delegation-free presets
    expect(checkSwarmPresetSupport(hostCtx, 'standard')).toEqual({ supported: true, presetId: 'standard' })
    expect(checkSwarmPresetSupport(hostCtx, 'minimal')).toMatchObject({ supported: false, presetId: 'minimal' })
    expect(checkSwarmPresetSupport(hostCtx, 'custom-no-subagent')).toMatchObject({
      supported: false,
      presetId: 'custom-no-subagent',
    })

    const minimalAgent = makeFakeAgent('min-1', { availableLegacyTools: [] })
    ;(minimalAgent.ctx as unknown as { __presetId: string }).__presetId = 'minimal'
    ;(minimalAgent as unknown as { session: unknown }).session = {
      id: 'min-1',
      header: { cwd: gitRepo, agentPreset: 'minimal' },
    }
    liveAgents.set('min-1', minimalAgent)
    sessions.set('min-1', { header: { cwd: gitRepo, agentPreset: 'minimal' } })

    expect(resolveSwarmSessionPreset(hostCtx, 'min-1', minimalAgent)).toBe('minimal')
    expect(checkSwarmSessionSupport(hostCtx, 'min-1', minimalAgent).supported).toBe(false)
    expect(() => coordinator.configureSession('min-1', { enabled: true })).toThrow(SwarmError)
    expect(coordinator.isSwarmAgent(minimalAgent)).toBe(false)

    // Projected preset check via presetForSession
    sessions.set('proj-min', { id: 'proj-min', header: { cwd: gitRepo } } as never)
    sessionPresets.set('proj-min', 'minimal')
    expect(resolveSwarmSessionPreset(hostCtx, 'proj-min')).toBe('minimal')
    expect(() => coordinator.configureSession('proj-min', { enabled: true })).toThrow('preset "minimal"')

    // 2. Local `standard` session: default workspace is "inherit", "share" uses Git worktree, "branch" clones
    const stdRoot = makeFakeAgent('std-1', { status: 'running', provider: 'deepseek', model: 'deepseek-flash' })
    ;(stdRoot as unknown as { session: unknown }).session = {
      id: 'std-1',
      header: { cwd: '/unused-header-cwd', agentPreset: 'standard' },
    }
    projectedDirs.set('std-1', gitRepo)
    liveAgents.set('std-1', stdRoot)
    sessions.set('std-1', { header: { cwd: gitRepo, agentPreset: 'standard' } })

    // Register local Swarm prompt contributions
    const sections = new Map<string, (ctx: { agent?: Agent }) => string>()
    const contexts = new Map<string, (ctx: { agent?: Agent }) => string>()
    const promptCtx = new Context()
    ;(promptCtx as unknown as { systemPrompt: unknown }).systemPrompt = {
      section: (spec: { name: string, text: (ctx: { agent?: Agent }) => string }) => {
        sections.set(spec.name, spec.text)
        return () => { sections.delete(spec.name) }
      },
      context: (spec: { name: string, text: (ctx: { agent?: Agent }) => string }) => {
        contexts.set(spec.name, spec.text)
        return () => { contexts.delete(spec.name) }
      },
      getSectionOrder: () => 50,
      getContextOrder: () => 50,
    }
    const disposePrompts = registerLocalSwarmPromptContributions(promptCtx, coordinator)

    // Before enabling: zero prompt emissions on both standard and minimal; describeSessionSummary reports disabled
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: stdRoot })).toBe('')
    expect(contexts.get(LOCAL_SWARM_PROMPT_CONTEXT_NAME)!({ agent: stdRoot })).toBe('')
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: minimalAgent })).toBe('')
    expect(contexts.get(LOCAL_SWARM_PROMPT_CONTEXT_NAME)!({ agent: minimalAgent })).toBe('')
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({})).toBe('')
    expect(coordinator.describeSessionSummary('std-1')).toBe('Swarm Mode disabled (local)')

    coordinator.configureSession('std-1', { enabled: true, title: 'Std Swarm' })
    expect(coordinator.describeSessionSummary('std-1')).toContain('Swarm Mode enabled (local) · title="Std Swarm"')

    // Coordinator prompt (0 workers)
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: stdRoot })).toContain('defaults to `workspace: "inherit"`')
    expect(contexts.get(LOCAL_SWARM_PROMPT_CONTEXT_NAME)!({ agent: stdRoot })).toContain('0 workers spawned yet')

    const sig = new AbortController().signal

    // Spawn worker with default workspace -> "inherit" (no cwd override)
    const addInherit = await coordinator.executeSwarm(
      stdRoot,
      { action: 'add', name: 'reader', brief: 'Inspect module' },
      sig,
    )
    const readerAdded = (addInherit['added'] as Array<Record<string, unknown>>)[0]!
    expect(readerAdded['workspace']).toBe('inherit')
    expect(readerAdded['branch']).toBeNull()
    expect(startActivation).toHaveBeenLastCalledWith(expect.not.objectContaining({ cwd: expect.anything() }))
    const readerAgent = liveAgents.get(String(readerAdded['sessionId']))!
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: readerAgent })).toContain('Workspace mode "inherit"')
    expect(contexts.get(LOCAL_SWARM_PROMPT_CONTEXT_NAME)!({ agent: readerAgent })).toContain('workspace="inherit"')

    // Spawn worker with workspace: "share" -> isolated Git worktree (resolved from workingDirectory projection)
    const addShare = await coordinator.executeSwarm(
      stdRoot,
      { action: 'add', name: 'writer', brief: 'Edit index.ts', workspace: 'share' },
      sig,
    )
    const writerAdded = (addShare['added'] as Array<Record<string, unknown>>)[0]!
    expect(writerAdded['workspace']).toBe('share')
    expect(String(writerAdded['branch'])).toMatch(/^swarm\/writer-/u)
    const writerCwd = String(writerAdded['cwd'])
    expect(existsSync(writerCwd)).toBe(true)
    const writerAgent = liveAgents.get(String(writerAdded['sessionId']))!
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: writerAgent })).toContain('isolated Git worktree')
    expect(contexts.get(LOCAL_SWARM_PROMPT_CONTEXT_NAME)!({ agent: stdRoot })).toContain(String(writerAdded['branch']))
    expect(coordinator.describeSessionSummary('std-1')).toContain('share:swarm/writer-')

    // Spawn worker with workspace: "branch" -> isolated Git clone
    const addBranch = await coordinator.executeSwarm(
      stdRoot,
      { action: 'add', name: 'cloner', brief: 'Experiment in clone', workspace: 'branch' },
      sig,
    )
    const clonerAdded = (addBranch['added'] as Array<Record<string, unknown>>)[0]!
    expect(clonerAdded['workspace']).toBe('branch')
    const clonerCwd = String(clonerAdded['cwd'])
    expect(existsSync(clonerCwd)).toBe(true)
    const clonerAgent = liveAgents.get(String(clonerAdded['sessionId']))!
    expect(sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: clonerAgent })).toContain('Workspace mode "branch"')

    // Idle coordinator wakeup and worker wakeup on local backend emit local git-merge guidance
    stdRoot.status = 'idle'
    readerAgent.status = 'idle'
    coordinator.onAgentTurnEnd(String(readerAgent.id))
    await coordinator.postMessage(writerAgent, '@all Ready for review!', sig)
    expect(String((stdRoot.followupMessages[0] as { content: Array<{ text: string }> }).content[0]!.text)).toContain('git merge')
    expect(sendMessage).toHaveBeenCalled()

    // startActivation failure cleans up allocated local worktree
    startActivation.mockRejectedValueOnce(new Error('spawn boom'))
    await expect(
      coordinator.executeSwarm(stdRoot, { action: 'add', name: 'failed-wt', brief: 'boom', workspace: 'share' }, sig),
    ).rejects.toThrow('spawn boom')

    // Passive client-safe snapshots work from both root and worker session ids
    const rootSnap = coordinator.getSnapshot('std-1')
    expect(rootSnap).toMatchObject({
      enabled: true,
      rootSessionId: 'std-1',
      backend: 'local',
      current: { name: 'coordinator', role: 'coordinator', workspace: 'inherit' },
    })
    expect(rootSnap?.members.map(m => ({ name: m.name, workspace: m.workspace, sessionId: m.sessionId }))).toEqual([
      { name: 'coordinator', workspace: 'inherit', sessionId: 'std-1' },
      { name: 'reader', workspace: 'inherit', sessionId: String(readerAgent.id) },
      { name: 'writer', workspace: 'share', sessionId: String(writerAgent.id) },
      { name: 'cloner', workspace: 'branch', sessionId: String(clonerAgent.id) },
    ])
    const writerSnap = coordinator.getSnapshot(String(writerAgent.id))
    expect(writerSnap?.current).toMatchObject({
      name: 'writer',
      role: 'worker',
      workspace: 'share',
      addedBy: 'coordinator',
    })
    expect(writerSnap?.messages.some(m => m.text.includes('Ready for review'))).toBe(true)

    // Remote killWorkerByName validates arguments and cleans up isolated checkouts
    await expect(coordinator.killWorkerByName('std-1', '', sig)).rejects.toMatchObject({ code: 'SWARM_INVALID_ARGS' })
    await expect(coordinator.killWorkerByName('std-1', 'coordinator', sig)).rejects.toMatchObject({ code: 'SWARM_FORBIDDEN' })
    await expect(coordinator.killWorkerByName('std-1', 'ghost', sig)).rejects.toMatchObject({ code: 'SWARM_NOT_FOUND' })
    await expect(coordinator.killWorkerByName('unknown-root', 'writer', sig)).rejects.toMatchObject({ code: 'SWARM_UNAVAILABLE' })
    const afterRemoteKill = await coordinator.killWorkerByName(String(writerAgent.id), 'writer', sig)
    expect(afterRemoteKill?.members.find(m => m.name === 'writer')?.state).toBe('killed')
    expect(existsSync(writerCwd)).toBe(false)
    // Killing an already-killed worker is idempotent
    expect((await coordinator.killWorkerByName('std-1', 'writer', sig))?.members.find(m => m.name === 'writer')?.state).toBe('killed')

    // Killing "branch" worker deletes its isolated checkout
    await coordinator.executeSwarm(stdRoot, { action: 'kill', name: 'cloner' }, sig)
    expect(existsSync(clonerCwd)).toBe(false)

    // Non-Git directory rejects workspace: "share" without appending phantom board messages
    const plainRoot = makeFakeAgent('plain-1', { status: 'running', provider: 'deepseek', model: 'deepseek-flash' })
    ;(plainRoot as unknown as { session: unknown }).session = {
      id: 'plain-1',
      header: { cwd: plainDir, agentPreset: 'standard' },
    }
    liveAgents.set('plain-1', plainRoot)
    sessions.set('plain-1', { header: { cwd: plainDir, agentPreset: 'standard' } })
    coordinator.configureSession('plain-1', { enabled: true })
    await expect(
      coordinator.executeSwarm(plainRoot, { action: 'add', name: 'w-share', brief: 'fail', workspace: 'share' }, sig),
    ).rejects.toThrow('requires a local Git repository')
    expect(coordinator.readBoard(plainRoot, {})).toMatchObject({ headSeq: 0, count: 0 })

    // Disabling Swarm Mode clears restrictions and returns null snapshot
    coordinator.configureSession('std-1', { enabled: false })
    expect(coordinator.isSwarmAgent(stdRoot)).toBe(false)
    expect(coordinator.getSnapshot('std-1')).toBeNull()
    await expect(coordinator.killWorkerByName('std-1', 'reader', sig)).rejects.toMatchObject({ code: 'SWARM_UNAVAILABLE' })
    expect(minimalAgent.restrictedTools).toEqual([])

    disposePrompts()
    disposePrompts()
    coordinator.dispose()
    expect(coordinator.getSnapshot('std-1')).toBeNull()
    await expect(coordinator.killWorkerByName('std-1', 'reader', sig)).rejects.toMatchObject({ code: 'SWARM_UNAVAILABLE' })
  })

  it('natively supports mayfly-standard and mayfly-cloud without dsh-tool-subagent and uses clean coordinator policy wording', async () => {
    const ctx = new Context()
    ctx.provide('agentPresets')
    ctx.set('agentPresets', {
      inspectCompositions: () => [
        { id: 'mayfly-standard', modules: [{ moduleName: '@deepseek-ai/dsh-tool-fs' }, { moduleName: '@deepseek-ai/dsh-tool-bash' }] },
        { id: 'mayfly-cloud', modules: [{ moduleName: '@deepseek-ai/dsh-tool-fs' }, { moduleName: '@deepseek-ai/dsh-tool-bash' }] },
        { id: 'custom-no-subagent', modules: [{ moduleName: '@deepseek-ai/dsh-tool-fs' }] },
      ],
    } as never)
    expect(checkSwarmPresetSupport(ctx, 'mayfly-standard')).toEqual({ supported: true, presetId: 'mayfly-standard' })
    expect(checkSwarmPresetSupport(ctx, 'mayfly-cloud')).toEqual({ supported: true, presetId: 'mayfly-cloud' })
    expect(checkSwarmPresetSupport(ctx, 'custom-no-subagent').supported).toBe(false)
    expect(SWARM_HIDDEN_DELEGATION_TOOLS).toContain('interrupt_agent')
    expect(SWARM_HIDDEN_DELEGATION_TOOLS).toContain('workflow')
    expect(SWARM_HIDDEN_DELEGATION_TOOLS).toContain('team_task_create')

    const sections = new Map<string, (c: { readonly agent?: Agent }) => string>()
    ctx.provide('systemPrompt')
    ctx.set('systemPrompt', {
      getSectionOrder: () => 50,
      getContextOrder: () => 50,
      section: (spec: { name: string, text: (c: { readonly agent?: Agent }) => string }) => {
        sections.set(spec.name, spec.text)
        return () => { sections.delete(spec.name) }
      },
      context: () => () => {},
    } as never)

    const { coordinator } = createSwarmHarness()
    const msRoot = makeFakeAgent('ms-1', { status: 'running', provider: 'deepseek', model: 'deepseek-chat' })
    ;(msRoot as unknown as { session: unknown }).session = {
      id: 'ms-1',
      header: { cwd: '/tmp', agentPreset: 'mayfly-standard' },
    }
    coordinator.configureSession('ms-1', { enabled: true })
    const dispose = registerLocalSwarmPromptContributions(ctx, coordinator)
    const sectionText = sections.get(LOCAL_SWARM_PROMPT_SECTION_NAME)!({ agent: msRoot })
    expect(sectionText).toContain('Mayfly Swarm Mode')
    expect(sectionText).toContain('Handle simple, focused, or sequential tasks directly yourself')
    expect(sectionText).toContain('`swarm`')
    expect(sectionText).not.toContain('subagent_fork')
    expect(sectionText).not.toContain('instead of `subagent`')
    dispose()
    coordinator.dispose()
    await ctx.fiber.dispose()
  })
})
