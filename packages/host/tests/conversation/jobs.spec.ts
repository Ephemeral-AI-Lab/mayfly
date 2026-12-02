/** Native background-job history replay, foreground shell exclusion, checkpoints, and summary isolation. @module */
import { describe, expect, it } from 'vitest'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { mayflyJobsProjectionDefinition as projection } from '../../src/conversation/jobs.ts'

const registration = { jobId: 'one', owner: 'session', kind: 'shell', label: 'Build', startedAt: 1_000 }
const settled = { ...registration, finishedAt: 2_000, status: 'completed' }
const event = (type: string, data: object): SessionEvent => ({ type, data, seq: 1, time: 2_000 }) as SessionEvent
const value = (events: readonly SessionEvent[]) => events.reduce((state, item) => projection.apply(state, item), projection.init('session' as never, {} as never))
const toolCall = (callId: string, name: string, args: unknown) => event('tool/call', {
  turn: 1, step: 1, callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args),
})
const toolResult = (toolCallId: string, text: string, isError = false) => event('tool/result', {
  turn: 1, step: 1, message: { role: 'tool', toolCallId, isError, content: [{ type: 'text', text }] },
})

describe('mayflyJobs native history projection', () => {
  it('uses a versioned checkpoint and excludes Job history from model summaries', () => {
    expect(projection.key).toBe('mayflyJobs'); expect(projection.stateVersion).toBe(2)
    expect(projection.wire.summary).toBe(false)
    const empty = projection.init('session' as never, {} as never)
    expect(projection.apply(empty, event('turn/start', {}))).toBe(empty)
    expect(projection.wire.view(empty)).toEqual({ history: [], foregroundIds: [] })
    expect(projection.wire.view(empty)).toBe(projection.wire.view(empty))
    expect(projection.wire.viewSchema.parse({ history: [], foregroundIds: [] })).toEqual({ history: [], foregroundIds: [] })
  })

  it('keeps incomplete registrations absent and replays background settlements with or without their registration', () => {
    const open = value([event('job/registered', registration)])
    expect(projection.wire.view(open)).toEqual({ history: [], foregroundIds: [] })
    const events = [
      event('job/registered', registration),
      event('job/settled', { ...settled, label: 'settlement label never replaces registration' }),
      event('job/settled', { ...settled, jobId: 'two', status: 'failed', detail: 'exit 1' }),
    ]
    const state = value(events)
    expect(projection.wire.view(state)).toEqual({
      history: [
        { id: 'one', owner: 'session', kind: 'shell', label: 'Build', startedAt: 1_000, finishedAt: 2_000, status: 'completed', output: { earliest: 0, total: 0 } },
        { id: 'two', owner: 'session', kind: 'shell', label: 'Build', startedAt: 1_000, finishedAt: 2_000, status: 'failed', detail: 'exit 1', output: { earliest: 0, total: 0 } },
      ],
      foregroundIds: [],
    })
    const checkpoint = projection.stateSchema.parse(JSON.parse(JSON.stringify(state)))
    expect(projection.wire.view(checkpoint)).toEqual(projection.wire.view(state))
    expect(projection.wire.viewSchema.parse(projection.wire.view(state))).toEqual(projection.wire.view(state))
  })

  it('retains registration order, clears re-registered settlement and leaves prior checkpoints immutable', () => {
    const state = value([event('job/registered', registration), event('job/settled', settled), event('job/settled', { ...settled, jobId: 'two' })])
    const saved = JSON.stringify(state)
    const reopened = projection.apply(state, event('job/registered', registration))
    expect(projection.wire.view(reopened).history.map(row => row.id)).toEqual(['two'])
    const completed = projection.apply(reopened, event('job/settled', { ...settled, status: 'killed' }))
    expect(projection.wire.view(completed).history.map(row => row.id)).toEqual(['one', 'two'])
    expect(projection.wire.view(completed).history[0]!.status).toBe('killed')
    expect(JSON.stringify(state)).toBe(saved)
    expect(projection.wire.viewSchema.safeParse({ history: [{ ...settled, status: 'running' }], foregroundIds: [] }).success).toBe(false)
  })

  it('excludes ordinary foreground bash and pwsh commands while live and after settling, and caps recent foreground ids', () => {
    const fgBash = { jobId: 'bash-fg', owner: 'session', kind: 'bash', label: 'ls -la', startedAt: 1_000, toolCall: { callId: 'call-fg', rootCallId: 'call-fg' } }
    const running = value([
      toolCall('call-fg', 'bash', { description: 'List files', command: 'ls -la' }),
      // Duplicate callId and non-shell/malformed events stay no-ops.
      toolCall('call-fg', 'bash', { description: 'List files', command: 'ls -la' }),
      toolCall('call-read', 'read', { path: 'a.ts' }),
      event('tool/call', { callId: 123, name: 'bash', arguments: '{}' }),
      event('tool/result', { message: null }),
      toolResult('call-unrelated', 'ok'),
      event('job/registered', fgBash),
    ])
    expect(projection.wire.view(running)).toEqual({ history: [], foregroundIds: ['bash-fg'] })

    // Settling in foreground before tool/result keeps it out of history and in foregroundIds.
    const settledFg = projection.apply(running, event('job/settled', { ...fgBash, finishedAt: 1_500, status: 'completed', detail: 'exit code: 0' }))
    expect(projection.wire.view(settledFg)).toEqual({ history: [], foregroundIds: ['bash-fg'] })

    // Foreground tool/result drops the entry from entries while masking delayed live job.list frames.
    const doneFg = projection.apply(settledFg, toolResult('call-fg', 'file1\nfile2'))
    expect(projection.wire.view(doneFg)).toEqual({ history: [], foregroundIds: ['bash-fg'] })

    // Foreground shell call without job registration (e.g. validation error / foreground-only) cleans up foregroundCalls.
    const noJob = value([
      toolCall('call-bad', 'pwsh', 'not-json'),
      toolResult('call-bad', 'invalid args', true),
    ])
    expect(projection.wire.view(noJob)).toEqual({ history: [], foregroundIds: [] })

    // Aborted foreground bash (isError) never promotes to background.
    const aborted = value([
      toolCall('call-abort', 'bash', { command: 'sleep 10' }),
      event('job/registered', { ...fgBash, jobId: 'bash-abort', toolCall: { callId: 'call-abort', rootCallId: 'call-abort' } }),
      event('job/settled', { ...fgBash, jobId: 'bash-abort', finishedAt: 1_200, status: 'killed', toolCall: { callId: 'call-abort', rootCallId: 'call-abort' } }),
      toolResult('call-abort', 'tool call aborted', true),
    ])
    expect(projection.wire.view(aborted)).toEqual({ history: [], foregroundIds: ['bash-abort'] })

    // Settlement without prior registration still recognizes an open foreground shell call.
    const directSettle = value([
      toolCall('call-direct', 'bash', { command: 'pwd' }),
      event('job/settled', { ...fgBash, jobId: 'bash-direct', finishedAt: 1_100, status: 'completed', toolCall: { callId: 'call-direct', rootCallId: 'call-direct' } }),
    ])
    expect(projection.wire.view(directSettle)).toEqual({ history: [], foregroundIds: ['bash-direct'] })

    // Recent foreground id ring buffer caps at 64 entries and drops cleared ids when re-registered as background.
    const manyEvents: SessionEvent[] = []
    for (let index = 0; index < 70; index += 1) {
      const callId = `c-${String(index)}`
      const jobId = `bash-${String(index)}`
      manyEvents.push(
        toolCall(callId, 'bash', { command: `echo ${String(index)}` }),
        event('job/registered', { jobId, owner: 'session', kind: 'bash', label: `echo ${String(index)}`, startedAt: index, toolCall: { callId, rootCallId: callId } }),
        event('job/settled', { jobId, owner: 'session', kind: 'bash', label: `echo ${String(index)}`, startedAt: index, finishedAt: index + 1, status: 'completed', toolCall: { callId, rootCallId: callId } }),
        toolResult(callId, String(index)),
      )
    }
    const capped = value(manyEvents)
    expect(projection.wire.view(capped).history).toEqual([])
    expect(projection.wire.view(capped).foregroundIds).toHaveLength(64)
    expect(projection.wire.view(capped).foregroundIds[0]).toBe('bash-6')
    const reused = projection.apply(capped, event('job/registered', { jobId: 'bash-69', owner: 'session', kind: 'bash', label: 'reused', startedAt: 9_999 }))
    expect(projection.wire.view(reused).foregroundIds).not.toContain('bash-69')
  })

  it('includes explicit background bash jobs and timeout-promoted bash jobs (including settled-before-result races)', () => {
    const bgBash = { jobId: 'bash-bg', owner: 'session', kind: 'bash', label: 'pnpm dev', startedAt: 1_000, toolCall: { callId: 'call-bg', rootCallId: 'call-bg' } }
    const explicitBg = value([
      toolCall('call-bg', 'bash', { description: 'Start dev server', command: 'pnpm dev' }),
      event('job/registered', bgBash),
      toolResult('call-bg', 'started background job bash-bg'),
      event('job/settled', { ...bgBash, finishedAt: 5_000, status: 'completed', detail: 'exit code: 0' }),
    ])
    expect(projection.wire.view(explicitBg).foregroundIds).toEqual([])
    expect(projection.wire.view(explicitBg).history.map(row => row.id)).toEqual(['bash-bg'])

    // Timeout promotion: running foreground bash moves to background when tool/result returns while still live.
    const promo = { jobId: 'bash-promo', owner: 'session', kind: 'bash', label: 'cargo build', startedAt: 2_000, toolCall: { callId: 'call-promo', rootCallId: 'call-promo' } }
    const other = { jobId: 'bash-other', owner: 'session', kind: 'bash', label: 'echo hi', startedAt: 2_100, toolCall: { callId: 'call-other', rootCallId: 'call-other' } }
    const beforePromo = value([
      toolCall('call-promo', 'bash', { command: 'cargo build' }),
      toolCall('call-other', 'bash', { command: 'echo hi' }),
      event('job/registered', promo),
      event('job/registered', other),
    ])
    expect(projection.wire.view(beforePromo).foregroundIds).toEqual(['bash-promo', 'bash-other'])
    const promotedLive = projection.apply(beforePromo, toolResult('call-promo', '[still running after 60000ms; moved to background job bash-promo]'))
    expect(projection.wire.view(promotedLive)).toEqual({ history: [], foregroundIds: ['bash-other'] })
    const promotedSettled = projection.apply(promotedLive, event('job/settled', { ...promo, finishedAt: 9_000, status: 'completed', detail: 'exit code: 0' }))
    expect(projection.wire.view(promotedSettled).history.map(row => row.id)).toEqual(['bash-promo'])

    // Race case: job/settled lands just before the promoted tool/result event; marker promotes settled entry to history.
    const raced = value([
      toolCall('call-race', 'bash', { command: 'make' }),
      event('job/registered', { ...promo, jobId: 'bash-race', toolCall: { callId: 'call-race', rootCallId: 'call-race' } }),
      event('job/settled', { ...promo, jobId: 'bash-race', finishedAt: 3_000, status: 'completed', toolCall: { callId: 'call-race', rootCallId: 'call-race' } }),
      event('tool/result', {
        turn: 1, step: 1,
        message: { role: 'tool', toolCallId: 'call-race', content: [{ type: 'image' }, { type: 'text', text: 'out\n[still running after 5000ms; moved to background job bash-race]' }] },
      }),
    ])
    expect(projection.wire.view(raced).foregroundIds).toEqual([])
    expect(projection.wire.view(raced).history.map(row => row.id)).toEqual(['bash-race'])
  })
})
