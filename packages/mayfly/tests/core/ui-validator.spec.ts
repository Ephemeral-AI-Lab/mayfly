/** Canonical UI validator quotas, narrowing, and hostile-input containment. */
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import type { MayflyListNode, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { ui as uiLib } from '@ephemeral-ai/mayfly-ui'
import { ui } from '../../../ui/src/index.ts'
import {
  MAYFLY_UI_MAX_CHUNKS,
  MAYFLY_UI_MAX_COLLECTION,
  MAYFLY_UI_MAX_DEPTH,
  MAYFLY_UI_MAX_ID,
  MAYFLY_UI_MAX_LABEL,
  MAYFLY_UI_MAX_NODES,
  MAYFLY_UI_MAX_ITEM_BODY_NODES,
  admittedListExpanded,
  admittedListIndex,
  admittedListItem,
  createAdmissionCache,
  deferredUiNodeMayHaveControls,
  materializeDeferredUiNode,
  validateMayflyEditorShellNode,
  validateMayflyStatusNode,
  validateMayflyUiNode,
} from '../../src/core/ui-validator.ts'
import { createWorkCounters, type MayflyWorkCounters } from '../../src/core/ui-work-counters.ts'
import type { MayflyAdmissionCache } from '../../src/core/ui-validator.ts'

function accepted(value: unknown, counters?: MayflyWorkCounters, cache?: MayflyAdmissionCache): unknown {
  const result = validateMayflyUiNode(value, counters, cache)
  expect(result).toMatchObject({ ok: true })
  if (!result.ok) throw new Error(result.message)
  return result.value
}

describe('validateMayflyUiNode', () => {
  it('rejects tab children outside UI content and keeps page identity through admission', () => {
    const node = ui.stack.column([
      ui.tabs({ id: 'views', activeId: 'one', items: [{ id: 'one', label: 'One' }] }),
      ui.child(ui.text('page'), { tab: { controlId: 'views', itemId: 'one' } }),
    ])
    expect(accepted(node)).toEqual(node)
  })
  it.each([
    [null, 'object'],
    [[], 'object'],
    [new Date(0), 'plain object'],
    [{ kind: 'text' }, 'required'],
    [{ kind: 'text', content: 1 }, 'string'],
    [{ kind: 'rich-text', spans: [{ text: 'x', styles: ['strong', 'strong'] }] }, 'styles contains duplicates'],
    [{ kind: 'actions', id: 'x', items: 'bad' }, 'array'],
    [{ kind: 'actions', id: 'x', items: [{ id: 'a', label: 'A', disabled: 'yes' }] }, 'boolean'],
    [{ kind: 'actions', id: 'x', items: [{ id: 'a', label: 'A', hidden: 'yes' }] }, 'boolean'],
    [{ kind: 'tabs', id: 'x', activeId: 'a', items: [{ id: 'a', label: 'A', count: -1 }] }, 'finite integer'],
    [{ kind: 'text', content: 'x', tone: 'neon' }, 'invalid'],
    [{ kind: 'text', content: 'x', overflow: 'clip' }, 'overflow is invalid'],
    [{ kind: 'rich-text', spans: [], overflow: 1 }, 'overflow is invalid'],
  ])('contains malformed primitive/schema input %j', (value, message) => {
    expect(validateMayflyUiNode(value)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining(message) })
  })

  it('turns a line break in a fields row into one space instead of rejecting the node', () => {
    const admitted = validateMayflyUiNode(ui.sections([{ body: ui.fields([
      { label: 'a\nb', value: [{ text: 'line one\nline two' }, { text: 'x \n\n y' }] },
      { label: 'plain', value: [{ text: 'kept' }] },
    ]) }]))
    expect(admitted.ok).toBe(true)
    if (!admitted.ok) return
    const [section] = (admitted.value as unknown as { sections: { body: { rows: { label: string, value: { text: string }[] }[] } }[] }).sections
    expect(section!.body.rows.map(row => [row.label, row.value.map(piece => piece.text)])).toEqual([['a b', ['line one line two', 'x y']], ['plain', ['kept']]])
  })

  it('canonicalizes every public node kind and drops unknown fields', () => {
    const all = ui.stack.column([
      ui.text('text', { tone: 'accent', overflow: 'truncate' }),
      ui.fields([{ label: 'field', value: [{ text: 'value', styles: ['strong'] }] }]),
      ui.code('const x = 1', { language: 'ts' }),
      ui.diff('before', 'after'),
      ui.sections([{ title: 'section', body: ui.text('body'), collapsed: false }]),
      ui.richText([{ text: 'rich', tone: 'success' }], { overflow: 'wrap' }),
      ui.surface({ title: 'title', subtitle: 'subtitle', badges: [{ text: 'badge' }], chrome: 'surface', padding: 1, child: ui.text('child'), footer: ui.text('footer') }),
      ui.scroll(ui.text('scroll'), { follow: 'start', scrollbar: true }),
      ui.tabs({ id: 'tabs', activeId: 'one', items: [{ id: 'one', label: 'One', count: 2 }, { id: 'two', label: 'Two', disabled: true }] }),
      ui.list({ role: 'choose', id: 'list', mode: 'multiple', selectedIds: ['one'], filter: 'o', items: [{ id: 'one', label: 'One', detail: 'detail', detailSpans: [{ text: '\x1b[31mcurrent', tone: 'accent', styles: ['strong'] }], badge: 'badge', group: 'g' }], empty: ui.empty({ title: 'none' }) }),
      ui.form({ id: 'form', fields: [
        { kind: 'input', id: 'input', label: 'Input', value: 'v', placeholder: 'p', error: 'e' },
        { kind: 'textarea', id: 'area', label: 'Area', value: 'v' },
        { kind: 'secret', id: 'secret', label: 'Secret', value: 'v', disabled: true },
        { kind: 'select', id: 'select', label: 'Select', value: null, options: [{ id: 'o', label: 'O' }] },
        { kind: 'toggle', id: 'toggle', label: 'Toggle', value: true },
      ], submitActionId: 'submit', cancelActionId: 'form-cancel' }),
      ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go', intent: 'primary', busy: false, hidden: false, confirm: 'sure?', key: 'q' }] }),
      ui.loader({ message: 'loading', variant: 'gap', elapsedMs: 10, cancelActionId: 'loader-cancel' }),
      ui.empty({ title: 'empty', description: 'description', actions: ui.actions({ id: 'empty-actions', items: [] }) }),
      ui.progress({ label: 'progress', value: 15, max: 10 }),
      ui.spacer({ size: 2 }),
      ui.divider({ label: 'divider' }),
      ui.markdown('# Document'),
      ui.diagram('graph LR; A --> B'),
      ui.chart({ chart: 'line', title: 'Latency', xLabel: 'minute', yLabel: 'ms', height: 8, series: [
        { id: 'api', label: 'API', tone: 'accent', points: [{ x: 0, y: 4 }, { x: 1, y: null }] },
      ] }),
      ui.chart({ chart: 'bar', layout: 'stacked', categories: ['Mon', 'Tue'], yLabel: 'jobs', height: 6, series: [
        { id: 'ok', tone: 'success', values: [4, 5] },
        { id: 'failed', tone: 'danger', values: [1, null] },
      ] }),
      ui.chart({ chart: 'sparkline', values: [1, null, 3], label: 'Load', tone: 'warning' }),
      ui.chart({ chart: 'heatmap', title: 'CI', columns: ['Linux', 'macOS'], rows: ['Node 22'], values: [['pass', 'fail']], levels: [
        { value: 'pass', label: 'Passed', tone: 'success' },
        { value: 'fail', label: 'Failed', tone: 'danger' },
      ] }),
    ], { gap: 1, align: 'center' })
    const handwritten = { ...all, ignored: 'metadata' }
    const result = accepted(handwritten) as typeof all & { ignored?: string }
    const expected = structuredClone(all)
    ;((expected.children[9]!.node as unknown as { items: { detailSpans?: { text: string }[] }[] }).items[0]!.detailSpans![0]!).text = 'current'
    ;(expected.children[14]!.node as { value: number }).value = 10
    expect(result).toEqual(expected)
    expect(result.ignored).toBeUndefined()
    expect((result.children[14]!.node as { value: number }).value).toBe(10)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.children)).toBe(true)
    expect((result.children[9]!.node as { items: readonly { detailSpans?: readonly { text: string }[] }[] }).items[0]!.detailSpans).toEqual([{ text: 'current', tone: 'accent', styles: ['strong'] }])
    expect(Object.isFrozen((result.children[9]!.node as { items: readonly { detailSpans?: readonly unknown[] }[] }).items[0]!.detailSpans)).toBe(true)
  })

  it.each([
    [{ kind: 'diagram', diagram: 'html', source: 'x' }, 'diagram'],
    [{ kind: 'chart', chart: 'line', series: [{ id: 'a', points: [{ x: 0, y: Number.NaN }] }] }, 'finite number'],
    [{ kind: 'chart', chart: 'line', series: [{ id: 'a', points: [] }, { id: 'a', points: [] }] }, 'duplicate ids'],
    [{ kind: 'chart', chart: 'bar', categories: ['A'], series: [{ id: 'a', values: [] }] }, 'match categories'],
    [{ kind: 'chart', chart: 'bar', layout: 'normalized', categories: ['A'], series: [{ id: 'a', values: [-1] }] }, 'non-negative'],
    [{ kind: 'chart', chart: 'bar', layout: 'normalized', categories: ['A'], series: [{ id: 'a', values: [0] }] }, 'positive'],
    [{ kind: 'chart', chart: 'bar', layout: 'grouped', orientation: 'horizontal', categories: ['A'], series: [{ id: 'a', values: [1] }] }, 'normalized layout'],
    [{ kind: 'chart', chart: 'bar', orientation: 'horizontal', categories: ['A'], series: [{ id: 'a', values: [1] }] }, 'normalized layout'],
    [{ kind: 'chart', chart: 'bar', orientation: 'diagonal', categories: ['A'], series: [{ id: 'a', values: [1] }] }, 'invalid'],
    [{ kind: 'chart', chart: 'bar', categories: ['A'], series: [{ id: 'a', values: [1], empty: 'yes' }] }, 'boolean'],
    [{ kind: 'chart', chart: 'heatmap', columns: ['A'], rows: ['R'], values: [[1, 2]], levels: [{ value: 1, label: 'one' }] }, 'dimensions'],
    [{ kind: 'chart', chart: 'heatmap', columns: ['A'], rows: ['R'], values: [[2]], levels: [{ value: 1, label: 'one' }] }, 'without a level'],
    [{ kind: 'chart', chart: 'heatmap', columns: [], rows: [], values: [], levels: [{ value: null, label: 'bad' }] }, 'string or finite number'],
    [{ kind: 'chart', chart: 'heatmap', columns: [], rows: [], values: [], levels: [{ value: Number.NaN, label: 'bad' }] }, 'string or finite number'],
    [{ kind: 'chart', chart: 'heatmap', columns: [], rows: [], values: [], levels: [{ value: 1, label: 'one' }, { value: 1, label: 'again' }] }, 'duplicate values'],
  ])('rejects malformed document/chart input %j', (value, message) => {
    expect(validateMayflyUiNode(value)).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it('enforces aggregate chart cells and admits null normalized/heatmap cells', () => {
    expect(validateMayflyUiNode({
      kind: 'chart',
      chart: 'line',
      series: Array.from({ length: 21 }, (_, series) => ({
        id: `s${String(series)}`,
        points: Array.from({ length: 200 }, (_, x) => ({ x, y: x })),
      })),
    })).toMatchObject({ ok: false, code: 'MAYFLY_LIMIT_EXCEEDED', message: expect.stringContaining('4000 cells') })

    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'bar', layout: 'normalized', categories: ['A'],
      series: [{ id: 'missing', values: [null] }, { id: 'present', values: [1] }],
    })).toMatchObject({ ok: true })
    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'bar', layout: 'normalized', orientation: 'horizontal', categories: ['A'],
      series: [{ id: 'missing', values: [null] }, { id: 'present', values: [1] }],
    })).toMatchObject({ ok: true })
    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'bar', layout: 'normalized', orientation: 'horizontal', categories: ['A'],
      series: [{ id: 'used', values: [1] }, { id: 'free', values: [9], empty: true }],
    })).toMatchObject({ ok: true })
    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'bar', layout: 'grouped', orientation: 'vertical', categories: ['A'],
      series: [{ id: 'a', values: [1] }],
    })).toMatchObject({ ok: true })
    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'bar', categories: ['A'], series: [{ id: 'default-layout', values: [1] }],
    })).toMatchObject({ ok: true })
    expect(validateMayflyUiNode({
      kind: 'chart', chart: 'heatmap', columns: ['A'], rows: ['R'], values: [[null]], levels: [],
    })).toMatchObject({ ok: true })
  })

  it('keeps rich documents and charts out of narrowed status and editor trees', () => {
    expect(validateMayflyStatusNode(ui.markdown('x'))).toMatchObject({ ok: false })
    expect(validateMayflyEditorShellNode({ kind: 'stack', direction: 'column', children: [
      { node: ui.diagram('graph TD') },
      { node: { kind: 'prompt', id: 'prompt' } },
    ] })).toMatchObject({ ok: false })
  })

  it('admits ordinary records and dense arrays from another VM realm', () => {
    const foreign = runInNewContext(`({
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'text', content: 'foreign' } },
        { node: { kind: 'fields', rows: [{ label: 'state', value: [{ text: 'ok' }] }] } },
      ],
    })`) as unknown
    const result = validateMayflyUiNode(foreign)
    expect(result).toMatchObject({ ok: true })
    if (!result.ok) return
    expect(result.value).toEqual({
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'text', content: 'foreign' } },
        { node: { kind: 'fields', rows: [{ label: 'state', value: [{ text: 'ok' }] }] } },
      ],
    })
    expect(Object.getPrototypeOf(result.value)).toBe(Object.prototype)
    expect(Object.isFrozen(result.value)).toBe(true)
  })

  it('strips ESC and C1 CSI/OSC/DCS/SOS/PM/APC sequences while preserving LF and Tab', () => {
    const source = 'a\t\nb\x1b[31mred\x1b[0m\x1b]0;title\x07x\x1b]8;;url\x1b\\y\x1bPesc-dcs\x1b\\\x1bXesc-sos\x1b\\\x1b^esc-pm\x1b\\\x1b_esc-apc\x07z\x9d0;c1-osc\x9c\x90c1-dcs\x9c\x98c1-sos\x9c\x9ec1-pm\x9c\x9fc1-apc\x9cq\x00\x85\x9b31mC1'
    const result = accepted({ kind: 'text', content: source }) as { content: string }
    expect(result.content).toBe('a\t\nbredxyzqC1')
  })

  it('accepts exact budgets and rejects depth, node, and collection overflow', () => {
    let depth: unknown = ui.text('leaf')
    for (let index = 0; index < MAYFLY_UI_MAX_DEPTH; index += 1) depth = ui.surface({ child: depth as never })
    expect(validateMayflyUiNode(depth).ok).toBe(true)
    depth = ui.surface({ child: depth as never })
    expect(validateMayflyUiNode(depth)).toMatchObject({ ok: false, code: 'MAYFLY_LIMIT_EXCEEDED' })

    const groups = Array.from({ length: 2 }, (_, group) => ui.stack.column(Array.from({ length: 128 }, (_, index) => ui.text(`${String(group)}-${String(index)}`))))
    expect(validateMayflyUiNode(ui.stack.column(groups))).toMatchObject({ ok: false, code: 'MAYFLY_LIMIT_EXCEEDED', message: expect.stringContaining(String(MAYFLY_UI_MAX_NODES)) })
    expect(validateMayflyUiNode({ kind: 'fields', rows: Array.from({ length: MAYFLY_UI_MAX_COLLECTION + 1 }, () => ({ label: 'x', value: [] })) })).toMatchObject({ ok: false, code: 'MAYFLY_LIMIT_EXCEEDED' })
  })

  it('admits content text at any size, clips one-row labels, and rejects oversized ids', () => {
    // Content is bounded by the viewport at paint time, not by admission.
    expect(validateMayflyUiNode(ui.text('x'.repeat(2_000_000))).ok).toBe(true)

    const clipped = accepted(ui.list({ role: 'browse', id: 'l', selectedIds: [], items: [{ id: 'a', label: `pre${'l'.repeat(MAYFLY_UI_MAX_LABEL)}post` }] })) as MayflyListNode
    expect(clipped.items[0]!.label).toBe(`pre${'l'.repeat(MAYFLY_UI_MAX_LABEL - 4)}…`)
    // The clip never splits a surrogate pair.
    const paired = accepted(ui.list({ role: 'browse', id: 'l', selectedIds: [], items: [{ id: 'a', label: `${'l'.repeat(MAYFLY_UI_MAX_LABEL - 2)}😀tail` }] })) as MayflyListNode
    expect(paired.items[0]!.label).toBe(`${'l'.repeat(MAYFLY_UI_MAX_LABEL - 2)}…`)

    expect(validateMayflyUiNode(ui.list({ role: 'browse', id: 'l', selectedIds: [], items: [{ id: 'i'.repeat(MAYFLY_UI_MAX_ID), label: 'x' }] })).ok).toBe(true)
    expect(validateMayflyUiNode(ui.list({ role: 'browse', id: 'l', selectedIds: [], items: [{ id: 'i'.repeat(MAYFLY_UI_MAX_ID + 1), label: 'x' }] }))).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
  })

  it('admits chunked content fields of every kind and joins their text only at the wire boundary', () => {
    const chunks = [ui.chunk('a\nb'), ui.chunk('c')]
    const admitted = accepted(ui.stack.column([
      ui.text(chunks),
      ui.code(chunks, { language: 'ts' }),
      ui.markdown(chunks),
      ui.diagram(chunks),
    ])) as MayflyUiNode
    const nodes = admitted.kind === 'stack' ? admitted.children.map(child => child.node) : []
    // Every content kind keeps the wire shape: the field is the chunk list, joined only when a consumer asks.
    for (const node of nodes) {
      const field = (node as { code?: unknown, content?: unknown, source?: unknown }).code
        ?? (node as { content?: unknown }).content ?? (node as { source?: unknown }).source
      expect(field).toHaveLength(2)
      expect((field as readonly { text: string }[]).map(chunk => chunk.text).join('')).toBe('a\nbc')
    }
    // The field carries no whole-text budget: the joined size passes at any length.
    const huge = [ui.chunk('x'.repeat(100_000)), ui.chunk('y'.repeat(100_000))]
    expect(validateMayflyUiNode(ui.code(huge)).ok).toBe(true)
    // Chunk texts sanitize like any content text — a sequence split across pieces can never survive.
    const dirty = accepted(ui.code([ui.chunk('a\x1b[31mb'), ui.chunk('c\x07d')])) as { code: readonly { text: string }[] }
    expect(dirty.code.map(chunk => chunk.text).join('')).not.toContain('\x1b')
    expect(dirty.code.map(chunk => chunk.text).join('')).not.toContain('\x07')
  })

  it('bounds a chunked field by chunk count and contains hostile chunk input', () => {
    const kinds = (field: unknown): unknown[] => [
      { kind: 'text', content: field }, { kind: 'code', code: field },
      { kind: 'markdown', source: field }, { kind: 'diagram', diagram: 'mermaid', source: field },
    ]
    for (const node of kinds(Array.from({ length: MAYFLY_UI_MAX_CHUNKS + 1 }, () => ui.chunk('x'))))
      expect(validateMayflyUiNode(node)).toMatchObject({ ok: false, code: 'MAYFLY_LIMIT_EXCEEDED', message: expect.stringContaining(String(MAYFLY_UI_MAX_CHUNKS)) })
    // The collection quota does not apply to chunks — the field has its own.
    expect(validateMayflyUiNode(ui.code(Array.from({ length: MAYFLY_UI_MAX_COLLECTION + 1 }, (_, index) => ui.chunk(`c${String(index)}`)))).ok).toBe(true)

    for (const node of [
      { kind: 'text', content: 7 },
      { kind: 'code', code: [7] },
      { kind: 'code', code: ['text'] },
      { kind: 'code', code: [{ text: 7 }] },
      { kind: 'code', code: Object.setPrototypeOf([{ text: 'x' }], class extends Array {}.prototype) },
      { kind: 'code', code: Object.assign([ui.chunk('a')], { 3: ui.chunk('b') }) },
      { kind: 'code', code: Object.defineProperty([ui.chunk('a')], '0', { get: () => ui.chunk('b'), enumerable: true }) },
    ]) expect(validateMayflyUiNode(node)).toMatchObject({ ok: false, code: expect.stringMatching(/MAYFLY_(INVALID_CONTRIBUTION|LIMIT_EXCEEDED)/) })
    // An unknown chunk field is not an error — only the canonical `text` is kept.
    expect(accepted({ kind: 'code', code: [{ text: 'x', extra: 'dropped' }] })).toEqual({ kind: 'code', code: [{ text: 'x' }] })
  })

  it('replays a settled chunk from the admission memo and validates only appended pieces', () => {
    const cache = createAdmissionCache()
    const counters = createWorkCounters()
    // Chunks must be snapshots of the same builders module the validator checks `isWireSnapshot` against.
    const first = uiLib.chunk('a\n')
    const second = uiLib.chunk('b')
    const one = accepted(uiLib.code([first], { language: 'ts' }), counters, cache) as { code: readonly { text: string }[] }
    const validated = counters.nodesValidated
    expect(validated).toBeGreaterThan(0)
    // The republish shares the settled piece: the memo returns it untouched and only the new chunk validates.
    const two = accepted(uiLib.code([first, second], { language: 'ts' }), counters, cache) as { code: readonly { text: string }[] }
    expect(two.code[0]).toBe(one.code[0])
    // One node + one new chunk; the settled piece replays from the memo without a count.
    expect(counters.nodesValidated - validated).toBe(2)
    // A fresh cache validates both pieces again — the memo is scoped to the surface's admission.
    const other = accepted(uiLib.code([first, second], { language: 'ts' }), counters, createAdmissionCache()) as { code: readonly { text: string }[] }
    expect(other.code[0]).not.toBe(one.code[0])
    // Untrusted chunk objects are cloned, never memo-keyed: equal shape, no shared identity.
    const untrusted = { code: [{ text: 'x' }] }
    const a = accepted({ kind: 'code', ...untrusted }, counters, cache) as { code: readonly { text: string }[] }
    const b = accepted({ kind: 'code', ...untrusted }, counters, cache) as { code: readonly { text: string }[] }
    expect(a.code[0]).not.toBe(b.code[0])
  })

  it('admits large lists lazily and isolates an invalid item when it is reached', () => {
    const items: unknown[] = Array.from({ length: 500 }, (_, index) => ({ id: String(index), label: `Item ${String(index)}` }))
    items[499] = Object.defineProperty({ id: 'bad' }, 'label', { get: () => 'unsafe', enumerable: true })
    const result = validateMayflyUiNode({ role: 'choose', kind: 'list', id: 'large', selectedIds: [], items })
    expect(result).toMatchObject({ ok: true, value: { role: 'choose', kind: 'list', items: { length: 500 } } })
    if (!result.ok || result.value.kind !== 'list') return
    expect(result.value.items[0]).toMatchObject({ id: '0', label: 'Item 0' })
    expect(result.value.items[0]).toBe(result.value.items[0])
    expect(result.value.items[499]).toMatchObject({ disabled: true, label: expect.stringContaining('must be data') })
    expect(0 in result.value.items).toBe(true)
    expect(999 in result.value.items).toBe(false)
    expect(Symbol.iterator in result.value.items).toBe(true)
    expect(typeof result.value.items[Symbol.iterator]).toBe('function')
    expect(admittedListItem(result.value.items, -1)).toBeUndefined()
    expect(admittedListItem(result.value.items, Number.NaN)).toBeUndefined()
    expect(admittedListItem(result.value.items, 500)).toBeUndefined()
  })

  it('bounds lazy list caches while preserving indexed array behavior', () => {
    const items = Array.from({ length: 600 }, (_, index) => ({ id: String(index), label: `Item ${String(index)}` }))
    items[550] = { label: 'Missing id' } as never
    items[599] = { id: '598', label: 'Duplicate' }
    const result = validateMayflyUiNode({ role: 'choose', kind: 'list', id: 'cached', selectedIds: [], items })
    expect(result.ok).toBe(true)
    if (!result.ok || result.value.kind !== 'list') return
    expect(admittedListIndex(result.value.items, '10')).toBe(10)
    expect(admittedListIndex(result.value.items, '10')).toBe(10)
    expect(admittedListIndex(result.value.items, 'missing')).toBe(-1)
    expect(result.value.items.map(item => item.id)).toHaveLength(600)
    expect(result.value.items[599]).toMatchObject({ disabled: true, label: expect.stringContaining('duplicate ids') })
    expect(result.value.items[0]).toMatchObject({ id: '0' })
  })

  it('admits each list item and select option under its own quota', () => {
    const row = (index: number) => ({
      id: `session-${String(index)}`,
      label: `Session title ${String(index)}`,
      detail: 'd'.repeat(80),
      searchText: 's'.repeat(80),
    })
    const items = Array.from({ length: 120 }, (_, index) => row(index))
    expect(validateMayflyUiNode(ui.list({ role: 'choose', id: 'sessions', selectedIds: [], items })).ok).toBe(true)
    const options = Array.from({ length: 120 }, (_, index) => row(index))
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [{ kind: 'select', id: 's', label: 'S', value: null, options }] }).ok).toBe(true)
  })

  it('contains sparse, accessor, throwing, and subclassed large list inputs', () => {
    const sparse = Array.from({ length: 201 }, (_, index) => ({ id: String(index), label: 'ok' }))
    delete sparse[200]
    const sparseResult = accepted({ role: 'choose', kind: 'list', id: 'sparse', selectedIds: [], items: sparse }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'list' }>
    expect(sparseResult.items[200]).toMatchObject({ disabled: true, label: expect.stringContaining('dense array') })
    expect(admittedListIndex(sparseResult.items, 'missing')).toBe(-1)

    const accessor = Array.from({ length: 201 }, (_, index) => ({ id: String(index), label: 'ok' }))
    Object.defineProperty(accessor, '200', { get: () => ({ id: 'bad', label: 'bad' }) })
    const accessorResult = accepted({ role: 'choose', kind: 'list', id: 'accessor', selectedIds: [], items: accessor }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'list' }>
    expect(accessorResult.items[200]).toMatchObject({ disabled: true, label: expect.stringContaining('must be data') })

    const throwing = new Proxy(Array.from({ length: 201 }, (_, index) => ({ id: String(index), label: 'ok' })), {
      getOwnPropertyDescriptor(target, property) {
        if (property === '200') throw new Error('descriptor failed')
        return Reflect.getOwnPropertyDescriptor(target, property)
      },
    })
    const throwingResult = accepted({ role: 'choose', kind: 'list', id: 'throwing', selectedIds: [], items: throwing }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'list' }>
    expect(throwingResult.items[200]).toMatchObject({ disabled: true, label: expect.stringContaining('is invalid') })

    class ListSubclass extends Array<unknown> {}
    const subclass = new ListSubclass(...Array.from({ length: 201 }, (_, index) => ({ id: String(index), label: 'ok' })))
    expect(validateMayflyUiNode({ role: 'choose', kind: 'list', id: 'subclass', selectedIds: [], items: subclass })).toMatchObject({ ok: false, message: expect.stringContaining('plain array') })
    expect(validateMayflyUiNode({ role: 'choose', kind: 'list', id: 'object', selectedIds: [], items: {} })).toMatchObject({ ok: false, message: expect.stringContaining('array') })
  })

  it('materializes responsive placeholders once and safely contains unexpected failures', () => {
    expect(materializeDeferredUiNode(ui.text('plain'))).toBeUndefined()
    expect(deferredUiNodeMayHaveControls(ui.text('plain'))).toBe(false)
    const valid = accepted({
      kind: 'stack', direction: 'column',
      children: [{ node: { kind: 'text', content: 'lazy' }, when: { minWidth: 80 } }],
    }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    expect(deferredUiNodeMayHaveControls(valid.children[0]!.node)).toBe(false)
    const first = materializeDeferredUiNode(valid.children[0]!.node)
    expect(first).toMatchObject({ ok: true, value: { kind: 'text', content: 'lazy' } })
    expect(materializeDeferredUiNode(valid.children[0]!.node)).toBe(first)

    const hostile = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('hostile') } })
    const contained = accepted({
      kind: 'stack', direction: 'column',
      children: [{ node: hostile, when: { minWidth: 80 } }],
    }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    expect(deferredUiNodeMayHaveControls(contained.children[0]!.node)).toBe(true)
    expect(materializeDeferredUiNode(contained.children[0]!.node)).toEqual({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: 'Mayfly UI validation failed safely',
    })
  })

  it('classifies deferred control potential without reading hidden values', () => {
    const deferred = (source: unknown): import('@ephemeral-ai/mayfly-ui').MayflyUiNode => {
      const result = accepted({
        kind: 'stack', direction: 'column',
        children: [{ node: source, when: { minWidth: 80 } }],
      }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
      return result.children[0]!.node
    }
    const kindAccessor = Object.defineProperty({}, 'kind', { get: () => 'text', enumerable: true })
    expect(deferredUiNodeMayHaveControls(deferred(ui.actions({ id: 'actions', items: [] })))).toBe(true)
    expect(deferredUiNodeMayHaveControls(deferred(null))).toBe(true)
    expect(deferredUiNodeMayHaveControls(deferred({}))).toBe(true)
    expect(deferredUiNodeMayHaveControls(deferred(kindAccessor))).toBe(true)
    expect(deferredUiNodeMayHaveControls(deferred({ kind: 1 }))).toBe(true)
  })

  it('shares tree quotas and control identities across deferred branches', () => {
    const controls = accepted({
      kind: 'stack', direction: 'column',
      children: [
        { node: ui.actions({ id: 'root', items: [{ id: 'shared', label: 'Root' }] }) },
        {
          node: ui.actions({ id: 'conflict', items: [
            { id: 'temporary', label: 'Temporary' },
            { id: 'shared', label: 'Conflict' },
          ] }),
          when: { minWidth: 80 },
        },
        {
          node: ui.actions({ id: 'recovery', items: [{ id: 'temporary', label: 'Recovered' }] }),
          when: { minWidth: 100 },
        },
      ],
    }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    expect(materializeDeferredUiNode(controls.children[1]!.node)).toMatchObject({
      ok: false,
      message: expect.stringContaining('duplicated'),
    })
    expect(materializeDeferredUiNode(controls.children[2]!.node)).toMatchObject({ ok: true })

    const quota = accepted({
      kind: 'stack', direction: 'column',
      children: [0, 1].map(group => ({
        node: ui.stack.column(Array.from({ length: 128 }, (_, index) => ui.text(`${String(group)}-${String(index)}`))),
        when: { minWidth: 80 + group },
      })),
    }) as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    expect(materializeDeferredUiNode(quota.children[0]!.node)).toMatchObject({ ok: true })
    expect(materializeDeferredUiNode(quota.children[1]!.node)).toMatchObject({
      ok: false,
      code: 'MAYFLY_LIMIT_EXCEEDED',
      message: expect.stringContaining(String(MAYFLY_UI_MAX_NODES)),
    })
  })

  it.each([
    [{}, 'kind'],
    [{ kind: 'custom' }, 'unknown'],
    [{ kind: 'progress', value: Number.NaN, max: 1 }, 'finite integer'],
    [{ kind: 'progress', value: 0, max: Number.POSITIVE_INFINITY }, 'finite integer'],
    [{ kind: 'progress', value: -1, max: 1 }, 'finite integer'],
    [{ kind: 'progress', value: Number.MAX_SAFE_INTEGER + 1, max: Number.MAX_SAFE_INTEGER + 1 }, 'safe range'],
    [{ kind: 'spacer', size: 3 }, 'invalid'],
    [{ kind: 'tabs', id: 'x', activeId: 'missing', items: [] }, 'activeId'],
    [{ role: 'choose', kind: 'list', id: 'x', selectedIds: [], items: [{ id: 'a', label: 'A', detailSpans: [{ text: 'x', tone: 'neon' }] }] }, 'invalid'],
    [{ kind: 'form', id: 'x', fields: [{ kind: 'toggle', id: 'a', label: 'A', value: true }, { kind: 'toggle', id: 'a', label: 'B', value: false }] }, 'duplicate'],
    [{ kind: 'stack', direction: 'row', children: [{ node: { kind: 'text', content: 'x' }, minSize: 2, maxSize: 1 }] }, 'inverted'],
  ])('returns a stable invalid-contribution result for %j', (value, message) => {
    expect(validateMayflyUiNode(value)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining(message) })
  })

  it('rejects cycles and nested scrolls', () => {
    const cyclic: { kind: 'surface', child?: unknown } = { kind: 'surface' }
    cyclic.child = cyclic
    expect(validateMayflyUiNode(cyclic)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining('cycle') })
    expect(validateMayflyUiNode(ui.scroll(ui.surface({ child: ui.scroll(ui.text('nested')) })))).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining('nested scroll') })
  })

  it('rejects ambiguous control ids and invalid selection cardinality', () => {
    const duplicate = ui.stack.column([
      ui.tabs({ id: 'same', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
      ui.actions({ id: 'actions', items: [{ id: 'same', label: 'Same' }] }),
    ])
    expect(validateMayflyUiNode(duplicate)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining('duplicated') })
    expect(validateMayflyUiNode(ui.actions({ id: 'actions', items: [{ id: '', label: 'Empty' }] }))).toMatchObject({ ok: false, message: expect.stringContaining('empty') })
    expect(validateMayflyUiNode(ui.list({ role: 'choose', id: 'list', selectedIds: ['a', 'a'], items: [{ id: 'a', label: 'A' }] }))).toMatchObject({ ok: false, message: expect.stringContaining('duplicate') })
    expect(validateMayflyUiNode(ui.list({ role: 'choose', id: 'list', selectedIds: ['a', 'b'], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }))).toMatchObject({ ok: false, message: expect.stringContaining('single mode') })
    expect(validateMayflyUiNode(ui.list({ role: 'choose', id: '', selectedIds: [], items: [] }))).toMatchObject({ ok: false, message: expect.stringContaining('empty') })
    expect(validateMayflyUiNode(ui.stack.column([
      ui.tabs({ id: 'same', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
      ui.tabs({ id: 'same', activeId: 'b', items: [{ id: 'b', label: 'B' }] }),
    ]))).toMatchObject({ ok: false, message: expect.stringContaining('duplicated') })
  })

  it('removes renderer-reserved focus and cursor markers from public text', () => {
    const marker = '\x1b_pi:c\x07'
    const result = accepted(ui.text(`before\uf8ff${marker}after`)) as { content: string }
    expect(result.content).toBe('beforeafter')
  })

  it('validates viewport ranges and explicit flex sizing', () => {
    const valid = { kind: 'stack', direction: 'row', gap: 0, align: 'end', children: [{ node: { kind: 'text', content: 'x' }, basis: 'auto', grow: 1, shrink: 0, minSize: 1, maxSize: 10, when: { minWidth: 10, maxWidth: 20, minHeight: 2, maxHeight: 5 } }] }
    expect(validateMayflyUiNode(valid).ok).toBe(true)
    expect(validateMayflyUiNode({ ...valid, children: [{ ...valid.children[0], when: { minWidth: 20, maxWidth: 10 } }] })).toMatchObject({ ok: false, message: expect.stringContaining('width range') })
    expect(validateMayflyUiNode({ ...valid, children: [{ ...valid.children[0], when: { minHeight: 5, maxHeight: 2 } }] })).toMatchObject({ ok: false, message: expect.stringContaining('height range') })
    expect(validateMayflyUiNode({ ...valid, children: [{ node: ui.text('x'), basis: 3 }] }).ok).toBe(true)
  })

  it('admits well-formed accelerators and rejects malformed, reserved, and duplicate ones', () => {
    const actions = (...keys: string[]) => ui.actions({ id: 'actions', items: keys.map((key, index) => ({ id: `a${String(index)}`, label: `A${String(index)}`, key })) })
    expect(accepted(actions('ctrl+r', 'alt+Enter', 'f5', 'Delete', 'q', 'shift+q', 'meta+alt+x'))).toMatchObject({ kind: 'actions' })
    for (const key of ['', 'ctrl+', 'hyper+x', 'pageUpp', 'ctrl+ctrl+x', ' ', 'ctrl+\x01']) {
      expect(validateMayflyUiNode(actions(key))).toMatchObject({ ok: false, message: expect.stringContaining('is not a key id') })
    }
    for (const key of ['enter', 'Tab', 'shift+tab', '[', ']', 'z', 'ctrl+c', 'pageUp', 'space', 'escape']) {
      expect(validateMayflyUiNode(actions(key))).toMatchObject({ ok: false, message: expect.stringContaining('reserved for shared navigation') })
    }
    expect(validateMayflyUiNode(actions('ctrl+r', 'Ctrl+R'))).toMatchObject({ ok: false, message: expect.stringContaining('already bound on this page') })
    const tabs = ui.tabs({ id: 'pages', activeId: 'one', items: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] })
    expect(accepted(ui.stack.column([
      tabs,
      ui.child(ui.actions({ id: 'first', items: [{ id: 'refresh-one', label: 'Refresh', key: 'ctrl+r' }] }), { tab: { controlId: 'pages', itemId: 'one' } }),
      ui.child(ui.actions({ id: 'second', items: [{ id: 'refresh-two', label: 'Refresh', key: 'ctrl+r' }] }), { tab: { controlId: 'pages', itemId: 'two' } }),
    ]))).toMatchObject({ kind: 'stack' })
  })

  it('rejects printable accelerators once a filterable list could swallow them', () => {
    const list = (filterable: boolean) => ui.list({ id: 'rows', role: 'browse', selectedIds: [], filterable, items: [{ id: 'a', label: 'A' }] })
    const stop = ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', key: 'q' }] })
    expect(accepted(ui.stack.column([list(false), stop]))).toMatchObject({ kind: 'stack' })
    expect(validateMayflyUiNode(ui.stack.column([list(true), stop]))).toMatchObject({ ok: false, message: expect.stringContaining('would swallow typed filter text') })
    expect(accepted(ui.stack.column([list(true), ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', key: 'ctrl+q' }] })]))).toMatchObject({ kind: 'stack' })
  })

  it('requires modifier accelerators for editor-shell actions', () => {
    const shell = (key?: string) => ({ kind: 'stack', direction: 'column', children: [
      { node: { kind: 'prompt', id: 'prompt' } },
      { node: ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run', ...(key === undefined ? {} : { key }) }] }) },
    ] })
    expect(validateMayflyEditorShellNode(shell('ctrl+r'))).toMatchObject({ ok: true })
    for (const key of [undefined, 'q']) {
      expect(validateMayflyEditorShellNode(shell(key))).toMatchObject({ ok: false, message: expect.stringContaining('needs a modifier accelerator') })
    }
  })

  it('canonicalizes structured confirmations, form labels, numbered focus, and row availability', () => {
    const confirm = { title: 'Stop build?', detail: 'Output stops streaming.', confirmLabel: 'Stop', cancelLabel: 'Keep running', tone: 'danger' as const }
    expect(accepted(ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', confirm }] }))).toMatchObject({ items: [{ confirm }] })
    expect(accepted(ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', confirm: { title: 'Stop?' } }] }))).toMatchObject({ items: [{ confirm: { title: 'Stop?' } }] })
    expect(validateMayflyUiNode(ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', confirm: { detail: 'untitled' } as never }] }))).toMatchObject({ ok: false })
    expect(validateMayflyUiNode(ui.actions({ id: 'actions', items: [{ id: 'stop', label: 'Stop', confirm: { title: 'Stop?', tone: 'loud' } as never }] }))).toMatchObject({ ok: false })
    expect(accepted(ui.form({ id: 'form', fields: [], submitActionId: 'save', submitLabel: 'Save', cancelActionId: 'close', cancelLabel: 'Close' })))
      .toMatchObject({ submitLabel: 'Save', cancelLabel: 'Close' })
    const rows = ui.list({ id: 'rows', role: 'browse', numbered: 'focus', selectedIds: [], items: [{ id: 'a', label: 'A', unavailableActions: { stop: 'Not running' } }] })
    expect(accepted(rows)).toMatchObject({ numbered: 'focus', items: [{ unavailableActions: { stop: 'Not running' } }] })
    expect(validateMayflyUiNode({ ...rows, numbered: 'accept' })).toMatchObject({ ok: false })
    expect(validateMayflyUiNode({ ...rows, items: [{ id: 'a', label: 'A', unavailableActions: { ' ': 'blank' } }] })).toMatchObject({ ok: false, message: expect.stringContaining('must not be empty') })
    expect(validateMayflyUiNode({ ...rows, items: [{ id: 'a', label: 'A', unavailableActions: { stop: 1 } }] })).toMatchObject({ ok: false })
    expect(validateMayflyUiNode({ ...rows, items: [{ id: 'a', label: 'A', unavailableActions: { ['x'.repeat(MAYFLY_UI_MAX_ID + 1)]: 'long' } }] })).toMatchObject({ ok: false, message: expect.stringContaining('at most') })
  })

  it('admits a list highlight with its optional case and current match, and refuses a malformed or oversized one', () => {
    const rows = (highlight: unknown): unknown => ({ ...ui.list({ id: 'rows', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }] }), highlight })
    expect(accepted(rows({ pattern: 'needle' }))).toMatchObject({ highlight: { pattern: 'needle' } })
    expect(accepted(rows({ pattern: 'Needle', caseSensitive: true, current: 2 }))).toMatchObject({ highlight: { pattern: 'Needle', caseSensitive: true, current: 2 } })
    expect(accepted(rows({ pattern: 'n'.repeat(256) }))).toMatchObject({ highlight: { pattern: 'n'.repeat(256) } })
    expect(validateMayflyUiNode(rows({ pattern: 'n'.repeat(257) }))).toMatchObject({ ok: false, message: expect.stringContaining('exceeds 256 characters') })
    expect(validateMayflyUiNode(rows({}))).toMatchObject({ ok: false })
    expect(validateMayflyUiNode(rows({ pattern: 'x', caseSensitive: 'yes' }))).toMatchObject({ ok: false })
    expect(validateMayflyUiNode(rows({ pattern: 'x', current: -1 }))).toMatchObject({ ok: false })
    expect(validateMayflyUiNode(rows({ pattern: 'x', current: 1.5 }))).toMatchObject({ ok: false })
  })

  it('rejects malformed field/action options and wrong empty actions', () => {
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [{ kind: 'select', id: 's', label: 'S', value: 1, options: [] }] })).toMatchObject({ ok: false, message: expect.stringContaining('string or null') })
    expect(validateMayflyUiNode({ kind: 'empty', title: 'x', actions: { kind: 'text', content: 'wrong' } })).toMatchObject({ ok: false, message: expect.stringContaining('actions node') })
    expect(validateMayflyUiNode({ kind: 'loader', message: 'x', cancelActionId: '' })).toMatchObject({ ok: false, message: expect.stringContaining('empty') })
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [], submitActionId: '' })).toMatchObject({ ok: false, message: expect.stringContaining('empty') })
    expect(validateMayflyUiNode({ kind: 'sections', sections: [{ body: { kind: 'rich-text', spans: [] } }] })).toMatchObject({ ok: false, message: expect.stringContaining('section content') })
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [{ kind: 'input', id: '', label: 'Empty', value: '' }] })).toMatchObject({ ok: false, message: expect.stringContaining('empty') })
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [{ kind: 'input', id: 'f', label: 'Duplicate', value: '' }] })).toMatchObject({ ok: false, message: expect.stringContaining('duplicated') })
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [], submitActionId: 'submit', cancelActionId: 'submit' })).toMatchObject({ ok: false, message: expect.stringContaining('duplicated') })
    expect(validateMayflyUiNode({ kind: 'form', id: 'f', fields: [], enterSubmits: ' ' })).toMatchObject({ ok: false, message: expect.stringContaining('must not be empty') })
    expect(validateMayflyUiNode(ui.stack.column([ui.actions({ id: 'a', items: [{ id: 'cancel', label: 'Cancel' }] }), ui.loader({ message: 'load', cancelActionId: 'cancel' })]))).toMatchObject({ ok: false, message: expect.stringContaining('duplicated') })
    expect(validateMayflyUiNode(ui.loader({ message: 'load' })).ok).toBe(true)
    expect(validateMayflyUiNode(ui.scroll(ui.text('plain'))).ok).toBe(true)
    expect(validateMayflyUiNode(ui.sections([{ body: ui.text('body') }])).ok).toBe(true)
    expect(validateMayflyUiNode(ui.list({ role: 'choose', id: 'disabled-list', selectedIds: [], items: [{ id: 'disabled', label: 'Disabled', disabled: true }] })).ok).toBe(true)
  })

  it('admits a list-row segment and rejects malformed option sets', () => {
    const valid = ui.list({ id: 'models', role: 'browse', selectedIds: [], items: [{
      id: 'a', label: 'A', segment: {
        label: 'Thinking',
        selectedId: 'low',
        options: [{ id: 'default', label: 'Default' }, { id: 'low', label: 'Low', disabled: true, disabledReason: 'n/a' }],
      },
    }] })
    expect(validateMayflyUiNode(valid)).toMatchObject({ ok: true })
    const base = { kind: 'list' as const, id: 'models', role: 'browse' as const, selectedIds: [] }
    expect(validateMayflyUiNode({ ...base, items: [{ id: 'a', label: 'A', segment: { options: [] } }] }))
      .toMatchObject({ ok: false, message: expect.stringContaining('must not be empty') })
    expect(validateMayflyUiNode({ ...base, items: [{ id: 'a', label: 'A', segment: { options: [{ id: 'x', label: 'X' }, { id: 'x', label: 'Again' }] } }] }))
      .toMatchObject({ ok: false, message: expect.stringContaining('duplicate ids') })
    expect(validateMayflyUiNode({ ...base, items: [{ id: 'a', label: 'A', segment: { selectedId: 'gone', options: [{ id: 'x', label: 'X' }] } }] }))
      .toMatchObject({ ok: false, message: expect.stringContaining('selectedId is not an option') })
    expect(validateMayflyUiNode({ ...base, items: [{ id: 'a', label: 'A', segment: { options: 'flat' } }] }))
      .toMatchObject({ ok: false, message: expect.stringContaining('options') })
    expect(validateMayflyUiNode({ ...base, items: [{ id: 'a', label: 'A', segment: { options: [{ id: 'x', label: 'X' }], label: 7 } }] }))
      .toMatchObject({ ok: false, message: expect.stringContaining('string') })
  })

  it('contains proxies/accessors, ignores unknown getters, and never freezes caller data', () => {
    const proxy = new Proxy({}, { getPrototypeOf: () => { throw new Error('boom') } })
    expect(validateMayflyUiNode(proxy)).toEqual({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: 'Mayfly UI validation failed safely' })
    const accessor = { kind: 'text', get content(): string { throw new Error('boom') } }
    expect(validateMayflyUiNode(accessor)).toMatchObject({ ok: false, message: expect.stringContaining('must be data') })
    let reads = 0
    const caller = { kind: 'text', content: 'safe', get hidden(): string { reads += 1; throw new Error('unread') } }
    const result = validateMayflyUiNode(caller)
    expect(result.ok).toBe(true)
    expect(reads).toBe(0)
    expect(Object.isFrozen(caller)).toBe(false)

    class TextNode {
      readonly kind = 'text'
      readonly content = 'class instance'
    }
    expect(validateMayflyUiNode(new TextNode())).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('plain object'),
    })
    const NamedObject = class Object {
      readonly kind = 'text'
      readonly content = 'named class instance'
    }
    expect(validateMayflyUiNode(new NamedObject())).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('plain object'),
    })
    const spoofedPrototype = Object.create(null) as object
    Object.defineProperty(spoofedPrototype, 'constructor', { value: function Object() {} })
    const spoofed = Object.assign(Object.create(spoofedPrototype) as object, { kind: 'text', content: 'spoofed prototype' })
    expect(validateMayflyUiNode(spoofed)).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('plain object'),
    })
    expect(validateMayflyUiNode(Object.create({ kind: 'text', content: 'prototype data' }))).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('plain object'),
    })
  })

  it('copies only dense plain arrays without invoking index or method accessors', () => {
    let indexReads = 0
    const accessorChildren: unknown[] = []
    Object.defineProperty(accessorChildren, '0', {
      configurable: true,
      enumerable: true,
      get: () => {
        indexReads += 1
        return { node: ui.text('unsafe') }
      },
    })
    accessorChildren.length = 1
    expect(validateMayflyUiNode({ kind: 'stack', direction: 'column', children: accessorChildren })).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('must be data'),
    })
    expect(indexReads).toBe(0)

    const sparseChildren: unknown[] = []
    sparseChildren.length = 1
    expect(validateMayflyUiNode({ kind: 'stack', direction: 'column', children: sparseChildren })).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('dense array'),
    })

    let methodReads = 0
    const safeChildren = [{ node: ui.text('safe') }]
    Object.defineProperty(safeChildren, 'map', {
      configurable: true,
      get: () => {
        methodReads += 1
        throw new Error('must not execute caller methods')
      },
    })
    expect(validateMayflyUiNode({ kind: 'stack', direction: 'column', children: safeChildren })).toMatchObject({ ok: true })
    expect(methodReads).toBe(0)

    class ArraySubclass extends Array<unknown> {}
    Object.defineProperty(ArraySubclass.prototype, 'constructor', { value: function Array() {} })
    expect(validateMayflyUiNode({ kind: 'stack', direction: 'column', children: new ArraySubclass() })).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: expect.stringContaining('plain array'),
    })
  })
})

describe('action and content identities', () => {
  it('rejects actions that read and submit together and duplicate content ids', () => {
    const target = { pagePath: [], formId: 'form' }
    expect(validateMayflyUiNode(ui.actions({ id: 'actions', items: [{ id: 'save', label: 'Save', read: [target], submit: [target] }] }))).toMatchObject({ ok: false, message: expect.stringContaining('both read and submit') })
    expect(validateMayflyUiNode({
      kind: 'stack', direction: 'column', children: [
        { id: 'same', node: { kind: 'text', content: 'one' } },
        { id: 'same', node: { kind: 'text', content: 'two' } },
      ],
    })).toMatchObject({ ok: false, message: expect.stringContaining('duplicate content ids') })
  })
})

describe('narrow validators', () => {
  it('accepts recursive status nodes and rejects interactive descendants', () => {
    expect(validateMayflyStatusNode({ kind: 'stack', direction: 'row', children: [{ node: { kind: 'progress', value: 1, max: 2 }, when: { minWidth: 20 } }] }).ok).toBe(true)
    expect(validateMayflyStatusNode(ui.stack.column([ui.actions({ id: 'bad', items: [] })]))).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: expect.stringContaining('interactive') })
  })

  it('requires exactly one prompt in an editor shell', () => {
    expect(validateMayflyUiNode({ kind: 'prompt', id: 'prompt' })).toMatchObject({ ok: true })
    expect(validateMayflyEditorShellNode(ui.text('none'))).toMatchObject({ ok: false, message: expect.stringContaining('received 0') })
    expect(validateMayflyEditorShellNode({ kind: 'surface', child: { kind: 'stack', direction: 'column', children: [{ node: ui.text('before') }, { node: { kind: 'prompt', id: 'prompt' } }] }, footer: ui.text('after') }).ok).toBe(true)
    expect(validateMayflyEditorShellNode({ kind: 'surface', child: { kind: 'prompt', id: 'prompt' } }).ok).toBe(true)
    expect(validateMayflyEditorShellNode({ kind: 'surface', child: ui.text('head'), footer: { kind: 'prompt', id: 'prompt' } }).ok).toBe(true)
    expect(validateMayflyEditorShellNode({ kind: 'stack', direction: 'column', children: [{ node: { kind: 'prompt', id: 'prompt' } }, { node: { kind: 'prompt', id: 'second' } }] })).toMatchObject({ ok: false, message: expect.stringContaining('received 2') })
    expect(validateMayflyEditorShellNode({ kind: 'scroll', child: { kind: 'prompt', id: 'prompt' } })).toMatchObject({ ok: false, message: expect.stringContaining('received 0') })
    expect(validateMayflyEditorShellNode({ kind: 'scroll', child: { kind: 'stack', direction: 'column', children: [{ node: { kind: 'prompt', id: 'prompt' } }] } })).toMatchObject({ ok: false, message: expect.stringContaining('received 0') })
  })

  it('rejects shell layouts that can deterministically hide the editor control', () => {
    const shell = (child: Record<string, unknown>) => ({
      kind: 'stack',
      direction: 'column',
      children: [{ node: { kind: 'prompt', id: 'prompt' }, ...child }],
    })
    expect(validateMayflyEditorShellNode(shell({ when: { minWidth: 40 } }))).toMatchObject({ ok: false, message: expect.stringContaining('.when') })
    expect(validateMayflyEditorShellNode(shell({ maxSize: 0 }))).toMatchObject({ ok: false, message: expect.stringContaining('.maxSize') })
    expect(validateMayflyEditorShellNode(shell({ basis: 0, grow: 0 }))).toMatchObject({ ok: false, message: expect.stringContaining('zero size') })
    expect(validateMayflyEditorShellNode(shell({ basis: 0, grow: 0, minSize: 1 })).ok).toBe(true)
    expect(validateMayflyEditorShellNode({
      kind: 'stack',
      direction: 'column',
      children: [{
        when: { minHeight: 2 },
        node: { kind: 'stack', direction: 'column', children: [{ node: { kind: 'prompt', id: 'prompt' } }] },
      }],
    })).toMatchObject({ ok: false, message: expect.stringContaining('.when') })
    expect(validateMayflyEditorShellNode({
      kind: 'stack',
      direction: 'column',
      children: [{
        maxSize: 0,
        node: { kind: 'surface', child: ui.text('head'), footer: { kind: 'prompt', id: 'prompt' } },
      }],
    })).toMatchObject({ ok: false, message: expect.stringContaining('.maxSize') })
    expect(validateMayflyEditorShellNode({
      kind: 'surface',
      child: {
        kind: 'stack',
        direction: 'column',
        children: [{ node: ui.text('row') }, { node: { kind: 'prompt', id: 'prompt' }, when: { maxHeight: 3 } }],
      },
    })).toMatchObject({ ok: false, message: expect.stringContaining('.when') })
  })
})

describe('list rows and bodies', () => {
  const rows = (items: readonly unknown[], extra: object = {}) => ({ kind: 'list', id: 'rows', role: 'browse', selectedIds: [], items, ...extra })
  const itemOf = (value: unknown): Record<string, unknown> => ((accepted(rows([value])) as { items: Record<string, unknown>[] }).items[0]!)

  it('lifts the printable-accelerator rejection only when every filterable list is slash', () => {
    const list = (filterMode?: 'type' | 'slash') => ui.list({ id: 'rows', role: 'browse', selectedIds: [], filterable: true, ...(filterMode === undefined ? {} : { filterMode }), items: [{ id: 'a', label: 'A' }] })
    const other = ui.list({ id: 'other', role: 'browse', selectedIds: [], filterable: true, items: [{ id: 'b', label: 'B' }] })
    const install = ui.actions({ id: 'actions', items: [{ id: 'install', label: 'Install', key: 'i' }] })
    expect(accepted(ui.stack.column([list('slash'), install]))).toMatchObject({ kind: 'stack' })
    for (const mode of [undefined, 'type'] as const) expect(validateMayflyUiNode(ui.stack.column([list(mode), install]))).toMatchObject({ ok: false, message: expect.stringContaining("filterMode: 'slash'") })
    expect(validateMayflyUiNode(ui.stack.column([list('slash'), other, install]))).toMatchObject({ ok: false })
    expect(validateMayflyUiNode(rows([], { filterable: true, filterMode: 'fuzzy' }))).toMatchObject({ ok: false })
  })

  it('canonicalizes the presentation fields of a list', () => {
    expect(accepted(rows([{ id: 'a', label: 'A' }], { marker: 'selection', marks: true, maxRows: 4, expandFocused: true, acceptVerb: 'edit', autofocus: true, hintLabel: 'stream', focusItem: { id: 'a', rev: 2 } })))
      .toMatchObject({ marker: 'selection', marks: true, maxRows: 4, expandFocused: true, acceptVerb: 'edit', autofocus: true, hintLabel: 'stream', focusItem: { id: 'a', rev: 2 } })
    for (const bad of [{ marker: 'rail' }, { marks: 1 }, { maxRows: 0 }, { expandFocused: 'yes' }, { acceptVerb: 'delete' }, { autofocus: 1 }, { focusItem: { id: 'a' } }, { focusItem: { id: '', rev: 1 } }, { focusItem: { id: 'a', rev: -1 } }]) {
      expect(validateMayflyUiNode(rows([], bad)), JSON.stringify(bad)).toMatchObject({ ok: false })
    }
  })

  it('canonicalizes the row fields of an item', () => {
    expect(itemOf({
      id: 'a', label: 'A', labelSpans: [{ text: 'A', styles: ['strong'] }], right: [{ text: '1.0', tone: 'muted' }], rightFocus: [{ text: 'Enter' }],
      expanded: true, wrap: true, wrapMax: 500, hang: 99, meter: { value: 9, max: 4, width: 99, tone: 'success' }, indent: 99, rule: '', gap: false,
    })).toMatchObject({
      labelSpans: [{ text: 'A', styles: ['strong'] }], right: [{ text: '1.0', tone: 'muted' }], rightFocus: [{ text: 'Enter' }],
      expanded: true, wrap: true, wrapMax: 100, hang: 8, meter: { value: 4, max: 4, width: 40, tone: 'success' }, indent: 8, rule: '', gap: false,
    })
    expect(itemOf({ id: 'a', label: 'A', meter: { value: 1, max: 2 } })).toMatchObject({ meter: { value: 1, max: 2 } })
    for (const bad of [{ labelSpans: 'x' }, { right: [1] }, { expanded: 'y' }, { wrap: 1 }, { wrapMax: 0 }, { hang: -1 }, { hang: 1.5 }, { meter: { value: 1 } }, { meter: { value: 1, max: 0 } }, { meter: { value: 1, max: 2, tone: 'loud' } }, { indent: -1 }, { rule: 1 }, { gap: 1 }, { gap: true, rule: 'x' }, { bodyAlways: true }, { bodyAlways: 1, body: 'x' }, { bodyLead: [{ text: '● ' }] }, { bodyLead: [{ text: '● ' }], body: ui.text('x') }, { bodyLead: [{ text: '● ' }], body: 'x', bodyAlways: true }, { bodyLead: 'x', body: ui.text('x'), bodyAlways: true }]) {
      expect(validateMayflyUiNode(rows([{ id: 'a', label: 'A', ...bad }])), JSON.stringify(bad)).toMatchObject({ ok: false })
    }
  })

  it('admits a lead only on an always-open node body', () => {
    expect(itemOf({ id: 'a', label: '', body: ui.markdown('# x'), bodyAlways: true, bodyLead: [{ text: '● ', tone: 'muted' }] })).toMatchObject({ bodyAlways: true, bodyLead: [{ text: '● ', tone: 'muted' }] })
  })

  it('admits a string body and a content body, and refuses anything that holds focus', () => {
    expect(itemOf({ id: 'a', label: 'A', body: 'text', bodyAlways: true })).toMatchObject({ body: 'text', bodyAlways: true })
    const content = ui.stack.column([ui.text('one'), ui.divider(), ui.progress({ value: 1, max: 2 }), ui.child(ui.fields([{ label: 'k', value: [{ text: 'v' }] }]))])
    expect(itemOf({ id: 'a', label: 'A', body: content })).toMatchObject({ body: { kind: 'stack' } })
    expect(itemOf({ id: 'a', label: 'A', body: ui.markdown('# x') })).toMatchObject({ body: { kind: 'markdown' } })
    expect(itemOf({ id: 'a', label: 'A', body: ui.image({ attachmentId: 'img-1', alt: '[Image #1]' }) })).toMatchObject({ body: { kind: 'image' } })
    for (const body of [
      ui.list({ id: 'inner', role: 'browse', selectedIds: [], items: [] }),
      ui.actions({ id: 'inner', items: [{ id: 'go', label: 'Go' }] }),
      ui.form({ id: 'inner', fields: [] }),
      ui.stack.column([ui.tabs({ id: 'inner', activeId: 'a', items: [{ id: 'a', label: 'A' }] })]),
      ui.surface({ child: ui.text('x') }),
      ui.stack.column([ui.child(ui.text('x'), { tab: { controlId: 'inner', itemId: 'a' } })]),
    ]) expect(validateMayflyUiNode(rows([{ id: 'a', label: 'A', body }])), body.kind).toMatchObject({ ok: false })
  })

  it('gives each body its own node budget, so a long list of rich rows is legal', () => {
    const body = (nodes: number) => ui.stack.column(Array.from({ length: nodes }, (_, index) => ui.text(`line ${String(index)}`)))
    expect(validateMayflyUiNode(rows([{ id: 'a', label: 'A', body: body(MAYFLY_UI_MAX_ITEM_BODY_NODES - 1) }]))).toMatchObject({ ok: true })
    expect(validateMayflyUiNode(rows([{ id: 'a', label: 'A', body: body(MAYFLY_UI_MAX_ITEM_BODY_NODES + 1) }]))).toMatchObject({ ok: false, message: expect.stringContaining('list body exceeds') })
    const stream = rows(Array.from({ length: 60 }, (_, index) => ({ id: `r${String(index)}`, label: `row ${String(index)}`, body: body(MAYFLY_UI_MAX_ITEM_BODY_NODES - 1) })))
    expect(validateMayflyUiNode(stream)).toMatchObject({ ok: true })
  })

  it('admits a long list of bodies lazily, one item at a time, and reads the open rows without admitting them', () => {
    const body = ui.stack.column([ui.text('rich')])
    const items = Array.from({ length: 40 }, (_, index) => ({ id: `r${String(index)}`, label: `row ${String(index)}`, body, ...(index === 30 ? { expanded: true } : {}) }))
    const admitted = accepted(rows(items)) as { items: readonly Record<string, unknown>[] }
    expect(admittedListItem(admitted.items as never, 3)).toMatchObject({ id: 'r3', body: { kind: 'stack' } })
    expect(admittedListIndex(admitted.items as never, 'r12')).toBe(12)
    expect(admittedListExpanded(admitted.items as never)).toEqual(['r30'])
    // An eager list reads the same field from its admitted items.
    expect(admittedListExpanded((accepted(rows([{ id: 'a', label: 'A', expanded: true }, { id: 'b', label: 'B' }])) as { items: never }).items)).toEqual(['a'])
    // The raw scan skips holes that are not data and rows that are not objects.
    const odd = Array.from({ length: 40 }, (_, index) => index === 1 ? 'not an item' : index === 2 ? null : index === 3 ? { id: 7, label: 'x', expanded: true } : { id: `r${String(index)}`, label: 'x', ...(index === 39 ? { body } : {}) })
    expect(validateMayflyUiNode(rows(odd))).toMatchObject({ ok: true })
    const lazyOdd = (validateMayflyUiNode(rows(odd)) as unknown as { value: { items: never } }).value.items
    expect(admittedListExpanded(lazyOdd)).toEqual([])
    expect(admittedListItem(lazyOdd, 1)).toMatchObject({ disabled: true })
  })

  it('validates segment inheritedId against the options', () => {
    const segment = (inheritedId?: string) => ({ id: 'a', label: 'A', segment: { options: [{ id: 'x', label: 'x' }, { id: 'y', label: 'y' }], ...(inheritedId === undefined ? {} : { inheritedId }) } })
    expect(itemOf(segment('y'))).toMatchObject({ segment: { inheritedId: 'y' } })
    expect(validateMayflyUiNode(rows([segment('nope')]))).toMatchObject({ ok: false, message: expect.stringContaining('inheritedId is not an option') })
  })

  it('counts the nodes of a body toward validation work', () => {
    const counters = createWorkCounters()
    validateMayflyUiNode(rows([{ id: 'a', label: 'A', body: ui.stack.column([ui.text('x'), ui.text('y')]) }]), counters)
    expect(counters.nodesValidated).toBe(1 + 1 + 3)
  })
})

describe('the status-row options of the wire', () => {
  const words = (text: string) => ({ kind: 'rich-text', spans: [{ text }] })
  const shed = (narrower: unknown[], full: unknown = words('● todo 2/12 4m 12s')) => ({ kind: 'shed', node: full, narrower })
  const status = (value: unknown) => validateMayflyStatusNode(value)

  it('admits a shed node with ranked narrower forms, and a null form that hides the node', () => {
    const node = shed([{ rank: 5, node: words('● todo 2/12') }, { rank: 70, node: null }])
    expect(status(node)).toMatchObject({ ok: true, value: node })
    expect(status(ui.stack.row([ui.child(node as never, { priority: 1, mark: 'underline' })]))).toMatchObject({ ok: true })
  })

  it.each([
    [shed([{ rank: 5, node: shed([]) }]), 'cannot be another shed node'],
    [shed([], shed([])), 'cannot be another shed node'],
    [shed(Array.from({ length: 9 }, (_, index) => ({ rank: index, node: null }))), 'more than 8 forms'],
    [shed([{ rank: 1001, node: null }]), 'must be at most 1000'],
    [shed([{ rank: -1, node: null }]), 'finite integer'],
    [shed([{ node: null }]), 'required'],
    [{ kind: 'shed', narrower: [] }, 'required'],
  ])('refuses a malformed shed node %j', (value, message) => {
    expect(status(value)).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it('admits a divider that is centered, inset, and toned, and refuses what it cannot draw', () => {
    const rule = { kind: 'divider', label: 'goal round 2', align: 'center', inset: 2, tone: 'muted' }
    expect(accepted(rule)).toEqual(rule)
    expect(accepted({ kind: 'divider' })).toEqual({ kind: 'divider' })
    for (const [value, message] of [
      [{ kind: 'divider', align: 'end' }, 'align'],
      [{ kind: 'divider', inset: 9 }, 'at most 8'],
      [{ kind: 'divider', inset: -1 }, 'finite integer'],
      [{ kind: 'divider', inset: 1.5 }, 'finite integer'],
      [{ kind: 'divider', tone: 'neon' }, 'tone'],
    ] as const) expect(validateMayflyUiNode(value)).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it('admits list cells with their alignment and limits, caps what is large, and refuses what is malformed', () => {
    const cells = [{ spans: [{ text: 'a' }], align: 'right', min: 6, max: 52, shed: 3 }, { spans: [{ text: 'b' }] }]
    const list = (value: unknown) => ({ kind: 'list', id: 'rows', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'a', cells: value }] })
    expect(accepted(list(cells))).toMatchObject({ items: [{ cells }] })
    // A figure past the limit is held to it, not refused.
    expect(accepted(list([{ spans: [], min: 9_999, max: 9_999, shed: 9_999 }]))).toMatchObject({ items: [{ cells: [{ min: 200, max: 200, shed: 100 }] }] })
    for (const [value, message] of [
      [Array.from({ length: 13 }, () => ({ spans: [] })), 'at most 12 cells'],
      [[{ spans: [], align: 'center' }], 'align'],
      [[{ spans: [], max: 0 }], 'finite integer'],
      [[{ spans: [], shed: -1 }], 'finite integer'],
      [[{}], 'required'],
      ['cells', 'array'],
    ] as const) expect(validateMayflyUiNode(list(value))).toMatchObject({ ok: false, message: expect.stringContaining(message) })
  })

  it('admits a scroll that is fixed and counts the rows below, and refuses a flag that is not a boolean', () => {
    const scroll = { kind: 'scroll', id: 'panel', height: 7, expandable: false, more: true, child: { kind: 'text', content: 'rows' } }
    expect(accepted(scroll)).toEqual(scroll)
    expect(validateMayflyUiNode({ ...scroll, expandable: 'no' })).toMatchObject({ ok: false, message: expect.stringContaining('boolean') })
    expect(validateMayflyUiNode({ ...scroll, more: 1 })).toMatchObject({ ok: false, message: expect.stringContaining('boolean') })
  })
})

it('admits an inherited nullable toggle reset without coercing it to false', () => {
  const node = ui.form({ id: 'nullable', fields: [{ id: 'enabled', kind: 'toggle', label: 'Enabled', value: true, resetValue: null }] })
  expect(accepted(node)).toEqual(node)
})

describe('cross-scope action keys, exclusive responsive branches, list hazards, and editor shell keys', () => {
  it('rejects duplicate action keys between root scope and child tab scopes while allowing sibling tabs and independent tab strips', () => {
    const crossScope = ui.stack.column([
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }),
      ui.child(ui.actions({ id: 'tab-actions', items: [{ id: 'clear', label: 'Clear', key: 'ctrl+x' }] }), { tab: { controlId: 'tabs', itemId: 'a' } }),
      ui.actions({ id: 'root-actions', items: [{ id: 'delete', label: 'Delete', key: 'ctrl+x' }] }),
    ])
    expect(validateMayflyUiNode(crossScope)).toMatchObject({ ok: false, message: expect.stringContaining('is already bound on this page') })

    const siblingTabs = ui.stack.column([
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }),
      ui.child(ui.actions({ id: 'actions-a', items: [{ id: 'act-a', label: 'Act A', key: 'ctrl+x' }] }), { tab: { controlId: 'tabs', itemId: 'a' } }),
      ui.child(ui.actions({ id: 'actions-b', items: [{ id: 'act-b', label: 'Act B', key: 'ctrl+x' }] }), { tab: { controlId: 'tabs', itemId: 'b' } }),
    ])
    expect(accepted(siblingTabs)).toBeDefined()

    const twoStrips = ui.stack.column([
      ui.tabs({ id: 'left-tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
      ui.tabs({ id: 'right-tabs', activeId: 'x', items: [{ id: 'x', label: 'X' }] }),
      ui.child(ui.actions({ id: 'left-act', items: [{ id: 'l', label: 'L', key: 'ctrl+x' }] }), { tab: { controlId: 'left-tabs', itemId: 'a' } }),
      ui.child(ui.actions({ id: 'right-act', items: [{ id: 'r', label: 'R', key: 'ctrl+x' }] }), { tab: { controlId: 'right-tabs', itemId: 'x' } }),
    ])
    expect(validateMayflyUiNode(twoStrips)).toMatchObject({ ok: false, message: expect.stringContaining('is already bound on this page') })
  })

  it('admits mutually exclusive responsive width branches with distinct controls and nested whens while rejecting overlapping ones', () => {
    const exclusive = ui.stack.column([
      ui.child(ui.stack.column([
        ui.list({ id: 'files', role: 'browse', filterable: true, filterMode: 'slash', selectedIds: [], items: [{ id: 'f1', label: 'a.ts', current: true }] }),
        ui.child(ui.actions({ id: 'bar', items: [{ id: 'copy', label: 'Copy', key: 'c' }] }), { when: { minWidth: 100 } }),
        ui.child(ui.actions({ id: 'bar', items: [{ id: 'copy', label: 'Copy', key: 'c' }] }), { when: { maxWidth: 99 } }),
      ]), { when: { minWidth: 80 } }),
      ui.child(ui.stack.column([
        ui.list({ id: 'files', role: 'browse', filterable: true, filterMode: 'slash', selectedIds: [], items: [{ id: 'f1', label: 'a.ts' }] }),
        ui.actions({ id: 'bar', items: [{ id: 'copy', label: 'Copy', key: 'c' }] }),
      ]), { when: { maxWidth: 79 } }),
    ])
    const cache = createAdmissionCache()
    const counters = createWorkCounters()
    const res = validateMayflyUiNode(exclusive, counters, cache)
    expect(res.ok).toBe(true)
    if (!res.ok) throw new Error(res.message)
    const stack = res.value as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    const wide = materializeDeferredUiNode(stack.children[0]!.node)
    expect(wide).toMatchObject({ ok: true })
    if (!wide?.ok) throw new Error('expected wide branch to materialize')
    const wideStack = wide.value as Extract<import('@ephemeral-ai/mayfly-ui').MayflyUiNode, { kind: 'stack' }>
    expect(materializeDeferredUiNode(wideStack.children[1]!.node)).toMatchObject({ ok: true })
    expect(materializeDeferredUiNode(wideStack.children[2]!.node)).toMatchObject({ ok: true })
    expect(materializeDeferredUiNode(stack.children[1]!.node)).toMatchObject({ ok: true })
  })

  it('rejects "/" on slash-filtered lists and digits on numbered lists unless scoped elsewhere, and rejects unmodified editor shell keys', () => {
    const slashConflict = ui.stack.column([
      ui.list({ id: 'items', role: 'browse', filterable: true, filterMode: 'slash', selectedIds: [], items: [{ id: 'a', label: 'A' }] }),
      ui.actions({ id: 'bar', items: [{ id: 'find', label: 'Find', key: '/' }] }),
    ])
    expect(validateMayflyUiNode(slashConflict)).toMatchObject({ ok: false, message: expect.stringContaining('slash filter trigger "/"') })

    const numberedConflict = ui.stack.column([
      ui.list({ id: 'items', role: 'choose', numbered: true, selectedIds: [], items: [{ id: 'a', label: 'A' }] }),
      ui.actions({ id: 'bar', items: [{ id: 'one', label: 'One', key: '1' }] }),
    ])
    expect(validateMayflyUiNode(numberedConflict)).toMatchObject({ ok: false, message: expect.stringContaining('numbered list selection') })

    const scopedElsewhere = ui.stack.column([
      ui.list({ id: 'items', role: 'choose', numbered: true, selectedIds: [], items: [{ id: 'a', label: 'A' }] }),
      ui.scroll(ui.text('other'), { id: 'other', height: 4 }),
      ui.actions({ id: 'bar', scope: 'other', items: [{ id: 'one', label: 'One', key: '1' }] }),
    ])
    expect(accepted(scopedElsewhere)).toBeDefined()

    expect(validateMayflyEditorShellNode(ui.actions({ id: 'ext', items: [{ id: 'help', label: 'Help', key: 'f1' }] }))).toMatchObject({
      ok: false,
      message: expect.stringContaining('needs a modifier accelerator'),
    })
  })
})
