/**
 * The Agents view's lifecycle: its members follow the displayed parent's facts and child states with no read of the tree,
 * and the native tree is read once a second only while the view is entered with a subagent still working, because each
 * read opens a follow per live child. Enter and stop are the same calls `/agents` makes.
 * @module @ephemeral-ai/mayfly/app/operations/agents-view
 */

import type { TeamProjection } from '@deepseek-ai/dsh-agent-team/types'
import { memoizedLocaleTranslator } from '../../frontend/locale.ts'
import type { ConversationFacts } from '@ephemeral-ai/mayfly-host/types'
import type { MayflyPaneRegistration, MayflyTranslate, MayflyUiActionEvent, MayflyUiActionReply, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import type { MayflySubagentTreeEntry } from '../../hosts/host-contract.ts'
import { mountTeamLocale, readTeamProjection, TEAM_TASK_PREFIX } from '../../interaction/team-model.ts'
import type { SpawnedChildren } from '../../transcript/tool-calls.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from '../features/lifecycle.ts'
import type { RemoteSwarmSource } from './swarm-source.ts'
import {
  agentMembers,
  agentsActive,
  agentsLive,
  agentsPanel,
  agentsSummary,
  AGENTS_DONE_LINGER_MS,
  AGENTS_VIEW_INTERRUPT_ID,
  AGENTS_VIEW_LIST_ID,
  AGENTS_VIEW_STOP_ID,
  AGENTS_VIEW_TEAM_ID,
  type AgentMember,
} from '../panels/agents.ts'

const VIEW_ID = 'mayfly.view.agents'
const POLL_MS = 1_000

type StopBlocked = NonNullable<Extract<MayflySubagentTreeEntry, { readonly kind: 'child' }>['stopBlocked']>

/** The calls the view shares with `/agents`, `/team`, and Swarm, and the child states it shares with the stream. */
export interface AgentsViewSeam {
  /** The native tree, absent when no Session is selected. */
  tree(signal: AbortSignal): Promise<readonly MayflySubagentTreeEntry[] | undefined>
  interrupt(id: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  stop(id: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  open(id: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  openTeam?(signal: AbortSignal): Promise<void>
  blocked(reason: StopBlocked): string
  children(): SpawnedChildren | undefined
  subscribeChildren(listener: () => void): () => void
  /** Optional shared Swarm snapshot and worker-kill seam. */
  readonly swarm?: RemoteSwarmSource | undefined
}

class RemoteAgentsViewController {
  private readonly t: MayflyTranslate
  private readonly teamT: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly pane: MayflyPaneRegistration
  private readonly offChildren: () => void
  private readonly offSwarm: () => void
  private readonly offViews: () => void
  private readonly offLocale: () => void
  private offProjections: readonly (() => void)[] = []
  private reads = new AbortController()
  private calls: ConversationFacts['agentCalls'] = []
  private team: TeamProjection | undefined
  private members: readonly AgentMember[] = []
  private tree: readonly MayflySubagentTreeEntry[] = []
  private progressSeen = new Map<string, { readonly updatedAt: number, readonly receivedAt: number }>()
  private timer: ReturnType<typeof setInterval> | undefined
  private doneTimer: ReturnType<typeof setTimeout> | undefined
  private tracking = false
  private lingering = false
  private readingGeneration: number | undefined
  private entered = false
  private disposed = false

  constructor(private readonly options: RemoteFeatureContext, private readonly seam: AgentsViewSeam) {
    this.t = memoizedLocaleTranslator(options.ctx, 'remote-operations-agents').translate
    this.teamT = mountTeamLocale(options.ctx)
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.pane = options.ctx.mayflyPanes.register({ id: VIEW_ID, placement: 'views', priority: 11, onEvent: { action: this.act } }, null)
    this.offChildren = seam.subscribeChildren(this.publish)
    this.offSwarm = seam.swarm?.subscribe(this.publish) ?? (() => {})
    this.offViews = options.screen.views.subscribe(this.followViews)
    this.offLocale = options.subscribeLocale(this.publish)
    this.lifecycle.start()
    this.followViews()
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.dispose()
    this.reads.abort()
    this.releaseProjections()
    this.offChildren()
    this.offSwarm()
    this.offViews()
    this.offLocale()
    this.stopPolling()
    this.stopDoneTimer()
    this.pane.dispose()
  }

  private releaseProjections(): void {
    for (const off of this.offProjections) off()
    this.offProjections = []
  }

  private readonly attach = (generation: number): void => {
    this.reads.abort()
    this.reads = new AbortController()
    this.releaseProjections()
    this.stopDoneTimer()
    this.tracking = false
    this.lingering = false
    this.calls = []
    this.team = undefined
    this.tree = []
    this.progressSeen.clear()
    const current = this.lifecycle.selection(generation)
    if (current !== undefined) {
      const projections = current.binding.session.projections
      const facts = projections.faceOf('mayflyConversationFacts')
      const teamFace = projections.faceOf('agentTeam')
      const update = (): void => {
        if (!this.lifecycle.owns(generation)) return
        this.calls = (facts.getSnapshot() as ConversationFacts | undefined)?.agentCalls ?? []
        this.team = readTeamProjection(teamFace.getSnapshot())
        this.publish()
      }
      this.offProjections = [facts.subscribe(update), teamFace.subscribe(update)]
      update()
    }
    this.publish()
    if (this.entered && current !== undefined && isRemoteHostConnected(current.client)) void this.read()
  }

  private readonly followViews = (): void => {
    const views = this.options.screen.views
    const entered = views.isEntered && views.active === VIEW_ID
    if (entered === this.entered) return
    this.entered = entered
    if (entered) void this.read()
    this.syncPolling()
  }

  private syncPolling(): void {
    const swarm = this.seam.swarm?.snapshot()
    const swarmWorking = swarm?.enabled === true && swarm.members.some(member => member.role === 'worker' && member.state === 'working')
    const wanted = this.entered && (agentsLive(this.members) || swarmWorking)
    if (wanted && this.timer === undefined) {
      this.timer = setInterval(() => { void this.read() }, POLL_MS)
      this.timer.unref()
    } else if (!wanted) this.stopPolling()
  }

  private stopPolling(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  private stopDoneTimer(): void {
    if (this.doneTimer !== undefined) clearTimeout(this.doneTimer)
    this.doneTimer = undefined
  }

  /** One read of the tree, kept for the figures. A failed read keeps the last one: the rows still have their members. */
  private async read(): Promise<void> {
    const generation = this.lifecycle.currentGeneration()
    if (this.readingGeneration === generation) return
    this.readingGeneration = generation
    const signal = this.reads.signal
    let next: readonly MayflySubagentTreeEntry[] | undefined
    try { next = await this.seam.tree(signal) } catch { /* The last readable tree stands until the next read. */ }
    if (this.readingGeneration === generation) this.readingGeneration = undefined
    if (!this.lifecycle.owns(generation)) return
    if (next !== undefined) {
      this.tree = next
      const seenAt = Date.now()
      const liveIds = new Set<string>()
      for (const entry of next) {
        if (entry.kind !== 'child') continue
        const id = String(entry.id)
        liveIds.add(id)
        if (entry.outputProgress === undefined) {
          this.progressSeen.delete(id)
          continue
        }
        const prior = this.progressSeen.get(id)
        if (prior === undefined || prior.updatedAt !== entry.outputProgress.updatedAt) {
          this.progressSeen.set(id, { updatedAt: entry.outputProgress.updatedAt, receivedAt: seenAt })
        }
      }
      for (const id of [...this.progressSeen.keys()]) if (!liveIds.has(id)) this.progressSeen.delete(id)
    }
    this.publish()
  }

  private readonly blockedText = (entry: Extract<MayflySubagentTreeEntry, { readonly kind: 'child' }> | undefined, member: AgentMember): string | undefined => {
    if (entry?.stopBlocked !== undefined) return this.seam.blocked(entry.stopBlocked)
    return member.state === 'running' ? undefined : this.seam.blocked('not-live')
  }

  private readonly publish = (): void => {
    if (this.disposed) return
    const swarm = this.seam.swarm?.snapshot()
    const displayedSessionId = this.options.hosts.current()?.ref.sessionId
    this.members = agentMembers(this.calls, this.seam.children())
    const active = agentsActive(this.members, this.team, swarm)
    const hasItems = swarm?.enabled === true || this.members.length > 0 || (this.team?.tasks.length ?? 0) > 0
    if (active) {
      this.tracking = true
      this.lingering = false
      this.stopDoneTimer()
    } else if (hasItems && this.tracking) {
      this.tracking = false
      this.lingering = true
      const generation = this.lifecycle.currentGeneration()
      this.stopDoneTimer()
      this.doneTimer = setTimeout(() => {
        this.doneTimer = undefined
        if (this.disposed || !this.lifecycle.owns(generation)) return
        this.lingering = false
        this.publish()
      }, AGENTS_DONE_LINGER_MS)
      this.doneTimer.unref()
    } else if (!hasItems) {
      this.tracking = false
      this.lingering = false
      this.stopDoneTimer()
    }
    const visible = active || this.lingering
    const receivedAt = this.progressSeen.size === 0
      ? undefined
      : new Map([...this.progressSeen].map(([id, value]) => [id, value.receivedAt]))
    this.pane.setSummary(visible ? agentsSummary(this.members, this.t, this.team, swarm) : null)
    this.pane.set(visible ? agentsPanel(this.members, this.tree, this.blockedText, Date.now(), this.t, this.team, this.teamT, swarm, displayedSessionId, receivedAt) : null)
    this.syncPolling()
  }

  private readonly act = async (event: MayflyUiActionEvent, context: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
    if (this.disposed || context.signal.aborted) return { kind: 'cancelled' }
    if (event.kind === 'activate' && event.actionId === AGENTS_VIEW_TEAM_ID) {
      await this.seam.openTeam?.(context.signal)
      this.options.screen.leaveViews()
      return { kind: 'completed' }
    }
    if (event.kind === 'selection-accept' && event.controlId === AGENTS_VIEW_LIST_ID) {
      const id = event.selectedIds[0]
      if (id === undefined) return { kind: 'completed' }
      if (id.startsWith(TEAM_TASK_PREFIX)) {
        const taskId = id.slice(TEAM_TASK_PREFIX.length)
        const task = this.team?.tasks.find(candidate => candidate.id === taskId)
        if (task?.ownerId !== undefined) {
          const reply = await this.seam.open(task.ownerId, context.signal)
          if (reply.kind === 'completed') this.options.screen.leaveViews()
          return reply
        }
        await this.seam.openTeam?.(context.signal)
        this.options.screen.leaveViews()
        return { kind: 'completed' }
      }
      const reply = await this.seam.open(id, context.signal)
      if (reply.kind === 'completed') this.options.screen.leaveViews()
      return reply
    }
    if (event.kind !== 'activate' || (event.actionId !== AGENTS_VIEW_STOP_ID && event.actionId !== AGENTS_VIEW_INTERRUPT_ID)) {
      return { kind: 'completed' }
    }
    const id = event.inputs?.selections?.find(selection => selection.controlId === AGENTS_VIEW_LIST_ID)?.selectedIds[0]
    if (id === undefined || id.startsWith(TEAM_TASK_PREFIX)) return { kind: 'completed' }
    const swarm = this.seam.swarm?.snapshot()
    if (swarm?.enabled === true && event.actionId === AGENTS_VIEW_STOP_ID) {
      const member = swarm.members.find(candidate => candidate.sessionId === id)
      if (member === undefined || member.role === 'coordinator' || member.state === 'killed') {
        return { kind: 'completed' }
      }
      const reply = await this.seam.swarm!.killWorker(member.name, context.signal)
      if (reply.kind === 'completed') void this.read()
      return reply
    }
    const reply = event.actionId === AGENTS_VIEW_INTERRUPT_ID
      ? await this.seam.interrupt(id, context.signal)
      : await this.seam.stop(id, context.signal)
    if (reply.kind === 'completed') void this.read()
    return reply
  }
}

/**
 * Mount the Agents view.
 * @param options - the feature context.
 * @param seam - the calls it shares with `/agents` and the stream.
 * @returns the disposer, which retires its reads, its timer, and its pane.
 */
export function mountAgentsView(options: RemoteFeatureContext, seam: AgentsViewSeam): () => void {
  return new RemoteAgentsViewController(options, seam).dispose
}
