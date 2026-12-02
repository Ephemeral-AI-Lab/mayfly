/**
 * Presentation-only activity derivation from official Facts, Conversation, live-attempt, and Transcript snapshots.
 * @module @ephemeral-ai/mayfly/app/status/activity
 */

import type { ConversationEntry, ConversationFacts, ConversationProjection, OutputProgress } from '@ephemeral-ai/mayfly-host/types'
import type { SessionSnapshot } from '@deepseek-ai/dsh-api-session-controller/client'
import type { MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import type { ActivityInfo, ActivityTailSegment } from '../../components/activity-row.ts'
import type { RemoteLiveActivity } from '../../conversation/live.ts'
import { interpolateLocaleMessage } from '../../frontend/locale.ts'
import type { ProcessActivity, TranscriptModel } from '../../frontend/models.ts'
import { toolActivity } from '../../transcript/process-activity.ts'
import { formatTokens } from '../../transcript/status-context-model.ts'
import { flightMetadataOf, flightName, type FlightCallMetadata, type FlightSummary } from '../../transcript/tool-calls.ts'
import { mcpNameOf } from '../../transcript/tool-calls-mcp.ts'
import { kindOf } from '../../transcript/tool-kinds.ts'

/** One in-flight or preparing tool used by the activity label and `⎿` semantic summary line. */
export interface RemoteActivityCall {
  readonly callId: string
  readonly name: string
  /** Resolved process category (accounting for `str_replace_editor` commands, presenters, and MCP resource tools). */
  readonly activity?: ProcessActivity
  /** Resolved MCP server name (including `server` arg on `*_mcp_resource*`). */
  readonly server?: string
  /** Display name for mixed-tool summaries (`Bash`, `Read`, `github › get_issue`). */
  readonly displayName?: string
  /** Concise semantic summary for the `⎿` line (`head` + optional `detail`). */
  readonly summary?: FlightSummary
  /** When the call started (or first streamed delta arrived). */
  readonly startedAt?: number
  readonly preparing: boolean
}

/** Read-only activity facts derived anew from each official projection and active live attempt. */
export interface RemoteActivitySnapshot {
  readonly active: boolean
  readonly phase: 'idle' | 'diving' | 'thinking' | 'writing' | 'tool'
  readonly turn: number
  readonly turnStartedAt?: number
  readonly outputProgress?: OutputProgress
  /** Local wall-clock time (`Date.now()`) when live `outputProgress` last updated, for clock-skew-safe staleness. */
  readonly outputReceivedAt?: number
  readonly flowDownChars: number
  /** Turn cumulative settled total tokens (`facts.epochTokens`), when reported. */
  readonly epochTokens?: number
  /** Turn cumulative settled output tokens (`facts.epochOutputTokens`), when reported. */
  readonly epochOutputTokens?: number
  /** Active unsettled attempt's streamed character total. */
  readonly liveChars?: number
  readonly inFlight: readonly RemoteActivityCall[]
  readonly latestOutcome?: string
}

/** Map the Facts fold's terminal phase onto the activity row's presentation phase. */
function factsPhase(phase: ConversationFacts['phase'], active: boolean): RemoteActivitySnapshot['phase'] {
  if (!active) return 'idle'
  if (phase === 'thinking') return 'thinking'
  if (phase === 'composing') return 'writing'
  if (phase === 'tool') return 'tool'
  return 'diving'
}

/**
 * Derive current activity without retaining a second Conversation projection.
 * The Host's `mayflyConversationFacts` value leads every field it carries; the
 * Conversation projection remains the fallback for Hosts without the Facts
 * projection.
 */
export function deriveRemoteActivity(
  projection: ConversationProjection | undefined,
  session: SessionSnapshot | undefined,
  facts?: ConversationFacts | undefined,
): RemoteActivitySnapshot {
  if (facts !== undefined) {
    return {
      active: facts.active,
      phase: factsPhase(facts.phase, facts.active),
      turn: facts.turn,
      ...facts.turnStartedAt === undefined ? {} : { turnStartedAt: facts.turnStartedAt },
      ...facts.outputProgress === undefined ? {} : { outputProgress: facts.outputProgress },
      flowDownChars: facts.flowDownChars,
      ...facts.epochTokens === undefined ? {} : { epochTokens: facts.epochTokens },
      ...facts.epochOutputTokens === undefined ? {} : { epochOutputTokens: facts.epochOutputTokens },
      inFlight: [
        ...(facts.inFlight ?? []).map(call => ({ callId: call.callId, name: call.name, startedAt: call.startedAt, preparing: false })),
        // A spawn is in flight until the Harness acknowledges it; after that the Agents view has it.
        ...facts.agentCalls.filter(call => call.turn === facts.turn && call.result === undefined).map(call => ({ callId: call.callId, name: call.name, startedAt: call.startedAt, preparing: false })),
      ],
      ...facts.runOutcome === undefined ? {} : { latestOutcome: facts.runOutcome },
    }
  }
  const turn = projection?.turns.at(-1)
  const turnId = turn?.turn ?? 0
  const entries = projection?.entries.filter(entry => entry.turn === turnId) ?? []
  const inFlight = entries.flatMap((entry): RemoteActivityCall[] => {
    if (entry.kind !== 'tool' || entry.result !== undefined || entry.channel === 'todo') return []
    return [{
      callId: entry.callId,
      name: entry.name,
      startedAt: entry.startedAt,
      preparing: false,
    }]
  })
  const streaming = entries.findLast(
    (entry): entry is Extract<ConversationEntry, { readonly kind: 'assistant' | 'thinking' }> =>
      (entry.kind === 'assistant' || entry.kind === 'thinking') && entry.streaming,
  )
  const active = session?.running === true || (turn !== undefined && turn.endedAt === undefined && projection?.streaming === true)
  const phase = !active ? 'idle' as const
    : inFlight.length > 0 ? 'tool' as const
      : streaming?.kind === 'thinking' ? 'thinking' as const
        : streaming?.kind === 'assistant' ? 'writing' as const
          : 'diving' as const
  return {
    active,
    phase,
    turn: turnId,
    ...turn?.startedAt === undefined ? {} : { turnStartedAt: turn.startedAt },
    ...streaming?.outputProgress === undefined ? {} : { outputProgress: streaming.outputProgress },
    flowDownChars: entries.reduce((sum, entry) => sum + (entry.kind === 'assistant' ? entry.text.length : 0), 0),
    inFlight,
    ...turn?.outcome === undefined ? {} : { latestOutcome: turn.outcome },
  }
}

/**
 * Merge transient live-attempt activity over durable facts when the live attempt belongs to the active turn and an
 * unsettled step, never resurrecting a completed turn or double-counting a settled step.
 */
export function mergeLiveActivity(
  base: RemoteActivitySnapshot,
  live: RemoteLiveActivity | undefined,
  projection: ConversationProjection | undefined,
): RemoteActivitySnapshot {
  if (live === undefined) return base
  if (base.turn > 0 && live.turn < base.turn) return base
  if (live.turn === base.turn && !base.active && base.latestOutcome !== undefined) return base
  if (projection?.settledSteps.includes(`${String(live.turn)}:${String(live.step)}`) === true) return base
  if (projection?.turns.some(turn => turn.turn > live.turn || (turn.turn === live.turn && turn.endedAt !== undefined)) === true) return base
  const sameTurn = base.turn === 0 || live.turn === base.turn
  const durableInFlight = sameTurn ? base.inFlight : []
  const durableIds = new Set(durableInFlight.map(call => call.callId))
  const preparing: RemoteActivityCall[] = live.preparing
    .filter(call => !durableIds.has(call.callId))
    .map(call => ({ callId: call.callId, name: call.name, startedAt: call.startedAt, preparing: true }))
  const inFlight = [...durableInFlight, ...preparing]
  const phase: RemoteActivitySnapshot['phase'] = inFlight.length > 0
    ? 'tool'
    : live.phase === 'thinking'
      ? 'thinking'
      : live.phase === 'composing'
        ? 'writing'
        : base.phase === 'idle' ? 'diving' : base.phase
  const hasRunningDurable = durableInFlight.length > 0 && preparing.length === 0
  const outputProgress = live.outputProgress !== undefined && !hasRunningDurable
    ? live.outputProgress
    : hasRunningDurable ? undefined : sameTurn ? base.outputProgress : undefined
  return {
    active: true,
    phase,
    turn: Math.max(base.turn, live.turn),
    ...(sameTurn && base.turnStartedAt !== undefined ? { turnStartedAt: base.turnStartedAt } : {}),
    ...(outputProgress === undefined ? {} : { outputProgress }),
    ...(live.outputProgress !== undefined && !hasRunningDurable ? { outputReceivedAt: live.receivedAt } : {}),
    flowDownChars: sameTurn ? base.flowDownChars : 0,
    ...(sameTurn && base.epochTokens !== undefined ? { epochTokens: base.epochTokens } : {}),
    ...(sameTurn && base.epochOutputTokens !== undefined ? { epochOutputTokens: base.epochOutputTokens } : {}),
    liveChars: live.chars,
    inFlight,
  }
}

/** Enrich in-flight and preparing calls with semantic metadata resolved from the displayed `TranscriptModel`. */
export function enrichActivityCalls(
  calls: readonly RemoteActivityCall[],
  metadata: ReadonlyMap<string, FlightCallMetadata>,
): readonly RemoteActivityCall[] {
  if (metadata.size === 0) return calls
  return calls.map(call => {
    const meta = metadata.get(call.callId)
    if (meta === undefined) return call
    return {
      ...call,
      activity: meta.activity,
      ...(meta.server === undefined ? {} : { server: meta.server }),
      displayName: meta.displayName,
      ...(meta.summary === undefined ? {} : { summary: meta.summary }),
      ...(call.startedAt === undefined && meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
    }
  })
}

/** Compact non-negative elapsed milliseconds. */
export function remoteCompactElapsedMs(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${String(seconds)}s`
  if (seconds < 3_600) return `${String(Math.floor(seconds / 60))}m ${String(seconds % 60)}s`
  return `${String(Math.floor(seconds / 3_600))}h ${String(Math.floor((seconds % 3_600) / 60))}m ${String(seconds % 60)}s`
}

/**
 * Turn cumulative input (`↑`) and output (`↓`) tokens matching the Agents panel:
 * `↑` counts settled input tokens (`epochTokens - epochOutputTokens`); `↓` sums settled `epochOutputTokens` with live
 * streamed estimate (`Math.floor(liveChars / 4)`), falling back to `flowDownChars` when `epochOutputTokens` is absent.
 */
export function remoteTokenCounter(
  snapshot: Pick<RemoteActivitySnapshot, 'epochTokens' | 'epochOutputTokens' | 'liveChars' | 'flowDownChars'>,
): string {
  const inputTokens = snapshot.epochTokens === undefined
    ? 0
    : Math.max(0, snapshot.epochTokens - (snapshot.epochOutputTokens ?? 0))
  const liveOut = snapshot.liveChars !== undefined
    ? Math.floor(snapshot.liveChars / 4)
    : snapshot.epochOutputTokens === undefined || snapshot.epochOutputTokens === 0
      ? Math.floor(snapshot.flowDownChars / 4)
      : 0
  const outputTokens = (snapshot.epochOutputTokens ?? 0) + liveOut
  const parts = [
    ...inputTokens > 0 ? [`↑${formatTokens(inputTokens)}`] : [],
    ...outputTokens > 0 ? [`↓${formatTokens(outputTokens)}`] : [],
  ]
  return parts.join(' ')
}

/**
 * Current output rate while the stream is active; no synthetic rate for missing progress.
 * Uses local `receivedAt` (when supplied) for the 2-second staleness check while computing throughput on producer
 * timestamps (`updatedAt - startedAt >= 250ms`), avoiding cross-host clock-skew dropouts.
 * `'tok/s'` stays untranslated across all locales.
 */
export function remoteOutputRate(progress: OutputProgress | undefined, now: number, receivedAt?: number): string {
  if (progress === undefined || now - (receivedAt ?? progress.updatedAt) > 2_000) return ''
  const elapsed = progress.updatedAt - progress.startedAt
  if (elapsed < 250) return ''
  return `${String(Math.round((progress.chars - progress.initialChars) / 4 * 1_000 / elapsed))} tok/s`
}

/** How long the oldest of several calls must have run before the row says so. */
const OLDEST_SHOWN_MS = 10_000

function flightActivity(call: RemoteActivityCall): ProcessActivity {
  return call.activity ?? toolActivity(call.name)
}

function flightServer(call: RemoteActivityCall, activity: ProcessActivity): string | undefined {
  if (activity !== 'mcp') return undefined
  return call.server ?? mcpNameOf(call.name).server
}

/** What a call's label is shared with: its category, or for an MCP tool its server. */
function flightKey(call: RemoteActivityCall): string {
  const activity = flightActivity(call)
  return activity === 'mcp' ? `mcp:${flightServer(call, activity) ?? ''}` : activity
}

/**
 * The present-tense label of the calls in flight: their category's or server's when they share one, else how many.
 * @param calls - the calls in flight.
 * @returns the label's key and values.
 */
export function remoteFlightLabel(calls: readonly RemoteActivityCall[]): { readonly key: string, readonly values?: Readonly<Record<string, string | number>> } {
  const first = calls[0]
  if (first === undefined) return { key: 'Deep diving' }
  const preparing = calls.every(call => call.preparing)
  if (new Set(calls.map(flightKey)).size > 1) {
    return { key: preparing ? 'Preparing {count} tool calls' : 'Running {count} tools', values: { count: calls.length } }
  }
  const activity = flightActivity(first)
  const server = flightServer(first, activity)
  if (server !== undefined) return { key: preparing ? 'Preparing to call {server}' : 'Calling {server}', values: { server } }
  return { key: kindOf(activity)[preparing ? 'preparing' : 'running'] }
}

/**
 * Priority-1 header tail and `⎿` semantic summary for calls in flight:
 * - Single call: call (or turn) elapsed + its semantic summary (`Bash · <desc>`, `Write · <path>`, `server › tool · args`).
 * - Multiple calls of one kind: `{count} in flight` + `oldest {elapsed}` (>= 10s, or preparing elapsed) + first call's
 *   summary with `(+N more)` (or distinct tool names when no summary is available).
 * - Mixed calls: `oldest {elapsed}` (>= 10s) + bounded distinct tool names (`Bash · Read · github › get_issue`).
 */
export function remoteFlightDetail(
  calls: readonly RemoteActivityCall[],
  now: number,
  t: MayflyTranslate,
  turnStartedAt?: number,
): { readonly tail: readonly ActivityTailSegment[], readonly info?: ActivityInfo } {
  if (calls.length === 0) return { tail: [] }
  const allPreparing = calls.every(call => call.preparing)
  const sameKind = new Set(calls.map(flightKey)).size <= 1
  const names = [...new Set(calls.map(call => call.displayName ?? flightName(call.name, call.server)))]
  const starts = calls.flatMap(call => call.startedAt === undefined ? [] : [call.startedAt])
  const tail: ActivityTailSegment[] = []

  if (calls.length === 1) {
    const since = starts[0] ?? turnStartedAt
    if (since !== undefined) tail.push({ text: remoteCompactElapsedMs(Math.max(0, now - since)), priority: 1 })
    const summary = calls[0]!.summary
    return { tail, ...(summary === undefined ? {} : { info: summary }) }
  }

  if (sameKind) tail.push({ text: t('{count} in flight', { count: calls.length }), priority: 1 })
  if (allPreparing) {
    const since = starts.length > 0 ? Math.min(...starts) : turnStartedAt
    if (since !== undefined) tail.push({ text: remoteCompactElapsedMs(Math.max(0, now - since)), priority: 1 })
  } else if (starts.length > 0) {
    const oldest = Math.max(0, now - Math.min(...starts))
    if (oldest >= OLDEST_SHOWN_MS) tail.push({ text: t('oldest {elapsed}', { elapsed: remoteCompactElapsedMs(oldest) }), priority: 1 })
  }

  if (sameKind) {
    const primary = calls.find(call => call.summary !== undefined)?.summary
    if (primary !== undefined) {
      return { tail, info: { ...primary, suffix: t('(+{count} more)', { count: calls.length - 1 }) } }
    }
    if (names.length < 2) return { tail }
  }
  return {
    tail,
    info: {
      head: names.slice(0, 3).join(' · '),
      ...(names.length > 3 ? { suffix: t('+{count} more', { count: names.length - 3 }) } : {}),
    },
  }
}

/**
 * Compact structural signature of live activity for throttled notifications: changes on phase, attempt/turn/step,
 * preparing call set, or any active tool's semantic summary — never on pure character/token growth.
 */
export function liveActivitySignature(
  live: RemoteLiveActivity | undefined,
  model: TranscriptModel | undefined,
  cwd: string | undefined,
  t: MayflyTranslate = interpolateLocaleMessage,
): string {
  const meta = flightMetadataOf(model, cwd, t)
  const calls = [...meta.values()].map(item => [
    item.callId,
    item.activity,
    item.server ?? '',
    item.preparing ? '1' : '0',
    item.summary?.head ?? '',
    item.summary?.detail ?? '',
  ])
  return JSON.stringify([
    live?.attemptId ?? '',
    live?.turn ?? -1,
    live?.step ?? -1,
    live?.phase ?? '',
    live?.preparing.map(call => call.callId) ?? [],
    calls,
  ])
}

/**
 * Notify the activity controller only when live structural state changes (phase, attempt, preparing calls, or active
 * tool semantic summaries), keeping pure character/token chunks on the periodic tick without bottom-lane recompilation.
 */
export function liveActivityAnnouncer(
  emit: () => void,
  t: MayflyTranslate = interpolateLocaleMessage,
): (live: RemoteLiveActivity | undefined, model: TranscriptModel | undefined, cwd: string | undefined) => void {
  let shown = liveActivitySignature(undefined, undefined, undefined, t)
  return (live, model, cwd) => {
    const next = liveActivitySignature(live, model, cwd, t)
    if (next === shown) return
    shown = next
    emit()
  }
}
