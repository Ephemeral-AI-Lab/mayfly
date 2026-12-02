/**
 * Synchronizes model-facing `ask_user_question` availability with the native
 * `danger-full-access` permission preset (`sandbox: 'danger-full-access'` and
 * `approval: 'never'`).
 *
 * Native `dsh-permission-presets` governs `ctx.shell` and `ctx.approval`, while
 * `ask_user_question` sits on the independent `ctx.userQuestions` seam. In
 * Mayfly Host presets (`standard`, `mayfly-cordis`, `mayfly-cloud`), hiding and
 * guarding `ask_user_question` whenever a Session enters `danger-full-access`
 * gives autonomous / headless runs the same non-interactive tool surface as
 * native `dsh --profile headless --permission-mode danger-full-access`, while
 * restoring `ask_user_question` immediately if the Session switches back to an
 * interactive preset.
 *
 * @module @ephemeral-ai/mayfly-host/remote/permission-tools
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'

/** Official native `dsh` full-access permission preset name. */
export const DANGER_FULL_ACCESS_PRESET = 'danger-full-access'

/** Interactive user-question tool restricted under `danger-full-access`. */
export const ASK_USER_QUESTION_TOOL = 'ask_user_question'

/** Dynamic systemPrompt section name active only under `danger-full-access`. */
export const DANGER_FULL_ACCESS_PROMPT_SECTION = 'mayfly:danger-full-access'

const DANGER_FULL_ACCESS_PROMPT_TEXT = 'Autonomous permission preset (`danger-full-access`): `ask_user_question` and approval prompts are disabled. Do not ask the user questions or pause for confirmation — inspect the workspace/sandbox and proceed autonomously.'

interface RestrictableToolsLike {
  restrict?: (spec: { readonly deny: readonly string[] }) => () => void
  guard?: (fn: (name: string, args: Record<string, unknown>, exec: { readonly agent?: Agent }) => void) => () => void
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

interface SessionHeaderWithParent {
  readonly parentSession?: string
}

/**
 * Fiber-owned coordinator restricting `ask_user_question` for Sessions running
 * under `danger-full-access` (including their delegated child subagents).
 */
export class DangerFullAccessToolCoordinator {
  private readonly ctx: Context
  private readonly restrictions = new Map<string, () => void>()
  private disposed = false

  constructor(ctx: Context) {
    this.ctx = ctx

    const listAgents = (ctx.agents as { list?: () => readonly Agent[] } | undefined)?.list
    if (typeof listAgents === 'function') {
      for (const agent of listAgents.call(ctx.agents)) {
        this.syncAgent(agent)
      }
    }

    ctx.inject(['systemPrompt'], promptCtx => {
      const sp = promptCtx.get('systemPrompt') as SystemPromptLike
      const order = typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder('TOOL_SUBAGENT') + 12 : 250
      promptCtx.effect(() => sp.section({
        name: DANGER_FULL_ACCESS_PROMPT_SECTION,
        order,
        interpolate: false,
        text: ({ agent }) => (
          !this.disposed && agent !== undefined && this.isDangerFullAccessSession(agent.session)
            ? DANGER_FULL_ACCESS_PROMPT_TEXT
            : ''
        ),
      }))
    })

    ctx.effect(() => {
      const cleanups: Array<() => void> = []
      const onEvent = (ctx as unknown as {
        on?: (name: string, listener: (...args: unknown[]) => void) => () => void
      }).on

      if (typeof onEvent === 'function') {
        cleanups.push(onEvent.call(ctx, 'agent/created', (payload: unknown) => {
          const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
          if (agent !== undefined) this.syncAgent(agent)
        }))
        cleanups.push(onEvent.call(ctx, 'agent/disposed', (payload: unknown) => {
          const agent = (payload as { readonly agent?: Agent } | undefined)?.agent
          if (agent !== undefined) this.clearAgent(String(agent.id))
        }))
        cleanups.push(onEvent.call(ctx, 'session/event', (session: unknown, event: unknown) => {
          const type = (event as { readonly type?: unknown } | undefined)?.type
          if (type !== 'permission/preset' && type !== 'sandbox/mode' && type !== 'approval/policy') return
          const sessionId = (session as { readonly id?: unknown } | undefined)?.id
          if (typeof sessionId === 'string') this.syncSessionTree(sessionId)
        }))
      }

      const tools = ctx.get('tools') as RestrictableToolsLike | undefined
      if (typeof tools?.guard === 'function') {
        cleanups.push(tools.guard((name, _args, exec) => {
          if (
            !this.disposed
            && name === ASK_USER_QUESTION_TOOL
            && exec.agent !== undefined
            && this.isDangerFullAccessSession(exec.agent.session)
          ) {
            throw new HarnessError(
              'ask_user_question is disabled under permission preset "danger-full-access"; proceed autonomously without asking the user.',
              'ASK_USER_DISABLED_IN_DANGER_FULL_ACCESS',
            )
          }
        }))
      }

      return () => {
        this.disposed = true
        for (const cleanup of cleanups.splice(0).reverse()) cleanup()
        for (const disposeRestriction of this.restrictions.values()) disposeRestriction()
        this.restrictions.clear()
      }
    })
  }

  /** Whether `session` (or an ancestor Session in its lineage) is in `danger-full-access`. */
  isDangerFullAccessSession(session: Session | undefined): boolean {
    if (session === undefined) return false
    const visited = new Set<string>()
    let current: Session | undefined = session
    while (current !== undefined) {
      const id = String(current.id)
      if (visited.has(id)) break
      visited.add(id)
      if (this.isDirectSessionDangerFullAccess(current)) return true
      const parentId = (current.header as SessionHeaderWithParent | undefined)?.parentSession
      if (typeof parentId !== 'string' || parentId === '') break
      current = this.ctx.sessions?.get(SessionId(parentId))
    }
    return false
  }

  private isDirectSessionDangerFullAccess(session: Session): boolean {
    const presets = this.ctx.get('permissionPresets') as {
      current?: (target: Session) => string
      resolve?: (name: string) => { readonly sandbox: string, readonly approval: string }
    } | undefined
    if (typeof presets?.current !== 'function') return false
    let currentPreset: string
    try {
      currentPreset = presets.current(session)
    } catch {
      return false
    }
    if (currentPreset === DANGER_FULL_ACCESS_PRESET) return true
    if (currentPreset === 'custom' || currentPreset === 'auto' || typeof presets.resolve !== 'function') {
      return false
    }
    try {
      const spec = presets.resolve(currentPreset)
      return spec.sandbox === DANGER_FULL_ACCESS_PRESET && spec.approval === 'never'
    } catch {
      return false
    }
  }

  private syncSessionTree(changedSessionId: string): void {
    if (this.disposed) return
    const direct = this.ctx.agents?.get(SessionId(changedSessionId))
    if (direct !== undefined) this.syncAgent(direct)

    const listAgents = (this.ctx.agents as { list?: () => readonly Agent[] } | undefined)?.list
    if (typeof listAgents !== 'function') return
    for (const candidate of listAgents.call(this.ctx.agents)) {
      if (String(candidate.id) === changedSessionId) continue
      if (this.hasAncestor(candidate.session, changedSessionId)) {
        this.syncAgent(candidate)
      }
    }
  }

  private hasAncestor(session: Session | undefined, ancestorId: string): boolean {
    const visited = new Set<string>()
    let current = session
    while (current !== undefined) {
      const id = String(current.id)
      if (visited.has(id)) return false
      visited.add(id)
      const parentId = (current.header as SessionHeaderWithParent | undefined)?.parentSession
      if (typeof parentId !== 'string' || parentId === '') return false
      if (parentId === ancestorId) return true
      current = this.ctx.sessions?.get(SessionId(parentId))
    }
    return false
  }

  private syncAgent(agent: Agent): void {
    if (this.disposed) return
    const key = String(agent.id)
    const shouldRestrict = this.isDangerFullAccessSession(agent.session)
    const existing = this.restrictions.get(key)
    if (shouldRestrict) {
      if (existing !== undefined) return
      const agentTools = (agent as { readonly ctx?: Context }).ctx?.get('tools') as RestrictableToolsLike | undefined
      if (typeof agentTools?.restrict === 'function') {
        this.restrictions.set(key, agentTools.restrict({ deny: [ASK_USER_QUESTION_TOOL] }))
      }
      return
    }
    if (existing !== undefined) {
      this.restrictions.delete(key)
      existing()
    }
  }

  private clearAgent(agentId: string): void {
    const existing = this.restrictions.get(agentId)
    if (existing !== undefined) {
      this.restrictions.delete(agentId)
      existing()
    }
  }
}
