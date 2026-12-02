import { describe, expect, it, vi } from 'vitest'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { ConversationJson, ConversationProjection, ConversationToolEntry } from '@ephemeral-ai/mayfly-host/types'
import { conversationTranscriptModel, createTranscriptModelCaches } from '../../src/transcript/conversation-model.ts'
import { trimContext } from '../../src/core/diff-align.ts'
import type { ToolPresentationSource } from '../../src/transcript/present.ts'
import { createWorkCounters } from '../../src/core/ui-work-counters.ts'

function projection(entries: ConversationProjection['entries'] = [], streaming = false): ConversationProjection {
  return { entries: entries.map(entry => ({ ...entry, updatedSeq: entry.updatedSeq ?? entry.seq })), streaming, settledSteps: [], turns: [] }
}

function toolSource(options: { readonly throws?: boolean } = {}): ToolPresentationSource {
  return {
    get(name: string) {
      if (options.throws) throw new Error('registry down')
      if (name !== 'read') return undefined
      return {
        presentCall: (args: unknown) => ({ card: 'generic', title: 'Reading', rawInput: args }),
        presentResult: (_args: unknown, result: { readonly isError: boolean }) => ({
          card: 'generic',
          title: result.isError ? 'Failed' : 'Read',
          content: [{ type: 'text', text: 'presented' }],
        }),
      } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

function transcriptTool(overrides: Partial<ConversationToolEntry> = {}): ConversationToolEntry {
  return {
    kind: 'tool',
    id: 'tool-1',
    seq: 4, updatedSeq: 4,
    turn: 1,
    step: 0,
    callId: 'call-1',
    name: 'read',
    arguments: '{"path":"a.txt"}',
    startedAt: 100,
    channel: 'transcript',
    ...overrides,
  }
}

/** A presenter vocabulary that declares reads: `kind: 'read'` calls and read result cards from meta. */
function readSource(): ToolPresentationSource {
  return {
    get(name: string) {
      if (name !== 'read') return undefined
      return {
        presentCall: () => ({ card: 'generic', title: 'Read a.txt', kind: 'read', locations: [{ path: 'a.txt' }] }),
        presentResult: (_args: unknown, result: { readonly isError: boolean; readonly meta?: unknown }) => {
          if (result.isError) return undefined
          const meta = result.meta as { readonly path: string; readonly offset: number; readonly lines: readonly { readonly number: number; readonly text: string }[]; readonly totalLines: number } | undefined
          if (meta === undefined) return undefined
          return { card: 'read', path: meta.path, offset: meta.offset, lines: meta.lines, totalLines: meta.totalLines }
        },
      } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

/** A presenter vocabulary that declares searches: `kind: 'search'` calls and search result cards from meta. */
function searchSource(): ToolPresentationSource {
  return {
    get(name: string) {
      if (name !== 'grep' && name !== 'glob') return undefined
      return {
        presentCall: (args: unknown) => ({ card: 'generic', title: `Search ${String((args as { pattern?: string }).pattern ?? '')}`, kind: 'search' }),
        presentResult: (_args: unknown, result: { readonly isError: boolean; readonly meta?: unknown }) => {
          if (result.isError) return undefined
          const meta = result.meta as { readonly shape: 'matches' | 'paths'; readonly files?: { readonly path: string; readonly matches: { readonly lineNumber: number; readonly line: string }[] }[]; readonly paths?: readonly string[]; readonly truncated: boolean; readonly total: number } | undefined
          if (meta === undefined) return undefined
          return meta.shape === 'matches'
            ? { card: 'search', shape: 'matches', files: meta.files ?? [], truncated: meta.truncated, total: meta.total }
            : { card: 'search', shape: 'paths', paths: meta.paths ?? [], truncated: meta.truncated, total: meta.total }
        },
      } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

type SearchMeta = {
  readonly shape: 'matches' | 'paths'
  readonly files?: { readonly path: string; readonly matches: { readonly lineNumber: number; readonly line: string }[] }[]
  readonly paths?: readonly string[]
  readonly truncated: boolean
  readonly total: number
}

function searchResult(meta: SearchMeta | undefined, isError = false): ConversationToolEntry['result'] {
  return {
    content: [{ type: 'text', text: isError ? 'pattern rejected' : 'raw' }],
    text: isError ? 'pattern rejected' : 'raw',
    isError,
    endedAt: 180,
    ...(meta === undefined ? {} : { meta: meta as unknown as ConversationJson }),
  }
}


type ReadMeta = { readonly path: string; readonly offset: number; readonly lines: readonly { readonly number: number; readonly text: string }[]; readonly totalLines: number }

/** A registry resolving both families at once for mixed-run fixtures. */
function combinedSource(): ToolPresentationSource {
  const read = readSource()
  const search = searchSource()
  return {
    get(name: string) {
      return read.get(name) ?? search.get(name)
    },
  } as Pick<ToolRuntime, 'get'>
}

/** The jobs reader's presenter: a `kind: 'read'` call view and no result card. */
function jobSource(): ToolPresentationSource {
  return {
    get(name: string) {
      if (name !== 'job_output') return undefined
      return { presentCall: () => ({ card: 'generic', title: 'Read output from background job 5', kind: 'read' }) } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

function readResult(meta: ReadMeta | undefined, isError = false): ConversationToolEntry['result'] {
  return {
    content: [{ type: 'text', text: isError ? 'File not found: nope.txt' : 'raw' }],
    text: isError ? 'File not found: nope.txt' : 'raw',
    isError,
    endedAt: 180,
    ...(meta === undefined ? {} : { meta: meta as unknown as ConversationJson }),
  }
}

describe('official conversation model mapping', () => {
  it('maps a file-only durable prompt and detaches ordered attachment metadata across replacement snapshots', () => {
    const file = { kind: 'file' as const, attachmentId: 'file-1', name: 'report.txt', bytes: 12 }
    const stored = projection([{ kind: 'user', id: 'file-user', seq: 1, updatedSeq: 1, turn: 1, text: '', attachments: [file] }])
    const first = conversationTranscriptModel(stored, toolSource())
    expect(first.entries[0]).toMatchObject({ kind: 'transcript-user', text: '', attachments: [file] })
    file.name = 'later.txt'
    expect(first.entries[0]).toMatchObject({ attachments: [{ name: 'report.txt' }] })
    expect(conversationTranscriptModel(stored, toolSource()).entries[0]).toMatchObject({ attachments: [{ name: 'later.txt' }] })
  })

  it('bounds conversion before freezing a long projection', () => {
    const entries = Array.from({ length: 203 }, (_, index) => ({
      kind: 'assistant' as const,
      id: `assistant-${String(index)}`,
      seq: index, updatedSeq: index,
      turn: index,
      step: 0,
      text: `answer ${String(index)}`,
      streaming: false,
    }))
    const model = conversationTranscriptModel(projection(entries), toolSource())
    expect(model.entries).toHaveLength(203)
    expect(model.entries[0]).toMatchObject({ id: 'assistant-0' })
  })

  it('maps every semantic entry and keeps pane-owned channels as process members', () => {
    const model = conversationTranscriptModel(projection([
      {
        kind: 'user', id: 'user-1', seq: 1, updatedSeq: 1, turn: 1, text: 'hello', attachments: [{
          kind: 'image', attachmentId: 'image-1', mediaType: 'image/png', bytes: 12, width: 4, height: 3,
          name: 'plot.png', originalDimensions: { width: 8, height: 6 },
        }, {
          kind: 'image', attachmentId: 'image-2', mediaType: 'image/jpeg', bytes: 8, width: 2, height: 2,
        }],
      },
      { kind: 'assistant', id: 'assistant-1', seq: 2, updatedSeq: 2, turn: 1, step: 0, text: 'answer', streaming: true },
      { kind: 'thinking', id: 'thinking-1', seq: 3, updatedSeq: 3, turn: 1, step: 0, text: 'thought', streaming: false },
      transcriptTool({
        result: {
          content: [{ type: 'text', text: 'raw' }],
          text: 'raw',
          isError: false,
          endedAt: 180,
          meta: { path: 'a.txt' },
        },
      }),
      transcriptTool({ id: 'todo-1', callId: 'todo-1', name: 'todo_write', arguments: '{"todos":[]}', channel: 'todo' }),
      transcriptTool({ id: 'agent-1', callId: 'agent-1', name: 'subagent_codex', arguments: '{"description":"Review"}', channel: 'agents' }),
      { kind: 'error', id: 'error-1', seq: 7, updatedSeq: 7, turn: 1, message: 'down', code: 'HTTP_404' },
      { kind: 'error', id: 'error-2', seq: 8, updatedSeq: 8, turn: 1, message: 'unknown' },
      { kind: 'interrupted', id: 'cut-1', seq: 9, updatedSeq: 9, turn: 1 },
    ], true), toolSource())

    expect(model.streaming).toBe(true)
    expect(model.entries).toHaveLength(9)
    expect(model.entries).toMatchObject([
      { kind: 'transcript-user', text: 'hello', attachments: [
        { name: 'plot.png', originalDimensions: { width: 8, height: 6 } },
        { attachmentId: 'image-2', mediaType: 'image/jpeg' },
      ] },
      { kind: 'transcript-assistant', text: 'answer', streaming: true },
      { kind: 'transcript-thinking', text: 'thought', streaming: false },
      {
        kind: 'transcript-tool',
        result: { text: 'raw', fullText: 'raw', isError: false, endedAt: 180 },
        presentation: { kind: 'tool', call: { kind: 'text', content: expect.stringContaining('a.txt') }, result: { kind: 'text', content: 'presented' } },
        activity: 'read', detail: 'a.txt', title: 'Reading',
      },
      { kind: 'transcript-tool', id: 'todo-1', activity: 'todo', detail: 'todo_write' },
      { kind: 'transcript-tool', id: 'agent-1', activity: 'subagents', detail: 'Review' },
      { kind: 'transcript-error', message: 'down', code: 'HTTP_404' },
      { kind: 'transcript-error', message: 'unknown' },
      { kind: 'transcript-interrupted' },
    ])
    expect(Object.isFrozen(model)).toBe(true)
  })

  it('falls back safely when arguments, registry, or presenters are absent', () => {
    const pending = conversationTranscriptModel(projection([
      transcriptTool({ arguments: '{bad', name: 'missing' }),
    ]), toolSource({ throws: true }))
    expect(pending.entries[0]).toMatchObject({
      kind: 'transcript-tool',
    })
    expect((pending.entries[0] as { presentation?: unknown }).presentation).toBeUndefined()

    const failed = conversationTranscriptModel(projection([
      transcriptTool({
        result: { content: [{ type: 'text', text: 'failure' }], text: 'failure', isError: true, endedAt: 200 },
      }),
    ]), toolSource())
    expect(failed.entries[0]).toMatchObject({
      presentation: { result: { kind: 'text', content: 'failure', tone: 'danger' } },
    })

    const resultOnly = conversationTranscriptModel(projection([
      transcriptTool({
        result: { content: [{ type: 'text', text: 'done' }], text: 'done', isError: false, endedAt: 210 },
      }),
    ]), {
      get: () => ({
        presentResult: () => ({ card: 'generic', title: 'Result only' }),
      } as never),
    } as ToolPresentationSource)
    expect(resultOnly.entries[0]).toMatchObject({ presentation: { result: { kind: 'text', content: 'done' } } })
    expect((resultOnly.entries[0] as { presentation: { call?: unknown } }).presentation.call).toBeUndefined()
  })

  it('groups consecutive reads and closes the run at a later step\'s reasoning', () => {
    const window = (path: string, offset: number, count: number, total: number): ReadMeta => ({
      path,
      offset,
      lines: Array.from({ length: count }, (_, index) => ({ number: offset + index, text: `${path} line ${String(offset + index)}` })),
      totalLines: total,
    })
    const model = conversationTranscriptModel(projection([
      { kind: 'assistant', id: 'assistant-1', seq: 1, updatedSeq: 1, turn: 1, step: 0, text: 'looking', streaming: false },
      transcriptTool({ id: 'r1', callId: 'c-r1', seq: 2, updatedSeq: 2, arguments: '{"file_path":"src/a.ts","offset":1,"limit":100}', result: readResult(window('src/a.ts', 1, 100, 342)) }),
      { kind: 'thinking', id: 'thinking-1', seq: 3, updatedSeq: 3, turn: 1, step: 1, text: 'considering', streaming: false },
      transcriptTool({ id: 'r2', callId: 'c-r2', seq: 4, updatedSeq: 4, step: 1, arguments: '{"file_path":"src/a.ts","offset":101,"limit":120}', result: readResult(window('src/a.ts', 101, 120, 342)) }),
      transcriptTool({ id: 'r3', callId: 'c-r3', seq: 5, updatedSeq: 5, step: 1, arguments: '{"file_path":"missing.txt"}', result: readResult(undefined, true) }),
    ]), readSource())

    // The later step's reasoning renders after the read it followed, never above it.
    expect(model.entries.map(entry => entry.kind)).toEqual(['transcript-assistant', 'transcript-read-group', 'transcript-thinking', 'transcript-read-group'])
    expect(model.entries[1]).toMatchObject({ id: 'read-group:r1', reads: [{ callId: 'c-r1', activity: 'read', detail: 'src/a.ts' }] })
    const group = model.entries[3] as { kind: string; id: string; reads: unknown[] }
    expect(group).toMatchObject({ kind: 'transcript-read-group', id: 'read-group:r2', seq: 4, turn: 1, step: 1 })
    expect(group.reads).toHaveLength(2)
    expect(Object.isFrozen(group)).toBe(true)

    // Reasoning recorded within the run's own step leaves the run intact.
    const sameStep = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r1', callId: 'c-r1', seq: 1, updatedSeq: 1, arguments: '{"file_path":"a.ts"}' }),
      { kind: 'thinking', id: 'thinking-0', seq: 2, updatedSeq: 2, turn: 1, step: 0, text: 'retry', streaming: false },
      transcriptTool({ id: 'r2', callId: 'c-r2', seq: 3, updatedSeq: 3, arguments: '{"file_path":"b.ts"}' }),
    ]), readSource())
    expect(sameStep.entries.map(entry => entry.kind)).toEqual(['transcript-thinking', 'transcript-read-group'])
  })

  it('breaks runs on content, other tools, other turns, and pane-owned calls', () => {
    const reads = (): ConversationProjection['entries'] => [
      transcriptTool({ id: 'r1', callId: 'c1', seq: 1 , updatedSeq: 1}),
      transcriptTool({ id: 'r2', callId: 'c2', seq: 2 , updatedSeq: 2}),
    ]
    const kinds = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r1', callId: 'c1', seq: 1 , updatedSeq: 1}),
      { kind: 'user', id: 'u1', seq: 2, updatedSeq: 2, turn: 2, text: 'more', attachments: [] },
      transcriptTool({ id: 'r2', callId: 'c2', seq: 3, updatedSeq: 3, turn: 2 }),
    ]), readSource())
    expect(kinds.entries.map(entry => entry.kind)).toEqual(['transcript-read-group', 'transcript-user', 'transcript-read-group'])

    const crossTool = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r1', callId: 'c1', seq: 1 , updatedSeq: 1}),
      transcriptTool({ id: 'b1', callId: 'c9', seq: 2, updatedSeq: 2, name: 'bash', arguments: '{"command":"ls"}' }),
      transcriptTool({ id: 'r2', callId: 'c2', seq: 3 , updatedSeq: 3}),
    ]), readSource())
    expect(crossTool.entries.map(entry => entry.kind)).toEqual(['transcript-read-group', 'transcript-tool', 'transcript-read-group'])

    const crossTurn = conversationTranscriptModel(projection(reads().map((entry, index) => (
      index === 0 ? entry : { ...entry, turn: 2 }
    ))), readSource())
    expect(crossTurn.entries.map(entry => entry.kind)).toEqual(['transcript-read-group', 'transcript-read-group'])

    const invisible = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r1', callId: 'c1', seq: 1 , updatedSeq: 1}),
      transcriptTool({ id: 'todo-1', callId: 't1', seq: 2, updatedSeq: 2, name: 'todo_write', channel: 'todo' }),
      transcriptTool({ id: 'agent-1', callId: 'a1', seq: 3, updatedSeq: 3, name: 'subagent', channel: 'agents' }),
      transcriptTool({ id: 'r2', callId: 'c2', seq: 4 , updatedSeq: 4}),
    ]), readSource())
    expect(invisible.entries.map(entry => entry.kind)).toEqual(['transcript-read-group', 'transcript-tool', 'transcript-tool', 'transcript-read-group'])

    const single = conversationTranscriptModel(projection([transcriptTool({ id: 'r9', callId: 'c9', seq: 9 , updatedSeq: 9})]), readSource())
    expect(single.entries).toHaveLength(1)
    expect(single.entries[0]).toMatchObject({ kind: 'transcript-read-group' })

    // A presenter that never claims read keeps the plain tool card (the
    // legacy-fixture contract: no vocabulary, no grouping).
    const legacy = conversationTranscriptModel(projection(reads()), toolSource())
    expect(legacy.entries.map(entry => entry.kind)).toEqual(['transcript-tool', 'transcript-tool'])
  })

  it('derives read facts from arguments and result views, bounding previews', () => {
    const lines = Array.from({ length: 8 }, (_, index) => ({ number: 101 + index, text: `l${String(index)}` }))
    const model = conversationTranscriptModel(projection([
      transcriptTool({
        id: 'rich', callId: 'c-rich', seq: 2, updatedSeq: 2, arguments: '{"file_path":"big.ts","offset":101,"limit":8}',
        result: readResult({ path: 'big.ts', offset: 101, lines, totalLines: 400 }),
      }),
      transcriptTool({
        id: 'pending', callId: 'c-pending', seq: 3, updatedSeq: 3, arguments: '{"file_path":"next.ts","offset":5,"limit":30}',
      }),
      transcriptTool({
        id: 'metaless', callId: 'c-metaless', seq: 4, updatedSeq: 4, arguments: '{"file_path":"old.txt"}',
        result: { content: [{ type: 'text', text: 'ok' }], text: 'ok', isError: false, endedAt: 1 },
      }),
      transcriptTool({
        id: 'noargs', callId: 'c-noargs', seq: 5, updatedSeq: 5, arguments: '{bad',
        result: readResult(undefined, true),
      }),
    ]), readSource())
    const group = model.entries[0] as unknown as { reads: Array<Record<string, unknown>> }
    expect(group.reads[0]).toMatchObject({
      callId: 'c-rich', path: 'big.ts', requestedRange: { first: 101, last: 108 }, range: { first: 101, last: 108 },
      totalLines: 400, state: 'ok', previewLines: { length: 8 },
    })
    expect((group.reads[0]!['previewLines'] as Array<{ number: number }>)[0]).toMatchObject({ number: 101 })
    expect(group.reads[1]).toMatchObject({ callId: 'c-pending', path: 'next.ts', state: 'pending', requestedRange: { first: 5, last: 34 } })
    expect(group.reads[1]!['previewLines']).toBeUndefined()
    expect(group.reads[2]).toMatchObject({ callId: 'c-metaless', path: 'old.txt', state: 'ok' })
    expect(group.reads[2]!['range']).toBeUndefined()
    expect(group.reads[3]).toMatchObject({ callId: 'c-noargs', state: 'error', error: 'File not found: nope.txt' })
    expect(group.reads[3]!['path']).toBeUndefined()
  })

  it('derives how the Harness cut a call short from the failure code of its result, and only for an error', () => {
    const result = (code: string | undefined, isError = true) => ({ content: [{ type: 'text' as const, text: 'cut' }], text: 'cut', isError, endedAt: 9, ...(code === undefined ? {} : { code }) })
    const model = conversationTranscriptModel(projection([
      transcriptTool({ id: 'a', callId: 'c-a', seq: 1, updatedSeq: 1, name: 'bash', arguments: '{"command":"sleep 9"}', result: result('ABORTED') }),
      transcriptTool({ id: 'b', callId: 'c-b', seq: 2, updatedSeq: 2, name: 'bash', arguments: '{"command":"sleep 8"}', result: result('ABORTED_BEFORE_DISPATCH') }),
      transcriptTool({ id: 'c', callId: 'c-c', seq: 3, updatedSeq: 3, name: 'bash', arguments: '{"command":"sleep 7"}', result: result('TOOL_NOT_STARTED') }),
      transcriptTool({ id: 'd', callId: 'c-d', seq: 4, updatedSeq: 4, name: 'bash', arguments: '{"command":"sleep 6"}', result: result('TOOL_OUTCOME_UNKNOWN') }),
      transcriptTool({ id: 'e', callId: 'c-e', seq: 5, updatedSeq: 5, name: 'bash', arguments: '{"command":"sleep 5"}', result: result('E_TOOL') }),
      transcriptTool({ id: 'f', callId: 'c-f', seq: 6, updatedSeq: 6, name: 'bash', arguments: '{"command":"sleep 4"}', result: result('ABORTED', false) }),
    ]), toolSource())
    expect(model.entries.map(entry => (entry as { result?: { interruption?: string } }).result?.interruption)).toEqual(['aborted', 'not-started', 'not-started', 'unknown', undefined, undefined])
  })

  it('falls back to the view path and the stock error line', () => {
    const model = conversationTranscriptModel(projection([
      transcriptTool({
        id: 'viewpath', callId: 'c-viewpath', seq: 1, updatedSeq: 1, arguments: '{}',
        result: readResult({ path: 'from-view.ts', offset: 2, lines: [{ number: 2, text: 'x' }], totalLines: 2 }),
      }),
      transcriptTool({
        id: 'blank', callId: 'c-blank', seq: 2, updatedSeq: 2, arguments: '{"file_path":"b.txt"}',
        result: { content: [{ type: 'text', text: '\n  \n' }], text: '\n  \n', isError: true, endedAt: 9 },
      }),
    ]), readSource())
    const group = model.entries[0] as unknown as { reads: Array<Record<string, unknown>> }
    expect(group.reads[0]).toMatchObject({ callId: 'c-viewpath', path: 'from-view.ts', range: { first: 2, last: 2 } })
    expect(group.reads[1]).toMatchObject({ callId: 'c-blank', state: 'error', error: 'read failed' })
  })

  it('keeps read-kind calls without a file as lone cards', () => {
    const model = conversationTranscriptModel(projection([
      transcriptTool({ id: 'j1', callId: 'c-j1', seq: 1, updatedSeq: 1, name: 'job_output', arguments: '{"job_id":"5","wait":true}' }),
      transcriptTool({ id: 'j2', callId: 'c-j2', seq: 2, updatedSeq: 2, name: 'job_output', arguments: '{"job_id":"5"}', result: { content: [{ type: 'text', text: 'chunk\n[status: running]' }], text: 'chunk\n[status: running]', isError: false, endedAt: 9 } }),
    ]), jobSource())
    expect(model.entries).toMatchObject([
      { kind: 'transcript-tool', name: 'job_output', activity: 'jobs', detail: 'job_output', title: 'Read output from background job 5' },
      { kind: 'transcript-tool', name: 'job_output', result: { text: 'chunk\n[status: running]' } },
    ])
  })

  it('labels file reads without a path by their salient argument or tool name', () => {
    const model = conversationTranscriptModel(projection([
      transcriptTool({ id: 'u1', callId: 'c-u1', seq: 1, updatedSeq: 1, arguments: '{"uri":"mem://x"}' }),
      transcriptTool({ id: 'u2', callId: 'c-u2', seq: 2, updatedSeq: 2, arguments: `{\"payload\":\"${'x'.repeat(70)}\"}` }),
    ]), readSource())
    const group = model.entries[0] as unknown as { reads: Array<Record<string, unknown>> }
    expect(group.reads[0]).toMatchObject({ callId: 'c-u1', label: 'uri: mem://x' })
    expect(group.reads[1]).toMatchObject({ callId: 'c-u2', label: 'read' })
  })

  it('groups mixed grep and glob runs while reads keep their own family', () => {
    const matches: SearchMeta = {
      shape: 'matches',
      files: [
        { path: 'a.ts', matches: [{ lineNumber: 1, line: 'x' }, { lineNumber: 2, line: 'y' }, { lineNumber: 3, line: 'z' }, { lineNumber: 4, line: 'w' }] },
      ],
      truncated: true, total: 40,
    }
    const paths: SearchMeta = { shape: 'paths', paths: ['a.ts', 'b.ts'], truncated: false, total: 2 }
    const grep = (id: string, callId: string, seq: number, args: string, result: ConversationToolEntry['result']): ConversationToolEntry =>
      transcriptTool({ id, callId, seq, name: 'grep', arguments: args, result })
    const model = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r0', callId: 'c-r0', seq: 1, updatedSeq: 1, name: 'read', arguments: '{"file_path":"a.ts"}' }),
      grep('s1', 'c-s1', 2, '{"pattern":"export"}', searchResult(matches)),
      { kind: 'thinking', id: 't1', seq: 3, updatedSeq: 3, turn: 1, step: 1, text: 'narrow it', streaming: false },
      { ...grep('s2', 'c-s2', 4, '{"pattern":"*.ts"}', searchResult(paths)), step: 1 },
      { ...grep('s3', 'c-s3', 5, '{"pattern":"gone"}', searchResult(undefined, true)), step: 1 },
      { ...grep('s4', 'c-s4', 6, '{"pattern":"deep"}', undefined as never), step: 1 },
    ]), combinedSource())
    expect(model.entries.map(entry => entry.kind)).toEqual([
      'transcript-read-group',
      'transcript-search-group',
      'transcript-thinking',
      'transcript-search-group',
    ])
    const first = model.entries[1] as unknown as { searches: Array<Record<string, unknown>> }
    expect(first.searches[0]).toMatchObject({
      callId: 'c-s1', pattern: 'export', shape: 'matches', activity: 'search', detail: 'export',
      files: [{ path: 'a.ts', count: 4, previews: { length: 4 } }], truncated: true, total: 40, state: 'ok',
    })
    const search = model.entries[3] as unknown as { searches: Array<Record<string, unknown>> }
    expect(search.searches[0]).toMatchObject({ callId: 'c-s2', pattern: '*.ts', shape: 'paths', paths: ['a.ts', 'b.ts'], pathsTotal: 2, state: 'ok' })
    expect(search.searches[1]).toMatchObject({ callId: 'c-s3', pattern: 'gone', state: 'error', error: 'pattern rejected' })
    expect(search.searches[2]).toMatchObject({ callId: 'c-s4', pattern: 'deep', state: 'pending' })
    expect(Object.isFrozen(search)).toBe(true)

    // Degraded search facts: an empty pattern, a paths view without totals,
    // and a blank-text failure keep their arms honest.
    const degraded = conversationTranscriptModel(projection([
      grep('d1', 'c-d1', 1, '{"pattern":""}', searchResult(paths)),
      grep('d2', 'c-d2', 2, '{"pattern":"p"}', searchResult({ shape: 'paths', paths: ['a.ts'], truncated: false, total: 1 })),
      grep('d3', 'c-d3', 3, '{"pattern":"q"}', { content: [{ type: 'text', text: ' \n' }], text: ' \n', isError: true, endedAt: 1 }),
    ]), combinedSource())
    const degradedGroup = degraded.entries[0] as unknown as { searches: Array<Record<string, unknown>> }
    expect(degradedGroup.searches[0]!['pattern']).toBeUndefined()
    expect(degradedGroup.searches[1]).toMatchObject({ shape: 'paths', paths: ['a.ts'], pathsTotal: 1 })
    expect(degradedGroup.searches[2]).toMatchObject({ state: 'error', error: 'search failed' })

    // A read between two searches splits the families apart.
    const split = conversationTranscriptModel(projection([
      grep('s1', 'c-s1', 1, '{"pattern":"a"}', searchResult(paths)),
      transcriptTool({ id: 'r0', callId: 'c-r0', seq: 2, updatedSeq: 2, name: 'read', arguments: '{"file_path":"a.ts"}' }),
      grep('s2', 'c-s2', 3, '{"pattern":"b"}', searchResult(paths)),
    ]), combinedSource())
    expect(split.entries.map(entry => entry.kind)).toEqual(['transcript-search-group', 'transcript-read-group', 'transcript-search-group'])
  })

  it('groups consecutive terminal-card calls into one command group', () => {
    const model = conversationTranscriptModel(projection([
      bash('b1', 'c-b1', 1, 'pnpm test', commandResult('8 passed', { exitCode: 0 })),
      { kind: 'thinking', id: 't1', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'check git', streaming: false },
      { ...bash('b2', 'c-b2', 3, 'git status', commandResult('clean', { exitCode: 0 })), step: 1 },
      { ...bash('b3', 'c-b3', 4, 'pnpm build', commandResult('error TS2304\nboom', { exitCode: 1 }, true)), step: 1 },
      { ...bash('b4', 'c-b4', 5, 'pnpm lint', undefined), step: 1 },
      { ...bash('b5', 'c-b5', 6, 'pnpm vitest', commandResult(' FAIL  login\n   Tests  1 failed   \n', { exitCode: 1 })), step: 1 },
      { ...bash('b6', 'c-b6', 7, 'sleep 99', commandResult('', { signal: 'SIGTERM' })), step: 1 },
    ]), commandSource())
    expect(model.entries.map(entry => entry.kind)).toEqual(['transcript-tool', 'transcript-thinking', 'transcript-command-group'])
    expect(model.entries[0]).toMatchObject({ kind: 'transcript-tool', family: 'command', activity: 'commands', terminal: { command: 'pnpm test', output: '8 passed', exitCode: 0 } })
    const group = model.entries[2] as unknown as { kind: string; id: string; commands: Array<Record<string, unknown>> }
    expect(group).toMatchObject({ kind: 'transcript-command-group', id: 'command-group:b2', seq: 3, turn: 1, step: 1 })
    expect(group.commands).toHaveLength(5)
    expect(group.commands[0]).toMatchObject({ callId: 'c-b2', command: 'git status', state: 'ok', exitCode: 0, output: 'clean', activity: 'commands', detail: 'git status' })
    expect(group.commands[1]).toMatchObject({ callId: 'c-b3', command: 'pnpm build', state: 'error', exitCode: 1, error: 'error TS2304' })
    expect(group.commands[2]).toMatchObject({ callId: 'c-b4', command: 'pnpm lint', state: 'pending' })
    // A non-zero exit without a tool error is still a failed command; full output keeps its spacing.
    expect(group.commands[3]).toMatchObject({ callId: 'c-b5', state: 'error', exitCode: 1, error: 'exit 1 · Tests 1 failed', output: ' FAIL  login\n   Tests  1 failed   \n' })
    expect(group.commands[4]).toMatchObject({ callId: 'c-b6', state: 'error', signal: 'SIGTERM', error: 'signal SIGTERM' })
    expect(Object.isFrozen(group)).toBe(true)

    const long = conversationTranscriptModel(projection([
      bash('b1', 'c-b1', 1, 'cat big', commandResult('y'.repeat(200), { exitCode: 0 })),
      bash('b2', 'c-b2', 2, 'true', commandResult('\n  \n', { exitCode: 0 })),
    ]), commandSource())
    const longGroup = long.entries[0] as unknown as { commands: Array<Record<string, unknown>> }
    expect(longGroup.commands[0]!['output']).toBe('y'.repeat(200))
    expect(longGroup.commands[1]!['output']).toBeUndefined()
  })

  it('keeps a lone command a plain tool card and splits runs on families and turns', () => {
    const single = conversationTranscriptModel(projection([
      bash('b1', 'c-b1', 1, 'ls', commandResult('ok', { exitCode: 0 })),
    ]), commandSource())
    expect(single.entries).toHaveLength(1)
    expect(single.entries[0]).toMatchObject({ kind: 'transcript-tool', family: 'command' })

    const split = conversationTranscriptModel(projection([
      bash('b1', 'c-b1', 1, 'one', commandResult('x', {})),
      transcriptTool({ id: 'r1', callId: 'c-r1', seq: 2, updatedSeq: 2, name: 'read', arguments: '{"file_path":"a.ts"}' }),
      bash('b2', 'c-b2', 3, 'two', commandResult('x', {})),
      bash('b3', 'c-b3', 4, 'three', commandResult('x', {})),
    ]), combinedCommandSource())
    expect(split.entries.map(entry => entry.kind)).toEqual(['transcript-tool', 'transcript-read-group', 'transcript-command-group'])

    const crossTurn = conversationTranscriptModel(projection([
      bash('b1', 'c-b1', 1, 'one', commandResult('x', {})),
      { ...bash('b2', 'c-b2', 2, 'two', commandResult('x', {})), turn: 2 },
    ]), commandSource())
    expect(crossTurn.entries.map(entry => entry.kind)).toEqual(['transcript-tool', 'transcript-tool'])
  })

  it('derives terminal and web facts and passes turn times through the cutoff', () => {
    const terminalOnly = conversationTranscriptModel(projection([
      // Result-only terminal view: the command falls back to the argument, then the tool name.
      transcriptTool({ id: 'x1', callId: 'c-x1', seq: 1, updatedSeq: 1, name: 'shell', arguments: '{"command":"ls -la"}', result: { content: [{ type: 'text', text: 'out' }], text: 'out', isError: false, endedAt: 1 } }),
      transcriptTool({ id: 'x2', callId: 'c-x2', seq: 2, updatedSeq: 2, turn: 2, name: 'shell', arguments: '{}', result: { content: [{ type: 'text', text: 'out' }], text: 'out', isError: false, endedAt: 1 } }),
      transcriptTool({ id: 'x3', callId: 'c-x3', seq: 3, updatedSeq: 3, turn: 3, name: 'runner', arguments: '{"command":"make"}' }),
      transcriptTool({ id: 'w1', callId: 'c-w1', seq: 4, updatedSeq: 4, turn: 4, name: 'web_search', arguments: '{"queries":["q"]}', result: { content: [{ type: 'text', text: 'r' }], text: 'r', isError: false, endedAt: 1 } }),
    ]), {
      get(name: string) {
        if (name === 'shell') return { presentResult: () => ({ card: 'terminal', output: 'out', signal: 'SIGKILL' }) } as never
        if (name === 'runner') return { presentCall: () => ({ card: 'terminal', title: 'make', description: 'Build it' }) } as never
        if (name === 'web_search') return { presentCall: () => ({ card: 'generic', title: 'q', kind: 'search', rawInput: 'q' }), presentResult: () => ({ card: 'web', kind: 'search', sources: [{ url: 'https://a', title: 'A' }, { url: 'https://b' }], truncated: false }) } as never
        return undefined
      },
    } as Pick<ToolRuntime, 'get'>)
    expect(terminalOnly.entries).toMatchObject([
      { terminal: { command: 'ls -la', output: 'out', signal: 'SIGKILL' } },
      { terminal: { command: 'shell' } },
      { terminal: { command: 'make', description: 'Build it' }, title: 'make' },
      { kind: 'transcript-tool', family: 'web', activity: 'webSearch', detail: 'q', web: { kind: 'search', sources: [{ url: 'https://a', title: 'A' }, { url: 'https://b' }], truncated: false } },
    ])
    expect((terminalOnly.entries[3] as unknown as { web: { sources: object[] } }).web.sources[1]).not.toHaveProperty('title')

    const timed = conversationTranscriptModel({ ...projection([]), turns: [{ turn: 1, startedAt: 5, endedAt: 9, outcome: 'completed' }, { turn: 2, startedAt: 10 }] }, toolSource())
    expect(timed.turns).toEqual([{ turn: 1, startedAt: 5, endedAt: 9, outcome: 'completed' }, { turn: 2, startedAt: 10 }])
    expect(conversationTranscriptModel(projection([]), toolSource()).turns).toEqual([])
  })

  it('maps lone tool cards to their presenter family', () => {
    const model = conversationTranscriptModel(projection([
      transcriptTool({ id: 'd1', callId: 'c-d1', seq: 1, updatedSeq: 1, name: 'edit', result: { content: [{ type: 'text', text: 'done' }], text: 'done', isError: false, endedAt: 1 } }),
      transcriptTool({ id: 'w1', callId: 'c-w1', seq: 2, updatedSeq: 2, name: 'fetch', result: { content: [{ type: 'text', text: 'html' }], text: 'html', isError: false, endedAt: 1 } }),
      transcriptTool({ id: 'g1', callId: 'c-g1', seq: 3, updatedSeq: 3, name: 'misc', result: { content: [{ type: 'text', text: 'ok' }], text: 'ok', isError: false, endedAt: 1 } }),
    ]), {
      get(name: string) {
        if (name === 'edit') return { presentResult: () => ({ card: 'diff', diffs: [{ path: 'a.ts', oldText: 'a', newText: 'b' }] }) } as never
        if (name === 'fetch') return { presentResult: () => ({ card: 'web', kind: 'fetch', url: 'https://x', statusCode: 200, truncated: false }) } as never
        return undefined
      },
    } as Pick<ToolRuntime, 'get'>)
    expect(model.entries.map(entry => entry.kind)).toEqual(['transcript-tool', 'transcript-tool', 'transcript-tool'])
    expect(model.entries.map(entry => (entry as { family: string }).family)).toEqual(['edit', 'web', 'other'])
  })

  it('falls back through result title, command argument, and tool name for command labels', () => {
    // A result-only terminal card: the call view never exists, so the
    // label chain is result title → args.command → tool name.
    const resultOnly = {
      get(name: string) {
        if (name !== 'bash') return undefined
        return {
          presentResult: (_args: unknown, result: { readonly meta?: unknown }) => {
            const meta = result.meta as { readonly title?: string; readonly output?: string; readonly signal?: string } | undefined
            return {
              card: 'terminal',
              ...(meta?.title === undefined ? {} : { title: meta.title }),
              ...(meta?.output === undefined ? {} : { output: meta.output }),
              ...(meta?.signal === undefined ? {} : { signal: meta.signal }),
            }
          },
        } as never
      },
    } as Pick<ToolRuntime, 'get'>
    const titled = commandResult('out', {})
    const model = conversationTranscriptModel(projection([
      bash('b1', 'c1', 1, 'ignored', { ...titled!, meta: { output: 'out', title: 'titled run' } }),
      bash('b2', 'c2', 2, 'ls -la', commandResult('out', {})),
      { ...bash('b3', 'c3', 3, 'x', commandResult('out', { signal: 'SIGTERM' })), arguments: '{}' },
      bash('b4', 'c4', 4, 'nope', commandResult('  \n', {}, true)),
      // A terminal result without its own output: the raw result text
      // becomes the preview source.
      bash('b5', 'c5', 5, 'raw', { ...commandResult('text body', {})!, meta: {} }),
    ]), resultOnly)
    const group = model.entries[0] as unknown as { commands: Array<Record<string, unknown>> }
    expect(model.entries).toHaveLength(1)
    expect(group.commands).toEqual([
      expect.objectContaining({ command: 'titled run' }),
      expect.objectContaining({ command: 'ls -la' }),
      expect.objectContaining({ command: 'bash', signal: 'SIGTERM' }),
      expect.objectContaining({ command: 'nope', state: 'error', error: 'command failed' }),
      expect.objectContaining({ command: 'raw', output: 'text body' }),
    ])
  })
})

/** A presenter vocabulary that declares commands: terminal call and result cards. */
function commandSource(): ToolPresentationSource {
  return {
    get(name: string) {
      if (name !== 'bash') return undefined
      return {
        presentCall: (args: unknown) => ({
          card: 'terminal',
          title: String((args as { command?: string }).command ?? 'bash'),
        }),
        presentResult: (_args: unknown, result: { readonly isError: boolean; readonly meta?: unknown }) => {
          const meta = result.meta as { readonly output?: string; readonly exitCode?: number; readonly signal?: string } | undefined
          return {
            card: 'terminal',
            ...(meta?.output === undefined ? {} : { output: meta.output }),
            ...(meta?.exitCode === undefined ? {} : { exitCode: meta.exitCode }),
            ...(meta?.signal === undefined ? {} : { signal: meta.signal }),
          }
        },
      } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

/** A registry resolving commands and reads for mixed-family fixtures. */
function combinedCommandSource(): ToolPresentationSource {
  const command = commandSource()
  const read = readSource()
  return {
    get(name: string) {
      return command.get(name) ?? read.get(name)
    },
  } as Pick<ToolRuntime, 'get'>
}

function bash(id: string, callId: string, seq: number, command: string, result: ConversationToolEntry['result'] | undefined): ConversationToolEntry {
  return transcriptTool({
    id, callId, seq, name: 'bash',
    arguments: JSON.stringify({ command }),
    ...(result === undefined ? {} : { result }),
  })
}

function commandResult(output: string, meta: { readonly exitCode?: number; readonly signal?: string; readonly output?: string }, isError = false): ConversationToolEntry['result'] {
  return {
    content: [{ type: 'text', text: output }],
    text: output,
    isError,
    endedAt: 180,
    meta: { output, ...meta },
  }
}

/** A registry whose edit and write calls present a diff card on the call, the result, or both. */
function diffSource(views: { readonly call?: unknown, readonly result?: unknown }): ToolPresentationSource {
  return {
    get(name: string) {
      if (name !== 'edit' && name !== 'write') return undefined
      return {
        presentCall: () => views.call,
        presentResult: () => views.result,
      } as never
    },
  } as Pick<ToolRuntime, 'get'>
}

function fileTool(name: 'edit' | 'write', overrides: Partial<ConversationToolEntry> = {}): ConversationToolEntry {
  return transcriptTool({
    id: `${name}-1`, callId: `c-${name}`, name, arguments: '{}',
    result: { content: [{ type: 'text', text: 'done' }], text: 'done', isError: false, endedAt: 200 },
    ...overrides,
  })
}

const lines = (prefix: string, count: number): string => Array.from({ length: count }, (_, index) => `${prefix}${String(index + 1)}`).join('\n')

describe('how a command call maps its input', () => {
  it('preserves the complete multi-line command, full output, and argument description/workdir fallbacks', () => {
    const script = ['echo first', '', '   ', `echo ${'z'.repeat(200)}`, ...Array.from({ length: 50 }, (_, index) => `step ${String(index)}`)].join('\n')
    const bigOut = lines('out ', 200)
    const model = conversationTranscriptModel(projection([
      { ...bash('b1', 'c-b1', 1, script, commandResult(bigOut, { exitCode: 0 })), arguments: JSON.stringify({ command: script, description: 'Run script', workdir: 'packages/ui' }) },
      bash('b2', 'c-b2', 2, 'true', commandResult('ok', { exitCode: 0 })),
    ]), commandSource())
    const group = model.entries[0] as unknown as { commands: { command: string, description?: string, cwd?: string, output?: string }[] }
    expect(group.commands[0]!.command).toBe(script)
    expect(group.commands[0]!.description).toBe('Run script')
    expect(group.commands[0]!.cwd).toBe('packages/ui')
    expect(group.commands[0]!.output).toBe(bigOut)
    expect(group.commands[1]!.command).toBe('true')
    expect(group.commands[1]).not.toHaveProperty('description')
    // Lone terminal calls also fall back to argument description and workdir when the presenter omits them.
    const lone = conversationTranscriptModel(projection([
      { ...bash('b3', 'c-b3', 3, 'ls', commandResult('a', { exitCode: 0 })), arguments: JSON.stringify({ command: 'ls', description: 'List files', workdir: 'src' }) },
    ]), commandSource()).entries[0] as unknown as { terminal: { description?: string, cwd?: string } }
    expect(lone.terminal).toMatchObject({ description: 'List files', cwd: 'src' })
  })
})

describe('how an edit or a write maps its change', () => {
  const diff = (oldText: string | null, newText: string, path = 'src/a.ts') => ({ path, oldText, newText })
  const changeOf = (source: ToolPresentationSource, entry: ConversationToolEntry) => (conversationTranscriptModel(projection([entry]), source).entries[0] as unknown as { change?: Record<string, unknown> }).change

  it('trims an edit to one unchanged line around its change and counts what changed', () => {
    const change = changeOf(diffSource({ result: { card: 'diff', diffs: [diff('a\nb\nc\nd\ne', 'a\nb\nX\nd\ne')] } }), fileTool('edit'))
    expect(change).toEqual({ path: 'src/a.ts', added: 1, removed: 1, hunks: [{ before: 'b\nc\nd', after: 'b\nX\nd' }], hiddenLines: 0 })
  })

  it('takes the diffs of the call when the result presents none, and treats a missing old text as empty', () => {
    const change = changeOf(diffSource({ call: { card: 'diff', title: 'Edit', diffs: [diff(null, 'one\ntwo')] } }), fileTool('edit'))
    expect(change).toEqual({ path: 'src/a.ts', added: 2, removed: 0, hunks: [{ before: '', after: 'one\ntwo' }], hiddenLines: 0 })
  })

  it('preserves a long hunk whole with zero hidden lines', () => {
    const change = changeOf(diffSource({ result: { card: 'diff', diffs: [diff(lines('o', 70), lines('n', 70))] } }), fileTool('edit'))
    expect(change).toMatchObject({ added: 70, removed: 70, hiddenLines: 0 })
    expect((change!['hunks'] as { before: string, after: string }[])[0]!.before.split('\n')).toHaveLength(70)
  })

  it('draws no change for a call that still runs, one that failed, or a view without diffs', () => {
    const present = diffSource({ result: { card: 'diff', diffs: [diff('a', 'b')] } })
    expect(changeOf(present, { ...fileTool('edit'), result: undefined })).toBeUndefined()
    expect(changeOf(present, fileTool('edit', { result: { content: [{ type: 'text', text: 'no match' }], text: 'no match', isError: true, endedAt: 200 } }))).toBeUndefined()
    expect(changeOf(diffSource({ result: { card: 'diff', diffs: [] } }), fileTool('edit'))).toBeUndefined()
    // A write whose views carry no diff card has no change either.
    expect(changeOf(diffSource({ result: { card: 'generic', title: 'Wrote' } }), fileTool('write'))).toBeUndefined()
  })

  it('maps a created file to its size and lines, trimming the closing newline off the line count', () => {
    const created = fileTool('write', { result: { content: [], text: 'done', isError: false, endedAt: 200, meta: { operation: 'create' } } })
    const change = changeOf(diffSource({ call: { card: 'diff', title: 'Write', diffs: [diff(null, 'l1\nl2\n')] }, result: { card: 'diff', diffs: [diff(null, 'l1\nl2\n')] } }), created)
    expect(change).toEqual({ path: 'src/a.ts', added: 2, removed: 0, hunks: [], hiddenLines: 0, write: { bytes: 6, lines: 2, head: ['l1', 'l2'], created: true } })
  })

  it('preserves all lines of a long created file without capping at forty lines', () => {
    const change = changeOf(diffSource({ result: { card: 'diff', diffs: [diff(null, lines('row ', 55))] } }), fileTool('write'))
    expect(change).toMatchObject({ added: 55, write: { lines: 55 } })
    expect((change!['write'] as { head: string[] }).head).toHaveLength(55)
  })

  it('retains diff hunks on a write overwrite and reads full content from arguments before diff fallback', () => {
    const update = fileTool('write', {
      arguments: JSON.stringify({ file_path: 'src/a.ts', content: 'line 1\nfresh\nline 3\n' }),
      result: { content: [], text: 'done', isError: false, endedAt: 200, meta: { operation: 'update' } },
    })
    const change = changeOf(diffSource({ call: { card: 'diff', title: 'Write', diffs: [] }, result: { card: 'diff', diffs: [diff('old', 'fresh')] } }), update)
    expect(change).toEqual({
      path: 'src/a.ts',
      added: 1,
      removed: 1,
      hunks: [{ before: 'old', after: 'fresh' }],
      hiddenLines: 0,
      write: { bytes: 20, lines: 3, head: ['line 1', 'fresh', 'line 3'], created: false },
    })
    const overwrite = changeOf(diffSource({ result: { card: 'diff', diffs: [diff('old line', 'new line')] } }), fileTool('write'))
    expect(overwrite).toMatchObject({
      added: 1,
      removed: 1,
      hunks: [{ before: 'old line', after: 'new line' }],
      write: { bytes: 8, lines: 1, head: ['new line'], created: false },
    })
  })

  it('trims shared context by line and leaves an unfinished change alone at its tail', () => {
    expect(trimContext('', '')).toEqual({ before: '', after: '' })
    // A pure addition keeps one line of context before it.
    expect(trimContext('a\nb\nc', 'a\nb\nc\nd')).toEqual({ before: 'c', after: 'c\nd' })
    expect(trimContext('x\ny\nz', 'x\ny\nz', true)).toEqual({ before: 'z', after: 'z' })
    // While the change is written its end is unknown: the tail is not compared.
    expect(trimContext('a\nb\nc\nd', 'a\nB\nc\nd', false)).toEqual({ before: 'a\nb\nc\nd', after: 'a\nB\nc\nd' })
  })
})

describe('how the other entry kinds map', () => {
  it('maps a compaction with every fact it carries, and leaves absent ones out', () => {
    const base = { kind: 'compaction' as const, turn: 1, trigger: 'auto' as const, startedAt: 10 }
    const model = conversationTranscriptModel(projection([
      { ...base, id: 'c1', seq: 1, updatedSeq: 1, state: 'ok', endedAt: 30, summaryAt: 20, compactionId: 'cmp-1', shadowedCount: 12, shadowedTokens: 3400, summary: 'the summary', detail: 'Compacted', error: 'unused' },
      { ...base, id: 'c2', seq: 2, updatedSeq: 2, state: 'running', trigger: 'manual' },
    ]), toolSource())
    expect(model.entries[0]).toEqual({
      kind: 'transcript-compaction', id: 'c1', seq: 1, updatedSeq: 1, turn: 1, state: 'ok', trigger: 'auto', startedAt: 10, endedAt: 30, summaryAt: 20,
      compactionId: 'cmp-1', shadowedCount: 12, shadowedTokens: 3400, summary: 'the summary', detail: 'Compacted', error: 'unused',
    })
    expect(model.entries[1]).toEqual({ kind: 'transcript-compaction', id: 'c2', seq: 2, updatedSeq: 2, turn: 1, state: 'running', trigger: 'manual', startedAt: 10 })
  })
})

/** A projection over the exact entry objects given: identity survives, as it does in the registry's wire view. */
function identityProjection(entries: ConversationProjection['entries']): ConversationProjection {
  return { entries, streaming: false, settledSteps: [], turns: [] }
}

describe('incremental conversion', () => {
  const userEntry: ConversationProjection['entries'][number] = {
    kind: 'user', id: 'user-1', seq: 1, updatedSeq: 1, turn: 1, text: 'hello', attachments: [],
  }

  it('returns the same non-tool entry objects across conversions of unchanged entries', () => {
    const caches = createTranscriptModelCaches()
    const entries = [
      userEntry,
      transcriptTool({ id: 'tool-1', seq: 2, callId: 'call-1' }),
      { kind: 'assistant' as const, id: 'assistant-1', seq: 3, updatedSeq: 3, turn: 1, step: 0, text: 'first', streaming: false },
    ]
    const first = conversationTranscriptModel(identityProjection(entries), toolSource(), 0, undefined, caches)
    const second = conversationTranscriptModel(identityProjection(entries), toolSource(), 0, undefined, caches)
    expect(second.entries).toHaveLength(first.entries.length)
    for (let index = 0; index < first.entries.length; index += 1) expect(second.entries[index]).toBe(first.entries[index])

    const changedEntries = entries.map(entry => entry.id === 'assistant-1' ? { ...entry, text: 'second' } : entry)
    const third = conversationTranscriptModel(identityProjection(changedEntries), toolSource(), 0, undefined, caches)
    expect(third.entries[0]).toBe(first.entries[0])
    expect(third.entries[1]).toBe(first.entries[1])
    expect(third.entries[2]).not.toBe(first.entries[2])
    expect(third.entries[2]).toMatchObject({ text: 'second' })
  })

  it('reuses a group model for an unchanged run and rebuilds it when a member changes', () => {
    const caches = createTranscriptModelCaches()
    const counters = createWorkCounters()
    const reads = [
      transcriptTool({ id: 'read-1', seq: 2, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' }),
      transcriptTool({ id: 'read-2', seq: 3, callId: 'call-2', name: 'read', arguments: '{"path":"b.txt"}' }),
    ]
    const first = conversationTranscriptModel(identityProjection([userEntry, ...reads]), readSource(), 0, undefined, caches, counters)
    expect(counters.entriesMapped).toBe(3)
    expect(counters.toolModelsBuilt).toBe(1)
    const group = first.entries[1]!

    Object.assign(counters, createWorkCounters())
    const second = conversationTranscriptModel(identityProjection([userEntry, ...reads]), readSource(), 0, undefined, caches, counters)
    expect(second.entries[0]).toBe(first.entries[0])
    expect(second.entries[1]).toBe(group)
    expect(counters.entriesMapped).toBe(0)
    expect(counters.toolModelsBuilt).toBe(0)

    Object.assign(counters, createWorkCounters())
    const changed = { ...reads[1]!, updatedSeq: 9 }
    const third = conversationTranscriptModel(identityProjection([userEntry, reads[0]!, changed]), readSource(), 0, undefined, caches, counters)
    expect(third.entries[0]).toBe(first.entries[0])
    expect(third.entries[1]).not.toBe(group)
    expect(counters.entriesMapped).toBe(1)
    expect(counters.toolModelsBuilt).toBe(1)
  })

  it('rebuilds only a changed tool model', () => {
    const caches = createTranscriptModelCaches()
    const counters = createWorkCounters()
    const presentCall = vi.fn(() => undefined)
    const tools = { get: () => ({ presentCall }) } as unknown as ToolPresentationSource
    const firstTool = transcriptTool({ id: 'tool-1', seq: 2, callId: 'call-1', name: 'read', arguments: '{"path":"a.txt"}' })
    const secondTool = transcriptTool({ id: 'tool-2', seq: 3, callId: 'call-2', name: 'bash', arguments: '{"command":"ls"}' })
    const first = conversationTranscriptModel(identityProjection([userEntry, firstTool, secondTool]), tools, 0, undefined, caches, counters)
    expect(counters.entriesMapped).toBe(3)
    expect(counters.toolModelsBuilt).toBe(2)

    Object.assign(counters, createWorkCounters())
    const changedSecond = { ...secondTool, arguments: '{"command":"pwd"}' }
    const second = conversationTranscriptModel(identityProjection([userEntry, firstTool, changedSecond]), tools, 0, undefined, caches, counters)
    expect(second.entries[0]).toBe(first.entries[0])
    expect(second.entries[1]).toBe(first.entries[1])
    expect(second.entries[2]).not.toBe(first.entries[2])
    expect(counters.entriesMapped).toBe(1)
    expect(counters.toolModelsBuilt).toBe(1)
    expect(presentCall).toHaveBeenCalledTimes(3)
  })

})

describe('group render revisions and absent turns', () => {
  it('stamps read, search, and command groups with the source revision', () => {
    const reads = conversationTranscriptModel(projection([
      transcriptTool({ id: 'r1', callId: 'c1', seq: 1, updatedSeq: 1 }),
      transcriptTool({ id: 'r2', callId: 'c2', seq: 2, updatedSeq: 3 }),
    ]), readSource(), 0, 'tools:7')
    expect(reads.entries[0]).toMatchObject({ kind: 'transcript-read-group', renderRevision: 'tools:7:3' })
    const searches = conversationTranscriptModel(projection([
      transcriptTool({ id: 's1', callId: 'cs1', seq: 1, updatedSeq: 1, name: 'grep', arguments: '{"pattern":"a"}' }),
      transcriptTool({ id: 's2', callId: 'cs2', seq: 2, updatedSeq: 2, name: 'grep', arguments: '{"pattern":"b"}' }),
    ]), combinedSource(), 0, 'tools:8')
    expect(searches.entries[0]).toMatchObject({ kind: 'transcript-search-group', renderRevision: 'tools:8:2' })
    const commands = conversationTranscriptModel(projection([
      bash('b1', 'cb1', 1, 'one', commandResult('x', { exitCode: 0 })),
      bash('b2', 'cb2', 2, 'two', commandResult('y', { exitCode: 0 })),
    ]), commandSource(), 0, 'tools:9')
    expect(commands.entries[0]).toMatchObject({ kind: 'transcript-command-group', renderRevision: 'tools:9:4' })
  })

  it('maps a projection without a turn list to an empty one', () => {
    const bare = { entries: [], streaming: false, settledSteps: [] } as unknown as ConversationProjection
    expect(conversationTranscriptModel(bare, readSource()).turns).toEqual([])
  })

  it('copies durable messageId onto finalized assistant entries and omits it when absent', () => {
    const mapped = conversationTranscriptModel(projection([
      { kind: 'assistant', id: 'a1', seq: 1, updatedSeq: 1, turn: 1, step: 0, text: 'hi', streaming: false, messageId: 'msg-1' },
      { kind: 'assistant', id: 'a2', seq: 2, updatedSeq: 2, turn: 2, step: 0, text: 'draft', streaming: true },
    ]), readSource())
    expect(mapped.entries[0]).toMatchObject({ kind: 'transcript-assistant', messageId: 'msg-1' })
    expect(mapped.entries[1]).not.toHaveProperty('messageId')
  })
})

describe('file & search full retention, str_replace_editor, and read metadata', () => {
  const emptyTools: ToolPresentationSource = { get: () => undefined } as Pick<ToolRuntime, 'get'>

  it('retains lang, pure offset, truncatedByBytes, uncapped read lines, full errors, and rich image metadata', () => {
    const readPresenter: ToolPresentationSource = {
      get: (name: string) => name !== 'read' && name !== 'read_image' ? undefined : ({
        presentCall: (args: Record<string, unknown>) => ({ card: 'generic', kind: 'read', title: 'Read', locations: [{ path: String(args['file_path'] ?? '') }] }),
        presentResult: (_args: unknown, outcome: { meta?: Record<string, unknown> }) => outcome.meta === undefined ? undefined : ({ card: 'read', ...outcome.meta }),
      }) as never,
    } as Pick<ToolRuntime, 'get'>
    const manyLines = Array.from({ length: 65 }, (_, index) => ({ number: 101 + index, text: `line ${String(101 + index)}` }))
    const longError = 'Error: failed to read file\ndetail line 1\ndetail line 2\n' + 'x'.repeat(160)
    const model = conversationTranscriptModel(projection([
      transcriptTool({
        id: 'r-offset', callId: 'c1', seq: 1, updatedSeq: 1, name: 'read',
        arguments: JSON.stringify({ file_path: 'src/big.ts', offset: 101 }),
        result: {
          content: [{ type: 'text', text: '(Output capped. Showing lines 101-165.)' }],
          text: '(Output capped. Showing lines 101-165.)',
          isError: false,
          endedAt: 50,
          meta: { path: 'src/big.ts', offset: 101, lines: manyLines, totalLines: 500, lang: 'ts' },
        },
      }),
      transcriptTool({
        id: 'r-limit-cap', callId: 'c2', seq: 2, updatedSeq: 2, name: 'read',
        arguments: JSON.stringify({ file_path: 'src/cap.py', offset: 1, limit: 100 }),
        result: {
          content: [{ type: 'text', text: 'ok' }], text: 'ok', isError: false, endedAt: 60,
          meta: { path: 'src/cap.py', offset: 1, lines: [{ number: 1, text: 'a' }], totalLines: 200, lang: 'py' },
        },
      }),
      transcriptTool({
        id: 'r-err', callId: 'c3', seq: 3, updatedSeq: 3, name: 'read',
        arguments: JSON.stringify({ file_path: 'src/missing.ts' }),
        result: { content: [{ type: 'text', text: longError }], text: longError, isError: true, endedAt: 70 },
      }),
      transcriptTool({
        id: 'r-img', callId: 'c4', seq: 4, updatedSeq: 4, name: 'read_image',
        arguments: JSON.stringify({ file_path: 'shot.png' }),
        result: {
          content: [{
            type: 'image',
            attachment: { attachmentId: 'att-img', mediaType: 'image/png', width: 800, height: 600, bytes: 4096, name: 'shot.png', originalDimensions: { width: 1600, height: 1200 } },
          }],
          text: '[image]', isError: false, endedAt: 80,
          meta: { path: 'shot.png', offset: 1, lines: [], totalLines: 0 },
        },
      }),
    ]), readPresenter)
    const reads = (model.entries[0] as unknown as { reads: Array<Record<string, unknown>> }).reads
    expect(reads[0]).toMatchObject({
      path: 'src/big.ts', requestedRange: { first: 101 }, lang: 'ts', truncatedByBytes: true,
      previewLines: { length: 65 },
    })
    expect(reads[1]).toMatchObject({ lang: 'py', truncatedByBytes: true, requestedRange: { first: 1, last: 100 } })
    expect(reads[2]).toMatchObject({ state: 'error', error: longError.trim() })
    expect(reads[3]).toMatchObject({
      image: { attachmentId: 'att-img', mediaType: 'image/png', width: 800, height: 600, bytes: 4096, name: 'shot.png', originalDimensions: { width: 1600, height: 1200 } },
    })
  })

  it('retains uncapped glob paths (>40) and full multi-line search errors', () => {
    const paths60 = Array.from({ length: 60 }, (_, index) => `src/file-${String(index)}.ts`)
    const searchPresenter: ToolPresentationSource = {
      get: (name: string) => name !== 'glob' && name !== 'grep' ? undefined : ({
        presentCall: () => ({ card: 'generic', kind: 'search', title: name }),
        presentResult: (_args: unknown, outcome: { meta?: Record<string, unknown> }) => outcome.meta === undefined ? undefined : ({ card: 'search', ...outcome.meta }),
      }) as never,
    } as Pick<ToolRuntime, 'get'>
    const longSearchErr = 'regex error: unmatched parenthesis\n  at offset 4\n' + 'y'.repeat(140)
    const model = conversationTranscriptModel(projection([
      transcriptTool({
        id: 'g1', callId: 'cg1', seq: 1, updatedSeq: 1, name: 'glob', arguments: '{"pattern":"**/*.ts"}',
        result: { content: [], text: '', isError: false, endedAt: 10, meta: { shape: 'paths', paths: paths60, truncated: false, total: 60 } },
      }),
      transcriptTool({
        id: 'g2', callId: 'cg2', seq: 2, updatedSeq: 2, name: 'grep', arguments: '{"pattern":"("}',
        result: { content: [{ type: 'text', text: longSearchErr }], text: longSearchErr, isError: true, endedAt: 20 },
      }),
    ]), searchPresenter)
    const searches = (model.entries[0] as unknown as { searches: Array<Record<string, unknown>> }).searches
    expect(searches[0]!['paths']).toHaveLength(60)
    expect(searches[1]!['error']).toBe(longSearchErr.trim())
  })

  it('routes str_replace_editor view (file and directory), create, str_replace, insert, and edit replace_all', () => {
    const fileViewText = "Here's the content of src/a.ts with line numbers (which has a total of 20 lines) with view_range=[10, 12]:\n    10  const a = 1\n    11  const b = 2\n    12  const c = 3\n"
    const dirViewText = "Here're the files and directories up to 2 levels deep in src, excluding hidden items:\nd\tsrc\nf\tsrc/a.ts\n"
    const emptyDirText = "Here're the files and directories up to 2 levels deep in empty:\n\n"
    const model = conversationTranscriptModel(projection([
      transcriptTool({
        id: 'e-vf', callId: 'cv1', seq: 1, updatedSeq: 1, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'view', path: 'src/a.ts', view_range: [10, 12] }),
        result: { content: [{ type: 'text', text: fileViewText }], text: fileViewText, isError: false, endedAt: 10 },
      }),
      transcriptTool({
        id: 'e-vo', callId: 'cv2', seq: 2, updatedSeq: 2, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'view', path: 'src/a.ts', view_range: [10, -1] }),
        result: { content: [{ type: 'text', text: 'raw fallback text' }], text: 'raw fallback text', isError: false, endedAt: 15 },
      }),
      transcriptTool({
        id: 'e-vd', callId: 'cv3', seq: 3, updatedSeq: 3, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'view', path: 'src' }),
        result: { content: [{ type: 'text', text: dirViewText }], text: dirViewText, isError: false, endedAt: 20 },
      }),
      transcriptTool({
        id: 'e-ve', callId: 'cv4', seq: 4, updatedSeq: 4, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'view', path: 'empty' }),
        result: { content: [{ type: 'text', text: emptyDirText }], text: emptyDirText, isError: false, endedAt: 22 },
      }),
      transcriptTool({
        id: 'e-vw', callId: 'cv5', seq: 5, updatedSeq: 5, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'view', path: 'blank' }),
        result: { content: [{ type: 'text', text: '   ' }], text: '   ', isError: false, endedAt: 24 },
      }),
      transcriptTool({
        id: 'e-cr', callId: 'cc1', seq: 6, updatedSeq: 6, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'create', path: 'src/new.ts', file_text: 'export const x = 1\n' }),
        result: { content: [{ type: 'text', text: 'created' }], text: 'created', isError: false, endedAt: 30 },
      }),
      transcriptTool({
        id: 'e-sr', callId: 'cs1', seq: 7, updatedSeq: 7, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'str_replace', path: 'src/a.ts', old_str: 'const a = 1', new_str: 'const a = 2' }),
        result: { content: [{ type: 'text', text: 'edited' }], text: 'edited', isError: false, endedAt: 40 },
      }),
      transcriptTool({
        id: 'e-sr-del', callId: 'cs2', seq: 8, updatedSeq: 8, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'str_replace', path: 'src/a.ts', old_str: 'drop' }),
        result: { content: [{ type: 'text', text: 'edited' }], text: 'edited', isError: false, endedAt: 42 },
      }),
      transcriptTool({
        id: 'e-ins', callId: 'ci1', seq: 9, updatedSeq: 9, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'insert', path: 'src/a.ts', insert_line: 5, new_str: 'added1\nadded2' }),
        result: { content: [{ type: 'text', text: 'inserted' }], text: 'inserted', isError: false, endedAt: 50 },
      }),
      transcriptTool({
        id: 'e-ins-bad', callId: 'ci2', seq: 10, updatedSeq: 10, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'insert', path: 'src/a.ts' }),
        result: { content: [{ type: 'text', text: 'inserted' }], text: 'inserted', isError: false, endedAt: 52 },
      }),
      transcriptTool({
        id: 'e-bad-cmd', callId: 'cb1', seq: 11, updatedSeq: 11, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'unknown' }),
        result: { content: [{ type: 'text', text: 'ok' }], text: 'ok', isError: false, endedAt: 54 },
      }),
      transcriptTool({
        id: 'e-bad-cmd-path', callId: 'cb2', seq: 12, updatedSeq: 12, name: 'str_replace_editor',
        arguments: JSON.stringify({ command: 'unknown', path: 'src/a.ts' }),
        result: { content: [{ type: 'text', text: 'ok' }], text: 'ok', isError: false, endedAt: 55 },
      }),
    ]), emptyTools)
    const readGroup = model.entries[0] as unknown as { kind: string, reads: Array<Record<string, unknown>> }
    expect(readGroup.kind).toBe('transcript-read-group')
    expect(readGroup.reads[0]).toMatchObject({
      activity: 'read',
      path: 'src/a.ts', requestedRange: { first: 10, last: 12 }, range: { first: 10, last: 12 }, totalLines: 20,
      previewLines: [{ number: 10, text: 'const a = 1' }, { number: 11, text: 'const b = 2' }, { number: 12, text: 'const c = 3' }],
    })
    expect(readGroup.reads[1]).toMatchObject({ requestedRange: { first: 10 }, rawText: 'raw fallback text' })
    expect(readGroup.reads[2]).toMatchObject({ path: 'src', rawText: 'd\tsrc\nf\tsrc/a.ts' })
    expect(readGroup.reads[3]).not.toHaveProperty('rawText')
    expect(readGroup.reads[4]).not.toHaveProperty('rawText')
    expect(model.entries[1]).toMatchObject({
      kind: 'transcript-tool', family: 'edit', activity: 'write',
      change: { path: 'src/new.ts', added: 1, removed: 0, hunks: [], write: { created: true, lines: 1, head: ['export const x = 1'] } },
    })
    expect(model.entries[2]).toMatchObject({
      kind: 'transcript-tool', family: 'edit', activity: 'edit',
      change: { path: 'src/a.ts', added: 1, removed: 1, hunks: [{ before: 'const a = 1', after: 'const a = 2' }] },
    })
    expect(model.entries[3]).toMatchObject({
      change: { path: 'src/a.ts', added: 0, removed: 1, hunks: [{ before: 'drop', after: '' }] },
    })
    expect(model.entries[4]).toMatchObject({
      kind: 'transcript-tool', family: 'edit', activity: 'edit',
      change: { path: 'src/a.ts', added: 2, removed: 0, hunks: [{ before: '', after: 'added1\nadded2', header: 'after line 5' }] },
    })
    expect(model.entries[5]).not.toHaveProperty('change')
    expect(model.entries[6]).not.toHaveProperty('change')
    expect(model.entries[7]).not.toHaveProperty('change')
    // `edit` with `replace_all: true` records `replaceAll: true`.
    const editReplaceAll = conversationTranscriptModel(projection([
      fileTool('edit', { arguments: JSON.stringify({ file_path: 'src/a.ts', old_string: 'x', new_string: 'y', replace_all: true }) }),
    ]), diffSource({ result: { card: 'diff', diffs: [{ path: 'src/a.ts', oldText: 'x', newText: 'y' }] } }))
    expect(editReplaceAll.entries[0]).toMatchObject({ change: { replaceAll: true } })
    // Generic edit presenter classifies into the edit family too.
    const genericEditSource: ToolPresentationSource = {
      get: () => ({ presentCall: () => ({ card: 'generic', kind: 'edit', title: 'insert', locations: [{ path: 'a.ts', line: 2 }] }) }) as never,
    } as Pick<ToolRuntime, 'get'>
    const genericEdit = conversationTranscriptModel(projection([
      transcriptTool({ id: 'ge', callId: 'cge', seq: 1, updatedSeq: 1, name: 'custom_edit', arguments: '{}' }),
    ]), genericEditSource)
    expect(genericEdit.entries[0]).toMatchObject({ family: 'edit', activity: 'edit' })
  })
})
