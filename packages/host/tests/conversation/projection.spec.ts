/**
 * Decision tests for the conversation projection fold: entry assembly,
 * streaming settlement, turn bookkeeping, and retraction suppression.
 * @module
 */
import { describe, expect, it } from 'vitest'
import {
  conversationProjectionDefinition,
  conversationProjectionStateSchema,
  foldConversationProjection,
  initialConversationState,
  isSpawnToolName,
  isTurnRetraction,
  settleKey,
} from '../../src/conversation/projection.ts'
import type { SessionEvent } from '@deepseek-ai/dsh-session'

/** One session event carrying only the fields the fold reads. */
function event(type: string, data: object, time = 1, seq = 1, surfaceOp?: string): SessionEvent {
  return { type, data, time, seq, ...(surfaceOp === undefined ? {} : { surfaceOp }) } as never
}

/** Fold a sequence of events over the initial state. */
function run(events: readonly SessionEvent[]): ReturnType<typeof foldConversationProjection> {
  return events.reduce((state, item) => foldConversationProjection(state, item), initialConversationState())
}

describe('conversationProjectionDefinition', () => {
  it('pins the facts-paired state version and the conversation key', () => {
    expect(conversationProjectionDefinition.stateVersion).toBe(15)
    expect(conversationProjectionDefinition.key).toBe('mayflyConversation')
  })

  const projectors = [
    { definition: conversationProjectionDefinition, fold: foldConversationProjection },
  ]
  it.each(projectors)('preserves safe file metadata, attachment order and checkpoint replay', ({ definition, fold }) => {
    const file = { type: 'file', attachment: { attachmentId: 'file-one', name: 'report.txt', bytes: 6, target: '/private/target', path: '/private/path' } }
    const image = { type: 'image', attachment: { attachmentId: 'image-one', mediaType: 'image/png', bytes: 2, width: 1, height: 1, originalDimensions: { width: 2, height: 2 } } }
    const first = event('user/message', { source: { kind: 'user' }, content: [file] }, 1, 1, 'append')
    const initial = fold(initialConversationState(), first)
    expect(initial.entries).toMatchObject([{ kind: 'user', text: '', attachments: [{ kind: 'file', attachmentId: 'file-one', name: 'report.txt', bytes: 6 }] }])
    expect(JSON.stringify(initial)).not.toContain('/private/')
    file.attachment.name = 'changed-by-native-producer'
    expect(initial.entries[0]).toMatchObject({ attachments: [{ name: 'report.txt' }] })
    const checkpoint = definition.stateSchema.parse(JSON.parse(JSON.stringify(initial)))
    const next = event('user/message', { source: { kind: 'user' }, content: [image, { type: 'text', text: 'body' }, file, image] }, 2, 2, 'append')
    const resumed = fold(checkpoint, next)
    const replay = fold(initial, next)
    expect(resumed).toEqual(replay)
    const user = resumed.entries[1]
    expect(user).toMatchObject({ kind: 'user', text: 'body', attachments: [{ kind: 'image' }, { kind: 'file' }, { kind: 'image' }] })
    const view = definition.wire.view(resumed)
    expect(definition.wire.viewSchema.safeParse(view).success).toBe(true)
    expect(definition.wire.view(resumed)).toBe(view)
    expect(conversationProjectionStateSchema.safeParse(resumed).success).toBe(true)
    expect(definition.stateVersion).toBe(15)
  })
})

describe('settleKey', () => {
  it('spells the wire vocabulary the transcript settles steps by', () => {
    expect(settleKey(3, 12)).toBe('3:12')
  })
})

describe('isSpawnToolName', () => {
  it('recognizes the subagent-spawning tool names only', () => {
    expect(isSpawnToolName('subagent')).toBe(true)
    expect(isSpawnToolName('subagent_custom')).toBe(true)
    expect(isSpawnToolName('bash')).toBe(false)
    expect(isSpawnToolName('task')).toBe(false)
  })
})

describe('isTurnRetraction', () => {

  it('requires a replace surface op on an emptied message', () => {
    // The base carries the retraction source, so only the surface op varies.
    const retracted = { message: { content: [], source: { kind: 'mayfly-retraction' } } }
    expect(isTurnRetraction(event('developer/message', retracted, 1, 1, 'replace'))).toBe(true)
    expect(isTurnRetraction(event('developer/message', retracted, 1, 1, 'append'))).toBe(false)
    expect(isTurnRetraction(event('developer/message', retracted, 1, 1))).toBe(false)
  })

  it('requires the retraction source for developer messages and the interrupted marker for assistant ones', () => {
    expect(isTurnRetraction(event('developer/message', { message: { content: [], source: { kind: 'mayfly-retraction' } } }, 1, 1, 'replace'))).toBe(true)
    expect(isTurnRetraction(event('developer/message', { message: { content: [], source: { kind: 'user' } } }, 1, 1, 'replace'))).toBe(false)
    expect(isTurnRetraction(event('assistant/message', { message: { content: [], source: { kind: 'agent' } }, interrupted: true }, 1, 1, 'replace'))).toBe(true)
    expect(isTurnRetraction(event('assistant/message', { message: { content: [], source: { kind: 'agent' } }, interrupted: false }, 1, 1, 'replace'))).toBe(false)
  })
})

describe('foldConversationProjection', () => {
  it('returns the same reference for events it does not own', () => {
    const initial = initialConversationState()
    expect(foldConversationProjection(initial, event('session', {}))).toBe(initial)
  })

  it('opens a turn, keeps its start time, and closes it once', () => {
    const state = run([
      event('turn/start', { turn: 2 }, 100),
      event('turn/end', { turn: 2, reason: { kind: 'completed' } }, 200),
      // A later synthetic closer must not overwrite the recorded outcome.
      event('turn/end', { turn: 2, reason: { kind: 'error', error: { message: 'late' } } }, 300),
    ])
    const turn = state.turns.find(entry => entry.turn === 2)
    expect(turn?.startedAt).toBe(100)
    expect(turn?.endedAt).toBe(200)
    expect(turn?.outcome).toBe('completed')
    expect(state.active).toBe(false)
  })

  it('suppresses every event of a retracted turn, however late', () => {
    const retraction = event('developer/message', {
      message: { content: [], source: { kind: 'mayfly-retraction' } },
      turn: 5,
    }, 10, 10, 'replace')
    const state = run([
      event('turn/start', { turn: 5 }, 1),
      event('turn/end', { turn: 5, reason: { kind: 'completed' } }, 2),
      retraction,
      // Late replayed events from the retracted turn.
      event('turn/start', { turn: 5 }, 3),
      event('turn/end', { turn: 5, reason: { kind: 'completed' } }, 4),
    ])
    expect(state.retractedTurns).toContain(5)
    expect(state.turns.find(entry => entry.turn === 5)).toBeUndefined()
    // A late replayed closer must not re-mark the turn as ended.
    expect(state.turns).toEqual([])
  })

  it('records a user entry with its body text and no image placeholder inline', () => {
    const state = run([
      event('turn/start', { turn: 1 }),
      event('user/message', {
        turn: 1,
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'look at this' }, { type: 'image', attachment: { attachmentId: 7, mediaType: 'image/png', bytes: 2, width: 2, height: 2 } }],
      }, 1, 2, 'append'),
    ])
    const user = state.entries.find(entry => entry.kind === 'user')
    expect(user?.text).toBe('look at this')
    expect(user?.text).not.toContain('[image]')
  })

  it('appends an error entry when a run fails', () => {
    const state = run([
      event('turn/start', { turn: 1 }),
      event('turn/end', { turn: 1, reason: { kind: 'error', error: { message: 'provider down' } } }, 9),
    ])
    const failed = state.entries.find(entry => entry.kind === 'error')
    expect(failed).toBeDefined()
  })
})

describe('finalized assistant message identity', () => {
  const content = [{ type: 'text', text: 'answer' }]
  it('carries the durable message id on an appended final answer', () => {
    const state = run([
      event('turn/start', { turn: 1 }, 1, 1),
      event('assistant/message', { turn: 1, step: 0, stream: [], message: { id: 'msg-1', role: 'assistant', content, source: { kind: 'model' } } }, 2, 2, 'append'),
    ])
    expect(state.entries).toMatchObject([{ kind: 'assistant', text: 'answer', streaming: false, messageId: 'msg-1' }])
    expect(conversationProjectionStateSchema.safeParse(state).success).toBe(true)
  })

  it('stamps the id when finalizing a streamed answer and keeps drafts unidentified', () => {
    const attempt = event('assistant/attempt', {
      turn: 1, step: 0, stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['draft'] }],
    }, 2, 2)
    const draft = run([event('turn/start', { turn: 1 }, 1, 1), attempt])
    expect(draft.entries).toMatchObject([{ kind: 'assistant', streaming: true }])
    expect(draft.entries[0]).not.toHaveProperty('messageId')
    const final = foldConversationProjection(draft, event('assistant/message', {
      turn: 1, step: 0, stream: [], message: { id: 'msg-2', role: 'assistant', content, source: { kind: 'model' } },
    }, 3, 3, 'append'))
    expect(final.entries).toMatchObject([{ kind: 'assistant', text: 'answer', streaming: false, messageId: 'msg-2' }])
  })

  it('omits an empty message id', () => {
    const state = run([
      event('turn/start', { turn: 1 }, 1, 1),
      event('assistant/message', { turn: 1, step: 0, stream: [], message: { id: '', role: 'assistant', content, source: { kind: 'model' } } }, 2, 2, 'append'),
    ])
    expect(state.entries[0]).not.toHaveProperty('messageId')
  })
})
