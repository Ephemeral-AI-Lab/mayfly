/**
 * State-machine, single-flight coalescing, prewarm grace, approval lease
 * expiry, pause/wake race handoff, stale-generation, rebuild, and disposal
 * tests for `SandboxLeaseManager`.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  SandboxCreateOptions,
  SandboxDriver,
  SandboxDriverCapabilities,
  SandboxInstance,
  SandboxLeaseSnapshot,
} from '../../src/sandbox/contracts.ts'
import {
  DEFAULT_APPROVAL_HOLD_TIMEOUT_MS,
  DEFAULT_IDLE_PAUSE_MS,
  DEFAULT_PREWARM_GRACE_MS,
  SandboxLeaseManager,
} from '../../src/sandbox/lease-manager.ts'

function createFakeDriver(overrides?: {
  readonly capabilities?: Partial<SandboxDriverCapabilities>
  readonly create?: (options?: SandboxCreateOptions) => Promise<SandboxInstance>
  readonly connect?: (sandboxId: string, options?: { readonly timeoutSec?: number, readonly signal?: AbortSignal }) => Promise<SandboxInstance>
  readonly pause?: (sandboxId: string, signal?: AbortSignal) => Promise<void>
  readonly kill?: (sandboxId: string, signal?: AbortSignal) => Promise<void>
}): {
  readonly driver: SandboxDriver
  readonly counts: { create: number, connect: number, pause: number, kill: number }
} {
  const counts = { create: 0, connect: 0, pause: 0, kill: 0 }
  let seq = 0
  const driver: SandboxDriver = {
    kind: 'e2b',
    capabilities: {
      pauseResume: true,
      preservesMemoryAcrossPause: true,
      preservesFuseAcrossPause: true,
      supportsFileTransfer: true,
      ...overrides?.capabilities,
    },
    create: async options => {
      counts.create += 1
      if (overrides?.create) return overrides.create(options)
      seq += 1
      return { id: `sbx-${String(seq)}`, driver: 'e2b', template: options?.template ?? 'tpl-1', createdAt: 100 }
    },
    connect: async (sandboxId, options) => {
      counts.connect += 1
      if (overrides?.connect) return overrides.connect(sandboxId, options)
      return { id: sandboxId, driver: 'e2b', template: 'tpl-1', createdAt: 100 }
    },
    pause: async (sandboxId, signal) => {
      counts.pause += 1
      if (overrides?.pause) return overrides.pause(sandboxId, signal)
    },
    kill: async (sandboxId, signal) => {
      counts.kill += 1
      if (overrides?.kill) return overrides.kill(sandboxId, signal)
    },
    exec: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }),
    uploadBytes: async () => {},
    downloadBytes: async () => new Uint8Array(0),
    getPortUrl: (instance, port) => `https://${String(port)}-${instance.id}.e2b.app`,
  }
  return { driver, counts }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('SandboxLeaseManager', () => {
  it('exports default timing constants and initializes cold or paused snapshots', () => {
    expect(DEFAULT_IDLE_PAUSE_MS).toBe(60_000)
    expect(DEFAULT_PREWARM_GRACE_MS).toBe(15_000)
    expect(DEFAULT_APPROVAL_HOLD_TIMEOUT_MS).toBe(45_000)

    const { driver } = createFakeDriver()
    const cold = new SandboxLeaseManager({ driver })
    expect(cold.snapshot()).toEqual({
      state: 'cold',
      sandboxId: null,
      activeLeases: 0,
      leaseCounts: { tool: 0, job: 0, approval: 0, manual: 0 },
      lastWakeMs: null,
      lastPauseMs: null,
      lastError: null,
    })

    const resumed = new SandboxLeaseManager({ driver, initialSandboxId: '  sbx-saved  ' })
    expect(resumed.snapshot().state).toBe('paused')
    expect(resumed.snapshot().sandboxId).toBe('sbx-saved')
  })

  it('coalesces 5 concurrent ensureAwake calls into a single create/connect flight and isolates per-caller AbortSignal', async () => {
    const createGate = Promise.withResolvers<SandboxInstance>()
    const { driver, counts } = createFakeDriver({
      create: () => createGate.promise,
    })
    const onCreated = vi.fn(async () => {})
    const onPostResume = vi.fn(async () => {})

    let nowMs = 1_000
    const manager = new SandboxLeaseManager({
      driver,
      hooks: { onCreated, onPostResume },
      idlePauseMs: 0,
      now: () => nowMs,
    })

    const states: string[] = []
    const unsub = manager.subscribe(snap => states.push(snap.state))

    const abortOne = new AbortController()
    const c1 = manager.ensureAwake(abortOne.signal)
    const c2 = manager.ensureAwake()
    const c3 = manager.ensureAwake()
    const c4 = manager.ensureAwake()
    const c5 = manager.ensureAwake()

    abortOne.abort(new Error('caller-1-cancelled'))
    await expect(c1).rejects.toThrow('caller-1-cancelled')

    nowMs = 1_450
    createGate.resolve({ id: 'sbx-coalesced', driver: 'e2b', template: 'tpl-1', createdAt: 1_000 })

    const results = await Promise.all([c2, c3, c4, c5])
    expect(counts.create).toBe(1)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(results.every(r => r.id === 'sbx-coalesced')).toBe(true)
    expect(manager.snapshot().lastWakeMs).toBe(1_450)

    // Already running -> returns cached instance immediately without extra driver calls
    expect((await manager.ensureAwake()).id).toBe('sbx-coalesced')
    expect(counts.create).toBe(1)

    // Pre-aborted signal rejects immediately
    const alreadyAborted = new AbortController()
    alreadyAborted.abort(new Error('already-aborted'))
    await expect(manager.ensureAwake(alreadyAborted.signal)).rejects.toThrow('already-aborted')

    // Pause and verify 5 concurrent connect calls also coalesce into 1 connect + 1 onPostResume
    await manager.pauseNow()
    expect(manager.snapshot().state).toBe('paused')
    nowMs = 2_000
    const [r1, r2, r3, r4, r5] = await Promise.all([
      manager.ensureAwake(),
      manager.ensureAwake(),
      manager.ensureAwake(),
      manager.ensureAwake(),
      manager.ensureAwake(),
    ])
    expect(counts.connect).toBe(1)
    expect(onPostResume).toHaveBeenCalledTimes(1)
    expect([r1.id, r2.id, r3.id, r4.id, r5.id]).toEqual([
      'sbx-coalesced', 'sbx-coalesced', 'sbx-coalesced', 'sbx-coalesced', 'sbx-coalesced',
    ])

    unsub()
    expect(states).toContain('waking')
    expect(states).toContain('running')
    expect(states).toContain('pausing')
    expect(states).toContain('paused')
    await manager.dispose()
  })

  it('tracks all lease kinds, enforces idempotent release, auto-expires approval leases, and schedules idle pause after prewarmGraceMs', async () => {
    vi.useFakeTimers()
    let clock = 10_000
    const onPrePause = vi.fn(async () => {})
    const { driver, counts } = createFakeDriver()

    const manager = new SandboxLeaseManager({
      driver,
      idlePauseMs: 5_000,
      prewarmGraceMs: 15_000,
      approvalHoldTimeoutMs: 45_000,
      hooks: { onPrePause },
      now: () => clock,
    })

    // Fire prewarm while cold -> wakes in background and protects for 15_000ms (> 5_000ms idlePauseMs)
    manager.prewarm()
    // Calling prewarm again while waking is a safe no-op that keeps grace window
    manager.prewarm()
    await vi.advanceTimersByTimeAsync(0)
    expect(manager.snapshot().state).toBe('running')

    // Advance 6_000ms (past idlePauseMs=5_000ms, but still inside prewarmGraceMs=15_000ms!)
    clock += 6_000
    await vi.advanceTimersByTimeAsync(6_000)
    expect(manager.snapshot().state).toBe('running')
    expect(counts.pause).toBe(0)

    // Calling prewarm while running extends grace window further
    manager.prewarm()

    // Acquire all 4 lease kinds
    const lTool = manager.acquireLease('tool')
    const lJob = manager.acquireLease('job')
    manager.acquireLease('manual', { timeoutMs: 10_000 })
    manager.acquireLease('approval')
    expect(manager.snapshot().leaseCounts).toEqual({ tool: 1, job: 1, approval: 1, manual: 1 })
    expect(manager.snapshot().activeLeases).toBe(4)

    // Idempotent release
    lTool.release()
    lTool.release()
    lJob.release()
    expect(manager.snapshot().activeLeases).toBe(2)

    // Advance 10_000ms -> manual lease with custom timeoutMs auto-releases
    clock += 10_000
    await vi.advanceTimersByTimeAsync(10_000)
    expect(manager.snapshot().leaseCounts).toEqual({ tool: 0, job: 0, approval: 1, manual: 0 })

    // Advance remaining 35_000ms -> approval lease hits 45_000ms default timeout and auto-releases!
    clock += 35_000
    await vi.advanceTimersByTimeAsync(35_000)
    expect(manager.snapshot().activeLeases).toBe(0)
    expect(manager.snapshot().state).toBe('running')

    // Now advance idlePauseMs (5_000ms) -> auto-pauses cleanly!
    clock += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(onPrePause).toHaveBeenCalledTimes(1)
    expect(counts.pause).toBe(1)
    expect(manager.snapshot().state).toBe('paused')
    expect(manager.snapshot().lastPauseMs).toBe(clock)

    await manager.dispose()
  })

  it('seamlessly queues wake requests arriving mid-pause without dropping requests or racing', async () => {
    const pauseGate = Promise.withResolvers<void>()
    const { driver, counts } = createFakeDriver({
      pause: () => pauseGate.promise,
    })

    const manager = new SandboxLeaseManager({ driver, idlePauseMs: 0 })
    await manager.ensureAwake()

    const pausingPromise = manager.pauseNow()
    expect(manager.snapshot().state).toBe('pausing')

    // Concurrent pauseNow joins the same in-flight pause
    const secondPause = manager.pauseNow()

    // While pausing, a new ensureAwake AND prewarm arrive!
    manager.prewarm()
    const wakeDuringPause = manager.ensureAwake()

    // Release pause -> manager finishes pause, immediately triggers connect(), and resolves wakeDuringPause!
    pauseGate.resolve()
    await Promise.all([pausingPromise, secondPause])
    const resumedInstance = await wakeDuringPause

    expect(resumedInstance.id).toBe('sbx-1')
    expect(counts.pause).toBe(1)
    expect(counts.connect).toBe(1)
    expect(manager.snapshot().state).toBe('running')

    await manager.dispose()
  })

  it('handles pauseNow edge cases, failed transitions, rebuild recovery, and stale-generation fencing', async () => {
    let shouldFailCreate = true
    const slowCreate = Promise.withResolvers<SandboxInstance>()
    let useSlowCreate = false

    const { driver, counts } = createFakeDriver({
      create: async () => {
        if (useSlowCreate) return slowCreate.promise
        if (shouldFailCreate) throw new Error('quota exceeded')
        return { id: 'sbx-fresh', driver: 'e2b', template: 'tpl-1', createdAt: 1 }
      },
      kill: async () => {
        throw new Error('already gone')
      },
    })

    const manager = new SandboxLeaseManager({ driver, idlePauseMs: 0 })

    // pauseNow while cold is a no-op
    await manager.pauseNow()
    expect(manager.snapshot().state).toBe('cold')

    // Failed create -> state becomes 'failed' with lastError
    await expect(manager.ensureAwake()).rejects.toThrow('quota exceeded')
    expect(manager.snapshot().state).toBe('failed')
    expect(manager.snapshot().lastError).toBe('quota exceeded')
    await expect(manager.pauseNow()).rejects.toThrow(/Cannot pause sandbox from state 'failed'/u)

    // Start a slow wake, then supersede it with rebuild() to test stale-generation fencing!
    useSlowCreate = true
    const supersededWake = manager.ensureAwake()
    expect(manager.snapshot().state).toBe('waking')

    useSlowCreate = false
    shouldFailCreate = false
    const rebuiltPromise = manager.rebuild()

    // Resolve the stale slowCreate after rebuild superseded its generation
    slowCreate.resolve({ id: 'sbx-stale', driver: 'e2b', template: 'tpl-1', createdAt: 1 })
    await expect(supersededWake).rejects.toThrow(/superseded/u)

    const rebuilt = await rebuiltPromise
    expect(rebuilt.id).toBe('sbx-fresh')
    expect(manager.snapshot().state).toBe('running')
    expect(manager.snapshot().lastError).toBeNull()

    // Rebuild from running state calls kill(sbx-fresh) (tolerating errors) and creates a new sandbox
    const rebuilt2 = await manager.rebuild()
    expect(counts.kill).toBe(1)
    expect(rebuilt2.id).toBe('sbx-fresh')

    await manager.dispose()
  })

  it('handles pauseNow joining an in-flight wake, unsupported pause capability, and pause hook failures', async () => {
    // 1. Driver without pauseResume capability
    const { driver: noPauseDriver } = createFakeDriver({
      capabilities: { pauseResume: false },
    })
    const noPauseMgr = new SandboxLeaseManager({ driver: noPauseDriver, idlePauseMs: 10 })
    await noPauseMgr.ensureAwake()
    await expect(noPauseMgr.pauseNow()).rejects.toThrow(/does not support pause\/resume/u)
    await noPauseMgr.dispose()

    // 2. pauseNow called while waking waits for wake then pauses; pre-pause failure enters 'failed'
    const wakeGate = Promise.withResolvers<SandboxInstance>()
    let failPrePause = false
    const { driver } = createFakeDriver({
      create: () => wakeGate.promise,
    })
    const mgr = new SandboxLeaseManager({
      driver,
      idlePauseMs: 0,
      hooks: {
        onPrePause: async () => {
          if (failPrePause) throw 'non-Error string failure'
        },
      },
    })

    const wakeP = mgr.ensureAwake()
    const pauseP = mgr.pauseNow()
    wakeGate.resolve({ id: 'sbx-w', driver: 'e2b', template: 'tpl-1', createdAt: 1 })
    await Promise.all([wakeP, pauseP])
    expect(mgr.snapshot().state).toBe('paused')

    // Resume then fail during onPrePause
    await mgr.ensureAwake()
    failPrePause = true
    await expect(mgr.pauseNow()).rejects.toBe('non-Error string failure')
    expect(mgr.snapshot().state).toBe('failed')
    expect(mgr.snapshot().lastError).toBe('non-Error string failure')

    await mgr.dispose()
  })

  it('supports dispose() with onDispose = none | pause | kill and blocks post-dispose operations', async () => {
    // 1. onDispose: 'pause' when running
    const { driver: dPause, counts: cPause } = createFakeDriver()
    const mPause = new SandboxLeaseManager({ driver: dPause, onDispose: 'pause', idlePauseMs: 0 })
    await mPause.ensureAwake()
    const l1 = mPause.acquireLease('manual')
    const finalSnapshots: SandboxLeaseSnapshot[] = []
    mPause.subscribe(s => finalSnapshots.push(s))

    await mPause.dispose()
    // Idempotent second dispose
    await mPause.dispose()
    l1.release()
    expect(cPause.pause).toBe(1)
    expect(finalSnapshots.at(-1)?.state).toBe('disposed')
    expect(mPause.snapshot().activeLeases).toBe(0)

    // Subscribing or calling mutating operations after dispose
    const postDisposer = mPause.subscribe(() => { throw new Error('should not fire') })
    postDisposer()
    mPause.prewarm()
    await expect(mPause.ensureAwake()).rejects.toThrow(/disposed/u)
    expect(() => mPause.acquireLease('tool')).toThrow(/disposed/u)
    await expect(mPause.pauseNow()).rejects.toThrow(/disposed/u)
    await expect(mPause.rebuild()).rejects.toThrow(/disposed/u)

    // 2. onDispose: 'kill' (including tolerated kill error & active timer cleanup on dispose)
    const { driver: dKill, counts: cKill } = createFakeDriver({
      kill: async () => { throw new Error('kill failed during dispose') },
    })
    const mKill = new SandboxLeaseManager({
      driver: dKill,
      initialSandboxId: 'sbx-to-kill',
      onDispose: 'kill',
    })
    mKill.acquireLease('approval')
    await mKill.dispose()
    expect(cKill.kill).toBe(1)

    // 3. Dispose while wake is in-flight aborts wake and hits disposed generation fence
    const inflightGate = Promise.withResolvers<SandboxInstance>()
    const { driver: dInflight } = createFakeDriver({
      create: () => inflightGate.promise,
    })
    const mInflight = new SandboxLeaseManager({ driver: dInflight, onDispose: 'none' })
    const waking = mInflight.ensureAwake()
    const disposeTask = mInflight.dispose()
    inflightGate.resolve({ id: 'sbx-late', driver: 'e2b', template: 'tpl-1', createdAt: 1 })
    await expect(waking).rejects.toThrow(/disposed/u)
    await disposeTask

    // 4. Fire-and-forget prewarm failure and acquireLease mid-pause wake handoff
    const pauseHold = Promise.withResolvers<void>()
    let failConnect = false
    const { driver: dMid } = createFakeDriver({
      pause: () => pauseHold.promise,
      connect: async id => {
        if (failConnect) throw new Error('background wake failed')
        return { id, driver: 'e2b', template: 'tpl-1', createdAt: 1 }
      },
    })
    const mMid = new SandboxLeaseManager({ driver: dMid, idlePauseMs: 0, createOptions: { timeoutSec: 120 } })
    await mMid.ensureAwake()
    const pTask = mMid.pauseNow()
    const heldLease = mMid.acquireLease('tool')
    failConnect = true
    pauseHold.resolve()
    await pTask
    await new Promise(resolve => { setTimeout(resolve, 10) })
    expect(mMid.snapshot().state).toBe('failed')
    mMid.prewarm()
    await new Promise(resolve => { setTimeout(resolve, 10) })
    heldLease.release()
    await mMid.dispose()
  })

  it('falls back from SANDBOX_NOT_FOUND on connect to create + onCreated, and rethrows other connect errors', async () => {
    let connectError: unknown = Object.assign(new Error('not found'), { code: 'SANDBOX_NOT_FOUND' })
    const onCreated = vi.fn(async () => {})
    const onPostResume = vi.fn(async () => {})
    const { driver, counts } = createFakeDriver({
      connect: async () => { throw connectError },
    })

    const mgr = new SandboxLeaseManager({
      driver,
      initialSandboxId: 'sbx-stale-id',
      initialState: 'paused',
      idlePauseMs: 0,
      hooks: { onCreated, onPostResume },
    })

    const inst = await mgr.ensureAwake()
    expect(inst.id).toBe('sbx-1')
    expect(counts.connect).toBe(1)
    expect(counts.create).toBe(1)
    expect(onCreated).toHaveBeenCalledTimes(1)
    expect(onPostResume).not.toHaveBeenCalled()
    expect(mgr.snapshot().sandboxId).toBe('sbx-1')
    await mgr.dispose()

    // Non-SANDBOX_NOT_FOUND connect error still fails
    connectError = Object.assign(new Error('auth failed'), { code: 'SANDBOX_AUTH_FAILED' })
    const mgrErr = new SandboxLeaseManager({
      driver,
      initialSandboxId: 'sbx-auth-err',
      initialState: 'paused',
      idlePauseMs: 0,
    })
    await expect(mgrErr.ensureAwake()).rejects.toThrow('auth failed')
    expect(mgrErr.snapshot().state).toBe('failed')
    await mgrErr.dispose()
  })

  it('supports updateTimeouts() and destroy() back to reusable cold state', async () => {
    vi.useFakeTimers()
    let clock = 1_000
    let killError: unknown
    const { driver, counts } = createFakeDriver({
      kill: async () => {
        if (killError !== undefined) throw killError
      },
    })

    const mgr = new SandboxLeaseManager({
      driver,
      idlePauseMs: 60_000,
      approvalHoldTimeoutMs: 45_000,
      now: () => clock,
    })

    // Cold destroy is a clean no-op without calling kill
    await mgr.destroy()
    expect(counts.kill).toBe(0)
    expect(mgr.snapshot().state).toBe('cold')

    await mgr.ensureAwake()
    // updateTimeouts re-arms active idle timer immediately
    mgr.updateTimeouts({ idlePauseMs: 5_000, approvalHoldTimeoutMs: 2_000 })
    clock += 5_000
    await vi.advanceTimersByTimeAsync(5_000)
    expect(mgr.snapshot().state).toBe('paused')
    expect(counts.pause).toBe(1)

    // Resume, acquire timed approval lease using updated 2_000ms timeout, then destroy()
    await mgr.ensureAwake()
    mgr.acquireLease('approval')
    expect(mgr.snapshot().activeLeases).toBe(1)

    const states: string[] = []
    mgr.subscribe(s => states.push(s.state))
    await mgr.destroy()
    expect(counts.kill).toBe(1)
    expect(mgr.snapshot()).toEqual({
      state: 'cold',
      sandboxId: null,
      activeLeases: 0,
      leaseCounts: { tool: 0, job: 0, approval: 0, manual: 0 },
      lastWakeMs: null,
      lastPauseMs: null,
      lastError: null,
    })
    expect(states.at(-1)).toBe('cold')

    // Recreate after destroy works seamlessly
    const recreated = await mgr.ensureAwake()
    expect(recreated.id).toBe('sbx-2')

    // Tolerates SANDBOX_NOT_FOUND on kill during destroy()
    killError = Object.assign(new Error('already deleted'), { code: 'SANDBOX_NOT_FOUND' })
    await mgr.destroy()
    expect(mgr.snapshot().state).toBe('cold')
    expect(mgr.snapshot().sandboxId).toBeNull()

    // Non-SANDBOX_NOT_FOUND kill error marks failed and rethrows
    killError = undefined
    await mgr.ensureAwake()
    killError = new Error('control plane 500')
    await expect(mgr.destroy()).rejects.toThrow('control plane 500')
    expect(mgr.snapshot().state).toBe('failed')
    expect(mgr.snapshot().lastError).toBe('control plane 500')

    // updateTimeouts/destroy throw after dispose
    await mgr.dispose()
    expect(() => mgr.updateTimeouts({ idlePauseMs: 10_000 })).toThrow(/disposed/u)
    await expect(mgr.destroy()).rejects.toThrow(/disposed/u)
  })

  it('kills half-initialized sandboxes and resets sandboxId when onCreated fails so retry runs onCreated cleanly', async () => {
    let failOnCreated = true
    const killedIds: string[] = []
    const onCreatedIds: string[] = []
    const onPostResume = vi.fn(async () => {})
    const { driver, counts } = createFakeDriver({
      kill: async id => {
        killedIds.push(id)
      },
    })

    const mgr = new SandboxLeaseManager({
      driver,
      idlePauseMs: 0,
      hooks: {
        onCreated: async instance => {
          onCreatedIds.push(instance.id)
          if (failOnCreated) {
            throw new Error('envd session HTTP 502')
          }
        },
        onPostResume,
      },
    })

    await expect(mgr.ensureAwake()).rejects.toThrow('envd session HTTP 502')
    expect(mgr.snapshot().state).toBe('failed')
    expect(mgr.snapshot().sandboxId).toBeNull()
    expect(killedIds).toEqual(['sbx-1'])

    failOnCreated = false
    const recovered = await mgr.ensureAwake()
    expect(recovered.id).toBe('sbx-2')
    expect(counts.create).toBe(2)
    expect(counts.connect).toBe(0)
    expect(onCreatedIds).toEqual(['sbx-1', 'sbx-2'])
    expect(onPostResume).not.toHaveBeenCalled()
    expect(mgr.snapshot().state).toBe('running')

    // Superseded onCreated failure kills stale instance without clobbering newer sandboxId
    const staleHookGate = Promise.withResolvers<void>()
    let blockFirstHook = true
    const { driver: d2 } = createFakeDriver({
      kill: async id => {
        killedIds.push(id)
      },
    })
    const mgr2 = new SandboxLeaseManager({
      driver: d2,
      idlePauseMs: 0,
      hooks: {
        onCreated: async () => {
          if (blockFirstHook) {
            blockFirstHook = false
            await staleHookGate.promise
            throw new Error('stale-hook-failed')
          }
        },
      },
    })
    const staleWake = mgr2.ensureAwake()
    await Promise.resolve()
    const freshRebuilt = await mgr2.rebuild()
    expect(freshRebuilt.id).toBe('sbx-2')
    staleHookGate.resolve()
    await expect(staleWake).rejects.toThrow('stale-hook-failed')
    expect(mgr2.snapshot().sandboxId).toBe('sbx-2')

    await mgr2.dispose()
    await mgr.dispose()
  })
})
