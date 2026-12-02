/**
 * Swarm tool transcript presenters: activity classification, view ownership,
 * line formatting (`swarm`, `post_message`, `read_board`, `swarm_wait`),
 * quiet/line placements, and human-readable copy text.
 * @module @ephemeral-ai/mayfly/tests/transcript/tool-calls-swarm
 */

import { describe, expect, it } from 'vitest'
import type { TranscriptEntryModel } from '../../src/frontend/models.ts'
import { interpolateLocaleMessage as t } from '../../src/frontend/locale.ts'
import { toolActivity } from '../../src/transcript/process-activity.ts'
import { partText } from '../../src/transcript/row-text.ts'
import { callsOf, standardRow, verboseRow } from '../../src/transcript/tool-calls.ts'
import { swarmToolPresentation } from '../../src/transcript/tool-calls-swarm.ts'
import { kindOf, ownerViewOf } from '../../src/transcript/tool-kinds.ts'

function toolEntry(
  name: string,
  args: string,
  result?: { readonly text: string, readonly isError?: boolean, readonly endedAt?: number },
): Extract<TranscriptEntryModel, { readonly kind: 'transcript-tool' }> {
  return {
    kind: 'transcript-tool',
    id: `tool-${name}`,
    family: 'other',
    seq: 1,
    updatedSeq: 1,
    turn: 1,
    step: 1,
    callId: `call-${name}`,
    name,
    activity: toolActivity(name),
    arguments: args,
    detail: '',
    startedAt: 1_000,
    ...(result === undefined ? {} : { result: { text: result.text, isError: result.isError ?? false, endedAt: result.endedAt ?? 2_500 } }),
  }
}

describe('Swarm transcript presenters', () => {
  it('classifies all four Swarm tools and maps Enter view ownership cleanly', () => {
    expect(toolActivity('swarm')).toBe('swarm')
    expect(toolActivity('post_message')).toBe('swarmBoard')
    expect(toolActivity('read_board')).toBe('swarmRead')
    expect(toolActivity('swarm_wait')).toBe('swarmWait')

    expect(ownerViewOf('swarm')).toBe('mayfly.view.agents')
    expect(ownerViewOf('swarmBoard')).toBe('mayfly.view.swarm')
    expect(ownerViewOf('swarmWait')).toBe('mayfly.view.swarm')
    expect(ownerViewOf('swarmRead')).toBeUndefined()
    expect(kindOf('swarmRead').placement).toBe('quiet')
    expect(kindOf('swarmWait').running).toBe('Waiting for board')
    expect(swarmToolPresentation('read', '{}', undefined, true, t)).toBeUndefined()
  })

  it('formats swarm management actions (add, sharded tasks/n, title, kill, model, status, streaming)', () => {
    const addSingle = callsOf(
      toolEntry('swarm', JSON.stringify({ action: 'add', name: 'auth-impl', workspace: 'share', brief: 'Build JWT' }), { text: JSON.stringify({ spawned: ['auth-impl'], boardSeq: 3 }) }),
      t, 3_000,
    )[0]!
    expect(addSingle.name).toBe('Swarm add')
    expect(addSingle.target).toBe('auth-impl · share')
    expect(addSingle.outcome).toContain('#3')

    const addTasks = swarmToolPresentation('swarm', JSON.stringify({ action: 'add', name: 'review', tasks: ['a', 'b', 'c'] }), undefined, true, t)!
    expect(addTasks.target).toBe('review ×3')

    const addN = swarmToolPresentation('swarm', JSON.stringify({ action: 'add', name: 'scan', n: 2, workspace: 'branch' }), undefined, true, t)!
    expect(addN.target).toBe('scan ×2 · branch')

    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'title', title: 'Auth refactor' }), undefined, true, t)).toEqual({
      name: 'Swarm title', target: 'Auth refactor', outcome: [],
    })
    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'kill', name: 'auth-impl' }), undefined, true, t)).toEqual({
      name: 'Swarm kill', target: 'auth-impl', outcome: [],
    })
    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'model', name: 'auth-impl', model: 'deepseek-reasoner' }), undefined, true, t)).toEqual({
      name: 'Swarm model', target: 'auth-impl → deepseek-reasoner', outcome: [],
    })
    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'model', model: 'deepseek-chat' }), undefined, true, t)).toEqual({
      name: 'Swarm model', target: 'deepseek-chat', outcome: [],
    })
    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'model', name: 'auth-impl' }), undefined, true, t)).toEqual({
      name: 'Swarm model', target: 'auth-impl', outcome: [],
    })
    expect(swarmToolPresentation('swarm', JSON.stringify({ action: 'add', workspace: 'share' }), undefined, true, t)).toEqual({
      name: 'Swarm add', target: 'share', outcome: [],
    })
    expect(swarmToolPresentation('swarm', '{"action":"add","name":"stream', undefined, false, t)).toEqual({
      name: 'Swarm add', target: 'stream', outcome: [],
    })
    expect(swarmToolPresentation('swarm', '[]', '[]', true, t)).toEqual({ name: 'Swarm', outcome: [] })
    expect(swarmToolPresentation('swarm', '', undefined, true, t)).toEqual({ name: 'Swarm', outcome: [] })
  })

  it('formats post_message with mentions/preview/#seq and copies readable text via partText', () => {
    const entry = toolEntry(
      'post_message',
      JSON.stringify({ text: '@coordinator @auth-impl Ready for merge\nDetails on line 2' }),
      { text: JSON.stringify({ seq: 14, mentions: ['coordinator', 'auth-impl'] }) },
    )
    const call = callsOf(entry, t, 3_000)[0]!
    expect(call.name).toBe('Board post')
    expect(call.target).toBe('→ @coordinator @auth-impl')
    expect(call.outcome).toContain('#14')
    expect(call.outcome).toContain('Ready for merge')
    const row = standardRow([call], t, 3_000)
    expect(row).toMatchObject({ kind: 'tool', name: 'Board post', target: '→ @coordinator @auth-impl' })
    expect(partText({ entry }, 'text')).toBe('@coordinator @auth-impl Ready for merge\nDetails on line 2')

    // Fallback mention extraction deduplicates repeated mentions and preserves raw line when mention-only
    expect(swarmToolPresentation('swarmBoard', JSON.stringify({ text: '@all @all' }), undefined, false, t)).toEqual({
      name: 'Board post', target: '→ @all', outcome: ['@all @all'],
    })
    expect(swarmToolPresentation('swarmBoard', JSON.stringify({ text: 'Heads up @all — schema updated' }), undefined, false, t)).toEqual({
      name: 'Board post', target: '→ @all', outcome: ['Heads up @all — schema updated'],
    })
    expect(swarmToolPresentation('swarmBoard', JSON.stringify({ text: 'General status note' }), JSON.stringify({ seq: 5 }), true, t)).toEqual({
      name: 'Board post', target: 'General status note', outcome: ['#5'],
    })
    expect(swarmToolPresentation('swarmBoard', JSON.stringify({ text: '   ' }), undefined, false, t)).toEqual({
      name: 'Board post', outcome: [],
    })
  })

  it('formats read_board and swarm_wait outcomes (messages, new, quiescent, error)', () => {
    const readOne = callsOf(
      toolEntry('read_board', JSON.stringify({ since: 10 }), { text: JSON.stringify({ messages: [{ seq: 11 }] }) }),
      t, 3_000,
    )[0]!
    expect(readOne.name).toBe('Board read')
    expect(readOne.target).toBe('since #10')
    expect(readOne.outcome).toContain('1 message')

    const readMany = swarmToolPresentation('swarmRead', '{}', JSON.stringify({ messages: [{}, {}] }), true, t)!
    expect(readMany.outcome).toEqual(['2 messages'])
    expect(swarmToolPresentation('swarmRead', '{}', JSON.stringify({ ok: true }), true, t)).toEqual({
      name: 'Board read', outcome: [],
    })

    const waitNew = callsOf(
      toolEntry('swarm_wait', JSON.stringify({ since: 12 }), { text: JSON.stringify({ woke: 'message', headSeq: 14, messages: [{ seq: 13 }, { seq: 14 }] }) }),
      t, 3_000,
    )[0]!
    expect(waitNew.name).toBe('Board wait')
    expect(waitNew.target).toBe('since #12')
    expect(waitNew.outcome).toContain('2 new')
    expect(waitNew.outcome).toContain('#14')

    const waitQuiescent = swarmToolPresentation('swarmWait', JSON.stringify({ since: 14 }), JSON.stringify({ woke: 'quiescent', headSeq: 14, messages: [] }), true, t)!
    expect(waitQuiescent.outcome).toEqual(['quiescent', '#14'])
    expect(swarmToolPresentation('swarmWait', '{}', JSON.stringify({ woke: 'timeout', messages: [] }), true, t)).toEqual({
      name: 'Board wait', outcome: [],
    })
    expect(swarmToolPresentation('swarmWait', '{}', undefined, false, t)).toEqual({
      name: 'Board wait', outcome: [],
    })

    // Error keeps error body and reason rather than Swarm ok outcome
    const failed = callsOf(
      toolEntry('swarm', JSON.stringify({ action: 'kill', name: 'bad' }), { text: 'Error: unknown worker', isError: true }),
      t, 3_000,
    )[0]!
    expect(failed.state).toBe('error')
    expect(verboseRow(failed, 'closed', t, 'verbose')).toMatchObject({ kind: 'tool', state: 'error' })
  })
})
