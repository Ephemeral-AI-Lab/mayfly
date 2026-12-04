/** Canonical compiler layout, focus, event, width, and failure containment. */
import { CURSOR_MARKER, HStack, ScrollView, stripTerminalSequences, type Component } from '@earendil-works/pi-tui'
import { renderLayoutFrame, type LayoutBox, type LayoutFrame } from '@earendil-works/pi-tui/dist/layout.js'
import { LAYOUT_NODE, type LayoutNode } from '@earendil-works/pi-tui/dist/layout-node.js'
import { describe, expect, it, vi } from 'vitest'
import { ui as wireUi, type MayflyListNode } from '@ephemeral-ai/mayfly-ui'
import { browser, compose, ui } from '../../../ui/src/index.ts'
import {
  MayflyUiSurfaceRuntime,
  compileMayflyEditorShellNode,
  compileMayflyStatusNode,
  compileMayflyUiSurfaceNode,
  compileMayflyUiNode,
  type MayflyEditorShellCompilerOptions,
  type MayflyStatusCompilerOptions,
  type MayflyUiCompilerOptions,
} from '../../src/core/ui-compiler.ts'
import type { MayflyComponents, MayflyEditor, MayflySemanticColors } from '../../src/core/types.ts'
import { createAdmissionCache } from '../../src/core/ui-validator.ts'
import { sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../src/core/width.ts'
import { UiSurfaceModel } from '../../src/core/ui-interaction-surface.ts'
import { MayflyContentCache } from '../../src/core/ui-content-cache.ts'
import { createWorkCounters } from '../../src/core/ui-work-counters.ts'
import { choiceSegment } from '../../src/core/ui-interaction-choice.ts'
import type { MayflyUiEvent } from '../../../ui/src/index.ts'
import { ADVERSARIAL, expectLinesFit, SCAN_WIDTHS } from './width-scan.ts'
import { identity, plainColors } from '../helpers.ts'

const colors = plainColors()

describe('renderer content ownership', () => {
  it('releases a standalone cache while leaving shared caches to their renderer owner', () => {
    const standalone = new MayflyUiSurfaceRuntime()
    standalone.content.put('own', ['own rows'], 80)
    const clearOwnColors = vi.spyOn(standalone.content.highlights, 'clear')
    standalone.dispose()
    expect(standalone.content.size).toBe(0)
    expect(clearOwnColors).toHaveBeenCalledOnce()
    const shared = new MayflyContentCache()
    const clearSharedColors = vi.spyOn(shared.highlights, 'clear')
    shared.put('shared', ['shared rows'], 80)
    const surface = new MayflyUiSurfaceRuntime(undefined, undefined, undefined, undefined, undefined, shared)
    surface.dispose()
    expect(shared.get('shared')).toEqual(['shared rows'])
    expect(clearSharedColors).not.toHaveBeenCalled()
    shared.clear()
    expect(shared.size).toBe(0)
    expect(clearSharedColors).toHaveBeenCalledOnce()
  })
})

function createTestEditor(): MayflyEditor {
  let value = ''
  let cursor = 0
  const editor = {
    updateColors: () => {},
    focused: false,
    onSubmit: undefined,
    onChange: undefined,
    onKey: undefined,
    disableSubmit: false,
    setSubmitBarrier: () => {},
    completion: () => undefined,
    setTokenSource: () => {},
    tokenBackspace: () => false,
    getHistoryPastes: () => [],
    setTextFolding: () => {},
    onTokenChange: undefined,
    activeToken: () => undefined,
    replaceActiveToken: () => {},
    submit: () => { if (!editor.disableSubmit) editor.onSubmit?.(value) },
    getText: () => value,
    getExpandedText: () => value,
    caretOffset: () => cursor,
    setText: (text: string) => { value = text; cursor = text.length },
    renderContent: (width: number, masked = false) => {
      const shown = masked ? '•'.repeat(value.length) : value
      const row = `${shown.slice(0, cursor)}${editor.focused ? CURSOR_MARKER : ''}${shown.slice(cursor)}`
      return [truncateToWidth(row, width)]
    },
    handleInput: (data: string) => {
      if (editor.onKey?.(data) === true) return
      if (data === '\r') { if (!editor.disableSubmit) editor.onSubmit?.(value); return }
      if (data === '\x1b[D') { cursor = Math.max(0, cursor - 1); return }
      if (data === '\x1b[C') { cursor = Math.min(value.length, cursor + 1); return }
      if (data === '\x7f' || data === '\b') {
        if (cursor > 0) {
          const before = Array.from(value.slice(0, cursor))
          before.pop()
          const prefix = before.join('')
          value = `${prefix}${value.slice(cursor)}`
          cursor = prefix.length
          editor.onChange?.(value)
        }
        return
      }
      const paste = /^\x1b\[200~([\s\S]*)\x1b\[201~$/u.exec(data)
      const inserted = paste?.[1] ?? (/^[^\x00-\x1f\x7f-\x9f]+$/u.test(data) ? data : '')
      if (inserted.length === 0) return
      value = `${value.slice(0, cursor)}${inserted}${value.slice(cursor)}`
      cursor += inserted.length
      editor.onChange?.(value)
    },
    addToHistory: () => {},
    getHistory: () => [],
    setShellMode: () => {},
    setPlaceholder: () => {},
    setGhostHint: () => {},
    setAutocompleteProvider: () => {},
    isShowingAutocomplete: () => false,
    refreshAutocomplete: () => {},
    insertText: (text: string) => { value = `${value.slice(0, cursor)}${text}${value.slice(cursor)}`; cursor += text.length; editor.onChange?.(value) },
    render: (width: number) => editor.renderContent(width),
    invalidate: () => {},
  } as MayflyEditor
  return editor
}

const components = {
  visibleWidth,
  wrapText: wrapTextWithAnsi,
  truncateToWidth,
  createEditor: createTestEditor,
} as MayflyComponents

function fixture(overrides: Partial<MayflyUiCompilerOptions> = {}): { options: MayflyUiCompilerOptions, events: unknown[], viewport: { columns: number, rows: number } } {
  const events: unknown[] = []
  const viewport = { columns: 80, rows: 20 }
  return {
    events,
    viewport,
    options: {
      components,
      colors,
      getViewport: () => viewport,
      screenMode: 'alternate',
      emit: event => events.push(event),
      ...overrides,
    },
  }
}

function compiled(value: unknown, options: MayflyUiCompilerOptions) {
  const result = compileMayflyUiNode(value, options)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return result.value
}

it('keeps list selection and search across page switches between tabbed children', async () => {
  const f = fixture()
  const events: MayflyUiEvent[] = []
  const memberPath = [{ controlId: 'views', itemId: 'members' }]
  const taskPath = [{ controlId: 'views', itemId: 'tasks' }]
  const model = new UiSurfaceModel('adaptive-pages', {
    id: 'adaptive-pages', scope: { kind: 'app', targetId: 'adaptive-pages' }, source: [], revision: 1, update: { reason: 'data' },
    node: ui.stack.column([
      ui.tabs({ id: 'views', activeId: 'members', items: [{ id: 'members', label: 'Members' }, { id: 'tasks', label: 'Tasks' }] }),
      ui.stack.row([
        ui.child(ui.list({ id: 'people', role: 'browse', filterable: true, selectedIds: [], items: [{ id: 'lead', label: 'Lead' }, { id: 'reviewer', label: 'Reviewer' }] }), { tab: memberPath[0]!, basis: 0, grow: 1 }),
        ui.child(ui.list({ id: 'work', role: 'browse', selectedIds: [], items: [{ id: 'task', label: 'Review changes' }] }), { tab: taskPath[0]!, basis: 0, grow: 1 }),
      ]),
    ]),
    events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } }, definition: { onEvent: {} },
  })
  const runtime = new MayflyUiSurfaceRuntime(model)
  const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: runtime })
  if (!result.ok) throw new Error(result.message)
  const membersOnly = result.value.component.render(100).join('\n')
  expect(membersOnly).toContain('Reviewer')
  expect(membersOnly).not.toContain('Review changes')
  model.updateChoice({ pagePath: memberPath, controlId: 'people' }, { kind: 'query', query: 'Reviewer' })
  model.activateTab({ pagePath: [], controlId: 'views' }, 'tasks')
  expect(result.value.component.render(100).join('\n')).toContain('Review changes')
  model.emit({ kind: 'selection-accept', pagePath: taskPath, controlId: 'work', selectedIds: ['task'] })
  await vi.waitFor(() => expect(events.some(event => event.kind === 'selection-accept')).toBe(true))
  model.activateTab({ pagePath: [], controlId: 'views' }, 'members')
  expect(result.value.component.render(100).join('\n')).toContain('Reviewer')
  expect(model.choice({ pagePath: memberPath, controlId: 'people' })).toMatchObject({ query: 'Reviewer', focusedId: 'reviewer' })
  runtime.dispose()
  model.dispose()
})

function compiledSurface(value: unknown, options: MayflyUiCompilerOptions, surfaceRuntime = new MayflyUiSurfaceRuntime()) {
  const result = compileMayflyUiSurfaceNode(value, { ...options, surfaceRuntime })
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return { ...result.value, surfaceRuntime }
}

function statusOptions(overrides: Partial<MayflyStatusCompilerOptions> = {}): MayflyStatusCompilerOptions {
  return {
    components,
    colors,
    getViewport: () => ({ columns: 80, rows: 20 }),
    screenMode: 'alternate',
    ...overrides,
  }
}

function compiledStatus(value: unknown, options: MayflyStatusCompilerOptions = statusOptions()) {
  const result = compileMayflyStatusNode(value, options)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.message)
  return result.value
}

function compiledEditorShell(value: unknown, editor: MayflyEditor, overrides: Partial<MayflyEditorShellCompilerOptions> = {}) {
  const base = fixture(overrides)
  const result = compileMayflyEditorShellNode(value, { ...base.options, editor, ...overrides })
  if (!result.ok) throw new Error(result.message)
  return { ...base, result: result.value }
}

function layout(component: Component, columns: number, rows: number): LayoutFrame {
  return renderLayoutFrame(component, columns, rows, () => {})
}

function scrollViews(box: LayoutBox): ScrollView[] {
  return [...(box.scrollView === undefined ? [] : [box.scrollView]), ...box.children.flatMap(scrollViews)]
}

describe('compileMayflyUiNode', () => {
  it('compiles builders and equivalent handwritten nodes identically', () => {
    const built = ui.stack.row([ui.text('left'), ui.divider({ label: 'middle' }), ui.text('right')], { gap: 1 })
    const hand = { kind: 'stack', direction: 'row', gap: 1, children: [{ node: { kind: 'text', content: 'left' } }, { node: { kind: 'divider', label: 'middle' } }, { node: { kind: 'text', content: 'right' } }] }
    const a = fixture()
    const b = fixture()
    expect(compiled(built, a.options).component.render(60)).toEqual(compiled(hand, b.options).component.render(60))
  })

  it('compiles every structural node kind into width-safe rows', () => {
    const tree = ui.stack.column([
      ui.fields([{ label: 'field', value: [{ text: 'value' }] }]),
      ui.code('const x = 1'),
      ui.diff('before', 'after'),
      ui.sections([{ title: 'section', body: ui.text('body') }]),
      ui.richText([
        { text: 'rich', styles: ['strong'] },
        { text: ' italic', styles: ['italic'] },
        { text: ' strike', styles: ['strike'] },
      ]),
      ui.surface({ title: 'surface', child: ui.text('child'), footer: ui.text('footer') }),
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B', disabled: true }] }),
      ui.list({ id: 'list', role: 'browse', selectedIds: ['a'], items: [{ id: 'a', label: 'A' }] }),
      ui.form({ id: 'form', fields: [{ kind: 'secret', id: 'secret', label: 'Secret', value: 'value' }, { kind: 'toggle', id: 'toggle', label: 'Toggle', value: false }] }),
      ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }),
      ui.loader({ message: 'load', variant: 'gap', elapsedMs: 3, cancelActionId: 'cancel' }),
      ui.empty({ title: 'empty', description: 'description' }),
      ui.progress({ value: 1, max: 2 }),
      ui.spacer(),
      ui.divider(),
      ui.markdown('| A | B |\n| - | - |'),
      ui.diagram('graph LR; A --> B'),
      ui.chart({ chart: 'line', series: [{ id: 'series', points: [{ x: 0, y: 1 }, { x: 1, y: 2 }] }] }),
      ui.chart({ chart: 'sparkline', values: [1, 3, 2] }),
    ])
    const { options } = fixture()
    const result = compiled(tree, options)
    for (const width of [1, 2, 5, 20, 80]) {
      expect(result.component.render(width).every(row => visibleWidth(row.replaceAll(CURSOR_MARKER, '')) <= width)).toBe(true)
    }
    expect(result.focusTarget).not.toBeNull()
    result.component.invalidate()
  })

  it('renders markdown and diagram leaves through the segmented Markdown source', () => {
    const { options } = fixture()
    expect(compiled(ui.markdown('# Heading'), options).component.render(20).join('\n')).toContain('Heading')
    const diagram = compiled(ui.diagram('graph TD\nA --> B'), options).component.render(20).join('\n')
    expect(diagram).toContain('A')
    expect(diagram).toContain('B')
    // An inner ``` cannot close the ```` fence the diagram compiles through.
    expect(compiled(ui.diagram('graph TD\nA[```] --> B'), options).component.render(20).join('\n')).toContain('```')
  })

  it('keeps complete wrapped leaf content in main mode', () => {
    const { options } = fixture({ screenMode: 'main' })
    const result = compiled(ui.richText([{ text: 'abcdefghij' }]), options)
    const rows = result.component.render(2)
    expect(rows).toEqual(['ab', 'cd', 'ef', 'gh', 'ij'])
    expect(rows.every(row => visibleWidth(row) <= 2)).toBe(true)
    expect(compiled(ui.stack.column([ui.text('abcdefgh'), ui.text('ok')]), options).component.render(2))
      .toEqual(['ab', 'cd', 'ef', 'gh', 'ok'])
  })

  it('keeps every painted Markdown row through the segmented leaf', () => {
    const result = compiled(ui.markdown('# heading\n- list\n```ts\nfence\n```'), fixture().options)
    const rows = result.component.render(20)
    const joined = rows.join('\n')
    expect(joined).toContain('heading')
    expect(joined).toContain('• list')
    expect(joined).toContain('fence')
    expect(rows.every(row => visibleWidth(row) <= 20)).toBe(true)
    result.component.invalidate()
  })

  it('contains Markdown paint failures at the selected text leaf', () => {
    const failing = new Proxy(colors, {
      get: (target, key) => key === 'mdHeading' ? () => { throw new Error('markdown failed') } : Reflect.get(target, key),
    }) as unknown as MayflySemanticColors
    const error = compiled(ui.markdown('# heading'), fixture({ colors: failing }).options)
    expect(error.component.render(20).join('')).toContain('markdown failed')

    const unknown = new Proxy(colors, {
      get: (target, key) => key === 'mdHeading' ? () => { throw 'markdown failed' } : Reflect.get(target, key),
    }) as unknown as MayflySemanticColors
    const rows = compiled(ui.markdown('# heading'), fixture({ colors: unknown }).options).component.render(20)
    expect(rows.join('')).toContain('unknown')
  })

  it('renders all surface chrome content, rich emphasis, and explicit stack sizing', () => {
    const { options } = fixture()
    const tree = ui.stack.row([
      ui.child(ui.surface({ title: 'Title', subtitle: 'Subtitle', badges: [{ text: 'Badge', styles: ['strong'] }], padding: 1, child: ui.richText([{ text: 'Body', styles: ['strong'] }]), footer: ui.text('Footer') }), { basis: 'auto', grow: 1, shrink: 0, minSize: 2, maxSize: 100 }),
      ui.child(ui.text('hidden'), { when: { maxWidth: 10, minHeight: 30 } }),
    ], { align: 'end' })
    const rows = compiled(tree, options).component.render(80)
    expect(rows.join('\n')).toContain('Title')
    expect(rows.join('\n')).toContain('Subtitle')
    expect(rows.join('\n')).toContain('Badge')
    expect(rows.join('\n')).toContain('Body')
    expect(rows.join('\n')).toContain('Footer')
    expect(rows.join('\n')).not.toContain('hidden')
  })

  it('renders overlay chrome as one closed core-owned frame at wide and degenerate widths', () => {
    const overlay = compiled(ui.surface({
      chrome: 'overlay',
      title: 'Details',
      padding: 1,
      child: ui.text('body'),
    }), fixture().options)
    expect(overlay.component.render(20).map(stripTerminalSequences)).toEqual([
      '━━━━━━━━━━━━━━━━━━━━',
      '  Details',
      '',
      '  body              ',
    ])
    expect(overlay.component.render(8).map(stripTerminalSequences)).toEqual([
      '━━━━━━━━',
      '  Detai…',
      '',
      '  body  ',
    ])
    // Double-rule surface chrome has no side borders: flush by default, explicit padding adds horizontal gutter.
    expect(compiled(ui.surface({ chrome: 'surface', title: 'Inline', child: ui.text('body') }), fixture().options).component.render(12).map(stripTerminalSequences)).toEqual([
      '─ Inline ───',
      'body        ',
      '────────────',
    ])
    expect(compiled(ui.surface({ chrome: 'surface', title: 'Inline', padding: 1, child: ui.text('body') }), fixture().options).component.render(12).map(stripTerminalSequences)).toEqual([
      '─ Inline ───',
      ' body       ',
      '────────────',
    ])
    expect(() => overlay.component.invalidate()).not.toThrow()

    // Degenerate widths keep the panel chrome fitted and never throw.
    const degenerate = compiled(ui.surface({ chrome: 'overlay', title: 'Details', padding: 2, child: ui.text('x') }), fixture().options)
    for (const width of [2, 1, Number.NaN]) {
      const rows = degenerate.component.render(width)
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.map(stripTerminalSequences).join('\n')).toContain('x')
      if (Number.isFinite(width)) for (const row of rows) expect(visibleWidth(stripTerminalSequences(row))).toBeLessThanOrEqual(width)
    }
  })

  it('preserves nested layout and scroll semantics inside closed overlay chrome', () => {
    const content = ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${String(index)}`)))
    const overlay = compiled(ui.surface({
      chrome: 'overlay',
      title: 'Scrollable',
      padding: 1,
      child: ui.scroll(content, { scrollbar: true }),
    }), fixture({ getViewport: () => ({ columns: 20, rows: 5 }) }).options)
    const frame = layout(overlay.component as Component, 20, 5)

    // A panel is borderless: one heavy rule over the content, no side or bottom frame.
    expect(stripTerminalSequences(frame.lines[0]!)).toBe('━━━━━━━━━━━━━━━━━━━━')
    expect(frame.lines).toHaveLength(5)
    expect(frame.lines.map(stripTerminalSequences).join('\n')).toContain('line-0')
    expect(scrollViews(frame.root)).toHaveLength(1)
    for (const width of [1, 2]) {
      const narrow = layout(overlay.component as Component, width, 5).lines
      expectLinesFit('closed overlay layout', narrow, width)
      expect(narrow.join('')).toContain('l')
    }
  })

  it('lays out alternate scroll with real start/end state and unwraps it in main mode', () => {
    const content = ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${String(index)}`)))
    for (const follow of ['none', 'start'] as const) {
      const result = compiled(ui.scroll(content, { follow, scrollbar: true }), fixture().options)
      const frame = layout(result.component as Component, 20, 3)
      const [scroll] = scrollViews(frame.root)
      expect(frame.lines.map(line => line.trimEnd())).toEqual(['line-0', 'line-1', 'line-2'])
      expect(scroll).toMatchObject({ primary: false, overscroll: 'contain', scrollTop: 0, viewportHeight: 3 })
    }

    const end = compiled(ui.scroll(content, { follow: 'end', scrollbar: true }), fixture().options)
    const endFrame = layout(end.component as Component, 20, 3)
    const [endScroll] = scrollViews(endFrame.root)
    expect(endFrame.lines.map(line => line.trimEnd())).toEqual(['line-7', 'line-8', 'line-9'])
    expect(endScroll).toMatchObject({ primary: false, overscroll: 'contain', scrollTop: 7, viewportHeight: 3 })

    const mainFixture = fixture({ screenMode: 'main' })
    const main = compiled(ui.scroll(content, { follow: 'end' }), mainFixture.options)
    expect((main.component as unknown as { root: unknown }).root).not.toBeInstanceOf(ScrollView)
    expect(main.component.render(20)).toHaveLength(10)
  })

  it('leaves passive main-mode scrolling to the outer transcript viewport', () => {
    const result = compiled(ui.scroll(ui.text('abcdefgh')), fixture({ screenMode: 'main' }).options)
    expect(result.focusTarget).toBeNull()
    expect(result.component.render(2)).toEqual(['ab', 'cd', 'ef', 'gh'])
  })

  it('keeps a hidden scroll ready for deferred admission without rendering rows', () => {
    const result = compiled(ui.stack.column([
      ui.child(ui.scroll(ui.text('hidden')), { when: { minWidth: 100 } }),
    ]), fixture({ getViewport: () => ({ columns: 40, rows: 10 }) }).options)
    expect(result.focusTarget).not.toBeNull()
    expect(result.component.render(40)).toEqual([])
  })

  it('passes stack-allocated height to a nested scroll', () => {
    const content = ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${String(index)}`)))
    const tree = ui.stack.column([
      ui.child(ui.text('header'), { basis: 1, shrink: 0 }),
      ui.child(ui.scroll(content, { follow: 'end' }), { basis: 0, grow: 1, minSize: 1 }),
    ])
    const frame = layout(compiled(tree, fixture().options).component as Component, 20, 4)
    const [scroll] = scrollViews(frame.root)
    expect(frame.lines).toEqual(['header', 'line-7', 'line-8', 'line-9'])
    expect(scroll).toMatchObject({ scrollTop: 7, viewportHeight: 3, primary: false })

    const padded = compiled(ui.surface({ padding: 1, child: ui.scroll(content, { follow: 'end' }) }), fixture().options)
    const paddedFrame = layout(padded.component as Component, 20, 3)
    const [paddedScroll] = scrollViews(paddedFrame.root)
    expect(paddedFrame.lines.join('\n')).toContain('line-7')
    expect(paddedFrame.lines.join('\n')).toContain('line-9')
    expect(paddedScroll).toMatchObject({ scrollTop: 7, viewportHeight: 3, primary: false })
  })

  it('passes responsive layout height through to a nested multiline preview', () => {
    const preview = ui.stack.column([
      ui.child(ui.scroll(ui.text('Native delivered file\nExact preview 你好 🪰'), { scrollbar: true }), { basis: 0, grow: 1, minSize: 1 }),
    ])
    const result = compiledSurface(ui.stack.row([
      ui.child(preview, { grow: 1, when: { maxWidth: 99 } }),
    ]), fixture({ contextHints: { rows: false } }).options)
    const frame = layout(result.component as Component, 80, 8)
    expect(frame.lines.slice(0, 2).map(line => line.trimEnd())).toEqual(['Native delivered file', 'Exact preview 你好 🪰'])
    expect(scrollViews(frame.root)).toHaveLength(1)
    expect(scrollViews(frame.root)[0]).toMatchObject({ viewportHeight: 8, scrollTop: 0 })
    result.surfaceRuntime.dispose()
  })

  it('lays out responsive leaf fallbacks without admitting hidden invalid content', () => {
    const f = fixture({ contextHints: { rows: false } })
    f.viewport.columns = 40
    const hidden = Object.defineProperty({ kind: 'text' }, 'content', {
      enumerable: true,
      get: () => 'must not run',
    })
    const result = compiledSurface({ kind: 'stack', direction: 'column', children: [
      { node: ui.text('first line\n第二行 🪰'), when: { maxWidth: 99 } },
      { node: hidden, when: { minWidth: 100 } },
    ] }, f.options)
    expect(layout(result.component as Component, 40, 4).lines.map(line => line.trimEnd())).toEqual(['first line', '第二行 🪰', '', ''])
    f.viewport.columns = 120
    const rejected = layout(result.component as Component, 120, 4).lines.join('\n')
    expect(rejected).toContain('must be data')
    expect(rejected).not.toContain('first line')
    f.viewport.columns = 40
    expect(layout(result.component as Component, 40, 4).lines[1]).toBe('第二行 🪰')
    result.surfaceRuntime.dispose()
  })

  it('keeps responsive direct scrolls in the native layout tree', () => {
    const f = fixture({ contextHints: { rows: false } })
    const result = compiledSurface(ui.stack.column([
      ui.child(ui.scroll(ui.text('first\nsecond\nthird'), { follow: 'end' }), { grow: 1, when: { maxWidth: 99 } }),
    ]), f.options)
    const frame = layout(result.component as Component, 80, 2)
    expect(frame.lines).toEqual(['second', 'third'])
    expect(scrollViews(frame.root)).toHaveLength(1)
    expect(scrollViews(frame.root)[0]).toMatchObject({ viewportHeight: 2, scrollTop: 1 })
    result.surfaceRuntime.dispose()
  })

  it('keeps browser detail scrolling and list visibility across its breakpoint', () => {
    const f = fixture({ contextHints: { rows: false } })
    const detail = ui.stack.column([
      ui.child(ui.text('Preview'), { basis: 1, shrink: 0 }),
      ui.child(ui.scroll(ui.text(Array.from({ length: 20 }, (_, at) => `preview ${String(at + 1)}`).join('\n'))), { basis: 0, grow: 1, minSize: 1 }),
    ])
    const result = compiledSurface(browser({ list: ui.text('Files list'), detail, narrow: 'detail' }), f.options)
    result.focusTarget!.focused = true
    const paint = (width: number): LayoutFrame => {
      f.viewport.columns = width
      f.viewport.rows = 5
      return layout(result.component as Component, width, 5)
    }
    let frame = paint(80)
    expect(frame.lines.map(line => line.trimEnd())).toEqual(['Preview', 'preview 1', 'preview 2', 'preview 3', 'preview 4'])
    expect(scrollViews(frame.root)[0]).toMatchObject({ viewportHeight: 4, scrollTop: 0 })
    result.focusTarget!.handleInput?.('\x1b[6~')
    frame = paint(80)
    expect(frame.lines.map(line => line.trimEnd())).toEqual(['Preview', 'preview 5', 'preview 6', 'preview 7', 'preview 8'])
    frame = paint(120)
    expect(frame.lines[0]).toContain('Files list')
    expect(frame.lines[0]).toContain('Preview')
    expect(frame.lines[4]).toContain('preview 4')
    expect(scrollViews(frame.root)).toHaveLength(1)
    result.focusTarget!.handleInput?.('\x1b[6~')
    expect(paint(120).lines[1]).toContain('preview 5')
    frame = paint(40)
    expect(frame.lines[0]).toBe('Preview')
    expect(frame.lines.join('\n')).not.toContain('Files list')
    expect(frame.lines[1]).toContain('preview 5')
    result.surfaceRuntime.dispose()
  })

  it.each(['none', 'end'] as const)('keeps %s-follow layout scroll intent through measurement and focus-only recompiles', follow => {
    const f = fixture({ contextHints: { rows: false } })
    const content = (count: number) => ui.scroll(ui.text(Array.from({ length: count }, (_, at) => `line-${String(at)}`).join('\n')), { follow })
    const snapshot = {
      id: 'scroll-memory', revision: 0, source: [], scope: { kind: 'app' as const, targetId: 'scroll-memory' },
      update: { reason: 'data' as const }, node: content(10),
      events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) }, definition: {},
    }
    const model = new UiSurfaceModel('scroll-memory', snapshot)
    const runtime = new MayflyUiSurfaceRuntime(model)
    const first = compiledSurface(model.node, f.options, runtime)
    first.focusTarget!.focused = true
    layout(first.component as Component, 20, 3)
    first.focusTarget!.handleInput?.('\x1b[F')
    first.focusTarget!.handleInput?.('\x1b[A')
    expect(layout(first.component as Component, 20, 3).lines).toEqual(['line-6', 'line-7', 'line-8'])
    const second = compiledSurface(model.node, f.options, runtime)
    const repaint = vi.fn()
    // Measuring with zero rows or enough room for the whole document must not replace the reader's remembered place.
    for (const height of [0, 20, 3, 20, 3, 20, 3]) renderLayoutFrame(second.component as Component, 20, height, repaint)
    expect(repaint).not.toHaveBeenCalled()
    expect(renderLayoutFrame(second.component as Component, 20, 3, repaint).lines).toEqual(['line-6', 'line-7', 'line-8'])
    second.focusTarget!.handleInput?.('\x1b[B')
    expect(repaint).toHaveBeenCalled()
    second.focusTarget!.handleInput?.('\x1b[A')
    first.focusTarget!.handleInput?.('\x1b[H')
    expect(first.component.render(20)).toEqual([])
    expect(layout(second.component as Component, 20, 3).lines[0]).toBe('line-6')
    model.receive({ ...snapshot, revision: 1, node: content(11) })
    const replacement = compiledSurface(model.node, f.options, runtime)
    let frame = layout(replacement.component as Component, 20, 3)
    expect(frame.lines[0]).toBe(follow === 'end' ? 'line-8' : 'line-0')
    scrollViews(frame.root)[0]!.scrollTo(3, { disableFollow: true })
    expect(layout(replacement.component as Component, 20, 3).lines).toEqual(['line-3', 'line-4', 'line-5'])
    const retained = compiledSurface(model.node, f.options, runtime)
    frame = layout(retained.component as Component, 20, 3)
    expect(frame.lines[0]).toBe('line-3')
    runtime.dispose()
    retained.focusTarget!.handleInput?.('\x1b[F')
    expect(retained.component.render(20)).toEqual([])
    const successor = compiledSurface(model.node, f.options, new MayflyUiSurfaceRuntime(model))
    expect(layout(successor.component as Component, 20, 3).lines[0]).toBe(follow === 'end' ? 'line-8' : 'line-0')
    successor.surfaceRuntime.dispose()
    model.dispose()
  })

  it('restores active groups and scroll bindings after a persistent compile failure', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 3 }) })
    const first = compileMayflyUiSurfaceNode(ui.stack.column([
      ui.scroll(ui.stack.column(Array.from({ length: 8 }, (_, index) => ui.text(`line-${index}`)))),
      ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }),
    ]), { ...f.options, surfaceRuntime: runtime })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.message)
    const focus = first.value.focusTarget!
    focus.focused = true
    renderLayoutFrame(first.value.component, 20, 3, () => {})
    const identity = focus.captureFocusIdentity?.()

    const failed = compileMayflyUiSurfaceNode({ kind: 'custom' }, {
      ...f.options,
      surfaceRuntime: runtime,
    })
    expect(failed.ok).toBe(false)
    expect(focus.captureFocusIdentity?.()).toEqual(identity)
    focus.handleInput?.('\x1b[6~')
    expect(renderLayoutFrame(first.value.component, 20, 3, () => {}).lines.join('\n')).toContain('line-3')
    runtime.dispose()
  })

  it('expands a focused scroll view with z and restores the surface on collapse', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 5 }) })
    const surface = compiledSurface(ui.stack.column([
      ui.scroll(ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${index}`)))),
      ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }),
    ]), f.options, runtime)
    const focus = surface.focusTarget!
    focus.focused = true

    focus.handleInput?.('z')
    const expanded = surface.component.render(20)
    expect(expanded).toHaveLength(5)
    expect(expanded.join('\n')).toContain('line-0')
    expect(expanded.join('\n')).not.toContain('Run')
    for (const row of expanded) expect(visibleWidth(stripTerminalSequences(row))).toBeLessThanOrEqual(20)

    focus.handleInput?.('\x1b[6~')
    const paged = surface.component.render(20)
    expect(paged.join('\n')).toContain('line-5')
    expect(paged.join('\n')).not.toContain('line-0')
    focus.handleInput?.('x')
    expect(surface.component.render(20)).toEqual(paged)
    focus.handleInput?.('\x1b[H')
    expect(surface.component.render(20).join('\n')).toContain('line-0')
    focus.handleInput?.('\x1b[B')
    expect(surface.component.render(20).join('\n')).toContain('line-1')
    focus.handleInput?.('\x1b[A')
    expect(surface.component.render(20).join('\n')).toContain('line-0')
    focus.handleInput?.('\x1b[F')
    expect(surface.component.render(20).join('\n')).toContain('line-9')
    focus.handleInput?.('\x1b[5~')
    const repaged = surface.component.render(20)
    expect(repaged.join('\n')).toContain('line-2')
    expect(repaged.join('\n')).not.toContain('line-9')

    focus.handleInput?.('\x1b')
    expect(surface.surfaceRuntime.state.expandedKey).toBeUndefined()
    const collapsed = surface.component.render(20)
    expect(collapsed.join('\n')).toContain('line-0')

    focus.handleInput?.('z')
    expect(surface.surfaceRuntime.state.expandedKey).not.toBeUndefined()
    expect(surface.component.render(20).join('\n')).toContain('line-2')
    focus.handleInput?.('z')
    expect(surface.surfaceRuntime.state.expandedKey).toBeUndefined()
  })

  it('drops a stale expansion when the scroll view is rebound away', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 5 }) })
    const scrollNode = ui.scroll(ui.text('doc'))
    const actionsNode = ui.actions({ id: 'a', items: [{ id: 'run', label: 'Run' }] })
    const surface = compiledSurface(scrollNode, f.options, runtime)
    surface.focusTarget!.focused = true
    surface.focusTarget!.handleInput?.('z')
    expect(runtime.state.expandedKey).not.toBeUndefined()

    const rendered = compiledSurface(actionsNode, f.options, runtime)
    rendered.component.render(20)
    expect(runtime.state.expandedKey).toBeUndefined()

    compiledSurface(scrollNode, f.options, runtime).focusTarget!.handleInput?.('z')
    expect(runtime.state.expandedKey).not.toBeUndefined()
    compiledSurface(actionsNode, f.options, runtime).focusTarget!.handleInput?.('x')
    expect(runtime.state.expandedKey).toBeUndefined()
  })

  it('expands a scroll view without context hints to the plain frame', () => {
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 5 }) })
    const surface = compiled(ui.scroll(ui.stack.column(Array.from({ length: 8 }, (_, index) => ui.text(`line-${index}`)))), f.options)
    const focus = surface.focusTarget!
    focus.focused = true

    focus.handleInput?.('z')
    const rows = surface.component.render(20)
    expect(rows).toHaveLength(5)
    expect(rows.join('\n')).toContain('line-0')
    expect(rows.join('\n')).toContain('line-4')
    focus.handleInput?.('\x1b')
    expect(surface.component.render(20).join('\n')).toContain('line-0')
  })

  it('ignores z outside a focused scroll control', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 5 }) })
    const surface = compiledSurface(ui.stack.column([
      ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }),
      ui.scroll(ui.text('tail')),
    ]), f.options, runtime)
    const focus = surface.focusTarget!
    focus.focused = true

    const before = surface.component.render(20)
    focus.handleInput?.('z')
    expect(surface.component.render(20)).toEqual(before)
  })

  it('degrades row stacks into MainScreen document order', () => {
    const { options } = fixture({ screenMode: 'main' })
    const result = compiled(ui.stack.row([ui.text('first'), ui.text('second'), ui.text('third')]), options)
    expect(result.component.render(20)).toEqual(['first', 'second', 'third'])
  })

  it('keeps the complete linear document in MainScreen mode', () => {
    const { options } = fixture({ screenMode: 'main', getViewport: () => ({ columns: 20, rows: 2 }) })
    const result = compiled(ui.stack.column(Array.from({ length: 30 }, (_, index) => ui.text(`line-${String(index)}`))), options)
    expect(result.component.render(20)).toHaveLength(30)
    expect(result.component.render(20).at(-1)).toBe('line-29')
  })

  it('keeps stack sizing independent of the viewport at compile time', () => {
    const current = { columns: 40, rows: 20 }
    const { options } = fixture({ getViewport: () => current })
    const result = compiled(ui.stack.row([
      ui.child(ui.divider(), { basis: 80, shrink: 0 }),
      ui.child(ui.divider(), { basis: 40, shrink: 0 }),
    ]), options)
    current.columns = 120
    expect(visibleWidth(result.component.render(120)[0]!)).toBe(120)
  })

  it('uses one roving focus target, skips disabled controls, and keeps Tab inside one group', () => {
    const { options, events } = fixture()
    const result = compiled(ui.actions({ id: 'actions', items: [{ id: 'one', label: 'One' }, { id: 'disabled', label: 'Disabled', disabled: true }, { id: 'three', label: 'Three' }] }), options)
    const focus = result.focusTarget!
    expect(focus).toBe(result.component)
    focus.focused = true
    expect(focus.render(40).join('')).toContain(CURSOR_MARKER)
    focus.handleInput?.('\t')
    focus.handleInput?.('\x1b[C')
    focus.handleInput?.('\r')
    expect(events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'three', actionId: 'three' }])
    focus.handleInput?.('\x1b[Z')
    focus.handleInput?.('\x1b[D')
    focus.handleInput?.(' ')
    expect(events.at(-1)).toEqual({ kind: 'activate', pagePath: [], controlId: 'one', actionId: 'one' })
  })

  it('emits the Nth visible row event on numbered lists and renders N. labels', () => {
    const { options, events } = fixture()
    const result = compiled(ui.list({ id: 'pick', role: 'browse', numbered: true, selectedIds: [], items: [
      { id: 'one', label: 'One' }, { id: 'two', label: 'Two' }, { id: 'three', label: 'Three' },
    ] }), options)
    const focus = result.focusTarget!
    focus.focused = true
    const frame = focus.render(60).join('\n')
    expect(stripTerminalSequences(frame)).toContain('1. One')
    expect(frame).toContain('2. Two')
    expect(frame).toContain('3. Three')
    focus.handleInput?.('2')
    expect(events).toEqual([{ kind: 'selection-accept', pagePath: [], controlId: 'pick', selectedIds: ['two'] }])
    focus.handleInput?.('9')
    expect(events).toHaveLength(1)
    focus.handleInput?.('x')
    expect(events).toHaveLength(1)
  })

  it('toggles the Nth row on numbered multi-select lists', () => {
    const { options, events } = fixture()
    const result = compiled(ui.list({ id: 'pick', role: 'choose', mode: 'multiple', numbered: true, selectedIds: ['one'], items: [
      { id: 'one', label: 'One' }, { id: 'two', label: 'Two' }, { id: 'three', label: 'Three' },
    ] }), options)
    const focus = result.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('2')
    expect(events).toEqual([{ kind: 'selection-toggle', pagePath: [], controlId: 'pick', selectedIds: ['one', 'two'] }])
    focus.handleInput?.('1')
    expect(events.at(-1)).toEqual({ kind: 'selection-toggle', pagePath: [], controlId: 'pick', selectedIds: [] })
  })

  it('routes digits to the filter while a numbered filterable list is searching', async () => {
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.list({ id: 'pick', role: 'choose', numbered: true, filterable: true, selectedIds: [], items: [
        { id: 'one', label: 'One' }, { id: 'two', label: 'Two 2' },
      ] }),
      events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
      definition: {},
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('/')
    focus.handleInput?.('2')
    expect(events).toEqual([])
    expect(model.choice({ pagePath: [], controlId: 'pick' })?.query).toBe('2')
    focus.handleInput?.('\x1b')
    focus.handleInput?.('1')
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ kind: 'selection-accept', controlId: 'pick', selectedIds: ['two'] })
    model.dispose()
  })

  it('reconciles focus deterministically when a responsive child disappears', () => {
    const { options, events, viewport } = fixture()
    const tree = ui.stack.row([
      ui.child(ui.actions({ id: 'left', items: [{ id: 'left-action', label: 'Left' }] })),
      ui.child(ui.actions({ id: 'right', items: [{ id: 'right-action', label: 'Right' }] }), { when: { minWidth: 60 } }),
    ])
    const result = compiled(tree, options)
    const focus = result.focusTarget!
    focus.focused = true
    focus.render(80)
    focus.handleInput?.('\t')
    viewport.columns = 40
    focus.render(40)
    focus.handleInput?.('\r')
    expect(events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'left-action', actionId: 'left-action' }])
  })

  it('evaluates every viewport boundary against the live pane snapshot', () => {
    const { options, viewport } = fixture()
    const tree = ui.stack.column([
      ui.child(ui.text('bounded'), { when: { minWidth: 70, maxWidth: 90, minHeight: 10, maxHeight: 30 } }),
    ])
    expect(compiled(tree, options).component.render(80)).toEqual(['bounded'])
    viewport.rows = 31
    expect(compiled(tree, options).component.render(80)).toEqual([])
  })

  it('uses the height allocated by the layout engine for responsive children', () => {
    const { options } = fixture({ getViewport: () => ({ columns: 80, rows: 99 }) })
    const tree = ui.stack.column([
      ui.child(ui.text('short'), { when: { maxHeight: 9 } }),
      ui.child(ui.text('tall'), { when: { minHeight: 10 } }),
    ])
    expect(layout(compiled(tree, options).component as Component, 80, 9).lines).toContain('short')
    expect(layout(compiled(tree, options).component as Component, 80, 9).lines).not.toContain('tall')
    expect(layout(compiled(tree, options).component as Component, 80, 10).lines).toContain('tall')

    const responsive = compiled(ui.stack.column([
      ui.child(ui.actions({ id: 'short-actions', items: [{ id: 'short-action', label: 'Short action' }] }), { when: { maxHeight: 9 } }),
      ui.child(ui.actions({ id: 'tall-actions', items: [{ id: 'tall-action', label: 'Tall action' }] }), { when: { minHeight: 10 } }),
    ]), options)
    responsive.focusTarget!.focused = true
    const shortFrame = layout(responsive.component as Component, 80, 9).lines.join('')
    expect(shortFrame).toContain('Short action')
    expect(shortFrame.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
  })

  it('retains a structural focus target when every control starts hidden', () => {
    const { options, viewport } = fixture()
    viewport.columns = 40
    const result = compiled(ui.stack.column([ui.child(ui.actions({ id: 'later', items: [{ id: 'later-action', label: 'Later' }] }), { when: { minWidth: 60 } })]), options)
    expect(result.focusTarget).not.toBeNull()
    expect(result.component.render(40).join('')).not.toContain(CURSOR_MARKER)
    viewport.columns = 80
    result.focusTarget!.focused = true
    expect(result.component.render(80).join('').match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
    viewport.columns = 40
    expect(result.component.render(40).join('')).not.toContain(CURSOR_MARKER)
    viewport.columns = 80
    expect(result.component.render(80).join('').match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
  })

  it('preserves the roving index across overlay-style focused false -> true', () => {
    const { options, events } = fixture()
    const focus = compiled(ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }), options).focusTarget!
    focus.focused = true
    // ] switches the tab immediately; focus stays on the moved tab across unfocused/refocused frames.
    focus.handleInput?.(']')
    focus.focused = false
    expect(focus.render(20).join('')).toContain('\x1b[7m')
    focus.focused = true
    expect(focus.render(20).join('')).toContain('\x1b[7m')
    focus.handleInput?.('\r')
    expect(events).toEqual([{ kind: 'tab-change', pagePath: [], controlId: 'tabs', tabId: 'b' }])
  })

  it('keeps TokenLedger nested-tab focus through tree and item reorder', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture()
    const first = compileMayflyUiSurfaceNode(ui.stack.column([
      ui.tabs({ id: 'ledger-view', activeId: 'projects', items: [
        { id: 'overview', label: 'Overview' },
        { id: 'projects', label: 'Projects' },
      ] }),
      ui.surface({ child: ui.stack.column([
        ui.text('usage ledger'),
        ui.tabs({ id: 'metric-view', activeId: 'cost', items: [
          { id: 'tokens', label: 'Tokens' },
          { id: 'cost', label: 'Cost' },
        ] }),
      ]) }),
    ]), { ...f.options, surfaceRuntime: runtime })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.message)
    const stale = first.value.focusTarget!
    stale.focused = true
    first.value.component.render(80)
    stale.handleInput?.('\r')
    stale.handleInput?.('[')

    const reordered = compileMayflyUiSurfaceNode(ui.stack.column([
      ui.surface({ child: ui.stack.column([
        ui.tabs({ id: 'metric-view', activeId: 'tokens', items: [
          { id: 'cost', label: 'Cost' },
          { id: 'tokens', label: 'Tokens' },
        ] }),
        ui.text('usage ledger'),
      ]) }),
      ui.tabs({ id: 'ledger-view', activeId: 'overview', items: [
        { id: 'projects', label: 'Projects' },
        { id: 'overview', label: 'Overview' },
      ] }),
    ]), { ...f.options, surfaceRuntime: runtime })
    expect(reordered.ok).toBe(true)
    if (!reordered.ok) throw new Error(reordered.message)
    const target = reordered.value.focusTarget!
    target.focused = true
    const rows = reordered.value.component.render(80).join('')
    // The active tab is an inverse chip, independent of focus; focus itself is restored by identity.
    expect(rows).toContain('\x1b[7m')
    expect(target.captureFocusIdentity?.()).toMatchObject({ controlId: 'metric-view', itemId: 'tokens' })
    target.handleInput?.('[')
    expect(f.events).toEqual([
      { kind: 'tab-change', pagePath: [], controlId: 'metric-view', tabId: 'tokens' },
      { kind: 'tab-change', pagePath: [], controlId: 'metric-view', tabId: 'cost' },
    ])
    stale.handleInput?.('\r')
    expect(f.events).toHaveLength(2)
  })

  it('restores responsive focus by semantic id but forgets controls that are removed', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture()
    const tree = (disabled = false) => ui.stack.column([
      ui.child(ui.tabs({ id: 'modes', activeId: 'a', items: [
        { id: 'a', label: 'Alpha' },
        { id: 'b', label: 'Beta', disabled },
      ] }), { when: { minWidth: 60 } }),
      ui.actions({ id: 'fallback', items: [{ id: 'fallback', label: 'Fallback' }] }),
    ])
    const first = compileMayflyUiSurfaceNode(tree(), { ...f.options, surfaceRuntime: runtime })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.message)
    const firstFocus = first.value.focusTarget!
    firstFocus.focused = true
    firstFocus.handleInput?.(']')
    expect(f.events.at(-1)).toEqual({ kind: 'tab-change', pagePath: [], controlId: 'modes', tabId: 'b' })

    f.viewport.columns = 40
    first.value.component.render(40)
    firstFocus.handleInput?.('\r')
    expect(f.events.at(-1)).toEqual({ kind: 'activate', pagePath: [], controlId: 'fallback', actionId: 'fallback' })

    f.viewport.columns = 80
    first.value.component.render(80)
    expect(firstFocus.captureFocusIdentity?.()).toMatchObject({ controlId: 'modes', itemId: 'b' })

    f.viewport.columns = 40
    first.value.component.render(40)
    const removed = compileMayflyUiSurfaceNode(tree(true), { ...f.options, surfaceRuntime: runtime })
    expect(removed.ok).toBe(true)
    if (!removed.ok) throw new Error(removed.message)
    removed.value.focusTarget!.focused = true
    removed.value.component.render(40)
    removed.value.focusTarget!.handleInput?.('\r')
    expect(f.events.at(-1)).toEqual({ kind: 'activate', pagePath: [], controlId: 'fallback', actionId: 'fallback' })

    const restored = compileMayflyUiSurfaceNode(tree(), { ...f.options, surfaceRuntime: runtime })
    expect(restored.ok).toBe(true)
    if (!restored.ok) throw new Error(restored.message)
    f.viewport.columns = 80
    restored.value.component.render(80)
    restored.value.focusTarget!.focused = true
    restored.value.focusTarget!.handleInput?.('\r')
    expect(f.events.at(-1)).toEqual({ kind: 'activate', pagePath: [], controlId: 'fallback', actionId: 'fallback' })
  })

  it('switches tabs with [/] from content and lands inside the new tab', async () => {
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.stack.column([
        ui.tabs({ id: 'pages', activeId: 'one', items: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }, { id: 'three', label: 'Three' }] }),
        ui.child(ui.list({ id: 'first', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'Alpha' }] }), { tab: { controlId: 'pages', itemId: 'one' } }),
        ui.child(ui.list({ id: 'second', role: 'browse', selectedIds: [], items: [{ id: 'b', label: 'Beta' }] }), { tab: { controlId: 'pages', itemId: 'two' } }),
        ui.child(ui.form({ id: 'note', fields: [
          { kind: 'select', id: 'effort', label: 'Effort', value: 'low', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High' }] },
          { kind: 'input', id: 'text', label: 'Text', value: '' },
        ] }), { tab: { controlId: 'pages', itemId: 'two' } }),
        ui.child(ui.text('nothing'), { tab: { controlId: 'pages', itemId: 'three' } }),
        ui.actions({ id: 'page-actions', items: [{ id: 'go', label: 'Go' }] }),
      ]),
      events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
      definition: { onEvent: {} },
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(80)
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'first', itemId: 'a' })
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('two')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'second', itemId: 'b' })
    expect(result.value.component.render(80).join('\n')).toContain('Beta')
    await vi.waitFor(() => expect(events).toContainEqual({ kind: 'tab-change', pagePath: [], controlId: 'pages', tabId: 'two' }))
    focus.handleInput?.('[')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('one')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'first', itemId: 'a' })
    focus.handleInput?.('\x1b[Z')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'pages', itemId: 'one' })
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('two')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'pages', itemId: 'two' })
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'second', itemId: 'b' })
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('three')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'go' })
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('three')
    focus.handleInput?.('[')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('two')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'second', itemId: 'b' })
    focus.handleInput?.('\x1b[Z')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'pages', itemId: 'two' })
    focus.handleInput?.('\t')
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'effort' })
    focus.handleInput?.('\r')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'effort', editing: true })
    expect(result.value.component.render(80).join('\n')).toContain('● Low')
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('two')
    focus.handleInput?.('\x1b')
    focus.handleInput?.('\x1b[B')
    focus.handleInput?.('x')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'text', editing: true })
    focus.handleInput?.('[')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('two')
    focus.handleInput?.('\x1b')
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'go' })
    focus.handleInput?.(']')
    expect(model.activeTab({ pagePath: [], controlId: 'pages' })).toBe('three')
    model.dispose()
  })

  it('keeps a picker with no options collapsed', () => {
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.form({ id: 'form', fields: [{ kind: 'select', id: 'pick', label: 'Pick', value: null, options: [] }] }),
      events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
      definition: { onEvent: {} },
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(40)
    focus.handleInput?.('\r')
    const frame = result.value.component.render(40).join('\n')
    expect(stripTerminalSequences(frame)).toContain('Pick: Choose…')
    model.dispose()
  })

  it('keeps alt+arrows a no-op off tabbed pages', () => {
    const f = fixture()
    const plain = compiledSurface(ui.actions({ id: 'commands', items: [{ id: 'go', label: 'Go' }] }), f.options)
    plain.focusTarget!.focused = true
    plain.focusTarget!.handleInput?.('\x1b[1;3D')
    plain.focusTarget!.handleInput?.('\x1b[1;3C')
    expect(f.events).toHaveLength(0)
  })

  it('does not admit a responsive subtree until it becomes visible', () => {
    const f = fixture({ screenMode: 'main' })
    f.viewport.columns = 40
    const hidden = Object.defineProperty({ kind: 'text' }, 'content', {
      enumerable: true,
      get: () => 'must not run',
    })
    const result = compiled({
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'text', content: 'always' } },
        { node: hidden, when: { minWidth: 80 } },
      ],
    }, f.options)
    result.component.invalidate()
    expect(result.component.render(40).join('\n')).toContain('always')
    expect(result.component.render(40).join('\n')).not.toContain('rejected')

    f.viewport.columns = 100
    expect(result.component.render(100).join('\n')).toContain('must be data')
    expect(result.component.render(100).join('\n')).toContain('must be data')
  })

  it('owns editor state created by a deferred responsive form', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const editors: MayflyEditor[] = []
    const f = fixture({
      screenMode: 'main',
      components: {
        ...components,
        createEditor: () => {
          const editor = createTestEditor()
          editors.push(editor)
          return editor
        },
      } as MayflyComponents,
    })
    f.viewport.columns = 40
    const result = compiledSurface(ui.stack.column([
      ui.child(ui.form({ id: 'deferred-form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }), { when: { minWidth: 80 } }),
    ]), f.options, runtime)
    result.component.render(40)
    expect(editors).toHaveLength(0)

    f.viewport.columns = 100
    result.component.render(100)
    // A field builds its editor when it holds focus.
    expect(editors).toHaveLength(0)
    runtime.admit(result.node)
    result.focusTarget!.focused = true
    result.component.render(100)
    expect(editors).toHaveLength(1)
    result.focusTarget!.handleInput?.('\r')
    result.component.render(100)
    expect(editors[0]!.focused).toBe(true)

    runtime.dispose()
    expect(editors[0]!.focused).toBe(false)
  })

  it('keeps text editing and cursor position through draft recompilation', () => {
    const form = ui.form({ id: 'form', fields: [
      { kind: 'input', id: 'name', label: 'Name', value: 'Ada' },
      { kind: 'input', id: 'other', label: 'Other', value: '' },
    ] })
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' }, node: form,
      events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
      definition: {},
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    model.focusControl({ pagePath: [], controlId: 'name' })
    const options = fixture().options
    const compile = () => {
      const result = compiledSurface(model.node!, options, runtime)
      result.focusTarget!.focused = true
      result.component.render(80)
      return result.focusTarget!
    }
    let focus = compile()
    focus.handleInput?.('\r')
    focus.handleInput?.('\x1b[D')
    focus.handleInput?.('\x7f')
    expect(model.form({ pagePath: [], formId: 'form' })!.fields.name!.value).toBe('Aa')

    focus = compile()
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'name', editing: true })
    focus.handleInput?.('x')
    expect(model.form({ pagePath: [], formId: 'form' })!.fields.name!.value).toBe('Axa')
    focus = compile()
    focus.handleInput?.('\x7f')
    focus = compile()
    focus.handleInput?.('\x7f')
    expect(model.form({ pagePath: [], formId: 'form' })!.fields.name!.value).toBe('a')
    focus = compile()
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'name', editing: true })
    focus.handleInput?.('\t')
    expect(compile().captureFocusIdentity?.()).toMatchObject({ controlId: 'other' })
    expect(runtime.state.editingKey).toBeUndefined()

    model.focusControl({ pagePath: [], controlId: 'name' })
    focus = compile()
    focus.handleInput?.('\r')
    model.focusControl({ pagePath: [], controlId: 'other' })
    focus = compile()
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'other' })
    expect(runtime.state.editingKey).toBeUndefined()
    runtime.dispose()
    model.dispose()
  })

  it('fences editor callbacks and every compiled facade across runtime generations', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const editors: MayflyEditor[] = []
    const localComponents = {
      ...components,
      createEditor: () => {
        const editor = createTestEditor()
        editors.push(editor)
        return editor
      },
    } as MayflyComponents
    const f = fixture({ components: localComponents })
    const input = { kind: 'input' as const, id: 'value', label: 'Value', value: '', placeholder: 'Type here' }
    const form = ui.form({ id: 'form', fields: [input] })
    const first = compiledSurface(form, f.options, runtime)
    const focus = first.focusTarget!
    focus.focused = true
    focus.render(40)
    expect(editors).toHaveLength(1)
    const editor = editors[0]!
    editor.submit()
    focus.handleInput?.('\x00')
    focus.handleInput?.('\x1b[200~pasted\x1b[201~')
    expect(editor.getExpandedText()).toBe('pasted')
    editor.submit()
    focus.handleInput?.(' typed')
    expect(editor.getExpandedText()).toBe(' typed')
    editor.submit()
    focus.handleInput?.('\r')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'value', editing: true })

    const staleChange = editor.onChange!
    const staleSubmit = editor.onSubmit!
    const refreshed = compileMayflyUiSurfaceNode(form, { ...f.options, surfaceRuntime: runtime })
    expect(refreshed.ok).toBe(true)
    if (!refreshed.ok) throw new Error(refreshed.message)
    refreshed.value.component.render(40)
    staleChange('stale')
    staleSubmit('stale')
    expect(editor.getExpandedText()).toBe('')
    runtime.state.setEditing(undefined)
    editor.onSubmit?.('fresh')

    const secondForm = ui.form({ id: 'other-form', fields: [{ kind: 'input', id: 'other-value', label: 'Other', value: '' }] })
    const second = compileMayflyUiSurfaceNode(secondForm, { ...f.options, surfaceRuntime: runtime })
    expect(second).toMatchObject({ ok: true })
    if (!second.ok) throw new Error(second.message)
    second.value.component.render(40)
    expect(editors).toHaveLength(2)

    const selectForm = ui.form({ id: 'form', fields: [{ kind: 'select', id: 'value', label: 'Value', value: null, options: [] }] })
    const replaced = compileMayflyUiSurfaceNode(selectForm, { ...f.options, surfaceRuntime: runtime })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) throw new Error(replaced.message)
    expect(editor.onChange).toBeUndefined()
    expect(editor.onSubmit).toBeUndefined()

    expect(runtime.pagePath({})).toEqual([])
    expect(runtime.search(ui.list({ id: 'search', role: 'browse', selectedIds: [], items: [] })).text).toBe('')
    const state = runtime.state
    expect(state.field(input, 'missing').value).toBe('')
    state.setValue('missing', 'ignored')
    const select = { kind: 'select' as const, id: 'select', label: 'Select', value: null, options: [] }
    state.beginSelectEditing(select, 'missing')
    state.beginSelectEditing({ ...select, options: [{ id: 'a', label: 'A' }] }, 'missing')
    expect(state.finishSelectEditing(select, 'missing', false)).toBeNull()
    const list = ui.list({ id: 'list', role: 'browse', selectedIds: [], items: [] })
    for (const movement of ['home', 'end', 'up', 'down', 'page-up', 'page-down'] as const) {
      expect(runtime.moveList(list, movement, 5)).toBeUndefined()
    }

    expect(refreshed.value.focusTarget!.restoreFocusIdentity?.({ controlId: 'missing' })).toBe(false)
    runtime.deactivate()
    expect(state.controls()).toEqual([])
    expect(state.allControls()).toEqual([])
    expect(() => state.textEditor(input, 'missing')).toThrow('inactive')
    runtime.dispose()
    runtime.dispose()
    runtime.deactivate()
    expect(() => state.emit({ kind: 'dismiss', pagePath: [] })).not.toThrow()
    const stale = refreshed.value.focusTarget!
    stale.focused = true
    expect(stale.captureFocusIdentity?.()).toBeUndefined()
    expect(stale.restoreFocusIdentity?.({ controlId: 'value' })).toBe(false)
    expect((stale as unknown as { [LAYOUT_NODE](): LayoutNode })[LAYOUT_NODE]()).toEqual({ type: 'vstack', entries: [], gap: 0, align: 'stretch' })
    expect(stale.render(40)).toEqual([])
    expect(() => stale.handleInput?.('x')).not.toThrow()
    expect(() => stale.invalidate()).not.toThrow()
    const disposedCompile = compileMayflyUiSurfaceNode(form, { ...f.options, surfaceRuntime: runtime })
    expect(disposedCompile).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
  })

  it('restores the owning nested tab group by semantic identity', () => {
    const result = compiledSurface(ui.stack.column([
      ui.tabs({ id: 'outer', activeId: 'one', items: [{ id: 'one', label: 'One' }] }),
      ui.child(ui.tabs({ id: 'inner', activeId: 'a', items: [{ id: 'a', label: 'A' }] }), { tab: { controlId: 'outer', itemId: 'one' } }),
    ]), fixture().options)
    expect(result.focusTarget!.restoreFocusIdentity?.({ controlId: 'missing' })).toBe(false)
    expect(result.focusTarget!.restoreFocusIdentity?.({ controlId: 'inner', itemId: 'a', pagePath: [{ controlId: 'outer', itemId: 'one' }], tabControlId: 'inner' })).toBe(true)
    expect(result.focusTarget!.captureFocusIdentity?.()).toMatchObject({ controlId: 'inner', tabControlId: 'inner' })
  })

  it('evicts active and editor-free field kinds through the same registration key', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const editors: MayflyEditor[] = []
    const f = fixture({ components: { ...components, createEditor: () => {
      const editor = createTestEditor()
      editors.push(editor)
      return editor
    } } as MayflyComponents })
    const input = compiledSurface(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'value', label: 'Value', value: '' }] }), f.options, runtime)
    input.focusTarget!.focused = true
    input.focusTarget!.handleInput?.('\r')
    input.component.render(40)
    expect(runtime.state.editingKey).toBeDefined()
    const select = compileMayflyUiSurfaceNode(ui.form({ id: 'form', fields: [{ kind: 'select', id: 'value', label: 'Value', value: null, options: [] }] }), { ...f.options, surfaceRuntime: runtime })
    expect(select.ok).toBe(true)
    expect(editors[0]!.onChange).toBeUndefined()
    expect(runtime.state.editingKey).toBeUndefined()
    const toggle = compileMayflyUiSurfaceNode(ui.form({ id: 'form', fields: [{ kind: 'toggle', id: 'value', label: 'Value', value: false }] }), { ...f.options, surfaceRuntime: runtime })
    expect(toggle.ok).toBe(true)
    runtime.dispose()
  })

  it('ends editing when an otherwise cached field leaves the current tree', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture()
    const input = compiledSurface(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'value', label: 'Value', value: '' }] }), f.options, runtime)
    input.focusTarget!.focused = true
    input.focusTarget!.handleInput?.('\r')
    expect(runtime.state.editingKey).toBeDefined()
    const passive = compileMayflyUiSurfaceNode(ui.text('passive'), { ...f.options, surfaceRuntime: runtime })
    expect(passive.ok).toBe(true)
    expect(runtime.state.editingKey).toBeUndefined()
    runtime.dispose()
  })

  it('renders multiline fields through finite and non-finite internal width offers', () => {
    const editor = createTestEditor()
    editor.renderContent = (width: number) => ['first', 'second'].map(row => truncateToWidth(row, width))
    const result = compiled(ui.form({ id: 'form', fields: [{ kind: 'textarea', id: 'notes', label: 'Notes', value: '' }] }), fixture({
      components: { ...components, createEditor: () => editor } as MayflyComponents,
    }).options)
    // The editor's rows show while the field is edited.
    result.focusTarget!.focused = true
    result.focusTarget!.handleInput?.('\r')
    const root = (result.component as unknown as { root: Component }).root
    expect(root.render(Number.NaN)).not.toEqual([])
    expect(root.render(40).join('\n')).toContain('second')
  })

  it('contains no-interaction empty list, select, passive, and tab edge input', () => {
    const emptyFixture = fixture()
    const empty = compiledSurface(ui.list({ id: 'empty', role: 'choose', filterable: true, selectedIds: [], items: [] }), emptyFixture.options)
    empty.focusTarget!.focused = true
    expect(empty.component.render(40)).toEqual([])
    empty.focusTarget!.handleInput?.('/')
    empty.focusTarget!.handleInput?.('\r')
    expect(emptyFixture.events.at(-1)).toEqual({ kind: 'selection-accept', pagePath: [], controlId: 'empty', selectedIds: [] })

    const select = compiledSurface(ui.form({ id: 'form', fields: [{ kind: 'select', id: 'value', label: 'Value', value: null, options: [] }] }), fixture().options)
    select.focusTarget!.focused = true
    select.focusTarget!.handleInput?.('x')
    select.focusTarget!.handleInput?.('\r')
    select.focusTarget!.handleInput?.('x')
    select.focusTarget!.handleInput?.('\x1b[C')

    const tabs = compiledSurface(ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }), fixture().options)
    tabs.focusTarget!.focused = true
    tabs.focusTarget!.handleInput?.('\x1b[D')
    tabs.focusTarget!.handleInput?.('\x1b')

    const passive = compiledSurface(ui.text('passive'), fixture().options)
    const facade = passive.component as unknown as { handleInput(data: string): void }
    facade.handleInput('\t')
    facade.handleInput('x')
  })

  it('falls back to declared tabs and discovers controls in deferred empty content', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    Object.defineProperty(runtime, 'activeTab', { value: () => undefined })
    const tabs = compiledSurface(ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }), fixture().options, runtime)
    expect(tabs.component.render(40).join('\n')).toContain('A')

    const f = fixture({ screenMode: 'main' })
    f.viewport.columns = 120
    const deferred = compiledSurface(ui.stack.column([
      ui.tabs({ id: 'pages', activeId: 'one', items: [{ id: 'one', label: 'One' }] }),
      ui.child(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'value', label: 'Value', value: '' }] }), {
        tab: { controlId: 'pages', itemId: 'one' }, when: { minWidth: 100 },
      }),
    ]), f.options)
    expect(deferred.component.render(120).join('\n')).toContain('Value')

    const hidden = compiledSurface(ui.list({
      id: 'empty', role: 'browse', selectedIds: [], items: [],
      empty: ui.stack.column([ui.child(ui.form({ id: 'hidden', fields: [{ kind: 'input', id: 'value', label: 'Value', value: '' }] }), { when: { minWidth: 100 } })]),
    }), fixture().options)
    expect(hidden.focusTarget).not.toBeNull()
    runtime.dispose()
    deferred.surfaceRuntime.dispose()
    hidden.surfaceRuntime.dispose()
  })

  it('deactivates a scroll binding when its responsive branch becomes hidden', () => {
    const f = fixture()
    f.viewport.columns = 120
    const result = compiledSurface(ui.stack.column([
      ui.child(ui.scroll(ui.text('document')), { when: { minWidth: 100 } }),
    ]), f.options)
    result.focusTarget!.focused = true
    result.component.render(120)
    f.viewport.columns = 40
    expect(result.component.render(40)).toEqual([])
    result.surfaceRuntime.dispose()
  })

  it('fences an editor shell focus request after its private runtime is disposed', () => {
    const shell = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, createTestEditor()).result
    const runtime = (shell.component as unknown as { surfaceRuntime: MayflyUiSurfaceRuntime }).surfaceRuntime
    runtime.dispose()
    expect(() => shell.focusTarget.focusEditor?.()).not.toThrow()
  })

  it('clips an oversized title and contains an invalid one', () => {
    const clipped = compileMayflyUiSurfaceNode(ui.text('body'), {
      ...fixture().options,
      title: 'x'.repeat(20_001),
      surfaceRuntime: new MayflyUiSurfaceRuntime(),
    })
    expect(clipped).toMatchObject({ ok: true })
    const result = compileMayflyUiSurfaceNode(ui.text('body'), {
      ...fixture().options,
      title: 42 as never,
      surfaceRuntime: new MayflyUiSurfaceRuntime(),
    })
    expect(result).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
  })

  it('falls back to the preferred sibling when the selected semantic control is removed', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const f = fixture()
    const tabs = (withBeta: boolean) => ui.tabs({ id: 'modes', activeId: 'a', items: [
      { id: 'a', label: 'Alpha' },
      ...(withBeta ? [{ id: 'b', label: 'Beta' }] : []),
    ] })
    const first = compileMayflyUiSurfaceNode(tabs(true), { ...f.options, surfaceRuntime: runtime })
    expect(first.ok).toBe(true)
    if (!first.ok) throw new Error(first.message)
    first.value.focusTarget!.handleInput?.('\x1b[C')
    const removed = compileMayflyUiSurfaceNode(tabs(false), { ...f.options, surfaceRuntime: runtime })
    expect(removed.ok).toBe(true)
    if (!removed.ok) throw new Error(removed.message)
    expect(removed.value.focusTarget!.captureFocusIdentity?.()).toMatchObject({ controlId: 'modes', itemId: 'a' })

    const firstSiblingRuntime = new MayflyUiSurfaceRuntime()
    const firstSiblingFixture = fixture()
    const selected = compileMayflyUiSurfaceNode(ui.actions({ id: 'commands', items: [
      { id: 'a', label: 'Alpha' },
      { id: 'b', label: 'Beta' },
    ] }), { ...firstSiblingFixture.options, surfaceRuntime: firstSiblingRuntime })
    expect(selected.ok).toBe(true)
    if (!selected.ok) throw new Error(selected.message)
    selected.value.focusTarget!.handleInput?.('\x1b[C')
    const firstSibling = compileMayflyUiSurfaceNode(ui.actions({ id: 'commands', items: [
      { id: 'a', label: 'Alpha' },
    ] }), { ...firstSiblingFixture.options, surfaceRuntime: firstSiblingRuntime })
    expect(firstSibling.ok).toBe(true)
    if (!firstSibling.ok) throw new Error(firstSibling.message)
    firstSibling.value.focusTarget!.handleInput?.('\r')
    expect(firstSiblingFixture.events.at(-1)).toEqual({ kind: 'activate', pagePath: [], controlId: 'a', actionId: 'a' })
  })

  it('evicts the oldest inactive field after the registration cache reaches 64 entries', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const editors: MayflyEditor[] = []
    const localComponents = {
      ...components,
      createEditor: () => {
        const editor = createTestEditor()
        editors.push(editor)
        return editor
      },
    } as MayflyComponents
    const f = fixture({ components: localComponents })
    const field = (index: number) => ui.form({ id: 'profile', fields: [{ kind: 'input' as const, id: `field-${String(index)}`, label: `Field ${String(index)}`, value: '' }] })
    const compileField = (index: number) => {
      const result = compileMayflyUiSurfaceNode(field(index), { ...f.options, surfaceRuntime: runtime })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.message)
      result.value.focusTarget!.focused = true
      result.value.component.render(40)
    }

    compileField(0)
    for (let index = 1; index <= 64; index += 1) compileField(index)
    expect(editors).toHaveLength(65)
    const oldestInactiveEditor = editors[1]!
    compileField(0)
    expect(editors).toHaveLength(65)
    compileField(65)
    expect(editors).toHaveLength(66)
    expect(oldestInactiveEditor.onChange).toBeUndefined()
    compileField(0)
    expect(editors).toHaveLength(66)
    compileField(1)
    expect(editors).toHaveLength(67)
  })

  it('inserts its marker only after HStack composition', () => {
    const upstream = new HStack([], { gap: 1 })
    upstream.addChild({ render: () => [`> ${CURSOR_MARKER}alpha`], invalidate: () => {} }, { basis: 7 })
    upstream.addChild({ render: () => ['beta'], invalidate: () => {} }, { basis: 4 })
    expect(upstream.render(10).join('')).not.toContain('alpha')

    const { options } = fixture()
    const focus = compiled(ui.actions({ id: 'actions', items: [{ id: 'alpha', label: 'alpha' }, { id: 'beta', label: 'beta' }] }), options).focusTarget!
    focus.focused = true
    const row = focus.render(40).join('')
    expect(row).toContain('alpha')
    expect(row).toContain('beta')
    expect(row.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
  })

  it('preserves focused HStack labels in layout and subsequent direct replay', () => {
    const { options } = fixture()
    const focus = compiled(ui.actions({ id: 'actions', items: [{ id: 'alpha', label: 'alpha' }, { id: 'beta', label: 'beta' }] }), options).focusTarget!
    focus.focused = true
    const frameRow = layout(focus as Component, 40, 3).lines.join('')
    expect(frameRow).toContain('alpha')
    expect(frameRow).toContain('beta')
    expect(frameRow.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)

    const replay = focus.render(40).join('')
    expect(replay).toContain('alpha')
    expect(replay).toContain('beta')
    expect(replay.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
  })

  it('restores a stacked editor cursor without adding a label cursor', () => {
    const { options } = fixture()
    const focus = compiled(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Long label '.repeat(8), value: 'VALUE' }] }), options).focusTarget!
    focus.focused = true
    focus.render(20)
    expect(focus.restoreFocusIdentity?.({ controlId: 'name', editing: true })).toBe(true)
    const rows = focus.render(20)
    expect(rows.join('').split(CURSOR_MARKER)).toHaveLength(2)
    expect(rows.find(row => row.includes(CURSOR_MARKER))).toContain('VALUE')
  })

  it('preserves one focused editor marker in layout and subsequent direct replay', () => {
    const { options } = fixture()
    const focus = compiled(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: 'alpha' }] }), options).focusTarget!
    focus.focused = true
    for (const width of [40, 2]) {
      const frame = layout(focus as Component, width, 3).lines.join('')
      expect(frame).not.toContain('\uf8ff')
      expect(frame.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)

      const replay = focus.render(width).join('')
      expect(replay).not.toContain('\uf8ff')
      expect(replay.match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
    }
  })

  it('cannot be tricked into extra markers by canonical user text', () => {
    const { options } = fixture()
    const focus = compiled(ui.stack.column([
      ui.text(`fake \uf8ff ${CURSOR_MARKER}`),
      ui.actions({ id: 'actions', items: [{ id: 'real', label: 'Real' }] }),
    ]), options).focusTarget!
    focus.focused = true
    expect(focus.render(40).join('').match(new RegExp(CURSOR_MARKER, 'gu'))).toHaveLength(1)
    focus.focused = false
    expect(focus.render(40).join('')).not.toContain(CURSOR_MARKER)
  })

  it('ignores unrelated keys on toggle and submit controls', () => {
    const f = fixture()
    const focus = compiled(ui.form({
      id: 'form',
      fields: [{ kind: 'toggle', id: 'enabled', label: 'Enabled', value: false }],
      submitActionId: 'Save',
    }), f.options).focusTarget!
    focus.handleInput?.('x')
    focus.handleInput?.('\x1b[B')
    focus.handleInput?.('x')
    expect(f.events).toEqual([])
  })

  it('uses rendered geometry for non-wrapping movement across control groups', () => {
    const f = fixture()
    const grid = compiled(ui.stack.column([
      ui.stack.row([
        ui.actions({ id: 'top-left', items: [{ id: 'a', label: 'A' }] }),
        ui.actions({ id: 'top-right', items: [{ id: 'b', label: 'B' }] }),
      ]),
      ui.stack.row([
        ui.actions({ id: 'bottom-left', items: [{ id: 'c', label: 'C' }] }),
        ui.actions({ id: 'bottom-right', items: [{ id: 'd', label: 'D' }] }),
      ]),
    ]), f.options).focusTarget!
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'a' })
    grid.handleInput?.('\x1b[C')
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'b' })
    grid.handleInput?.('\x1b[B')
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'd' })
    grid.handleInput?.('\x1b[D')
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'c' })
    grid.handleInput?.('\x1b[A')
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'a' })
    grid.handleInput?.('\x1b[A')
    expect(grid.captureFocusIdentity?.()).toMatchObject({ controlId: 'a' })

    const main = compiled(ui.actions({ id: 'vertical', items: [{ id: 'first', label: 'First' }, { id: 'second', label: 'Second' }] }), fixture({ screenMode: 'main' }).options).focusTarget!
    main.handleInput?.('\x1b[B')
    main.handleInput?.('\r')
    expect(main.captureFocusIdentity?.()).toMatchObject({ controlId: 'second' })

    const clippedFixture = fixture()
    clippedFixture.viewport.rows = 1
    const clipped = compiled(ui.stack.column([
      ui.actions({ id: 'visible', items: [{ id: 'visible', label: 'Visible' }] }),
      ui.actions({ id: 'clipped', items: [{ id: 'clipped', label: 'Clipped' }] }),
    ]), clippedFixture.options).focusTarget!
    clipped.handleInput?.('\x1b[B')
    expect(clipped.captureFocusIdentity?.()).toMatchObject({ controlId: 'visible' })
    expect(clipped.restoreFocusIdentity?.({ controlId: 'clipped' })).toBe(true)
    clipped.handleInput?.('\x1b[B')
    expect(clipped.captureFocusIdentity?.()).toMatchObject({ controlId: 'clipped' })
  })

  it('renders optional and disabled control variants', () => {
    const tree = ui.stack.column([
      ui.surface({ child: ui.text('bare surface') }),
      ui.scroll(ui.text('plain scroll')),
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A', count: 2 }] }),
      ui.list({ id: 'disabled-list', role: 'browse', selectedIds: [], items: [{ id: 'disabled', label: 'Disabled', disabled: true, detail: 'detail', badge: 'badge' }] }),
      ui.list({ id: 'single-list', role: 'browse', selectedIds: [], items: [{ id: 'single', label: 'Single' }] }),
      ui.list({ id: 'fallback-list', role: 'browse', selectedIds: [], items: [], empty: ui.actions({ id: 'fallback', items: [{ id: 'fallback-action', label: 'Fallback' }] }) }),
      ui.form({ id: 'form', fields: [
        { kind: 'input', id: 'input', label: 'Input', value: 'value', error: 'bad', disabled: true },
        { kind: 'toggle', id: 'enabled', label: 'Enabled', value: true },
      ] }),
      ui.actions({ id: 'actions', items: [{ id: 'go', label: 'Go' }] }),
      ui.loader({ message: 'tide', variant: 'gap' }),
      ui.progress({ label: 'done', value: 1, max: 2 }),
    ])
    const alternate = compiled(tree, fixture().options)
    expect(alternate.component.render(80).join('\n')).toContain('Fallback')

    const main = compiled(tree, fixture({ screenMode: 'main' }).options)
    expect(main.component.render(80).join('\n')).toContain('done')
  })

  it('width-scans every L2 pattern with adversarial canonical content', () => {
    for (const [adversarialIndex, { name, text }] of ADVERSARIAL.entries()) {
      const suffix = String(adversarialIndex)
      const content = text.slice(0, 700)
      const tree = ui.stack.column([
        ui.surface({ chrome: 'overlay', title: content, subtitle: content, badges: [{ text: content, tone: 'warning' }], child: ui.text(content), footer: ui.divider({ label: content }) }),
        ui.tabs({ id: `tabs-${suffix}`, activeId: 'a', items: [{ id: 'a', label: content, count: 123 }, { id: 'b', label: content }] }),
        ui.list({ id: `list-${suffix}`, role: 'choose', mode: 'multiple', selectedIds: ['a'], filter: content, items: [{ id: 'a', label: content, detail: content, detailSpans: [{ text: content, tone: 'accent', styles: ['strong'] }], badge: content, group: content }, { id: 'b', label: content }] }),
        ui.form({ id: `form-${suffix}`, fields: [{ kind: 'input', id: `field-${suffix}`, label: content, value: content, error: content }] }),
        ui.actions({ id: `actions-${suffix}`, items: [{ id: `action-${suffix}`, label: content, intent: 'danger', confirm: content }] }),
        ui.loader({ message: content, elapsedMs: 12 }),
        ui.empty({ title: content, description: content }),
        ui.progress({ label: content, value: 1, max: 3 }),
      ])
      const { options, viewport } = fixture()
      viewport.rows = 200
      const alternate = compiled(tree, options)
      alternate.focusTarget!.focused = true
      const main = compiled(tree, fixture({ screenMode: 'main', getViewport: () => ({ columns: 120, rows: 20 }) }).options)
      main.focusTarget!.focused = true
      for (const width of SCAN_WIDTHS) {
        expectLinesFit(`${name} alternate patterns`, alternate.component.render(width), width)
        expectLinesFit(`${name} layout patterns`, layout(alternate.component as Component, width, 20).lines, width)
        expectLinesFit(`${name} main patterns`, main.component.render(width), width)
      }
    }
  })

  it('renders loader frames without owning timers', () => {
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    const interval = vi.spyOn(globalThis, 'setInterval')
    try {
      const loader = compiled(ui.loader({ message: 'Loading', variant: 'gap', elapsedMs: 10 }), fixture().options)
      expect(loader.component.render(20)).toEqual(['⣾ Loading 0s'])
      loader.component.invalidate()
      expect(timeout).not.toHaveBeenCalled()
      expect(interval).not.toHaveBeenCalled()
    } finally {
      timeout.mockRestore()
      interval.mockRestore()
    }
  })

  it('returns bounded error surfaces and contains render/event sink failures', () => {
    const invalid = compileMayflyUiNode({ kind: 'custom' }, fixture().options)
    expect(invalid).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
    if (invalid.ok) throw new Error('expected failure')
    for (const width of [1, 2, 10]) {
      const rows = invalid.errorComponent.render(width)
      expect(rows.length).toBeLessThanOrEqual(3)
      expect(rows.every(row => visibleWidth(row) <= width)).toBe(true)
    }

    const unicode = compileMayflyUiNode({ kind: '界🙂' }, fixture().options)
    if (unicode.ok) throw new Error('expected failure')
    const unicodeRows = unicode.errorComponent.render(20)
    expect(unicodeRows.join('')).toContain('界🙂')
    expect(unicodeRows.every(row => visibleWidth(row) <= 20)).toBe(true)
    expect(unicode.errorComponent.render(15).every(row => visibleWidth(row) <= 15)).toBe(true)

    const boundary = compileMayflyUiNode({ kind: `${'x'.repeat(19)}界` }, fixture().options)
    if (boundary.ok) throw new Error('expected failure')
    expect(boundary.errorComponent.render(20).every(row => visibleWidth(row) <= 20)).toBe(true)

    const throwingComponents = { ...components, wrapText: () => { throw new Error('render exploded') } } as MayflyComponents
    const rendered = compiled(ui.text('safe'), fixture({ components: throwingComponents }).options).component.render(12)
    expect(rendered.join('')).toContain('render')
    expect(rendered.every(row => visibleWidth(row) <= 12)).toBe(true)

    const event = compiled(ui.actions({ id: 'a', items: [{ id: 'go', label: 'Go' }] }), fixture({ emit: () => { throw new Error('sink') } }).options).focusTarget!
    expect(() => event.handleInput?.('\r')).not.toThrow()
    event.invalidate()

    const nonErrorComponents = { ...components, wrapText: () => { throw 'non-error' } } as MayflyComponents
    expect(compiled(ui.richText([{ text: 'x' }]), fixture({ components: nonErrorComponents }).options).component.render(12).join('')).toContain('unknown')
    expect(layout(compiled(ui.richText([{ text: 'x' }]), fixture({ components: nonErrorComponents }).options).component as Component, 12, 3).lines.join('')).toContain('unknown')

    const accessorError = Object.defineProperty({}, 'message', { get: () => { throw new Error('message getter escaped') } })
    const accessorComponents = { ...components, wrapText: () => { throw accessorError } } as MayflyComponents
    expect(compiled(ui.richText([{ text: 'x' }]), fixture({ components: accessorComponents }).options).component.render(12).join('')).toContain('unknown render')

    const emptyMessageComponents = { ...components, wrapText: () => { throw new Error('   ') } } as MayflyComponents
    expect(compiled(ui.richText([{ text: 'x' }]), fixture({ components: emptyMessageComponents }).options).component.render(12).join('')).toContain('unknown render')

    const revoked = Proxy.revocable({}, {})
    const hostileComponents = { ...components, wrapText: () => { throw revoked.proxy } } as MayflyComponents
    const hostile = compiled(ui.richText([{ text: 'x' }]), fixture({ components: hostileComponents }).options)
    revoked.revoke()
    expect(hostile.component.render(12).join('')).toContain('unknown render')

    const overwideComponents = { ...components, wrapText: () => ['overwide row'] } as MayflyComponents
    expect(compiled(ui.richText([{ text: 'x' }]), fixture({ components: overwideComponents }).options).component.render(4).every(row => visibleWidth(row) <= 4)).toBe(true)

    const brokenRoot = compiled(ui.stack.column([ui.text('x')]), fixture().options).component as unknown as { root: { render: (width: number) => string[] }, render: (width: number) => string[], invalidate: () => void }
    brokenRoot.root.render = () => { throw new Error('root exploded') }
    expect(brokenRoot.render(20).join('')).toContain('root exploded')
    brokenRoot.root.render = () => { throw 'root non-error' }
    brokenRoot.invalidate()
    expect(brokenRoot.render(20).join('')).toContain('unknown')
  })

  it('contains viewport and semantic paint failures', () => {
    const brokenColors = new Proxy(colors, { get: () => { throw new Error('paint') } })
    const { options } = fixture({ colors: brokenColors, getViewport: () => { throw new Error('viewport') } })
    const result = compileMayflyUiNode({ kind: 'custom' }, options)
    expect(result.ok).toBe(false)
    if (result.ok) throw new Error('expected failure')
    expect(() => result.errorComponent.render(8)).not.toThrow()
    expect(result.errorComponent.render(8).every(row => visibleWidth(sliceByColumn(row, 0, 8, true)) <= 8)).toBe(true)
    result.errorComponent.invalidate()

    const invalidViewport = fixture({ getViewport: () => ({ columns: Number.NaN, rows: Number.POSITIVE_INFINITY }) })
    expect(compiled(ui.text('x'), invalidViewport.options).component.render(Number.NaN)).toHaveLength(1)

    const widePaint = new Proxy(colors, { get: (_target, key) => key === 'error' ? (value: string) => `${value}too-wide` : identity })
    const failed = compileMayflyUiNode({}, fixture({ colors: widePaint as MayflySemanticColors }).options)
    if (failed.ok) throw new Error('expected failure')
    expect(failed.errorComponent.render(2).every(row => visibleWidth(row) <= 2)).toBe(true)
    expect(failed.errorComponent.render(Number.NaN)).toHaveLength(3)

    const throwingViewport = fixture({ getViewport: () => { throw new Error('viewport') } })
    expect(compiled(ui.text('x'), throwingViewport.options).component.render(8)).toEqual(['x'])
  })

  it('contains compiler setup failures', () => {
    const base = fixture().options
    const options = new Proxy(base, { get: (target, key, receiver) => {
      if (key === 'getViewport') throw new Error('setup')
      return Reflect.get(target, key, receiver)
    } })
    expect(compileMayflyUiNode(ui.text('x'), options)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: 'Mayfly UI compilation failed safely' })

    expect(compileMayflyUiSurfaceNode({ kind: 'not-mayfly' }, {
      ...fixture().options,
      surfaceRuntime: new MayflyUiSurfaceRuntime(),
    })).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
  })
})

describe('compileMayflyUiSurfaceNode contextual hints', () => {
  function focusedHint(value: unknown, inputs: readonly string[] = [], overrides: Partial<MayflyUiCompilerOptions> = {}, width = 120): string {
    const result = compiledSurface(value, fixture(overrides).options)
    const focus = result.focusTarget!
    focus.focused = true
    for (const input of inputs) focus.handleInput?.(input)
    return focus.render(width).at(-1) ?? ''
  }

  it('keeps hints on focused persistent plugin surfaces only', () => {
    const action = ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] })
    const f = fixture()
    const persistent = compiledSurface(action, f.options)
    expect(persistent.component.render(80)).toHaveLength(1)
    persistent.focusTarget!.focused = true
    expect(persistent.component.render(80).at(-1)).toBe('  Enter run')

    const lane = compiledSurface(ui.surface({ chrome: 'lane', child: action }), fixture().options)
    lane.focusTarget!.focused = true
    expect(lane.component.render(80).at(-1)).toBe('  Enter run')

    const ordinary = compiled(action, f.options)
    ordinary.focusTarget!.focused = true
    expect(ordinary.component.render(80)).toHaveLength(1)
    expect(ordinary.component.render(80).join('')).not.toContain('Enter run')

    const passive = compiledSurface(ui.text('passive'), f.options)
    expect(passive.focusTarget).toBeNull()
    expect(passive.component.render(80)).toEqual(['passive'])

    const editor = createTestEditor()
    editor.setText('draft')
    const shell = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, editor).result
    shell.focusTarget.focused = true
    expect(shell.component.render(80).join('\n')).not.toContain('Enter finish')

    expect(compiledStatus(ui.text('status')).component.render(80)).toEqual(['status'])

    const replacement = compileMayflyUiSurfaceNode(ui.text('replacement'), {
      ...f.options,
      surfaceRuntime: persistent.surfaceRuntime,
    })
    expect(replacement.ok).toBe(true)
    expect(persistent.component.render(80)).toEqual([])
  })

  it('derives every navigation and activation hint from the active control state', () => {
    expect(focusedHint(ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }), [], { onUnhandledEscape: () => {} }))
      .toBe('  Enter open · [/] tabs · Esc close')
    expect(focusedHint(ui.list({ id: 'list', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })))
      .toBe('  ↑/↓ options · Enter open')
    expect(focusedHint(ui.list({ id: 'pick', role: 'choose', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })))
      .toBe('  ↑/↓ options · Enter choose')
    expect(focusedHint(ui.loader({ message: 'Working', cancelActionId: 'cancel' })))
      .toBe('  Esc cancel')
    expect(focusedHint(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] })))
      .toBe('  Enter edit')
    expect(focusedHint(ui.form({ id: 'form', fields: [{ kind: 'select', id: 'theme', label: 'Theme', value: 'dark', options: [{ id: 'dark', label: 'Dark' }] }] })))
      .toBe('  Enter pick')
    expect(focusedHint(ui.form({ id: 'form', fields: [
      { kind: 'select', id: 'theme', label: 'Theme', value: 'dark', options: [{ id: 'dark', label: 'Dark' }, { id: 'light', label: 'Light' }] },
      { kind: 'input', id: 'name', label: 'Name', value: '' },
    ] })))
      .toBe('  ↑/↓ fields · ←/→ adjust · Enter pick')
    expect(focusedHint(ui.form({ id: 'form', fields: [{ kind: 'toggle', id: 'enabled', label: 'Enabled', value: false }] })))
      .toBe('  Enter toggle')
    expect(focusedHint(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }], submitActionId: 'Save' })))
      .toBe('  Enter submit')
    expect(focusedHint(ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] })))
      .toBe('  Enter run')

    const groups = ui.stack.column([
      ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }, { id: 'stop', label: 'Stop' }] }),
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
    ])
    expect(focusedHint(groups)).toBe('  ←/→ actions · Enter run · [/] tabs')

    const scrollGroups = ui.stack.column([
      ui.scroll(ui.text('abcdefgh')),
      ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] }),
    ])
    expect(focusedHint(scrollGroups, [], { onUnhandledEscape: () => {} }))
      .toBe('  ↑/↓ scroll · z expand · Esc close')
    expect(focusedHint(scrollGroups, []))
      .toBe('  ↑/↓ scroll · z expand')
    expect(focusedHint(scrollGroups, ['z'], { onUnhandledEscape: () => {} }))
      .toBe('  ↑/↓ scroll · z collapse · Esc collapse')
  })

  it('draws a fixed-length scroll panel: no z in its hints, and the count of the rows below on its last row', () => {
    const panel = ui.scroll(ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`row-${String(index)}`))), { id: 'panel', height: 4, expandable: false, more: true })
    expect(focusedHint(panel, [], { onUnhandledEscape: () => {} })).toBe('  ↑/↓ scroll · Esc close')
    expect(focusedHint(panel, ['z'], { onUnhandledEscape: () => {} })).toBe('  ↑/↓ scroll · Esc close')
    const result = compiled(panel, fixture({ screenMode: 'alternate', getViewport: () => ({ columns: 30, rows: 12 }) }).options)
    const rows = (result.component as Component).render(30).map(stripTerminalSequences).map(row => row.trimEnd())
    // The panel draws its scrollbar beside the rows once they pass its length.
    expect(rows.slice(0, 3).map(row => row.replace(/\s+\S$/u, ''))).toEqual(['row-0', 'row-1', 'row-2'])
    expect(rows[3]).toMatch(/^↓ 7 more/u)
  })

  it('derives empty-list, passive, field, and explicit dismissal hints', () => {
    expect(focusedHint(ui.list({ id: 'empty', role: 'choose', filterable: true, selectedIds: [], items: [] }), [], { onUnhandledEscape: () => {} }))
      .toBe('  Esc close')
    expect(focusedHint(ui.list({ id: 'empty', role: 'browse', selectedIds: [], items: [] }))).toBe('')
    expect(focusedHint(ui.form({ id: 'form', fields: [
      { kind: 'toggle', id: 'one', label: 'One', value: false },
      { kind: 'toggle', id: 'two', label: 'Two', value: false },
    ] }))).toContain('fields')
    expect(focusedHint(ui.text('passive'), [], { contextHints: { focusWithoutControls: true }, onUnhandledEscape: () => {} }))
      .toContain('Esc close')
    expect(focusedHint(ui.text('passive'), [], { contextHints: { focusWithoutControls: true } })).not.toContain('Esc')
    expect(focusedHint(ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }), [], {
      contextHints: { extra: () => [{ id: 'dismiss', keys: 'D', label: 'dismiss', priority: 1000 }] },
    })).toContain('D dismiss')
  })

  it('keeps tab and multiple-list activation aligned with their hints', () => {
    const f = fixture()
    const result = compiledSurface(ui.stack.column([
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }),
      ui.list({ id: 'list', role: 'choose', mode: 'multiple', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }),
    ]), f.options)
    const focus = result.focusTarget!
    focus.focused = true

    expect(focus.render(120).at(-1)).toBe('  Enter open · [/] tabs')
    focus.handleInput?.(' ')
    expect(f.events).toEqual([])
    focus.handleInput?.('\r')
    expect(f.events).toEqual([])

    // Off the strip, `Esc` returns to it first, and that outranks the tab switch in a four-fragment row.
    expect(focus.render(120).at(-1)).toBe('  ↑/↓ options · Space toggle · Enter choose · [/] tabs · Esc back')
    focus.handleInput?.('\r')
    expect(f.events).toEqual([{ kind: 'selection-accept', pagePath: [], controlId: 'list', selectedIds: [] }])
    focus.handleInput?.(' ')
    expect(f.events.at(-1)).toEqual({ kind: 'selection-toggle', pagePath: [], controlId: 'list', selectedIds: ['a'] })
  })

  it('steps the focused list-row segment with arrow keys and reports it on acceptance', async () => {
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.list({ id: 'models', role: 'browse', selectedIds: [], items: [
        { id: 'a', label: 'Alpha', segment: { label: 'Thinking', selectedId: 'default', options: [
          { id: 'default', label: 'Default' },
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' },
        ] } },
        { id: 'b', label: 'Beta' },
      ] }),
      events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
      definition: {},
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    expect(stripTerminalSequences(focus.render(80).join('\n'))).toContain('● Thinking: Default')
    focus.handleInput?.('\x1b[C')
    focus.handleInput?.('\x1b[C')
    expect(stripTerminalSequences(focus.render(80).join('\n'))).toContain('● Thinking: High')
    focus.handleInput?.('\x1b[D')
    const choice = model.choice({ pagePath: [], controlId: 'models' })!
    expect(choiceSegment(choice, 'a')).toBe('low')
    focus.handleInput?.('\x1b[B')
    expect(stripTerminalSequences(focus.render(80).join('\n'))).toContain('○ Thinking: no choice')
    focus.handleInput?.('\x1b[C')
    focus.handleInput?.('\x1b[D')
    focus.handleInput?.('\x1b[A')
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events).toHaveLength(1))
    expect(events[0]).toMatchObject({ kind: 'selection-accept', controlId: 'models', selectedIds: ['a'], segmentId: 'low' })
    model.dispose()
  })

  it('seeds the segment strip without interaction and falls back to a generic hint label', () => {
    const list = ui.list({ id: 'models', role: 'browse', selectedIds: [], items: [
      { id: 'a', label: 'Alpha', segment: { selectedId: 'low', options: [
        { id: 'default', label: 'Default' },
        { id: 'low', label: 'Low' },
        { id: 'high', label: 'High' },
      ] } },
      { id: 'b', label: 'Beta' },
    ] })
    const f = fixture()
    const result = compiledSurface(list, f.options)
    result.focusTarget!.focused = true
    expect(stripTerminalSequences(result.component.render(80).join('\n'))).toContain('● Options: Low')
    result.focusTarget!.handleInput?.('\x1b[C')
    result.focusTarget!.handleInput?.('\x1b[D')
    expect(stripTerminalSequences(result.component.render(80).join('\n'))).toContain('● Options: Low')
    expect(focusedHint(list)).toContain('←/→ segment')
    result.surfaceRuntime.dispose()
  })

  it('submits the named action on Enter when a form declares enterSubmits', async () => {
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.stack.column([
        ui.form({ id: 'answer', enterSubmits: 'save', fields: [{ kind: 'input', id: 'value', label: 'Value', value: '' }] }),
        ui.actions({ id: 'commands', items: [{ id: 'save', label: 'Save', submit: [{ pagePath: [], formId: 'answer' }] }] }),
      ]),
      events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
      definition: {},
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('x')
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events.some(event => event.kind === 'submit')).toBe(true))
    const submit = events.find((event): event is Extract<MayflyUiEvent, { readonly kind: 'submit' }> => event.kind === 'submit')!
    expect(submit.submission.forms[0]?.fields.find(field => field.id === 'value')?.value).toBe('x')
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events.filter(event => event.kind === 'submit')).toHaveLength(2))
    model.dispose()
  })

  it('keeps Enter out of enterSubmits on a textarea while Shift+Enter and \\+Enter insert newlines and Send submits', async () => {
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.stack.column([
        ui.form({ id: 'answer', enterSubmits: 'send', fields: [{ kind: 'textarea', id: 'value', label: 'Value', value: '' }] }),
        ui.actions({ id: 'commands', items: [{ id: 'send', label: 'Send', submit: [{ pagePath: [], formId: 'answer' }] }] }),
      ]),
      events: { prepare: async (event: MayflyUiEvent) => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
      definition: {},
    })
    const f = fixture()
    const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('a')
    focus.handleInput?.('\x1b[13;2u')
    focus.handleInput?.('b\\')
    focus.handleInput?.('\r')
    focus.handleInput?.('c')
    focus.handleInput?.('\r')
    expect(events).toEqual([])
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'send' })
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events.some(event => event.kind === 'submit')).toBe(true))
    const submit = events.find((event): event is Extract<MayflyUiEvent, { readonly kind: 'submit' }> => event.kind === 'submit')!
    expect(submit.submission.forms[0]?.fields.find(field => field.id === 'value')?.value).toBe('a\nb\nc')
    model.dispose()
  })

  it('marks the invoking action busy until its reply lands', async () => {
    let release!: () => void
    let prepares = 0
    const model = new UiSurfaceModel('spec', {
      id: 'spec', revision: 0, source: [], scope: { kind: 'app', targetId: 'spec' },
      update: { reason: 'data' },
      node: ui.actions({ id: 'commands', items: [{ id: 'go', label: 'Go' }, { id: 'stay', label: 'Stay' }] }),
      events: { prepare: () => { prepares += 1; return new Promise(resolve => { release = () => resolve({ reply: { kind: 'completed' as const }, publish: () => true }) }) } },
      definition: {},
    })
    const f = fixture()
    const renderBusy = () => {
      const result = compileMayflyUiSurfaceNode(model.node!, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(model) })
      expect(result.ok).toBe(true)
      if (!result.ok) throw new Error(result.message)
      return result.value.component.render(60).join('\n')
    }
    model.invoke('go')
    expect(model.actionPending({ pagePath: [], controlId: 'go' })).toBe(true)
    model.invoke('go')
    expect(prepares).toBe(1)
    const busy = renderBusy()
    expect(busy).toContain('… Go')
    expect(busy).not.toContain('… Stay')
    release()
    await vi.waitFor(() => expect(model.actionPending({ pagePath: [], controlId: 'go' })).toBe(false))
    expect(renderBusy()).not.toContain('… Go')
    model.dispose()
  })

  it('switches hints for text editing, select adjustment, and confirmation', () => {
    const input = ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] })
    expect(focusedHint(input, ['\r'])).toBe('  Enter next · Esc done')
    const editingLayout = compiledSurface(input, fixture().options)
    editingLayout.focusTarget!.focused = true
    editingLayout.focusTarget!.handleInput?.('\r')
    expect(layout(editingLayout.component as Component, 40, 3).lines.join('')).toContain(CURSOR_MARKER)

    const textareaGroups = ui.stack.column([
      ui.form({ id: 'form', fields: [{ kind: 'textarea', id: 'notes', label: 'Notes', value: '' }] }),
      ui.actions({ id: 'commands', items: [{ id: 'save', label: 'Save' }] }),
    ])
    expect(focusedHint(textareaGroups, ['\r']))
      .toBe('  Enter next · Shift+Enter newline · Esc done')

    const submittingTextarea = ui.form({ id: 'form', enterSubmits: 'send', fields: [{ kind: 'textarea', id: 'notes', label: 'Notes', value: '' }] })
    expect(focusedHint(submittingTextarea, ['a'])).toBe('  Enter next · Shift+Enter newline · Esc done')

    const submittingInput = ui.form({ id: 'form', enterSubmits: 'send', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] })
    expect(focusedHint(submittingInput, ['a'])).toBe('  Enter submit · Esc done')

    const select = ui.form({ id: 'form', fields: [{ kind: 'select', id: 'theme', label: 'Theme', value: 'dark', options: [
      { id: 'dark', label: 'Dark' },
      { id: 'disabled', label: 'Disabled', disabled: true },
      { id: 'light', label: 'Light' },
    ] }] })
    expect(focusedHint(select, ['\r'])).toBe('  ↑/↓ options · Enter apply · Esc cancel')

    const fixedSelect = ui.form({ id: 'form', fields: [{ kind: 'select', id: 'theme', label: 'Theme', value: 'dark', options: [
      { id: 'dark', label: 'Dark' },
      { id: 'disabled', label: 'Disabled', disabled: true },
    ] }] })
    expect(focusedHint(fixedSelect, ['\r'])).toBe('  Enter apply · Esc cancel')

    const selectGroups = ui.stack.column([
      select,
      ui.actions({ id: 'commands', items: [{ id: 'save', label: 'Save' }] }),
    ])
    expect(focusedHint(selectGroups, ['\r']))
      .toBe('  ↑/↓ options · Enter apply · Esc cancel')

    const confirm = ui.actions({ id: 'commands', items: [{ id: 'delete', label: 'Delete', confirm: 'Delete?' }] })
    expect(focusedHint(confirm, ['\r'])).toBe('  Enter run')
  })

  it('fires a declared action accelerator, shows it in hints and the action row', () => {
    const f = fixture()
    const result = compiledSurface(ui.stack.column([
      ui.list({ id: 'items', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }),
      ui.actions({ id: 'commands', items: [{ id: 'stop', label: 'Stop', key: 'q' }, { id: 'close', label: 'Close' }] }),
    ]), f.options)
    const focus = result.focusTarget!
    focus.focused = true
    const rows = focus.render(120)
    expect(rows.join('\n')).toContain('(q)')
    expect(rows.at(-1)).toContain('q stop')
    focus.handleInput?.('q')
    expect(f.events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'stop', actionId: 'stop' }])
    focus.handleInput?.('x')
    expect(f.events).toHaveLength(1)
  })

  it('runs hidden actions from their accelerator without drawing or focusing them', () => {
    const f = fixture()
    const result = compiledSurface(ui.stack.column([
      ui.actions({ id: 'visible', items: [{ id: 'go', label: 'Go' }] }),
      ui.actions({ id: 'shortcuts', items: [
        { id: 'copy', label: 'Copy link', key: 'ctrl+y', hidden: true },
        { id: 'off', label: 'Turned off', key: 'ctrl+o', hidden: true, disabled: true },
        { id: 'bare', label: 'Bare', hidden: true },
      ] }),
    ]), f.options)
    const focus = result.focusTarget!
    focus.focused = true
    const rows = focus.render(80)
    expect(rows.join('\n')).toContain('Go')
    expect(rows.at(-1)).toContain('Ctrl+Y copy link')
    expect(rows.join('\n')).not.toContain('Turned off')
    expect(rows.join('\n')).not.toContain('Bare')
    focus.handleInput?.('\x19')
    expect(f.events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'copy', actionId: 'copy' }])
    focus.handleInput?.('\x0f')
    expect(f.events).toHaveLength(1)
    // The hidden action is not a focus stop: Tab keeps the only visible control.
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'go' })
  })

  it('lets text fields consume printable accelerators while keeping modifier accelerators active during editing', () => {
    const f = fixture()
    const result = compiledSurface(ui.stack.column([
      ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }),
      ui.actions({ id: 'commands', items: [{ id: 'stop', label: 'Stop', key: 'q' }, { id: 'reload', label: 'Reload', key: 'ctrl+r' }] }),
    ]), f.options)
    const focus = result.focusTarget!
    focus.focused = true
    expect(focus.render(60).at(-1)).toContain('Ctrl+R reload')
    expect(focus.render(60).at(-1)).not.toContain('Q Stop')
    focus.handleInput?.('\x12')
    expect(f.events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'reload', actionId: 'reload' }])
    focus.handleInput?.('q')
    expect(f.events).toHaveLength(1)
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'name', editing: true })
    focus.handleInput?.('\x12')
    expect(f.events).toEqual([
      { kind: 'activate', pagePath: [], controlId: 'reload', actionId: 'reload' },
      { kind: 'activate', pagePath: [], controlId: 'reload', actionId: 'reload' },
    ])
    expect(focus.render(60).join('\n')).toContain('Esc done')

    const selectFixture = fixture()
    const select = compiledSurface(ui.stack.column([
      ui.form({ id: 'form', fields: [{ kind: 'select', id: 'mode', label: 'Mode', value: null, options: [{ id: 'a', label: 'A' }] }] }),
      ui.actions({ id: 'commands', items: [{ id: 'stop', label: 'Stop', key: 'q' }] }),
    ]), selectFixture.options)
    const selectFocus = select.focusTarget!
    selectFocus.focused = true
    selectFocus.handleInput?.('q')
    expect(selectFixture.events).toHaveLength(1)
    selectFocus.handleInput?.('\r')
    selectFocus.handleInput?.('q')
    expect(selectFixture.events).toHaveLength(1)
  })

  it('filters unavailable controls and degrades through complete width-safe tokens', () => {
    const f = fixture({ onUnhandledEscape: () => {} })
    const tree = ui.stack.column([
      ui.actions({ id: 'commands', items: [
        { id: 'run', label: 'Run' },
        { id: 'disabled', label: 'Disabled', disabled: true },
        { id: 'busy', label: 'Busy', busy: true },
      ] }),
      ui.child(ui.list({ id: 'hidden', role: 'browse', selectedIds: [], items: [{ id: 'item', label: 'Item' }] }), { when: { minWidth: 100 } }),
    ])
    const result = compiledSurface(tree, f.options)
    result.focusTarget!.focused = true
    expect(result.component.render(80).at(-1)).toBe('  Enter run · Esc close')
    f.viewport.columns = 120
    expect(result.component.render(120).at(-1)).toBe('  ←/→ actions · Enter run · Esc close')

    const wideTree = ui.stack.column([
      ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }, { id: 'stop', label: 'Stop' }] }),
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
    ])
    const widths = compiledSurface(wideTree, fixture({ onUnhandledEscape: () => {} }).options)
    widths.focusTarget!.focused = true
    expect(widths.component.render(80).at(-1)).toBe('  ←/→ actions · Enter run · [/] tabs · Esc close')
    expect(widths.component.render(40).at(-1)).toBe('  Enter run · [/] tabs · Esc close')
    // Labels outrank completeness: the row sheds its least important part before any part loses its label, and the bare keys come last.
    expect(widths.component.render(30).at(-1)).toBe('  Enter run · Esc close')
    expect(widths.component.render(24).at(-1)).toBe('  Enter run · Esc close')
    expect(widths.component.render(22).at(-1)).toBe('  Enter · [/] · Esc')
    expect(widths.component.render(18).at(-1)).toBe('  Enter · Esc')
    expect(widths.component.render(8).at(-1)).toBe('  Esc')
    expect(widths.component.render(6).join('\n')).not.toContain('Ent')

    const ansiColors = new Proxy({ logoGradient: [identity] }, {
      get: (target, key) => key === 'logoGradient'
        ? target.logoGradient
        : key === 'textMuted' ? (value: string) => `\u001b[2m${value}\u001b[22m` : identity,
    }) as unknown as MayflySemanticColors
    const ansi = compiledSurface(wideTree, fixture({ colors: ansiColors, onUnhandledEscape: () => {} }).options)
    ansi.focusTarget!.focused = true
    const ansiHint = ansi.component.render(40).at(-1)!
    expect(ansiHint).toContain('\u001b[2m')
    expect(visibleWidth(ansiHint)).toBeLessThanOrEqual(40)
  })

  it('merges semantic extras by id and contains hint provider and translator failures', () => {
    const action = ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] })
    expect(focusedHint(action, [], {
      contextHints: {
        translate: key => {
          if (key === 'fallback') throw new Error('translator unavailable')
          return `translated:${key}`
        },
        extra: () => [
          { id: '', keys: 'ignored' },
          { id: 'ignored', keys: '' },
          { id: 'activate', keys: 'Ctrl+R', label: 'refresh', compact: 'R', priority: 110 },
          { id: 'activate', keys: 'Ctrl+L', label: 'launch', priority: 105 },
          { id: 'fallback', keys: 'F', label: 'fallback' },
        ],
      },
    })).toBe('  Ctrl+L translated:launch · F fallback')

    expect(focusedHint(action, [], {
      contextHints: { extra: () => { throw new Error('hint provider unavailable') } },
    })).toBe('  Enter run')

    expect(focusedHint(action, [], {
      contextHints: {
        suppressAuto: true,
        extra: () => [
          { id: 'confirm', keys: 'C', label: 'confirm', priority: 90 },
          { id: 'first', keys: 'F', priority: 80 },
          { id: 'second', keys: 'S', priority: 80 },
        ],
      },
    })).toBe('  C confirm · F · S')
  })

  it('supports automatic-hint suppression and focusable controller-only surfaces', () => {
    const action = ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] })
    expect(focusedHint(action, [], {
      contextHints: {
        suppressAuto: true,
        extra: () => [{ id: 'custom', keys: 'R', label: 'run' }],
      },
    })).toBe('  R run')
    const suppressed = compiledSurface(action, fixture({ contextHints: { suppressAuto: true } }).options)
    suppressed.focusTarget!.focused = true
    expect(suppressed.component.render(40)).toHaveLength(1)
    expect(suppressed.component.render(40).join('')).not.toContain('Enter run')

    const official = compiled(ui.text('Details'), fixture({
      contextHints: { enabled: true, focusWithoutControls: true },
      onUnhandledEscape: () => {},
    }).options)
    expect(official.focusTarget).not.toBeNull()
    official.focusTarget!.focused = true
    expect(official.component.render(40)).toEqual(['Details', '  Esc close'])

    const passive = compiledSurface(ui.text('Details'), fixture({
      contextHints: { focusWithoutControls: true },
      onUnhandledEscape: () => {},
    }).options)
    expect(passive.focusTarget).not.toBeNull()
    passive.focusTarget!.focused = true
    expect(passive.component.render(40)).toEqual(['Details', '  Esc close'])
  })

  it('keeps the hint inside overlay chrome in direct and height-bounded layout renders', () => {
    const overlay = compiledSurface(ui.surface({
      chrome: 'overlay',
      title: 'Details',
      padding: 1,
      child: ui.actions({ id: 'commands', items: [{ id: 'run', label: 'Run' }] }),
    }), fixture({ getViewport: () => ({ columns: 20, rows: 4 }), onUnhandledEscape: () => {} }).options)
    overlay.focusTarget!.focused = true

    const direct = overlay.component.render(20).map(stripTerminalSequences)
    expect(direct).toHaveLength(4)
    expect(direct.at(-2)!.trimEnd()).toBe('    Run')
    expect(direct.at(-1)!.trim()).toBe('Enter · Esc')

    const frame = layout(overlay.component as Component, 20, 4).lines.map(stripTerminalSequences)
    expect(frame).toHaveLength(4)
    expect(frame.at(-1)!.trim()).toBe('Enter · Esc')
    for (const width of SCAN_WIDTHS) {
      expectLinesFit('context hints direct', overlay.component.render(width), width)
      expectLinesFit('context hints layout', layout(overlay.component as Component, width, 4).lines, width)
    }
  })
})

describe('compileMayflyEditorShellNode', () => {
  it('reuses the injected editor through focus, input, layout, and direct rendering', () => {
    const editor = createTestEditor()
    editor.setText('draft')
    const shell = {
      kind: 'stack',
      direction: 'column',
      children: [
        { node: ui.text('before') },
        { node: { kind: 'prompt', id: 'prompt' } },
        { node: ui.actions({ id: 'actions', items: [{ id: 'apply', label: 'Apply', key: 'ctrl+r' }] }) },
      ],
    }
    const { events, result } = compiledEditorShell(shell, editor)
    expect(Object.isFrozen(result.node)).toBe(true)
    expect(result.focusTarget).toBe(result.component)
    result.focusTarget.focused = true

    for (const width of [40, 2, 1]) {
      const direct = result.component.render(width)
      expectLinesFit('editor shell direct', direct.map(row => row.replaceAll(CURSOR_MARKER, '')), width)
      const frame = layout(result.component as Component, width, 8).lines
      expectLinesFit('editor shell layout', frame.map(row => row.replaceAll(CURSOR_MARKER, '')), width)
    }
    expect(editor.focused).toBe(true)
    result.focusTarget.handleInput?.('!')
    expect(editor.getText()).toBe('draft!')

    // Tab, Shift+Tab, and Escape stay with the editor; only the modifier accelerator reaches the action.
    const forwarded = vi.spyOn(editor, 'handleInput')
    for (const key of ['\t', '\x1b[Z', '\x1b', '\r']) result.focusTarget.handleInput?.(key)
    expect(forwarded.mock.calls.map(call => call[0])).toEqual(['\t', '\x1b[Z', '\x1b', '\r'])
    result.component.render(40)
    expect(editor.focused).toBe(true)
    expect(events).toEqual([])
    result.focusTarget.handleInput?.('\x12')
    expect(events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'apply', actionId: 'apply' }])
    expect(forwarded).toHaveBeenCalledTimes(4)
    result.focusTarget.focused = false
    expect(editor.focused).toBe(false)
    result.component.invalidate()
  })

  it('delegates Tab completion to the editor whether or not the shell carries actions', () => {
    const editorOnly = createTestEditor()
    const editorOnlyInput = vi.spyOn(editorOnly, 'handleInput')
    const root = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, editorOnly).result
    root.focusTarget.focused = true
    root.component.render(40)

    root.focusTarget.handleInput?.('\t')
    root.focusTarget.handleInput?.('\x1b[Z')

    expect(editorOnlyInput).toHaveBeenNthCalledWith(1, '\t')
    expect(editorOnlyInput).toHaveBeenNthCalledWith(2, '\x1b[Z')
    expect(editorOnly.focused).toBe(true)

    const decorated = createTestEditor()
    const decoratedInput = vi.spyOn(decorated, 'handleInput')
    const shell = compiledEditorShell({
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'prompt', id: 'prompt' } },
        { node: ui.actions({ id: 'actions', items: [{ id: 'apply', label: 'Apply', key: 'ctrl+r' }] }) },
      ],
    }, decorated).result
    shell.focusTarget.focused = true

    shell.focusTarget.handleInput?.('\t')

    expect(decoratedInput).toHaveBeenCalledWith('\t')
    shell.component.render(40)
    expect(decorated.focused).toBe(true)
  })

  it('reports checked failures, preserves dry-run focus, and restores the editor roving target', () => {
    const editor = createTestEditor()
    editor.setText('draft')
    const shell = {
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'prompt', id: 'prompt' } },
        { node: ui.actions({ id: 'actions', items: [{ id: 'apply', label: 'Apply', key: 'ctrl+r' }] }) },
      ],
    }
    const { events, result } = compiledEditorShell(shell, editor)

    result.focusTarget.focused = true
    result.component.render(20)
    expect(editor.focused).toBe(true)

    const checked = result.component.renderChecked(2, { dryRun: true })
    expectLinesFit('editor shell checked dry render', checked.rows, 2)
    expect(result.focusTarget.focused).toBe(true)
    expect(editor.focused).toBe(true)
    result.focusTarget.handleInput?.('\x12')
    expect(events).toEqual([{ kind: 'activate', pagePath: [], controlId: 'apply', actionId: 'apply' }])

    result.focusTarget.focused = false
    result.focusTarget.focusEditor()
    expect(result.focusTarget.focused).toBe(false)
    expect(editor.focused).toBe(false)
    result.focusTarget.focused = true
    result.focusTarget.handleInput?.('!')
    expect(editor.getText()).toBe('draft!')

    const candidate = compiledEditorShell(shell, editor).result
    editor.focused = true
    expect(candidate.focusTarget.focused).toBe(false)
    candidate.component.renderChecked(20, { dryRun: true })
    expect(candidate.focusTarget.focused).toBe(false)
    expect(editor.focused).toBe(true)

    const broken = createTestEditor()
    broken.render = () => { throw new Error('checked editor exploded') }
    const brokenShell = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, broken).result.component
    const failed = brokenShell.renderChecked(20)
    expect(failed.runtimeFailure).toBe('checked editor exploded')
    expect(failed.rows.join('')).toContain('checked editor exploded')
    expectLinesFit('editor shell checked runtime failure', failed.rows, 20)
    broken.focused = true
    const failedDry = brokenShell.renderChecked(20, { dryRun: true })
    expect(failedDry.runtimeFailure).toBe('checked editor exploded')
    expect(broken.focused).toBe(true)
  })

  it('rejects focusable controls that would take keys from the host editor', () => {
    const editor = createTestEditor()
    for (const node of [
      ui.form({ id: 'profile', fields: [{ kind: 'input', id: 'name', label: 'Name', value: 'Mayfly' }] }),
      ui.list({ id: 'rows', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }] }),
      ui.tabs({ id: 'tabs', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
      ui.loader({ message: 'Working', cancelActionId: 'cancel' }),
    ]) {
      const result = compileMayflyEditorShellNode({ kind: 'stack', direction: 'column', children: [{ node: { kind: 'prompt', id: 'prompt' } }, { node }] }, { ...fixture().options, editor })
      expect(result.ok).toBe(false)
      if (!result.ok) expect(result.message).toContain('would take focus from the editor')
    }
  })

  it('compiles a root slot and contains validation, setup, and editor render failures', () => {
    const editor = createTestEditor()
    editor.setText('same object')
    const root = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, editor).result
    root.focusTarget.focused = true
    expect(root.component.render(20).join('')).toContain('same object')

    const invalid = compileMayflyEditorShellNode(ui.text('missing'), { ...fixture().options, editor })
    expect(invalid).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
    if (invalid.ok) throw new Error('expected failure')
    for (const width of [1, 2, 10]) expectLinesFit('editor shell rejection', invalid.errorComponent.render(width), width)

    const broken = createTestEditor()
    broken.render = () => { throw new Error('editor exploded') }
    const contained = compiledEditorShell({ kind: 'prompt', id: 'prompt' }, broken).result.component.render(20)
    expect(contained.join('')).toContain('editor exploded')
    expectLinesFit('editor shell runtime failure', contained, 20)

    const base = { ...fixture().options, editor }
    const options = new Proxy(base, { get: (target, key, receiver) => {
      if (key === 'getViewport') throw new Error('setup')
      return Reflect.get(target, key, receiver)
    } })
    expect(compileMayflyEditorShellNode({ kind: 'prompt', id: 'prompt' }, options)).toMatchObject({
      ok: false,
      code: 'MAYFLY_INVALID_CONTRIBUTION',
      message: 'Mayfly editor shell compilation failed safely',
    })
  })
})

describe('compileMayflyStatusNode', () => {
  it('uses the narrowed validator and exposes no focus, input, or event surface', () => {
    const invalid = compileMayflyStatusNode(ui.actions({ id: 'bad', items: [] }), statusOptions({ maxRows: 2 }))
    expect(invalid).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION' })
    if (invalid.ok) throw new Error('expected failure')
    expect(invalid.errorComponent.renderStatus(8).rows.length).toBeLessThanOrEqual(2)
    expect(invalid.errorComponent.render(8).length).toBeLessThanOrEqual(2)

    const status = compiledStatus(ui.text('ready'))
    expect(status.node).toEqual({ kind: 'text', content: 'ready' })
    expect(status.component.render(20)).toEqual(['ready'])
    expect('focused' in status.component).toBe(false)
    expect('handleInput' in status.component).toBe(false)
    status.component.invalidate()
  })

  it('keeps compact row stacks spatial in main mode', () => {
    const status = compiledStatus(ui.stack.row([
      ui.child(ui.text('left'), { basis: 4, grow: 0, shrink: 0 }),
      ui.child(ui.text('right'), { basis: 5, grow: 0, shrink: 0 }),
    ], { gap: 1 }), statusOptions({ screenMode: 'main' }))
    const rows = status.component.render(20)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('left')
    expect(rows[0]).toContain('right')
  })

  it('bounds status height and reports row and column overflow', () => {
    const status = compiledStatus(ui.stack.column([
      ui.text('first'),
      ui.text('second'),
      ui.text('third'),
    ]), statusOptions({ maxRows: 2 }))
    expect(status.component.renderStatus(20)).toEqual({ rows: ['first', 'second'], overflowed: true })
    expect(status.component.render(20)).toEqual(['first', 'second'])

    const narrow = compiledStatus(ui.richText([{ text: 'abcdefghij' }]), statusOptions({ maxRows: 1 }))
    const rendered = narrow.component.renderStatus(4)
    expect(rendered.rows).toHaveLength(1)
    expect(rendered.overflowed).toBe(true)
    expectLinesFit('status overflow', rendered.rows, 4)

    const clamped = compiledStatus(ui.stack.column([ui.text('one'), ui.text('two')]), statusOptions({ maxRows: 99 as never }))
    expect(clamped.component.renderStatus(20)).toEqual({ rows: ['one'], overflowed: true })
  })

  it('evaluates status breakpoints against the allocated surface dimensions', () => {
    const status = compiledStatus({
      kind: 'stack',
      direction: 'column',
      children: [
        { node: { kind: 'text', content: 'wide' }, when: { minWidth: 20 } },
        { node: { kind: 'text', content: 'tall' }, when: { minHeight: 4 } },
        { node: { kind: 'text', content: 'compact' }, when: { maxWidth: 19, maxHeight: 3 } },
      ],
    }, statusOptions({ getViewport: () => ({ columns: 80, rows: 24 }), maxRows: 3 }))
    expect(status.component.renderStatus(18)).toEqual({ rows: ['compact'], overflowed: false })
    expect(status.component.renderStatus(20)).toEqual({ rows: ['wide'], overflowed: false })
  })

  it('contains validation, setup, and render failures in the status budget', () => {
    const invalid = compileMayflyStatusNode({ kind: 'unknown' }, statusOptions({ maxRows: 1 }))
    if (invalid.ok) throw new Error('expected failure')
    const rejected = invalid.errorComponent.renderStatus(3)
    expect(rejected.rows.length).toBeLessThanOrEqual(1)
    expectLinesFit('status validation failure', rejected.rows, 3)
    invalid.errorComponent.invalidate()

    const throwingComponents = { ...components, wrapText: () => { throw new Error('status exploded') } } as MayflyComponents
    const rendered = compiledStatus(ui.richText([{ text: 'safe' }]), statusOptions({ components: throwingComponents, maxRows: 2 })).component.renderStatus(12)
    expect(rendered.rows.join('')).toContain('Mayfly UI rejected')
    expect(rendered.rows.length).toBeLessThanOrEqual(2)
    expect(rendered.runtimeFailure).toBe('status exploded')

    const broken = compiledStatus(ui.text('safe'), statusOptions({ maxRows: 2 })).component as unknown as {
      surface: { root: { render(width: number): string[] } }
      renderStatus(width: number): { rows: string[], overflowed: boolean, runtimeFailure?: string }
    }
    broken.surface.root.render = () => { throw new Error('status root exploded') }
    const failed = broken.renderStatus(12)
    expect(failed.rows.join('')).toContain('Mayfly UI rejected')
    expect(failed.runtimeFailure).toBe('status root exploded')

    const base = statusOptions()
    const options = new Proxy(base, { get: (target, key, receiver) => {
      if (key === 'getViewport') throw new Error('setup')
      return Reflect.get(target, key, receiver)
    } })
    expect(compileMayflyStatusNode(ui.text('x'), options)).toMatchObject({ ok: false, code: 'MAYFLY_INVALID_CONTRIBUTION', message: 'Mayfly status compilation failed safely' })
  })
})

it('animates shared loader frames through the compiler memo without rebuilding the model', () => {
  vi.useFakeTimers()
  const request = vi.fn()
  const runtime = new MayflyUiSurfaceRuntime(undefined, request)
  const f = fixture()
  const render = (node: unknown) => {
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    if (!result.ok) throw new Error(result.message)
    return result.value.component
  }
  try {
    const node = ui.stack.column([ui.loader({ message: 'Loading' }), ui.loader({ message: 'Tide', variant: 'gap' })])
    let component = render(node)
    expect(component.render(30)).toEqual(['⣾ Loading', '⣾ Tide'])
    expect(component.render(30)).toEqual(['⣾ Loading', '⣾ Tide'])
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(100)
    expect(request).toHaveBeenCalledOnce()
    expect(component.render(30)).toEqual(['⣽ Loading', '⣽ Tide'])
    // A progress snapshot rebuild does not reset the spinner to its first frame.
    component = render(ui.loader({ message: 'Loading 1/10' }))
    expect(component.render(30)).toEqual(['⣽ Loading 1/10'])
    vi.advanceTimersByTime(100)
    expect(component.render(30)).toEqual(['⣻ Loading 1/10'])
    component = render(ui.text('Done'))
    expect(component.render(30)).toEqual(['Done'])
    const completed = request.mock.calls.length
    vi.advanceTimersByTime(1000)
    expect(request).toHaveBeenCalledTimes(completed)
    expect(vi.getTimerCount()).toBe(0)
    component = render(ui.loader({ message: 'Reload' }))
    component.render(30)
    runtime.dispose()
    vi.advanceTimersByTime(1000)
    expect(request).toHaveBeenCalledTimes(completed)
    expect(component.render(30)).toEqual([])
  } finally { runtime.dispose(); vi.useRealTimers() }
})

it('animates only visible loader branches through layout-driven paints', () => {
  vi.useFakeTimers()
  const runtime = new MayflyUiSurfaceRuntime(undefined, vi.fn())
  const f = fixture()
  const result = compileMayflyUiSurfaceNode(ui.stack.column([
    ui.child(ui.loader({ message: 'Wide' }), { when: { minWidth: 60 } }),
    ui.child(ui.text('Narrow'), { when: { maxWidth: 59 } }),
  ]), { ...f.options, surfaceRuntime: runtime })
  if (!result.ok) throw new Error(result.message)
  try {
    expect(layout(result.value.component as Component, 80, 10).lines.join('\n')).toContain('⣾ Wide')
    vi.advanceTimersByTime(100)
    expect(layout(result.value.component as Component, 80, 10).lines.join('\n')).toContain('⣽ Wide')
    f.viewport.columns = 40
    expect(layout(result.value.component as Component, 40, 10).lines.join('\n')).toContain('Narrow')
    vi.advanceTimersByTime(100)
    expect(vi.getTimerCount()).toBe(0)
  } finally { runtime.dispose(); vi.useRealTimers() }
})

describe('control walk memoization (UX-34)', () => {
  const listNode = () => ui.list({ id: 'items', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }] })

  function mountList() {
    const f = fixture()
    const model = new UiSurfaceModel('memo-spec', {
      id: 'memo-spec', scope: { kind: 'app', targetId: 'memo-spec' }, source: [], revision: 1, update: { reason: 'data' },
      node: listNode(),
      events: { prepare: async (event: MayflyUiEvent) => { void event; return { reply: { kind: 'completed' as const }, publish: () => true } } }, definition: { onEvent: {} },
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    const surface = compiledSurface(model.node!, f.options, runtime)
    surface.component.render(80)
    const windows = vi.spyOn(runtime, 'listWindow')
    return { f, model, runtime, surface, windows }
  }

  it('repeat reads share one memoized walk; a revision bump rewalks once', () => {
    const { model, runtime, windows } = mountList()
    const visible = runtime.state.controls()
    const baseline = windows.mock.calls.length
    expect(baseline).toBeLessThanOrEqual(1)
    expect(runtime.state.controls()).toBe(visible)
    const all = runtime.state.allControls()
    expect(runtime.state.allControls()).toBe(all)
    expect(windows.mock.calls.length).toBe(baseline)
    // A choice update bumps the interaction revision: exactly one rewalk
    // serves the next read, and repeat reads share it again.
    model.updateChoice({ pagePath: [], controlId: 'items' }, { kind: 'move', direction: 1, count: 1 })
    const rewalked = runtime.state.controls()
    expect(rewalked).not.toBe(visible)
    expect(windows.mock.calls.length).toBe(baseline + 1)
    expect(runtime.state.controls()).toBe(rewalked)
    expect(runtime.state.allControls()).not.toBe(all)
    expect(windows.mock.calls.length).toBe(baseline + 1)
    runtime.dispose()
    model.dispose()
  })

  it('shares list windows across walking and painting and invalidates on choice, height, and rebinding', () => {
    const { model, runtime, f } = mountList()
    const node = model.node as MayflyListNode
    const first = runtime.listWindow(node, 1)
    expect(runtime.listWindow(node, 1)).toBe(first)
    model.updateChoice({ pagePath: [], controlId: 'items' }, { kind: 'move', direction: 1, count: 1 })
    const moved = runtime.listWindow(node, 1)
    expect(moved).not.toBe(first)
    expect(runtime.listWindow(node, 1)).toBe(moved)
    // The bound is clamped to the total: a larger limit with the same effective size shares the window.
    expect(runtime.listWindow(node, 30)).toBe(moved)
    const long = ui.list({ id: 'long', role: 'browse', items: Array.from({ length: 20 }, (_, index) => ({ id: String(index), label: String(index) })) })
    const shortWindow = runtime.listWindow(long, 1)
    expect(shortWindow).toHaveLength(5)
    const tallerWindow = runtime.listWindow(long, 4)
    expect(tallerWindow).not.toBe(shortWindow)
    expect(tallerWindow).toHaveLength(8)
    expect(runtime.listWindow(long, 4)).toBe(tallerWindow)
    model.updateChoice({ pagePath: [], controlId: 'items' }, { kind: 'query', query: 'B' })
    const filtered = runtime.listWindow(node, 1)
    expect(filtered.map(row => row.item.id)).toEqual(['b'])
    compiledSurface(model.node!, f.options, runtime)
    expect(runtime.listWindow(node, 1)).not.toBe(filtered)
    runtime.dispose()
    model.dispose()
  })

  it('walks at most once per input round, not once per reconcile call', () => {
    const { model, runtime, surface, windows } = mountList()
    // One arrow key drives handleInput's reconcile, the grammar read, and
    // moveTo's reconcile; a pre-memo compiler walked the tree four times.
    surface.focusTarget!.handleInput?.('\x1b[B')
    // The round bumps the interaction revision twice (choice focus plus
    // focus control), so at most one walk per distinct revision — the
    // pre-memo compiler walked the tree six times per arrow key.
    expect(windows.mock.calls.length).toBeLessThanOrEqual(2)
    expect(runtime.state.activeKey).toContain('b')
    const afterFirst = windows.mock.calls.length
    surface.focusTarget!.handleInput?.('\x1b[B')
    expect(windows.mock.calls.length).toBeLessThanOrEqual(afterFirst + 2)
    expect(runtime.state.activeKey).toContain('c')
    runtime.dispose()
    model.dispose()
  })
})

describe('compiler scroll, diagram, and failure edges', () => {
  it('keeps an auto-scrollbar scroll view inside its width and repaints after an invalidate', () => {
    const f = fixture({ getViewport: () => ({ columns: 20, rows: 5 }) })
    const surface = compiledSurface(ui.scroll(ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${index}`))), { scrollbar: true }), f.options)
    const before = surface.component.render(20)
    expect(before).toHaveLength(5)
    expect(before.join('\n')).toContain('line-0')
    for (const row of before) expect(visibleWidth(stripTerminalSequences(row))).toBeLessThanOrEqual(20)

    surface.component.invalidate()
    expect(surface.component.render(20)).toEqual(before)
  })

  it('compiles the same diagram node again to the same rows', () => {
    const node = wireUi.diagram('graph TD\nA --> B')
    // One admission cache hands the same admitted node to both compiles, so the second reads the fence source from the memo.
    const admission = createAdmissionCache()
    const first = compiled(node, fixture({ admission }).options).component.render(40).join('\n')
    const second = compiled(node, fixture({ admission, colors: plainColors() }).options).component.render(40).join('\n')
    expect(first).toContain('A')
    expect(second).toBe(first)
  })

  it('contains a text leaf whose wrapping fails and shows the failure at that leaf', () => {
    const failing = new Proxy(components, {
      get: (target, key) => key === 'wrapText' ? () => { throw new Error('wrap failed') } : Reflect.get(target, key),
    }) as unknown as MayflyComponents
    const rows = compiled(ui.text('first line'), fixture({ components: failing }).options).component.render(20)
    expect(rows.join('')).toContain('wrap failed')
    expect(rows.every(row => visibleWidth(stripTerminalSequences(row)) <= 20)).toBe(true)
  })

  it('reports no focus identity while a passive surface with no controls holds focus', () => {
    const f = fixture({ contextHints: { enabled: true, focusWithoutControls: true }, onUnhandledEscape: () => {} })
    const result = compiled(ui.text('passive'), f.options)
    result.component.render(40)
    expect(result.focusTarget).not.toBeNull()
    expect(result.focusTarget!.captureFocusIdentity?.()).toBeUndefined()
  })
})

describe('interactive prompt, slider, and list inputs', () => {
  function interactive(node: import('../../../ui/src/index.ts').MayflyUiNode, onEvent: { prepare: (event: MayflyUiEvent) => Promise<{ readonly reply?: unknown, readonly publish: () => boolean }> } = { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) }) {
    const model = new UiSurfaceModel('interactive', {
      id: 'interactive', revision: 0, source: [], scope: { kind: 'app', targetId: 'interactive' },
      update: { reason: 'replace' }, node, definition: {}, events: onEvent as never,
    })
    const f = fixture()
    const runtime = new MayflyUiSurfaceRuntime(model)
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    return { model, runtime, value: result.value, f }
  }

  it('compiles a slider over the model and applies step, edge, unpin, and accept keys', async () => {
    const events: MayflyUiEvent[] = []
    const node = ui.slider({
      id: 'level', selectedId: 'b', inheritedId: 'b', autofocus: true,
      levels: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }, { id: 'c', label: 'C' }],
    })
    const { model, runtime, value, f } = interactive(node, { prepare: async event => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } })
    const address = { pagePath: [], controlId: 'level' }
    const focus = value.focusTarget!
    focus.focused = true
    expect(focus.render(40).join('\n')).toContain('B')
    focus.handleInput?.('\x1b[C')
    expect(model.slider(address)?.pinned).toBe('c')
    // Stepping back onto the inherited level unpins instead of pinning it.
    focus.handleInput?.('\x1b[D')
    expect(model.slider(address)?.pinned).toBeNull()
    focus.handleInput?.('\x1b[H')
    expect(model.slider(address)?.pinned).toBe('a')
    focus.handleInput?.('\x1b[F')
    expect(model.slider(address)?.pinned).toBe('c')
    focus.handleInput?.('\x1b[3~')
    expect(model.slider(address)?.pinned).toBeNull()
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events.some(event => event.kind === 'slider-accept')).toBe(true))
    expect(events.find(event => event.kind === 'slider-accept')).toMatchObject({ controlId: 'level', value: null })
    expect(f.events).toEqual([])
    runtime.dispose()
    model.dispose()
  })

  it('compiles a prompt with its submit and recall words, takes its text, and submits', async () => {
    const events: MayflyUiEvent[] = []
    const node = ui.prompt({ id: 'ask', value: '', submitLabel: 'send it', recallLabel: 'earlier', autofocus: true, recall: [{ text: 'older' }] })
    const { model, runtime, value } = interactive(node, { prepare: async event => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } })
    const focus = value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('\x1b[A')
    expect(model.prompt({ pagePath: [], controlId: 'ask' })?.text).toBe('older')
    focus.handleInput?.('!')
    expect(model.prompt({ pagePath: [], controlId: 'ask' })?.text).toBe('older!')
    focus.handleInput?.('\r')
    await vi.waitFor(() => expect(events.some(event => event.kind === 'submit')).toBe(true))
    expect(events.find(event => event.kind === 'submit')).toMatchObject({ controlId: 'ask' })
    runtime.dispose()
    model.dispose()
  })

  it('types into a list row input and backspaces it empty', () => {
    const node = ui.list({
      id: 'answers', role: 'choose', selectedIds: [],
      items: [{ id: 'q', label: 'Why?', input: { placeholder: 'answer' } }],
    })
    const { model, runtime, value } = interactive(node)
    const focus = value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('y')
    focus.handleInput?.('e')
    expect(model.choice({ pagePath: [], controlId: 'answers' })?.inputs?.['q']).toBe('ye')
    focus.handleInput?.('\x7f')
    expect(model.choice({ pagePath: [], controlId: 'answers' })?.inputs?.['q']).toBe('y')
    focus.handleInput?.('\x7f')
    // An empty row input is dropped from the drafts.
    expect(model.choice({ pagePath: [], controlId: 'answers' })?.inputs?.['q']).toBeUndefined()
    runtime.dispose()
    model.dispose()
  })

  it('starts a slash search, types into it, and clears it with Ctrl+U', () => {
    const node = ui.list({ id: 'filtered', role: 'browse', filterable: true, selectedIds: [], items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }] })
    const { model, runtime, value } = interactive(node)
    const focus = value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('/')
    expect(model.choice({ pagePath: [], controlId: 'filtered' })?.searching).toBe(true)
    focus.handleInput?.('Al')
    expect(model.choice({ pagePath: [], controlId: 'filtered' })?.query).toBe('Al')
    focus.handleInput?.('\x15')
    expect(model.choice({ pagePath: [], controlId: 'filtered' })?.query).toBe('')
    expect(model.choice({ pagePath: [], controlId: 'filtered' })?.searching).toBe(false)
    runtime.dispose()
    model.dispose()
  })

  it('names a surface Escape from its own label and survives a throwing translator', () => {
    for (const escapeLabel of ['close', 'leave', 'reject', 'back', 'cancel'] as const) {
      const f = fixture({ onUnhandledEscape: () => {}, contextHints: { enabled: true } })
      const surface = compiledSurface(ui.surface({ title: 'Escape', escapeLabel, child: ui.text('body') }), f.options)
      expect(surface.component.render(40).length).toBeGreaterThan(0)
    }
    const fallback = fixture({ onUnhandledEscape: () => {}, contextHints: { enabled: true, translate: () => { throw new Error('no catalog') } } })
    const throwing = compiledSurface(ui.surface({ title: 'Translate', child: ui.list({ id: 'empty', role: 'browse', filterable: true, selectedIds: [], items: [{ id: 'a', label: 'A' }] }) }), fallback.options)
    expect(() => throwing.component.render(40)).not.toThrow()
  })

  it('keeps one flow painter per list and bounds its page-peak cache', () => {
    const node = ui.list({ id: 'flow', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    const { model, runtime } = interactive(node)
    runtime.flow = true
    const flowModel = {
      items: node.items,
      specAt: (index: number) => ({ item: node.items[index]!, depth: 0, last: false, expandable: false, open: false, position: index }),
      signature: '',
    }
    const options = { rows: [], cursorId: undefined, focused: false, marker: '|', selectedIds: [] }
    const first = runtime.flowList(node, 30, flowModel, options)
    expect(runtime.flowList(node, 30, flowModel, options)).toBe(first)
    expect(first.row(0)).toContain('A')
    runtime.dispose()
    model.dispose()
  })

  it('keeps measured animation scopes from arming visible clocks', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    expect(runtime.measure(() => {
      expect(runtime.loaderFrame()).toBe(0)
      runtime.showMoving(new Map())
      return 'measured'
    })).toBe('measured')
    expect(runtime.animationFrame).toBe(0)
    runtime.dispose()
  })

  it('keeps a compiled slider inert when its frontend projection is withdrawn before renderer replacement', () => {
    const node = ui.slider({ id: 'withdrawn', levels: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], selectedId: 'a' })
    const events = { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) }
    const { model, runtime, value } = interactive(node, events)
    const focus = value.focusTarget!
    focus.focused = true
    focus.render(40)
    model.receive({ id: 'interactive', revision: 1, source: [], scope: { kind: 'app', targetId: 'interactive' }, update: { reason: 'replace' }, node: null, definition: {}, events })
    expect(() => focus.handleInput?.('\x1b[C')).not.toThrow()
    expect(model.slider({ pagePath: [], controlId: 'withdrawn' })).toBeUndefined()
    runtime.dispose()
    model.dispose()
  })

  it('locates a tracked row below a query in a focused nonvirtual flow list', () => {
    const node = ui.list({ id: 'tracked', role: 'browse', filterable: true, tree: true, selectedIds: [], items: Array.from({ length: 50 }, (_, index) => ({ id: `item-${String(index)}`, label: `Match ${String(index)}` })) })
    const { model, runtime, value, f } = interactive(node)
    runtime.flow = true
    f.viewport.rows = 12
    model.updateChoice({ pagePath: [], controlId: 'tracked' }, { kind: 'query', query: 'Match' })
    const focus = value.focusTarget!
    focus.focused = true
    runtime.probe.controlId = 'tracked'
    runtime.probe.itemId = 'item-1'
    expect(focus.render(60).join('\n')).toContain('Match 1')
    expect(runtime.probe.line).toBe(2)
    runtime.probe.itemId = 'absent'
    value.component.invalidate()
    value.component.render(60)
    expect(runtime.probe.line).toBeUndefined()
    runtime.dispose()
    model.dispose()
  })

  it('leaves an edited final field for the next group and stays at the outside edges', () => {
    const node = ui.stack.column([
      ui.form({ id: 'first', fields: [{ kind: 'input', id: 'name', label: 'Name', value: 'before' }] }),
      ui.actions({ id: 'actions', items: [{ id: 'done', label: 'Done' }] }),
    ])
    const { model, runtime, value } = interactive(node)
    const focus = value.focusTarget!
    focus.focused = true
    focus.render(60)
    focus.handleInput?.('\r')
    focus.handleInput?.('\x1b[Z')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'name' })
    focus.handleInput?.('\r')
    focus.handleInput?.('\t')
    expect(focus.captureFocusIdentity?.()).toMatchObject({ controlId: 'done' })
    runtime.dispose()
    model.dispose()
  })

  it('moves home and contains a throwing focus observer', () => {
    const f = fixture()
    const surface = compiledSurface(ui.actions({ id: 'a', items: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] }), { ...f.options, onFocusChange: () => { throw new Error('observer') } })
    const focus = surface.focusTarget!
    focus.focused = true
    focus.render(40)
    focus.handleInput?.('\t')
    focus.handleInput?.('\x1b[H')
    expect(() => focus.handleInput?.('\t')).not.toThrow()
    surface.surfaceRuntime.dispose()
  })
})

describe('compiler flow lists and framed surfaces', () => {
  it('paints a row rule in both glyph modes', () => {
    for (const glyphs of ['unicode', 'ascii'] as const) {
      const f = fixture({ components: { ...components, presentation: { glyphs } } as MayflyComponents })
      const result = compiled(ui.stack.row([ui.text('left'), ui.text('right')], { rule: 'column', gap: 3 }), f.options)
      expect(stripTerminalSequences(result.component.render(30).join('\n'))).toContain(glyphs === 'ascii' ? '|' : '│')
    }
  })

  it('lays out a vertical divider at the row height with its palette and glyph mode', () => {
    for (const glyphs of ['unicode', 'ascii'] as const) {
      for (const tone of [undefined, 'warning'] as const) {
        const f = fixture({ components: { ...components, presentation: { glyphs } } as MayflyComponents })
        const result = compiled(ui.stack.row([
          ui.child(ui.text('one\ntwo\nthree'), { grow: 1 }),
          ui.child(ui.divider({ orientation: 'vertical', ...(tone === undefined ? {} : { tone }) }), { basis: 1, shrink: 0 }),
          ui.child(ui.text('right'), { grow: 1 }),
        ]), f.options)
        const rows = result.component.render(30).map(stripTerminalSequences)
        expect(rows).toHaveLength(3)
        expect(rows.every(row => row.includes(glyphs === 'ascii' ? '|' : '│'))).toBe(true)
        expectLinesFit('vertical divider', rows, 30)
        result.component.invalidate()
      }
    }
  })

  it('adds the host title to an untitled surface while preserving its body and chrome', () => {
    const runtime = new MayflyUiSurfaceRuntime()
    const node = ui.surface({ child: ui.text('body'), chrome: 'overlay' })
    const result = compileMayflyUiSurfaceNode(node, { ...fixture().options, surfaceRuntime: runtime, title: 'Host title' })
    if (!result.ok) throw new Error(result.message)
    const rows = result.value.component.render(40).map(stripTerminalSequences).join('\n')
    expect(rows).toContain('Host title')
    expect(rows).toContain('body')
    // JavaScript consumers can supply a non-string host label; admission still contains it.
    const invalid = compileMayflyUiSurfaceNode(node, { ...fixture().options, surfaceRuntime: runtime, title: 42 as unknown as string })
    expect(invalid.ok).toBe(false)
    runtime.dispose()
  })

  it('contains a palette failure during eager rich-text source construction', () => {
    const failing = { ...colors, text: () => { throw new Error('rich palette failed') } }
    const result = compiled(ui.richText([{ text: 'body' }], { overflow: 'truncate' }), fixture({ colors: failing }).options)
    expect(result.component.render(40).join('\n')).toContain('rich palette failed')
  })

  it('paints a slider read-only without an interaction model', () => {
    const node = ui.slider({ id: 'level', levels: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], selectedId: 'a' })
    const result = compiled(node, fixture({ contextHints: { enabled: true } }).options)
    expect(result.component.render(40).join('\n')).toContain('A')
    expect(result.focusTarget).toBeNull()
  })

  it('keeps a bodyless row closed and a declared expanded body open without drafts', () => {
    const node = ui.list({ id: 'declarations', role: 'browse', selectedIds: [], items: [
      { id: 'missing', label: 'Missing' },
      { id: 'open', label: 'Open', body: 'visible body', expanded: true },
    ] })
    const runtime = new MayflyUiSurfaceRuntime()
    runtime.flow = true
    const result = compiledSurface(node, fixture().options, runtime)
    const rows = result.component.render(40).map(stripTerminalSequences)
    expect(rows.join('\n')).toContain('visible body')
    expect(rows.filter(row => row.includes('Missing'))[0]).not.toContain('▾')
    runtime.dispose()
  })

  it('keeps a flow list with only disabled rows passive even with expand-focused bodies', () => {
    const node = ui.list({ id: 'disabled', role: 'browse', selectedIds: [], expandFocused: true, items: [{ id: 'a', label: 'Disabled', disabled: true, body: 'closed' }] })
    const model = new UiSurfaceModel('disabled', { id: 'disabled', revision: 0, source: [], scope: { kind: 'app', targetId: 'disabled' }, update: { reason: 'replace' }, node, definition: {}, events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) } })
    const runtime = new MayflyUiSurfaceRuntime(model)
    runtime.flow = true
    const result = compiledSurface(node, fixture().options, runtime)
    expect(result.component.render(40).join('\n')).toContain('Disabled')
    expect(result.focusTarget).toBeNull()
    runtime.dispose()
    model.dispose()
  })

  it('contains an overwide hosted buffer even when its injected truncation helper is faulty', () => {
    const editor = createTestEditor()
    editor.render = () => ['x'.repeat(80)]
    const { result } = compiledEditorShell({ kind: 'surface', chrome: 'surface', child: { kind: 'prompt', id: 'host' } }, editor, { components: { ...components, truncateToWidth: identity } as MayflyComponents })
    expectLinesFit('framed hosted backstop', result.component.render(20), 20)
  })

  it('paints a flow list from its painter and reports the followed item\'s line', () => {
    const node = ui.list({ id: 'flow', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }] })
    const events: MayflyUiEvent[] = []
    const model = new UiSurfaceModel('flow', {
      id: 'flow', revision: 0, source: [], scope: { kind: 'app', targetId: 'flow' }, update: { reason: 'replace' },
      node, definition: {}, events: { prepare: async event => { events.push(event); return { reply: { kind: 'completed' as const }, publish: () => true } } },
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    runtime.flow = true
    const f = fixture({ getViewport: () => ({ columns: 30, rows: 10 }) })
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    runtime.probe.controlId = 'flow'
    runtime.probe.itemId = 'b'
    const rows = result.value.component.render(30)
    expect(rows.join('\n')).toContain('Beta')
    expect(runtime.probe.line).toBe(1)
    runtime.dispose()
    model.dispose()
  })

  it('keeps lazy content notifications with each surface sharing a renderer cache after the first surface retires', () => {
    const cache = new MayflyContentCache()
    const firstFrame = vi.fn()
    const secondFrame = vi.fn()
    const firstCounters = createWorkCounters()
    const secondCounters = createWorkCounters()
    const first = new MayflyUiSurfaceRuntime(undefined, firstFrame, undefined, undefined, firstFrame, cache)
    const second = new MayflyUiSurfaceRuntime(undefined, secondFrame, undefined, undefined, secondFrame, cache)
    const answer = `${Array.from({ length: 10 }, (_, index) => `${'answer '.repeat(150)}${String(index)}\n\n| k | v |\n| - | - |\n| a | ${String(index)} |`).join('\n\n')}\n\nLAST LINE`
    const node = ui.markdown(answer)
    const options = fixture({ screenMode: 'main', getViewport: () => ({ columns: 40, rows: 10 }) }).options
    const a = compiledSurface(node, { ...options, counters: firstCounters }, first)
    const b = compiledSurface(node, { ...options, counters: secondCounters }, second)
    a.component.render(40)
    b.component.render(40)
    first.dispose()
    firstFrame.mockClear()
    secondFrame.mockClear()
    const paintedByFirst = firstCounters.segmentsPainted
    const rows = b.component.render(40)
    expect([...rows].join('\n')).toContain('LAST LINE')
    expect(firstFrame).not.toHaveBeenCalled()
    expect(secondFrame).toHaveBeenCalled()
    expect(firstCounters.segmentsPainted).toBe(paintedByFirst)
    expect(secondCounters.segmentsPainted).toBeGreaterThan(0)
    expect(b.component.render(40).length).toBe(rows.length)
    second.dispose()
  })

  it('keeps every row of a long Markdown answer in a flowing column as its units paint, and the rows after it', () => {
    // A long answer is a lazy document: it reports an estimate until its units paint, and tables and wrapping prose
    // paint more rows than the estimate. The list, the column, and the frame must follow it to its last line.
    const answer = `${Array.from({ length: 10 }, (_, index) => `${'answer '.repeat(150)}${String(index)}\n\n| k | v |\n| - | - |\n| a | ${String(index)} |`).join('\n\n')}\n\nLAST LINE`
    const node = ui.stack.column([
      ui.list({ id: 'stream', role: 'browse', selectedIds: [], items: [
        { id: 'answer', label: '', body: ui.markdown(answer), bodyAlways: true, bodyLead: [{ text: '● ' }] },
        { id: 'end', label: 'END' },
      ] }),
      ui.text('after'),
    ])
    const model = new UiSurfaceModel('stream', {
      id: 'stream', revision: 0, source: [], scope: { kind: 'app', targetId: 'stream' }, update: { reason: 'replace' },
      node, definition: {}, events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    runtime.flow = true
    const f = fixture({ getViewport: () => ({ columns: 40, rows: 10 }) })
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    if (!result.ok) throw new Error(result.message)
    const rows = result.value.component.render(40)
    const estimate = rows.length
    const painted = [...rows].map(row => stripTerminalSequences(row).trim())
    expect(painted.length).toBeGreaterThan(estimate)
    const last = painted.indexOf('LAST LINE')
    expect(last).toBeGreaterThan(0)
    expect(painted.slice(last + 1).filter(row => row !== '')).toEqual(['END', 'after'])
    runtime.dispose()
    model.dispose()
  })

  it('clips a framed surface row that overflows its content width', () => {
    const f = fixture({ getViewport: () => ({ columns: 12, rows: 8 }) })
    const surface = compiledSurface(ui.surface({ title: 'Frame', chrome: 'surface', child: ui.text('x'.repeat(80)) }), f.options)
    const rows = surface.component.render(12)
    expect(rows.length).toBeGreaterThan(0)
    for (const row of rows) expect(visibleWidth(stripTerminalSequences(row))).toBeLessThanOrEqual(12)
  })

  it('grows the framed surface body when an interaction model is present', () => {
    const node = ui.surface({ title: 'Frame', chrome: 'surface', child: ui.text('body'), footer: ui.text('footer') })
    const model = new UiSurfaceModel('framed', {
      id: 'framed', revision: 0, source: [], scope: { kind: 'app', targetId: 'framed' }, update: { reason: 'replace' },
      node, definition: {}, events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    const result = compileMayflyUiSurfaceNode(node, { ...fixture().options, surfaceRuntime: runtime })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    expect(result.value.component.render(30).join('\n')).toContain('body')
    expect(result.value.component.render(30).join('\n')).toContain('footer')
    runtime.dispose()
    model.dispose()
  })

  it('contains a throwing focus observer while a list row moves', () => {
    const node = ui.list({ id: 'rows', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] })
    const model = new UiSurfaceModel('rows', {
      id: 'rows', revision: 0, source: [], scope: { kind: 'app', targetId: 'rows' }, update: { reason: 'replace' },
      node, definition: {}, events: { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) },
    })
    const runtime = new MayflyUiSurfaceRuntime(model)
    const f = fixture({ onFocusChange: () => { throw new Error('observer') } })
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    const focus = result.value.focusTarget!
    focus.focused = true
    focus.render(30)
    expect(() => { focus.handleInput?.('\x1b[B'); focus.handleInput?.('\x1b[B') }).not.toThrow()
    runtime.dispose()
    model.dispose()
  })
})

describe('flow lists without a model and framed overflow', () => {
  it('paints a flow list from its admitted items and reports a missing followed item', () => {
    const node = ui.list({ id: 'flow', role: 'browse', selectedIds: [], items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }] })
    const runtime = new MayflyUiSurfaceRuntime()
    runtime.flow = true
    const f = fixture({ getViewport: () => ({ columns: 30, rows: 10 }) })
    const result = compileMayflyUiSurfaceNode(node, { ...f.options, surfaceRuntime: runtime })
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(result.message)
    runtime.probe.controlId = 'flow'
    runtime.probe.itemId = 'missing'
    expect(result.value.component.render(30).join('\n')).toContain('Alpha')
    expect(runtime.probe.line).toBeUndefined()
    // Without the flow flag the focused list paints through the fallback and still reports the line it finds.
    runtime.flow = false
    runtime.probe.itemId = 'b'
    result.value.component.invalidate()
    expect(result.value.component.render(30).join('\n')).toContain('Beta')
    expect(runtime.probe.line).toBeUndefined()
    runtime.dispose()
  })

  it('clips a framed surface row a wide leaf paints past the content width', () => {
    const f = fixture({ getViewport: () => ({ columns: 12, rows: 10 }) })
    const children = [
      ui.progress({ value: 1, max: 2, style: 'cells', width: 200 }),
      ui.stack.row([ui.child(ui.text('x'.repeat(80)), { basis: 100, shrink: 0 })]),
      ui.actions({ id: 'wide-actions', items: Array.from({ length: 20 }, (_, index) => ({ id: `action-${String(index)}`, label: 'A long action label' })) }),
    ]
    for (const child of children) {
      const surface = compiledSurface(ui.surface({ title: 'Wide', chrome: 'surface', child }), f.options)
      const rows = surface.component.render(12)
      expect(rows.length).toBeGreaterThan(0)
      for (const row of rows) expect(visibleWidth(stripTerminalSequences(row))).toBeLessThanOrEqual(12)
      surface.surfaceRuntime.dispose()
    }
  })

  it('gives the left arrow at the first rail level back to the rail', () => {
    const f = fixture()
    const surface = compiledSurface(ui.stack.row([
      ui.child(ui.tabs({ id: 'rail', orientation: 'vertical', activeId: 'one', items: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] }), { basis: 20, shrink: 0 }),
      ui.child(ui.actions({ id: 'actions', items: [{ id: 'run', label: 'Run' }] }), { basis: 0, grow: 1 }),
    ]), f.options)
    const focus = surface.focusTarget!
    focus.focused = true
    focus.render(60)
    for (let index = 0; index < 6; index += 1) {
      expect(() => { focus.handleInput?.('\t'); focus.handleInput?.('\x1b[D') }).not.toThrow()
    }
    surface.surfaceRuntime.dispose()
  })
})

describe('static leaves with a transition or a bare review', () => {
  it('compiles a progress transition through the runtime clock', () => {
    const f = fixture()
    const surface = compiled(ui.progress({ value: 5, max: 10, transition: { from: 0, ms: 100, rev: 1 } }), f.options)
    const rows = surface.component.render(20)
    expect(rows.length).toBeGreaterThan(0)
    expect(stripTerminalSequences(rows.join(''))).toContain('5/10')
  })

  it('paints no rows for a review compiled without the drafts that resolve it', () => {
    const f = fixture()
    const review = ui.review({
      id: 'review', tabsId: 'steps', skippedLabel: 'Skipped', submitLabel: 'Submit', submitActionId: 'submit',
      items: [{ id: 'one', label: 'One', source: { kind: 'list', pagePath: [], controlId: 'pick' } }],
    })
    expect(compiled(review, f.options).component.render(20)).toEqual([])
  })
})

describe('compiler leaf variants and runtime checkpoints', () => {
  it('compiles a shed node as its full form outside an admission row', () => {
    const f = fixture()
    const surface = compiled(ui.shed(ui.text('full form'), [{ rank: 5, node: ui.text('narrow') }]), f.options)
    expect(surface.component.render(40)).toEqual(['full form'])
  })

  it('focuses the form that declares autofocus when it first appears', () => {
    const f = fixture()
    const surface = compiledSurface(ui.form({ id: 'auto', autofocus: true, fields: [{ kind: 'input', id: 'text', label: 'Text', value: '' }] }), f.options)
    surface.component.render(40)
    expect(surface.surfaceRuntime.state.activeKey).toContain('text')
    surface.surfaceRuntime.dispose()
  })

  it('restores the focus state checkpointed before another compile', () => {
    const f = fixture()
    const runtime = new MayflyUiSurfaceRuntime()
    const form = compiledSurface(ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }), f.options, runtime)
    form.focusTarget!.focused = true
    form.component.render(40)
    form.focusTarget!.handleInput?.('\t')
    const key = runtime.state.activeKey
    const restore = runtime.checkpoint()
    compiledSurface(ui.actions({ id: 'other', items: [{ id: 'other', label: 'Other' }] }), f.options, runtime)
    restore()
    expect(runtime.state.activeKey).toBe(key)
    runtime.dispose()
  })
})

describe('focus group traversal and autofocus claims', () => {
  it('moves Tab between separate groups and back home', () => {
    const f = fixture()
    const surface = compiledSurface(ui.stack.row([
      ui.child(ui.actions({ id: 'left', items: [{ id: 'left-one', label: 'Left one' }] }), { basis: 30, shrink: 0 }),
      ui.child(ui.actions({ id: 'right', items: [{ id: 'right-one', label: 'Right one' }] }), { basis: 30, shrink: 0 }),
    ]), f.options)
    const focus = surface.focusTarget!
    focus.focused = true
    focus.render(70)
    focus.handleInput?.('\t')
    expect(() => focus.handleInput?.('\x1b[H')).not.toThrow()
    surface.surfaceRuntime.dispose()
  })

  it('releases an autofocus claim when the form disappears, and collapses an expanded view first', () => {
    const f = fixture({ getViewport: () => ({ columns: 40, rows: 8 }) })
    const runtime = new MayflyUiSurfaceRuntime()
    const auto = compiledSurface(ui.form({ id: 'auto', autofocus: true, fields: [{ kind: 'input', id: 'text', label: 'Text', value: '' }] }), f.options, runtime)
    auto.component.render(40)
    compiledSurface(ui.text('gone'), f.options, runtime).component.render(40)
    const scroll = compiledSurface(ui.scroll(ui.stack.column(Array.from({ length: 10 }, (_, index) => ui.text(`line-${String(index)}`)))), f.options, runtime)
    scroll.focusTarget!.focused = true
    scroll.focusTarget!.handleInput?.('z')
    expect(runtime.state.expandedKey).not.toBeUndefined()
    scroll.focusTarget!.handleInput?.('\x1b')
    expect(runtime.state.expandedKey).toBeUndefined()
    runtime.dispose()
  })

  it('reports horizontal focus identity for decision strips, rails, sliders, prompts, and conflicted fields, navigates tabbed conflicts, ignores disabled multiselect toggles, and cancels unclosed paste on Esc', () => {
    const f = fixture()

    // Standalone hidden decisionStrip sets horizontal: true even with no focusable button.
    const strip = compiledSurface(compose.decisionStrip({ title: 'Discard changes?' }), f.options)
    strip.component.render(60)
    expect(strip.focusTarget?.captureFocusIdentity?.()).toEqual({ controlId: 'mayfly.decision.yes', pagePath: [], horizontal: true })
    strip.surfaceRuntime.dispose()

    // Rail page input reports horizontal: true via railBack.
    const rail = compiledSurface(compose.rail({
      rail: { id: 'nav', activeId: 'general', items: [{ id: 'general', label: 'General' }] },
      pages: { general: ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value: '' }] }) },
    }), f.options)
    rail.focusTarget!.focused = true
    rail.component.render(80)
    rail.focusTarget!.handleInput?.('\x1b[C')
    expect(rail.focusTarget?.captureFocusIdentity?.()).toMatchObject({ controlId: 'name', horizontal: true })
    rail.surfaceRuntime.dispose()

    // Slider with UiSurfaceModel reports horizontal: true when adjustable.
    const noopEvents = { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) }
    const sliderNode = ui.slider({ id: 'effort', selectedId: 'mid', levels: [{ id: 'low', label: 'Low' }, { id: 'mid', label: 'Mid' }] })
    const sliderModel = new UiSurfaceModel('s', { id: 's', revision: 0, source: [], scope: { kind: 'app', targetId: 's' }, update: { reason: 'data' }, node: sliderNode, definition: {}, events: noopEvents })
    const slider = compileMayflyUiSurfaceNode(sliderNode, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(sliderModel) })
    if (!slider.ok) throw new Error(slider.message)
    slider.value.component.render(60)
    expect(slider.value.focusTarget?.captureFocusIdentity?.()).toMatchObject({ controlId: 'effort', horizontal: true })
    sliderModel.dispose()

    // Prompt reports horizontal: true.
    const promptNode = ui.prompt({ id: 'composer', value: '' })
    const promptModel = new UiSurfaceModel('p', { id: 'p', revision: 0, source: [], scope: { kind: 'app', targetId: 'p' }, update: { reason: 'data' }, node: promptNode, definition: {}, events: noopEvents })
    const prompt = compiledSurface(promptNode, f.options, new MayflyUiSurfaceRuntime(promptModel))
    prompt.component.render(60)
    expect(prompt.focusTarget?.captureFocusIdentity?.()).toMatchObject({ controlId: 'composer', horizontal: true })
    prompt.surfaceRuntime.dispose()
    promptModel.dispose()

    // Conflicted field inside a tabbed page exercises LAYOUT_NODE delegation and field-action horizontal identity.
    const makeTabsForm = (value: string) => compose.tabs({
      tabs: { id: 'pages', activeId: 'one', items: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }] },
      pages: { one: ui.form({ id: 'form', fields: [{ kind: 'input', id: 'name', label: 'Name', value }] }) },
    })
    const conflictModel = new UiSurfaceModel('c', {
      id: 'c', revision: 0, source: [], scope: { kind: 'app', targetId: 'c' }, update: { reason: 'data' }, node: makeTabsForm('v1'), definition: {}, events: noopEvents,
    })
    const conflictRuntime = new MayflyUiSurfaceRuntime(conflictModel)
    let conflictSurface = compileMayflyUiSurfaceNode(conflictModel.node!, { ...f.options, surfaceRuntime: conflictRuntime })
    if (!conflictSurface.ok) throw new Error(conflictSurface.message)
    conflictSurface.value.component.render(80)
    conflictModel.edit({ pagePath: [{ controlId: 'pages', itemId: 'one' }], formId: 'form', fieldId: 'name' }, 'local')
    conflictModel.receive({
      id: 'c', revision: 1, source: [], scope: { kind: 'app', targetId: 'c' }, update: { reason: 'data' }, node: makeTabsForm('remote'), definition: {}, events: noopEvents,
    })
    conflictSurface = compileMayflyUiSurfaceNode(conflictModel.node!, { ...f.options, surfaceRuntime: conflictRuntime })
    if (!conflictSurface.ok) throw new Error(conflictSurface.message)
    const conflictFocus = conflictSurface.value.focusTarget!
    conflictFocus.focused = true
    conflictSurface.value.component.render(80)
    conflictFocus.handleInput?.('\r')
    conflictFocus.handleInput?.('\x1b[B')
    expect(conflictFocus.captureFocusIdentity?.()).toMatchObject({ controlId: 'name', horizontal: true })
    const firstAction = conflictFocus.captureFocusIdentity?.()?.itemId
    expect(firstAction).toBeDefined()
    conflictFocus.handleInput?.('\x1b[C')
    expect(conflictFocus.captureFocusIdentity?.()?.itemId).not.toBe(firstAction)
    conflictRuntime.dispose()
    conflictModel.dispose()

    // Multiselect with only disabled options ignores Space inside the open picker.
    const disabledMultiNode = ui.form({ id: 'm', fields: [{ kind: 'multiselect', id: 'tags', label: 'Tags', value: [], options: [{ id: 'a', label: 'A', disabled: true }] }] })
    const multiModel = new UiSurfaceModel('m', { id: 'm', revision: 0, source: [], scope: { kind: 'app', targetId: 'm' }, update: { reason: 'data' }, node: disabledMultiNode, definition: {}, events: noopEvents })
    const multiSurface = compileMayflyUiSurfaceNode(disabledMultiNode, { ...f.options, surfaceRuntime: new MayflyUiSurfaceRuntime(multiModel) })
    if (!multiSurface.ok) throw new Error(multiSurface.message)
    multiSurface.value.focusTarget!.focused = true
    multiSurface.value.component.render(60)
    multiSurface.value.focusTarget!.handleInput?.('\r')
    multiSurface.value.focusTarget!.handleInput?.(' ')
    expect(multiModel.form({ pagePath: [], formId: 'm' })?.fields.tags?.value).toEqual([])
    multiModel.dispose()

    // Unclosed bracketed paste in list search is cleared when Esc ends the search.
    const listNode = ui.list({ id: 'items', role: 'browse', filterable: true, selectedIds: [], items: [{ id: 'a', label: 'Alpha' }] })
    const listModel = new UiSurfaceModel('l', { id: 'l', revision: 0, source: [], scope: { kind: 'app', targetId: 'l' }, update: { reason: 'data' }, node: listNode, definition: {}, events: noopEvents })
    const listRuntime = new MayflyUiSurfaceRuntime(listModel)
    const listSurface = compileMayflyUiSurfaceNode(listNode, { ...f.options, surfaceRuntime: listRuntime })
    if (!listSurface.ok) throw new Error(listSurface.message)
    listSurface.value.focusTarget!.focused = true
    listSurface.value.component.render(60)
    listSurface.value.focusTarget!.handleInput?.('a')
    listSurface.value.focusTarget!.handleInput?.('\x1b[200~unclosed')
    expect(listRuntime.search(listNode).pending).toBe(true)
    listSurface.value.focusTarget!.handleInput?.('\x1b')
    expect(listRuntime.search(listNode).pending).toBe(false)
    listRuntime.dispose()
    listModel.dispose()
  })

  it('sizes layout-scroll panels to natural content height up to viewport, skips hidden scroll branches, avoids tab height padding, and budgets overflowing lists beside scroll details', () => {
    const f = fixture()
    const noopEvents = { prepare: async () => ({ reply: { kind: 'completed' as const }, publish: () => true }) }
    const mount = (node: ReturnType<typeof compose.panel>, viewport: { columns: number, rows: number }) => {
      const model = new UiSurfaceModel('h', { id: 'h', revision: 0, source: [], scope: { kind: 'app', targetId: 'h' }, update: { reason: 'data' }, node, definition: {}, events: noopEvents })
      const runtime = new MayflyUiSurfaceRuntime(model)
      const compiled = compileMayflyUiSurfaceNode(node, { ...f.options, getViewport: () => viewport, surfaceRuntime: runtime })
      if (!compiled.ok) throw new Error(compiled.message)
      return {
        model,
        runtime,
        compiled: compiled.value,
        dispose: () => { runtime.dispose(); model.dispose() },
      }
    }

    // Short layout-scroll panel hugs its content instead of stretching to 30 viewport rows.
    const shortScroll = mount(compose.panel({
      title: 'Short',
      escapeLabel: 'close',
      body: ui.stack.column([ui.child(ui.scroll(ui.text('line 1\nline 2\nline 3'), { id: 's', scrollbar: true }), { basis: 0, grow: 1, minSize: 1 })]),
    }), { columns: 80, rows: 30 })
    const shortRows = shortScroll.compiled.component.render(80)
    expect(shortRows.length).toBeLessThan(12)
    expect(shortRows.join('\n')).toContain('line 3')
    shortScroll.dispose()

    // Long layout-scroll panel caps at viewport rows and scrolls smoothly.
    const longText = Array.from({ length: 40 }, (_, i) => `row-${String(i + 1)}`).join('\n')
    const longScroll = mount(compose.panel({
      title: 'Long',
      escapeLabel: 'close',
      body: ui.stack.column([ui.child(ui.scroll(ui.text(longText), { id: 'l', scrollbar: true }), { basis: 0, grow: 1, minSize: 1 })]),
    }), { columns: 80, rows: 16 })
    const longRows = longScroll.compiled.component.render(80)
    expect(longRows).toHaveLength(16)
    expect(longRows.join('\n')).toContain('row-1')
    expect(longRows.join('\n')).not.toContain('row-40')
    longScroll.dispose()

    // Multi-tab panel renders each tab at its own natural height (no cross-tab blank padding) and ignores hidden tab scrolls.
    const tabbed = mount(compose.panel({
      title: 'Tabbed',
      escapeLabel: 'close',
      body: compose.tabs({
        tabs: { id: 't', activeId: 'short', items: [{ id: 'short', label: 'Short' }, { id: 'tall', label: 'Tall' }] },
        pages: {
          short: ui.text('only two\nlines'),
          tall: ui.scroll(ui.text(longText), { id: 'tall-scroll', scrollbar: true }),
        },
        pageGrow: true,
      }),
    }), { columns: 80, rows: 30 })
    const shortTabRows = tabbed.compiled.component.render(80)
    expect(shortTabRows.length).toBeLessThan(12)
    tabbed.model.emit({ kind: 'tab-change', pagePath: [], controlId: 't', tabId: 'tall' })
    const tallTabRows = tabbed.compiled.component.render(80)
    expect(tallTabRows).toHaveLength(30)
    tabbed.dispose()

    // Wide browser with a long list beside a scroll detail caps list rows inside its allocated box instead of clipping.
    const items = Array.from({ length: 30 }, (_, i) => ({ id: `i${String(i)}`, label: `Item ${String(i + 1)}` }))
    const wideBrowser = mount(compose.panel({
      title: 'Wide',
      escapeLabel: 'close',
      body: ui.stack.column([
        ui.child(compose.browser({
          list: ui.list({ id: 'items', role: 'browse', selectedIds: [], items }),
          detail: ui.stack.column([ui.child(ui.scroll(ui.text('short detail'), { id: 'd', scrollbar: true }), { basis: 0, grow: 1, minSize: 1 })]),
        }), { grow: 1, minSize: 1 }),
      ]),
    }), { columns: 120, rows: 16 })
    const wideRows = wideBrowser.compiled.component.render(120)
    expect(wideRows).toHaveLength(16)
    expect(wideRows.join('\n')).toContain('(1/30)')
    expect(wideRows.join('\n')).toContain('↓ Item 13')
    expect(wideRows.join('\n')).toContain('short detail')
    // Rendering at narrow width (< 100) hides the detail scroll branch cleanly.
    const narrowRows = wideBrowser.compiled.component.render(80)
    expect(narrowRows).toHaveLength(16)
    wideBrowser.dispose()
  })
})
