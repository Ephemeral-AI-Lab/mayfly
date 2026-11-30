/**
 * Pay-nothing-when-paused cloud sandbox lease state machine: single-flight
 * wake coalescing, streaming tool-call prewarm with grace window, ref-counted
 * leases with automatic approval hold expiry, idle auto-pause with pre-pause
 * hooks, pause/wake handoff, rebuild, and deterministic disposal.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/lease-manager
 */

import type {
  SandboxCreateOptions,
  SandboxDriver,
  SandboxInstance,
  SandboxLeaseHandle,
  SandboxLeaseKind,
  SandboxLeaseSnapshot,
  SandboxLeaseState,
  SandboxLifecycleHooks,
} from './contracts.ts'

export const DEFAULT_IDLE_PAUSE_MS = 60_000
export const DEFAULT_PREWARM_GRACE_MS = 15_000
export const DEFAULT_APPROVAL_HOLD_TIMEOUT_MS = 45_000

/** Action performed on the underlying sandbox when `dispose()` is called. */
export type SandboxDisposeAction = 'none' | 'pause' | 'kill'

/** Construction options for `SandboxLeaseManager`. */
export interface SandboxLeaseManagerOptions {
  readonly driver: SandboxDriver
  readonly createOptions?: Omit<SandboxCreateOptions, 'signal'>
  readonly initialSandboxId?: string
  readonly initialState?: 'cold' | 'paused'
  readonly idlePauseMs?: number
  readonly prewarmGraceMs?: number
  readonly approvalHoldTimeoutMs?: number
  readonly hooks?: SandboxLifecycleHooks
  readonly onDispose?: SandboxDisposeAction
  readonly now?: () => number
}

interface ActiveLeaseRecord {
  readonly id: string
  readonly kind: SandboxLeaseKind
  readonly timer: ReturnType<typeof setTimeout> | null
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function ignoreError(): void {}

function isSandboxNotFoundError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { readonly code?: unknown }).code === 'SANDBOX_NOT_FOUND'
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      err => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/** Per-workspace cloud sandbox lifecycle and automatic pause/resume coordinator. */
export class SandboxLeaseManager {
  readonly #driver: SandboxDriver
  readonly #createOptions: Omit<SandboxCreateOptions, 'signal'> | undefined
  #idlePauseMs: number
  readonly #prewarmGraceMs: number
  #approvalHoldTimeoutMs: number
  readonly #hooks: SandboxLifecycleHooks | undefined
  readonly #onDispose: SandboxDisposeAction
  readonly #now: () => number

  #state: SandboxLeaseState
  #sandboxId: string | null
  #instance: SandboxInstance | null = null
  #lastWakeMs: number | null = null
  #lastPauseMs: number | null = null
  #lastError: string | null = null

  #generation = 0
  #leaseSeq = 0
  #prewarmGraceUntilMs = 0
  #wakeRequestedDuringPause = false

  #opController: AbortController | null = null
  #inFlightWake: Promise<SandboxInstance> | null = null
  #inFlightPause: Promise<void> | null = null
  #idleTimer: ReturnType<typeof setTimeout> | null = null
  #disposePromise: Promise<void> | null = null

  readonly #leases = new Map<string, ActiveLeaseRecord>()
  readonly #listeners = new Set<(snapshot: SandboxLeaseSnapshot) => void>()

  constructor(options: SandboxLeaseManagerOptions) {
    this.#driver = options.driver
    this.#createOptions = options.createOptions
    this.#idlePauseMs = options.idlePauseMs ?? DEFAULT_IDLE_PAUSE_MS
    this.#prewarmGraceMs = options.prewarmGraceMs ?? DEFAULT_PREWARM_GRACE_MS
    this.#approvalHoldTimeoutMs = options.approvalHoldTimeoutMs ?? DEFAULT_APPROVAL_HOLD_TIMEOUT_MS
    this.#hooks = options.hooks
    this.#onDispose = options.onDispose ?? 'none'
    this.#now = options.now ?? Date.now

    const initialId = options.initialSandboxId?.trim()
    this.#sandboxId = initialId !== undefined && initialId.length > 0 ? initialId : null
    this.#state = this.#sandboxId !== null ? (options.initialState ?? 'paused') : 'cold'
  }

  /** Return an immutable snapshot of the current lease state. */
  snapshot(): SandboxLeaseSnapshot {
    let tool = 0
    let job = 0
    let approval = 0
    let manual = 0
    for (const lease of this.#leases.values()) {
      if (lease.kind === 'tool') tool += 1
      else if (lease.kind === 'job') job += 1
      else if (lease.kind === 'approval') approval += 1
      else manual += 1
    }
    return Object.freeze({
      state: this.#state,
      sandboxId: this.#sandboxId,
      activeLeases: this.#leases.size,
      leaseCounts: Object.freeze({ tool, job, approval, manual }),
      lastWakeMs: this.#lastWakeMs,
      lastPauseMs: this.#lastPauseMs,
      lastError: this.#lastError,
    })
  }

  /** Subscribe to state/lease snapshot transitions; returns an idempotent disposer. */
  subscribe(listener: (snapshot: SandboxLeaseSnapshot) => void): () => void {
    if (this.#state === 'disposed') {
      return () => {}
    }
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /**
   * Ensure the sandbox is awake and ready, coalescing concurrent callers into a
   * single `driver.create()` or `driver.connect()` flight.
   */
  async ensureAwake(signal?: AbortSignal): Promise<SandboxInstance> {
    signal?.throwIfAborted()
    this.#assertNotDisposed()
    this.#clearIdleTimer()

    if (this.#state === 'running' && this.#instance !== null) {
      return this.#instance
    }

    if (this.#currentState() === 'pausing' && this.#inFlightPause !== null) {
      this.#wakeRequestedDuringPause = true
      await raceWithAbort(this.#inFlightPause, signal)
      this.#assertNotDisposed()
      if (this.#currentState() === 'running' && this.#instance !== null) {
        return this.#instance
      }
    }

    const wakePromise = this.#inFlightWake ?? this.#startWake()
    return raceWithAbort(wakePromise, signal)
  }

  /**
   * Fire-and-forget prewarm hint (e.g. on streaming `tool-call` start) that
   * wakes cold/paused sandboxes and suppresses auto-pause during `prewarmGraceMs`.
   */
  prewarm(): void {
    if (this.#state === 'disposed') return
    this.#prewarmGraceUntilMs = Math.max(this.#prewarmGraceUntilMs, this.#now() + this.#prewarmGraceMs)

    if (this.#state === 'running') {
      if (this.#leases.size === 0) {
        this.#scheduleIdleCheck()
      }
      return
    }

    if (this.#state === 'pausing') {
      this.#wakeRequestedDuringPause = true
      return
    }

    if (this.#state === 'waking') {
      return
    }

    void this.#startWake().catch(ignoreError)
  }

  /**
   * Acquire an active sandbox lease preventing idle auto-pause until released.
   * `approval` leases default to `approvalHoldTimeoutMs` (45s) auto-release.
   */
  acquireLease(kind: SandboxLeaseKind, options?: { readonly timeoutMs?: number }): SandboxLeaseHandle {
    this.#assertNotDisposed()
    this.#clearIdleTimer()
    if (this.#state === 'pausing') {
      this.#wakeRequestedDuringPause = true
    }

    const id = `lease-${String(++this.#leaseSeq)}`
    const effectiveTimeoutMs = options?.timeoutMs ?? (kind === 'approval' ? this.#approvalHoldTimeoutMs : undefined)

    let released = false
    const release = () => {
      if (released) return
      released = true
      const existing = this.#leases.get(id)
      if (existing === undefined) return
      if (existing.timer !== null) {
        clearTimeout(existing.timer)
      }
      this.#leases.delete(id)
      this.#scheduleIdleCheck()
      this.#notify()
    }

    let timer: ReturnType<typeof setTimeout> | null = null
    if (effectiveTimeoutMs !== undefined && effectiveTimeoutMs > 0) {
      timer = setTimeout(release, effectiveTimeoutMs)
      timer.unref?.()
    }

    this.#leases.set(id, { id, kind, timer })
    this.#notify()

    return Object.freeze({
      id,
      kind,
      release,
    })
  }

  /** Explicitly pause the sandbox immediately (waiting for any in-flight wake/pause). */
  async pauseNow(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    this.#assertNotDisposed()

    if (this.#state === 'paused' || this.#state === 'cold') {
      return
    }
    if (!this.#driver.capabilities.pauseResume) {
      throw new Error('Sandbox driver does not support pause/resume')
    }

    if (this.#state === 'waking' && this.#inFlightWake !== null) {
      await raceWithAbort(this.#inFlightWake, signal)
      this.#assertNotDisposed()
    }

    if (this.#state === 'pausing' && this.#inFlightPause !== null) {
      await raceWithAbort(this.#inFlightPause, signal)
      return
    }

    if (this.#state !== 'running' || this.#instance === null) {
      throw new Error(`Cannot pause sandbox from state '${this.#state}'`)
    }

    this.#clearIdleTimer()
    this.#wakeRequestedDuringPause = false
    const pausePromise = this.#startPause(this.#instance)
    await raceWithAbort(pausePromise, signal)
  }

  /** Update live idle/approval timeout settings and re-arm the idle timer if active. */
  updateTimeouts(updates: { readonly idlePauseMs?: number, readonly approvalHoldTimeoutMs?: number }): void {
    this.#assertNotDisposed()
    if (updates.approvalHoldTimeoutMs !== undefined) {
      this.#approvalHoldTimeoutMs = updates.approvalHoldTimeoutMs
    }
    if (updates.idlePauseMs !== undefined) {
      this.#idlePauseMs = updates.idlePauseMs
      if (this.#state === 'running' && this.#instance !== null && this.#leases.size === 0) {
        this.#scheduleIdleCheck()
      }
    }
  }

  /** Destroy any current/failed sandbox instance and provision a fresh replacement. */
  async rebuild(signal?: AbortSignal): Promise<SandboxInstance> {
    signal?.throwIfAborted()
    this.#assertNotDisposed()

    const gen = ++this.#generation
    this.#clearIdleTimer()
    this.#opController?.abort(new Error('Sandbox rebuild requested'))
    this.#opController = null
    this.#inFlightWake = null
    this.#inFlightPause = null
    this.#wakeRequestedDuringPause = false

    const previousId = this.#sandboxId ?? this.#instance?.id ?? null
    this.#instance = null
    this.#sandboxId = null
    this.#lastError = null
    this.#setState('cold')

    if (previousId !== null) {
      try {
        await this.#driver.kill(previousId, signal)
      } catch {
        // Best-effort destruction of stale/corrupt sandbox before re-creating.
      }
      signal?.throwIfAborted()
      if (this.#state === 'disposed' || gen !== this.#generation) {
        this.#assertNotDisposed()
        return this.ensureAwake(signal)
      }
    }

    return this.ensureAwake(signal)
  }

  /**
   * Explicitly terminate the active/paused cloud sandbox and reset this manager
   * back to reusable `'cold'` state (distinct from permanent `dispose()`).
   */
  async destroy(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    this.#assertNotDisposed()

    const gen = ++this.#generation
    this.#clearIdleTimer()
    for (const lease of this.#leases.values()) {
      if (lease.timer !== null) {
        clearTimeout(lease.timer)
      }
    }
    this.#leases.clear()

    this.#opController?.abort(new Error('Sandbox destroy requested'))
    this.#opController = null
    this.#inFlightWake = null
    this.#inFlightPause = null
    this.#wakeRequestedDuringPause = false
    this.#prewarmGraceUntilMs = 0

    const idToKill = this.#instance?.id ?? this.#sandboxId
    this.#instance = null

    if (idToKill !== null) {
      try {
        await this.#driver.kill(idToKill, signal)
      } catch (err) {
        if (!isSandboxNotFoundError(err)) {
          this.#assertCurrentGeneration(gen)
          this.#lastError = formatError(err)
          this.#setState('failed')
          throw err
        }
      }
      this.#assertCurrentGeneration(gen)
    }

    this.#sandboxId = null
    this.#lastError = null
    this.#lastWakeMs = null
    this.#lastPauseMs = null
    this.#setState('cold')
  }

  /**
   * Dispose the manager, clearing all timers, aborting in-flight operations,
   * releasing all leases, and optionally pausing or killing the sandbox.
   */
  dispose(): Promise<void> {
    if (this.#state === 'disposed') {
      return this.#disposePromise ?? Promise.resolve()
    }

    const previousState = this.#state
    const targetSandboxId = this.#sandboxId ?? this.#instance?.id ?? null

    this.#generation += 1
    this.#clearIdleTimer()
    for (const lease of this.#leases.values()) {
      if (lease.timer !== null) {
        clearTimeout(lease.timer)
      }
    }
    this.#leases.clear()

    this.#inFlightWake?.catch(ignoreError)
    this.#inFlightPause?.catch(ignoreError)
    this.#opController?.abort(new Error('SandboxLeaseManager disposed'))
    this.#opController = null
    this.#inFlightWake = null
    this.#inFlightPause = null
    this.#wakeRequestedDuringPause = false
    this.#instance = null
    this.#state = 'disposed'
    this.#notify()
    this.#listeners.clear()

    this.#disposePromise = (async () => {
      if (targetSandboxId === null || this.#onDispose === 'none') return
      if (this.#onDispose === 'kill') {
        await this.#driver.kill(targetSandboxId).catch(ignoreError)
        return
      }
      if (previousState === 'running' && this.#driver.capabilities.pauseResume) {
        await this.#driver.pause(targetSandboxId).catch(ignoreError)
      }
    })()

    return this.#disposePromise
  }

  #assertNotDisposed(): void {
    if (this.#state === 'disposed') {
      throw new Error('SandboxLeaseManager is disposed')
    }
  }

  #newOpSignal(): AbortSignal {
    this.#opController = new AbortController()
    return this.#opController.signal
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer !== null) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = null
    }
  }

  #scheduleIdleCheck(): void {
    this.#clearIdleTimer()
    if (this.#state !== 'running' || this.#instance === null) return
    if (this.#leases.size > 0) return
    if (!this.#driver.capabilities.pauseResume || this.#idlePauseMs <= 0) return

    const now = this.#now()
    const graceRemainingMs = Math.max(0, this.#prewarmGraceUntilMs - now)
    const delayMs = Math.max(this.#idlePauseMs, graceRemainingMs)

    const scheduledGen = this.#generation
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = null
      if (scheduledGen !== this.#generation) return
      if (this.#state !== 'running' || this.#instance === null || this.#leases.size > 0) return
      this.#wakeRequestedDuringPause = false
      void this.#startPause(this.#instance).catch(ignoreError)
    }, delayMs)
    this.#idleTimer.unref?.()
  }

  #currentState(): SandboxLeaseState {
    return this.#state
  }

  async #createAndInitialize(gen: number, opSignal: AbortSignal): Promise<SandboxInstance> {
    const instance = await this.#driver.create({
      ...this.#createOptions,
      signal: opSignal,
    })
    this.#assertCurrentGeneration(gen)
    this.#sandboxId = instance.id
    if (this.#hooks?.onCreated !== undefined) {
      try {
        await this.#hooks.onCreated(instance, opSignal)
      } catch (err) {
        if (gen === this.#generation) {
          this.#sandboxId = null
        }
        await this.#driver.kill(instance.id).catch(ignoreError)
        throw err
      }
      this.#assertCurrentGeneration(gen)
    }
    return instance
  }

  #startWake(): Promise<SandboxInstance> {
    const gen = ++this.#generation
    const opSignal = this.#newOpSignal()
    const isInitialCreate = this.#sandboxId === null
    const existingId = this.#sandboxId

    this.#setState('waking')

    const flight = (async () => {
      try {
        let instance: SandboxInstance
        if (isInitialCreate) {
          instance = await this.#createAndInitialize(gen, opSignal)
        } else {
          const timeoutSec = this.#createOptions?.timeoutSec
          let connectedInstance: SandboxInstance | undefined
          try {
            connectedInstance = await this.#driver.connect(existingId!, {
              ...(timeoutSec !== undefined ? { timeoutSec } : {}),
              signal: opSignal,
            })
            this.#assertCurrentGeneration(gen)
          } catch (connectErr) {
            this.#assertCurrentGeneration(gen)
            if (!isSandboxNotFoundError(connectErr)) {
              throw connectErr
            }
            this.#sandboxId = null
          }

          if (connectedInstance !== undefined) {
            instance = connectedInstance
            this.#sandboxId = instance.id
            if (this.#hooks?.onPostResume !== undefined) {
              await this.#hooks.onPostResume(instance, opSignal)
              this.#assertCurrentGeneration(gen)
            }
          } else {
            instance = await this.#createAndInitialize(gen, opSignal)
          }
        }

        this.#instance = instance
        this.#lastWakeMs = this.#now()
        this.#lastError = null
        this.#inFlightWake = null
        this.#setState('running')
        this.#scheduleIdleCheck()
        return instance
      } catch (err) {
        if (gen === this.#generation) {
          this.#inFlightWake = null
          if (this.#state !== 'disposed') {
            this.#lastError = formatError(err)
            this.#setState('failed')
          }
        }
        throw err
      }
    })()

    this.#inFlightWake = flight
    return flight
  }

  #startPause(instance: SandboxInstance): Promise<void> {
    const gen = ++this.#generation
    const opSignal = this.#newOpSignal()

    this.#setState('pausing')

    const flight = (async () => {
      try {
        if (this.#hooks?.onPrePause !== undefined) {
          await this.#hooks.onPrePause(instance, opSignal)
          this.#assertCurrentGeneration(gen)
        }
        await this.#driver.pause(instance.id, opSignal)
        this.#assertCurrentGeneration(gen)

        this.#instance = null
        this.#lastPauseMs = this.#now()
        this.#lastError = null
        this.#inFlightPause = null
        this.#setState('paused')

        if (this.#wakeRequestedDuringPause || this.#leases.size > 0) {
          this.#wakeRequestedDuringPause = false
          void this.#startWake().catch(ignoreError)
        }
      } catch (err) {
        if (gen === this.#generation) {
          this.#inFlightPause = null
          if (this.#state !== 'disposed') {
            this.#lastError = formatError(err)
            this.#setState('failed')
          }
        }
        throw err
      }
    })()

    this.#inFlightPause = flight
    return flight
  }

  #assertCurrentGeneration(expectedGen: number): void {
    if (this.#state === 'disposed') {
      throw new Error('SandboxLeaseManager is disposed')
    }
    if (expectedGen !== this.#generation) {
      throw new Error('Sandbox lifecycle operation superseded by a newer generation')
    }
  }

  #setState(next: SandboxLeaseState): void {
    this.#state = next
    this.#notify()
  }

  #notify(): void {
    if (this.#listeners.size === 0) return
    const snap = this.snapshot()
    for (const listener of this.#listeners) {
      listener(snap)
    }
  }
}
