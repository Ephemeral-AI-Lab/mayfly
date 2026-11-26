/** BTW command access metadata, inherited history floor, and exact-generation cleanup. @module */
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it, vi } from 'vitest'
import { HostKey, type HostClient } from '../../src/client/types.ts'
import type { RemoteFeatureSelection } from '../../src/app/features.ts'
import { RemoteFeatureCommandRegistry } from '../../src/app/features/commands.ts'
import { mountRemoteBtwOperations } from '../../src/app/operations/btw.ts'
import { RemotePresentSlot, type RemoteOperationsContext } from '../../src/app/operations/support.ts'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function fixture(floor: number | null = 25) {
  const ref = { host: HostKey('one'), sessionId: SessionId('lead') }
  const child = { ...ref, sessionId: SessionId('btw') }
  const topology = new Set<() => void>()
  const connections = new Set<() => void>()
  const subscribe = (listeners: Set<() => void>) => (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  let generation = 1
  const client = { key: ref.host, state: { getSnapshot: () => ({ generation }), subscribe: subscribe(connections) } } as unknown as HostClient
  let current: RemoteFeatureSelection | undefined = { ref, client, binding: {} as SessionBinding }
  let attached: readonly HostClient[] = [client]
  const hosts = { current: () => current, list: () => attached, subscribe: subscribe(topology) }
  const locale = { register: vi.fn(), subscribe: vi.fn(() => () => {}), translate: vi.fn((_namespace: string, key: string) => key) }
  const effect = (fn: () => unknown) => { fn(); return () => {} }
  const ctx = { effect, mayflyLocale: locale, get: (name: string) => name === 'mayflyLocale' ? locale : undefined, inject: (_names: readonly string[], callback: (scope: unknown) => void) => { callback({ mayflyLocale: locale, effect }) } }
  const binding = {} as SessionBinding
  const session = { parent: ref, child, view: { ready: Promise.resolve(binding) }, selection: { ref: child, cwd: '/host/repo', ...floor === null ? {} : { historyFloorSeq: floor } } }
  const ask = vi.fn(async () => ({ ok: true as const, value: session }))
  const active = vi.fn(() => ({ parent: ref, child }))
  const close = vi.fn(() => true)
  const present = vi.fn()
  const closePresent = vi.fn()
  const slot = new RemotePresentSlot({ present, closePresent })
  const notice = { set: vi.fn() }
  const commands = new RemoteFeatureCommandRegistry()
  const context = { base: { ctx, hosts, notice, commands }, options: { btw: { ask, current: active, close } }, presentSlot: slot } as unknown as RemoteOperationsContext
  const unmount = mountRemoteBtwOperations(context)
  const command = commands.list()[0]!
  return { ref, child, client, binding, session, ask, active, close, present, closePresent, slot, notice, commands, command, unmount, topology, connections,
    execute: (text: string, signal = new AbortController().signal) => command.execute(text, signal),
    reconnect() { generation += 1; for (const listener of connections) listener() },
    select(next: RemoteFeatureSelection | undefined) { current = next; for (const listener of topology) listener() },
    detach() { attached = []; current = undefined; for (const listener of topology) listener() },
  }
}

describe('native BTW command composition', () => {
  it('presents the exact BTW binding with inherited history and closes only that view', async () => {
    const f = fixture()
    await f.execute(' explain this ')
    expect(f.ask).toHaveBeenCalledWith(f.ref, 'explain this', { signal: expect.any(AbortSignal) })
    expect(f.present).toHaveBeenCalledWith(f.child, f.binding, { kind: 'btw', access: 'interactive', label: 'explain this', cwd: '/host/repo', historyFloorSeq: 25 })
    expect(f.notice.set).toHaveBeenLastCalledWith('asked the side question', 'info')
    await f.execute('')
    expect(f.closePresent).toHaveBeenCalledWith(f.child)
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.notice.set).toHaveBeenLastCalledWith('dismissed the side question', 'info')
    f.unmount()
    expect(f.commands.list()).toEqual([])
    expect(f.topology.size + f.connections.size).toBe(0)
    await f.execute('after unload')
    expect(f.ask).toHaveBeenCalledOnce()
  })

  it.each([
    ['  first\r\n\nsecond\rthird\n  ', 'first second third'],
    ['x'.repeat(60), 'x'.repeat(60)],
    ['x'.repeat(61), `${'x'.repeat(57)}...`],
  ])('keeps the native side question label for %j', async (question, expected) => {
    const f = fixture()
    await f.execute(question)
    expect(f.ask).toHaveBeenCalledWith(f.ref, question.trim(), { signal: expect.any(AbortSignal) })
    expect(f.present.mock.calls[0]![2]).toMatchObject({ label: expected })
    f.unmount()
  })

  it('treats the bare command as close and refuses missing questions without creating Host work', async () => {
    const f = fixture()
    const cancelled = new AbortController(); cancelled.abort()
    await f.execute('', cancelled.signal)
    expect(f.close).not.toHaveBeenCalled()
    await f.execute(' ')
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.notice.set).toHaveBeenLastCalledWith('dismissed the side question', 'info')
    f.close.mockReturnValue(false)
    await expect(f.execute('')).rejects.toThrow('no side question is open')
    expect(f.ask).not.toHaveBeenCalled()
    await f.execute('close')
    expect(f.ask).toHaveBeenCalledWith(f.ref, 'close', { signal: expect.any(AbortSignal) })
    f.unmount()
  })

  it('preserves absence of a history floor, auto-creates a session when ensureSession is wired, and reports failures', async () => {
    const f = fixture(null)
    await f.execute('question')
    expect(f.present.mock.calls[0]![2]).not.toHaveProperty('historyFloorSeq')
    f.ask.mockResolvedValueOnce({ ok: false, error: { code: 'fork-denied', message: 'fork denied' } } as never)
    await expect(f.execute('denied')).rejects.toMatchObject({ code: 'fork-denied' })
    f.select(undefined)
    await expect(f.execute('sessionless')).rejects.toThrow('no active session for a side question')
    const ensuredSelection = { ref: f.ref, client: f.client, binding: f.binding } as RemoteFeatureSelection
    f.unmount()

    const locale2 = { register: vi.fn(), subscribe: vi.fn(() => () => {}), translate: vi.fn((_namespace: string, key: string) => key) }
    const effect2 = (fn: () => unknown) => { fn(); return () => {} }
    let createdCurrent: RemoteFeatureSelection | undefined
    const topologies2 = new Set<() => void>()
    const commands2 = new RemoteFeatureCommandRegistry()
    const slot2 = new RemotePresentSlot({ present: f.present, closePresent: f.closePresent })
    const ensureSession = vi.fn(async () => {
      createdCurrent = ensuredSelection
      for (const listener of topologies2) listener()
      return ensuredSelection
    })
    const preparePrompt = vi.fn(async () => {})
    const unmount2 = mountRemoteBtwOperations({
      base: {
        ctx: { effect: effect2, mayflyLocale: locale2, get: (name: string) => name === 'mayflyLocale' ? locale2 : undefined, inject: (_deps: readonly string[], cb: (scope: unknown) => void) => { cb({ mayflyLocale: locale2, effect: effect2 }) } },
        hosts: { current: () => createdCurrent, list: () => [f.client], subscribe: (fn: () => void) => { topologies2.add(fn); return () => { topologies2.delete(fn) } } },
        notice: f.notice,
        commands: commands2,
        ensureSession,
        preparePrompt,
      } as unknown as RemoteOperationsContext['base'],
      options: { btw: { ask: f.ask, current: f.active, close: f.close } } as unknown as RemoteOperationsContext['options'],
      presentSlot: slot2,
    })
    try {
      const cmd = commands2.list()[0]!
      expect(cmd.scope).toBe('sessionless')
      f.ask.mockClear(); f.present.mockClear()
      await cmd.execute('side question', new AbortController().signal)
      expect(ensureSession).toHaveBeenCalledOnce()
      expect(preparePrompt).toHaveBeenCalledExactlyOnceWith(ensuredSelection, expect.any(AbortSignal))
      expect(f.ask).toHaveBeenCalledWith(f.ref, 'side question', { signal: expect.any(AbortSignal) })
      expect(f.present).toHaveBeenCalledOnce()
      // Cancelled during ensureSession -> never calls preparePrompt or ask
      createdCurrent = undefined
      f.ask.mockClear()
      const gate = deferred<RemoteFeatureSelection>()
      ensureSession.mockReturnValueOnce(gate.promise)
      const cancelled = new AbortController()
      const inflight = cmd.execute('aborted', cancelled.signal)
      cancelled.abort()
      gate.resolve(ensuredSelection)
      await inflight
      expect(f.ask).not.toHaveBeenCalled()
    } finally { unmount2() }
  })

  it('aborts pending work on reconnection and never presents a late BTW binding', async () => {
    const f = fixture()
    const ready = deferred<SessionBinding>()
    const asking = deferred<Awaited<ReturnType<typeof f.ask>>>()
    f.ask.mockReturnValueOnce(asking.promise)
    const pending = f.execute('late')
    f.reconnect()
    const capturedSignal = (f.ask.mock.calls[0] as unknown as readonly [unknown, unknown, { readonly signal: AbortSignal }])[2].signal
    expect(capturedSignal.aborted).toBe(true)
    asking.resolve({ ok: true, value: { ...f.session, view: { ready: ready.promise } } })
    ready.resolve(f.binding)
    await pending
    expect(f.present).not.toHaveBeenCalled()
    expect(f.close).toHaveBeenCalledOnce()
    expect(f.notice.set).not.toHaveBeenCalled()
    f.unmount()
  })

  it('keeps a newer native BTW active and suppresses failures after detach or unload', async () => {
    const f = fixture()
    const asking = deferred<Awaited<ReturnType<typeof f.ask>>>()
    f.ask.mockReturnValueOnce(asking.promise)
    const pending = f.execute('older')
    f.active.mockReturnValue({ parent: f.ref, child: { ...f.child, sessionId: SessionId('newer') } })
    f.select({ ref: f.ref, client: { ...f.client }, binding: {} as SessionBinding })
    asking.resolve({ ok: true, value: f.session })
    await pending
    expect(f.close).not.toHaveBeenCalled()
    const failed = deferred<Awaited<ReturnType<typeof f.ask>>>()
    f.select({ ref: f.ref, client: f.client, binding: {} as SessionBinding })
    f.ask.mockReturnValueOnce(failed.promise)
    const pendingFailure = f.execute('detached')
    f.detach()
    failed.reject(new Error('stale native failure'))
    await expect(pendingFailure).resolves.toBeUndefined()
    f.unmount()
  })

  it('rejects a pre-aborted generation before creating Host work and suppresses late failed results', async () => {
    const f = fixture()
    const signal = new AbortController(); signal.abort()
    await f.execute('already cancelled', signal.signal)
    expect(f.ask).not.toHaveBeenCalled()
    const asking = deferred<Awaited<ReturnType<typeof f.ask>>>()
    f.ask.mockReturnValueOnce(asking.promise)
    const pending = f.execute('unload')
    f.unmount()
    asking.resolve({ ok: false, error: { code: 'stale' } } as never)
    await expect(pending).resolves.toBeUndefined()
    expect(f.present).not.toHaveBeenCalled()
  })

  it('does not create a side question if its caller retires during native scope capture', async () => {
    const f = fixture()
    const caller = new AbortController()
    vi.spyOn(f.client.state, 'getSnapshot').mockImplementationOnce(() => {
      caller.abort()
      return { generation: 1 } as ReturnType<typeof f.client.state.getSnapshot>
    })
    await f.execute('cancelled while observing the Host', caller.signal)
    expect(f.ask).not.toHaveBeenCalled()
    f.unmount()
  })
})
