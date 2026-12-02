/**
 * Unit tests for `DangerFullAccessToolCoordinator`: verifies model-facing
 * `ask_user_question` restriction, tool-guard defense-in-depth, dynamic
 * systemPrompt guidance, child subagent inheritance, live `/permission`
 * toggles, and Fiber unload cleanup.
 *
 * @module @ephemeral-ai/mayfly-host/tests/remote/permission-tools
 */

import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import {
  ASK_USER_QUESTION_TOOL,
  DANGER_FULL_ACCESS_PRESET,
  DANGER_FULL_ACCESS_PROMPT_SECTION,
  DangerFullAccessToolCoordinator,
} from '../../src/remote/permission-tools.ts'

interface FakeAgentRecord {
  readonly agent: Agent
  readonly session: Session
  readonly restricted: () => ReadonlySet<string>
}

function makeFakeAgent(
  id: string,
  parentSession?: string,
  withRestrict = true,
): FakeAgentRecord {
  const denied = new Set<string>()
  const agentCtx = {
    get: (key: string) => {
      if (key !== 'tools') return undefined
      if (!withRestrict) return {}
      return {
        restrict: (spec: { readonly deny: readonly string[] }) => {
          for (const item of spec.deny) denied.add(item)
          return () => {
            for (const item of spec.deny) denied.delete(item)
          }
        },
      }
    },
  } as unknown as Context
  const session = {
    id: SessionId(id),
    header: parentSession === undefined ? {} : { parentSession },
  } as unknown as Session
  const agent = {
    id: SessionId(id),
    session,
    ctx: agentCtx,
  } as unknown as Agent
  return {
    agent,
    session,
    restricted: () => new Set(denied),
  }
}

describe('DangerFullAccessToolCoordinator', () => {
  it('restricts and restores ask_user_question across startup, live permission switches, child lineage, guard, prompt, and unload', async () => {
    const ctx = new Context()
    const liveAgents = new Map<string, Agent>()
    const liveSessions = new Map<string, Session>()
    const presetBySession = new Map<string, string>()
    const specs: Record<string, { readonly sandbox: string, readonly approval: string }> = {
      'workspace-write': { sandbox: 'workspace-write', approval: 'ask' },
      [DANGER_FULL_ACCESS_PRESET]: { sandbox: DANGER_FULL_ACCESS_PRESET, approval: 'never' },
      'full-custom-name': { sandbox: DANGER_FULL_ACCESS_PRESET, approval: 'never' },
    }
    const guards: Array<(name: string, args: Record<string, unknown>, exec: { readonly agent?: Agent }) => void> = []
    const sections = new Map<string, { readonly text: string | ((c: { readonly agent?: Agent }) => string) }>()

    const preExistingDanger = makeFakeAgent('pre-danger')
    const preExistingSafe = makeFakeAgent('pre-safe')
    liveAgents.set('pre-danger', preExistingDanger.agent)
    liveSessions.set('pre-danger', preExistingDanger.session)
    presetBySession.set('pre-danger', DANGER_FULL_ACCESS_PRESET)

    liveAgents.set('pre-safe', preExistingSafe.agent)
    liveSessions.set('pre-safe', preExistingSafe.session)
    presetBySession.set('pre-safe', 'workspace-write')

    ctx.provide('agents', {
      get: (id: string) => liveAgents.get(String(id)),
      list: () => [...liveAgents.values()],
    })
    ctx.provide('sessions', {
      get: (id: string) => liveSessions.get(String(id)),
    })
    ctx.provide('permissionPresets', {
      current: (session: Session) => {
        const val = presetBySession.get(String(session.id))
        if (val === 'THROW_CURRENT') throw new Error('not ready')
        return val ?? 'workspace-write'
      },
      resolve: (name: string) => {
        if (name === 'THROW_RESOLVE') throw new Error('missing spec')
        const found = specs[name]
        if (found === undefined) throw new Error(`unknown ${name}`)
        return found
      },
    })
    ctx.provide('tools', {
      guard: (fn: (name: string, args: Record<string, unknown>, exec: { readonly agent?: Agent }) => void) => {
        guards.push(fn)
        return () => {
          const idx = guards.indexOf(fn)
          if (idx >= 0) guards.splice(idx, 1)
        }
      },
    })
    ctx.provide('systemPrompt', {
      getSectionOrder: () => 200,
      section: (spec: { readonly name: string, readonly text: string | ((c: { readonly agent?: Agent }) => string) }) => {
        sections.set(spec.name, spec)
        return () => { sections.delete(spec.name) }
      },
    })

    let coord!: DangerFullAccessToolCoordinator
    const pluginFiber = ctx.plugin({
      name: 'test-danger-coord',
      apply(pluginCtx: Context) {
        coord = new DangerFullAccessToolCoordinator(pluginCtx)
      },
    })
    await pluginFiber

    // Pre-existing agents synced immediately on startup
    expect(preExistingDanger.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(true)
    expect(preExistingSafe.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)

    // System prompt section emits text only for danger-full-access sessions
    const sec = sections.get(DANGER_FULL_ACCESS_PROMPT_SECTION)!
    const evalPrompt = (agent?: Agent) => (typeof sec.text === 'function' ? sec.text(agent === undefined ? {} : { agent }) : sec.text)
    expect(evalPrompt(undefined)).toBe('')
    expect(evalPrompt(preExistingSafe.agent)).toBe('')
    expect(evalPrompt(preExistingDanger.agent)).toContain('danger-full-access')

    // Defense-in-depth tool guard blocks ask_user_question only in danger-full-access
    const runGuard = (name: string, agent?: Agent) => {
      for (const g of guards) g(name, {}, { ...(agent === undefined ? {} : { agent }) })
    }
    expect(() => runGuard(ASK_USER_QUESTION_TOOL, undefined)).not.toThrow()
    expect(() => runGuard('bash', preExistingDanger.agent)).not.toThrow()
    expect(() => runGuard(ASK_USER_QUESTION_TOOL, preExistingSafe.agent)).not.toThrow()
    expect(() => runGuard(ASK_USER_QUESTION_TOOL, preExistingDanger.agent)).toThrow(/disabled under permission preset "danger-full-access"/)

    // Live agent/created + child lineage inheritance + live /permission toggle
    const rootRec = makeFakeAgent('root-1')
    const childRec = makeFakeAgent('child-1', 'root-1')
    const noRestrictRec = makeFakeAgent('no-restrict', 'root-1', false)
    liveAgents.set('root-1', rootRec.agent)
    liveSessions.set('root-1', rootRec.session)
    presetBySession.set('root-1', 'workspace-write')

    liveAgents.set('child-1', childRec.agent)
    liveSessions.set('child-1', childRec.session)
    presetBySession.set('child-1', 'workspace-write')

    liveAgents.set('no-restrict', noRestrictRec.agent)
    liveSessions.set('no-restrict', noRestrictRec.session)
    presetBySession.set('no-restrict', 'workspace-write')

    const emit = (ctx as unknown as { emit: (name: string, ...args: unknown[]) => void }).emit
    emit.call(ctx, 'agent/created', {})
    emit.call(ctx, 'agent/created', { agent: rootRec.agent })
    emit.call(ctx, 'agent/created', { agent: childRec.agent })
    emit.call(ctx, 'agent/created', { agent: noRestrictRec.agent })
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)
    expect(childRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)

    // Unrelated session/event is ignored
    emit.call(ctx, 'session/event', rootRec.session, { type: 'turn/start' })
    emit.call(ctx, 'session/event', {}, { type: 'permission/preset' })

    // Switch root-1 into danger-full-access via custom-named full-access preset -> restricts both root-1 and child-1!
    presetBySession.set('root-1', 'full-custom-name')
    emit.call(ctx, 'session/event', rootRec.session, { type: 'permission/preset' })
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(true)
    expect(childRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(true)
    // Repeating while already restricted is idempotent
    emit.call(ctx, 'session/event', rootRec.session, { type: 'sandbox/mode' })
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(true)

    // Switch back to custom/auto/throwing states -> lifts restriction cleanly
    presetBySession.set('root-1', 'custom')
    emit.call(ctx, 'session/event', rootRec.session, { type: 'approval/policy' })
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)
    expect(childRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)

    presetBySession.set('root-1', 'auto')
    expect(coord.isDangerFullAccessSession(rootRec.session)).toBe(false)
    presetBySession.set('root-1', 'THROW_CURRENT')
    expect(coord.isDangerFullAccessSession(rootRec.session)).toBe(false)
    presetBySession.set('root-1', 'THROW_RESOLVE')
    expect(coord.isDangerFullAccessSession(rootRec.session)).toBe(false)
    expect(coord.isDangerFullAccessSession(undefined)).toBe(false)

    // Cycle safety on malformed parentSession chain
    const cycA = makeFakeAgent('cyc-a', 'cyc-b')
    const cycB = makeFakeAgent('cyc-b', 'cyc-a')
    liveSessions.set('cyc-a', cycA.session)
    liveSessions.set('cyc-b', cycB.session)
    liveAgents.set('cyc-a', cycA.agent)
    liveAgents.set('cyc-b', cycB.agent)
    expect(coord.isDangerFullAccessSession(cycA.session)).toBe(false)
    emit.call(ctx, 'session/event', preExistingSafe.session, { type: 'permission/preset' })

    // agent/disposed cleans up active restriction on pre-danger
    emit.call(ctx, 'agent/disposed', {})
    emit.call(ctx, 'agent/disposed', { agent: preExistingDanger.agent })
    expect(preExistingDanger.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)

    // Re-enable on root-1, then verify Fiber unload cleans up all remaining restrictions & guards
    presetBySession.set('root-1', DANGER_FULL_ACCESS_PRESET)
    emit.call(ctx, 'session/event', rootRec.session, { type: 'permission/preset' })
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(true)

    await pluginFiber.dispose()
    expect(rootRec.restricted().has(ASK_USER_QUESTION_TOOL)).toBe(false)
    expect(guards).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('tolerates unmounted services at construction time (late sibling mount) and getSectionOrder throwing', async () => {
    const ctx = new Context()
    const sections: Array<{ readonly order: number }> = []
    let coord!: DangerFullAccessToolCoordinator
    const fiber = ctx.plugin({
      name: 'minimal-danger-coord',
      apply(c: Context) {
        coord = new DangerFullAccessToolCoordinator(c)
      },
    })
    await fiber
    // Provide sibling services AFTER DangerFullAccessToolCoordinator constructed (just like real Cordis loader!)
    ctx.provide('agents', { get: () => undefined })
    ctx.provide('sessions', { get: () => undefined })
    ctx.provide('permissionPresets', {})
    ctx.provide('tools', {})
    ctx.provide('systemPrompt', {
      getSectionOrder: () => { throw new Error('unknown anchor') },
      section: (spec: { readonly order: number }) => {
        sections.push(spec)
        return vi.fn()
      },
    })
    await new Promise(resolve => { setTimeout(resolve, 10) })
    const dummySession = { id: SessionId('s1'), header: {} } as unknown as Session
    expect(coord.isDangerFullAccessSession(dummySession)).toBe(false)
    expect(sections[0]?.order).toBe(250)
    await fiber.dispose()
    await ctx.fiber.dispose()
  })
})
