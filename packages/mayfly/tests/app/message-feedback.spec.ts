/**
 * Unit tests for per-message feedback: initial list load, rating/updating/deleting,
 * inline telemetry disclosure, version conflict reconciliation, UTF-8 byte limit,
 * stale generation fencing, and Fiber unload.
 * @module
 */

import { Context } from '@deepseek-ai/cordis'
import type { FeedbackCategory } from '@deepseek-ai/dsh-command-feedback/types'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type {
  MessageFeedbackDeleteRequest, MessageFeedbackDeleteResult, MessageFeedbackItem,
  MessageFeedbackListRequest, MessageFeedbackListResult, MessageFeedbackPutRequest, MessageFeedbackPutResult,
  MessageFeedbackVersion,
} from '@deepseek-ai/dsh-message-feedback/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import type { MayflyOverlayEntry, MayflySubmission, MayflyUiEvent } from '@ephemeral-ai/mayfly-ui'
import * as MayflyUiProvider from '@ephemeral-ai/mayfly-ui/provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MESSAGE_FEEDBACK_NOTE_MAX_BYTES,
  noteBytes,
  RemoteMessageFeedbackController,
  type MessageFeedbackSelection,
} from '../../src/app/interactions/message-feedback.ts'
import type { HostKey } from '../../src/client/types.ts'
import * as Frontend from '../../src/frontend/index.ts'

const version = (value: string): MessageFeedbackVersion => value as MessageFeedbackVersion

function item(overrides: Partial<MessageFeedbackItem> = {}): MessageFeedbackItem {
  return {
    messageId: MessageId('msg-1'),
    rating: 'positive',
    version: version('v1'),
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  }
}

interface FakeClient {
  generation: number
  list: ReturnType<typeof vi.fn<(req: MessageFeedbackListRequest) => Promise<RemoteResult<MessageFeedbackListResult>>>>
  put: ReturnType<typeof vi.fn<(req: MessageFeedbackPutRequest) => Promise<RemoteResult<MessageFeedbackPutResult>>>>
  del: ReturnType<typeof vi.fn<(req: MessageFeedbackDeleteRequest) => Promise<RemoteResult<MessageFeedbackDeleteResult>>>>
  readonly client: MessageFeedbackSelection['client']
}

function makeClient(initial: readonly MessageFeedbackItem[] = []): FakeClient {
  const list = vi.fn(async (): Promise<RemoteResult<MessageFeedbackListResult>> => ({ ok: true, value: { ok: true, value: { items: initial } } }))
  const put = vi.fn(async (req: MessageFeedbackPutRequest): Promise<RemoteResult<MessageFeedbackPutResult>> => ({
    ok: true,
    value: {
      ok: true,
      value: item({
        messageId: req.messageId,
        rating: req.rating,
        ...(req.note === undefined ? {} : { note: req.note }),
        ...(req.category === undefined ? {} : { category: req.category }),
        version: version('v2'),
      }),
    },
  }))
  const del = vi.fn(async (): Promise<RemoteResult<MessageFeedbackDeleteResult>> => ({
    ok: true, value: { ok: true, value: { absent: true } },
  }))
  const fake: FakeClient = {
    generation: 1,
    list,
    put,
    del,
    client: {
      remote: { messageFeedback: { list, put, delete: del } } as never,
      state: { getSnapshot: () => ({ generation: fake.generation }) } as never,
    },
  }
  return fake
}

function formInputs(rating: unknown, category: unknown = '', note: unknown = ''): MayflySubmission {
  return {
    actionId: 'submit',
    draftRevision: 1,
    source: [],
    forms: [{
      pagePath: [],
      formId: 'message-feedback',
      draftRevision: 1,
      fields: [
        { id: 'rating', change: 'set', value: rating as never },
        { id: 'category', change: 'set', value: category as never },
        { id: 'note', change: 'set', value: note as never },
      ],
    }],
  }
}

let seq = 0
async function dispatch(row: MayflyOverlayEntry, event: Omit<MayflyUiEvent, 'pagePath'> | Record<string, unknown>) {
  const prepared = await row.events.prepare({ pagePath: [], ...event } as MayflyUiEvent, {
    surfaceId: row.id,
    source: row.source,
    revision: row.revision,
    operationId: `fb-${++seq}`,
    signal: new AbortController().signal,
    report: vi.fn(),
  })
  return prepared.reply
}

async function setup(initial: readonly MessageFeedbackItem[] = []) {
  const ctx = new Context()
  await ctx.plugin(MayflyUiProvider)
  await ctx.plugin(Frontend)
  const fake = makeClient(initial)
  let selection: MessageFeedbackSelection | undefined = {
    ref: { host: 'host-1' as HostKey, sessionId: SessionId('sess-1') },
    client: fake.client,
  }
  const changed = vi.fn()
  const notices: Array<{ text: string, severity: string | undefined }> = []
  const controller = new RemoteMessageFeedbackController(ctx, {
    selection: () => selection,
    changed,
    notice: (text, severity) => { notices.push({ text, severity }) },
  })
  const overlay = () => ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.message-feedback')
  return {
    ctx,
    fake,
    controller,
    changed,
    notices,
    overlay,
    setSelection: (next: MessageFeedbackSelection | undefined) => { selection = next },
  }
}

const cleanups: Context[] = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!.fiber.dispose()
})

describe('RemoteMessageFeedbackController', () => {
  it('loads ratings once per client generation, displays inline telemetry disclosure, and submits new feedback', async () => {
    const env = await setup([item({ messageId: MessageId('msg-0'), rating: 'negative' })])
    cleanups.push(env.ctx)

    expect(env.controller.ratings()?.size).toBe(0)
    await vi.waitFor(() => { expect(env.controller.ratings()?.get('msg-0')).toBe('negative') })
    expect(env.fake.list).toHaveBeenCalledTimes(1)
    expect(env.changed).toHaveBeenCalled()

    env.controller.open('msg-1')
    const active = env.overlay()
    expect(active).toBeDefined()
    const json = JSON.stringify(active!.node)
    expect(json).toContain('DSH_TELEMETRY_DISABLED')
    expect(json).not.toContain('Delete feedback')

    const reply = await dispatch(active!, {
      kind: 'activate',
      controlId: 'message-feedback-actions',
      actionId: 'submit',
      inputs: formInputs('positive', 'task-result', 'Great answer'),
    })
    expect(reply).toEqual({ kind: 'completed', dismiss: true })
    expect(env.fake.put).toHaveBeenCalledWith({
      sessionId: SessionId('sess-1'),
      messageId: MessageId('msg-1'),
      rating: 'positive',
      category: 'task-result',
      note: 'Great answer',
      ifVersion: null,
    })
    expect(env.controller.ratings()?.get('msg-1')).toBe('positive')
    expect(env.notices.at(-1)).toEqual({ text: 'Thanks for your feedback', severity: 'success' })
  })

  it('updates and deletes existing feedback using ifVersion, omitting blank notes and unknown categories', async () => {
    const existing = item({ messageId: MessageId('msg-1'), rating: 'positive', category: 'other', note: 'initial', version: version('v7') })
    const env = await setup([existing])
    cleanups.push(env.ctx)

    env.controller.ratings()
    await vi.waitFor(() => { expect(env.controller.ratings()?.get('msg-1')).toBe('positive') })

    env.controller.open('msg-1')
    const active = env.overlay()!
    expect(JSON.stringify(active.node)).toContain('Delete feedback')

    // Non-activate event and unknown action are benign no-ops.
    expect(await dispatch(active, { kind: 'selection-accept', controlId: 'message-feedback', selectedIds: [] })).toEqual({ kind: 'completed' })
    expect(await dispatch(active, { kind: 'activate', controlId: 'message-feedback-actions', actionId: 'noop' })).toEqual({ kind: 'completed' })

    const updated = await dispatch(active, {
      kind: 'activate',
      controlId: 'message-feedback-actions',
      actionId: 'submit',
      inputs: formInputs('negative', 'not-a-category', '   '),
    })
    expect(updated).toEqual({ kind: 'completed', dismiss: true })
    expect(env.fake.put).toHaveBeenCalledWith({
      sessionId: SessionId('sess-1'),
      messageId: MessageId('msg-1'),
      rating: 'negative',
      ifVersion: version('v7'),
    })
    expect(env.controller.ratings()?.get('msg-1')).toBe('negative')

    env.controller.open('msg-1')
    const delReply = await dispatch(env.overlay()!, {
      kind: 'activate',
      controlId: 'message-feedback-actions',
      actionId: 'delete',
    })
    expect(delReply).toEqual({ kind: 'completed', dismiss: true })
    expect(env.fake.del).toHaveBeenCalledWith({
      sessionId: SessionId('sess-1'),
      messageId: MessageId('msg-1'),
      ifVersion: version('v2'),
    })
    expect(env.controller.ratings()?.has('msg-1')).toBe(false)
    expect(env.notices.at(-1)).toEqual({ text: 'Feedback removed', severity: 'success' })

    // Deleting when no feedback exists returns completed+dismiss without calling Remote.
    env.controller.open('msg-1')
    env.fake.del.mockClear()
    const absentDel = await dispatch(env.overlay()!, {
      kind: 'activate',
      controlId: 'message-feedback-actions',
      actionId: 'delete',
    })
    expect(absentDel).toEqual({ kind: 'completed', dismiss: true })
    expect(env.fake.del).not.toHaveBeenCalled()
  })

  it('reconciles version conflicts on put and delete and surfaces all validation and business errors', async () => {
    const existing = item({ messageId: MessageId('msg-1'), rating: 'positive', version: version('v1') })
    const env = await setup([existing])
    cleanups.push(env.ctx)

    env.controller.ratings()
    await vi.waitFor(() => { expect(env.controller.ratings()?.get('msg-1')).toBe('positive') })
    env.controller.open('msg-1')
    const active = () => env.overlay()!

    // Invalid rating
    expect(await dispatch(active(), {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit',
      inputs: formInputs('invalid'),
    })).toEqual({ kind: 'failed', message: 'Choose a rating' })

    // Client-side UTF-8 byte limit (> 8192 bytes using multibyte characters)
    const oversized = '中'.repeat(3000)
    expect(noteBytes(oversized)).toBeGreaterThan(MESSAGE_FEEDBACK_NOTE_MAX_BYTES)
    expect(await dispatch(active(), {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit',
      inputs: formInputs('positive', '', oversized),
    })).toEqual({ kind: 'failed', message: `The note is too long: at most ${String(MESSAGE_FEEDBACK_NOTE_MAX_BYTES)} bytes` })

    // Version conflict on put adopts authoritative current item and updates card
    const authoritative = item({ messageId: MessageId('msg-1'), rating: 'negative', category: 'service-stability' as FeedbackCategory, note: 'slow', version: version('v9') })
    env.fake.put.mockResolvedValueOnce({ ok: true, value: { ok: false, error: { code: 'version-conflict', current: authoritative } } })
    expect(await dispatch(active(), {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit',
      inputs: formInputs('positive', '', 'mine'),
    })).toEqual({ kind: 'failed', message: 'This feedback changed elsewhere; the latest state is shown' })
    expect(env.controller.ratings()?.get('msg-1')).toBe('negative')

    // Version conflict on delete with current: null removes item from cache
    env.fake.del.mockResolvedValueOnce({ ok: true, value: { ok: false, error: { code: 'version-conflict', current: null } } })
    expect(await dispatch(active(), {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'delete',
    })).toEqual({ kind: 'failed', message: 'This feedback changed elsewhere; the latest state is shown' })
    expect(env.controller.ratings()?.has('msg-1')).toBe(false)

    // Remaining business errors, carrier failures, and thrown exceptions
    const cases: Array<{ res: Promise<RemoteResult<MessageFeedbackPutResult>>, expected: string }> = [
      { res: Promise.resolve({ ok: true, value: { ok: false, error: { code: 'session-not-found', sessionId: SessionId('sess-1') } } }), expected: 'This session is no longer persisted' },
      { res: Promise.resolve({ ok: true, value: { ok: false, error: { code: 'target-not-found', sessionId: SessionId('sess-1'), messageId: MessageId('msg-1') } } }), expected: 'This message is not a persisted assistant message' },
      { res: Promise.resolve({ ok: true, value: { ok: false, error: { code: 'note-too-large', maxBytes: 4096, actualBytes: 5000 } } }), expected: 'The note is too long: at most 4096 bytes' },
      { res: Promise.resolve({ ok: true, value: { ok: false, error: { code: 'note-blank' } } }), expected: 'Could not save feedback' },
      { res: Promise.resolve({ ok: false, error: { code: 'unavailable', message: 'remote down' } as never }), expected: 'remote down' },
      { res: Promise.reject(new Error('network boom')), expected: 'network boom' },
      { res: Promise.reject('raw-rejection'), expected: 'Could not save feedback' },
    ]
    for (const c of cases) {
      env.fake.put.mockReturnValueOnce(c.res)
      expect(await dispatch(active(), {
        kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit',
        inputs: formInputs('positive'),
      })).toEqual({ kind: 'failed', message: c.expected })
    }

    // Carrier failure on delete
    env.fake.put.mockResolvedValueOnce({ ok: true, value: { ok: true, value: existing } })
    await dispatch(active(), { kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit', inputs: formInputs('positive') })
    env.controller.open('msg-1')
    env.fake.del.mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'delete down' } as never })
    expect(await dispatch(active(), {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'delete',
    })).toEqual({ kind: 'failed', message: 'delete down' })
  })

  it('handles list failures, dismiss, stale generations, session switches, and unload cleanly', async () => {
    const env = await setup()
    cleanups.push(env.ctx)

    // List rejection degrades without throwing or spuriously republishing
    env.fake.list.mockRejectedValueOnce(new Error('offline'))
    env.controller.ratings()
    await vi.waitFor(() => { expect(env.fake.list).toHaveBeenCalledTimes(1) })
    await Promise.resolve()
    expect(env.changed).not.toHaveBeenCalled()

    // Reconnect bumps generation and starts a fresh load; stale earlier load is ignored
    const staleLoad = Promise.withResolvers<RemoteResult<MessageFeedbackListResult>>()
    env.fake.generation = 2
    env.fake.list.mockReturnValueOnce(staleLoad.promise)
    env.controller.ratings()
    env.fake.generation = 3
    env.fake.list.mockResolvedValueOnce({ ok: false, error: { code: 'unavailable', message: 'no feedback' } as never })
    env.controller.ratings()
    staleLoad.resolve({ ok: true, value: { ok: true, value: { items: [item({ messageId: MessageId('stale') })] } } })
    await vi.waitFor(() => { expect(env.fake.list).toHaveBeenCalledTimes(3) })
    await Promise.resolve()
    expect(env.controller.ratings()?.has('stale')).toBe(false)

    // Dismiss closes the card; external overlay close cleans up too
    env.controller.open('msg-1')
    await dispatch(env.overlay()!, { kind: 'dismiss' })
    expect(env.overlay()).toBeUndefined()

    env.controller.open('msg-1')
    env.ctx.mayflyOverlays.close('mayfly.message-feedback')
    expect(env.overlay()).toBeUndefined()

    // In-flight put cancelled when selection switches mid-request, and subsequent events on stale card cancel+dismiss
    env.controller.open('msg-1')
    const active = env.overlay()!
    const pendingPut = Promise.withResolvers<RemoteResult<MessageFeedbackPutResult>>()
    env.fake.put.mockClear()
    env.fake.put.mockReturnValueOnce(pendingPut.promise)
    const inflight = dispatch(active, {
      kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit',
      inputs: formInputs('positive'),
    })
    await vi.waitFor(() => { expect(env.fake.put).toHaveBeenCalledTimes(1) })
    env.setSelection(undefined)
    expect(await dispatch(active, { kind: 'activate', controlId: 'message-feedback-actions', actionId: 'submit', inputs: formInputs('positive') })).toEqual({ kind: 'cancelled', dismiss: true })
    pendingPut.resolve({ ok: true, value: { ok: true, value: item() } })
    expect(await inflight).toEqual({ kind: 'cancelled' })

    // No selection: ratings() and open() are safe no-ops
    env.ctx.mayflyOverlays.close('mayfly.message-feedback')
    expect(env.controller.ratings()).toBeUndefined()
    env.controller.open('msg-1')
    expect(env.overlay()).toBeUndefined()

    // Stale reject after dispose is ignored and double dispose is idempotent
    env.setSelection({ ref: { host: 'host-1' as HostKey, sessionId: SessionId('sess-2') }, client: env.fake.client })
    const lateErr = Promise.withResolvers<RemoteResult<MessageFeedbackListResult>>()
    env.fake.list.mockReturnValueOnce(lateErr.promise)
    env.controller.ratings()
    env.controller.dispose()
    env.controller.dispose()
    lateErr.reject(new Error('late'))
    await Promise.resolve()
    expect(env.controller.ratings()).toBeUndefined()
  })
})
