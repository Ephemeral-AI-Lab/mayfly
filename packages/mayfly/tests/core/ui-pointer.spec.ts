/**
 * Comprehensive unit and integration tests for Phase 1 + Phase 2 pointer hit-testing,
 * wheel routing, and semantic click dispatch across all canonical Mayfly UI controls.
 *
 * @module @ephemeral-ai/mayfly/tests/core/ui-pointer
 */

import { stripVTControlCharacters } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compose, DECISION_NO, DECISION_YES, patterns, ui, type MayflyListItem, type MayflyUiEvent, type MayflyUiNode } from '../../../ui/src/index.ts'
import { TranscriptStream, type TranscriptViewFacts } from '../../src/components/transcript-view.ts'
import type { MayflyPointerEvent, MayflyPointerHit, MayflyPointerTarget, PointerRect } from '../../src/core/mouse.ts'
import type { MayflyComponents, MayflyEditor, MayflyFocusable } from '../../src/core/types.ts'
import {
  MayflyUiSurfaceRuntime,
  compileMayflyEditorShellNode,
  compileMayflyUiNode,
  compileMayflyUiSurfaceNode,
} from '../../src/core/ui-compiler.ts'
import { formLabelWidth, hitFormAt, hitFormFieldAt, paintFormField, type FormFieldPaint } from '../../src/core/ui-form-paint.ts'
import { createPromptModel, reducePrompt } from '../../src/core/ui-interaction-prompt.ts'
import { createSliderModel, reduceSlider, sliderActive } from '../../src/core/ui-interaction-slider.ts'
import { UiSurfaceModel, type UiSurfaceSnapshot } from '../../src/core/ui-interaction-surface.ts'
import { FlowListPainter, hitListAt, paintList, type ListPaintOptions, type ListRowSpec } from '../../src/core/ui-list-paint.ts'
import { measureActionSpans, measureHintSpans, renderActions, renderHintRow, type HintPart, type PatternFocus } from '../../src/core/ui-patterns.ts'
import { hitPromptAt, paintPrompt, UiPromptEditor, type PromptPaint } from '../../src/core/ui-prompt.ts'
import { BarredScrollView, ScrollRegion, type ScrollMemory } from '../../src/core/ui-scroll-region.ts'
import { hitSliderAt, paintSlider } from '../../src/core/ui-slider-paint.ts'
import { hitTabAt, paintTabs } from '../../src/core/ui-tabs-paint.ts'
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../src/core/width.ts'
import { plainColors } from '../helpers.ts'

const colors = plainColors()

const cleanups: (() => void)[] = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const cleanup of cleanups.splice(0)) cleanup()
})

interface PointerCompiledSurface extends MayflyFocusable, MayflyPointerTarget {
  render(width: number): string[]
  invalidate(): void
  hitChildSpan?(localX: number, localY: number, width: number, height: number): { readonly id: string, readonly rect: PointerRect } | undefined
  hitChildId?(localX: number, localY: number, width: number, height: number): string | undefined
}

function makePointerEvent(
  localX: number,
  localY: number,
  overrides: Partial<MayflyPointerEvent> = {},
): MayflyPointerEvent {
  return {
    kind: 'click',
    button: 'left',
    localX,
    localY,
    screenX: localX,
    screenY: localY,
    modifiers: { shift: false, alt: false, ctrl: false },
    isWindowActivation: false,
    ...overrides,
  }
}

interface TrackedEditor extends MayflyEditor {
  readonly cursorCalls: { readonly col: number, readonly row: number }[]
  placeCursorAtPoint(col: number, row: number): boolean
}

function createTrackedEditor(): TrackedEditor {
  let value = ''
  let cursor = 0
  const cursorCalls: { readonly col: number, readonly row: number }[] = []
  const editor = {
    cursorCalls,
    focused: false,
    onSubmit: undefined as ((value: string) => void) | undefined,
    onChange: undefined as ((value: string) => void) | undefined,
    onKey: undefined as ((data: string) => boolean) | undefined,
    disableSubmit: false,
    getText: () => value,
    getExpandedText: () => value,
    caretOffset: () => cursor,
    setText: (text: string) => { value = text; cursor = text.length },
    placeCursorAtPoint: (col: number, row: number) => {
      cursorCalls.push({ col, row })
      cursor = Math.max(0, Math.min(value.length, col))
      return true
    },
    handleInput: (data: string) => {
      if (editor.onKey?.(data) === true) return
      if (data === '\r') { if (!editor.disableSubmit) editor.onSubmit?.(value); return }
      if (/^[^\x00-\x1f\x7f-\x9f]+$/u.test(data)) {
        value = `${value.slice(0, cursor)}${data}${value.slice(cursor)}`
        cursor += data.length
        editor.onChange?.(value)
      }
    },
    renderContent: (width: number, masked = false) => {
      const shown = masked ? '•'.repeat(value.length) : value
      return shown.split('\n').map(line => truncateToWidth(line, width))
    },
    render: (width: number) => value.split('\n').map(line => truncateToWidth(line, width)),
    invalidate: () => {},
    addToHistory: () => {},
    getHistory: () => [],
    setShellMode: () => {},
    setPlaceholder: () => {},
    setGhostHint: () => {},
    setAutocompleteProvider: () => {},
    isShowingAutocomplete: () => false,
    completion: () => undefined,
    setTokenSource: () => {},
    tokenBackspace: () => false,
    getHistoryPastes: () => [],
    setTextFolding: () => {},
    onTokenChange: undefined,
    activeToken: () => undefined,
    replaceActiveToken: () => {},
    refreshAutocomplete: () => {},
    insertText: (text: string) => { value = `${value.slice(0, cursor)}${text}${value.slice(cursor)}`; cursor += text.length; editor.onChange?.(value) },
  } as unknown as TrackedEditor
  return editor
}

function makeComponents(editors?: TrackedEditor[]): MayflyComponents {
  return {
    visibleWidth,
    truncateToWidth,
    wrapText: wrapTextWithAnsi,
    createEditor: () => {
      const editor = createTrackedEditor()
      editors?.push(editor)
      return editor
    },
  } as unknown as MayflyComponents
}

function mountInteractive(
  node: MayflyUiNode,
  options: {
    width?: number
    height?: number
    flow?: boolean
    escapeHint?: 'close' | 'leave'
    dismissal?: 'confirm-dirty' | 'discard'
    onEvent?: (event: MayflyUiEvent) => void
    onClose?: () => void
    onEscape?: () => void
  } = {},
) {
  let viewport = { columns: options.width ?? 80, rows: options.height ?? 24 }
  const events: MayflyUiEvent[] = []
  const editors: TrackedEditor[] = []
  const components = makeComponents(editors)
  const closed = vi.fn(() => { options.onClose?.() })
  const snapshot: UiSurfaceSnapshot = {
    id: 'test-surface',
    node,
    revision: 1,
    source: [{ resourceId: 'res', revision: 1 }],
    scope: { kind: 'app', targetId: 'test' },
    update: { reason: 'data' },
    events: {
      prepare: async event => {
        events.push(event)
        options.onEvent?.(event)
        return { reply: { kind: 'completed' as const }, publish: () => true }
      },
    },
    definition: {
      onEvent: () => {},
      ...(options.dismissal === undefined ? {} : { dismissal: options.dismissal }),
    },
  }
  const model = new UiSurfaceModel('inst', snapshot, { close: closed })
  const runtime = new MayflyUiSurfaceRuntime(model)
  if (options.flow === true) runtime.flow = true
  const compile = (currentNode: MayflyUiNode = model.decisionNode ?? model.node!) => {
    const compiled = compileMayflyUiSurfaceNode(currentNode, {
      components,
      colors,
      getViewport: () => viewport,
      screenMode: 'alternate',
      contextHints: { enabled: true, focusWithoutControls: true },
      emit: event => model.emit(event),
      onUnhandledEscape: options.onEscape ?? (() => model.requestClose()),
      ...(options.escapeHint === undefined ? {} : { escapeHint: options.escapeHint }),
      surfaceRuntime: runtime,
    })
    if (!compiled.ok) throw new Error(compiled.message)
    const surface = compiled.value.component as unknown as PointerCompiledSurface
    surface.focused = true
    return surface
  }
  let surface = compile()
  cleanups.push(() => { runtime.dispose(); model.dispose() })
  return {
    model,
    runtime,
    components,
    editors,
    events,
    closed,
    get surface() { return surface },
    recompile: (nextNode?: MayflyUiNode) => { surface = compile(nextNode); return surface },
    setViewport: (columns: number, rows: number) => { viewport = { columns, rows } },
    renderPlain: (width = viewport.columns) => surface.render(width).map(line => stripVTControlCharacters(line)),
  }
}

function findTextCell(lines: readonly string[], needle: string): { readonly x: number, readonly y: number } {
  for (let y = 0; y < lines.length; y += 1) {
    const index = lines[y]!.indexOf(needle)
    if (index >= 0) return { x: visibleWidth(lines[y]!.slice(0, index)), y }
  }
  throw new Error(`Could not find "${needle}" in:\n${lines.join('\n')}`)
}

describe('slider and prompt interaction intents', () => {
  it('supports direct set intent on sliders (pin, unpin inherited, reject disabled/unknown/unchanged, single choice)', () => {
    const node = ui.slider({
      id: 'effort',
      inheritedId: 'medium',
      levels: [
        { id: 'low', label: 'low' },
        { id: 'medium', label: 'medium' },
        { id: 'high', label: 'high' },
        { id: 'max', label: 'max', disabled: true },
      ],
    })
    const initial = createSliderModel({ pagePath: [], controlId: 'effort' }, node)
    expect(sliderActive(initial)).toBe('medium')

    // Setting already-active level is a no-op
    expect(reduceSlider(initial, { kind: 'set', id: 'medium' }).model).toBe(initial)
    // Setting disabled or unknown level is a no-op
    expect(reduceSlider(initial, { kind: 'set', id: 'max' }).model).toBe(initial)
    expect(reduceSlider(initial, { kind: 'set', id: 'missing' }).model).toBe(initial)

    // Setting another enabled level pins it
    const pinned = reduceSlider(initial, { kind: 'set', id: 'high' }).model
    expect(pinned.pinned).toBe('high')
    expect(sliderActive(pinned)).toBe('high')

    // Setting inherited level unpins back to null
    const unpinned = reduceSlider(pinned, { kind: 'set', id: 'medium' }).model
    expect(unpinned.pinned).toBeNull()
    expect(sliderActive(unpinned)).toBe('medium')

    // Single enabled choice resting on nothing can still be set directly
    const lone = createSliderModel({ pagePath: [], controlId: 'one' }, ui.slider({
      id: 'one',
      levels: [{ id: 'only', label: 'only' }, { id: 'off', label: 'off', disabled: true }],
    }))
    expect(sliderActive(lone)).toBeUndefined()
    expect(reduceSlider(lone, { kind: 'set', id: 'only' }).model.pinned).toBe('only')
  })

  it('supports direct token-remove and itemId complete-accept intents on prompts', () => {
    const node = ui.prompt({
      id: 'ask',
      value: 'hello',
      tokens: [{ id: 't1', label: 'a.png', size: '2KB' }, { id: 't2', label: 'b.ts' }],
      completions: { items: [{ id: 'c1', label: '/help' }, { id: 'c2', label: '/model' }] },
    })
    const model = createPromptModel({ pagePath: [], controlId: 'ask' }, node)

    // Direct token-remove works even when text is non-empty and for non-last token
    const removed = reducePrompt(model, { kind: 'token-remove', tokenId: 't1' })
    expect(removed.effects).toEqual([{ kind: 'token-remove', tokenId: 't1' }])
    // Unknown token is a no-op
    expect(reducePrompt(model, { kind: 'token-remove', tokenId: 'missing' }).effects).toEqual([])
    // Clears selectedToken when removing the selected token
    const emptyModel = createPromptModel({ pagePath: [], controlId: 'ask' }, { ...node, value: '' })
    const selected = reducePrompt(emptyModel, { kind: 'backspace' }).model
    expect(selected.selectedToken).toBe('t2')
    const removedSelected = reducePrompt(selected, { kind: 'token-remove', tokenId: 't2' })
    expect(removedSelected.model.selectedToken).toBeUndefined()
    expect(removedSelected.effects).toEqual([{ kind: 'token-remove', tokenId: 't2' }])

    // Direct completion-accept by itemId works regardless of completion cursor index
    const accepted = reducePrompt(model, { kind: 'complete-accept', itemId: 'c2' })
    expect(accepted.effects).toEqual([{ kind: 'completion-accept', itemId: 'c2' }])
    expect(reducePrompt(model, { kind: 'complete-accept', itemId: 'unknown' }).effects).toEqual([])
    const dismissed = reducePrompt(model, { kind: 'complete-dismiss' }).model
    expect(reducePrompt(dismissed, { kind: 'complete-accept', itemId: 'c2' }).effects).toEqual([])
  })
})

describe('pure painter geometry helpers', () => {
  it('aligns measureActionSpans with renderActions for horizontal, focused, folded, and vertical modes', () => {
    const node = ui.actions({
      id: 'acts',
      items: [
        { id: 'save', label: 'Save', intent: 'primary', key: 's' },
        { id: 'del', label: 'Delete', intent: 'danger' },
        { id: 'skip', label: 'Disabled', disabled: true, disabledReason: 'locked' },
        { id: 'work', label: 'Busy', busy: true },
      ],
    })
    const unfocused: PatternFocus = { key: '', focused: false, marker: ' ' }
    const focusedSave: PatternFocus = { key: 'save', focused: true, marker: ' ' }

    // Empty items
    expect(measureActionSpans(ui.actions({ id: 'e', items: [] }), 40, unfocused, false)).toEqual([])

    // Horizontal wide unfocused & focused
    for (const focus of [unfocused, focusedSave]) {
      const rendered = stripVTControlCharacters(renderActions(node, 100, focus, colors, false)[0]!)
      const spans = measureActionSpans(node, 100, focus, false)
      expect(spans).toHaveLength(4)
      for (const span of spans) {
        expect(span.row).toBe(0)
        const slice = rendered.slice(span.startCol, span.endCol)
        expect(slice.trim().length).toBeGreaterThan(0)
      }
      expect(rendered.slice(spans[0]!.startCol, spans[0]!.endCol)).toContain('[ Save (s) ]')
      expect(rendered.slice(spans[1]!.startCol, spans[1]!.endCol)).toBe('! Delete')
    }

    // Horizontal narrow fold (`+N`)
    const narrowSpans = measureActionSpans(node, 22, unfocused, false)
    expect(narrowSpans.length).toBe(1)
    expect(narrowSpans[0]!.id).toBe('save')

    // Vertical layout
    const vertLines = renderActions(node, 40, focusedSave, colors, true).map(l => stripVTControlCharacters(l))
    const vertSpans = measureActionSpans(node, 40, focusedSave, true)
    expect(vertSpans).toHaveLength(4)
    vertSpans.forEach((span, row) => {
      expect(span.row).toBe(row)
      expect(vertLines[row]!.slice(span.startCol, span.endCol).trim().length).toBeGreaterThan(0)
    })
  })

  it('aligns measureHintSpans with renderHintRow', () => {
    const parts: HintPart[] = [
      { keys: 'y', label: 'yes' },
      { keys: 'n', label: 'no' },
      { keys: 'Esc' },
    ]
    for (const indent of [0, 2]) {
      const rendered = stripVTControlCharacters(renderHintRow(parts, colors, indent))
      const spans = measureHintSpans(parts, indent)
      expect(spans).toHaveLength(3)
      expect(rendered.slice(spans[0]!.startCol, spans[0]!.endCol)).toBe('y yes')
      expect(rendered.slice(spans[1]!.startCol, spans[1]!.endCol)).toBe('n no')
      expect(rendered.slice(spans[2]!.startCol, spans[2]!.endCol)).toBe('Esc')
    }
  })

  it('hit-tests tabs across horizontal strip, wizard, narrow fold, and vertical rail', () => {
    const focus = { key: 'a', focused: true, marker: ' ' }
    const strip = ui.tabs({
      id: 't',
      activeId: 'a',
      items: [
        { id: 'a', label: 'Alpha', count: 2 },
        { id: 'b', label: 'Beta', disabled: true },
        { id: 'c', label: 'Gamma', attention: true },
      ],
    })
    const wideLine = stripVTControlCharacters(paintTabs(strip, 60, focus, colors)[0]!)
    const posA = wideLine.indexOf('Alpha')
    const posB = wideLine.indexOf('Beta')
    const posC = wideLine.indexOf('Gamma')
    expect(hitTabAt(strip, 60, focus, [], undefined, posA, 0)).toEqual({ kind: 'tab', id: 'a', rect: { x: 0, y: 0, width: 9, height: 1 } })
    expect(hitTabAt(strip, 60, focus, [], undefined, posB, 0)).toBeUndefined()
    expect(hitTabAt(strip, 60, focus, [], undefined, posC, 0)).toEqual({ kind: 'tab', id: 'c', rect: { x: posC, y: 0, width: 7, height: 1 } })
    expect(hitTabAt(strip, 60, focus, [], undefined, posA, 1)).toBeUndefined()
    expect(hitTabAt(strip, 60, focus, [], undefined, -1, 0)).toBeUndefined()

    // Narrow folded strip (`‹ Alpha 2  Beta  +1 ›`)
    const foldedLine = stripVTControlCharacters(paintTabs(strip, 24, focus, colors)[0]!)
    expect(hitTabAt(strip, 24, focus, [], undefined, 0, 0)).toEqual({ kind: 'step', delta: -1, rect: { x: 0, y: 0, width: 1, height: 1 } })
    expect(hitTabAt(strip, 24, focus, [], undefined, foldedLine.indexOf('Alpha'), 0)).toEqual({ kind: 'tab', id: 'a', rect: { x: 2, y: 0, width: 9, height: 1 } })
    expect(hitTabAt(strip, 24, focus, [], undefined, foldedLine.indexOf('›'), 0)).toEqual({ kind: 'step', delta: 1, rect: { x: foldedLine.indexOf('+1'), y: 0, width: 4, height: 1 } })
    // Even narrower folded strip showing only active tab + rest
    const tightLine = stripVTControlCharacters(paintTabs(strip, 18, focus, colors)[0]!)
    expect(hitTabAt(strip, 18, focus, [], undefined, tightLine.indexOf('›'), 0)).toEqual({ kind: 'step', delta: 1, rect: { x: tightLine.indexOf('+2'), y: 0, width: 4, height: 1 } })
    // Folded at last tab (no `next`, `rest > 0`)
    const lastActive = { ...strip, activeId: 'c' }
    const lastFold = stripVTControlCharacters(paintTabs(lastActive, 18, focus, colors)[0]!)
    expect(hitTabAt(lastActive, 18, focus, [], undefined, lastFold.indexOf('Gamma'), 0)).toEqual({ kind: 'tab', id: 'c', rect: { x: 2, y: 0, width: 9, height: 1 } })
    expect(hitTabAt(lastActive, 18, focus, [], undefined, lastFold.indexOf('›'), 0)).toEqual({ kind: 'step', delta: 1, rect: { x: lastFold.indexOf('+2'), y: 0, width: 4, height: 1 } })

    // Wizard strip (wide & folded)
    const wizard = ui.tabs({
      id: 'w',
      mode: 'wizard',
      activeId: 's2',
      items: [
        { id: 's1', label: 'Region' },
        { id: 's2', label: 'Model' },
        { id: 's3', label: 'Review', review: true },
      ],
    })
    const wizLines = paintTabs(wizard, 60, focus, colors, ['s1']).map(l => stripVTControlCharacters(l))
    expect(hitTabAt(wizard, 60, focus, ['s1'], undefined, wizLines[0]!.indexOf('Region'), 0)).toEqual({ kind: 'tab', id: 's1', rect: { x: 0, y: 0, width: 8, height: 1 } })
    expect(hitTabAt(wizard, 60, focus, ['s1'], undefined, wizLines[0]!.indexOf('Model'), 0)).toEqual({ kind: 'tab', id: 's2', rect: { x: 13, y: 0, width: 7, height: 1 } })
    expect(hitTabAt(wizard, 60, focus, ['s1'], undefined, wizLines[0]!.indexOf('Model'), 1)).toBeUndefined()
    // Folded wizard (`‹ ● Model · 2/2 ›`)
    const wizFold = stripVTControlCharacters(paintTabs(wizard, 22, focus, colors, ['s1'])[0]!)
    expect(hitTabAt(wizard, 22, focus, ['s1'], undefined, 0, 0)).toEqual({ kind: 'step', delta: -1, rect: { x: 0, y: 0, width: 1, height: 1 } })
    expect(hitTabAt(wizard, 22, focus, ['s1'], undefined, wizFold.indexOf('Model'), 0)).toEqual({ kind: 'tab', id: 's2', rect: { x: 2, y: 0, width: 7, height: 1 } })
    expect(hitTabAt(wizard, 22, focus, ['s1'], undefined, wizFold.indexOf('2/2'), 0)).toBeUndefined()
    expect(hitTabAt(wizard, 22, focus, ['s1'], undefined, wizFold.indexOf('›'), 0)).toEqual({ kind: 'step', delta: 1, rect: { x: wizFold.indexOf('›'), y: 0, width: 1, height: 1 } })

    // Vertical rail with group headings & disabled item
    const rail = ui.tabs({
      id: 'r',
      orientation: 'vertical',
      activeId: 'g1',
      items: [
        { id: 'g1', label: 'General', group: 'Core' },
        { id: 'g2', label: 'Locked', group: 'Core', disabled: true },
        { id: 'g3', label: 'Theme', group: 'UI' },
      ],
    })
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 0)).toBeUndefined() // CORE heading
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 1)).toEqual({ kind: 'tab', id: 'g1', rect: { x: 1, y: 1, width: 24, height: 1 } })
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 2)).toBeUndefined() // disabled
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 3)).toBeUndefined() // UI heading
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 4)).toEqual({ kind: 'tab', id: 'g3', rect: { x: 1, y: 4, width: 24, height: 1 } })
    expect(hitTabAt(rail, 26, focus, [], undefined, 2, 5)).toBeUndefined()
    // Narrow rail (width <= 2) clamps cleanly without out-of-bounds x
    expect(hitTabAt(rail, 2, focus, [], undefined, 0, 1)).toEqual({ kind: 'tab', id: 'g1', rect: { x: 0, y: 1, width: 2, height: 1 } })
  })

  it('hit-tests sliders across wide track+labels+captions and narrow fold', () => {
    const node = ui.slider({
      id: 'effort',
      inheritedId: 'med',
      startCaption: 'Faster',
      endCaption: 'Deeper',
      levels: [
        { id: 'low', label: 'low' },
        { id: 'med', label: 'med' },
        { id: 'high', label: 'high' },
        { id: 'off', label: 'off', disabled: true },
      ],
    })
    const model = createSliderModel({ pagePath: [], controlId: 'effort' }, node)
    const wide = paintSlider({ node, model, width: 60, colors }).map(l => stripVTControlCharacters(l))
    expect(wide).toHaveLength(3)
    const medCol = wide[2]!.indexOf('med')
    const lowCol = wide[2]!.indexOf('low')
    const highCol = wide[2]!.indexOf('high')
    // Row 0 = caption (passive)
    expect(hitSliderAt(node, 60, true, { model }, wide[0]!.indexOf('Faster'), 0)).toBeUndefined()
    // Row 1 = track (snaps to nearest tick and highlights its label span on labelRow = 2)
    const caretCol = wide[1]!.indexOf('▲')
    expect(hitSliderAt(node, 60, true, { model }, caretCol, 1)).toEqual({ kind: 'level', id: 'med', rect: { x: medCol, y: 2, width: 'med (default)'.length, height: 1 } })
    expect(hitSliderAt(node, 60, true, { model }, lowCol, 1)).toEqual({ kind: 'level', id: 'low', rect: { x: lowCol, y: 2, width: 3, height: 1 } })
    expect(hitSliderAt(node, 60, true, { model }, wide[2]!.indexOf('off'), 1)).toBeUndefined()
    // Row 2 = labels
    expect(hitSliderAt(node, 60, true, { model }, highCol, 2)).toEqual({ kind: 'level', id: 'high', rect: { x: highCol, y: 2, width: 4, height: 1 } })
    expect(hitSliderAt(node, 60, true, { model }, wide[2]!.indexOf('(default)'), 2)).toEqual({ kind: 'level', id: 'med', rect: { x: medCol, y: 2, width: 'med (default)'.length, height: 1 } })
    expect(hitSliderAt(node, 60, true, { model }, wide[2]!.indexOf('off'), 2)).toBeUndefined()
    expect(hitSliderAt(node, 60, true, { model }, -1, 2)).toBeUndefined()

    // Narrow folded slider
    const fold = stripVTControlCharacters(paintSlider({ node, model, width: 24, colors })[0]!)
    expect(hitSliderAt(node, 24, true, { model }, 0, 0)).toEqual({ kind: 'step', delta: -1, rect: { x: 0, y: 0, width: 1, height: 1 } })
    expect(hitSliderAt(node, 24, true, { model }, fold.indexOf('med'), 0)).toEqual({ kind: 'level', id: 'med', rect: { x: fold.indexOf('med'), y: 0, width: 'med (default)'.length, height: 1 } })
    expect(hitSliderAt(node, 24, true, { model }, fold.indexOf('›'), 0)).toEqual({ kind: 'step', delta: 1, rect: { x: fold.indexOf('›'), y: 0, width: 4, height: 1 } })
    expect(hitSliderAt(node, 24, true, { model }, 4, 1)).toBeUndefined()
  })

  it('hit-tests FlowListPainter with under-chain mapping, disclosure glyphs, wrapMax more rows, and body prose', () => {
    const items: MayflyListItem[] = [
      { id: 'gap0', label: '', disabled: true, gap: true },
      { id: 'hdr-closed', label: '▸ Turn 1 · 2 tools', labelSpans: [{ text: '▸ ', tone: 'muted' }, { text: 'Turn 1 · 2 tools' }] },
      { id: 'hdr-open', label: '▾ Turn 2 · 1 tool', labelSpans: [{ text: '▾ ', tone: 'muted' }, { text: 'Turn 2 · 1 tool' }] },
      { id: 'prompt1', label: 'a very long prompt message that wraps across multiple lines cleanly when narrow', wrap: true, hang: 2, wrapMax: 1 },
      { id: 'tool1', label: '✓ Read file.ts' },
      { id: 'tool1.body.0', label: '  const x = 1', under: 'tool1', disabled: true },
      { id: 'tool1.more', label: '  … +5 more', under: 'tool1', disabled: true },
      { id: 'exp1', label: 'Expandable', body: 'line 1\n… +3 more' },
      { id: 'dead-owner', label: 'Dead', disabled: true },
      { id: 'dead-owner.sub', label: '  sub', under: 'dead-owner', disabled: true },
    ]
    const node = ui.list({ id: 'stream', role: 'browse', marker: 'band', items })
    const expanded = new Set(['exp1'])
    const painter = new FlowListPainter()
    painter.sync({
      node,
      width: 30,
      colors,
      model: {
        items,
        signature: 's1',
        specAt: (index): ListRowSpec => {
          const item = items[index]!
          const expandable = item.body !== undefined && item.bodyAlways !== true
          return { item, depth: 0, last: false, expandable, open: expandable && expanded.has(item.id), position: index }
        },
      },
      options: { rows: [], cursorId: undefined, focused: false, marker: ' ', selectedIds: [], flow: true },
    })

    // Gap row -> undefined
    expect(painter.hitAt(2, 0)).toBeUndefined()
    // Out of bounds -> undefined
    expect(painter.hitAt(-1, 1)).toBeUndefined()
    expect(painter.hitAt(2, 999)).toBeUndefined()

    // Collapsed header
    const hdrClosedY = painter.locate('hdr-closed')!
    expect(painter.hitAt(2, hdrClosedY)).toMatchObject({ itemId: 'hdr-closed', isHeadRow: true, onDisclosure: true, isCollapsed: true, isExpandable: true, isMoreRow: false, disabled: false })
    expect(painter.hitAt(10, hdrClosedY)).toMatchObject({ itemId: 'hdr-closed', isHeadRow: true, onDisclosure: false, isCollapsed: true, isExpandable: true })

    // Open header
    const hdrOpenY = painter.locate('hdr-open')!
    expect(painter.hitAt(2, hdrOpenY)).toMatchObject({ itemId: 'hdr-open', isHeadRow: true, onDisclosure: true, isCollapsed: false, isExpandable: true })
    expect(painter.hitAt(10, hdrOpenY)).toMatchObject({ itemId: 'hdr-open', isHeadRow: true, onDisclosure: false, isCollapsed: false, isExpandable: true })

    // Folded prompt wrapMax more row
    const promptY = painter.locate('prompt1')!
    expect(painter.hitAt(4, promptY)).toMatchObject({ itemId: 'prompt1', isHeadRow: true, isMoreRow: false })
    expect(painter.hitAt(4, promptY + 1)).toMatchObject({ itemId: 'prompt1', rowOffsetInItem: 1, isHeadRow: false, isMoreRow: true, isCollapsed: true })

    // Sub-item `under` resolution to owner
    const toolHeadY = painter.locate('tool1')!
    const toolBodyY = painter.locate('tool1.body.0')!
    const toolMoreY = painter.locate('tool1.more')!
    expect(painter.hitAt(4, toolHeadY)).toMatchObject({ itemId: 'tool1', rawItemId: 'tool1', isHeadRow: true, isMoreRow: false, disabled: false })
    expect(painter.hitAt(4, toolBodyY)).toMatchObject({ itemId: 'tool1', rawItemId: 'tool1.body.0', isHeadRow: false, isMoreRow: false, disabled: false })
    expect(painter.hitAt(4, toolMoreY)).toMatchObject({ itemId: 'tool1', rawItemId: 'tool1.more', isHeadRow: false, isMoreRow: true, disabled: false })

    // Native expandable body + disclosure glyph + `… +3 more` body row
    const expY = painter.locate('exp1')!
    expect(painter.hitAt(2, expY)).toMatchObject({ itemId: 'exp1', isHeadRow: true, onDisclosure: true, isExpandable: true, isCollapsed: false })
    expect(painter.hitAt(6, expY + 2)).toMatchObject({ itemId: 'exp1', isHeadRow: false, isMoreRow: true })

    // Disabled owner stays disabled
    const deadSubY = painter.locate('dead-owner.sub')!
    expect(painter.hitAt(4, deadSubY)).toMatchObject({ itemId: 'dead-owner', rawItemId: 'dead-owner.sub', disabled: true })
  })

  it('resolves owner items in FlowListPainter for nested tool runs, leading sub-items, group headings, and missing parents', () => {
    const items: MayflyListItem[] = [
      { id: 'grouped', label: 'Grouped item', group: 'Section A' },
      { id: 'run1', label: '▸ 2 tool calls' },
      { id: 'run1.item.0', label: '  Read a.ts', under: 'run1' },
      { id: 'run1.item.0.body.0', label: '    line a', under: 'run1.item.0', disabled: true },
      { id: 'run1.item.1', label: '  Read b.ts', under: 'run1' },
      { id: 'run1.item.1.body.0', label: '    line b', under: 'run1.item.1', disabled: true },
      { id: 'pre.earlier', label: '  … +2 earlier', under: 'pre', disabled: true },
      { id: 'pre', label: 'Main block' },
      { id: 'orphan', label: 'Orphan', under: 'missing-parent' },
    ]
    const node = ui.list({ id: 'stream', role: 'browse', marker: 'band', items })
    const painter = new FlowListPainter()
    painter.sync({
      node,
      width: 40,
      colors,
      model: {
        items,
        signature: 's2',
        specAt: (index): ListRowSpec => ({ item: items[index]!, depth: 0, last: false, expandable: false, open: false, position: index }),
      },
      options: { rows: [], cursorId: undefined, focused: false, marker: ' ', selectedIds: [], flow: true },
    })

    // Group heading row returns undefined; item row resolves cleanly
    const groupedY = painter.locate('grouped')!
    expect(groupedY).toBe(1)
    expect(painter.hitAt(4, 0)).toBeUndefined()
    expect(painter.hitAt(4, groupedY)).toMatchObject({ itemId: 'grouped', disabled: false })

    // Nested tool run: run head resolves to run1; calls and their disabled bodies resolve to each call
    const runY = painter.locate('run1')!
    const call0Y = painter.locate('run1.item.0')!
    const call0BodyY = painter.locate('run1.item.0.body.0')!
    const call1Y = painter.locate('run1.item.1')!
    const call1BodyY = painter.locate('run1.item.1.body.0')!
    expect(painter.hitAt(4, runY)).toMatchObject({ itemId: 'run1', rawItemId: 'run1' })
    expect(painter.hitAt(4, call0Y)).toMatchObject({ itemId: 'run1.item.0', rawItemId: 'run1.item.0' })
    expect(painter.hitAt(4, call0BodyY)).toMatchObject({ itemId: 'run1.item.0', rawItemId: 'run1.item.0.body.0' })
    expect(painter.hitAt(4, call1Y)).toMatchObject({ itemId: 'run1.item.1', rawItemId: 'run1.item.1' })
    expect(painter.hitAt(4, call1BodyY)).toMatchObject({ itemId: 'run1.item.1', rawItemId: 'run1.item.1.body.0' })

    // Sub-item placed BEFORE its owner resolves cleanly back to its owner
    const preEarlierY = painter.locate('pre.earlier')!
    const preY = painter.locate('pre')!
    expect(painter.hitAt(4, preEarlierY)).toMatchObject({ itemId: 'pre', rawItemId: 'pre.earlier', isMoreRow: true })
    expect(painter.hitAt(4, preY)).toMatchObject({ itemId: 'pre', rawItemId: 'pre' })

    // Missing parent stops cleanly without crashing
    const orphanY = painter.locate('orphan')!
    expect(painter.hitAt(4, orphanY)).toMatchObject({ itemId: 'orphan', disabled: false })
  })

  it('hit-tests windowed paintList rows, disclosure, input, filter, overflow arrows/more, and segment footer', () => {
    const seg = {
      label: 'Thinking',
      inheritedId: 'med',
      options: [{ id: 'low', label: 'low' }, { id: 'med', label: 'medium' }, { id: 'high', label: 'high' }],
    }
    const items: MayflyListItem[] = [
      { id: 'r1', label: 'One', group: 'G1', segment: seg },
      { id: 'r2', label: 'Two', group: 'G1', body: 'details' },
      { id: 'r3', label: 'Disabled', group: 'G1', disabled: true },
      { id: 'r4', label: '', group: 'G1', rule: 'sep' },
      { id: 'r5', label: 'Other', group: 'G1', input: { placeholder: 'type here' } },
      { id: 'r6', label: 'Six', group: 'G1' },
      { id: 'r7', label: 'Seven', group: 'G1' },
    ]
    const node = ui.list({ id: 'l', role: 'choose', maxRows: 5, items })
    const rows: ListRowSpec[] = items.map((item, idx) => ({ item, depth: 0, last: false, expandable: item.body !== undefined, open: false, position: idx }))
    const options: ListPaintOptions = {
      rows,
      cursorId: 'r1',
      focused: true,
      marker: ' ',
      selectedIds: [],
      lead: '/ query',
      segment: item => item.segment === undefined ? undefined : { segment: item.segment, pinned: null, active: 'med' },
    }
    const painted = paintList(node, 50, 12, colors, options).map(l => stripVTControlCharacters(l))
    // Row 0 = lead filter row
    expect(hitListAt(node, 50, 12, colors, options, 2, 0)).toEqual({ kind: 'filter', rect: { x: 1, y: 0, width: 48, height: 1 } })
    // Row 1 = G1 group heading
    expect(hitListAt(node, 50, 12, colors, options, 2, 1)).toBeUndefined()
    // Row 2 = r1
    expect(hitListAt(node, 50, 12, colors, options, 4, 2)).toEqual({ kind: 'row', itemId: 'r1', onDisclosure: false, onSegment: false, isInputRow: false, rect: { x: 1, y: 2, width: 48, height: 1 } })
    // Row 3 = r2 (expandable -> disclosure glyph at col 2)
    expect(hitListAt(node, 50, 12, colors, options, 2, 3)).toEqual({ kind: 'row', itemId: 'r2', onDisclosure: true, onSegment: false, isInputRow: false, rect: { x: 1, y: 3, width: 48, height: 1 } })
    expect(hitListAt(node, 50, 12, colors, options, 6, 3)).toEqual({ kind: 'row', itemId: 'r2', onDisclosure: false, onSegment: false, isInputRow: false, rect: { x: 1, y: 3, width: 48, height: 1 } })
    // Row 4 = disabled r3 -> undefined; col 0 shows ↓ overflow arrow
    expect(hitListAt(node, 50, 12, colors, options, 4, 4)).toBeUndefined()
    expect(hitListAt(node, 50, 12, colors, options, 0, 4)).toEqual({ kind: 'more', direction: 'down', rect: { x: 0, y: 4, width: 1, height: 1 } })
    // Row 5 = `… +N more`
    expect(hitListAt(node, 50, 12, colors, options, 4, 5)).toEqual({ kind: 'more', direction: 'down', rect: { x: 1, y: 5, width: 48, height: 1 } })
    // Segment footer row (`  ○ Thinking: medium (default)`)
    const segY = painted.findIndex(line => line.includes('Thinking:'))
    expect(hitListAt(node, 50, 12, colors, options, 4, segY)).toEqual({ kind: 'row', itemId: 'r1', onDisclosure: false, onSegment: true, segmentDelta: -1, isInputRow: false, rect: { x: 1, y: segY, width: 48, height: 1 } })
    expect(hitListAt(node, 50, 12, colors, options, 22, segY)).toEqual({ kind: 'row', itemId: 'r1', onDisclosure: false, onSegment: true, segmentDelta: 1, isInputRow: false, rect: { x: 1, y: segY, width: 48, height: 1 } })

    // Scrolled to bottom: `↑` arrow at (0, 0) & `… +N more` returns direction 'up', plus input row
    const { lead: _lead, ...withoutLead } = options
    const bottomOpts: ListPaintOptions = { ...withoutLead, cursorId: 'r7' }
    const bottomPainted = paintList(node, 50, 12, colors, bottomOpts).map(l => stripVTControlCharacters(l))
    expect(hitListAt(node, 50, 12, colors, bottomOpts, 0, 0)).toEqual({ kind: 'more', direction: 'up', rect: { x: 0, y: 0, width: 1, height: 1 } })
    const inputY = bottomPainted.findIndex(line => line.includes('Other'))
    expect(hitListAt(node, 50, 12, colors, bottomOpts, 4, inputY)).toEqual({ kind: 'row', itemId: 'r5', onDisclosure: false, onSegment: false, isInputRow: true, rect: { x: 1, y: inputY, width: 48, height: 1 } })
    const moreY = bottomPainted.findIndex(line => line.includes('more'))
    expect(hitListAt(node, 50, 12, colors, bottomOpts, 4, moreY)).toEqual({ kind: 'more', direction: 'up', rect: { x: 1, y: moreY, width: 48, height: 1 } })
  })

  it('hit-tests form fields (all 7 kinds, chevrons, inline picker, suggestions, conflict actions, submit)', () => {
    const fields = [
      { id: 'sel', kind: 'select' as const, label: 'Mode', value: 'b', options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }, { id: 'c', label: 'Gamma', disabled: true }] },
      { id: 'num', kind: 'number' as const, label: 'Port', value: 80, min: 1, max: 99, help: 'Server port' },
      { id: 'area', kind: 'textarea' as const, label: 'Notes', value: 'hello\nworld' },
      { id: 'txt', kind: 'input' as const, label: 'Host', value: 'loc', error: 'Bad host' },
      { id: 'sec', kind: 'secret' as const, label: 'Key', value: 'secret' },
      { id: 'mul', kind: 'multiselect' as const, label: 'Tags', value: ['x'], options: [{ id: 'x', label: 'X' }, { id: 'y', label: 'Y' }] },
      { id: 'tog', kind: 'toggle' as const, label: 'Auto', value: true, disabled: true },
    ]
    const labelWidth = formLabelWidth(fields)
    const base = (field: (typeof fields)[number], extra: Partial<FormFieldPaint> = {}): FormFieldPaint => ({
      field,
      decor: {},
      width: 50,
      focus: { key: field.id, focused: true, marker: ' ' },
      colors,
      text: key => key,
      labelWidth,
      ...extra,
    })

    // Select chevrons `‹ Beta ›` vs label/body
    const selPaint = base(fields[0]!)
    const selRow = stripVTControlCharacters(paintFormField(selPaint)[0]!)
    expect(hitFormFieldAt(selPaint, selRow.indexOf('‹'), 0)).toEqual({ kind: 'select-chevron', fieldId: 'sel', delta: -1, rect: { x: selRow.indexOf('‹'), y: 0, width: 1, height: 1 } })
    expect(hitFormFieldAt(selPaint, selRow.indexOf('›'), 0)).toEqual({ kind: 'select-chevron', fieldId: 'sel', delta: 1, rect: { x: selRow.indexOf('›'), y: 0, width: 1, height: 1 } })
    expect(hitFormFieldAt(selPaint, selRow.indexOf('Beta'), 0)).toEqual({ kind: 'field', fieldId: 'sel', rect: { x: 1, y: 0, width: 48, height: 1 } })

    // Select open inline picker
    const pickPaint = base(fields[0]!, { focus: { key: 'sel', focused: true, marker: ' ', editing: true, optionId: 'b' } })
    expect(hitFormFieldAt(pickPaint, 4, 0)).toEqual({ kind: 'field', fieldId: 'sel', rect: { x: 1, y: 0, width: 48, height: 1 } })
    expect(hitFormFieldAt(pickPaint, 6, 1)).toEqual({ kind: 'picker-option', fieldId: 'sel', optionId: 'a', disabled: false, rect: { x: 1, y: 1, width: 48, height: 1 } })
    expect(hitFormFieldAt(pickPaint, 6, 3)).toEqual({ kind: 'picker-option', fieldId: 'sel', optionId: 'c', disabled: true, rect: { x: 1, y: 3, width: 48, height: 1 } })

    // Number chevrons + heading + help line
    const numPaint = base(fields[1]!)
    const numRow = stripVTControlCharacters(paintFormField(numPaint)[0]!)
    expect(hitFormFieldAt(numPaint, 4, 0, 'Network')).toBeUndefined() // heading row
    expect(hitFormFieldAt(numPaint, numRow.indexOf('‹'), 1, 'Network')).toEqual({ kind: 'number-chevron', fieldId: 'num', delta: -1, rect: { x: numRow.indexOf('‹'), y: 1, width: 1, height: 1 } })
    expect(hitFormFieldAt(numPaint, numRow.indexOf('›'), 1, 'Network')).toEqual({ kind: 'number-chevron', fieldId: 'num', delta: 1, rect: { x: numRow.indexOf('›'), y: 1, width: 1, height: 1 } })
    expect(hitFormFieldAt(numPaint, 4, 2, 'Network')).toBeUndefined() // help row

    // Textarea box rows (side-borderless: text starts at col 4, width ruleWidth = 42)
    const areaPaint = base(fields[2]!)
    expect(hitFormFieldAt(areaPaint, 4, 0)).toEqual({ kind: 'field', fieldId: 'area', rect: { x: 1, y: 0, width: 48, height: 6 } })
    expect(hitFormFieldAt(areaPaint, 4, 1)).toEqual({ kind: 'field', fieldId: 'area', rect: { x: 1, y: 0, width: 48, height: 6 } }) // top rule
    expect(hitFormFieldAt(areaPaint, 6, 2)).toEqual({ kind: 'text-box', fieldId: 'area', col: 2, row: 0, rect: { x: 1, y: 2, width: 48, height: 1 } })
    expect(hitFormFieldAt(areaPaint, 7, 3)).toEqual({ kind: 'text-box', fieldId: 'area', col: 3, row: 1, rect: { x: 1, y: 3, width: 48, height: 1 } })
    expect(hitFormFieldAt(areaPaint, 49, 2)).toEqual({ kind: 'text-box', fieldId: 'area', col: 42, row: 0, rect: { x: 1, y: 2, width: 48, height: 1 } })

    // Text editing + error + suggestions + stacked narrow width
    const txtPaint = base(fields[3]!, { width: 16, editing: ['loc'], suggestions: ['localhost', 'localdomain'] })
    expect(hitFormFieldAt(txtPaint, 6, 1)).toEqual({ kind: 'text-box', fieldId: 'txt', col: 2, row: 0, rect: { x: 1, y: 1, width: 14, height: 1 } })
    expect(hitFormFieldAt(txtPaint, 4, 2)).toBeUndefined() // error line
    expect(hitFormFieldAt(txtPaint, 6, 3)).toEqual({ kind: 'suggestion', fieldId: 'txt', index: 0, value: 'localhost', rect: { x: 1, y: 3, width: 14, height: 1 } })
    expect(hitFormFieldAt(txtPaint, 6, 4)).toEqual({ kind: 'suggestion', fieldId: 'txt', index: 1, value: 'localdomain', rect: { x: 1, y: 4, width: 14, height: 1 } })

    // Disabled field -> undefined
    expect(hitFormFieldAt(base(fields[6]!), 4, 0)).toBeUndefined()

    // Full form hitFormAt with conflict choice buttons and trailing submit button
    const formEntries = [
      {
        paint: base(fields[4]!, { focus: { key: '', focused: false, marker: ' ' } }),
        heading: 'Auth',
        conflictActions: [{ id: 'source', label: 'Use current value' }, { id: 'draft', label: 'Keep my changes' }],
      },
    ]
    // Row 0: heading, Row 1: secret field, Row 2: conflict actions, Row 3: submit button
    expect(hitFormAt(formEntries, 60, 4, 0, { label: 'Save' })).toBeUndefined()
    expect(hitFormAt(formEntries, 60, 4, 1, { label: 'Save' })).toEqual({ kind: 'field', fieldId: 'sec', rect: { x: 1, y: 1, width: 48, height: 1 } })
    expect(hitFormAt(formEntries, 60, 3, 2, { label: 'Save' })).toEqual({ kind: 'conflict-action', fieldId: 'sec', actionId: 'source', rect: { x: 1, y: 2, width: 'Use current value'.length, height: 1 } })
    expect(hitFormAt(formEntries, 60, 24, 2, { label: 'Save' })).toEqual({ kind: 'conflict-action', fieldId: 'sec', actionId: 'draft', rect: { x: 21, y: 2, width: 'Keep my changes'.length, height: 1 } })
    expect(hitFormAt(formEntries, 60, 3, 3, { label: 'Save' })).toEqual({ kind: 'submit', rect: { x: 1, y: 3, width: '[ Save ]'.length, height: 1 } })
  })

  it('hit-tests prompt tokens (including folded), input caret, recall corner, and completions', () => {
    const components = makeComponents()
    const node = ui.prompt({
      id: 'p',
      value: 'line1\nline2',
      tokens: [{ id: 't1', label: 'img.png', size: '4KB' }, { id: 't2', label: 'app.ts' }],
      recall: [{ text: 'prev' }, { text: 'older' }],
      completions: { items: [{ id: 'c1', label: '/help' }, { id: 'c2', label: '/model' }] },
    })
    let model = createPromptModel({ pagePath: [], controlId: 'p' }, node)
    const makePaint = (width: number, m = model): PromptPaint => ({
      node, model: m, width, focused: true, colors, components, glyphs: 'unicode', translate: key => key, buffer: undefined,
    })

    const rows = paintPrompt(makePaint(70)).map(l => stripVTControlCharacters(l))
    const t1Start = rows[0]!.indexOf('[img.png')
    const t2Start = rows[0]!.indexOf('[app.ts')
    expect(hitPromptAt(makePaint(70), rows[0]!.indexOf('img.png'), 0)).toEqual({ kind: 'token-remove', tokenId: 't1', rect: { x: t1Start, y: 0, width: '[img.png 4KB ×]'.length, height: 1 } })
    expect(hitPromptAt(makePaint(70), rows[0]!.indexOf('app.ts'), 0)).toEqual({ kind: 'token-remove', tokenId: 't2', rect: { x: t2Start, y: 0, width: '[app.ts ×]'.length, height: 1 } })
    expect(hitPromptAt(makePaint(70), rows[0]!.indexOf('line1') + 2, 0)).toEqual({ kind: 'input', col: 2, row: 0 })
    expect(hitPromptAt(makePaint(70), 4, 1)).toEqual({ kind: 'input', col: 2, row: 1 })
    expect(hitPromptAt(makePaint(70), 4, 2)).toEqual({ kind: 'completion', itemId: 'c1', rect: { x: 1, y: 2, width: 68, height: 1 } })
    expect(hitPromptAt(makePaint(70), 4, 3)).toEqual({ kind: 'completion', itemId: 'c2', rect: { x: 1, y: 3, width: 68, height: 1 } })
    expect(hitPromptAt(makePaint(70), 4, 4)).toBeUndefined()

    // Empty prompt + placeholder
    const emptyNode = ui.prompt({ id: 'e', placeholder: 'Ask anything' })
    const emptyPaint: PromptPaint = { node: emptyNode, model: undefined, width: 40, focused: true, colors, components, glyphs: 'unicode', translate: key => key, buffer: undefined }
    expect(hitPromptAt(emptyPaint, 5, 0)).toEqual({ kind: 'input', col: 3, row: 0 })

    // Recall corner returns undefined
    const recalled = reducePrompt(createPromptModel({ pagePath: [], controlId: 'p' }, { ...node, value: '' }), { kind: 'recall', direction: 'older' }).model
    const recRows = paintPrompt(makePaint(70, recalled)).map(l => stripVTControlCharacters(l))
    expect(hitPromptAt(makePaint(70, recalled), recRows[0]!.indexOf('history'), 0)).toBeUndefined()

    // UiPromptEditor.placeCursorAtPoint forwards to underlying editor
    const editors: TrackedEditor[] = []
    const promptEditor = new UiPromptEditor(makeComponents(editors))
    expect(promptEditor.placeCursorAtPoint(4, 1)).toBe(true)
    expect(editors[0]!.cursorCalls).toEqual([{ col: 4, row: 1 }])
    promptEditor.release()
  })

  it('hit-tests and scrolls ScrollRegion (pill, more, scrollbar, jumpToRatio, jumpToTail) and BarredScrollView', () => {
    const components = makeComponents()
    let lines = Array.from({ length: 20 }, (_, i) => `row ${String(i)}`)
    const memory: ScrollMemory = { offset: 0, following: undefined, away: 0 }
    const child = { render: () => lines, invalidate: () => {} }
    const region = new ScrollRegion({
      child,
      memory,
      height: 5,
      expandedHeight: 12,
      fit: false,
      pill: true,
      more: true,
      follow: true,
      scrollbar: true,
      repaint: () => {},
      expanded: () => false,
      colors,
      components,
      pillText: count => `↓ ${String(count)} new · End`,
      moreText: count => `↓ ${String(count)} more`,
    })
    region.render(40)
    expect(region.contentOffset).toBe(15)
    // Scroll up away from tail, then grow content so pill appears
    expect(region.scrollBy(-10)).toBe(true)
    expect(region.contentOffset).toBe(5)
    lines = Array.from({ length: 24 }, (_, i) => `row ${String(i)}`)
    const regionLines = region.render(40).map(l => stripVTControlCharacters(l))
    // Scrollbar at cols 38..39 -> scrollbar hit omits hover rect and exposes revealScrollbar
    expect(region.hitAt(39, 0)).toEqual({ kind: 'scrollbar', ratio: 0 })
    expect(region.hitAt(39, 4)).toEqual({ kind: 'scrollbar', ratio: 1 })
    expect(region.revealScrollbar()).toBe(false) // focusGated and unfocused
    region.setScrollbarActive(true)
    expect(region.revealScrollbar()).toBe(true) // wakes cleanly when hidden and focused
    expect(region.revealScrollbar()).toBe(false) // already shown -> no duplicate transition
    region.setScrollbarActive(false)
    // Tail pill on right side of last row -> exact pill span
    const pillText = ' ↓ 4 new · End '
    const pillStart = 38 - pillText.length
    expect(regionLines[4]!.slice(pillStart, 38)).toBe(pillText)
    expect(region.hitAt(34, 4)).toEqual({ kind: 'pill', rect: { x: pillStart, y: 4, width: pillText.length, height: 1 } })
    // `↓ N more` on left side of last row -> row band inside contentWidth (38)
    expect(region.hitAt(2, 4)).toEqual({ kind: 'more', rect: { x: 1, y: 4, width: 36, height: 1 } })
    // Content area returns undefined
    expect(region.hitAt(4, 1)).toBeUndefined()
    expect(region.hitAt(-1, 1)).toBeUndefined()

    // jumpToRatio & jumpToTail
    expect(region.jumpToRatio(0)).toBe(true)
    expect(region.contentOffset).toBe(0)
    expect(region.jumpToRatio(0)).toBe(false)
    expect(region.jumpToTail()).toBe(true)
    expect(region.contentOffset).toBe(19)
    expect(region.jumpToTail()).toBe(false)

    // BarredScrollView scrollbar hit, revealScrollbar, isOverflowing, & jumpToRatio
    let barredRepaints = 0
    const barred = new BarredScrollView(child, {
      scrollbar: true,
      colors: () => colors,
      focusGated: false,
      repaint: () => { barredRepaints += 1 },
    })
    expect(barred.isOverflowing).toBe(false)
    expect(barred.revealScrollbar()).toBe(false)
    barred.updateLayout(24, 6, () => {})
    expect(barred.isOverflowing).toBe(true)
    expect(barred.revealScrollbar()).toBe(true)
    expect(barredRepaints).toBe(1)
    expect(barred.revealScrollbar()).toBe(false)
    expect(barredRepaints).toBe(1)
    expect(barred.hitAt(39, 3, 40, 6)).toEqual({ kind: 'scrollbar', ratio: 3 / 5 })
    expect(barred.hitAt(10, 3, 40, 6)).toBeUndefined()
    expect(barred.jumpToRatio(0.5)).toBe(true)
    expect(barred.scrollTop).toBe(9)
    expect(barred.jumpToRatio(0.5)).toBe(false)
  })
})

describe('CompiledSurface pointer interactions', () => {
  it('locks clicks to decisionStrip hints, guards window activation, and handles dirty backdrop close', () => {
    const view = mountInteractive(ui.surface({
      title: 'Settings',
      chrome: 'overlay',
      child: ui.form({
        id: 'cfg',
        fields: [{ id: 'name', kind: 'input', label: 'Name', value: 'old' }],
      }),
    }))
    // Make form dirty
    view.model.edit({ pagePath: [], formId: 'cfg', fieldId: 'name' }, 'changed')
    expect(view.model.formsDirty).toBe(true)

    // Backdrop close on dirty form opens confirmation decisionStrip instead of closing
    expect(view.surface.requestBackdropClose?.()).toBe(true)
    expect(view.model.decisionNode).toBeDefined()
    expect(view.closed).not.toHaveBeenCalled()

    // Recompile with decisionNode (matching surface-renderer.ts)
    view.recompile()
    const lines = view.renderPlain()
    const yesPos = findTextCell(lines, 'y yes')
    const noPos = findTextCell(lines, 'n no')

    // Non-hint area inside decisionStrip is locked (`chrome`) and swallowed
    expect(view.surface.hitKind?.(2, 0, 80, lines.length)).toEqual({ kind: 'chrome', targetKey: 'decision:locked' })
    expect(view.surface.handlePointer?.(makePointerEvent(2, 0), 80, lines.length)).toBe(true)
    expect(view.model.decisionNode).toBeDefined()

    // Window activation click on `y yes` is swallowed (never accepts decision!)
    expect(view.surface.hitKind?.(yesPos.x, yesPos.y, 80, lines.length)).toMatchObject({ kind: 'chrome' })
    expect(view.surface.handlePointer?.(makePointerEvent(yesPos.x, yesPos.y, { isWindowActivation: true }), 80, lines.length)).toBe(true)
    expect(view.model.decisionNode).toBeDefined()
    expect(view.closed).not.toHaveBeenCalled()

    // Genuine click on `n no` cancels the confirmation without closing
    expect(view.surface.handlePointer?.(makePointerEvent(noPos.x, noPos.y), 80, lines.length)).toBe(true)
    expect(view.model.decisionNode).toBeUndefined()
    expect(view.closed).not.toHaveBeenCalled()

    // Re-open decision and click `y yes` to confirm discard
    view.surface.requestBackdropClose?.()
    view.recompile()
    const lines2 = view.renderPlain()
    const yes2 = findTextCell(lines2, 'y yes')
    expect(view.surface.handlePointer?.(makePointerEvent(yes2.x, yes2.y), 80, lines2.length)).toBe(true)
    expect(view.model.decisionNode).toBeUndefined()
    expect(view.events.some(event => event.kind === 'dismiss')).toBe(true)
  })

  it('guards DecisionCard / choose lists, actions, and slider against window-activation clicks', () => {
    const view = mountInteractive(compose.decisionLane({
      title: 'Approve command?',
      choices: [
        { id: 'allow', label: 'Allow once' },
        { id: 'deny', label: 'Deny' },
      ],
    }))
    const lines = view.renderPlain()
    const allow = findTextCell(lines, 'Allow once')

    // Window activation click does NOT accept
    expect(view.surface.handlePointer?.(makePointerEvent(allow.x, allow.y, { isWindowActivation: true }), 80, lines.length)).toBe(true)
    expect(view.events).toHaveLength(0)

    // Non-left button click returns false
    expect(view.surface.handlePointer?.(makePointerEvent(allow.x, allow.y, { button: 'right' }), 80, lines.length)).toBe(false)

    // Genuine left click on `choose` list single-click accepts
    expect(view.surface.handlePointer?.(makePointerEvent(allow.x, allow.y), 80, lines.length)).toBe(true)
    expect(view.events.some(event => event.kind === 'activate' && event.actionId === 'decision.choose')).toBe(true)
  })

  it('dispatches choose-multiple toggle, choose input row, flat browse choose+segment, tree disclosure, and empty actions', () => {
    // Choose multiple + input row
    const multi = mountInteractive(ui.list({
      id: 'opts',
      role: 'choose',
      mode: 'multiple',
      marks: true,
      selectedIds: [],
      items: [
        { id: 'a', label: 'Alpha' },
        { id: 'other', label: 'Other', input: { placeholder: 'custom' } },
      ],
    }))
    const mLines = multi.renderPlain()
    const aPos = findTextCell(mLines, 'Alpha')
    const otherPos = findTextCell(mLines, 'Other')
    expect(multi.surface.hitKind?.(otherPos.x, otherPos.y, 80, mLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'list:opts:other',
      hoverRect: { x: 1, y: otherPos.y, width: 78, height: 1 },
    })
    expect(multi.surface.handlePointer?.(makePointerEvent(aPos.x, aPos.y), 80, mLines.length)).toBe(true)
    expect(multi.model.choice({ pagePath: [], controlId: 'opts' })?.selectedIds).toEqual(['a'])
    expect(multi.surface.handlePointer?.(makePointerEvent(otherPos.x, otherPos.y), 80, mLines.length)).toBe(true)
    expect(multi.model.choice({ pagePath: [], controlId: 'opts' })?.focusedId).toBe('other')

    // Flat browse list with `acceptVerb: 'choose'` + segment footer (ModelPicker shape)
    const seg = { label: 'Thinking', inheritedId: 'med', options: [{ id: 'low', label: 'low' }, { id: 'med', label: 'medium' }, { id: 'high', label: 'high' }] }
    const picker = mountInteractive(ui.list({
      id: 'models',
      role: 'browse',
      acceptVerb: 'choose',
      items: [
        { id: 'm1', label: 'Model One', segment: seg },
        { id: 'm2', label: 'Model Two', segment: seg },
      ],
    }))
    const pLines = picker.renderPlain()
    // Click right side of segment footer -> steps segment without accepting!
    const segPos = findTextCell(pLines, 'medium')
    expect(picker.surface.handlePointer?.(makePointerEvent(segPos.x + 2, segPos.y), 80, pLines.length)).toBe(true)
    expect(picker.model.choice({ pagePath: [], controlId: 'models' })?.segments?.m1).toBe('high')
    expect(picker.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)
    // Click Model Two label -> flat `acceptVerb: 'choose'` accepts on single-click!
    const m2Pos = findTextCell(pLines, 'Model Two')
    expect(picker.surface.handlePointer?.(makePointerEvent(m2Pos.x, m2Pos.y), 80, pLines.length)).toBe(true)
    expect(picker.events.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'm2')).toBe(true)

    // Tree browse list: disclosure toggles immediately without accepting; 1st click focuses, double-click expands/accepts
    const tree = mountInteractive(ui.list({
      id: 'agents',
      role: 'browse',
      tree: true,
      filterable: true,
      filterMode: 'slash',
      items: [
        { id: 'root', label: 'Parent' },
        { id: 'child', label: 'Child', parentId: 'root' },
        { id: 'leaf', label: 'Leaf', body: 'body text' },
      ],
    }))
    const tLines = tree.renderPlain()
    // Clicking `▸` on root expands without accepting
    expect(tree.surface.handlePointer?.(makePointerEvent(2, 0), 80, tLines.length)).toBe(true)
    expect(tree.model.choice({ pagePath: [], controlId: 'agents' })?.expandedIds).toContain('root')
    expect(tree.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)
    // 1st click on Leaf focuses it; 2nd click on already-focused Leaf expands its body
    const tLines2 = tree.renderPlain()
    const leafPos = findTextCell(tLines2, 'Leaf')
    expect(tree.surface.handlePointer?.(makePointerEvent(leafPos.x, leafPos.y), 80, tLines2.length)).toBe(true)
    expect(tree.model.choice({ pagePath: [], controlId: 'agents' })?.focusedId).toBe('leaf')
    expect(tree.model.choice({ pagePath: [], controlId: 'agents' })?.expandedIds).not.toContain('leaf')
    expect(tree.surface.handlePointer?.(makePointerEvent(leafPos.x, leafPos.y), 80, tLines2.length)).toBe(true)
    expect(tree.model.choice({ pagePath: [], controlId: 'agents' })?.expandedIds).toContain('leaf')

    // Empty list with `ui.empty({ actions })`
    const emptyView = mountInteractive(ui.list({
      id: 'empty',
      role: 'browse',
      items: [],
      empty: ui.empty({
        title: 'Nothing here',
        actions: ui.actions({ id: 'empty-acts', items: [{ id: 'create', label: 'Create', intent: 'primary' }] }),
      }),
    }))
    const eLines = emptyView.renderPlain()
    const createPos = findTextCell(eLines, 'Create')
    expect(emptyView.surface.handlePointer?.(makePointerEvent(createPos.x, createPos.y), 80, eLines.length)).toBe(true)
    expect(emptyView.events.some(e => e.kind === 'activate' && e.actionId === 'create')).toBe(true)
  })

  it('omits hover bands in TranscriptView flow list while keeping selectable drag coexistence and 1st-click focus vs 2nd-click/direct toggle', async () => {
    const facts: TranscriptViewFacts = {
      turns: [{
        id: 'turn-1',
        number: 1,
        rows: [
          { kind: 'prompt', id: 'turn-1.prompt', text: 'First prompt line with enough words to wrap onto a second line cleanly when rendered at width 60', open: true, attachments: [] },
          { kind: 'header', id: 'turn-1.hdr', mood: 'done', open: false, label: 'Turn 1', tail: ' · 2s' },
          { kind: 'answer', id: 'turn-1.ans', text: 'Here is a regular assistant answer paragraph.\n\nSecond paragraph of the assistant answer.' },
          { kind: 'tool', id: 'turn-1.tool', state: 'ok', name: 'Read', target: 'foo.ts', body: [{ text: 'const x = 1' }], more: '… +8 more' },
          { kind: 'interrupted', id: 'turn-1.int', text: 'Interrupted by user' },
        ],
        closing: 'Done in 2s',
      }],
      queued: [{ id: 'q1', text: 'Queued follow-up message', suffix: '⏎ queued', lane: 'turn', open: true }],
    }
    const view = mountInteractive(TranscriptStream(facts), { flow: true, width: 60 })
    // Start unfocused (simulating normal chat mode where the prompt editor holds focus).
    view.surface.focused = false
    const lines = view.renderPlain(60)
    const promptHead = findTextCell(lines, 'First prompt line')
    const promptWrap = findTextCell(lines, 'rendered at width 60')
    const hdrDisc = findTextCell(lines, '▸')
    const hdr = findTextCell(lines, 'Turn 1')
    const prose1 = findTextCell(lines, 'assistant answer paragraph')
    const prose2 = findTextCell(lines, 'Second paragraph')
    const toolHead = findTextCell(lines, 'foo.ts')
    const toolBody = findTextCell(lines, 'const x = 1')
    const toolMore = findTextCell(lines, '… +8 more')
    const interrupted = findTextCell(lines, 'Interrupted by user')
    const closing = findTextCell(lines, 'Done in 2s')
    const queued = findTextCell(lines, 'Queued follow-up')

    // Unowned disabled rows (`interrupted`, `closing`) stay inert (`none`)
    expect(view.surface.hitKind?.(interrupted.x, interrupted.y, 60, lines.length)).toEqual({ kind: 'none' })
    expect(view.surface.hitKind?.(closing.x, closing.y, 60, lines.length)).toEqual({ kind: 'none' })

    // Every enabled conversation block omits `hoverRect` so moving or scrolling over the stream stays visually calm,
    // while classifying text as `'selectable'` for drag-to-select & copy coexistence.
    expect(promptWrap.y).toBeGreaterThan(promptHead.y)
    expect(view.surface.hitKind?.(promptHead.x, promptHead.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.prompt',
    })
    expect(view.surface.hitKind?.(promptWrap.x, promptWrap.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.prompt',
    })

    expect(prose2.y).toBeGreaterThan(prose1.y)
    expect(view.surface.hitKind?.(prose1.x, prose1.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.ans',
    })
    expect(view.surface.hitKind?.(prose2.x, prose2.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.ans',
    })

    // Tool call head, body, and `… +8 more` share the owner targetKey without painting hover bands
    expect(toolMore.y - toolHead.y + 1).toBe(3)
    expect(view.surface.hitKind?.(toolHead.x, toolHead.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.tool',
    })
    expect(view.surface.hitKind?.(toolBody.x, toolBody.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.tool',
    })
    expect(view.surface.hitKind?.(toolMore.x, toolMore.y, 60, lines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'flow:stream:turn-1.tool',
    })

    // Collapsed header disclosure glyph returns `chrome`, header text returns `selectable`, both without hoverRect
    expect(view.surface.hitKind?.(hdrDisc.x, hdrDisc.y, 60, lines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'flow:stream:turn-1.hdr',
    })
    expect(view.surface.hitKind?.(hdr.x, hdr.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.hdr',
    })

    // Queued message is selectable without hoverRect
    expect(view.surface.hitKind?.(queued.x, queued.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:queued.q1',
    })

    // 1st stationary click on an expanded block (assistant answer) focuses it WITHOUT emitting selection-accept!
    expect(view.surface.handlePointer?.(makePointerEvent(prose1.x, prose1.y), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.model.choice({ pagePath: [], controlId: 'stream' })?.focusedId).toBe('turn-1.ans')
    expect(view.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)

    // Once focused (`Ctrl+X` mode active), hovering neither the selected block nor any other block paints a hover band
    view.surface.focused = true
    expect(view.surface.hitKind?.(prose1.x, prose1.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.ans',
    })
    expect(view.surface.hitKind?.(toolBody.x, toolBody.y, 60, lines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:stream:turn-1.tool',
    })

    // Non-virtual flow list (e.g. stream search-select with `highlight.current`) also omits `hoverRect` and stays selectable
    const searchedView = mountInteractive(
      TranscriptStream(facts, undefined, { pattern: 'assistant', caseSensitive: false, current: 0 }),
      { flow: true, width: 60 },
    )
    const searchedLines = searchedView.renderPlain(60)
    const searchedProse = findTextCell(searchedLines, 'assistant answer paragraph')
    expect(searchedView.surface.hitKind?.(searchedProse.x, searchedProse.y, 60, searchedLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'list:stream:turn-1.ans',
    })
    expect(searchedView.surface.handlePointer?.(makePointerEvent(searchedProse.x, searchedProse.y), 60, searchedLines.length)).toBe(true)

    // Clicking a DIFFERENT expanded block (`toolBody`) moves focus without prematurely toggling it
    expect(view.surface.handlePointer?.(makePointerEvent(toolBody.x, toolBody.y), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.model.choice({ pagePath: [], controlId: 'stream' })?.focusedId).toBe('turn-1.tool')
    expect(view.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)

    // 2nd click on that ALREADY-focused tool block activates (`selection-accept`)!
    expect(view.surface.handlePointer?.(makePointerEvent(toolBody.x, toolBody.y), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.events.filter(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'turn-1.tool')).toHaveLength(1)

    // Double-click on an unfocused/other expanded block (`promptHead`) focuses AND immediately activates!
    expect(view.surface.handlePointer?.(makePointerEvent(promptHead.x, promptHead.y, { kind: 'double-click' }), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.model.choice({ pagePath: [], controlId: 'stream' })?.focusedId).toBe('turn-1.prompt')
    expect(view.events.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'turn-1.prompt')).toBe(true)

    // 1st click on collapsed header (`▸ Turn 1`) or `… +8 more` immediately focuses AND toggles!
    view.surface.focused = false
    expect(view.surface.handlePointer?.(makePointerEvent(hdr.x, hdr.y), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.events.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'turn-1.hdr')).toBe(true)

    expect(view.surface.handlePointer?.(makePointerEvent(toolMore.x, toolMore.y), 60, lines.length)).toBe(true)
    await Promise.resolve()
    expect(view.events.filter(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'turn-1.tool')).toHaveLength(2)

    // Wheel over flow list returns false so outer TailScrollView scrolls the transcript
    expect(view.surface.handleWheel?.('up', prose1.x, prose1.y, 60, lines.length)).toBe(false)

    // Standalone flow list compiled WITHOUT UiSurfaceModel (falls back to roving patternFocus key)
    const standaloneEvents: MayflyUiEvent[] = []
    const standaloneRuntime = new MayflyUiSurfaceRuntime()
    standaloneRuntime.flow = true
    const compiled = compileMayflyUiSurfaceNode(ui.list({
      id: 'solo-flow',
      role: 'browse',
      marker: 'band',
      items: [{ id: 'a', label: 'Block Alpha' }, { id: 'b', label: 'Block Beta' }],
    }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 10 }),
      screenMode: 'alternate',
      surfaceRuntime: standaloneRuntime,
      emit: event => { standaloneEvents.push(event) },
    })
    if (!compiled.ok) throw new Error(compiled.message)
    const soloSurface = compiled.value.component as unknown as PointerCompiledSurface
    const soloLines = soloSurface.render(40).map(l => stripVTControlCharacters(l))
    const beta = findTextCell(soloLines, 'Block Beta')
    expect(soloSurface.hitKind?.(beta.x, beta.y, 40, soloLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:solo-flow:b',
    })
    // 1st click focuses 'b' without activating; 2nd click while focused activates!
    expect(soloSurface.handlePointer?.(makePointerEvent(beta.x, beta.y), 40, soloLines.length)).toBe(true)
    expect(standaloneEvents).toHaveLength(0)
    compiled.value.focusTarget!.focused = true
    expect(soloSurface.hitKind?.(beta.x, beta.y, 40, soloLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'flow:solo-flow:b',
    })
    expect(soloSurface.handlePointer?.(makePointerEvent(beta.x, beta.y), 40, soloLines.length)).toBe(true)
    expect(standaloneEvents).toContainEqual({ kind: 'selection-accept', pagePath: [], controlId: 'solo-flow', selectedIds: ['b'] })
  })

  it('handles tabs, folded strips, rails, wizard validation, and editing commit on tab switch', () => {
    // Wizard with required field on step 1
    const wiz = mountInteractive(patterns.wizard({
      id: 'setup',
      title: 'Setup',
      steps: [
        {
          id: 'step1',
          label: 'Account',
          forms: ['f1'],
          body: ui.form({ id: 'f1', fields: [{ id: 'email', kind: 'input', label: 'Email', value: '', required: true }] }),
        },
        { id: 'step2', label: 'Finish', body: ui.text('Done') },
      ],
    }))
    const wLines = wiz.renderPlain()
    const step2Pos = findTextCell(wLines, 'Finish')
    // Clicking step 2 while required email is empty is blocked by wizard validation
    expect(wiz.surface.handlePointer?.(makePointerEvent(step2Pos.x, step2Pos.y), 80, wLines.length)).toBe(true)
    expect(wiz.model.activeTab({ pagePath: [], controlId: 'setup' })).toBe('step1')

    // Click Email field, type text, then click Finish tab -> commits edit & advances to step 2!
    const emailPos = findTextCell(wLines, 'Email:')
    expect(wiz.surface.handlePointer?.(makePointerEvent(emailPos.x + 8, emailPos.y), 80, wLines.length)).toBe(true)
    wiz.surface.handleInput?.('a@b.com')
    const wLines2 = wiz.renderPlain()
    const step2Pos2 = findTextCell(wLines2, 'Finish')
    expect(wiz.surface.handlePointer?.(makePointerEvent(step2Pos2.x, step2Pos2.y), 80, wLines2.length)).toBe(true)
    expect(wiz.model.activeTab({ pagePath: [], controlId: 'setup' })).toBe('step2')

    // Narrow folded tab strip `‹`/`›` stepping
    const tabs = mountInteractive(compose.tabs({
      tabs: {
        id: 'nav',
        activeId: 'one',
        items: [
          { id: 'one', label: 'First Section' },
          { id: 'two', label: 'Second Section' },
          { id: 'three', label: 'Third Section' },
        ],
      },
      pages: { one: ui.text('P1'), two: ui.text('P2'), three: ui.text('P3') },
    }), { width: 24, height: 10 })
    const narrowLines = tabs.renderPlain(24)
    const rightChevron = findTextCell(narrowLines, '›')
    expect(tabs.surface.handlePointer?.(makePointerEvent(rightChevron.x, rightChevron.y), 24, narrowLines.length)).toBe(true)
    expect(tabs.model.activeTab({ pagePath: [], controlId: 'nav' })).toBe('two')
    const narrowLines2 = tabs.renderPlain(24)
    expect(tabs.surface.handlePointer?.(makePointerEvent(0, 0), 24, narrowLines2.length)).toBe(true)
    expect(tabs.model.activeTab({ pagePath: [], controlId: 'nav' })).toBe('one')

    // Vertical rail click
    const rail = mountInteractive(compose.rail({
      rail: {
        id: 'sec',
        activeId: 'a',
        items: [
          { id: 'a', label: 'General', group: 'Main' },
          { id: 'b', label: 'Mouse', group: 'Main' },
        ],
      },
      pages: { a: ui.text('A body'), b: ui.text('B body') },
    }))
    const rLines = rail.renderPlain()
    const mousePos = findTextCell(rLines, 'Mouse')
    expect(rail.surface.handlePointer?.(makePointerEvent(mousePos.x, mousePos.y), 80, rLines.length)).toBe(true)
    expect(rail.model.activeTab({ pagePath: [], controlId: 'sec' })).toBe('b')
  })

  it('handles all form clicks: toggle, select chevrons & picker, multiselect, number chevrons, text/suggestions, and conflict resolution', () => {
    const makeFormNode = (nameVal = 'abc') => ui.form({
      id: 'f',
      fields: [
        { id: 'name', kind: 'input', label: 'Name', value: nameVal, suggestions: ['abcdef', 'abxyz'] },
        { id: 'mode', kind: 'select', label: 'Mode', value: 'a', options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }, { id: 'c', label: 'Disabled', disabled: true }] },
        { id: 'tags', kind: 'multiselect', label: 'Tags', value: ['t1'], options: [{ id: 't1', label: 'One' }, { id: 't2', label: 'Two' }] },
        { id: 'port', kind: 'number', label: 'Port', value: 10, min: 0, max: 20, step: 2 },
        { id: 'flag', kind: 'toggle', label: 'Flag', value: false },
      ],
    })
    const view = mountInteractive(makeFormNode())
    let lines = view.renderPlain()

    // Toggle flips immediately
    const flagPos = findTextCell(lines, '[off]')
    expect(view.surface.handlePointer?.(makePointerEvent(flagPos.x, flagPos.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.flag?.value).toBe(true)

    // Focus select, click `›` chevron cycles to Beta, then click body opens inline picker, click Alpha selects & closes
    const modePos = findTextCell(lines, 'Alpha')
    expect(view.surface.handlePointer?.(makePointerEvent(modePos.x, modePos.y), 80, lines.length)).toBe(true)
    // Clicking unfocused select opens picker immediately; click Beta option to select & close
    lines = view.renderPlain()
    const betaOpt = findTextCell(lines, 'Beta')
    const disOpt = findTextCell(lines, 'Disabled')
    expect(view.surface.hitKind?.(disOpt.x, disOpt.y, 80, lines.length)).toEqual({ kind: 'none' })
    expect(view.surface.handlePointer?.(makePointerEvent(betaOpt.x, betaOpt.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.mode?.value).toBe('b')

    // Now mode is focused (not picking) so chevrons `‹ Beta ›` show: click `‹` cycles back to Alpha!
    lines = view.renderPlain()
    const leftChev = findTextCell(lines, '‹')
    expect(view.surface.handlePointer?.(makePointerEvent(leftChev.x, leftChev.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.mode?.value).toBe('a')

    // Multiselect: open picker and toggle Two
    const tagsPos = findTextCell(lines, 'One')
    expect(view.surface.handlePointer?.(makePointerEvent(tagsPos.x, tagsPos.y), 80, lines.length)).toBe(true)
    lines = view.renderPlain()
    const twoOpt = findTextCell(lines, 'Two')
    expect(view.surface.handlePointer?.(makePointerEvent(twoOpt.x, twoOpt.y), 80, lines.length)).toBe(true)
    // Click header to apply & close multiselect picker
    const tagsHeader = findTextCell(lines, 'Tags')
    expect(view.surface.handlePointer?.(makePointerEvent(tagsHeader.x, tagsHeader.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.tags?.value).toEqual(['t1', 't2'])

    // Text field: click enters editing & shows suggestions; clicking suggestion completes value
    lines = view.renderPlain()
    const namePos = findTextCell(lines, 'abc')
    expect(view.surface.handlePointer?.(makePointerEvent(namePos.x, namePos.y), 80, lines.length)).toBe(true)
    lines = view.renderPlain()
    const sugPos = findTextCell(lines, 'abcdef')
    expect(view.surface.handlePointer?.(makePointerEvent(sugPos.x, sugPos.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.name?.value).toBe('abcdef')

    // Number field: click focuses, then exit editing by clicking another field? Wait: number enters editing on click, check chevron when focused via keyboard!
    lines = view.renderPlain()
    const portPos = findTextCell(lines, '10')
    expect(view.surface.handlePointer?.(makePointerEvent(portPos.x, portPos.y), 80, lines.length)).toBe(true)
    // Press Esc to leave editing while staying focused on number -> chevrons `‹ 10 ›` show!
    view.surface.handleInput?.('\x1b')
    lines = view.renderPlain()
    const numRight = findTextCell(lines, '›')
    expect(view.surface.handlePointer?.(makePointerEvent(numRight.x, numRight.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.port?.value).toBe('12')

    // Conflict resolution buttons (`Use current value` / `Keep my changes`)
    view.model.receive({
      ...view.model.registration,
      revision: 2,
      node: makeFormNode('server-updated'),
    })
    view.recompile()
    lines = view.renderPlain()
    const keepPos = findTextCell(lines, 'Keep my changes')
    expect(view.surface.handlePointer?.(makePointerEvent(keepPos.x, keepPos.y), 80, lines.length)).toBe(true)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.name?.conflict).toBe(false)
    expect(view.model.form({ pagePath: [], formId: 'f' })?.fields.name?.value).toBe('abcdef')
  })

  it('handles actions (invoke, unavailableActions warning, confirm, disabled/busy), slider, prompt, and loader cancel', () => {
    const view = mountInteractive(ui.stack.column([
      ui.list({
        id: 'rows',
        role: 'browse',
        items: [{ id: 'r1', label: 'Row 1', unavailableActions: { run: 'Not ready yet' } }],
      }),
      ui.actions({
        id: 'acts',
        items: [
          { id: 'run', label: 'Run', selections: [{ pagePath: [], controlId: 'rows' }] },
          { id: 'del', label: 'Delete', intent: 'danger', confirm: 'Delete item?' },
          { id: 'off', label: 'Off', disabled: true },
          { id: 'busy', label: 'Working', busy: true },
        ],
      }),
      ui.slider({
        id: 'effort',
        inheritedId: 'med',
        levels: [{ id: 'low', label: 'low' }, { id: 'med', label: 'med' }, { id: 'high', label: 'high' }],
      }),
      ui.prompt({
        id: 'ask',
        value: 'hello',
        tokens: [{ id: 'tok1', label: 'a.txt' }],
        completions: { items: [{ id: 'cmp1', label: '/help' }] },
      }),
      ui.loader({ message: 'Loading', cancelActionId: 'stop-load', cancelLabel: 'Stop' }),
    ]))
    const lines = view.renderPlain()

    // Unavailable action surfaces warning notice on click
    const runPos = findTextCell(lines, 'Run')
    expect(view.surface.hitKind?.(runPos.x, runPos.y, 80, lines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'action:acts:run',
      hoverRect: { x: 1, y: runPos.y, width: 19, height: 1 },
    })
    expect(view.surface.handlePointer?.(makePointerEvent(runPos.x, runPos.y), 80, lines.length)).toBe(true)
    expect(view.model.feedbackSnapshot().some(f => f.message === 'Not ready yet' && f.severity === 'warning')).toBe(true)

    // Disabled & busy buttons are inert
    const offPos = findTextCell(lines, 'Off')
    const busyPos = findTextCell(lines, 'Working')
    expect(view.surface.hitKind?.(offPos.x, offPos.y, 80, lines.length)).toEqual({ kind: 'none' })
    expect(view.surface.hitKind?.(busyPos.x, busyPos.y, 80, lines.length)).toEqual({ kind: 'none' })

    // Slider click sets level, double-click / active-level click accepts
    const highPos = findTextCell(lines, 'high')
    expect(view.surface.handlePointer?.(makePointerEvent(highPos.x, highPos.y), 80, lines.length)).toBe(true)
    expect(view.model.slider({ pagePath: [], controlId: 'effort' })?.pinned).toBe('high')
    expect(view.events.filter(e => e.kind === 'slider-accept')).toHaveLength(0)
    expect(view.surface.handlePointer?.(makePointerEvent(highPos.x, highPos.y), 80, lines.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'slider-accept' && e.value === 'high')).toBe(true)

    // Prompt token click emits token-remove; completion click emits completion-accept; input click places caret
    const tokPos = findTextCell(lines, 'a.txt')
    expect(view.surface.handlePointer?.(makePointerEvent(tokPos.x, tokPos.y), 80, lines.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'token-remove' && e.tokenId === 'tok1')).toBe(true)

    const cmpPos = findTextCell(lines, '/help')
    expect(view.surface.handlePointer?.(makePointerEvent(cmpPos.x, cmpPos.y), 80, lines.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'completion-accept' && e.itemId === 'cmp1')).toBe(true)

    const helloPos = findTextCell(lines, 'hello')
    expect(view.surface.handlePointer?.(makePointerEvent(helloPos.x + 2, helloPos.y), 80, lines.length)).toBe(true)
    expect(view.editors.some(ed => ed.cursorCalls.length > 0)).toBe(true)

    // Loader cancel click emits activate
    const cancelPos = findTextCell(lines, 'Esc stop')
    expect(view.surface.handlePointer?.(makePointerEvent(cancelPos.x, cancelPos.y), 80, lines.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'activate' && e.actionId === 'stop-load')).toBe(true)

    // Confirm button opens decisionStrip
    const delPos = findTextCell(lines, '! Delete')
    expect(view.surface.handlePointer?.(makePointerEvent(delPos.x, delPos.y), 80, lines.length)).toBe(true)
    expect(view.model.decisionNode).toBeDefined()
  })

  it('routes independent multi-column wheel, splitView focus/double-click, when-branch switching, and nested ScrollRegion clicks', () => {
    const leftItems = Array.from({ length: 12 }, (_, i) => ({ id: `i${String(i)}`, label: `Item ${String(i)}` }))
    const detailText = Array.from({ length: 30 }, (_, i) => `Detail line ${String(i)}`).join('\n')
    const tree = compose.browser({
      breakpoint: 80,
      listWidth: 30,
      list: ui.list({ id: 'items', role: 'browse', items: leftItems }),
      detail: ui.scroll(ui.stack.column([
        ui.text(detailText),
        ui.actions({ id: 'detail-acts', items: [{ id: 'open-detail', label: 'Open Detail' }] }),
      ]), { height: 6, more: true, scrollbar: true }),
    })

    // Wide viewport (100 cols): split view with list on left, ScrollRegion on right
    const view = mountInteractive(tree, { width: 100, height: 20 })
    const wideLines = view.renderPlain(100)
    const item2 = findTextCell(wideLines, 'Item 2')
    const detail0 = findTextCell(wideLines, 'Detail line 0')

    // 1st click on split-pane browse row focuses (does NOT accept)
    expect(view.surface.handlePointer?.(makePointerEvent(item2.x, item2.y), 100, wideLines.length)).toBe(true)
    expect(view.model.choice({ pagePath: [], controlId: 'items' })?.focusedId).toBe('i2')
    expect(view.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)

    // Double-click activates
    expect(view.surface.handlePointer?.(makePointerEvent(item2.x, item2.y, { kind: 'double-click' }), 100, wideLines.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'i2')).toBe(true)

    // Wheel over right detail column scrolls detail ONLY (list cursor stays on i2)
    expect(view.surface.handleWheel?.('down', detail0.x, detail0.y, 100, wideLines.length)).toBe(true)
    expect(view.model.choice({ pagePath: [], controlId: 'items' })?.focusedId).toBe('i2')
    const afterRightWheel = view.renderPlain(100)
    expect(afterRightWheel.join('\n')).toContain('Detail line 3')

    // Wheel over left list column scrolls left list ONLY
    expect(view.surface.handleWheel?.('down', item2.x, item2.y, 100, wideLines.length)).toBe(true)
    expect(view.model.choice({ pagePath: [], controlId: 'items' })?.focusedId).toBe('i5')

    // Click `↓ N more` inside ScrollRegion pages down
    const morePos = findTextCell(afterRightWheel, 'more')
    expect(view.surface.handlePointer?.(makePointerEvent(morePos.x, morePos.y), 100, afterRightWheel.length)).toBe(true)
    const afterMore = view.renderPlain(100)
    expect(afterMore.join('\n')).toContain('Detail line 8')

    // Click scrollbar at bottom of right ScrollRegion -> jumps to end so nested `Open Detail` action is visible & clickable!
    expect(view.surface.handlePointer?.(makePointerEvent(99, 5), 100, afterMore.length)).toBe(true)
    const atBottom = view.renderPlain(100)
    const openDetailPos = findTextCell(atBottom, 'Open Detail')
    expect(view.surface.handlePointer?.(makePointerEvent(openDetailPos.x, openDetailPos.y), 100, atBottom.length)).toBe(true)
    expect(view.events.some(e => e.kind === 'activate' && e.actionId === 'open-detail')).toBe(true)

    // Narrow viewport (60 cols): `when` switches to single-column list, right detail is hidden!
    view.setViewport(60, 20)
    const narrowLines = view.renderPlain(60)
    expect(narrowLines.join('\n')).not.toContain('Detail line')
    expect(view.surface.handleWheel?.('up', 5, 1, 60, narrowLines.length)).toBe(true)
  })

  it('handles WindowScrollView, Ctrl+E expanded scroll, editor shell hostedPromptComponent, and hitChildId', () => {
    // WindowScrollView with nested action + scrollbar jump + wheel
    const scrollLines = Array.from({ length: 40 }, (_, i) => `Scroll row ${String(i)}`).join('\n')
    const sv = mountInteractive(ui.surface({
      title: 'Doc',
      chrome: 'overlay',
      child: ui.stack.column([
        ui.child(ui.scroll(ui.stack.column([
          ui.text(scrollLines),
          ui.actions({ id: 'sv-acts', items: [{ id: 'sv-btn', label: 'Bottom Action' }] }),
        ]), { scrollbar: true }), { basis: 0, grow: 1 }),
      ]),
    }), { width: 60, height: 12 })
    const initial = sv.renderPlain(60)
    const row0 = findTextCell(initial, 'Scroll row 0')
    expect(sv.surface.handleWheel?.('down', row0.x, row0.y, 60, 12)).toBe(true)
    expect(sv.renderPlain(60).join('\n')).toContain('Scroll row 3')
    // Click scrollbar at bottom of WindowScrollView (7 rows: row0.y .. row0.y + 6) -> reveals nested `Bottom Action` and clicks it!
    const barRow = row0.y + 6
    expect(sv.surface.handlePointer?.(makePointerEvent(57, barRow), 60, 12)).toBe(true)
    const afterJump = sv.renderPlain(60)
    const bottomBtn = findTextCell(afterJump, 'Bottom Action')
    expect(sv.surface.handlePointer?.(makePointerEvent(bottomBtn.x, bottomBtn.y), 60, 12)).toBe(true)
    expect(sv.events.some(e => e.kind === 'activate' && e.actionId === 'sv-btn')).toBe(true)

    // Focusable document WindowScrollView: click `z expand` hint fragment, wheel + scrollbar click while expanded, click `Esc collapse`
    const svDoc = mountInteractive(ui.surface({
      title: 'Readme',
      chrome: 'overlay',
      child: ui.stack.column([
        ui.child(ui.scroll(ui.text(scrollLines), { scrollbar: true }), { basis: 0, grow: 1 }),
      ]),
    }), { width: 60, height: 12 })
    const beforeExpand = svDoc.renderPlain(60)
    const expandedHint = findTextCell(beforeExpand, 'expand')
    expect(svDoc.surface.handlePointer?.(makePointerEvent(expandedHint.x, expandedHint.y), 60, 12)).toBe(true)
    const expandedLines = svDoc.renderPlain(60)
    expect(svDoc.surface.handleWheel?.('down', 10, 2, 60, 12)).toBe(true)
    expect(svDoc.surface.handlePointer?.(makePointerEvent(59, 8), 60, 12)).toBe(true)
    expect(svDoc.surface.hitKind?.(59, 8, 60, 12)).toMatchObject({ kind: 'chrome', targetKey: 'scroll:scrollbar' })
    const collapseHint = findTextCell(expandedLines, 'collapse')
    expect(svDoc.surface.handlePointer?.(makePointerEvent(collapseHint.x, collapseHint.y), 60, 12)).toBe(true)
    expect(svDoc.runtime.state.expandedKey).toBeUndefined()

    // Editor shell (`chrome: 'surface'` + `hostedPromptComponent` + extension `actions`)
    const hostEditor = createTrackedEditor()
    hostEditor.setText('hello world')
    const shellEvents: MayflyUiEvent[] = []
    const shellCompiled = compileMayflyEditorShellNode(ui.surface({
      title: 'Prompt',
      chrome: 'surface',
      padding: 1,
      child: ui.stack.column([
        ui.prompt({ id: 'main', symbol: '› ' }),
        ui.actions({ id: 'ext', items: [{ id: 'attach', label: 'Attach', key: 'ctrl+a' }] }),
      ]),
    }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 60, rows: 10 }),
      screenMode: 'alternate',
      editor: hostEditor,
      emit: event => { shellEvents.push(event) },
    })
    if (!shellCompiled.ok) throw new Error(shellCompiled.message)
    const shell = shellCompiled.value.component as unknown as PointerCompiledSurface
    shell.focused = true
    const shellLines = shell.render(60).map(l => stripVTControlCharacters(l))
    const helloPos = findTextCell(shellLines, 'hello world')
    expect(shell.hitKind?.(helloPos.x + 3, helloPos.y, 60, shellLines.length)).toEqual({ kind: 'selectable', targetKey: 'editor:main' })
    // Window activation still safely places cursor in hosted editor
    expect(shell.handlePointer?.(makePointerEvent(helloPos.x + 3, helloPos.y, { isWindowActivation: true }), 60, shellLines.length)).toBe(true)
    expect(hostEditor.cursorCalls.at(-1)).toEqual({ col: 3, row: 0 })
    // Clicking extension action invokes it (and reports exact padded side-borderless hoverRect)
    const attachPos = findTextCell(shellLines, 'Attach')
    expect(shell.hitKind?.(attachPos.x, attachPos.y, 60, shellLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'action:ext:attach',
      hoverRect: { x: 2, y: attachPos.y, width: 15, height: 1 },
    })
    expect(shell.handlePointer?.(makePointerEvent(attachPos.x, attachPos.y), 60, shellLines.length)).toBe(true)
    expect(shellEvents).toEqual([{ kind: 'activate', pagePath: [], controlId: 'attach', actionId: 'attach' }])

    // Flush editor shell (`chrome: 'surface'` without `padding`): prompt symbol at col 0, buffer text at col 2!
    const flushEditor = createTrackedEditor()
    flushEditor.setText('abcde')
    const flushCompiled = compileMayflyEditorShellNode(ui.surface({
      chrome: 'surface',
      child: ui.prompt({ id: 'flush', symbol: '> ' }),
    }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 6 }),
      screenMode: 'alternate',
      editor: flushEditor,
      emit: () => {},
    })
    if (!flushCompiled.ok) throw new Error(flushCompiled.message)
    const flushShell = flushCompiled.value.component as unknown as PointerCompiledSurface
    const flushLines = flushShell.render(40).map(l => stripVTControlCharacters(l))
    expect(flushLines[0]).toBe('─'.repeat(40))
    expect(flushLines[1]!.startsWith('> abcde')).toBe(true)
    expect(flushLines[2]).toBe('─'.repeat(40))
    expect(flushShell.handlePointer?.(makePointerEvent(2 + 3, 1), 40, flushLines.length)).toBe(true)
    expect(flushEditor.cursorCalls.at(-1)).toEqual({ col: 3, row: 0 })

    // `hitChildSpan` & `hitChildId`: resolve both regular RowStack child id and real AdmissionRow span rects
    const notif = compileMayflyUiNode(ui.stack.row([
      ui.child(ui.text('[Back]'), { id: 'notification.chip', basis: 8 }),
      ui.child(ui.stack.row([
        ui.child(ui.text('Toggle'), { id: 'notification.toggle', priority: 1 }),
      ]), { grow: 1 }),
    ], { gap: 1 }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 4 }),
      screenMode: 'alternate',
      emit: () => {},
    })
    if (!notif.ok) throw new Error(notif.message)
    const notifSurface = notif.value.component as unknown as PointerCompiledSurface
    notifSurface.render(40)
    expect(notifSurface.hitChildSpan?.(2, 0, 40, 1)).toEqual({ id: 'notification.chip', rect: { x: 0, y: 0, width: 8, height: 1 } })
    expect(notifSurface.hitChildSpan?.(10, 0, 40, 1)).toEqual({ id: 'notification.toggle', rect: { x: 9, y: 0, width: 6, height: 1 } })
    expect(notifSurface.hitChildSpan?.(30, 0, 40, 1)).toBeUndefined()
    expect(notifSurface.hitChildId?.(2, 0, 40, 1)).toBe('notification.chip')
    expect(notifSurface.hitChildId?.(10, 0, 40, 1)).toBe('notification.toggle')
    expect(notifSurface.hitChildId?.(30, 0, 40, 1)).toBeUndefined()
  })

  it('contains faults inside every pointer method and fences stale generations cleanly', () => {
    const view = mountInteractive(ui.list({
      id: 'rows',
      role: 'browse',
      items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
    }))
    view.renderPlain()

    // Fault containment across hitKind, handlePointer, handleWheel, requestBackdropClose, hitChildId
    const broken = vi.spyOn(MayflyUiSurfaceRuntime.prototype as unknown as { walkControlsCached(): unknown }, 'walkControlsCached')
      .mockImplementation(() => { throw new Error('pointer-boom') })
    expect(view.surface.hitKind?.(4, 0, 80, 10)).toEqual({ kind: 'none' } satisfies MayflyPointerHit)
    expect(view.surface.handlePointer?.(makePointerEvent(4, 0), 80, 10)).toBe(false)
    expect(view.surface.handleWheel?.('down', 4, 0, 80, 10)).toBe(false)
    expect(view.surface.hitChildId?.(4, 0, 80, 10)).toBeUndefined()
    // requestBackdropClose catches faults from model.requestClose
    const brokenClose = vi.spyOn(view.model, 'requestClose').mockImplementation(() => { throw new Error('close-boom') })
    expect(view.surface.requestBackdropClose?.()).toBe(false)
    brokenClose.mockRestore()
    broken.mockRestore()
    // Next frame displays the contained failure and subsequent invalidate recovers cleanly
    expect(view.renderPlain().join('\n')).toContain('close-boom')
    view.surface.invalidate()
    expect(view.renderPlain().join('\n')).toContain('Alpha')

    // Stale generation fencing: recompile on same runtime retires previous CompiledSurface!
    const stale = view.surface
    view.recompile()
    expect(stale.hitKind?.(4, 0, 80, 10)).toEqual({ kind: 'none' })
    expect(stale.handlePointer?.(makePointerEvent(4, 0), 80, 10)).toBe(false)
    expect(stale.handleWheel?.('down', 4, 0, 80, 10)).toBe(false)
    expect(stale.requestBackdropClose?.()).toBe(false)
    expect(stale.hitChildId?.(4, 0, 80, 10)).toBeUndefined()

    // Isolated surface without UiSurfaceModel calls onUnhandledEscape on requestBackdropClose
    const onEscape = vi.fn()
    const standalone = compileMayflyUiNode(ui.text('Static'), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 4 }),
      screenMode: 'alternate',
      emit: () => {},
      onUnhandledEscape: onEscape,
    })
    if (!standalone.ok) throw new Error(standalone.message)
    expect((standalone.value.component as unknown as PointerCompiledSurface).requestBackdropClose?.()).toBe(true)
    expect(onEscape).toHaveBeenCalledOnce()

    // Standalone decisionStrip (without UiSurfaceModel decision) still locks clicks to y/n/Esc hints
    const decisionEvents: MayflyUiEvent[] = []
    const decision = compileMayflyUiNode(compose.decisionStrip({ title: 'Sure?', detail: 'Cannot undo' }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 60, rows: 8 }),
      screenMode: 'alternate',
      contextHints: { enabled: true, focusWithoutControls: true },
      emit: event => { decisionEvents.push(event) },
    })
    if (!decision.ok) throw new Error(decision.message)
    const decSurface = decision.value.component as unknown as PointerCompiledSurface
    decSurface.focused = true
    const decLines = decSurface.render(60).map(l => stripVTControlCharacters(l))
    const noHint = findTextCell(decLines, 'n no')
    expect(decSurface.handlePointer?.(makePointerEvent(noHint.x, noHint.y), 60, decLines.length)).toBe(true)
    expect(decisionEvents).toContainEqual({ kind: 'activate', pagePath: [], controlId: DECISION_NO, actionId: DECISION_NO })
    const yesHint = findTextCell(decLines, 'y yes')
    expect(decSurface.handlePointer?.(makePointerEvent(yesHint.x, yesHint.y), 60, decLines.length)).toBe(true)
    expect(decisionEvents).toContainEqual({ kind: 'activate', pagePath: [], controlId: DECISION_YES, actionId: DECISION_YES })
  })

  it('classifies hitKind across every control kind, out-of-bounds coordinates, non-clickable hints, and edge click paths', () => {
    // Out-of-bounds & NaN coordinates on hitKind / handlePointer / handleWheel / hitChildId
    const oob = mountInteractive(ui.list({
      id: 'nums',
      role: 'choose',
      mode: 'multiple',
      marks: true,
      numbered: true,
      selectedIds: ['a'],
      items: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }],
    }), { width: 60, height: 10 })
    const oobLines = oob.renderPlain(60)
    expect(oob.surface.hitKind?.(Number.NaN, 0, 60, oobLines.length)).toEqual({ kind: 'none' })
    expect(oob.surface.hitKind?.(-1, 0, 60, oobLines.length)).toEqual({ kind: 'none' })
    expect(oob.surface.hitKind?.(99, 0, 60, oobLines.length)).toEqual({ kind: 'none' })
    expect(oob.surface.hitKind?.(0, 99, 60, oobLines.length)).toEqual({ kind: 'none' })
    expect(oob.surface.handlePointer?.(makePointerEvent(Number.NaN, 0), 60, oobLines.length)).toBe(false)
    expect(oob.surface.handlePointer?.(makePointerEvent(0, 99), 60, oobLines.length)).toBe(false)
    expect(oob.surface.handleWheel?.('up', Number.NaN, 0, 60, oobLines.length)).toBe(false)
    expect(oob.surface.handleWheel?.('up', 0, 99, 60, oobLines.length)).toBe(false)
    expect(oob.surface.hitChildId?.(Number.NaN, 0, 60, oobLines.length)).toBeUndefined()
    expect(oob.surface.hitChildId?.(0, 99, 60, oobLines.length)).toBeUndefined()
    // Clicking already-selected `choose` multiple row unchecks it; row text is `'selectable'` for drag-to-copy
    const aRow = findTextCell(oobLines, 'Alpha')
    expect(oob.surface.hitKind?.(aRow.x, aRow.y, 60, oobLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'list:nums:a',
      hoverRect: { x: 1, y: aRow.y, width: 58, height: 1 },
    })
    expect(oob.surface.handlePointer?.(makePointerEvent(aRow.x, aRow.y), 60, oobLines.length)).toBe(true)
    expect(oob.model.choice({ pagePath: [], controlId: 'nums' })?.selectedIds).toEqual([])
    // Clickable hint returns 'chrome' with exact hint span hoverRect
    const closeHint = findTextCell(oobLines, 'Space')
    expect(oob.surface.hitKind?.(closeHint.x, closeHint.y, 60, oobLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'hint:toggle',
      hoverRect: { x: closeHint.x, y: closeHint.y, width: 'Space toggle'.length, height: 1 },
    })
    // Non-clickable hint (`Type your answer` -> `row-input`) returns hitKind 'none'
    const rowIn = mountInteractive(ui.list({
      id: 'ri',
      role: 'choose',
      items: [{ id: 'other', label: 'Other', input: { placeholder: 'type' } }],
    }), { width: 60, height: 6 })
    const riLines = rowIn.renderPlain(60)
    const typeHint = findTextCell(riLines, 'Type')
    expect(rowIn.surface.hitKind?.(typeHint.x, typeHint.y, 60, riLines.length)).toEqual({ kind: 'none' })

    // Tabs wide + folded `hitKind` & boundary `stepTab` returning false
    const tabView = mountInteractive(compose.tabs({
      tabs: {
        id: 't1',
        activeId: 'one',
        items: [
          { id: 'one', label: 'First Section' },
          { id: 'two', label: 'Second Section' },
          { id: 'three', label: 'Third Section' },
        ],
      },
      pages: { one: ui.text('P1'), two: ui.text('P2'), three: ui.text('P3') },
    }), { width: 24, height: 10 })
    const tfLines = tabView.renderPlain(24)
    expect(tabView.surface.hitKind?.(0, 0, 24, tfLines.length)).toEqual({ kind: 'chrome', targetKey: 'tab-step:t1:-1', hoverRect: { x: 0, y: 0, width: 1, height: 1 } })
    expect(tabView.surface.hitKind?.(findTextCell(tfLines, 'First').x, 0, 24, tfLines.length)).toEqual({ kind: 'chrome', targetKey: 'tab:t1:one', hoverRect: { x: 2, y: 0, width: 15, height: 1 } })
    // Stepping left from first tab hits boundary and returns false
    expect(tabView.surface.handlePointer?.(makePointerEvent(0, 0), 24, tfLines.length)).toBe(false)
    // At wider width, clicking `[/] tabs` tab-switch hint switches tab cleanly!
    tabView.setViewport(60, 10)
    const twLines = tabView.renderPlain(60)
    const switchHint = findTextCell(twLines, 'tabs')
    expect(tabView.surface.handlePointer?.(makePointerEvent(switchHint.x, switchHint.y), 60, twLines.length)).toBe(true)
    expect(tabView.model.activeTab({ pagePath: [], controlId: 't1' })).toBe('two')

    // Slider wide + narrow folded `hitKind`, folded `‹`/`›` step click, and double-click on non-active level
    const sliderView = mountInteractive(ui.slider({
      id: 'sl',
      inheritedId: 'med',
      levels: [{ id: 'low', label: 'low' }, { id: 'med', label: 'medium' }, { id: 'high', label: 'high' }],
    }), { width: 24, height: 6 })
    const sfLines = sliderView.renderPlain(24)
    const medColFold = findTextCell(sfLines, 'medium').x
    expect(sliderView.surface.hitKind?.(0, 0, 24, sfLines.length)).toEqual({ kind: 'chrome', targetKey: 'slider-step:sl:-1', hoverRect: { x: 0, y: 0, width: 1, height: 1 } })
    expect(sliderView.surface.hitKind?.(medColFold, 0, 24, sfLines.length)).toEqual({ kind: 'chrome', targetKey: 'slider:sl:med', hoverRect: { x: medColFold, y: 0, width: 'medium (default)'.length, height: 1 } })
    const sRight = findTextCell(sfLines, '›')
    expect(sliderView.surface.handlePointer?.(makePointerEvent(sRight.x, sRight.y), 24, sfLines.length)).toBe(true)
    expect(sliderView.model.slider({ pagePath: [], controlId: 'sl' })?.pinned).toBe('high')
    // Wide slider double-click on non-active level pins AND accepts
    sliderView.setViewport(60, 6)
    const swLines = sliderView.renderPlain(60)
    const lowPos = findTextCell(swLines, 'low')
    expect(sliderView.surface.handlePointer?.(makePointerEvent(lowPos.x, lowPos.y, { kind: 'double-click' }), 60, swLines.length)).toBe(true)
    expect(sliderView.events.some(e => e.kind === 'slider-accept' && e.value === 'low')).toBe(true)

    // Form `hitKind` across toggle, select, chevrons, picker options (enabled/disabled), input, suggestion, number chevron, field-action, disabled field
    const makeForm = (name = 'ab') => ui.form({
      id: 'fm',
      fields: [
        { id: 'name', kind: 'input', label: 'Name', value: name, suggestions: ['abc'] },
        { id: 'mode', kind: 'select', label: 'Mode', value: 'a', options: [{ id: 'a', label: 'Alpha' }, { id: 'b', label: 'Beta' }, { id: 'c', label: 'No', disabled: true }] },
        { id: 'num', kind: 'number', label: 'Num', value: 5, min: 0, max: 10, step: 1 },
        { id: 'flag', kind: 'toggle', label: 'Flag', value: false },
        { id: 'locked', kind: 'input', label: 'Locked', value: 'ro', disabled: true },
      ],
    })
    const fv = mountInteractive(makeForm())
    let fLines = fv.renderPlain()
    const nameCell = findTextCell(fLines, 'ab')
    const modeCell = findTextCell(fLines, 'Alpha')
    const flagCell = findTextCell(fLines, '[off]')
    const lockedCell = findTextCell(fLines, 'ro')
    expect(fv.surface.hitKind?.(nameCell.x, nameCell.y, 80, fLines.length)).toEqual({ kind: 'selectable', targetKey: 'field:fm:name', hoverRect: { x: 1, y: nameCell.y, width: 78, height: 1 } })
    expect(fv.surface.hitKind?.(modeCell.x, modeCell.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'field:fm:mode', hoverRect: { x: 1, y: modeCell.y, width: 78, height: 1 } })
    expect(fv.surface.hitKind?.(flagCell.x, flagCell.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'field:fm:flag', hoverRect: { x: 1, y: flagCell.y, width: 78, height: 1 } })
    expect(fv.surface.hitKind?.(lockedCell.x, lockedCell.y, 80, fLines.length)).toEqual({ kind: 'none' })
    // Click name to enter editing -> suggestion has band hoverRect, actively-edited text-box omits hoverRect (clean typing box!)
    expect(fv.surface.handlePointer?.(makePointerEvent(nameCell.x + 1, nameCell.y), 80, fLines.length)).toBe(true)
    fLines = fv.renderPlain()
    const sugCell = findTextCell(fLines, 'abc')
    expect(fv.surface.hitKind?.(sugCell.x, sugCell.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'suggestion:fm:name:0', hoverRect: { x: 1, y: sugCell.y, width: 78, height: 1 } })
    // Click inside open text-box to position caret (and verify clean typing box has no hoverRect)
    const editCell = findTextCell(fLines, 'ab')
    expect(fv.surface.hitKind?.(editCell.x + 1, editCell.y, 80, fLines.length)).toEqual({ kind: 'selectable', targetKey: 'field:fm:name' })
    expect(fv.surface.handlePointer?.(makePointerEvent(editCell.x + 1, editCell.y), 80, fLines.length)).toBe(true)
    expect(fv.editors.some(ed => ed.cursorCalls.length > 0)).toBe(true)
    // Open select picker (recomputing Alpha's row because Name's suggestion expanded 1 row above it!)
    const modeCell2 = findTextCell(fLines, 'Alpha')
    expect(fv.surface.handlePointer?.(makePointerEvent(modeCell2.x, modeCell2.y), 80, fLines.length)).toBe(true)
    fLines = fv.renderPlain()
    const betaCell = findTextCell(fLines, 'Beta')
    const noCell = findTextCell(fLines, 'No')
    expect(fv.surface.hitKind?.(betaCell.x, betaCell.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'picker:fm:mode:b', hoverRect: { x: 1, y: betaCell.y, width: 78, height: 1 } })
    expect(fv.surface.hitKind?.(noCell.x, noCell.y, 80, fLines.length)).toEqual({ kind: 'none' })
    expect(fv.surface.handlePointer?.(makePointerEvent(noCell.x, noCell.y), 80, fLines.length)).toBe(true)
    // Close picker -> check select-chevron hitKind
    fv.surface.handleInput?.('\x1b')
    fLines = fv.renderPlain()
    const selChev = findTextCell(fLines, '›')
    expect(fv.surface.hitKind?.(selChev.x, selChev.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'chevron:fm:mode:1', hoverRect: { x: selChev.x, y: selChev.y, width: 1, height: 1 } })
    // Focus number and leave editing -> check number-chevron hitKind
    const numCell = findTextCell(fLines, '5')
    expect(fv.surface.handlePointer?.(makePointerEvent(numCell.x, numCell.y), 80, fLines.length)).toBe(true)
    fv.surface.handleInput?.('\x1b')
    fLines = fv.renderPlain()
    const numChev = findTextCell(fLines, '›')
    expect(fv.surface.hitKind?.(numChev.x, numChev.y, 80, fLines.length)).toEqual({ kind: 'chrome', targetKey: 'chevron:fm:num:1', hoverRect: { x: numChev.x, y: numChev.y, width: 1, height: 1 } })
    // Conflict field-action `hitKind`
    fv.model.edit({ pagePath: [], formId: 'fm', fieldId: 'name' }, 'local')
    fv.model.receive({ ...fv.model.registration, revision: 2, node: makeForm('remote') })
    fv.recompile()
    fLines = fv.renderPlain()
    const conflictAct = findTextCell(fLines, 'Keep my changes')
    expect(fv.surface.hitKind?.(conflictAct.x, conflictAct.y, 80, fLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'field-action:fm:name:draft',
      hoverRect: { x: conflictAct.x, y: conflictAct.y, width: 'Keep my changes'.length, height: 1 },
    })

    // Prompt + loader `hitKind` and prompt `isWindowActivation: true` input click
    const plv = mountInteractive(ui.stack.column([
      ui.prompt({
        id: 'p1',
        value: 'hello',
        tokens: [{ id: 'tk', label: 'x.ts' }],
        completions: { items: [{ id: 'cm', label: '/run' }] },
      }),
      ui.loader({ message: 'Busy', cancelActionId: 'abort', cancelLabel: 'Abort' }),
    ]))
    const plLines = plv.renderPlain()
    const tkPos = findTextCell(plLines, 'x.ts')
    const cmPos = findTextCell(plLines, '/run')
    const inPos = findTextCell(plLines, 'hello')
    const canPos = findTextCell(plLines, 'Esc abort')
    expect(plv.surface.hitKind?.(tkPos.x, tkPos.y, 80, plLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'prompt-token:p1:tk',
      hoverRect: { x: tkPos.x - 1, y: tkPos.y, width: '[x.ts ×]'.length, height: 1 },
    })
    expect(plv.surface.hitKind?.(cmPos.x, cmPos.y, 80, plLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'prompt-completion:p1:cm',
      hoverRect: { x: 1, y: cmPos.y, width: 78, height: 1 },
    })
    // Prompt input line keeps hoverRect undefined (clean typing box!)
    expect(plv.surface.hitKind?.(inPos.x, inPos.y, 80, plLines.length)).toEqual({ kind: 'selectable', targetKey: 'prompt:p1' })
    expect(plv.surface.hitKind?.(canPos.x, canPos.y, 80, plLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'loader-cancel:abort',
      hoverRect: { x: canPos.x, y: canPos.y, width: 'Esc abort'.length, height: 1 },
    })
    // Window activation click on prompt input places cursor cleanly without losing focus
    expect(plv.surface.handlePointer?.(makePointerEvent(inPos.x + 2, inPos.y, { isWindowActivation: true }), 80, plLines.length)).toBe(true)
    expect(plv.editors.some(ed => ed.cursorCalls.length > 0)).toBe(true)

    // Hosted prompt normal (non-window-activation) click places cursor
    const ed = createTrackedEditor()
    ed.setText('world')
    const hosted = compileMayflyEditorShellNode(ui.prompt({ id: 'hp', symbol: '› ' }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 4 }),
      screenMode: 'alternate',
      editor: ed,
      emit: () => {},
    })
    if (!hosted.ok) throw new Error(hosted.message)
    const hostedSurface = hosted.value.component as unknown as PointerCompiledSurface
    hostedSurface.focused = true
    const hpLines = hostedSurface.render(40).map(l => stripVTControlCharacters(l))
    const worldPos = findTextCell(hpLines, 'world')
    expect(hostedSurface.handlePointer?.(makePointerEvent(worldPos.x + 2, worldPos.y), 40, hpLines.length)).toBe(true)
    expect(ed.cursorCalls.at(-1)).toEqual({ col: 2, row: 0 })
  })

  it('covers list filter/more, disclosure/segment hitKind, FlowList native expand, scroll pill/bubble, hint intents, backdrop close with active edits, narrow frame, and aligned stacks', async () => {
    // Windowed list: filter row, `more` overflow row, disclosure & segment `hitKind`, `Type filter` & `branch` hint clicks
    const seg = { label: 'Mode', inheritedId: 'a', options: [{ id: 'a', label: 'fast' }, { id: 'b', label: 'deep' }] }
    const longList = mountInteractive(ui.list({
      id: 'big',
      role: 'browse',
      tree: true,
      filterable: true,
      filterMode: 'type',
      maxRows: 4,
      items: [
        { id: 'r0', label: 'Root' },
        { id: 'r0c', label: 'Child', parentId: 'r0' },
        { id: 'r1', label: 'Segmented', segment: seg },
        ...Array.from({ length: 12 }, (_, i) => ({ id: `x${String(i)}`, label: `Row ${String(i)}` })),
      ],
    }), { width: 60, height: 10 })
    let ll = longList.renderPlain(60)
    // Disclosure `hitKind`
    expect(longList.surface.hitKind?.(2, 0, 60, ll.length)).toEqual({ kind: 'chrome', targetKey: 'list-disclosure:big:r0', hoverRect: { x: 1, y: 0, width: 58, height: 1 } })
    // Click `→ branch` hint (triggers `runHintIntent` branch path!) and `Type filter` hint (`search-type` -> `search-start`)!
    const branchHint = findTextCell(ll, 'branch')
    expect(longList.surface.handlePointer?.(makePointerEvent(branchHint.x, branchHint.y), 60, ll.length)).toBe(true)
    expect(longList.model.choice({ pagePath: [], controlId: 'big' })?.expandedIds).toContain('r0')
    ll = longList.renderPlain(60)
    // Segment `hitKind` on focused r1
    longList.model.updateChoice({ pagePath: [], controlId: 'big' }, { kind: 'focus', id: 'r1' })
    ll = longList.renderPlain(60)
    const segCell = findTextCell(ll, 'fast')
    expect(longList.surface.hitKind?.(segCell.x, segCell.y, 60, ll.length)).toEqual({ kind: 'chrome', targetKey: 'list-segment:big:r1', hoverRect: { x: 1, y: segCell.y, width: 58, height: 1 } })
    // Overflow `more` row `hitKind` and click pages the list!
    const moreCell = findTextCell(ll, 'more')
    expect(longList.surface.hitKind?.(moreCell.x, moreCell.y, 60, ll.length)).toEqual({ kind: 'chrome', targetKey: 'list-more:big:down', hoverRect: { x: 1, y: moreCell.y, width: 58, height: 1 } })
    expect(longList.surface.handlePointer?.(makePointerEvent(moreCell.x, moreCell.y), 60, ll.length)).toBe(true)
    expect(longList.model.choice({ pagePath: [], controlId: 'big' })?.focusedId).not.toBe('r1')
    // Click `Type filter` hint (`search-type`) at width 90 -> starts search, then filter row `hitKind` & click!
    longList.setViewport(90, 10)
    ll = longList.renderPlain(90)
    const filterHint = findTextCell(ll, 'filter')
    expect(longList.surface.handlePointer?.(makePointerEvent(filterHint.x, filterHint.y), 90, ll.length)).toBe(true)
    expect(longList.model.choice({ pagePath: [], controlId: 'big' })?.searching).toBe(true)
    ll = longList.renderPlain(90)
    expect(longList.surface.hitKind?.(1, 0, 90, ll.length)).toEqual({ kind: 'chrome', targetKey: 'list-filter:big', hoverRect: { x: 1, y: 0, width: 88, height: 1 } })
    expect(longList.surface.handlePointer?.(makePointerEvent(1, 0), 90, ll.length)).toBe(true)

    // FlowList native expandable `body` item click inside CompiledSurface -> updates choice expand
    const flowBody = mountInteractive(ui.list({
      id: 'fl',
      role: 'browse',
      items: [{ id: 'it1', label: 'Expandable Entry', body: 'Hidden details' }],
    }), { flow: true })
    const flLines = flowBody.renderPlain()
    const entPos = findTextCell(flLines, 'Expandable Entry')
    expect(flowBody.surface.handlePointer?.(makePointerEvent(entPos.x, entPos.y), 80, flLines.length)).toBe(true)
    expect(flowBody.model.choice({ pagePath: [], controlId: 'fl' })?.expandedIds).toContain('it1')

    // ScrollRegion tail pill click inside CompiledSurface + wheel at boundary returns false (bubbles!)
    const pillScroll = mountInteractive(ui.scroll(
      ui.text(Array.from({ length: 12 }, (_, i) => `Msg ${String(i)}`).join('\n')),
      { height: 5, follow: 'end', pill: true, scrollbar: true },
    ), { width: 40, height: 8 })
    pillScroll.renderPlain(40)
    // Wheel down at bottom returns false (at limit -> bubbles)
    expect(pillScroll.surface.handleWheel?.('down', 5, 2, 40, 8)).toBe(false)
    // Wheel up away from tail, then add new lines so pill renders, then click pill -> jumpToTail!
    expect(pillScroll.surface.handleWheel?.('up', 5, 2, 40, 8)).toBe(true)
    pillScroll.model.receive({
      ...pillScroll.model.registration,
      revision: 2,
      node: ui.scroll(
        ui.text(Array.from({ length: 16 }, (_, i) => `Msg ${String(i)}`).join('\n')),
        { height: 5, follow: 'end', pill: true, scrollbar: true },
      ),
    })
    pillScroll.recompile()
    const pLines = pillScroll.renderPlain(40)
    const pillPos = findTextCell(pLines, 'new')
    const pillHit = pillScroll.surface.hitKind?.(pillPos.x, pillPos.y, 40, pLines.length)
    expect(pillHit).toMatchObject({ kind: 'chrome', targetKey: 'scroll:pill', hoverRect: { y: pillPos.y, height: 1 } })
    expect(typeof pillHit === 'object' ? pillHit.hoverRect?.width : undefined).toBeGreaterThanOrEqual('↓ 4 new · End'.length)
    expect(pillScroll.surface.handlePointer?.(makePointerEvent(pillPos.x, pillPos.y), 40, pLines.length)).toBe(true)
    expect(pillScroll.renderPlain(40).join('\n')).toContain('Msg 15')

    // WindowScrollView wheel at top returns false (bubbles)
    const svTop = mountInteractive(ui.stack.column([
      ui.child(ui.scroll(ui.text(Array.from({ length: 20 }, (_, i) => `L${String(i)}`).join('\n')), { scrollbar: true }), { basis: 0, grow: 1 }),
    ]), { width: 40, height: 6 })
    svTop.renderPlain(40)
    expect(svTop.surface.handleWheel?.('up', 5, 1, 40, 6)).toBe(false)

    // requestBackdropClose with active text edit (commits -> dirty confirmation) & open select picker (cancels -> closes clean)
    const editClose = mountInteractive(ui.form({
      id: 'ec',
      fields: [
        { id: 'txt', kind: 'input', label: 'Text', value: 'orig' },
        { id: 'sel', kind: 'select', label: 'Sel', value: 'a', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
      ],
    }))
    let ecLines = editClose.renderPlain()
    // Open select picker while clean -> requestBackdropClose cancels picker and emits dismiss cleanly
    const selCell = findTextCell(ecLines, 'A')
    expect(editClose.surface.handlePointer?.(makePointerEvent(selCell.x, selCell.y), 80, ecLines.length)).toBe(true)
    expect(editClose.surface.requestBackdropClose?.()).toBe(true)
    await Promise.resolve()
    expect(editClose.events.some(e => e.kind === 'dismiss')).toBe(true)
    expect(editClose.model.decisionNode).toBeUndefined()
    // Now edit text field without pressing Enter -> requestBackdropClose commits text edit and triggers dirty confirmation!
    ecLines = editClose.renderPlain()
    const txtCell = findTextCell(ecLines, 'orig')
    expect(editClose.surface.handlePointer?.(makePointerEvent(txtCell.x, txtCell.y), 80, ecLines.length)).toBe(true)
    editClose.surface.handleInput?.('!')
    expect(editClose.surface.requestBackdropClose?.()).toBe(true)
    expect(editClose.model.decisionNode).toBeDefined()

    // Standalone surface without interaction AND without onUnhandledEscape -> requestBackdropClose returns false
    const bare = compileMayflyUiNode(ui.text('Bare'), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 30, rows: 4 }),
      screenMode: 'alternate',
      emit: () => {},
    })
    if (!bare.ok) throw new Error(bare.message)
    expect((bare.value.component as unknown as PointerCompiledSurface).requestBackdropClose?.()).toBe(false)

    // Read-only ui.prompt without UiSurfaceModel is passive (never mutates/emits on click)
    const isoEvents: MayflyUiEvent[] = []
    const isoPrompt = compileMayflyUiNode(ui.prompt({
      id: 'iso',
      value: 'abc',
      tokens: [{ id: 't0', label: 'file.md' }],
    }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 50, rows: 6 }),
      screenMode: 'alternate',
      emit: event => { isoEvents.push(event) },
    })
    if (!isoPrompt.ok) throw new Error(isoPrompt.message)
    const isoSurface = isoPrompt.value.component as unknown as PointerCompiledSurface
    const isoLines = isoSurface.render(50).map(l => stripVTControlCharacters(l))
    const isoTok = findTextCell(isoLines, 'file.md')
    expect(isoSurface.handlePointer?.(makePointerEvent(isoTok.x, isoTok.y), 50, isoLines.length)).toBe(false)
    expect(isoEvents).toHaveLength(0)

    // Narrow double-rule surface (`width < 3`) still draws top/bottom rules and places body at row 1
    const narrowFrame = mountInteractive(ui.surface({
      title: 'T',
      chrome: 'surface',
      child: ui.stack.column([ui.child(ui.text('Hi'), { id: 'narrow-leaf' })]),
    }), { width: 2, height: 4 })
    expect(narrowFrame.surface.hitChildId?.(0, 0, 2, 4)).toBeUndefined()
    expect(narrowFrame.surface.hitChildId?.(0, 1, 2, 4)).toBe('narrow-leaf')

    const alignedEvents: MayflyUiEvent[] = []
    const aligned = compileMayflyUiNode(ui.stack.row([
      ui.child(ui.text('L0\nL1\nL2'), { basis: 4 }),
      ui.child(ui.actions({ id: 'mid', items: [{ id: 'c', label: 'C' }] }), { basis: 8 }),
    ], { align: 'center', gap: 1 }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 20, rows: 5 }),
      screenMode: 'alternate',
      emit: e => { alignedEvents.push(e) },
    })
    if (!aligned.ok) throw new Error(aligned.message)
    const alignedSurface = aligned.value.component as unknown as PointerCompiledSurface
    const alignedCell = findTextCell(alignedSurface.render(20).map(l => stripVTControlCharacters(l)), 'C')
    expect(alignedCell.y).toBe(1)
    expect(alignedSurface.handlePointer?.(makePointerEvent(alignedCell.x, alignedCell.y), 20, 5)).toBe(true)
    expect(alignedEvents).toContainEqual({ kind: 'activate', pagePath: [], controlId: 'c', actionId: 'c' })

    const endAligned = compileMayflyUiNode(ui.stack.row([
      ui.child(ui.text('L0\nL1\nL2'), { basis: 4 }),
      ui.child(ui.actions({ id: 'bot', items: [{ id: 'e', label: 'E' }] }), { basis: 8 }),
    ], { align: 'end', gap: 1 }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 20, rows: 5 }),
      screenMode: 'alternate',
      emit: e => { alignedEvents.push(e) },
    })
    if (!endAligned.ok) throw new Error(endAligned.message)
    const endSurface = endAligned.value.component as unknown as PointerCompiledSurface
    const endCell = findTextCell(endSurface.render(20).map(l => stripVTControlCharacters(l)), 'E')
    expect(endCell.y).toBe(2)
    // Clicking row 0 (above end-aligned child) misses; clicking row 2 hits!
    expect(endSurface.hitKind?.(endCell.x, 0, 20, 5)).toEqual({ kind: 'none' })
    expect(endSurface.handlePointer?.(makePointerEvent(endCell.x, endCell.y), 20, 5)).toBe(true)
    expect(alignedEvents).toContainEqual({ kind: 'activate', pagePath: [], controlId: 'e', actionId: 'e' })

    // Pinned overflow overlay surface (`pinFrame` + `viewportOffset > 0` + feedback notice row)
    const tallOverlay = mountInteractive(ui.surface({
      title: 'Tall',
      chrome: 'overlay',
      child: ui.stack.column([
        ui.list({ id: 'tr', role: 'browse', items: [{ id: 'r1', label: 'R1', unavailableActions: { warn: 'Heads up' } }] }),
        ui.text(Array.from({ length: 10 }, (_, i) => `Intro ${String(i)}`).join('\n')),
        ui.actions({ id: 'tall-acts', items: [
          { id: 'warn', label: 'Warn', selections: [{ pagePath: [], controlId: 'tr' }] },
          { id: 'save', label: 'Save', defaultFocus: true },
        ] }),
      ]),
    }), { width: 40, height: 8 })
    tallOverlay.model.invoke('warn')
    const tallLines = tallOverlay.renderPlain(40)
    // Feedback row at bottom is inert
    expect(tallOverlay.surface.hitKind?.(2, tallLines.length - 1, 40, tallLines.length)).toEqual({ kind: 'none' })
    // Save button shifted by viewportOffset is still accurately clicked!
    const saveCell = findTextCell(tallLines, 'Save')
    expect(tallOverlay.surface.handlePointer?.(makePointerEvent(saveCell.x, saveCell.y), 40, tallLines.length)).toBe(true)
    expect(tallOverlay.events.some(e => e.kind === 'activate' && e.actionId === 'save')).toBe(true)
  })

  it('covers framed border misses, blank padding clicks, pending actions, scroll/list boundary no-ops, isolated lists, and rail siblings', () => {
    // Framed surface border click (`x: 0, y: 0`) hits frame without descending into body -> returns `none`
    const framed = mountInteractive(ui.surface({
      title: 'Box',
      chrome: 'surface',
      child: ui.stack.column([
        ui.tabs({ id: 'ft', activeId: 'a', items: [{ id: 'a', label: 'A' }] }),
        ui.slider({ id: 'fs', inheritedId: 'l', levels: [{ id: 'l', label: 'low' }, { id: 'h', label: 'high' }] }),
        ui.actions({ id: 'fa', items: [{ id: 'go', label: 'Go' }] }),
        ui.prompt({ id: 'fp', value: 'x' }),
        ui.scroll(ui.text('s0\ns1\ns2\ns3\ns4\ns5'), { height: 3, scrollbar: true }),
      ], { gap: 1 }),
    }), { width: 50, height: 18 })
    const frLines = framed.renderPlain(50)
    // Top rule (row 0) and bottom rule miss inner body -> `none`
    expect(framed.surface.hitKind?.(0, 0, 50, frLines.length)).toEqual({ kind: 'none' })
    expect(framed.surface.hitKind?.(0, frLines.length - 1, 50, frLines.length)).toEqual({ kind: 'none' })
    // Blank trailing columns to right of tabs, slider, actions, prompt, and blank vstack gap row
    const tabRow = findTextCell(frLines, 'A').y
    const actRow = findTextCell(frLines, 'Go').y
    const sRow = findTextCell(frLines, 's0').y
    expect(framed.surface.hitKind?.(45, tabRow, 50, frLines.length)).toEqual({ kind: 'none' })
    expect(framed.surface.hitKind?.(45, actRow, 50, frLines.length)).toEqual({ kind: 'none' })
    expect(framed.surface.hitKind?.(45, tabRow + 1, 50, frLines.length)).toEqual({ kind: 'none' }) // gap row!
    // Click inside ScrollRegion body (non-scrollbar, non-interactive text) -> `none`
    expect(framed.surface.hitKind?.(5, sRow, 50, frLines.length)).toEqual({ kind: 'none' })
    // Click ScrollRegion scrollbar at rightmost col (49, since flush `chrome: 'surface'` has no side border) at top -> handled without moving
    expect(framed.surface.handlePointer?.(makePointerEvent(49, sRow), 50, frLines.length)).toBe(true)
    // Click blank area on hint row -> `none`
    expect(framed.surface.hitKind?.(47, frLines.length - 2, 50, frLines.length)).toEqual({ kind: 'none' })
    // Explicit `padding: 1` side-padding column misses inner body -> `none`
    const paddedFrame = mountInteractive(ui.surface({
      title: 'Padded',
      chrome: 'surface',
      padding: 1,
      child: ui.actions({ id: 'pfa', items: [{ id: 'ok', label: 'Ok' }] }),
    }), { width: 30, height: 8 })
    const pfLines = paddedFrame.renderPlain(30)
    expect(paddedFrame.surface.hitKind?.(0, 1, 30, pfLines.length)).toEqual({ kind: 'none' })
    expect(paddedFrame.surface.hitKind?.(29, 1, 30, pfLines.length)).toEqual({ kind: 'none' })

    // Pending action (`actionPending === true` while async prepare is unresolved) is inert!
    let releaseAction: (() => void) | undefined
    const pendingSnapshot: UiSurfaceSnapshot = {
      id: 'pend-surface',
      node: ui.actions({ id: 'pa', items: [{ id: 'slow', label: 'Slow' }] }),
      revision: 1,
      source: [{ resourceId: 'res', revision: 1 }],
      scope: { kind: 'app', targetId: 'test' },
      update: { reason: 'data' },
      events: {
        prepare: () => new Promise(resolve => {
          releaseAction = () => resolve({ reply: { kind: 'completed' as const }, publish: () => true })
        }),
      },
      definition: { onEvent: () => {} },
    }
    const pendModel = new UiSurfaceModel('pend', pendingSnapshot, { close: () => {} })
    const pendRuntime = new MayflyUiSurfaceRuntime(pendModel)
    const pendCompiled = compileMayflyUiSurfaceNode(pendModel.node!, {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 6 }),
      screenMode: 'alternate',
      emit: event => pendModel.emit(event),
      surfaceRuntime: pendRuntime,
    })
    if (!pendCompiled.ok) throw new Error(pendCompiled.message)
    const pendSurface = pendCompiled.value.component as unknown as PointerCompiledSurface
    pendSurface.focused = true
    cleanups.push(() => { releaseAction?.(); pendRuntime.dispose(); pendModel.dispose() })
    const pLines = pendSurface.render(40).map(l => stripVTControlCharacters(l))
    const slowPos = findTextCell(pLines, 'Slow')
    expect(pendSurface.handlePointer?.(makePointerEvent(slowPos.x, slowPos.y), 40, pLines.length)).toBe(true)
    // Now action is in-flight -> `actionPending` returns true -> hitKind is `none`!
    expect(pendSurface.hitKind?.(slowPos.x, slowPos.y, 40, pLines.length)).toEqual({ kind: 'none' })
    releaseAction?.()

    // Form edge cases: number chevron at max (`next === undefined`), blank space beside field-actions, empty list without `empty`, counter row click, `acceptVerb: 'none'`, `multiple` tree double-click
    const edgeForm = mountInteractive(ui.form({
      id: 'ef',
      fields: [{ id: 'n', kind: 'number', label: 'N', value: 10, min: 0, max: 10, step: 1 }],
    }))
    edgeForm.renderPlain()
    const eLines = edgeForm.renderPlain()
    const numRight = findTextCell(eLines, '›')
    // Clicking › at max=10 stays at 10 cleanly
    expect(edgeForm.surface.handlePointer?.(makePointerEvent(numRight.x, numRight.y), 80, eLines.length)).toBe(true)
    expect(edgeForm.model.form({ pagePath: [], formId: 'ef' })?.fields.n?.value).toBe('10')

    // Empty list without `empty` component -> click returns `none`
    const emptyNoComp = mountInteractive(ui.list({ id: 'el', role: 'browse', items: [] }))
    expect(emptyNoComp.surface.hitKind?.(2, 0, 40, 4)).toEqual({ kind: 'none' })

    // List with counter row (`localY < bodyTop`) & wheel at top returning `false` & `acceptVerb: 'none'` double-click & `multiple` tree double-click
    const counted = mountInteractive(ui.list({
      id: 'cnt',
      role: 'browse',
      acceptVerb: 'none',
      items: Array.from({ length: 20 }, (_, i) => ({ id: `c${String(i)}`, label: `C${String(i)}` })),
    }), { width: 40, height: 6 })
    const cntLines = counted.renderPlain(40)
    // Row 0 is counter (`1–3 of 20`) -> `localY < bodyTop` returns `none`!
    expect(counted.surface.hitKind?.(2, 0, 40, cntLines.length)).toEqual({ kind: 'none' })
    // Wheel up at top row returns `false`
    const c0 = findTextCell(cntLines, 'C0')
    expect(counted.surface.handleWheel?.('up', c0.x, c0.y, 40, cntLines.length)).toBe(false)
    // Double-click on `acceptVerb: 'none'` does not emit `selection-accept`
    expect(counted.surface.handlePointer?.(makePointerEvent(c0.x, c0.y, { kind: 'double-click' }), 40, cntLines.length)).toBe(true)
    expect(counted.events.filter(e => e.kind === 'selection-accept')).toHaveLength(0)

    // Multiple-mode tree browse list: double-click on branch toggles expand (`enterToggles`)!
    const multiTree = mountInteractive(ui.list({
      id: 'mt',
      role: 'browse',
      mode: 'multiple',
      tree: true,
      items: [
        { id: 'p', label: 'Parent' },
        { id: 'ch', label: 'Child', parentId: 'p' },
      ],
    }))
    const mtLines = multiTree.renderPlain()
    const pCell = findTextCell(mtLines, 'Parent')
    expect(multiTree.surface.handlePointer?.(makePointerEvent(pCell.x, pCell.y, { kind: 'double-click' }), 80, mtLines.length)).toBe(true)
    expect(multiTree.model.choice({ pagePath: [], controlId: 'mt' })?.expandedIds).toContain('p')

    // Rail with vertical divider sibling + flat browse `acceptVerb: 'choose'` list (tests `tabs`/`divider` skip in `hasSplitDetailSibling` -> single-click accepts!)
    const railList = mountInteractive(compose.rail({
      rail: { id: 'rl', activeId: 'p1', items: [{ id: 'p1', label: 'Tab1' }, { id: 'p2', label: 'Tab2' }] },
      pages: {
        p1: ui.list({ id: 'rl-list', role: 'browse', acceptVerb: 'choose', items: [{ id: 'x', label: 'PickMe' }] }),
        p2: ui.text('Other'),
      },
    }), { width: 60, height: 10 })
    const rlLines = railList.renderPlain(60)
    const pickPos = findTextCell(rlLines, 'PickMe')
    expect(railList.surface.handlePointer?.(makePointerEvent(pickPos.x, pickPos.y), 60, rlLines.length)).toBe(true)
    expect(railList.events.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'x')).toBe(true)

    // Isolated `ui.list` without UiSurfaceModel (tests `choice === undefined` paths in `hitListBox` and `handleListClick`)
    const isoListEvents: MayflyUiEvent[] = []
    const isoList = compileMayflyUiNode(ui.list({
      id: 'il',
      role: 'browse',
      acceptVerb: 'choose',
      items: [
        { id: 'a', label: 'SoloA', segment: { label: 'S', inheritedId: '1', options: [{ id: '1', label: 'one' }, { id: '2', label: 'two' }] } },
        { id: 'b', label: 'SoloB', disabled: true },
      ],
    }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 6 }),
      screenMode: 'alternate',
      emit: e => { isoListEvents.push(e) },
    })
    if (!isoList.ok) throw new Error(isoList.message)
    const ilSurface = isoList.value.component as unknown as PointerCompiledSurface
    const ilLines = ilSurface.render(40).map(l => stripVTControlCharacters(l))
    const soloA = findTextCell(ilLines, 'SoloA')
    const soloB = findTextCell(ilLines, 'SoloB')
    expect(ilSurface.hitKind?.(soloB.x, soloB.y, 40, ilLines.length)).toEqual({ kind: 'none' })
    expect(ilSurface.handlePointer?.(makePointerEvent(soloA.x, soloA.y), 40, ilLines.length)).toBe(true)
    expect(isoListEvents).toContainEqual({ kind: 'selection-accept', pagePath: [], controlId: 'il', selectedIds: ['a'] })

    // FlowList disabled item (no `under`) returns `none`
    const flowDis = mountInteractive(ui.list({
      id: 'fd',
      role: 'browse',
      items: [{ id: 'd1', label: 'DisabledLine', disabled: true }],
    }), { flow: true })
    const fdLines = flowDis.renderPlain()
    const d1Cell = findTextCell(fdLines, 'DisabledLine')
    expect(flowDis.surface.hitKind?.(d1Cell.x, d1Cell.y, 80, fdLines.length)).toEqual({ kind: 'none' })

    // Hosted prompt with default symbol (omitted `symbol`)
    const defEd = createTrackedEditor()
    defEd.setText('hi')
    const defHosted = compileMayflyEditorShellNode(ui.prompt({ id: 'dh' }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 30, rows: 4 }),
      screenMode: 'alternate',
      editor: defEd,
      emit: () => {},
    })
    if (!defHosted.ok) throw new Error(defHosted.message)
    const dhSurface = defHosted.value.component as unknown as PointerCompiledSurface
    dhSurface.render(30)
    expect(dhSurface.handlePointer?.(makePointerEvent(3, 0), 30, 4)).toBe(true)
    expect(defEd.cursorCalls.at(-1)).toEqual({ col: 1, row: 0 })

    // Expanded scroll: wheel with NaN returns false, wheel up at top returns false, click body (non-scrollbar) returns `none`, click scrollbar at top returns true without moving
    const expDoc = mountInteractive(ui.stack.column([
      ui.child(ui.scroll(ui.text(Array.from({ length: 20 }, (_, i) => `Row ${String(i)}`).join('\n')), { scrollbar: true }), { basis: 0, grow: 1 }),
    ]), { width: 40, height: 8 })
    expDoc.renderPlain(40)
    expDoc.surface.handleInput?.('z')
    expDoc.renderPlain(40)
    expect(expDoc.surface.handleWheel?.('up', Number.NaN, 0, 40, 8)).toBe(false)
    expect(expDoc.surface.handleWheel?.('up', 5, 1, 40, 8)).toBe(false)
    expect(expDoc.surface.hitKind?.(5, 1, 40, 8)).toEqual({ kind: 'none' })
    expect(expDoc.surface.hitKind?.(Number.NaN, 1, 40, 8)).toEqual({ kind: 'none' })
    expect(expDoc.surface.handlePointer?.(makePointerEvent(39, 0), 40, 8)).toBe(true)
    // Click blank area of normal WindowScrollView (non-scrollbar) -> `none`
    expDoc.surface.handleInput?.('\x1b')
    expDoc.renderPlain(40)
    expect(expDoc.surface.hitKind?.(5, 1, 40, 8)).toEqual({ kind: 'none' })
  })

  it('computes exact hoverRect and hitChildSpan across decisionStrip lock, pending forms, wrapped lists, pinned/overflow surfaces, ScrollRegion clips, and 2-row AdmissionRow', () => {
    // 1. decisionStrip lock: ONLY `y yes` / `n no` hints produce hoverRect; locked interior omits hoverRect
    const dec = mountInteractive(ui.surface({
      title: 'Confirm',
      chrome: 'overlay',
      child: ui.form({ id: 'df', fields: [{ id: 'f', kind: 'input', label: 'F', value: 'v' }] }),
    }))
    dec.model.edit({ pagePath: [], formId: 'df', fieldId: 'f' }, 'dirty')
    dec.surface.requestBackdropClose?.()
    dec.recompile()
    const decLines = dec.renderPlain()
    const yesPos = findTextCell(decLines, 'y yes')
    expect(dec.surface.hitKind?.(2, 0, 80, decLines.length)).toEqual({ kind: 'chrome', targetKey: 'decision:locked' })
    expect(dec.surface.hitKind?.(yesPos.x, yesPos.y, 80, decLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'hint:keyed:0',
      hoverRect: { x: yesPos.x, y: yesPos.y, width: 'y yes'.length, height: 1 },
    })

    // 2. Pending form (`form.pending !== undefined`) produces `none` (no hoverRect, no click)
    let releaseSubmit: (() => void) | undefined
    const pendFormSnapshot: UiSurfaceSnapshot = {
      id: 'pf-surface',
      node: ui.form({
        id: 'pf',
        fields: [{ id: 'name', kind: 'input', label: 'Name', value: 'a' }],
        submitActionId: 'save-pf',
      }),
      revision: 1,
      source: [{ resourceId: 'res', revision: 1 }],
      scope: { kind: 'app', targetId: 'test' },
      update: { reason: 'data' },
      events: {
        prepare: () => new Promise(resolve => {
          releaseSubmit = () => resolve({ reply: { kind: 'completed' as const }, publish: () => true })
        }),
      },
      definition: { onEvent: () => {} },
    }
    const pfModel = new UiSurfaceModel('pf', pendFormSnapshot, { close: () => {} })
    const pfRuntime = new MayflyUiSurfaceRuntime(pfModel)
    const pfCompiled = compileMayflyUiSurfaceNode(pfModel.node!, {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 50, rows: 6 }),
      screenMode: 'alternate',
      emit: event => pfModel.emit(event),
      surfaceRuntime: pfRuntime,
    })
    if (!pfCompiled.ok) throw new Error(pfCompiled.message)
    const pfSurface = pfCompiled.value.component as unknown as PointerCompiledSurface
    pfSurface.focused = true
    cleanups.push(() => { releaseSubmit?.(); pfRuntime.dispose(); pfModel.dispose() })
    const pfLines = pfSurface.render(50).map(l => stripVTControlCharacters(l))
    const pfName = findTextCell(pfLines, 'Name')
    expect(pfSurface.hitKind?.(pfName.x, pfName.y, 50, pfLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'field:pf:name',
      hoverRect: { x: 1, y: pfName.y, width: 48, height: 1 },
    })
    // Trigger form submit -> form becomes pending -> hover returns `none` and click returns `false`!
    pfModel.edit({ pagePath: [], formId: 'pf', fieldId: 'name' }, 'b')
    pfModel.invoke('save-pf')
    expect(pfSurface.hitKind?.(pfName.x, pfName.y, 50, pfLines.length)).toEqual({ kind: 'none' })
    expect(pfSurface.handlePointer?.(makePointerEvent(pfName.x, pfName.y), 50, pfLines.length)).toBe(false)
    releaseSubmit?.()

    // 3. Multi-line wrapped windowed list item highlights all its visible rows (`height: 2`)
    const wrapped = mountInteractive(ui.list({
      id: 'wrap',
      role: 'browse',
      items: [{ id: 'w1', label: 'A long label that definitely wraps across two rows cleanly', wrap: true }],
    }), { width: 32, height: 8 })
    const wLines = wrapped.renderPlain(32)
    expect(wrapped.surface.hitKind?.(4, 0, 32, wLines.length)).toEqual({
      kind: 'selectable',
      targetKey: 'list:wrap:w1',
      hoverRect: { x: 1, y: 0, width: 30, height: 2 },
    })

    // 4. Pinned overflowing overlay (`pinFrame === true`, `viewportOffset > 0`) maps interior action, top row 0, and pinned bottom hint accurately
    const pinned = mountInteractive(ui.surface({
      title: 'Pinned',
      chrome: 'overlay',
      child: ui.stack.column([
        ui.text(Array.from({ length: 12 }, (_, i) => `Line ${String(i)}`).join('\n')),
        ui.actions({ id: 'pa', items: [{ id: 'apply', label: 'Apply', defaultFocus: true }] }),
      ]),
    }), { width: 44, height: 8 })
    const pinLines = pinned.renderPlain(44)
    const applyCell = findTextCell(pinLines, 'Apply')
    expect(pinned.surface.hitKind?.(applyCell.x, applyCell.y, 44, pinLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'action:pa:apply',
      hoverRect: { x: applyCell.x - 1, y: applyCell.y, width: 7, height: 1 },
    })
    const pinHint = findTextCell(pinLines, 'Enter')
    expect(pinned.surface.hitKind?.(pinHint.x, pinHint.y, 44, pinLines.length)).toMatchObject({
      kind: 'chrome',
      hoverRect: { x: pinHint.x, y: pinLines.length - 1, height: 1 },
    })

    // 5. Non-pinned overflowing bare column (`pinFrame === false`, `viewportOffset > 0`) maps hoverRect via `- viewportOffset`
    const overflowCol = mountInteractive(ui.stack.column([
      ui.text(Array.from({ length: 10 }, (_, i) => `Row ${String(i)}`).join('\n')),
      ui.actions({ id: 'oa', items: [{ id: 'ok', label: 'Confirm', defaultFocus: true }] }),
    ]), { width: 40, height: 6 })
    const ovLines = overflowCol.renderPlain(40)
    const okCell = findTextCell(ovLines, 'Confirm')
    expect(overflowCol.surface.hitKind?.(okCell.x, okCell.y, 40, ovLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'action:oa:ok',
      hoverRect: { x: okCell.x - 1, y: okCell.y, width: 9, height: 1 },
    })

    // 6. Nested control inside scrolled ScrollRegion translates hoverRect accurately into surface coords
    const nestedScroll = mountInteractive(ui.scroll(ui.stack.column([
      ui.text(Array.from({ length: 12 }, (_, i) => `Bio ${String(i)}`).join('\n')),
      ui.actions({ id: 'ns', items: [{ id: 'run', label: 'Trigger' }] }),
    ]), { height: 5, follow: 'end', scrollbar: true }), { width: 40, height: 8 })
    const nsLines = nestedScroll.renderPlain(40)
    const trigCell = findTextCell(nsLines, 'Trigger')
    expect(nestedScroll.surface.hitKind?.(trigCell.x, trigCell.y, 40, nsLines.length)).toEqual({
      kind: 'chrome',
      targetKey: 'action:ns:run',
      hoverRect: { x: trigCell.x - 1, y: trigCell.y, width: 9, height: 1 },
    })

    // 7. Expanded scroll: hovering collapse hint keeps hoverRect; scrollbar omits hoverRect and supports drag scrubbing
    const exp = mountInteractive(ui.stack.column([
      ui.child(ui.scroll(ui.text(Array.from({ length: 20 }, (_, i) => `Doc ${String(i)}`).join('\n')), { scrollbar: true }), { basis: 0, grow: 1 }),
    ]), { width: 40, height: 8 })
    exp.renderPlain(40)
    exp.surface.handleInput?.('z')
    const expLines = exp.renderPlain(40)
    const colHint = findTextCell(expLines, 'collapse')
    expect(exp.surface.hitKind?.(colHint.x, colHint.y, 40, 8)).toMatchObject({
      kind: 'chrome',
      hoverRect: { y: 7, height: 1 },
    })
    expect(exp.surface.hitKind?.(39, 3, 40, 8)).toEqual({
      kind: 'chrome',
      targetKey: 'scroll:scrollbar',
      draggable: true,
    })
    const expDrag = exp.surface.beginDrag?.(39, 3, 40, 8)
    expect(expDrag).toBeDefined()
    expect(expDrag!(10, 6)).toBe(true)
    expect(exp.renderPlain(40).join('\n')).toContain('Doc 19')
    expect(expDrag!(10, -5)).toBe(true)
    expect(exp.renderPlain(40).join('\n')).toContain('Doc 0')
    expect(exp.surface.beginDrag?.(5, 3, 40, 8)).toBeUndefined()

    // ScrollRegion scrollbar also omits hoverRect and supports beginDrag scrubbing, while refusing when decisionOpen
    const regScroll = mountInteractive(ui.surface({
      title: 'Logs',
      child: ui.stack.column([
        ui.scroll(ui.stack.column(Array.from({ length: 20 }, (_, i) => ui.text(`Log ${String(i)}`))), { height: 5, scrollbar: true }),
        ui.actions({ id: 'log-act', items: [{ id: 'del', label: 'Delete', confirm: { title: 'Sure?' } }] }),
      ]),
    }), { width: 40, height: 12 })
    const regLines = regScroll.renderPlain(40)
    const log0 = findTextCell(regLines, 'Log 0')
    expect(regScroll.surface.hitKind?.(38, log0.y, 40, 12)).toEqual({
      kind: 'chrome',
      targetKey: 'scroll:scrollbar',
      draggable: true,
    })
    const regDrag = regScroll.surface.beginDrag?.(38, log0.y + 4, 40, 12)
    expect(regDrag).toBeDefined()
    expect(regScroll.renderPlain(40).join('\n')).toContain('Log 19')
    expect(regDrag!(2, log0.y)).toBe(true)
    expect(regScroll.renderPlain(40).join('\n')).toContain('Log 0')
    // Non-expanded layout ScrollView beginDrag also works (rows 0..4 are the scroll box; row 5 is the hint row)
    const viewScroll = mountInteractive(ui.stack.column([
      ui.child(ui.scroll(ui.text(Array.from({ length: 20 }, (_, i) => `View ${String(i)}`).join('\n')), { scrollbar: true }), { basis: 0, grow: 1 }),
    ]), { width: 40, height: 6 })
    viewScroll.renderPlain(40)
    const viewDrag = viewScroll.surface.beginDrag?.(39, 4, 40, 6)
    expect(viewDrag).toBeDefined()
    expect(viewScroll.renderPlain(40).join('\n')).toContain('View 19')
    expect(viewDrag!(5, 0)).toBe(true)
    expect(viewScroll.renderPlain(40).join('\n')).toContain('View 0')
    // Decision lock refuses beginDrag
    const delBtn = findTextCell(regLines, 'Delete')
    regScroll.surface.handlePointer?.(makePointerEvent(delBtn.x, delBtn.y), 40, 12)
    regScroll.renderPlain(40)
    expect(regScroll.surface.beginDrag?.(38, log0.y, 40, 12)).toBeUndefined()

    // 8. 2-row AdmissionRow (with active `mark: 'underline'`): row 0 resolves exact chip span, underline row 1 returns undefined
    const footer = compileMayflyUiNode(ui.stack.row([
      ui.child(ui.text('Agents'), { id: 'views/agents', band: 'left', priority: 1, mark: 'underline' }),
      ui.child(ui.text('Files'), { id: 'views/files', band: 'left', priority: 2 }),
    ], { gap: 2 }), {
      components: makeComponents(),
      colors,
      getViewport: () => ({ columns: 40, rows: 2 }),
      screenMode: 'alternate',
      emit: () => {},
    })
    if (!footer.ok) throw new Error(footer.message)
    const footerSurface = footer.value.component as unknown as PointerCompiledSurface
    const footerLines = footerSurface.render(40).map(l => stripVTControlCharacters(l))
    expect(footerLines).toHaveLength(2)
    expect(footerSurface.hitChildSpan?.(1, 0, 40, 2)).toEqual({ id: 'views/agents', rect: { x: 0, y: 0, width: 6, height: 1 } })
    expect(footerSurface.hitChildSpan?.(9, 0, 40, 2)).toEqual({ id: 'views/files', rect: { x: 8, y: 0, width: 5, height: 1 } })
    expect(footerSurface.hitChildSpan?.(1, 1, 40, 2)).toBeUndefined()
    expect(footerSurface.hitChildId?.(1, 1, 40, 2)).toBeUndefined()

    // 9. Pinned-row 0 child span (`treeRect.y === 0` in pinned overflow surface)
    const pinTop = mountInteractive(ui.surface({
      title: 'Top',
      chrome: 'overlay',
      child: ui.text(Array.from({ length: 12 }, (_, i) => `P ${String(i)}`).join('\n')),
    }), { width: 30, height: 5 })
    pinTop.renderPlain(30)
    expect(pinTop.surface.hitKind?.(2, 0, 30, 5)).toEqual({ kind: 'none' })

    // 10. Narrow width <= 2 edge rects (list, form, prompt completion, scroll more) never produce out-of-bounds x
    const narrowList = ui.list({ id: 'nl', role: 'browse', items: [{ id: 'a', label: 'A' }] })
    expect(hitListAt(narrowList, 2, 4, colors, {
      rows: [{ item: narrowList.items[0]!, depth: 0, last: false, expandable: false, open: false, position: 0 }],
      cursorId: 'a',
      focused: true,
      marker: ' ',
      selectedIds: [],
    }, 0, 0)?.rect).toEqual({ x: 0, y: 0, width: 2, height: 1 })
    const narrowFormField = { id: 't', kind: 'toggle' as const, label: 'T', value: false }
    expect(hitFormFieldAt({
      field: narrowFormField,
      decor: {},
      width: 2,
      focus: { key: 't', focused: true, marker: ' ' },
      colors,
      text: key => key,
      labelWidth: 1,
    }, 0, 0)?.rect).toEqual({ x: 0, y: 0, width: 2, height: 2 })
    const narrowPromptNode = ui.prompt({ id: 'np', value: 'x', completions: { items: [{ id: 'c', label: 'c' }] } })
    const narrowPromptModel = createPromptModel({ pagePath: [], controlId: 'np' }, narrowPromptNode)
    expect(hitPromptAt({
      node: narrowPromptNode,
      model: narrowPromptModel,
      width: 2,
      focused: true,
      colors,
      components: makeComponents(),
      glyphs: 'unicode',
      translate: k => k,
      buffer: undefined,
    }, 0, 1)).toEqual({ kind: 'completion', itemId: 'c', rect: { x: 0, y: 1, width: 2, height: 1 } })
    const narrowRegion = new ScrollRegion({
      child: { render: () => ['0', '1', '2', '3', '4'], invalidate: () => {} },
      memory: { offset: 0, following: false, away: 0 },
      height: 2,
      expandedHeight: 4,
      fit: false,
      pill: false,
      more: true,
      follow: false,
      scrollbar: false,
      repaint: () => {},
      expanded: () => false,
      colors,
      components: makeComponents(),
      pillText: () => '',
      moreText: () => 'm',
    })
    narrowRegion.render(2)
    expect(narrowRegion.hitAt(0, 1)).toEqual({ kind: 'more', rect: { x: 0, y: 1, width: 2, height: 1 } })
  })
})
