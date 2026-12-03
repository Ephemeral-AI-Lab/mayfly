/**
 * Unit tests for `MayflyToolPolicyCoordinator`:
 * dynamic `mayfly.tools` gating, on-demand `/plan` & `/goal` mutual exclusion,
 * worker subagent tool isolation, `system-prompt/assemble` synchronization,
 * `tools.guard` denial messages, and Fiber unload cleanup.
 *
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MAYFLY_TOOL_MODULES,
  MAYFLY_STANDARD_ACTIVE_GOAL_GUIDANCE,
  MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION,
  MAYFLY_TOOL_GROUPS,
  MayflyToolPolicyCoordinator,
} from '../../src/remote/tool-policy.ts'

interface FakeAgent extends Agent {
  readonly deniedTools: Set<string>
  readonly restrictDisposers: ReturnType<typeof vi.fn>[]
  setPlanState: (state: { active?: boolean, pending?: boolean } | undefined) => void
  setThrowPlan: (flag: boolean) => void
}

interface FakeAgentOpts {
  readonly id: string
  readonly preset?: string
  readonly origin?: string
  readonly parentSession?: string
  readonly availableTools?: readonly string[]
  readonly throwRestrictOn?: readonly string[]
  readonly throwDispose?: boolean
  readonly omitToolsService?: boolean
  readonly useCtxGetTools?: boolean
}

function makeAgent(opts: FakeAgentOpts): FakeAgent {
  const deniedTools = new Set<string>()
  const restrictDisposers: ReturnType<typeof vi.fn>[] = []
  const available = new Set(opts.availableTools ?? [
    'read',
    'edit',
    'bash',
    'todo_write',
    'schedule_create',
    'schedule_list',
    'schedule_view',
    'schedule_edit',
    'web_search',
    'web_fetch',
    'get_goal',
    'create_goal',
    'update_goal',
    'exit_plan_mode',
    'ask_user_question',
    'team_task_create',
    'team_task_list',
    'team_task_get',
    'team_task_update',
    'workflow',
  ])
  const throwOn = new Set(opts.throwRestrictOn ?? [])
  let planState: { active?: boolean, pending?: boolean } | undefined
  let throwPlan = false

  const toolsObj = opts.omitToolsService ? undefined : {
    get: (name: string) => (available.has(name) ? { name } : undefined),
    restrict: (spec: { readonly deny: readonly string[] }) => {
      for (const name of spec.deny) {
        if (throwOn.has(name)) throw new Error(`cannot restrict ${name}`)
      }
      for (const name of spec.deny) deniedTools.add(name)
      const dispose = vi.fn(() => {
        for (const name of spec.deny) deniedTools.delete(name)
        if (opts.throwDispose) throw new Error('already disposed')
      })
      restrictDisposers.push(dispose)
      return dispose
    },
  }

  const planModeObj = {
    get: () => {
      if (throwPlan) throw new Error('plan service unavailable')
      return planState
    },
  }

  const agentCtx = opts.useCtxGetTools
    ? {
        get: (name: string) => {
          if (name === 'tools') return toolsObj
          if (name === 'planMode') return planModeObj
          return undefined
        },
      }
    : {
        tools: toolsObj,
        get: (name: string) => (name === 'planMode' ? planModeObj : undefined),
      }

  const session = {
    id: SessionId(opts.id),
    header: {
      ...(opts.preset === undefined ? {} : { agentPreset: opts.preset }),
      ...(opts.origin === undefined ? {} : { origin: opts.origin }),
      ...(opts.parentSession === undefined ? {} : { parentSession: opts.parentSession }),
    },
  } as unknown as Session

  return {
    id: SessionId(opts.id),
    session,
    ctx: agentCtx,
    deniedTools,
    restrictDisposers,
    setPlanState: (next: { active?: boolean, pending?: boolean } | undefined) => { planState = next },
    setThrowPlan: (flag: boolean) => { throwPlan = flag },
  } as unknown as FakeAgent
}

interface HarnessOptions {
  readonly initialAgents?: readonly FakeAgent[]
  readonly defaultPreset?: string
  readonly throwSectionOrder?: boolean
  readonly omitSectionOrder?: boolean
  readonly omitGuard?: boolean
}

async function createHarness(opts: HarnessOptions = {}) {
  const ctx = new Context()
  const agentsMap = new Map<string, FakeAgent>()
  const sessionsMap = new Map<string, Session>()
  const swarmSessions = new Set<string>()
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>()
  const sectionSpecs: Array<{
    readonly name: string
    readonly order: number
    readonly text: string | ((context: { readonly agent?: Agent }) => string)
  }> = []
  let activeGuard: ((exec: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined) | undefined

  let describedSettings: ReadonlyArray<{ readonly ns: string, readonly value?: unknown }> | undefined
  let throwDescribe = false
  let getSettingsValue: unknown
  let goalByAgent = new Map<string, { readonly phase?: string, readonly activation?: string } | undefined>()
  let throwGoalGet = false
  let throwGoalDisarm = false
  const disarmSpy = vi.fn((agent: Agent) => {
    if (throwGoalDisarm) throw new Error('disarm failed')
    const cur = goalByAgent.get(String(agent.id))
    if (cur !== undefined) {
      goalByAgent.set(String(agent.id), { ...cur, activation: 'disarmed' })
    }
  })

  const projectionValues = new Map<string, Record<string, unknown>>()
  let throwProjection = false

  const registerAgent = (agent: FakeAgent): FakeAgent => {
    agentsMap.set(String(agent.id), agent)
    if (agent.session !== undefined) {
      sessionsMap.set(String(agent.id), agent.session)
    }
    return agent
  }
  for (const agent of opts.initialAgents ?? []) registerAgent(agent)

  const originalOn = ctx.on.bind(ctx)
  vi.spyOn(ctx, 'on').mockImplementation(((name: string, listener: (...args: unknown[]) => unknown) => {
    if (name.startsWith('internal/')) {
      return originalOn(name as never, listener as never)
    }
    let bucket = listeners.get(name)
    if (bucket === undefined) {
      bucket = new Set()
      listeners.set(name, bucket)
    }
    bucket.add(listener)
    return () => { bucket.delete(listener) }
  }) as unknown as typeof ctx.on)

  const provideImmediate = (name: string, value: unknown): void => {
    ctx.provide(name as never)
    ctx.set(name as never, value as never)
  }

  provideImmediate('agents', {
    get: (id: SessionId) => agentsMap.get(String(id)),
    list: () => [...agentsMap.values()],
  })

  provideImmediate('sessions', {
    get: (id: SessionId) => sessionsMap.get(String(id)),
  })

  provideImmediate('agentPresets', {
    defaultId: opts.defaultPreset ?? 'mayfly-standard',
    current: (sessionId: string) => {
      const s = sessionsMap.get(sessionId) as { readonly header?: { readonly agentPreset?: string } } | undefined
      return s?.header?.agentPreset
    },
  })

  provideImmediate('settings', {
    describe: () => {
      if (throwDescribe) throw new Error('describe failed')
      return describedSettings ?? []
    },
    get: (key: string) => (key === 'mayfly' ? getSettingsValue : undefined),
  })

  provideImmediate('goals', {
    get: (agent: Agent) => {
      if (throwGoalGet) throw new Error('goal service failed')
      return goalByAgent.get(String(agent.id))
    },
    disarm: disarmSpy,
  })

  provideImmediate('sessionProjections', {
    snapshot: (session: Session, keys: readonly string[]) => {
      if (throwProjection) throw new Error('projection failed')
      const values = projectionValues.get(String(session.id))
      if (values === undefined) return undefined
      const out: Record<string, unknown> = {}
      for (const k of keys) {
        if (k in values) out[k] = values[k]
      }
      return { values: out }
    },
  })

  provideImmediate('systemPrompt', {
    ...(opts.omitSectionOrder ? {} : {
      getSectionOrder: () => {
        if (opts.throwSectionOrder) throw new Error('no anchor')
        return 100
      },
    }),
    section: (spec: (typeof sectionSpecs)[number]) => {
      sectionSpecs.push(spec)
      return () => {
        const idx = sectionSpecs.indexOf(spec)
        if (idx >= 0) sectionSpecs.splice(idx, 1)
      }
    },
  })

  provideImmediate('tools', opts.omitGuard ? {} : {
    guard: (fn: NonNullable<typeof activeGuard>) => {
      activeGuard = fn
      return () => {
        if (activeGuard === fn) activeGuard = undefined
      }
    },
  })

  const resolveRootSessionId = vi.fn((_sessionId: string): string | undefined => undefined)
  const coordinator = new MayflyToolPolicyCoordinator(ctx, {
    isSwarmEnabled: sessionId => swarmSessions.has(sessionId),
    resolveRootSessionId,
  })
  await Promise.resolve()
  await Promise.resolve()

  const emit = (name: string, ...args: unknown[]): unknown[] => {
    const bucket = listeners.get(name)
    if (bucket === undefined) return []
    return [...bucket].map(fn => fn(...args))
  }

  const runAssemble = async (
    agent: Agent | undefined,
    sections: ReadonlyArray<{ readonly name: string, readonly text: string, readonly interpolate?: boolean }>,
  ) => {
    const bucket = listeners.get('system-prompt/assemble')
    const base = { sections, contexts: [], variables: {} }
    if (bucket === undefined || bucket.size === 0) return base
    let current = base
    for (const fn of bucket) {
      current = await (fn(current, { agent }, async () => current) as Promise<typeof base>)
    }
    return current
  }

  const runGuard = (agent: Agent | undefined, name: string) =>
    activeGuard?.({
      name,
      ...(agent === undefined ? {} : { agent }),
    } as unknown as Readonly<ToolExecution>)

  return {
    ctx,
    coordinator,
    agentsMap,
    sessionsMap,
    swarmSessions,
    listeners,
    sectionSpecs,
    disarmSpy,
    projectionValues,
    goalByAgent,
    resolveRootSessionId,
    registerAgent,
    emit,
    runAssemble,
    runGuard,
    setDescribedSettings: (next: typeof describedSettings) => { describedSettings = next },
    setThrowDescribe: (flag: boolean) => { throwDescribe = flag },
    setGetSettingsValue: (next: unknown) => { getSettingsValue = next },
    setThrowGoalGet: (flag: boolean) => { throwGoalGet = flag },
    setThrowGoalDisarm: (flag: boolean) => { throwGoalDisarm = flag },
    setThrowProjection: (flag: boolean) => { throwProjection = flag },
    originalOn,
  }
}

const activeContexts: Context[] = []
afterEach(async () => {
  while (activeContexts.length > 0) {
    const ctx = activeContexts.pop()!
    await ctx.fiber.dispose()
  }
})

describe('MayflyToolPolicyCoordinator', () => {
  it('applies default mayfly-standard root policy, live settings toggles, and guidance prompt', async () => {
    const initial = makeAgent({ id: 'root-init', preset: 'mayfly-standard', useCtxGetTools: true })
    const h = await createHarness({ initialAgents: [initial] })
    activeContexts.push(h.ctx)

    // Initial root agent synced during construction: create_goal, get_goal, update_goal, team_task_* hidden
    expect([...initial.deniedTools].sort()).toEqual([
      'create_goal',
      'get_goal',
      'team_task_create',
      'team_task_get',
      'team_task_list',
      'team_task_update',
      'update_goal',
    ])
    expect(initial.deniedTools.has('todo_write')).toBe(false)
    expect(initial.deniedTools.has('schedule_create')).toBe(false)
    expect(initial.deniedTools.has('web_search')).toBe(false)
    expect(initial.deniedTools.has('web_fetch')).toBe(false)

    // Duplicate sync with unchanged signature is a no-op
    const disposerCountBefore = initial.restrictDisposers.length
    h.coordinator.syncAgent(initial)
    expect(initial.restrictDisposers.length).toBe(disposerCountBefore)

    // Dynamic guidance section describes todo_write only when visible
    const guidance = h.sectionSpecs.find(s => s.name === MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION)!
    expect(guidance.order).toBe(150)
    expect(typeof guidance.text === 'function' ? guidance.text({ agent: initial }) : guidance.text).toContain('todo_write')
    expect(typeof guidance.text === 'function' ? guidance.text({}) : '').toBe('')

    // Toggle settings via settings.describe + settings/document-updated
    h.setDescribedSettings([
      { ns: 'mayfly', value: { tools: { todo: false, schedule: false, web: false, goal: false, swarm: true } } },
    ])
    // Unrelated namespace update does not trigger re-sync
    h.emit('settings/document-updated', 'other-ns')
    expect(initial.deniedTools.has('todo_write')).toBe(false)

    h.emit('settings/document-updated', 'mayfly')
    expect(h.coordinator.readToolModules()).toEqual({
      todo: false, schedule: false, web: false, goal: false, swarm: true,
    })
    expect(initial.deniedTools.has('todo_write')).toBe(true)
    expect(initial.deniedTools.has('schedule_create')).toBe(true)
    expect(initial.deniedTools.has('web_search')).toBe(true)
    expect(initial.deniedTools.has('web_fetch')).toBe(true)
    expect(typeof guidance.text === 'function' ? guidance.text({ agent: initial }) : '').toBe('')

    // Verify tools.guard denial messages for every root policy reason
    expect(h.runGuard(undefined, 'create_goal')).toBeUndefined()
    expect(h.runGuard(initial, 'read')).toBeUndefined()
    expect(h.runGuard(initial, 'create_goal')).toMatchObject({
      reason: expect.stringContaining('/goal <prompt>'),
      info: { code: 'MAYFLY_TOOL_POLICY_DENIED' },
    })
    expect(h.runGuard(initial, 'team_task_create')).toMatchObject({
      reason: expect.stringContaining('/swarm'),
    })
    expect(h.runGuard(initial, 'web_search')).toMatchObject({
      reason: expect.stringContaining('mayfly.tools'),
    })
    expect(h.runGuard(initial, 'get_goal')).toMatchObject({
      reason: expect.stringContaining('human-initiated /goal'),
    })

    // Settings fallback order: describe throws -> toolsSettingsSource -> settings.get -> defaults
    h.setThrowDescribe(true)
    const unregisterSource = h.coordinator.registerToolsSettingsSource(() => ({ todo: true, web: false }))
    expect(h.coordinator.readToolModules()).toEqual({
      ...DEFAULT_MAYFLY_TOOL_MODULES,
      todo: true,
      web: false,
    })
    // Registering another source then calling old unregister keeps new source intact
    const unregisterSecond = h.coordinator.registerToolsSettingsSource(() => 'not-a-record')
    unregisterSource()
    h.setGetSettingsValue({ tools: { schedule: false, web: true } })
    expect(h.coordinator.readToolModules()).toEqual({
      ...DEFAULT_MAYFLY_TOOL_MODULES,
      schedule: false,
      web: true,
    })
    unregisterSecond()
    h.setGetSettingsValue(undefined)
    expect(h.coordinator.readToolModules()).toEqual(DEFAULT_MAYFLY_TOOL_MODULES)

    // Re-sync with undefined namespace refreshes all agents
    h.emit('settings/document-updated', undefined)
    expect(initial.deniedTools.has('todo_write')).toBe(false)
  })

  it('enforces Plan <-> Goal mutual exclusion, active /goal visibility, and prompt assembly sync', async () => {
    const h = await createHarness()
    activeContexts.push(h.ctx)
    const root = h.registerAgent(makeAgent({ id: 'root-goal', preset: 'mayfly-standard' }))
    h.emit('agent/created', { agent: root })

    // Default state: tool:goal and team:policy are dropped from system prompt
    const baseSections = [
      { name: 'persona:prefix', text: 'Persona' },
      { name: 'tool:goal', text: 'Use create_goal to start a goal.' },
      { name: 'team:policy', text: 'Team policy' },
      { name: 'tool:schedule', text: 'Schedule policy' },
      { name: 'tool:web_search', text: 'Web search policy' },
      { name: 'tool:web_fetch', text: 'Web fetch policy' },
      { name: 'tool:workflow', text: 'Workflow policy' },
    ]
    const defaultAssembled = await h.runAssemble(root, baseSections)
    expect(defaultAssembled.sections.map(s => s.name)).toEqual([
      'persona:prefix',
      'tool:schedule',
      'tool:web_search',
      'tool:web_fetch',
      'tool:workflow',
    ])

    // Activate human /goal -> get_goal + update_goal appear, create_goal stays hidden, tool:goal rewritten
    h.goalByAgent.set('root-goal', { phase: 'active', activation: 'armed' })
    h.emit('goal/changed', { agent: root })
    expect(root.deniedTools.has('create_goal')).toBe(true)
    expect(root.deniedTools.has('get_goal')).toBe(false)
    expect(root.deniedTools.has('update_goal')).toBe(false)

    const activeGoalAssembled = await h.runAssemble(root, baseSections)
    const goalSection = activeGoalAssembled.sections.find(s => s.name === 'tool:goal')
    expect(goalSection?.text).toBe(MAYFLY_STANDARD_ACTIVE_GOAL_GUIDANCE)
    expect(goalSection?.text).not.toContain('create_goal')

    // Entering Plan mode disarms armed goal, keeps tool schemas stable (no tool-removal cache break),
    // blocks todo_write + goal tools via guard, and drops tool:goal & todo guidance
    root.setPlanState({ active: true })
    h.emit('session/event', root.session, { type: 'plan/mode', data: { active: true } })
    expect(h.disarmSpy).toHaveBeenCalledWith(root)
    expect(root.deniedTools.has('todo_write')).toBe(false)
    expect(root.deniedTools.has('get_goal')).toBe(false)
    expect(root.deniedTools.has('update_goal')).toBe(false)
    expect(h.runGuard(root, 'todo_write')).toMatchObject({ reason: expect.stringContaining('exit_plan_mode') })
    expect(h.runGuard(root, 'get_goal')).toMatchObject({ reason: expect.stringContaining('Plan mode') })

    const planAssembled = await h.runAssemble(root, baseSections)
    expect(planAssembled.sections.some(s => s.name === 'tool:goal')).toBe(false)

    // Exiting Plan mode restores todo_write and goal tools (blocked phase also counts as active)
    root.setPlanState({ active: false, pending: false })
    h.goalByAgent.set('root-goal', { phase: 'blocked', activation: 'disarmed' })
    h.emit('session/event', root.session, { type: 'plan/mode', data: { active: false } })
    expect(h.runGuard(root, 'todo_write')).toBeUndefined()
    expect(h.runGuard(root, 'get_goal')).toBeUndefined()
    expect(h.runGuard(root, 'update_goal')).toBeUndefined()

    // Completed goal keeps already-revealed goal tools in schema (no tool-removal cache rebase)
    // while blocking execution via tools.guard and dropping tool:goal prompt section
    h.goalByAgent.set('root-goal', { phase: 'completed', activation: 'disarmed' })
    h.emit('session/event', root.session, { type: 'goal/change' })
    expect(root.deniedTools.has('get_goal')).toBe(false)
    expect(root.deniedTools.has('update_goal')).toBe(false)
    expect(h.runGuard(root, 'get_goal')).toMatchObject({ reason: expect.stringContaining('human-initiated /goal') })
    expect(h.runGuard(root, 'update_goal')).toMatchObject({ reason: expect.stringContaining('human-initiated /goal') })
    const completedAssembled = await h.runAssemble(root, baseSections)
    expect(completedAssembled.sections.some(s => s.name === 'tool:goal')).toBe(false)

    // Explicitly disabling tools.goal hides get_goal/update_goal from schema too
    h.setDescribedSettings([{ ns: 'mayfly', value: { tools: { goal: false } } }])
    h.emit('settings/document-updated', 'mayfly')
    expect(root.deniedTools.has('get_goal')).toBe(true)
    expect(root.deniedTools.has('update_goal')).toBe(true)

    // Disable schedule/web via settings -> prompt assembly also drops tool:schedule and tool:web_*
    h.setDescribedSettings([{ ns: 'mayfly', value: { tools: { schedule: false, web: false } } }])
    h.emit('settings/document-updated', 'mayfly')
    const strippedAssembled = await h.runAssemble(root, baseSections)
    expect(strippedAssembled.sections.map(s => s.name)).toEqual(['persona:prefix', 'tool:workflow'])
  })

  it('isolates subagent/worker tools across mayfly-standard and Swarm sessions and resolves ancestors safely', async () => {
    const h = await createHarness()
    activeContexts.push(h.ctx)

    // mayfly-standard root + child + grandchild
    const stdRoot = h.registerAgent(makeAgent({ id: 'std-root', preset: 'mayfly-standard' }))
    const stdChild = h.registerAgent(makeAgent({
      id: 'std-child',
      origin: 'subagent',
      parentSession: 'std-root',
    }))
    const stdGrandchild = h.registerAgent(makeAgent({
      id: 'std-grand',
      parentSession: 'std-child',
    }))
    h.emit('agent/created', { agent: stdRoot })
    h.emit('agent/created', { agent: stdChild })
    h.emit('agent/created', { agent: stdGrandchild })

    for (const toolName of MAYFLY_TOOL_GROUPS.workerDenied) {
      expect(stdChild.deniedTools.has(toolName)).toBe(true)
      expect(stdGrandchild.deniedTools.has(toolName)).toBe(true)
    }
    expect(stdChild.deniedTools.has('web_search')).toBe(false)
    expect(h.runGuard(stdChild, 'todo_write')).toMatchObject({
      reason: expect.stringContaining('worker subagents'),
    })
    const workerAssembled = await h.runAssemble(stdChild, [
      { name: 'persona:prefix', text: 'Worker' },
      { name: 'tool:goal', text: 'Goal' },
      { name: 'team:policy', text: 'Team' },
      { name: 'tool:workflow', text: 'Workflow' },
    ])
    expect(workerAssembled.sections.map(s => s.name)).toEqual(['persona:prefix'])

    // Disabling web strips web_* from mayfly-standard workers too
    h.setDescribedSettings([{ ns: 'mayfly', value: { tools: { web: false } } }])
    h.emit('settings/document-updated', 'mayfly')
    expect(stdChild.deniedTools.has('web_search')).toBe(true)
    expect(stdChild.deniedTools.has('web_fetch')).toBe(true)

    // Non-mayfly-standard root without Swarm is untouched
    const ordinaryRoot = h.registerAgent(makeAgent({ id: 'ord-root', preset: 'standard' }))
    const ordinaryChild = h.registerAgent(makeAgent({
      id: 'ord-child',
      origin: 'subagent',
      parentSession: 'ord-root',
    }))
    h.emit('agent/created', { agent: ordinaryRoot })
    h.emit('agent/created', { agent: ordinaryChild })
    expect(ordinaryRoot.deniedTools.size).toBe(0)
    expect(ordinaryChild.deniedTools.size).toBe(0)
    const untouched = await h.runAssemble(ordinaryRoot, [
      { name: 'tool:goal', text: 'Keep goal' },
      { name: 'team:policy', text: 'Keep team' },
    ])
    expect(untouched.sections.map(s => s.name)).toEqual(['tool:goal', 'team:policy'])
    const guidance = h.sectionSpecs.find(s => s.name === MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION)!
    expect(typeof guidance.text === 'function' ? guidance.text({ agent: ordinaryRoot }) : '').toBe('')
    expect(typeof guidance.text === 'function' ? guidance.text({ agent: stdChild }) : '').toBe('')

    // Enabling Swarm on ordinaryChild strips worker tools and drops team:policy
    h.swarmSessions.add('ord-child')
    h.coordinator.syncSessionTree('ord-root')
    expect(ordinaryChild.deniedTools.has('workflow')).toBe(true)
    expect(ordinaryChild.deniedTools.has('todo_write')).toBe(true)
    expect(ordinaryChild.deniedTools.has('web_search')).toBe(false)

    // Switching preset via agent-preset/selected syncs agent
    ;(ordinaryRoot.session.header as { agentPreset?: string }).agentPreset = 'mayfly-standard'
    h.emit('agent-preset/selected', 'ord-root')
    expect(ordinaryRoot.deniedTools.has('create_goal')).toBe(true)

    // Cycle in parentSession chain and missing parent session are handled safely
    const cycA = h.registerAgent(makeAgent({ id: 'cyc-a', origin: 'subagent', parentSession: 'cyc-b' }))
    const cycB = h.registerAgent(makeAgent({ id: 'cyc-b', origin: 'subagent', parentSession: 'cyc-a' }))
    const orphan = h.registerAgent(makeAgent({ id: 'orphan-1', origin: 'subagent', parentSession: 'missing-parent' }))
    h.resolveRootSessionId.mockReturnValueOnce('std-root')
    h.coordinator.syncAgent(cycA)
    h.coordinator.syncAgent(cycB)
    h.coordinator.syncAgent(orphan)
    h.coordinator.syncSessionTree('std-root')
  })

  it('falls back to durable projections, tolerates failing services, and cleans up on disposal', async () => {
    const h = await createHarness({ throwSectionOrder: true })
    activeContexts.push(h.ctx)

    // Fallback order when getSectionOrder throws
    const guidance = h.sectionSpecs.find(s => s.name === MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION)!
    expect(guidance.order).toBe(50)

    const fallbackAgent = h.registerAgent(makeAgent({
      id: 'fb-root',
      preset: 'mayfly-standard',
      availableTools: ['todo_write', 'create_goal', 'get_goal', 'update_goal'],
      throwRestrictOn: ['create_goal'],
      throwDispose: true,
    }))
    // Services throw -> fallback to durable projections
    fallbackAgent.setThrowPlan(true)
    h.setThrowGoalGet(true)
    h.projectionValues.set('fb-root', {
      plan: { active: false, pending: true },
      goal: { current: { goal: { phase: 'active' } } },
    })
    h.emit('agent/created', { agent: fallbackAgent })
    // pending && !active => planActive = true => todo_write is guarded (not removed from schema);
    // never-revealed goal tools stay hidden and guarded
    expect(fallbackAgent.deniedTools.has('todo_write')).toBe(false)
    expect(fallbackAgent.deniedTools.has('get_goal')).toBe(true)
    expect(h.runGuard(fallbackAgent, 'todo_write')).toMatchObject({ reason: expect.stringContaining('Plan mode') })
    expect(h.runGuard(fallbackAgent, 'get_goal')).toMatchObject({ reason: expect.stringContaining('Plan mode') })

    // Explicit `wanted: false` overrides active/pending; non-nested goal projection also works
    h.projectionValues.set('fb-root', {
      plan: { active: true, pending: true, wanted: false },
      goal: { goal: { phase: 'active' } },
    })
    h.emit('session/event', fallbackAgent.session, { type: 'team/mode' })
    expect(fallbackAgent.deniedTools.has('todo_write')).toBe(false)
    expect(fallbackAgent.deniedTools.has('get_goal')).toBe(false)
    expect(h.runGuard(fallbackAgent, 'todo_write')).toBeUndefined()
    expect(h.runGuard(fallbackAgent, 'get_goal')).toBeUndefined()

    // Throwing projection and throwing disarm are swallowed cleanly
    h.setThrowProjection(true)
    h.setThrowGoalGet(false)
    h.goalByAgent.set('fb-root', { phase: 'active', activation: 'armed' })
    h.setThrowGoalDisarm(true)
    h.emit('session/event', fallbackAgent.session, { type: 'plan/mode', data: { active: true } })
    h.emit('session/event', fallbackAgent.session, { type: 'unrelated/event' })
    h.emit('session/event', {}, { type: 'plan/mode', data: { active: true } })
    h.emit('session/event', { id: 'missing-session' }, { type: 'plan/mode', data: { active: true } })

    // Agent without tools service is skipped safely
    const noTools = h.registerAgent(makeAgent({ id: 'no-tools', preset: 'mayfly-standard', omitToolsService: true }))
    h.coordinator.syncAgent(noTools)

    // Agent disposal clears restrictions
    h.emit('agent/disposed', { agent: fallbackAgent })
    expect(fallbackAgent.restrictDisposers.some(fn => fn.mock.calls.length > 0)).toBe(true)

    // Re-sync before fiber unload to test unload cleanup
    h.setThrowProjection(false)
    h.goalByAgent.set('fb-root', undefined)
    h.coordinator.syncAgent(fallbackAgent)
    const disposerSnapshot = [...fallbackAgent.restrictDisposers]

    await h.ctx.fiber.dispose()
    for (const d of disposerSnapshot) expect(d).toHaveBeenCalled()

    // Post-disposal calls are strict no-ops
    expect(h.runGuard(fallbackAgent, 'create_goal')).toBeUndefined()
    expect(await h.runAssemble(fallbackAgent, [{ name: 'tool:goal', text: 'raw' }])).toEqual({
      sections: [{ name: 'tool:goal', text: 'raw' }],
      contexts: [],
      variables: {},
    })
    h.coordinator.syncAllAgents()
    h.coordinator.syncSessionTree('fb-root')
    h.coordinator.syncAgent(fallbackAgent)
  })

  it('handles missing optional services (no getSectionOrder, no tools.guard)', async () => {
    const h = await createHarness({ omitSectionOrder: true, omitGuard: true })
    activeContexts.push(h.ctx)
    const guidance = h.sectionSpecs.find(s => s.name === MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION)!
    expect(guidance.order).toBe(50)
    expect(h.runGuard(undefined, 'create_goal')).toBeUndefined()
  })

  it('governs mayfly-cloud identically to mayfly-standard (live tools, human /goal, Plan guard, worker stripping)', async () => {
    const cloudRoot = makeAgent({ id: 'cloud-root', preset: 'mayfly-cloud' })
    const h = await createHarness({ initialAgents: [cloudRoot] })
    activeContexts.push(h.ctx)

    // Default mayfly-cloud hides create_goal, inactive get_goal/update_goal, and team_task_* while keeping todo/schedule/web
    expect([...cloudRoot.deniedTools].sort()).toEqual([
      'create_goal',
      'get_goal',
      'team_task_create',
      'team_task_get',
      'team_task_list',
      'team_task_update',
      'update_goal',
    ])
    expect(h.runGuard(cloudRoot, 'create_goal')).toMatchObject({
      reason: expect.stringContaining('in mayfly-cloud'),
    })
    expect(h.runGuard(cloudRoot, 'team_task_create')).toMatchObject({
      reason: expect.stringContaining('in mayfly-cloud'),
    })

    // Live mayfly.tools toggles disable todo/schedule/web and filter matching prompt sections
    const unregister = h.coordinator.registerToolsSettingsSource(() => ({
      todo: false, schedule: false, web: false, goal: true, swarm: true,
    }))
    h.emit('settings/document-updated', 'mayfly')
    expect(cloudRoot.deniedTools.has('todo_write')).toBe(true)
    expect(cloudRoot.deniedTools.has('schedule_create')).toBe(true)
    expect(cloudRoot.deniedTools.has('web_search')).toBe(true)
    const filtered = await h.runAssemble(cloudRoot, [
      { name: 'tool:schedule', text: 'sched' },
      { name: 'tool:web_search', text: 'ws' },
      { name: 'tool:web_fetch', text: 'wf' },
      { name: 'team:policy', text: 'team' },
      { name: 'tool:goal', text: 'raw goal' },
    ])
    expect(filtered.sections).toEqual([])
    unregister()

    // Human /goal activates get_goal/update_goal and rewrites tool:goal; entering Plan guards without removing from schema
    h.emit('settings/document-updated', 'mayfly')
    h.goalByAgent.set('cloud-root', { phase: 'active', activation: 'armed' })
    h.emit('goal/changed', { agent: cloudRoot })
    expect(cloudRoot.deniedTools.has('get_goal')).toBe(false)
    expect(cloudRoot.deniedTools.has('update_goal')).toBe(false)
    expect(cloudRoot.deniedTools.has('create_goal')).toBe(true)
    const activeGoalPrompt = await h.runAssemble(cloudRoot, [{ name: 'tool:goal', text: 'raw' }])
    expect(activeGoalPrompt.sections[0]?.text).toBe(MAYFLY_STANDARD_ACTIVE_GOAL_GUIDANCE)

    cloudRoot.setPlanState({ active: true })
    h.emit('session/event', cloudRoot.session, { type: 'plan/mode', data: { active: true } })
    expect(h.disarmSpy).toHaveBeenCalledWith(cloudRoot)
    expect(cloudRoot.deniedTools.has('get_goal')).toBe(false)
    expect(cloudRoot.deniedTools.has('todo_write')).toBe(false)
    expect(h.runGuard(cloudRoot, 'get_goal')).toMatchObject({ reason: expect.stringContaining('Plan mode') })
    expect(h.runGuard(cloudRoot, 'todo_write')).toMatchObject({ reason: expect.stringContaining('Plan mode') })

    // Worker subagent under mayfly-cloud gets full workerDenied stripping
    const cloudWorker = h.registerAgent(makeAgent({
      id: 'cloud-worker-1',
      preset: 'mayfly-cloud',
      origin: 'subagent',
      parentSession: 'cloud-root',
    }))
    h.emit('agent/created', { agent: cloudWorker })
    for (const tool of MAYFLY_TOOL_GROUPS.workerDenied) {
      expect(cloudWorker.deniedTools.has(tool)).toBe(true)
    }
  })
})
