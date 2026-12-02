/** Incremental current-attempt overlay over the official Client event window. @module */
import { describe, expect, it, vi } from 'vitest'
import type {
  SessionEventChange,
  SessionEventLikeEntry,
  SessionEventWindow,
} from '@deepseek-ai/dsh-api-session-controller/client'
import type { LlmAttemptId } from '@deepseek-ai/dsh-llm/brand'
import { SessionSeq } from '@deepseek-ai/dsh-session/types'
import { LiveConversationFold } from '../../src/conversation/live.ts'

function chunk(text: string, seq: number, options: { readonly attempt?: string, readonly kind?: 'text-delta' | 'reasoning-delta', readonly turn?: number } = {}): SessionEventLikeEntry {
  return {
    type: 'transient',
    event: {
      type: 'assistant/live-chunk',
      seq,
      time: seq * 10,
      data: {
        attemptId: (options.attempt ?? 'attempt-1') as LlmAttemptId,
        turn: options.turn ?? 1,
        step: 0,
        chunk: { type: options.kind ?? 'text-delta', index: 0, text },
      },
    },
  }
}

function durable(seq: number): SessionEventLikeEntry {
  return { type: 'event', event: { type: 'turn/start', seq: SessionSeq(seq), time: seq * 10, data: { turn: 1 } } } as SessionEventLikeEntry
}

/** A window snapshot; `sealed` makes reading its entries fail, proving an append never materializes the window. */
function windowOf(entries: readonly SessionEventLikeEntry[], revision: number, change: SessionEventChange, sealed = false): SessionEventWindow {
  return {
    get entries() {
      if (sealed) throw new Error('the append path materialized the whole window')
      return entries
    },
    hasMore: false,
    revision,
    change,
  }
}

/** Feed entries one append at a time, as MutableSessionEventSource publishes them. */
function stream(fold: LiveConversationFold, entries: readonly SessionEventLikeEntry[], start = 0) {
  let result = fold.reset(windowOf([], start, { kind: 'replace', entries: [] }))
  entries.forEach((entry, index) => {
    result = fold.advance(windowOf(entries.slice(0, index + 1), start + index + 1, { kind: 'append', entries: [entry] }, index > 0))
  })
  return result
}

function texts(value: ReturnType<LiveConversationFold['reset']>) {
  return value?.projection.entries.map(entry => ({ kind: entry.kind, text: 'text' in entry ? entry.text : undefined, seq: entry.seq }))
}

describe('LiveConversationFold', () => {
  it('folds appended chunks onto the retained attempt and matches a whole-window refold', () => {
    const entries = [chunk('think', 1, { kind: 'reasoning-delta' }), durable(2), chunk('Hel', 3), chunk('lo', 4)]
    const incremental = stream(new LiveConversationFold(), entries)
    const refolded = new LiveConversationFold().reset(windowOf(entries, 9, { kind: 'replace', entries }))
    expect(incremental).toEqual(refolded)
    expect(incremental).toMatchObject({ attemptId: 'attempt-1', turn: 1, step: 0 })
    expect(texts(incremental)).toEqual([
      { kind: 'thinking', text: 'think', seq: 4 },
      { kind: 'assistant', text: 'Hello', seq: 4 },
    ])
  })

  it('keeps the same overlay across a durable append and an already observed revision', () => {
    const fold = new LiveConversationFold()
    const before = stream(fold, [chunk('answer', 1)])
    const entries = [chunk('answer', 1), durable(2)]
    const after = fold.advance(windowOf(entries, 2, { kind: 'append', entries: [durable(2)] }, true))
    expect(after).toBe(before)
    expect(fold.advance(windowOf(entries, 2, { kind: 'append', entries: [durable(2)] }, true))).toBe(before)
  })

  it('refolds the window for a non-append change, a skipped revision, or a new attempt', () => {
    const fold = new LiveConversationFold()
    stream(fold, [chunk('first', 1)])
    expect(fold.advance(windowOf([durable(2)], 2, { kind: 'settle-assistant', attemptId: 'attempt-1' as LlmAttemptId }))).toBeUndefined()

    const gap = [chunk('a', 3), chunk('b', 4)]
    expect(texts(fold.advance(windowOf(gap, 5, { kind: 'append', entries: [gap[1]!] })))).toEqual([{ kind: 'assistant', text: 'ab', seq: 4 }])

    const next = [...gap, chunk('fresh', 5, { attempt: 'attempt-2', turn: 2 })]
    const value = fold.advance(windowOf(next, 6, { kind: 'append', entries: [next[2]!] }))
    expect(value).toMatchObject({ attemptId: 'attempt-2', turn: 2 })
    expect(texts(value)).toEqual([{ kind: 'assistant', text: 'fresh', seq: 5 }])
  })

  it('starts from the whole window when no revision has been observed', () => {
    const fold = new LiveConversationFold()
    const entries = [chunk('a', 1), chunk('b', 2)]
    expect(texts(fold.advance(windowOf(entries, 4, { kind: 'append', entries: [entries[1]!] })))).toEqual([{ kind: 'assistant', text: 'ab', seq: 2 }])
    fold.clear()
    expect(texts(fold.advance(windowOf(entries, 5, { kind: 'append', entries: [entries[1]!] })))).toEqual([{ kind: 'assistant', text: 'ab', seq: 2 }])
  })

  it('has no overlay for a window without transient chunks', () => {
    const fold = new LiveConversationFold()
    expect(fold.reset(windowOf([durable(1)], 1, { kind: 'replace', entries: [durable(1)] }))).toBeUndefined()
    expect(fold.advance(windowOf([durable(1), durable(2)], 2, { kind: 'append', entries: [durable(2)] }, true))).toBeUndefined()
  })

  it('drops an invalid chunk identically whether it is appended or refolded', () => {
    const invalid = { ...chunk('', 2), event: { ...(chunk('', 2).event as object), data: { attemptId: 'attempt-1', turn: 1, step: 0, chunk: { index: 0 } } } } as unknown as SessionEventLikeEntry
    const entries = [chunk('kept', 1), invalid, chunk(' too', 3)]
    const incremental = stream(new LiveConversationFold(), entries)
    expect(texts(incremental)).toEqual([{ kind: 'assistant', text: 'kept too', seq: 3 }])
    expect(new LiveConversationFold().reset(windowOf(entries, 1, { kind: 'replace', entries }))).toEqual(incremental)
  })

  it('exposes liveActivity across thinking, composing, preparing, waiting, durable appends, and clear', () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(50_000)
      const fold = new LiveConversationFold()
      expect(fold.liveActivity()).toBeUndefined()

      const toolChunk = (seq: number, argumentsDelta: string, name?: string): SessionEventLikeEntry => ({
        type: 'transient',
        event: {
          type: 'assistant/live-chunk',
          seq,
          time: seq * 100,
          data: {
            attemptId: 'attempt-1' as LlmAttemptId,
            turn: 2,
            step: 1,
            chunk: { type: 'tool-call-delta', index: 0, id: 'c1' as never, argumentsDelta, ...(name === undefined ? {} : { name }) },
          },
        },
      })
      const finishChunk = (seq: number): SessionEventLikeEntry => ({
        type: 'transient',
        event: {
          type: 'assistant/live-chunk',
          seq,
          time: seq * 100,
          data: { attemptId: 'attempt-1' as LlmAttemptId, turn: 2, step: 1, chunk: { type: 'finish', reason: { kind: 'stop' } } },
        },
      })

      fold.reset(windowOf([], 0, { kind: 'replace', entries: [] }))
      fold.advance(windowOf([chunk('plan', 1, { kind: 'reasoning-delta', turn: 2 })], 1, { kind: 'append', entries: [chunk('plan', 1, { kind: 'reasoning-delta', turn: 2 })] }))
      expect(fold.liveActivity()).toMatchObject({ attemptId: 'attempt-1', turn: 2, step: 0, phase: 'thinking', chars: 4, receivedAt: 50_000, preparing: [] })

      vi.setSystemTime(51_000)
      const dur = durable(2)
      fold.advance(windowOf([dur], 2, { kind: 'append', entries: [dur] }, true))
      // Durable appends must not bump receivedAt.
      expect(fold.liveActivity()?.receivedAt).toBe(50_000)

      vi.setSystemTime(52_000)
      const txt = chunk('hello', 3, { turn: 2 })
      fold.advance(windowOf([txt], 3, { kind: 'append', entries: [txt] }, true))
      expect(fold.liveActivity()).toMatchObject({ phase: 'composing', chars: 9, receivedAt: 52_000, outputProgress: { chars: 5, initialChars: 5, startedAt: 30, updatedAt: 30 } })

      vi.setSystemTime(53_000)
      const prep1 = toolChunk(4, '{"command":', 'bash')
      fold.advance(windowOf([prep1], 4, { kind: 'append', entries: [prep1] }, true))
      const prep2 = toolChunk(10, '"ls"}')
      fold.advance(windowOf([prep2], 5, { kind: 'append', entries: [prep2] }, true))
      expect(fold.liveActivity()).toEqual({
        attemptId: 'attempt-1',
        turn: 2,
        step: 1,
        phase: 'preparing',
        chars: 25,
        outputProgress: { chars: 16, initialChars: 11, startedAt: 400, updatedAt: 1000 },
        receivedAt: 53_000,
        preparing: [{ callId: 'c1', name: 'bash', arguments: '{"command":"ls"}', startedAt: 400 }],
      })

      // Blank reasoning-only window stays in waiting phase with no outputProgress.
      const blank = chunk('   ', 1, { kind: 'reasoning-delta', attempt: 'attempt-2', turn: 3 })
      fold.reset(windowOf([blank], 10, { kind: 'replace', entries: [blank] }))
      expect(fold.liveActivity()).toEqual({
        attemptId: 'attempt-2', turn: 3, step: 0, phase: 'waiting', chars: 0, receivedAt: 53_000, preparing: [],
      })

      // Finish after preparing clears outputProgress while keeping preparing calls until durable commit.
      fold.reset(windowOf([prep1, finishChunk(11)], 11, { kind: 'replace', entries: [prep1, finishChunk(11)] }))
      expect(fold.liveActivity()?.phase).toBe('preparing')
      expect(fold.liveActivity()?.outputProgress).toBeUndefined()

      fold.clear()
      expect(fold.liveActivity()).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })
})
