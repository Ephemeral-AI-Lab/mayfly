/**
 * Pure assistant content and phase folding for durable attempt replay. Live
 * deltas remain in the Client event window.
 *
 * @module @ephemeral-ai/mayfly-host/conversation/stream-accumulator
 */

import { expandAssistantStream, type AssistantStreamRecord, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { appendOutputProgress } from './output-progress.ts'
import type { OutputProgress } from './types.ts'

/** Visible output of one attempt; transport identity stays with its owner. */
export interface AssistantStreamState {
  /** Tool calls whose arguments still stream: the partial JSON text so far, and when the first delta arrived. */
  readonly preparing?: readonly { readonly id: string, readonly name: string, readonly characters: number, readonly arguments: string, readonly startedAt: number }[]
  readonly reasoning: string
  readonly text: string
  readonly phase: 'waiting' | 'thinking' | 'composing'
  readonly outputProgress: OutputProgress | undefined
  readonly updatedAt: number
  readonly chars: number
  /** Producer time of the first visible reasoning delta, absent before any. */
  readonly reasoningStartedAt?: number
  /** Producer time of the latest visible reasoning delta. */
  readonly reasoningEndedAt?: number
}

/**
 * The id of the entry a tool call opens and its result completes. A call the attempt still writes has the same id on the
 * client's overlay, so the durable entry replaces it.
 * @param callId - the call's id.
 * @returns the entry's id.
 */
export function toolEntryId(callId: string): string {
  return `tool:${callId}`
}

/** Empty attempt before its first visible output. */
export function initialAssistantStream(): AssistantStreamState {
  return { reasoning: '', text: '', phase: 'waiting', outputProgress: undefined, updatedAt: 0, chars: 0 }
}

/** Fold one trusted chunk using its original producer timestamp. */
export function foldAssistantStreamChunk(state: AssistantStreamState, chunk: StreamChunk, time: number): AssistantStreamState {
  if (chunk.type === 'tool-call-delta') {
    const calls = state.preparing ?? []
    const previous = calls.find(call => call.id === chunk.id)
    const name = chunk.name ?? previous?.name
    if (name === undefined) return state
    const deltaChars = chunk.argumentsDelta.length
    const call = {
      id: chunk.id,
      name,
      characters: (previous?.characters ?? 0) + deltaChars,
      arguments: (previous?.arguments ?? '') + chunk.argumentsDelta,
      startedAt: previous?.startedAt ?? time,
    }
    const prevProgress = state.phase === 'waiting' ? state.outputProgress : undefined
    const outputProgress = deltaChars > 0 ? appendOutputProgress(prevProgress, deltaChars, time) : prevProgress
    return {
      ...state,
      preparing: previous === undefined ? [...calls, call] : calls.map(item => item.id === call.id ? call : item),
      phase: 'waiting',
      outputProgress,
      chars: state.chars + deltaChars,
      updatedAt: Math.max(state.updatedAt, time),
    }
  }
  if (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') {
    if (chunk.text === '') return state
    const reasoning = chunk.type === 'reasoning-delta'
    const text = reasoning ? state.reasoning + chunk.text : state.text + chunk.text
    const phase = reasoning ? 'thinking' : 'composing'
    // `reasoningStartedAt` is set exactly on the first visible reasoning
    // delta, so blank-so-far is known without trimming (and flattening) the
    // whole accumulated string on every delta.
    const blankSoFar = state.reasoningStartedAt === undefined
    if (reasoning && blankSoFar && chunk.text.trim() === '') return { ...state, reasoning: text }
    const chars = reasoning && blankSoFar ? text.length : chunk.text.length
    return {
      ...state,
      ...(reasoning ? { reasoning: text, reasoningStartedAt: state.reasoningStartedAt ?? time, reasoningEndedAt: time } : { text }),
      phase,
      outputProgress: appendOutputProgress(state.phase === phase ? state.outputProgress : undefined, chars, time),
      chars: state.chars + chars,
      updatedAt: Math.max(state.updatedAt, time),
    }
  }
  if (chunk.type === 'finish'
    || (chunk.type === 'block-start' && chunk.blockType !== 'reasoning' && !(chunk.blockType === 'tool-call' && state.phase === 'waiting' && (state.preparing?.length ?? 0) > 0))
    || (chunk.type === 'block-end' && ((chunk.block.type === 'reasoning' && state.phase === 'thinking')
      || (chunk.block.type === 'text' && state.phase === 'composing')))) {
    if (state.phase === 'waiting' && state.outputProgress === undefined) return state
    return { ...state, phase: 'waiting', outputProgress: undefined, updatedAt: Math.max(state.updatedAt, time) }
  }
  return state
}

/** Fold a compact baseline or one complete durable attempt exactly once. */
export function foldAssistantStreamRecords(state: AssistantStreamState, stream: readonly AssistantStreamRecord[] | undefined): AssistantStreamState {
  if (!Array.isArray(stream)) return state
  let chunks
  try {
    chunks = expandAssistantStream(stream)
  } catch {
    return state
  }
  let next = state
  for (const { chunk, time } of chunks) next = foldAssistantStreamChunk(next, chunk, time)
  return next
}
