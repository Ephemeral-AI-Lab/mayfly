/**
 * Shared passive Swarm snapshot observer and worker-kill seam for the TUI.
 * Anchors to the displayed Session (which the Host resolves to its Swarm root),
 * polls only while Swarm is enabled, and retires all timers/reads on selection,
 * connection, or Fiber replacement.
 * @module @ephemeral-ai/mayfly/app/operations/swarm-source
 */

import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { MayflySwarmStatus } from '@ephemeral-ai/mayfly-host/types'
import type { MayflyUiActionReply } from '@ephemeral-ai/mayfly-ui'
import { mayflyHostRemote } from '../../hosts/host-mount.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from '../features/lifecycle.ts'
import { remoteErrorMessage, remoteValue } from '../features/official.ts'
import type { RemotePresentSlot } from './support.ts'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** Swarm configuration or state changed on the active Host (e.g. `/swarm on|off`). */
    'mayfly/swarm-state-changed'(): void
  }
}

const ACTIVE_POLL_MS = 1_000
const IDLE_POLL_MS = 4_000
const SWARM_POLL_VIEWS = new Set(['mayfly.view.agents', 'mayfly.view.swarm'])

/** Shared readonly Swarm state and lifecycle-fenced worker-kill action. */
export interface RemoteSwarmSource {
  /** Latest passive Swarm snapshot for the displayed Session, or undefined when unavailable. */
  snapshot(): MayflySwarmStatus | undefined
  /** Observe snapshot transitions (fired only when the serialized state changes). */
  subscribe(listener: () => void): () => void
  /** Request an immediate passive refresh for the current Session. */
  refresh(): void
  /** Permanently terminate one Swarm worker by roster name. */
  killWorker(workerName: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  dispose(): void
}

function hasSwarmWorking(status: MayflySwarmStatus | undefined): boolean {
  return status?.enabled === true && status.members.some(member => member.state === 'working')
}

class RemoteSwarmController implements RemoteSwarmSource {
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly listeners = new Set<() => void>()
  private readonly offViews: () => void
  private readonly offHint: () => void
  private offFacts: (() => void) | undefined
  private reads = new AbortController()
  private current: MayflySwarmStatus | undefined
  private signature = ''
  private readingGeneration: number | undefined
  private pollTimer: ReturnType<typeof setInterval> | undefined
  private pollIntervalMs: number | undefined
  private disposed = false

  constructor(
    private readonly options: RemoteFeatureContext,
    private readonly presentSlot?: RemotePresentSlot,
  ) {
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    const views = (options as { readonly screen?: { readonly views?: { subscribe?: (listener: () => void) => () => void } } }).screen?.views
    this.offViews = views?.subscribe?.(this.followViews) ?? (() => {})
    const on = (options as { readonly ctx?: { on?: typeof options.ctx.on } }).ctx?.on
    this.offHint = typeof on === 'function'
      ? on.call(options.ctx, 'mayfly/swarm-state-changed', () => {
          if (!this.disposed) void this.read()
        })
      : () => {}
    this.lifecycle.start()
  }

  snapshot(): MayflySwarmStatus | undefined {
    return this.current
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  refresh(): void {
    if (!this.disposed) void this.read()
  }

  async killWorker(workerName: string, caller: AbortSignal): Promise<MayflyUiActionReply> {
    if (this.disposed || caller.aborted) return { kind: 'cancelled' }
    const generation = this.lifecycle.currentGeneration()
    const selected = this.lifecycle.selection(generation)
    if (selected === undefined || !isRemoteHostConnected(selected.client)) {
      return { kind: 'cancelled' }
    }
    const remote = mayflyHostRemote(selected.client) as {
      readonly swarmKill?: typeof selected.client.remote.mayflyHost.swarmKill
    }
    if (typeof remote?.swarmKill !== 'function') {
      return { kind: 'failed', message: 'Swarm kill is unavailable on this Host' }
    }
    const targetSessionId = this.current?.members.find(member => member.name === workerName)?.sessionId
    const signal = AbortSignal.any([this.reads.signal, caller])
    try {
      const next = await remoteValue(remote.swarmKill({ sessionId: selected.ref.sessionId, workerName }, signal))
      if (this.disposed || !this.lifecycle.owns(generation) || caller.aborted) return { kind: 'cancelled' }
      if (targetSessionId !== undefined) {
        this.presentSlot?.close({ host: selected.ref.host, sessionId: SessionId(targetSessionId) })
      }
      this.accept(next ?? undefined)
      return { kind: 'completed', feedback: { severity: 'success', message: `Killed @${workerName}` } }
    } catch (error) {
      return !this.disposed && this.lifecycle.owns(generation) && !caller.aborted
        ? { kind: 'failed', message: remoteErrorMessage(error) }
        : { kind: 'cancelled' }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.dispose()
    this.reads.abort()
    this.offFacts?.()
    this.offFacts = undefined
    this.offViews()
    this.offHint()
    this.stopPolling()
    this.listeners.clear()
  }

  private readonly attach = (generation: number): void => {
    this.reads.abort()
    this.reads = new AbortController()
    this.offFacts?.()
    this.offFacts = undefined
    this.readingGeneration = undefined
    this.stopPolling()
    this.accept(undefined)
    const selected = this.lifecycle.selection(generation)
    if (selected === undefined) return
    const projections = (selected.binding as { readonly session?: { readonly projections?: { faceOf?: (key: string) => { subscribe(listener: () => void): () => void } } } })?.session?.projections
    if (typeof projections?.faceOf === 'function') {
      const factsFace = projections.faceOf('mayflyConversationFacts')
      this.offFacts = factsFace.subscribe(() => {
        if (this.lifecycle.owns(generation)) void this.read()
      })
    }
    if (isRemoteHostConnected(selected.client)) void this.read()
  }

  private readonly followViews = (): void => {
    if (this.disposed) return
    const views = (this.options as { readonly screen?: RemoteFeatureContext['screen'] }).screen?.views
    if (views !== undefined && views.isEntered && views.active !== undefined && SWARM_POLL_VIEWS.has(views.active)) {
      void this.read()
    }
    this.syncPolling()
  }

  private syncPolling(): void {
    if (this.disposed || this.current?.enabled !== true) {
      this.stopPolling()
      return
    }
    const views = (this.options as { readonly screen?: RemoteFeatureContext['screen'] }).screen?.views
    const viewingSwarm = views !== undefined && views.isEntered && views.active !== undefined && SWARM_POLL_VIEWS.has(views.active)
    const wantedMs = viewingSwarm || hasSwarmWorking(this.current) ? ACTIVE_POLL_MS : IDLE_POLL_MS
    if (this.pollTimer !== undefined && this.pollIntervalMs === wantedMs) return
    this.stopPolling()
    this.pollIntervalMs = wantedMs
    this.pollTimer = setInterval(() => { void this.read() }, wantedMs)
    this.pollTimer.unref()
  }

  private stopPolling(): void {
    if (this.pollTimer !== undefined) clearInterval(this.pollTimer)
    this.pollTimer = undefined
    this.pollIntervalMs = undefined
  }

  private accept(next: MayflySwarmStatus | undefined): void {
    const serialized = next === undefined ? '' : JSON.stringify(next)
    if (serialized === this.signature) {
      this.syncPolling()
      return
    }
    this.signature = serialized
    this.current = next
    this.syncPolling()
    for (const listener of [...this.listeners]) listener()
  }

  private async read(): Promise<void> {
    if (this.disposed) return
    const generation = this.lifecycle.currentGeneration()
    if (this.readingGeneration === generation) return
    const selected = this.lifecycle.selection(generation)
    if (selected === undefined || !isRemoteHostConnected(selected.client)) return
    const remote = mayflyHostRemote(selected.client) as {
      readonly swarmStatus?: typeof selected.client.remote.mayflyHost.swarmStatus
    }
    if (typeof remote?.swarmStatus !== 'function') return
    this.readingGeneration = generation
    const signal = this.reads.signal
    let next: MayflySwarmStatus | null | undefined
    try {
      next = await remoteValue(remote.swarmStatus({ sessionId: selected.ref.sessionId }, signal))
    } catch {
      // Transient transport failures preserve the last readable Swarm snapshot.
      next = undefined
    }
    if (this.readingGeneration === generation) this.readingGeneration = undefined
    if (this.disposed || !this.lifecycle.owns(generation)) return
    if (next !== undefined) this.accept(next ?? undefined)
  }
}

/** Create one shared Swarm snapshot observer and kill seam under the caller's lifetime. */
export function createRemoteSwarmSource(
  options: RemoteFeatureContext,
  presentSlot?: RemotePresentSlot,
): RemoteSwarmSource {
  return new RemoteSwarmController(options, presentSlot)
}
