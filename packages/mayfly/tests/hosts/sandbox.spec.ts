/**
 * Generation-fenced passive cloud sandbox status poller tests.
 *
 * @module @ephemeral-ai/mayfly/tests/hosts/sandbox
 */

import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-api-remotes/client'
import type { MayflySandboxStatus } from '@ephemeral-ai/mayfly-host/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostKey, type SessionRef } from '../../src/client/types.ts'
import { DEFAULT_SANDBOX_POLL_MS, RemoteSandboxPoller } from '../../src/hosts/sandbox.ts'

const REF_A: SessionRef = { host: HostKey('host-a'), sessionId: SessionId('sess-a') }
const REF_B: SessionRef = { host: HostKey('host-a'), sessionId: SessionId('sess-b') }

function makeStatus(overrides: Partial<MayflySandboxStatus> = {}): MayflySandboxStatus {
  return {
    enabled: true,
    state: 'running',
    sandboxId: 'sbx-1',
    storageTier: 'loop-ext4',
    activeLeases: 0,
    currentBranch: 'main',
    publishedLayer: null,
    lastWakeMs: 100,
    lastPauseMs: null,
    lastError: null,
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('RemoteSandboxPoller', () => {
  it('validates positive finite poll intervals and exposes the default interval', () => {
    expect(DEFAULT_SANDBOX_POLL_MS).toBe(5_000)
    for (const invalid of [0, -10, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new RemoteSandboxPoller(async () => ({ ok: true, value: makeStatus() }), invalid))
        .toThrow('Sandbox poll interval must be positive and finite')
    }
  })

  it('polls passively, deduplicates in-flight refreshes, and schedules periodic follow-ups', async () => {
    vi.useFakeTimers()
    const gate = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    const read = vi.fn((_ref: SessionRef, _signal: AbortSignal) => gate.promise)
    const poller = new RemoteSandboxPoller(read, 1_000)
    const notifications = vi.fn()
    const off = poller.subscribe(notifications)

    // Refresh before attach is a safe no-op.
    await poller.refresh()
    expect(read).not.toHaveBeenCalled()

    poller.attach(REF_A)
    await vi.advanceTimersByTimeAsync(0)
    expect(poller.snapshot().pending).toBe(true)
    expect(read).toHaveBeenCalledOnce()

    // Concurrent refresh shares the same generation promise.
    const shared = poller.refresh()
    expect(read).toHaveBeenCalledOnce()

    const running = makeStatus({ state: 'running' })
    gate.resolve({ ok: true, value: running })
    await shared
    expect(poller.snapshot()).toMatchObject({
      ref: REF_A,
      pending: false,
      result: { ok: true, value: running },
    })

    // Next scheduled poll fires after intervalMs.
    const paused = makeStatus({ state: 'paused' })
    read.mockResolvedValueOnce({ ok: true, value: paused })
    await vi.advanceTimersByTimeAsync(1_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(poller.snapshot().result).toEqual({ ok: true, value: paused })

    off()
    const countBefore = notifications.mock.calls.length
    poller.attach(null)
    expect(notifications).toHaveBeenCalledTimes(countBefore)
    await poller.dispose()
  })

  it('fences stale poll completions and rejections across selection changes and accept() updates', async () => {
    vi.useFakeTimers()
    const first = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    const second = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    const read = vi
      .fn<(_ref: SessionRef, _signal: AbortSignal) => Promise<RemoteResult<MayflySandboxStatus>>>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)

    const poller = new RemoteSandboxPoller(read, 2_000)
    poller.attach(REF_A)
    await vi.advanceTimersByTimeAsync(0)
    const signalA = read.mock.calls[0]![1]

    // Switching to REF_B aborts REF_A and fences its late settlement.
    poller.attach(REF_B)
    expect(signalA.aborted).toBe(true)
    first.resolve({ ok: true, value: makeStatus({ sandboxId: 'stale-a' }) })
    await vi.advanceTimersByTimeAsync(0)
    expect(poller.snapshot().ref).toBe(REF_B)
    expect(poller.snapshot().result).toBeUndefined()

    // accept() for another session is ignored.
    poller.accept(REF_A, makeStatus({ sandboxId: 'wrong-session' }))
    expect(poller.snapshot().result).toBeUndefined()

    // accept() for the active session aborts the in-flight poll, publishes immediately, and resets the timer.
    const signalB = read.mock.calls[1]![1]
    const immediate = makeStatus({ state: 'paused', publishedLayer: 'L2' })
    poller.accept(REF_B, immediate)
    expect(signalB.aborted).toBe(true)
    expect(poller.snapshot().result).toEqual({ ok: true, value: immediate })

    // Late rejection from superseded second poll is ignored.
    second.reject(new Error('superseded failure'))
    await vi.advanceTimersByTimeAsync(0)
    expect(poller.snapshot().result).toEqual({ ok: true, value: immediate })

    // Scheduled follow-up after accept() records transport errors when owned.
    read.mockRejectedValueOnce(new Error('network down'))
    await vi.advanceTimersByTimeAsync(2_000)
    expect(poller.snapshot().error).toBeInstanceOf(Error)
    expect(poller.snapshot().result).toBeUndefined()

    await poller.dispose()
    // Post-dispose calls are inert.
    poller.attach(REF_A)
    poller.accept(REF_A, immediate)
    await poller.refresh()
    await poller.dispose()
    expect(poller.snapshot().ref).toBeUndefined()
  })
})
