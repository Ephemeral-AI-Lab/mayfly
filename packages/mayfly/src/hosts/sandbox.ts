/**
 * Generation-fenced passive polling for Host-owned cloud sandbox status.
 *
 * @module @ephemeral-ai/mayfly/hosts/sandbox
 */

import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { MayflySandboxStatus } from '@ephemeral-ai/mayfly-host/types'
import type { SessionRef } from '../client/types.ts'

/** Default delay between completed passive sandbox status polls. */
export const DEFAULT_SANDBOX_POLL_MS = 5_000

/** Passive Host sandbox status read; never triggers a sandbox wake. */
export type RemoteSandboxRead = (
  ref: SessionRef,
  signal: AbortSignal,
) => Promise<RemoteResult<MayflySandboxStatus>>

/** Latest passive sandbox read state for one exact Session selection. */
export interface RemoteSandboxSnapshot {
  readonly ref: SessionRef | undefined
  readonly generation: number
  readonly pending: boolean
  readonly result: RemoteResult<MayflySandboxStatus> | undefined
  readonly error?: unknown
}

interface SandboxPollRun {
  readonly generation: number
  readonly promise: Promise<void>
}

/**
 * Poll only the passive `mayflyHost.sandboxStatus` endpoint for the active
 * Session, fencing selection changes, reconnects, and immediate action updates.
 */
export class RemoteSandboxPoller {
  private readonly listeners = new Set<() => void>()
  private readonly runs = new Set<Promise<void>>()
  private timer: ReturnType<typeof setTimeout> | undefined
  private controller: AbortController | undefined
  private run: SandboxPollRun | undefined
  private generation = 0
  private ref: SessionRef | undefined
  private current: RemoteSandboxSnapshot = {
    ref: undefined,
    generation: 0,
    pending: false,
    result: undefined,
  }
  private disposed = false

  constructor(
    private readonly read: RemoteSandboxRead,
    private readonly intervalMs: number = DEFAULT_SANDBOX_POLL_MS,
  ) {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new Error('Sandbox poll interval must be positive and finite')
    }
  }

  /** Return the latest completed result and current pending state. */
  snapshot(): RemoteSandboxSnapshot {
    return this.current
  }

  /** Subscribe to poll and immediate action status publications. */
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** Select one Session, aborting the prior selection's poll and late publication. */
  attach(ref: SessionRef | null): void {
    if (this.disposed) return
    const generation = ++this.generation
    this.ref = ref ?? undefined
    this.clearTimer()
    this.controller?.abort(new Error('Sandbox poll selection changed'))
    this.controller = undefined
    this.run = undefined
    this.current = { ref: this.ref, generation, pending: false, result: undefined }
    this.publish()
    if (ref !== null) void this.refresh()
  }

  /**
   * Immediately apply an authoritative status returned by an explicit sandbox
   * command for the exact currently attached Session.
   */
  accept(ref: SessionRef, status: MayflySandboxStatus): void {
    if (this.disposed || this.ref === undefined) return
    if (this.ref.host !== ref.host || this.ref.sessionId !== ref.sessionId) return
    const generation = ++this.generation
    this.clearTimer()
    this.controller?.abort(new Error('Superseded by authoritative sandbox status'))
    this.controller = undefined
    this.run = undefined
    this.current = {
      ref: this.ref,
      generation,
      pending: false,
      result: { ok: true, value: status },
    }
    this.publish()
    this.scheduleNext(this.ref, generation)
  }

  /** Start one passive read, sharing an in-flight read from the same generation. */
  refresh(): Promise<void> {
    const ref = this.ref
    const generation = this.generation
    if (this.disposed || ref === undefined) return Promise.resolve()
    if (this.run?.generation === generation) return this.run.promise
    this.clearTimer()
    const controller = new AbortController()
    this.controller = controller
    this.current = { ref, generation, pending: true, result: this.current.result }
    this.publish()
    const promise = Promise.resolve()
      .then(() => this.read(ref, controller.signal))
      .then(
        result => {
          if (!this.owns(ref, generation)) return
          this.current = { ref, generation, pending: false, result }
          this.publish()
        },
        (error: unknown) => {
          if (!this.owns(ref, generation)) return
          this.current = { ref, generation, pending: false, result: undefined, error }
          this.publish()
        },
      )
      .finally(() => {
        this.runs.delete(promise)
        if (!this.owns(ref, generation)) return
        this.run = undefined
        this.controller = undefined
        this.scheduleNext(ref, generation)
      })
    this.run = { generation, promise }
    this.runs.add(promise)
    return promise
  }

  /** Abort the active read, clear the timer, and await all stale continuations. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    const generation = ++this.generation
    this.ref = undefined
    this.clearTimer()
    this.controller?.abort(new Error('Sandbox poller disposed'))
    this.controller = undefined
    this.run = undefined
    this.current = { ref: undefined, generation, pending: false, result: undefined }
    await Promise.allSettled(this.runs)
    this.listeners.clear()
  }

  private owns(ref: SessionRef, generation: number): boolean {
    return !this.disposed && this.generation === generation && this.ref === ref
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private scheduleNext(ref: SessionRef, generation: number): void {
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.owns(ref, generation)) void this.refresh()
    }, this.intervalMs)
  }

  private publish(): void {
    for (const listener of Array.from(this.listeners)) listener()
  }
}
