/** Durable settled background Job history and foreground shell exclusions owned by the native Session projection registry.
 * @module @ephemeral-ai/mayfly-host/conversation/jobs
 */
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection'
import { z } from 'zod'

import type { MayflyJobsProjection } from '../types.ts'

/** Cap recent settled foreground shell ids retained to mask coalesced live `job.list` frames. */
const RECENT_FOREGROUND_LIMIT = 64
const SHELL_TOOLS = new Set(['bash', 'pwsh'])

const jobSchema = z.object({
  id: z.string(), owner: z.string(), kind: z.string(), label: z.string(),
  startedAt: z.number(), finishedAt: z.number(),
  status: z.enum(['completed', 'killed', 'failed']), detail: z.string().optional(),
  output: z.object({ total: z.literal(0), earliest: z.literal(0) }),
})
const registrationSchema = z.object({ jobId: z.string(), owner: z.string(), kind: z.string(), label: z.string(), startedAt: z.number() })
const entrySchema = z.object({
  registration: registrationSchema,
  job: jobSchema.optional(),
  background: z.boolean(),
  foregroundCallId: z.string().optional(),
})
const stateSchema = z.object({
  entries: z.array(entrySchema),
  foregroundCalls: z.array(z.string()),
  recentForegroundIds: z.array(z.string()),
})
type State = z.infer<typeof stateSchema>
type Entry = State['entries'][number]
const viewSchema: z.ZodType<MayflyJobsProjection> = z.object({
  history: z.array(jobSchema),
  foregroundIds: z.array(z.string()),
})

interface Registration {
  readonly jobId: string
  readonly owner: string
  readonly kind: string
  readonly label: string
  readonly startedAt: number
  readonly toolCall?: { readonly callId: string, readonly rootCallId: string } | undefined
}
interface Settlement extends Registration {
  readonly finishedAt: number
  readonly status: 'completed' | 'killed' | 'failed'
  readonly detail?: string
}

function resultText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  let text = ''
  for (const block of content) {
    if (block !== null && typeof block === 'object' && (block as { readonly type?: unknown }).type === 'text' && typeof (block as { readonly text?: unknown }).text === 'string') {
      text += (block as { readonly text: string }).text
    }
  }
  return text
}

function isBackgroundShellResult(message: { readonly isError?: unknown, readonly content?: unknown }, jobId: string): boolean {
  if (message.isError === true) return false
  const text = resultText(message.content)
  return text.includes(`moved to background job ${jobId}`) || text.includes(`started background job ${jobId}`)
}

function pushRecentForeground(recent: readonly string[], jobId: string): string[] {
  const next = recent.filter(id => id !== jobId)
  next.push(jobId)
  return next.length <= RECENT_FOREGROUND_LIMIT ? next : next.slice(next.length - RECENT_FOREGROUND_LIMIT)
}

function fold(state: State, event: SessionEvent): State {
  const type: string = event.type
  if (type === 'tool/call') {
    const data = event.data as { readonly callId?: unknown, readonly name?: unknown }
    if (typeof data.callId !== 'string' || typeof data.name !== 'string' || !SHELL_TOOLS.has(data.name)) return state
    if (state.foregroundCalls.includes(data.callId)) return state
    return { ...state, foregroundCalls: [...state.foregroundCalls, data.callId] }
  }
  if (type === 'tool/result') {
    const data = event.data as { readonly message?: { readonly toolCallId?: unknown, readonly isError?: unknown, readonly content?: unknown } }
    const message = data.message
    if (message === null || message === undefined || typeof message !== 'object' || typeof message.toolCallId !== 'string') return state
    const callId = message.toolCallId
    const hasCall = state.foregroundCalls.includes(callId)
    const hasEntry = state.entries.some(row => !row.background && row.foregroundCallId === callId)
    if (!hasCall && !hasEntry) return state
    const foregroundCalls = hasCall ? state.foregroundCalls.filter(id => id !== callId) : state.foregroundCalls
    if (!hasEntry) return { ...state, foregroundCalls }
    const entries: Entry[] = []
    let recentForegroundIds = state.recentForegroundIds
    for (const row of state.entries) {
      if (row.background || row.foregroundCallId !== callId) {
        entries.push(row)
        continue
      }
      const promoted = isBackgroundShellResult(message, row.registration.jobId)
        || (row.job === undefined && message.isError !== true)
      if (promoted) {
        entries.push({
          registration: row.registration,
          ...(row.job === undefined ? {} : { job: row.job }),
          background: true,
        })
      } else {
        recentForegroundIds = pushRecentForeground(recentForegroundIds, row.registration.jobId)
      }
    }
    return { entries, foregroundCalls, recentForegroundIds }
  }
  if (type !== 'job/registered' && type !== 'job/settled') return state
  const data = event.data as unknown as Settlement
  const index = state.entries.findIndex(row => row.registration.jobId === data.jobId)
  const existing = index >= 0 ? state.entries[index] : undefined
  const source = type === 'job/registered' ? data : existing?.registration ?? data
  const registration = { jobId: source.jobId, owner: source.owner, kind: source.kind, label: source.label, startedAt: source.startedAt }
  const callId = type === 'job/registered' ? data.toolCall?.callId : existing?.foregroundCallId ?? data.toolCall?.callId
  const foreground = type === 'job/registered'
    ? callId !== undefined && state.foregroundCalls.includes(callId)
    : existing !== undefined ? !existing.background : callId !== undefined && state.foregroundCalls.includes(callId)
  const background = !foreground
  const entry: Entry = type === 'job/registered'
    ? { registration, background, ...(foreground && callId !== undefined ? { foregroundCallId: callId } : {}) }
    : {
        registration,
        background,
        ...(foreground && callId !== undefined ? { foregroundCallId: callId } : {}),
        job: {
          id: registration.jobId, owner: registration.owner, kind: registration.kind, label: registration.label,
          startedAt: registration.startedAt, finishedAt: data.finishedAt, status: data.status,
          ...data.detail === undefined ? {} : { detail: data.detail },
          output: { total: 0, earliest: 0 },
        },
      }
  const entries = index < 0 ? [...state.entries, entry] : state.entries.map((row, at) => at === index ? entry : row)
  const recentForegroundIds = background && state.recentForegroundIds.includes(registration.jobId)
    ? state.recentForegroundIds.filter(id => id !== registration.jobId)
    : state.recentForegroundIds
  return { ...state, entries, recentForegroundIds }
}

type JobsDefinition = Omit<ProjectionDefinition<'mayflyJobs', State>, 'wire'> & {
  wire: NonNullable<ProjectionDefinition<'mayflyJobs', State>['wire']>
}

const views = new WeakMap<State, MayflyJobsProjection>()

/** Native immutable fold, replay/checkpoint schema and whole readonly Client snapshot. */
export const mayflyJobsProjectionDefinition: JobsDefinition = {
  key: 'mayflyJobs', stateVersion: 2, stateSchema,
  init: () => ({ entries: [], foregroundCalls: [], recentForegroundIds: [] }), apply: fold,
  wire: { summary: false, viewSchema, view: state => {
    let view = views.get(state)
    if (view === undefined) {
      const history = state.entries.flatMap(row => row.background && row.job !== undefined ? [row.job] : [])
      const seen = new Set<string>()
      const foregroundIds: string[] = []
      for (const row of state.entries) {
        if (!row.background && !seen.has(row.registration.jobId)) {
          seen.add(row.registration.jobId)
          foregroundIds.push(row.registration.jobId)
        }
      }
      for (const id of state.recentForegroundIds) {
        if (!seen.has(id)) {
          seen.add(id)
          foregroundIds.push(id)
        }
      }
      view = { history, foregroundIds }
      views.set(state, view)
    }
    return view
  } },
}
