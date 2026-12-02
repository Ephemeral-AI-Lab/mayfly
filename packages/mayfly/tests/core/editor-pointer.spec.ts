/**
 * Editor pointer cursor placement, completion drawer hit-testing/click/wheel,
 * and EditorExtensionRuntime pointer delegation.
 * @module @ephemeral-ai/mayfly/tests/core/editor-pointer
 */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as uiProviderApply } from '../../../ui/src/provider.ts'
import { mountRemoteCompletionDrawer } from '../../src/app/completion-drawer.ts'
import { Editor } from '../../src/components/editor.ts'
import { CompletionDrawer, hitDrawerRow } from '../../src/core/completion-drawer.ts'
import { MayflyComponentsService } from '../../src/core/components.ts'
import { MayflyKeymapService } from '../../src/core/keymap.ts'
import type { MayflyPointerEvent } from '../../src/core/mouse.ts'
import { MayflyScreenService } from '../../src/core/screen.ts'
import { startMayflyTerminal } from '../../src/core/terminal.ts'
import type { MayflyAutocompleteItem, MayflyCompletionView } from '../../src/core/types.ts'
import { EditorExtensionRuntime } from '../../src/frontend/editor-extension-runtime.ts'
import { plainColors } from '../helpers.ts'
import { FakeTerminal } from './fake-terminal.ts'

const colors = plainColors()
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function pointerClick(localX: number, localY: number, overrides: Partial<MayflyPointerEvent> = {}): MayflyPointerEvent {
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

async function createEditorHarness(columns = 30, rows = 16, paddingX?: number) {
  const terminal = new FakeTerminal(columns, rows)
  const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
  const ctx = new Context()
  await ctx.plugin(uiProviderApply)
  const keymap = new MayflyKeymapService(ctx)
  const screen = new MayflyScreenService(ctx, runtime)
  const components = new MayflyComponentsService(ctx, { theme: { colors }, tui: runtime.tui })
  cleanups.push(async () => {
    await ctx.fiber.dispose()
    await runtime.stop()
  })
  const editor = components.createEditor(paddingX === undefined ? undefined : { paddingX })
  editor.focused = true
  return { ctx, terminal, runtime, keymap, screen, components, editor }
}

describe('EditorAdapter.placeCursorAtPoint', () => {
  it('positions the caret across single-line, multi-line, wrapped, and scrolled buffers', async () => {
    const { editor } = await createEditorHarness(12, 16)
    editor.setText('hello world\nsecond line')
    editor.render(12)

    expect(editor.placeCursorAtPoint?.(Number.NaN, 0)).toBe(false)
    expect(editor.placeCursorAtPoint?.(0, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(0)

    expect(editor.placeCursorAtPoint?.(3, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(3)

    // Click past end of line 0 lands at end of line 0 (offset 11).
    expect(editor.placeCursorAtPoint?.(40, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(11)

    // Line 1: 'second line' starts at offset 12.
    expect(editor.placeCursorAtPoint?.(2, 1)).toBe(true)
    expect(editor.caretOffset()).toBe(14)

    // Wrapped line at narrow width 8 (layoutWidth = 7): 'alpha bravo charlie' wraps across rows.
    editor.setText('alpha bravo charlie')
    editor.render(8)
    expect(editor.placeCursorAtPoint?.(0, 1)).toBe(true)
    expect(editor.caretOffset()).toBe(6)
    // Clicking past end of a non-final wrapped line stays on that visual line.
    expect(editor.placeCursorAtPoint?.(30, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(5)

    // Tall scrolled draft: scrollOffset > 0 maps localRow relative to viewport top.
    const lines = Array.from({ length: 12 }, (_, i) => `line-${String(i)}`)
    editor.setText(lines.join('\n'))
    editor.render(12)
    // Cursor starts at end (line 11), so scrollOffset > 0 and row 0 is NOT line 0.
    expect(editor.placeCursorAtPoint?.(2, 0)).toBe(true)
    expect(editor.caretOffset()).toBeGreaterThan(10)
  })

  it('handles wide CJK characters, horizontal padding, and atomic inline tokens', async () => {
    const { editor } = await createEditorHarness(30, 16, 2)
    editor.setText('你好abc')
    editor.render(30)

    // paddingX = 2 -> col 2 & 3 both hit '你' (offset 0); col 4 & 5 hit '好' (offset 1); col 6 hits 'a' (offset 2).
    expect(editor.placeCursorAtPoint?.(2, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(0)
    expect(editor.placeCursorAtPoint?.(3, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(0)
    expect(editor.placeCursorAtPoint?.(4, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(1)
    expect(editor.placeCursorAtPoint?.(5, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(1)
    expect(editor.placeCursorAtPoint?.(6, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(2)
    expect(editor.placeCursorAtPoint?.(25, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(5)

    // Mention token snaps start & mid-token clicks to token start, marks it selected, and double-click fires onTokenActivate.
    const activated: string[] = []
    editor.onTokenActivate = token => { activated.push(`${token.kind}:${token.text}:${String(token.selected)}`) }
    editor.setTokenSource(line => {
      const start = line.indexOf('@src/app.ts')
      return start < 0 ? [] : [{ start, end: start + '@src/app.ts'.length, kind: 'mention' }]
    })
    editor.setText('see @src/app.ts now')
    editor.render(30)
    // 'see ' is cols 2..5, '@src/app.ts' starts at col 6 (char 4); clicking col 10 (inside token) snaps to 4 and selects it.
    expect(editor.placeCursorAtPoint?.(10, 0)).toBe(true)
    expect(editor.caretOffset()).toBe(4)
    expect(editor.activeToken()).toEqual({ kind: 'mention', text: '@src/app.ts', selected: true })
    expect(activated).toEqual([])
    // Clicking the token's first char with `{ activate: true }` activates it; clicking plain text clears selection without activating.
    expect(editor.placeCursorAtPoint?.(6, 0, { activate: true })).toBe(true)
    expect(activated).toEqual(['mention:@src/app.ts:true'])
    expect(editor.placeCursorAtPoint?.(3, 0, { activate: true })).toBe(true)
    expect(editor.activeToken()).toBeUndefined()
    expect(activated).toEqual(['mention:@src/app.ts:true'])
  })

  it('scrolls overflowing multi-line drafts with mouse wheel while preserving short-draft passthrough', async () => {
    const { editor } = await createEditorHarness(20, 16)
    editor.setText('short\ndraft')
    editor.render(20)
    expect(editor.canScrollVertically?.()).toBe(false)
    expect(editor.scrollByWheel?.('up')).toBe(false)
    expect(editor.scrollByWheel?.('down')).toBe(false)

    // 14 lines overflows maxVisibleLines (5 on 16-row terminal): caret starts at bottom (line 13), scrollOffset > 0.
    editor.setText(Array.from({ length: 14 }, (_, i) => `row-${String(i)}`).join('\n'))
    editor.render(20)
    expect(editor.canScrollVertically?.()).toBe(true)
    // Already at bottom -> wheel down returns false.
    expect(editor.scrollByWheel?.('down')).toBe(false)
    // Wheel up scrolls upward and moves cursor into the new visible window so subsequent render keeps the scrolled viewport!
    expect(editor.scrollByWheel?.('up')).toBe(true)
    const midRows = editor.render(20).map(row => row.replace(/\x1b\[[0-9;]*m|\x1b_pi:c\x07/gu, ''))
    expect(midRows.join('\n')).not.toContain('row-13')
    // Keep wheeling up until top (row-0 visible), then further wheel up returns false.
    while (editor.scrollByWheel?.('up')) {}
    expect(editor.scrollByWheel?.('up')).toBe(false)
    expect(editor.render(20).map(row => row.replace(/\x1b\[[0-9;]*m|\x1b_pi:c\x07/gu, '')).join('\n')).toContain('row-0')
    // Wheel down scrolls back downward cleanly.
    expect(editor.scrollByWheel?.('down')).toBe(true)
    expect(editor.render(20).map(row => row.replace(/\x1b\[[0-9;]*m|\x1b_pi:c\x07/gu, '')).join('\n')).not.toContain('row-0')
  })
})

describe('EditorAdapter autocomplete pointer methods and CompletionDrawer', () => {
  it('accepts valid completions, skips problem items, moves selection, and cancels cleanly', async () => {
    const { editor } = await createEditorHarness(40, 16)
    const items: MayflyAutocompleteItem[] = [
      { value: '/help', label: '/help', description: 'Show help' },
      { value: '/broken', label: '/broken', description: 'Failed', problem: 'extension failed' },
      { value: '/model', label: '/model', description: 'Pick model' },
    ]
    editor.setAutocompleteProvider({
      triggerCharacters: ['/'],
      getSuggestions: async () => ({ items, prefix: '/' }),
      applyCompletion: (lines, line, col, item, prefix) => {
        const current = lines[line] ?? ''
        const head = current.slice(0, Math.max(0, col - prefix.length)) + `${item.value} `
        return { lines: [head + current.slice(col)], cursorLine: line, cursorCol: head.length }
      },
    })
    const changes: string[] = []
    editor.onChange = text => changes.push(text)

    // Closed autocomplete declines all actions.
    expect(editor.acceptCompletionAt?.(0)).toBe(false)
    expect(editor.moveCompletion?.('down')).toBe(false)

    // Trigger autocomplete by typing '/'.
    editor.handleInput?.('/')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(editor.isShowingAutocomplete()).toBe(true)
    expect(editor.completion()?.index).toBe(0)

    // Wheel movement wraps both ways.
    expect(editor.moveCompletion?.('up')).toBe(true)
    expect(editor.completion()?.index).toBe(2)
    expect(editor.moveCompletion?.('down')).toBe(true)
    expect(editor.completion()?.index).toBe(0)

    // Out-of-bounds and problem rows are refused.
    expect(editor.acceptCompletionAt?.(-1)).toBe(false)
    expect(editor.acceptCompletionAt?.(9)).toBe(false)
    expect(editor.acceptCompletionAt?.(1)).toBe(false)
    expect(editor.isShowingAutocomplete()).toBe(true)

    // Accepting index 2 inserts '/model ' and closes completion.
    expect(editor.acceptCompletionAt?.(2)).toBe(true)
    expect(editor.getText()).toBe('/model ')
    expect(editor.isShowingAutocomplete()).toBe(false)
    expect(changes.at(-1)).toBe('/model ')

    // Cancel dismisses without modifying draft.
    editor.setText('')
    editor.handleInput?.('/')
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(editor.isShowingAutocomplete()).toBe(true)
    editor.cancelCompletion?.()
    expect(editor.isShowingAutocomplete()).toBe(false)
    expect(editor.getText()).toBe('/')
  })

  it('maps drawer rows accurately around problem note rows and wait rows, and mounts pointer callbacks', async () => {
    const { ctx, screen, components, editor } = await createEditorHarness(50, 16)
    const view: MayflyCompletionView = {
      kind: 'commands',
      prefix: '/',
      index: 1,
      items: [
        { label: '/help', value: '/help', detail: 'Help' },
        { label: '/broken', value: '/broken', detail: 'Oops', problem: 'timeout' },
        { label: '/model', value: '/model', detail: 'Model' },
      ],
    }
    // Row 0 = item 0 (/help), row 1 = item 1 (/broken), row 2 = problem note, row 3 = item 2 (/model), row 4 = wait row.
    expect(hitDrawerRow(view, 'Waiting…', 0)).toBe(0)
    expect(hitDrawerRow(view, 'Waiting…', 1)).toBe(1)
    expect(hitDrawerRow(view, 'Waiting…', 2)).toBeUndefined()
    expect(hitDrawerRow(view, 'Waiting…', 3)).toBe(2)
    expect(hitDrawerRow(view, 'Waiting…', 4)).toBeUndefined()
    expect(hitDrawerRow(view, 'Waiting…', -1)).toBeUndefined()
    expect(hitDrawerRow({ ...view, items: [] }, undefined, 0)).toBeUndefined()

    const onSelect = vi.fn(() => true)
    const onMove = vi.fn(() => true)
    const onDismiss = vi.fn()
    let currentView: MayflyCompletionView | undefined = view
    const drawer = new CompletionDrawer({
      view: () => currentView,
      frameWidth: () => 50,
      colors,
      components,
      glyphs: 'unicode',
      wait: () => 'Waiting…',
      onSelect,
      onMove,
      onDismiss,
    })

    expect(drawer.hitKind(2, 0)).toEqual({
      kind: 'chrome',
      targetKey: 'drawer:0',
      hoverRect: { x: 0, y: 0, width: 50, height: 1 },
    })
    expect(drawer.hitKind(2, 0, 30)).toEqual({
      kind: 'chrome',
      targetKey: 'drawer:0',
      hoverRect: { x: 0, y: 0, width: 30, height: 1 },
    })
    expect(drawer.hitKind(2, 1)).toEqual({ kind: 'chrome', targetKey: 'drawer:inert' })
    expect(drawer.hitKind(2, 2)).toEqual({ kind: 'chrome', targetKey: 'drawer:inert' })
    expect(drawer.hitKind(2, 3)).toEqual({
      kind: 'chrome',
      targetKey: 'drawer:2',
      hoverRect: { x: 0, y: 3, width: 50, height: 1 },
    })
    expect(drawer.hitKind(2, 4)).toEqual({ kind: 'chrome', targetKey: 'drawer:inert' })

    // Window activation click is swallowed without accepting.
    expect(drawer.handlePointer(pointerClick(2, 0, { isWindowActivation: true }))).toBe(true)
    expect(onSelect).not.toHaveBeenCalled()
    // Problem row and note row clicks are inert.
    expect(drawer.handlePointer(pointerClick(2, 1))).toBe(true)
    expect(drawer.handlePointer(pointerClick(2, 2))).toBe(true)
    expect(onSelect).not.toHaveBeenCalled()
    // Valid item row invokes onSelect with exact index.
    expect(drawer.handlePointer(pointerClick(2, 3))).toBe(true)
    expect(onSelect).toHaveBeenCalledWith(2)
    expect(drawer.handleWheel('down')).toBe(true)
    expect(onMove).toHaveBeenCalledWith('down')
    expect(drawer.requestBackdropClose()).toBe(true)
    expect(onDismiss).toHaveBeenCalledOnce()

    // Closed drawer returns 'none' / false.
    currentView = undefined
    expect(drawer.hitKind(0, 0)).toEqual({ kind: 'none' })
    expect(drawer.handlePointer(pointerClick(0, 0))).toBe(false)
    expect(drawer.handleWheel('up')).toBe(false)
    expect(drawer.requestBackdropClose()).toBe(false)

    // Mounted app completion drawer delegates to editor methods and retires cleanly on dispose.
    mountRemoteCompletionDrawer(ctx, {} as typeof screen, editor, colors, components).dispose()
    const spyAccept = vi.spyOn(editor, 'acceptCompletionAt').mockReturnValue(true)
    const spyMove = vi.spyOn(editor, 'moveCompletion').mockReturnValue(true)
    const spyCancel = vi.spyOn(editor, 'cancelCompletion').mockImplementation(() => {})
    vi.spyOn(editor, 'completion').mockReturnValue(view)
    const overlaySpy = vi.spyOn(screen, 'showOverlay')
    const renderSpy = vi.spyOn(screen, 'requestRender')
    const mounted = mountRemoteCompletionDrawer(ctx, screen, editor, colors, components)
    const [mountedDrawerArg, overlayOptions] = overlaySpy.mock.calls.at(-1)!
    const mountedDrawer = mountedDrawerArg as CompletionDrawer
    ctx.emit('mayfly/prompt-wait-changed', 'Loading…')
    expect(renderSpy).toHaveBeenCalled()
    expect(typeof overlayOptions?.width).toBe('number')
    expect(typeof overlayOptions?.offsetY).toBe('number')
    expect(overlayOptions?.visible?.(50, 16)).toBe(true)
    expect(mountedDrawer.handlePointer(pointerClick(2, 3))).toBe(true)
    expect(spyAccept).toHaveBeenCalledWith(2)
    expect(mountedDrawer.handleWheel('up')).toBe(true)
    expect(spyMove).toHaveBeenCalledWith('up')
    expect(mountedDrawer.requestBackdropClose()).toBe(true)
    expect(spyCancel).toHaveBeenCalledOnce()
    mounted.dispose()
    mounted.dispose()
    const rendersBeforeStaleWait = renderSpy.mock.calls.length
    ctx.emit('mayfly/prompt-wait-changed', 'Stale')
    expect(renderSpy.mock.calls.length).toBe(rendersBeforeStaleWait)
    expect(mountedDrawer.handlePointer(pointerClick(2, 3))).toBe(false)
    expect(mountedDrawer.handleWheel('down')).toBe(false)
    mountedDrawer.requestBackdropClose()
    expect(spyCancel).toHaveBeenCalledOnce()
  })
})

describe('EditorExtensionRuntime pointer integration', () => {
  it('delegates clicks to compiled side-borderless Editor frame at flush col = 2 + charIndex and plain fallback', async () => {
    const { ctx, screen, components, editor } = await createEditorHarness(40, 16)
    editor.setText('hello world')
    const runtime = new EditorExtensionRuntime({
      ctx,
      editor,
      components: () => components,
      colors: () => colors,
      report: () => {},
      frame: () => Editor({ shell: false }),
    })
    const rendered = runtime.render(40).map(line => line.replace(/\x1b\[[0-9;]*m|\x1b_pi:c\x07/gu, ''))
    expect(rendered[0]).toBe('─'.repeat(40))
    expect(rendered[1]).toMatch(/^> hello world\s*$/u)
    expect(rendered.at(-1)).toBe('─'.repeat(40))
    expect(runtime.handleWheel()).toBe(false)
    expect(runtime.handleWheel('up')).toBe(false)
    expect(runtime.containsWheel()).toBe(false)

    // Focus gate: if focusEditor() returns false (e.g. capturing overlay open), click is swallowed.
    const focusSpy = vi.spyOn(screen, 'focusEditor').mockReturnValue(false)
    const placeSpy = vi.spyOn(editor, 'placeCursorAtPoint')
    expect(runtime.handlePointer(pointerClick(6, 1), 40, 3)).toBe(true)
    expect(placeSpy).not.toHaveBeenCalled()

    // Once focusEditor succeeds, non-left button returns false and flush clicks map col = 2 + charIndex.
    focusSpy.mockReturnValue(true)
    expect(runtime.handlePointer(pointerClick(6, 1, { button: 'right' }), 40, 3)).toBe(false)
    runtime.focused = true
    expect(runtime.hitKind(6, 1, 40, 3).kind).toBe('selectable')
    expect(runtime.handlePointer(pointerClick(2, 1), 40, 3)).toBe(true)
    expect(editor.caretOffset()).toBe(0)
    expect(runtime.handlePointer(pointerClick(6, 1), 40, 3)).toBe(true)
    expect(editor.caretOffset()).toBe(4)
    expect(runtime.handlePointer(pointerClick(8, 1), 40, 3)).toBe(true)
    expect(editor.caretOffset()).toBe(6)

    // Double-clicking a token in the compiled shell activates it; window-activation double-click does not.
    const runtimeActivated: string[] = []
    editor.onTokenActivate = token => { runtimeActivated.push(token.text) }
    editor.setTokenSource(line => {
      const start = line.indexOf('@tok')
      return start < 0 ? [] : [{ start, end: start + 4, kind: 'mention' }]
    })
    editor.setText('a @tok b')
    runtime.render(40)
    expect(runtime.handlePointer(pointerClick(5, 1, { kind: 'double-click', isWindowActivation: true }), 40, 3)).toBe(true)
    expect(runtimeActivated).toEqual([])
    expect(runtime.handlePointer(pointerClick(5, 1, { kind: 'double-click' }), 40, 3)).toBe(true)
    expect(runtimeActivated).toEqual(['@tok'])

    // Overflowing multi-line draft routes wheel through EditorExtensionRuntime and contains overscroll.
    editor.setText(Array.from({ length: 14 }, (_, i) => `draft-${String(i)}`).join('\n'))
    runtime.render(40)
    expect(runtime.containsWheel()).toBe(true)
    expect(runtime.handleWheel('down')).toBe(false)
    expect(runtime.handleWheel('up')).toBe(true)

    // Plain shell fallback when frame fails validation calls placeCursorAtPoint directly (and supports double-click token activate).
    const plainRuntime = new EditorExtensionRuntime({
      ctx,
      editor,
      components: () => components,
      colors: () => colors,
      report: () => {},
      frame: () => ({ kind: 'invalid' } as never),
    })
    plainRuntime.focused = true
    editor.setText('a @tok b')
    editor.render(40)
    expect(plainRuntime.hitKind(3, 0, 40, 1)).toEqual({ kind: 'selectable', targetKey: 'editor:prompt' })
    expect(plainRuntime.handlePointer(pointerClick(3, 0), 40, 1)).toBe(true)
    expect(editor.caretOffset()).toBe(2)
    expect(plainRuntime.handlePointer(pointerClick(3, 0, { kind: 'double-click' }), 40, 1)).toBe(true)
    expect(runtimeActivated).toEqual(['@tok', '@tok'])

    // Disposed runtime becomes inert.
    plainRuntime.dispose()
    expect(plainRuntime.hitKind(0, 0, 40, 1)).toEqual({ kind: 'none' })
    expect(plainRuntime.handlePointer(pointerClick(0, 0), 40, 1)).toBe(false)
    expect(plainRuntime.handleWheel('up')).toBe(false)
    expect(plainRuntime.containsWheel()).toBe(false)
    runtime.dispose()
  })
})
