import { describe, expect, it } from 'vitest'
import type { AssistantStreamRecord, StreamChunk } from '@deepseek-ai/dsh-llm'
import {
  foldAssistantStreamChunk,
  foldAssistantStreamRecords,
  initialAssistantStream,
} from '../../src/conversation/stream-accumulator.ts'

function chunk(value: StreamChunk, time = 10): AssistantStreamRecord {
  return { type: 'chunk', time, chunk: value }
}

describe('assistant stream accumulator', () => {
  it('folds reasoning and text phases and resets progress at boundaries', () => {
    let state = initialAssistantStream()
    state = foldAssistantStreamChunk(state, { type: 'reasoning-delta', index: 0, text: 'think' }, 100)
    expect(state).toMatchObject({ phase: 'thinking', reasoning: 'think', chars: 5, outputProgress: { initialChars: 5 } })
    state = foldAssistantStreamChunk(state, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'think' } }, 110)
    expect(state).toMatchObject({ phase: 'waiting', outputProgress: undefined })
    state = foldAssistantStreamChunk(state, { type: 'text-delta', index: 1, text: 'answer' }, 120)
    expect(state).toMatchObject({ phase: 'composing', text: 'answer', chars: 11, outputProgress: { initialChars: 6 } })
    state = foldAssistantStreamChunk(state, { type: 'finish', reason: { kind: 'stop' } }, 130)
    expect(state).toMatchObject({ phase: 'waiting', outputProgress: undefined, updatedAt: 130 })
  })

  it('records the visible reasoning span from producer times', () => {
    let state = foldAssistantStreamChunk(initialAssistantStream(), { type: 'reasoning-delta', index: 0, text: '  ' }, 50)
    expect(state.reasoningStartedAt).toBeUndefined()
    state = foldAssistantStreamChunk(state, { type: 'reasoning-delta', index: 0, text: 'plan' }, 100)
    state = foldAssistantStreamChunk(state, { type: 'reasoning-delta', index: 0, text: ' more' }, 2_600)
    state = foldAssistantStreamChunk(state, { type: 'text-delta', index: 1, text: 'answer' }, 3_000)
    expect(state).toMatchObject({ reasoningStartedAt: 100, reasoningEndedAt: 2_600 })
  })

  it('counts leading blank reasoning once and later blank deltas as their own chars', () => {
    let state = foldAssistantStreamChunk(initialAssistantStream(), { type: 'reasoning-delta', index: 0, text: ' \n' }, 10)
    expect(state).toMatchObject({ reasoning: ' \n', chars: 0, phase: 'waiting' })
    state = foldAssistantStreamChunk(state, { type: 'reasoning-delta', index: 0, text: 'go' }, 20)
    expect(state).toMatchObject({ reasoning: ' \ngo', chars: 4, phase: 'thinking', reasoningStartedAt: 20 })
    state = foldAssistantStreamChunk(state, { type: 'reasoning-delta', index: 0, text: '  ' }, 30)
    expect(state).toMatchObject({ reasoning: ' \ngo  ', chars: 6, reasoningStartedAt: 20, reasoningEndedAt: 30 })
  })

  it('ignores empty and unrelated chunks while preserving malformed streams', () => {
    const state = initialAssistantStream()
    expect(foldAssistantStreamChunk(state, { type: 'text-delta', index: 0, text: '' }, 1)).toBe(state)
    expect(foldAssistantStreamChunk(state, { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } }, 1)).toBe(state)
    expect(foldAssistantStreamChunk(state, { type: 'block-start', index: 0, blockType: 'reasoning' }, 1)).toBe(state)
    expect(foldAssistantStreamRecords(state, undefined)).toBe(state)
    expect(foldAssistantStreamRecords(state, [{ type: 'text-chunks', time0: 1, index: 0, dt: ['bad'] as never, texts: ['bad'] }])).toBe(state)
  })

  it('ignores an unrelated block end while composing a text block', () => {
    const state = foldAssistantStreamChunk(initialAssistantStream(), { type: 'text-delta', index: 1, text: 'answer' }, 1)
    const next = foldAssistantStreamChunk(state, { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'earlier reasoning' } }, 2)
    expect(next).toBe(state)
  })

  it('ends the composing phase only when the matching text block ends', () => {
    const state = foldAssistantStreamChunk(initialAssistantStream(), { type: 'text-delta', index: 1, text: 'answer' }, 1)
    const next = foldAssistantStreamChunk(state, { type: 'block-end', index: 1, block: { type: 'text', text: 'answer' } }, 2)
    expect(next).toMatchObject({ text: 'answer', chars: 6, phase: 'waiting', updatedAt: 2 })
    expect(next.outputProgress).toBeUndefined()
  })

  it('replays compact records without copying each intermediate history', () => {
    const state = foldAssistantStreamRecords(initialAssistantStream(), [
      chunk({ type: 'reasoning-delta', index: 0, text: 'a' }, 1),
      chunk({ type: 'reasoning-delta', index: 0, text: 'b' }, 2),
      chunk({ type: 'text-delta', index: 1, text: 'c' }, 3),
    ])
    expect(state).toMatchObject({ reasoning: 'ab', text: 'c', phase: 'composing', chars: 3 })
  })
})

it('retains named tool preparation through content generation without treating it as execution', () => {
  const state = initialAssistantStream()
  expect(foldAssistantStreamChunk(state, { type: 'tool-call-delta', index: 0, id: 'c' as never, argumentsDelta: '{' }, 1)).toBe(state)
  const first = foldAssistantStreamChunk(state, { type: 'tool-call-delta', index: 0, id: 'c' as never, name: 'write', argumentsDelta: '{' }, 2)
  const next = foldAssistantStreamChunk(first, { type: 'tool-call-delta', index: 0, id: 'c' as never, argumentsDelta: '"content":' }, 3)
  expect(next.preparing).toEqual([{ id: 'c', name: 'write', characters: 11, arguments: '{"content":', startedAt: 2 }])
  expect(next.phase).toBe('waiting')
  const second = foldAssistantStreamChunk(next, { type: 'tool-call-delta', index: 1, id: 'd' as never, name: 'edit', argumentsDelta: '' }, 4)
  expect(second.preparing).toHaveLength(2)
  const third = foldAssistantStreamChunk(second, { type: 'tool-call-delta', index: 0, id: 'c' as never, argumentsDelta: 'x' }, 5)
  expect(third.preparing?.map(call => call.id)).toEqual(['c', 'd'])
  expect(third.chars).toBe(12)
  expect(third.outputProgress).toEqual({ chars: 12, initialChars: 1, startedAt: 2, updatedAt: 5 })
})
