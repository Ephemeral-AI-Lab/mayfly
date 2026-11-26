/**
 * Slot-free reader of each attached Host's `remoteAccess/follow` snapshot. It
 * answers whether this Peer may call one Remote action, for read-only badges;
 * the Host stays the authority and refuses denied calls itself.
 * @module @ephemeral-ai/mayfly/hosts/remote-access
 */
import { RemoteSnapshotStream, RemoteStreamCarrierError } from '@deepseek-ai/dsh-api-gateway/client'
import type { RemoteAccessFrame, RemoteAccessGrant } from '@deepseek-ai/dsh-api-remote-access/types'
import type { HostClient, HostKey } from '../client/types.ts'

type Baseline = Extract<RemoteAccessFrame, { readonly type: 'baseline' }>
type Delta = Exclude<RemoteAccessFrame, Baseline>

/** A resource an action names, as the access snapshot keys it. */
export interface HostAccessResource {
  readonly kind: string
  readonly id: string
}

/** The attached Hosts the tracker follows. */
export interface HostAccessTopology {
  list(): readonly HostClient[]
  subscribe(listener: () => void): () => void
}

/**
 * One Host's access answer source: `open` before a baseline or when the Host
 * serves no snapshot, `owner` for the owner Peer, `granted` for a restricted
 * Peer, `closed` once a restricted Peer's stream failed.
 */
type HostAccessState =
  | { readonly kind: 'open' }
  | { readonly kind: 'owner' }
  | { readonly kind: 'closed' }
  | {
    readonly kind: 'granted'
    readonly global: ReadonlySet<string>
    readonly resources: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>
  }

type Granted = Extract<HostAccessState, { readonly kind: 'granted' }>

interface HostAccessEntry {
  readonly client: HostClient
  state: HostAccessState
  stream?: RemoteSnapshotStream<Baseline, Delta> | undefined
}

const OPEN: HostAccessState = Object.freeze({ kind: 'open' })
const OWNER: HostAccessState = Object.freeze({ kind: 'owner' })
const CLOSED: HostAccessState = Object.freeze({ kind: 'closed' })

function replaced(frame: Baseline): HostAccessState {
  if (frame.owner) return OWNER
  let state: Granted = { kind: 'granted', global: new Set(), resources: new Map() }
  for (const grant of frame.grants) state = withGrant(state, grant)
  return state
}

function withGrant(state: Granted, grant: RemoteAccessGrant, remove = false): Granted {
  const resource = grant.resource
  if (resource.kind === 'global') return { ...state, global: new Set(remove ? [] : grant.actions) }
  const resources = new Map(state.resources)
  const grants = new Map(resources.get(resource.kind))
  if (remove) grants.delete(resource.id)
  else grants.set(resource.id, new Set(grant.actions))
  resources.set(resource.kind, grants)
  return { ...state, resources }
}

function updated(state: HostAccessState, frame: Delta): HostAccessState {
  if (state.kind !== 'granted') return state
  return frame.type === 'upsert'
    ? withGrant(state, frame.grant)
    : withGrant(state, { resource: frame.resource, actions: [] }, true)
}

/** Follows every attached Host's access snapshot and answers read-only questions about it. */
export class HostAccessTracker {
  private readonly entries = new Map<HostKey, HostAccessEntry>()
  private readonly listeners = new Set<() => void>()
  private readonly offTopology: () => void
  private disposed = false

  constructor(private readonly hosts: HostAccessTopology) {
    this.offTopology = hosts.subscribe(this.reconcile)
    this.reconcile()
  }

  /**
   * Whether this Peer may call one action on a Host.
   * @param host - the Host.
   * @param action - a `<namespace>/<method>` endpoint or `event:<name>`.
   * @param resource - the resource the action names; absent for the global resource.
   * @returns true for the owner, for a Host not yet answered or serving no snapshot, or when a grant lists the action.
   */
  can(host: HostKey, action: string, resource?: HostAccessResource): boolean {
    const state = this.entries.get(host)?.state ?? OPEN
    switch (state.kind) {
      case 'open':
      case 'owner': return true
      case 'closed': return false
      case 'granted': return (resource === undefined ? state.global : state.resources.get(resource.kind)?.get(resource.id))?.has(action) ?? false
    }
  }

  /** Whether a Host answered this Peer as a restricted non-owner. */
  restricted(host: HostKey): boolean {
    const kind = this.entries.get(host)?.state.kind
    return kind === 'granted' || kind === 'closed'
  }

  /** Observe access changes on any Host. */
  subscribe(listener: () => void): () => void {
    if (this.disposed) return () => {}
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Stop every stream and wait until no callback can run. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.offTopology()
    this.listeners.clear()
    const streams = Array.from(this.entries.values(), entry => entry.stream)
    this.entries.clear()
    await Promise.all(streams.map(stream => stream?.dispose()))
  }

  private readonly reconcile = (): void => {
    if (this.disposed) return
    const attached = new Map(this.hosts.list().map(client => [client.key, client]))
    let changed = false
    for (const [key, entry] of this.entries) {
      if (attached.get(key) === entry.client) continue
      this.entries.delete(key)
      void entry.stream?.dispose()
      changed = true
    }
    for (const [key, client] of attached) {
      if (!this.entries.has(key)) this.follow(key, client)
    }
    if (changed) this.publish()
  }

  private follow(key: HostKey, client: HostClient): void {
    const entry: HostAccessEntry = { client, state: OPEN }
    this.entries.set(key, entry)
    const remote = client.remote.remoteAccess as HostClient['remote']['remoteAccess'] | undefined
    if (remote === undefined) return
    const owns = (): boolean => !this.disposed && this.entries.get(key) === entry
    const set = (state: HostAccessState): void => {
      if (!owns() || state === entry.state) return
      entry.state = state
      this.publish()
    }
    const name = 'Remote access stream'
    entry.stream = new RemoteSnapshotStream<Baseline, Delta>(client.remote.$stream<RemoteAccessFrame>({
      name,
      open: signal => remote.follow(signal),
      ended: accepted => accepted
        ? new RemoteStreamCarrierError(`${name} ended without a terminal result`)
        : new Error(`${name} ended before its opening snapshot`),
    }), {
      name,
      isSnapshot: (frame): frame is Baseline => frame.type === 'baseline',
      replace: frame => { set(replaced(frame)) },
      update: frame => { set(updated(entry.state, frame)) },
      // A Host that never answered keeps the open answer; a restricted Peer
      // loses its grants with its stream, while the owner keeps every action.
      failed: () => { set(entry.state.kind === 'granted' ? CLOSED : entry.state) },
    })
    entry.stream.start()
  }

  private publish(): void {
    for (const listener of Array.from(this.listeners)) listener()
  }
}
