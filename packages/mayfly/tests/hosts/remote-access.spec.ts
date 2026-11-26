/** Slot-free `remoteAccess/follow` snapshot tracking, delta updates, and owner/peer capability answers. @module */
import { readFileSync } from 'node:fs'
import { RemoteStream, type RemoteStreamOptions } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteAccessFrame } from '@deepseek-ai/dsh-api-remote-access/types'
import type { WorkspaceId } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { HostKey, type HostClient } from '../../src/client/types.ts'
import { HostAccessTracker } from '../../src/hosts/remote-access.ts'

interface Channel {
  readonly signal: AbortSignal
  emit(frame: RemoteAccessFrame): void
  end(): void
  fail(error: unknown): void
  closed: boolean
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})
const flush = async (): Promise<void> => { await new Promise<void>(resolve => setImmediate(resolve)) }

function makeHost(key: string, mounted = true): {
  readonly key: HostKey
  readonly client: HostClient
  readonly channels: Channel[]
  readonly open: ReturnType<typeof vi.fn>
} {
  const hostKey = HostKey(key)
  const channels: Channel[] = []
  const open = vi.fn((signal: AbortSignal) => ({
    async *[Symbol.asyncIterator]() {
      const queue: RemoteAccessFrame[] = []
      let failure: { readonly error: unknown } | undefined
      let ended = false
      let wake = (): void => {}
      const channel: Channel = {
        signal,
        closed: false,
        emit: frame => { queue.push(frame); wake() },
        end: () => { ended = true; wake() },
        fail: error => { failure = { error }; wake() },
      }
      channels.push(channel)
      const onAbort = (): void => { wake() }
      signal.addEventListener('abort', onAbort)
      try {
        while (!signal.aborted) {
          if (queue.length === 0 && failure === undefined && !ended) {
            await new Promise<void>(resolve => { wake = resolve })
          }
          if (signal.aborted) return
          if (failure !== undefined) throw failure.error
          if (ended) return
          while (queue.length > 0) yield queue.shift()!
        }
      } finally {
        signal.removeEventListener('abort', onAbort)
        channel.closed = true
      }
    },
  }))
  const client = {
    key: hostKey,
    remote: {
      ...(mounted ? { remoteAccess: { follow: open } } : {}),
      $stream: vi.fn((options: RemoteStreamOptions<RemoteAccessFrame>) =>
        new RemoteStream<RemoteAccessFrame>({ generation: { getSnapshot: () => 1 } } as never, options)),
    },
  } as unknown as HostClient
  return { key: hostKey, client, channels, open }
}

function topology(initial: HostClient[] = []) {
  let list = [...initial]
  const listeners = new Set<() => void>()
  return {
    list: () => list,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    listeners,
    set(next: HostClient[]) {
      list = Array.from(next)
      for (const listener of Array.from(listeners)) listener()
    },
  }
}

describe('HostAccessTracker', () => {
  it('stays headless and never imports the Web slots client entry', () => {
    for (const rel of ['../../src/hosts/remote-access.ts', '../../src/client/bundle.ts', '../../src/client/remote-face.ts']) {
      const source = readFileSync(new URL(rel, import.meta.url), 'utf8')
      expect(source).not.toContain('@deepseek-ai/dsh-api-remote-access/client')
    }
  })

  it('defaults to open before baseline or when remoteAccess is unmounted, and grants all actions to owner peers', async () => {
    const unmounted = makeHost('legacy', false)
    const owner = makeHost('owner', true)
    const hosts = topology([unmounted.client, owner.client])
    const tracker = new HostAccessTracker(hosts)
    cleanups.push(() => tracker.dispose())

    expect(tracker.can(HostKey('unknown'), 'settings/mutate')).toBe(true)
    expect(tracker.restricted(HostKey('unknown'))).toBe(false)
    expect(tracker.can(unmounted.key, 'settings/mutate')).toBe(true)
    expect(tracker.restricted(unmounted.key)).toBe(false)
    expect(tracker.can(owner.key, 'settings/mutate')).toBe(true)
    expect(tracker.restricted(owner.key)).toBe(false)

    await flush()
    const changed = vi.fn()
    const off = tracker.subscribe(changed)
    owner.channels[0]!.emit({ type: 'baseline', owner: true })
    await flush()
    expect(changed).toHaveBeenCalledOnce()
    expect(tracker.can(owner.key, 'settings/mutate')).toBe(true)
    expect(tracker.can(owner.key, 'session/prompt', { kind: 'session', id: 's1' })).toBe(true)
    expect(tracker.restricted(owner.key)).toBe(false)

    // Spurious delta or carrier failure on an owner stream leaves owner answers intact.
    owner.channels[0]!.emit({ type: 'remove', resource: { kind: 'global' } })
    owner.channels[0]!.fail(new Error('socket dropped'))
    await flush()
    expect(tracker.can(owner.key, 'settings/mutate')).toBe(true)
    expect(tracker.restricted(owner.key)).toBe(false)
    off()
  })

  it('tracks global and resource grants, applies upsert/remove deltas, and closes grants when a restricted stream fails', async () => {
    const peer = makeHost('peer')
    const hosts = topology([peer.client])
    const tracker = new HostAccessTracker(hosts)
    cleanups.push(() => tracker.dispose())
    const events = vi.fn()
    tracker.subscribe(events)

    await flush()
    peer.channels[0]!.emit({
      type: 'baseline',
      owner: false,
      grants: [
        { resource: { kind: 'global' }, actions: ['settings/describe', 'mcpManager/watch'] },
        { resource: { kind: 'session', id: SessionId('s1') }, actions: ['session/events'] },
        { resource: { kind: 'session', id: SessionId('s2') }, actions: ['session/prompt'] },
      ],
    })
    await flush()

    expect(tracker.restricted(peer.key)).toBe(true)
    expect(tracker.can(peer.key, 'settings/describe')).toBe(true)
    expect(tracker.can(peer.key, 'settings/mutate')).toBe(false)
    expect(tracker.can(peer.key, 'session/events', { kind: 'session', id: 's1' })).toBe(true)
    expect(tracker.can(peer.key, 'session/prompt', { kind: 'session', id: 's1' })).toBe(false)
    expect(tracker.can(peer.key, 'session/prompt', { kind: 'session', id: 's2' })).toBe(true)
    expect(tracker.can(peer.key, 'workspace/rename', { kind: 'workspace', id: 'w1' })).toBe(false)

    // Upsert global, existing resource kind, and brand-new resource kind.
    peer.channels[0]!.emit({
      type: 'upsert',
      grant: { resource: { kind: 'global' }, actions: ['settings/describe', 'settings/mutate'] },
    })
    peer.channels[0]!.emit({
      type: 'upsert',
      grant: { resource: { kind: 'workspace', id: 'w1' as WorkspaceId }, actions: ['workspace/rename'] },
    })
    await flush()
    expect(tracker.can(peer.key, 'settings/mutate')).toBe(true)
    expect(tracker.can(peer.key, 'workspace/rename', { kind: 'workspace', id: 'w1' })).toBe(true)

    // Remove global and resource-scoped grants.
    peer.channels[0]!.emit({ type: 'remove', resource: { kind: 'session', id: SessionId('s2') } })
    peer.channels[0]!.emit({ type: 'remove', resource: { kind: 'global' } })
    await flush()
    expect(tracker.can(peer.key, 'session/prompt', { kind: 'session', id: 's2' })).toBe(false)
    expect(tracker.can(peer.key, 'settings/mutate')).toBe(false)
    expect(tracker.can(peer.key, 'session/events', { kind: 'session', id: 's1' })).toBe(true)

    // Premature end after an accepted baseline triggers a carrier reconnect while keeping grants;
    // a terminal error closes remaining grants.
    peer.channels[0]!.end()
    await flush()
    expect(tracker.can(peer.key, 'session/events', { kind: 'session', id: 's1' })).toBe(true)
    peer.channels.at(-1)!.fail(new Error('terminal access failure'))
    await flush()
    expect(tracker.restricted(peer.key)).toBe(true)
    expect(tracker.can(peer.key, 'session/events', { kind: 'session', id: 's1' })).toBe(false)
    expect(events).toHaveBeenCalled()
  })

  it('keeps open answers when a stream ends before its opening baseline, and retires streams on detach, replacement, and dispose', async () => {
    const first = makeHost('alpha')
    const replacement = makeHost('alpha')
    const preBaseline = makeHost('beta')
    const hosts = topology([first.client, preBaseline.client])
    const tracker = new HostAccessTracker(hosts)
    cleanups.push(() => tracker.dispose())

    await flush()
    preBaseline.channels[0]!.end()
    first.channels[0]!.emit({ type: 'baseline', owner: false, grants: [] })
    await flush()
    expect(tracker.can(preBaseline.key, 'settings/mutate')).toBe(true)
    expect(tracker.can(first.key, 'settings/mutate')).toBe(false)

    // Replacing the HostClient under the same HostKey closes the old stream and opens the new one.
    const listener = vi.fn()
    tracker.subscribe(listener)
    hosts.set([replacement.client])
    await flush()
    expect(first.channels[0]!.closed).toBe(true)
    expect(preBaseline.channels[0]!.closed).toBe(true)
    expect(tracker.can(replacement.key, 'settings/mutate')).toBe(true)
    expect(listener).toHaveBeenCalled()

    // Unrelated topology tick keeps the active stream untouched.
    hosts.set([replacement.client])
    expect(replacement.open).toHaveBeenCalledOnce()

    const queuedTopology = [...hosts.listeners][0]!
    await tracker.dispose()
    await tracker.dispose()
    expect(replacement.channels[0]!.closed).toBe(true)
    expect(hosts.listeners.size).toBe(0)
    queuedTopology()
    const lateOff = tracker.subscribe(() => {})
    lateOff()
  })
})
