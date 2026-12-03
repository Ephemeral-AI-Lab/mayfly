/**
 * Dynamic tool-module composition, role isolation, mutual-exclusion fences, and
 * synchronized system-prompt filtering for managed Mayfly presets
 * (`mayfly-standard`, `mayfly-cloud`) and Swarm workers.
 *
 * Keeps managed Mayfly presets focused on their currently enabled tools:
 * - Optional modules (`todo`, `schedule`, `web`, `goal`, `swarm`) follow live
 *   `mayfly.tools` settings.
 * - `create_goal` is always hidden on managed presets; `get_goal` and
 *   `update_goal` (and a rewritten `tool:goal` prompt section) appear only when
 *   a human-initiated `/goal` is active and not in Plan mode.
 * - `todo_write` is guarded whenever Plan mode is active or `tools.todo` is off.
 * - Agent Teams tools and `team:policy` are suppressed on managed presets and
 *   whenever Swarm Mode is active.
 * - Subagents / Swarm workers never receive top-level `todo`, `schedule`,
 *   `goal`, `plan`, `ask_user_question`, `team`, or `workflow` tools.
 *
 * @module @ephemeral-ai/mayfly-host/remote/tool-policy
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ToolExecution, ToolGuardDenial } from '@deepseek-ai/dsh-tools'
import { MAYFLY_CLOUD_PRESET_ID, MAYFLY_STANDARD_PRESET_ID, resolveSwarmSessionPreset } from '../sandbox/swarm.ts'

/** Managed Mayfly presets governed by composable `mayfly.tools` switches and pure Swarm collaboration. */
export const MAYFLY_MANAGED_PRESET_IDS = Object.freeze([
  MAYFLY_STANDARD_PRESET_ID,
  MAYFLY_CLOUD_PRESET_ID,
] as const)

/** Live composable tool-module switches persisted under `mayfly.tools`. */
export interface MayflyToolModulesConfig {
  readonly todo: boolean
  readonly schedule: boolean
  readonly web: boolean
  readonly goal: boolean
  readonly swarm: boolean
}

/** Default composable tool-module configuration for `mayfly-standard`. */
export const DEFAULT_MAYFLY_TOOL_MODULES: MayflyToolModulesConfig = Object.freeze({
  todo: true,
  schedule: true,
  web: true,
  goal: true,
  swarm: true,
})

/** Canonical tool names controlled by each composable module or mode. */
export const MAYFLY_TOOL_GROUPS = Object.freeze({
  todo: Object.freeze(['todo_write'] as const),
  schedule: Object.freeze(['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'] as const),
  web: Object.freeze(['web_search', 'web_fetch'] as const),
  goal: Object.freeze(['get_goal', 'create_goal', 'update_goal'] as const),
  team: Object.freeze(['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'] as const),
  workerDenied: Object.freeze([
    'todo_write',
    'schedule_create',
    'schedule_list',
    'schedule_view',
    'schedule_edit',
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
  ] as const),
})

/** Dynamic prompt section describing active `mayfly-standard` optional tools. */
export const MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION = 'mayfly:standard-tool-guidance'

/** Rewritten `tool:goal` section emitted only while a human `/goal` is active on `mayfly-standard`. */
export const MAYFLY_STANDARD_ACTIVE_GOAL_GUIDANCE =
  'A human-initiated session goal is active. Use `get_goal` to read the exact id and revision before calling `update_goal`. After session resume or fork, when an active goal is disarmed and the user asks to continue, use `update_goal` with action `resume` to rearm it. Mark `complete` only when the objective is actually achieved. Mark `blocked` only after the same concrete blocking condition persists across consecutive goal rounds and report it in `blocked_reason`; difficulty, uncertainty, or remaining useful work is not blocked.'

interface MayflyToolPolicyOptions {
  readonly isSwarmEnabled: (sessionId: string) => boolean
  readonly resolveRootSessionId?: (sessionId: string) => string | undefined
}

interface SessionHeaderLike {
  readonly origin?: string
  readonly parentSession?: string
  readonly agentPreset?: string
}

interface AgentsServiceLike {
  get?(id: SessionId): Agent | undefined
  list?(): readonly Agent[]
}

interface SessionsServiceLike {
  get?(id: SessionId): Session | undefined
}

interface PlanModeLike {
  get?(agent: Agent): { readonly active?: boolean, readonly pending?: boolean } | undefined
}

interface GoalsServiceLike {
  get?(agent: Agent): { readonly phase?: string, readonly activation?: string } | undefined
  disarm?(agent: Agent): unknown
}

interface SessionProjectionsLike {
  snapshot?(session: Session, keys: readonly string[]): { readonly values?: Readonly<Record<string, unknown>> } | undefined
}

interface RestrictableToolsLike {
  get?: (name: string, scope?: unknown) => unknown
  restrict?: (spec: { readonly deny: readonly string[] }) => () => void
  guard?: (fn: (exec: Readonly<ToolExecution>) => string | ToolGuardDenial | undefined) => () => void
}

interface PromptSectionEntry {
  readonly name: string
  readonly text: string
  readonly interpolate?: boolean
}

interface PromptPresentationLike {
  readonly sections: readonly PromptSectionEntry[]
  readonly contexts: readonly unknown[]
  readonly variables: Readonly<Record<string, unknown>>
}

interface SystemPromptLike {
  section(spec: {
    readonly name: string
    readonly order: number
    readonly interpolate?: boolean
    readonly text: string | ((ctx: { readonly agent?: Agent }) => string)
  }): () => void
  getSectionOrder?(anchor: string): number
}

interface EvaluatedAgentPolicy {
  readonly active: boolean
  readonly presetId: string | undefined
  readonly isManagedPreset: boolean
  readonly isSubagent: boolean
  readonly isSwarmActive: boolean
  readonly planActive: boolean
  readonly hasActiveGoal: boolean
  readonly modules: MayflyToolModulesConfig
  /** Tools omitted from the model-visible tool catalog via `agentTools.restrict`. */
  readonly hiddenTools: ReadonlySet<string>
  /** Superset of `hiddenTools` blocked at execution time via `tools.guard` without triggering mid-session `tool-removal` cache rebases. */
  readonly guardedTools: ReadonlySet<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readBoolean(record: Record<string, unknown> | undefined, key: string, fallback: boolean): boolean {
  const value = record?.[key]
  return typeof value === 'boolean' ? value : fallback
}

function isSubagentAgent(agent: Agent): boolean {
  const header = (agent.session as { readonly header?: SessionHeaderLike } | undefined)?.header
  return header?.origin === 'subagent' || (typeof header?.parentSession === 'string' && header.parentSession !== '')
}

/**
 * Fiber-owned coordinator synchronizing `mayfly.tools` settings, on-demand
 * `/plan` / `/goal` / `/swarm` visibility, worker tool stripping, and aligned
 * system-prompt sections across live Host Agents.
 */
export class MayflyToolPolicyCoordinator {
  private readonly ctx: Context
  private readonly options: MayflyToolPolicyOptions
  private readonly restrictions = new Map<string, { readonly key: string, readonly disposers: Array<() => void> }>()
  /** Agents whose `/goal` tools were already added mid-session; retained in schema to avoid `tool-removal` KV cache rebases when the goal finishes. */
  private readonly revealedGoalAgents = new Set<string>()
  private toolsSettingsSource: (() => unknown) | undefined
  private disposed = false

  constructor(ctx: Context, options: MayflyToolPolicyOptions) {
    this.ctx = ctx
    this.options = options

    const initialAgents = ctx.get('agents') as AgentsServiceLike | undefined
    if (typeof initialAgents?.list === 'function') {
      for (const agent of initialAgents.list()) {
        this.syncAgent(agent)
      }
    }

    ctx.inject(['systemPrompt'], promptCtx => {
      const sp = promptCtx.get('systemPrompt') as SystemPromptLike
      let order = 50
      if (typeof sp.getSectionOrder === 'function') {
        try {
          order = sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') + 50
        } catch {
          order = 50
        }
      }
      promptCtx.effect(() => sp.section({
        name: MAYFLY_STANDARD_TOOL_GUIDANCE_SECTION,
        order,
        interpolate: false,
        text: ({ agent }) => {
          if (this.disposed || agent === undefined) return ''
          const policy = this.evaluateAgent(agent)
          if (!policy.isManagedPreset || policy.isSubagent) return ''
          if (!policy.guardedTools.has('todo_write')) {
            return 'Use `todo_write` to track concrete multi-step implementation progress; skip it for trivial single-step requests.'
          }
          return ''
        },
      }))
    })

    ctx.inject(['tools'], toolCtx => {
      const tools = toolCtx.get('tools') as RestrictableToolsLike | undefined
      if (typeof tools?.guard !== 'function') return
      toolCtx.effect(() => tools.guard!(exec => {
        if (this.disposed || exec.agent === undefined) return undefined
        const policy = this.evaluateAgent(exec.agent)
        if (!policy.active || !policy.guardedTools.has(exec.name)) return undefined
        return {
          reason: this.denialReason(exec.name, policy),
          info: { name: 'MayflyToolPolicyError', code: 'MAYFLY_TOOL_POLICY_DENIED' },
        }
      }))
    })

    ctx.effect(() => {
      const cleanups: Array<() => void> = []
      const onEvent = (ctx as unknown as {
        on?: (name: string, listener: (...args: unknown[]) => unknown) => () => void
      }).on

      if (typeof onEvent === 'function') {
        cleanups.push(onEvent.call(
          ctx,
          'system-prompt/assemble',
          async (_assembly: unknown, rawContext: unknown, rawNext: unknown) => {
            const next = rawNext as () => Promise<PromptPresentationLike>
            const presentation = await next()
            const agent = (rawContext as { readonly agent?: Agent } | undefined)?.agent
            if (this.disposed || agent === undefined) return presentation
            const policy = this.evaluateAgent(agent)
            if (!policy.active) return presentation
            return this.filterPromptPresentation(presentation, policy)
          },
        ))
        cleanups.push(onEvent.call(ctx, 'agent/created', (payload: unknown) => {
          const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
          if (agent !== undefined) this.syncAgent(agent)
        }))
        cleanups.push(onEvent.call(ctx, 'agent/disposed', (payload: unknown) => {
          const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
          if (agent !== undefined) {
            const id = String(agent.id)
            this.revealedGoalAgents.delete(id)
            this.clearAgent(id)
          }
        }))
        cleanups.push(onEvent.call(ctx, 'agent-preset/selected', (sessionId: unknown) => {
          if (typeof sessionId === 'string') this.syncSessionById(sessionId)
        }))
        cleanups.push(onEvent.call(ctx, 'goal/changed', (payload: unknown) => {
          const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
          if (agent !== undefined) {
            this.syncAgent(agent)
          }
        }))
        cleanups.push(onEvent.call(ctx, 'session/event', (session: unknown, event: unknown) => {
          const type = (event as { readonly type?: unknown } | undefined)?.type
          if (type !== 'plan/mode' && type !== 'goal/change' && type !== 'team/mode') return
          const sessionId = (session as { readonly id?: unknown } | undefined)?.id
          if (typeof sessionId !== 'string') return
          if (type === 'plan/mode') {
            const active = (event as { readonly data?: { readonly active?: unknown } }).data?.active === true
            if (active) this.disarmGoalForPlan(sessionId)
          }
          this.syncSessionTree(sessionId)
        }))
        cleanups.push(onEvent.call(ctx, 'settings/document-updated', (ns: unknown) => {
          if (ns === 'mayfly' || ns === undefined) {
            this.syncAllAgents()
          }
        }))
      }

      return () => {
        this.disposed = true
        for (const cleanup of cleanups.splice(0).reverse()) cleanup()
        for (const entry of this.restrictions.values()) {
          for (const dispose of entry.disposers) {
            try { dispose() } catch { /* Agent scope may already be disposed. */ }
          }
        }
        this.restrictions.clear()
        this.revealedGoalAgents.clear()
      }
    })
  }

  /** Register the live `mayfly-settings` reader for `mayfly.tools`. */
  registerToolsSettingsSource(reader: () => unknown): () => void {
    this.toolsSettingsSource = reader
    this.syncAllAgents()
    return () => {
      if (this.toolsSettingsSource === reader) {
        this.toolsSettingsSource = undefined
      }
    }
  }

  /** Read the current effective `mayfly.tools` module switches. */
  readToolModules(): MayflyToolModulesConfig {
    let rawTools: Record<string, unknown> | undefined
    const settingsSvc = this.ctx.get('settings') as {
      describe?: (opts?: { readonly redactSecrets?: boolean }) => ReadonlyArray<{ readonly ns: unknown, readonly value?: unknown }>
      get?: (key: string) => unknown
    } | undefined
    if (typeof settingsSvc?.describe === 'function') {
      try {
        const entry = settingsSvc.describe({ redactSecrets: true }).find(item => String(item.ns) === 'mayfly')
        if (isRecord(entry?.value) && isRecord(entry.value['tools'])) {
          rawTools = entry.value['tools']
        }
      } catch {
        // Fallback to registered config source below.
      }
    }
    if (rawTools === undefined && this.toolsSettingsSource !== undefined) {
      const fromSource = this.toolsSettingsSource()
      if (isRecord(fromSource)) {
        rawTools = fromSource
      }
    }
    if (rawTools === undefined && typeof settingsSvc?.get === 'function') {
      const fromGet = settingsSvc.get('mayfly')
      if (isRecord(fromGet) && isRecord(fromGet['tools'])) {
        rawTools = fromGet['tools']
      }
    }
    if (rawTools === undefined) {
      return DEFAULT_MAYFLY_TOOL_MODULES
    }
    return Object.freeze({
      todo: readBoolean(rawTools, 'todo', DEFAULT_MAYFLY_TOOL_MODULES.todo),
      schedule: readBoolean(rawTools, 'schedule', DEFAULT_MAYFLY_TOOL_MODULES.schedule),
      web: readBoolean(rawTools, 'web', DEFAULT_MAYFLY_TOOL_MODULES.web),
      goal: readBoolean(rawTools, 'goal', DEFAULT_MAYFLY_TOOL_MODULES.goal),
      swarm: readBoolean(rawTools, 'swarm', DEFAULT_MAYFLY_TOOL_MODULES.swarm),
    })
  }

  /** Recompute tool restrictions for every live Agent (e.g. after Swarm or settings toggle). */
  syncAllAgents(): void {
    if (this.disposed) return
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    if (typeof agents?.list !== 'function') return
    for (const agent of agents.list()) {
      this.syncAgent(agent)
    }
  }

  /** Recompute tool restrictions for one Session and any live descendants. */
  syncSessionTree(rootSessionId: string): void {
    if (this.disposed) return
    this.syncSessionById(rootSessionId)
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    if (typeof agents?.list !== 'function') return
    for (const agent of agents.list()) {
      if (String(agent.id) === rootSessionId) continue
      if (this.hasAncestor(agent.session, rootSessionId)) {
        this.syncAgent(agent)
      }
    }
  }

  /** Recompute tool restrictions for one exact live Agent. */
  syncAgent(agent: Agent): void {
    if (this.disposed) return
    const keyId = String(agent.id)
    const policy = this.evaluateAgent(agent)
    const sortedHidden = [...policy.hiddenTools].sort()
    const nextSignature = sortedHidden.join('\0')
    const existing = this.restrictions.get(keyId)
    if (existing !== undefined && existing.key === nextSignature) return

    this.clearAgent(keyId)
    if (!policy.active || sortedHidden.length === 0) return

    const agentCtx = (agent as unknown as {
      readonly ctx?: { readonly tools?: RestrictableToolsLike, readonly get?: (name: string) => unknown }
    }).ctx
    const agentTools = agentCtx?.tools ?? (typeof agentCtx?.get === 'function' ? agentCtx.get('tools') as RestrictableToolsLike | undefined : undefined)
    if (typeof agentTools?.restrict !== 'function') return

    const disposers: Array<() => void> = []
    for (const toolName of sortedHidden) {
      if (typeof agentTools.get === 'function' && agentTools.get(toolName, agent) === undefined) {
        continue
      }
      try {
        disposers.push(agentTools.restrict({ deny: [toolName] }))
      } catch {
        // Scope-local or absent tool in this preset; safe to skip.
      }
    }
    if (disposers.length > 0) {
      this.restrictions.set(keyId, { key: nextSignature, disposers })
    }
  }

  /** Evaluate the complete effective tool-policy decision for one live Agent. */
  evaluateAgent(agent: Agent): EvaluatedAgentPolicy {
    const sessionId = String(agent.id)
    const isSubagent = isSubagentAgent(agent)
    const rootId = isSubagent
      ? (this.resolveRootId(agent.session) ?? this.options.resolveRootSessionId?.(sessionId))
      : sessionId
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    const rootAgent = rootId !== undefined && rootId !== sessionId
      ? agents?.get?.(SessionId(rootId))
      : agent
    const presetId = resolveSwarmSessionPreset(
      this.ctx,
      rootId ?? sessionId,
      rootAgent ?? agent,
    )
    const isManagedPreset = presetId !== undefined && (MAYFLY_MANAGED_PRESET_IDS as readonly string[]).includes(presetId)
    const isSwarmActive = this.options.isSwarmEnabled(sessionId)
    const modules = this.readToolModules()
    const planActive = !isSubagent && this.isPlanActive(agent)
    const hasActiveGoal = !isSubagent && this.hasActiveGoal(agent)

    const hidden = new Set<string>()
    const guarded = new Set<string>()
    const hideAndGuard = (name: string): void => {
      hidden.add(name)
      guarded.add(name)
    }

    if (isSubagent && (isManagedPreset || isSwarmActive)) {
      for (const name of MAYFLY_TOOL_GROUPS.workerDenied) hideAndGuard(name)
      if (isManagedPreset && !modules.web) {
        for (const name of MAYFLY_TOOL_GROUPS.web) hideAndGuard(name)
      }
    } else if (!isSubagent && isManagedPreset) {
      hideAndGuard('create_goal')
      for (const name of MAYFLY_TOOL_GROUPS.team) hideAndGuard(name)
      if (!modules.todo) {
        for (const name of MAYFLY_TOOL_GROUPS.todo) hideAndGuard(name)
      }
      if (!modules.schedule) {
        for (const name of MAYFLY_TOOL_GROUPS.schedule) hideAndGuard(name)
      }
      if (!modules.web) {
        for (const name of MAYFLY_TOOL_GROUPS.web) hideAndGuard(name)
      }
      if (modules.goal && hasActiveGoal && !planActive) {
        this.revealedGoalAgents.add(sessionId)
      }
      if (!modules.goal) {
        hideAndGuard('get_goal')
        hideAndGuard('update_goal')
      } else if (!hasActiveGoal) {
        guarded.add('get_goal')
        guarded.add('update_goal')
        if (!this.revealedGoalAgents.has(sessionId)) {
          hidden.add('get_goal')
          hidden.add('update_goal')
        }
      }
      // Preserve request-cache stability when toggling Plan mode: block
      // non-planning tools via `tools.guard` instead of emitting `tool-removal`.
      if (planActive) {
        guarded.add('todo_write')
        guarded.add('get_goal')
        guarded.add('update_goal')
        if (!this.revealedGoalAgents.has(sessionId)) {
          hidden.add('get_goal')
          hidden.add('update_goal')
        }
      }
    }

    return {
      active: isManagedPreset || isSwarmActive,
      presetId,
      isManagedPreset,
      isSubagent,
      isSwarmActive,
      planActive,
      hasActiveGoal,
      modules,
      hiddenTools: hidden,
      guardedTools: guarded,
    }
  }

  private filterPromptPresentation(
    presentation: PromptPresentationLike,
    policy: EvaluatedAgentPolicy,
  ): PromptPresentationLike {
    let changed = false
    const sections: PromptSectionEntry[] = []
    for (const section of presentation.sections) {
      if (section.name === 'tool:goal') {
        if (policy.guardedTools.has('get_goal') || policy.isSubagent) {
          changed = true
          continue
        }
        if (policy.isManagedPreset && policy.hiddenTools.has('create_goal')) {
          changed = true
          sections.push({
            ...section,
            text: MAYFLY_STANDARD_ACTIVE_GOAL_GUIDANCE,
            interpolate: false,
          })
          continue
        }
      }
      if (section.name === 'team:policy' && (policy.isManagedPreset || policy.isSwarmActive)) {
        changed = true
        continue
      }
      if (section.name === 'tool:schedule' && policy.guardedTools.has('schedule_create')) {
        changed = true
        continue
      }
      if (section.name === 'tool:web_search' && policy.guardedTools.has('web_search')) {
        changed = true
        continue
      }
      if (section.name === 'tool:web_fetch' && policy.guardedTools.has('web_fetch')) {
        changed = true
        continue
      }
      if (section.name === 'tool:workflow' && policy.guardedTools.has('workflow')) {
        changed = true
        continue
      }
      sections.push(section)
    }
    return changed ? { ...presentation, sections } : presentation
  }

  private denialReason(toolName: string, policy: EvaluatedAgentPolicy): string {
    if (policy.isSubagent) {
      return `Tool "${toolName}" is disabled for worker subagents; focus on your assigned scope.`
    }
    const presetLabel = policy.presetId ?? MAYFLY_STANDARD_PRESET_ID
    if (toolName === 'create_goal') {
      return `Tool "create_goal" is disabled in ${presetLabel}; goals are started explicitly by the user via /goal <prompt>.`
    }
    if (toolName === 'get_goal' || toolName === 'update_goal') {
      if (policy.planActive) {
        return `Tool "${toolName}" is unavailable while Plan mode is active.`
      }
      return `Tool "${toolName}" is only available while a human-initiated /goal is active.`
    }
    if (toolName === 'todo_write' && policy.planActive) {
      return 'Tool "todo_write" is disabled while Plan mode is active; deliver your plan via exit_plan_mode.'
    }
    if ((MAYFLY_TOOL_GROUPS.team as readonly string[]).includes(toolName)) {
      return `Tool "${toolName}" is disabled in ${presetLabel}; use Swarm Mode (/swarm) for multi-agent collaboration.`
    }
    return `Tool "${toolName}" is currently disabled by mayfly.tools settings.`
  }

  private isPlanActive(agent: Agent): boolean {
    const agentCtx = (agent as unknown as { readonly ctx?: { readonly get?: (name: string) => unknown } }).ctx
    const planMode = typeof agentCtx?.get === 'function' ? agentCtx.get('planMode') as PlanModeLike | undefined : undefined
    if (typeof planMode?.get === 'function') {
      try {
        const state = planMode.get(agent)
        if (state !== undefined) {
          if (typeof state.pending === 'boolean') return state.pending
          return state.active === true
        }
      } catch {
        // Fall through to durable projection.
      }
    }
    const projections = this.ctx.get('sessionProjections') as SessionProjectionsLike | undefined
    if (agent.session !== undefined && typeof projections?.snapshot === 'function') {
      try {
        const snap = projections.snapshot(agent.session, ['plan'])?.values?.['plan']
        if (isRecord(snap)) {
          const active = snap['active'] === true
          const pending = snap['pending'] === true
          const wanted = snap['wanted']
          if (typeof wanted === 'boolean') return wanted
          return pending ? !active : active
        }
      } catch {
        // Ignore unavailable plan projection.
      }
    }
    return false
  }

  private hasActiveGoal(agent: Agent): boolean {
    const goals = this.ctx.get('goals') as GoalsServiceLike | undefined
    if (typeof goals?.get === 'function') {
      try {
        const current = goals.get(agent)
        if (current !== undefined) {
          return current.phase === 'active' || current.phase === 'blocked'
        }
        return false
      } catch {
        // Fall through to durable projection.
      }
    }
    const projections = this.ctx.get('sessionProjections') as SessionProjectionsLike | undefined
    if (agent.session !== undefined && typeof projections?.snapshot === 'function') {
      try {
        const snap = projections.snapshot(agent.session, ['goal'])?.values?.['goal']
        if (isRecord(snap)) {
          const inner = isRecord(snap['current']) ? snap['current'] : snap
          const goalObj = isRecord(inner['goal']) ? inner['goal'] : undefined
          const phase = goalObj?.['phase']
          return phase === 'active' || phase === 'blocked'
        }
      } catch {
        // Ignore unavailable goal projection.
      }
    }
    return false
  }

  private disarmGoalForPlan(sessionId: string): void {
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    const agent = agents?.get?.(SessionId(sessionId))
    if (agent === undefined) return
    const goals = this.ctx.get('goals') as GoalsServiceLike | undefined
    if (typeof goals?.get !== 'function' || typeof goals?.disarm !== 'function') return
    try {
      const current = goals.get(agent)
      if (current?.activation === 'armed') {
        goals.disarm(agent)
      }
    } catch {
      // Best-effort disarm when entering plan mode.
    }
  }

  private syncSessionById(sessionId: string): void {
    const agents = this.ctx.get('agents') as AgentsServiceLike | undefined
    const agent = agents?.get?.(SessionId(sessionId))
    if (agent !== undefined) this.syncAgent(agent)
  }

  private resolveRootId(session: Session | undefined): string | undefined {
    const sessions = this.ctx.get('sessions') as SessionsServiceLike | undefined
    const visited = new Set<string>()
    let current = session
    let rootId: string | undefined
    while (current !== undefined) {
      const id = String(current.id)
      if (visited.has(id)) break
      visited.add(id)
      rootId = id
      const parentId = (current.header as SessionHeaderLike | undefined)?.parentSession
      if (typeof parentId !== 'string' || parentId === '') break
      const parent = sessions?.get?.(SessionId(parentId))
      if (parent === undefined) return parentId
      current = parent
    }
    return rootId
  }

  private hasAncestor(session: Session | undefined, ancestorId: string): boolean {
    const sessions = this.ctx.get('sessions') as SessionsServiceLike | undefined
    const visited = new Set<string>()
    let current = session
    while (current !== undefined) {
      const id = String(current.id)
      if (visited.has(id)) return false
      visited.add(id)
      const parentId = (current.header as SessionHeaderLike | undefined)?.parentSession
      if (typeof parentId !== 'string' || parentId === '') return false
      if (parentId === ancestorId) return true
      current = sessions?.get?.(SessionId(parentId))
    }
    return false
  }

  private clearAgent(agentId: string): void {
    const existing = this.restrictions.get(agentId)
    if (existing === undefined) return
    this.restrictions.delete(agentId)
    for (const dispose of existing.disposers) {
      try { dispose() } catch { /* Agent scope may already be disposed. */ }
    }
  }
}
