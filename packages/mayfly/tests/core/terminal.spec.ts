/**
 * L0 terminal runtime: lifecycle, Mayfly-typed delegation through the stable
 * reference, overlay focus discipline on a real `TuiMainScreen`, the OSC 11
 * probe ordering, terminal color-scheme forwarding, the suspend/resume seam
 * (S31), and the `installFailLoud` release factory.
 */

import { describe, expect, it, vi } from 'vitest'
import { CURSOR_MARKER, type TUI } from '@earendil-works/pi-tui'
import type { LayoutBox, LayoutFrame } from '@earendil-works/pi-tui/dist/layout.js'
import { LAYOUT_NODE, type LayoutNode } from '@earendil-works/pi-tui/dist/layout-node.js'
import { ui } from '../../../ui/src/index.ts'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import type { MayflyComponent, MayflyComponents, MayflyFocusable } from '../../src/core/types.ts'
import {
  measuredLaneRows,
  normalizeKeyInput,
  normalizeWheelInput,
  startMayflyTerminal,
  wheelReport,
} from '../../src/core/terminal.ts'
import type { FrameOverflowEntry } from '../../src/core/frame-clamp.ts'
import type { AmbientOutputStream } from '../../src/core/output-recovery.ts'
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from '../../src/core/width.ts'
import { AltScreenTerminal } from './alt-screen-terminal.ts'
import { FakeTerminal, waitForRender } from './fake-terminal.ts'
import { virtualRows } from '../../src/core/ui-rows.ts'
import { plainColors } from '../helpers.ts'

/**
 * Drop the writer-level control wrappers pi-tui adds around raw writes but
 * never includes in the frame lines its width guard checks: the
 * synchronized-output mode (CSI ? 2026 h/l) — whose `?` private parameter
 * `visibleWidth` does not strip — and the OSC 8 hyperlink close.
 */
function stripWriterWrappers(row: string): string {
  return row.replace(/\x1b\[\?2026[hl]/g, '').replace(/\x1b\]8;;\x07/g, '')
}

function textComponent(text: string): MayflyComponent {
  return {
    render: () => [text],
    invalidate: () => {},
  }
}

function focusableComponent(text: string): MayflyFocusable {
  return {
    focused: false,
    render: () => [text],
    invalidate: () => {},
  }
}

function layoutScrolls(box: LayoutBox): NonNullable<LayoutBox['scrollView']>[] {
  return [...(box.scrollView === undefined ? [] : [box.scrollView]), ...box.children.flatMap(layoutScrolls)]
}

class TerminalOutputStream implements AmbientOutputStream {
  constructor(private readonly terminal: AltScreenTerminal) {}

  write = ((chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | (() => void), callback?: () => void): boolean => {
    this.terminal.externalWrite(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString())
    if (typeof encodingOrCallback === 'function') encodingOrCallback()
    callback?.()
    return true
  }) as NodeJS.WriteStream['write']
}

describe('startMayflyTerminal', () => {
  it.each(['main', 'alternate'] as const)('repaints a resize before the pending stream timer in %s mode', async mode => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: mode })
    const component = { render: vi.fn((width: number) => [`width ${String(width)}`]), invalidate() {} }
    runtime.addChild(component)
    await waitForRender()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    try {
      runtime.requestRender()
      await new Promise<void>(resolve => process.nextTick(resolve))
      component.render.mockClear()
      // Alternate mode reserves the two scrollbar columns before the content child renders.
      const contentWidth = (columns: number): number => mode === 'alternate' ? columns - 2 : columns
      terminal.resize(100, 30)
      await new Promise<void>(resolve => process.nextTick(resolve))
      expect(component.render).toHaveBeenCalledWith(contentWidth(100))
      expect(terminal.output).toContain(`width ${String(contentWidth(100))}`)
      component.render.mockClear()
      terminal.resize(100, 12)
      await new Promise<void>(resolve => process.nextTick(resolve))
      expect(component.render).toHaveBeenCalledWith(contentWidth(100))
      component.render.mockClear()
      terminal.resize(25, 12)
      await new Promise<void>(resolve => process.nextTick(resolve))
      expect(component.render).toHaveBeenCalledWith(contentWidth(25))
    } finally {
      await runtime.stop()
      vi.useRealTimers()
    }
  })

  it('leaves the background unset when the caller probed nothing', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    expect(runtime.background).toBeUndefined()
    await runtime.stop()
  })

  it('starts the renderer on the given terminal', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    expect(terminal.startCount).toBe(1)
    expect(runtime.columns).toBe(80)
    expect(runtime.rows).toBe(24)
    terminal.resize(100, 40)
    expect(runtime.rows).toBe(40)
    return runtime.stop()
  })

  it('leaves mouse reporting disabled so native terminal selection remains available', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)

    expect(terminal.output).not.toContain('\x1b[?1000h')
    expect(terminal.output).not.toContain('\x1b[?1002h')
    expect(terminal.output).not.toContain('\x1b[?1004h')
    expect(terminal.output).not.toContain('\x1b[?1006h')

    await runtime.stop()

    expect(terminal.output).not.toContain('\x1b[?1000l')
    expect(terminal.output).not.toContain('\x1b[?1002l')
    expect(terminal.output).not.toContain('\x1b[?1004l')
    expect(terminal.output).not.toContain('\x1b[?1006l')
  })

  it('carries the caller-classified probe reply onto the runtime', async () => {
    const light = startMayflyTerminal(new FakeTerminal(), { background: 'light' })
    expect(light.background).toBe('light')
    await light.stop()

    const dark = startMayflyTerminal(new FakeTerminal(), { background: 'dark' })
    expect(dark.background).toBe('dark')
    await dark.stop()

    const unknown = startMayflyTerminal(new FakeTerminal())
    expect(unknown.background).toBeUndefined()
    await unknown.stop()
  })

  it('exposes the Kitty protocol state and the stable TUI reference', async () => {
    const terminal = new FakeTerminal()
    terminal.kittyActive = true
    const runtime = startMayflyTerminal(terminal)
    expect(runtime.kittyKeyboard).toBe(true)
    expect(runtime.tui.children).toEqual([])
    await runtime.stop()
  })

  it('writes a sanitized OSC 0 title straight through the terminal', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.setTitle('fix the login\x1b]0;pwned\x07 bug')
    // The title write is the terminal's latest: one raw write carries the
    // whole sequence, its payload sanitized (the injected OSC and BEL
    // vanish), so the title slot stays the only sequence in it.
    expect(terminal.written.at(-1)).toBe('\x1b]0;fix the login]0;pwned bug\x07')
    await runtime.stop()
  })

  it('enables scheme notifications and forwards reports through the callback', async () => {
    const terminal = new FakeTerminal()
    const schemes: ('dark' | 'light')[] = []
    const runtime = startMayflyTerminal(terminal, { onSchemeChange: scheme => schemes.push(scheme) })
    // Mode 2031 notifications are requested right after start.
    expect(terminal.output).toContain('\x1b[?2031h')

    terminal.sendInput('\x1b[?997;2n')
    terminal.sendInput('\x1b[?997;1n')
    expect(schemes).toEqual(['light', 'dark'])

    await runtime.stop()
    // Stopping disables the notification mode again.
    expect(terminal.output).toContain('\x1b[?2031l')
  })

  it('tolerates scheme reports without a registered callback', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    terminal.sendInput('\x1b[?997;2n')
    await runtime.stop()
  })

  it('renders mounted components to the terminal', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild(textComponent('hello mayfly'))
    runtime.requestRender()
    await waitForRender()
    expect(terminal.output).toContain('hello mayfly')

    runtime.removeChild(textComponent('never mounted'))
    runtime.requestRender(true)
    await waitForRender()
    await runtime.stop()
  })

  it('renders bottom-pinned components after content mounted later', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    // The editor pins first; transcript rows mount afterwards (session start)
    // and must still render above it.
    const editor = textComponent('bottom-editor')
    runtime.addBottomChild(editor)
    runtime.addChild(textComponent('transcript-one'))
    runtime.addChild(textComponent('transcript-two'))
    runtime.requestRender()
    await waitForRender()
    const output = terminal.output
    expect(output.indexOf('transcript-one')).toBeLessThan(output.indexOf('bottom-editor'))
    expect(output.indexOf('transcript-two')).toBeLessThan(output.indexOf('bottom-editor'))
    expect(output.indexOf('transcript-one')).toBeLessThan(output.indexOf('transcript-two'))

    // Unmounting the pin leaves plain mounts intact: the forced redraw's
    // final write carries the transcript rows and no bottom-editor.
    runtime.removeChild(editor)
    runtime.requestRender(true)
    await waitForRender()
    const redraw = terminal.written.at(-1) ?? ''
    expect(redraw).toContain('transcript-one')
    expect(redraw).toContain('transcript-two')
    expect(redraw).not.toContain('bottom-editor')
    await runtime.stop()
  })

  it('sinks the bottom dock to the last rows when content is shorter than the viewport', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addBottomChild(textComponent('dock-row'))
    runtime.addChild(textComponent('content-row'))
    runtime.requestRender(true)
    await waitForRender()
    const frame = terminal.written.at(-1) ?? ''
    const rows = frame.split('\r\n')
    // Twenty-four terminal rows: content first, blank filler between, the
    // dock on the very last row.
    expect(rows).toHaveLength(24)
    expect(rows[0]).toContain('content-row')
    expect(rows.findIndex(row => row.includes('dock-row'))).toBe(23)
    await runtime.stop()
  })

  it('keeps the bottom dock visible when content exceeds the viewport', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addBottomChild(textComponent('dock-row'))
    runtime.addChild({
      render: () => Array.from({ length: 30 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.requestRender(true)
    await waitForRender()
    const frame = terminal.written.at(-1) ?? ''
    const rows = frame.split('\r\n')
    // The newest content rows are retained, while the dock remains visible in
    // the terminal tail instead of being pushed below the viewport.
    expect(rows).toHaveLength(24)
    expect(rows[23]).toContain('dock-row')
    expect(rows[0]).toContain('row-7')
    await runtime.stop()
  })

  it('routes keyboard scroll input through the content handler', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addBottomChild(textComponent('dock-row'))
    runtime.addChild({
      render: () => Array.from({ length: 30 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.setContentScrollHandler(data => data === '\x1b[A' && runtime.scrollContent('up'))
    runtime.requestRender(true)
    await waitForRender()
    expect(runtime.tui.render(80)[0]).toContain('row-7')
    terminal.sendInput('\x1b[A')
    await waitForRender()
    expect(runtime.tui.render(80)[0]).toContain('row-6')
    await runtime.stop()
  })

  it('pads nothing while no component is mounted', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.requestRender(true)
    await waitForRender()
    // An empty tree renders no lines at all — no blank flood at boot.
    expect(terminal.written.at(-1) ?? '').not.toContain('\r\n')
    await runtime.stop()
  })

  it('pads nothing without a bottom-pinned component', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild(textComponent('content-row'))
    runtime.requestRender(true)
    await waitForRender()
    const frame = terminal.written.at(-1) ?? ''
    expect(frame.split('\r\n')).toHaveLength(1)
    await runtime.stop()
  })

  it('clamps over-wide component lines instead of crashing the guard', async () => {
    // Pre-D48 this render died in pi-tui's differential writer: the frame
    // line exceeds the 40-column viewport and the width guard throws out of
    // the render timer. The exit backstop hard-slices it instead.
    const terminal = new FakeTerminal(40)
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild({
      render: () => ['x'.repeat(60), '中文'.repeat(30), 'fits'],
      invalidate: () => {},
    })
    runtime.requestRender(true)
    await waitForRender()
    const frame = terminal.written.at(-1) ?? ''
    for (const row of frame.split('\r\n')) {
      expect(visibleWidth(stripWriterWrappers(row))).toBeLessThanOrEqual(40)
    }
    expect(frame).toContain('fits')
    await runtime.stop()
  })

  it('records clamped lines through the injected overflow sink', async () => {
    const terminal = new FakeTerminal(40)
    const entries: FrameOverflowEntry[] = []
    const runtime = startMayflyTerminal(terminal, {
      overflow: { record: entry => entries.push(entry) },
    })
    runtime.addChild(textComponent('y'.repeat(55)))
    runtime.requestRender(true)
    await waitForRender()
    expect(entries).toEqual([{ index: 0, columns: 40, width: 55, line: 'y'.repeat(55) }])
    await runtime.stop()
  })

  it('clamps the dock-filler frame path as well', async () => {
    const terminal = new FakeTerminal(40)
    const runtime = startMayflyTerminal(terminal)
    runtime.addBottomChild(textComponent('z'.repeat(52)))
    runtime.addChild(textComponent('content'))
    runtime.requestRender(true)
    await waitForRender()
    const frame = terminal.written.at(-1) ?? ''
    const rows = frame.split('\r\n')
    expect(rows).toHaveLength(24)
    for (const row of rows) {
      expect(visibleWidth(stripWriterWrappers(row))).toBeLessThanOrEqual(40)
    }
    await runtime.stop()
  })

  it('stops idempotently: drains input once and stops the terminal once', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    await runtime.stop()
    await runtime.stop()
    expect(terminal.drainCount).toBe(1)
    expect(terminal.stopCount).toBe(1)
  })

  it('hands a second stop() the first call\'s in-flight teardown', async () => {
    const terminal = new FakeTerminal()
    const gate = Promise.withResolvers<void>()
    const originalDrain = terminal.drainInput.bind(terminal)
    let drained = false
    terminal.drainInput = async () => {
      await gate.promise
      drained = true
      return originalDrain()
    }
    const runtime = startMayflyTerminal(terminal)
    const first = runtime.stop().then(() => 'first')
    const second = runtime.stop().then(() => 'second')
    // Neither settles while the drain is still open.
    expect(await Promise.race([Promise.race([first, second]), Promise.resolve('pending')])).toBe('pending')
    gate.resolve()
    expect(await Promise.all([first, second])).toEqual(['first', 'second'])
    expect(drained).toBe(true)
    expect(terminal.drainCount).toBe(1)
    expect(terminal.stopCount).toBe(1)
  })

  it('linearizes managed surfaces in MainScreen order and restores the exact frame on unload', async () => {
    const terminal = new FakeTerminal(80, 12)
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const baseline = runtime.tui.render(80)

    const header = runtime.surfaces.register({ id: 'header', placement: 'header', component: textComponent('header') })
    const left = runtime.surfaces.register({ id: 'left', placement: 'left', component: textComponent('left') })
    const right = runtime.surfaces.register({ id: 'right', placement: 'right', component: textComponent('right') })
    const bottom = runtime.surfaces.register({ id: 'bottom', placement: 'bottom', component: textComponent('bottom') })
    const bottomPeer = runtime.surfaces.register({ id: 'bottom-peer', placement: 'bottom', priority: -1, component: textComponent('bottom-peer') })
    expect(runtime.tui.render(80).filter(row => row.length > 0)).toEqual(['header', 'transcript', 'left', 'right', 'bottom', 'bottom-peer', 'editor', 'status'])
    runtime.tui.children[0]!.invalidate()

    const dock = textComponent('dock')
    runtime.addDockChild(dock, { priority: 1 })
    expect(runtime.tui.render(80)).toContain('dock')
    runtime.removeChild(dock)
    expect(runtime.tui.render(80)).not.toContain('dock')

    header.dispose()
    left.dispose()
    right.dispose()
    bottom.dispose()
    bottomPeer.dispose()
    expect(runtime.tui.render(80)).toEqual(baseline)
    await runtime.stop()
  })
})

describe('alternate-screen runtime', () => {
  it('budgets passive panes without hiding fixed slots and recomputes on resize', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const counts = new Map<string, number>()
    const counted = (label: string, rows: number): MayflyComponent => ({
      render: () => {
        counts.set(label, (counts.get(label) ?? 0) + 1)
        return Array.from({ length: rows }, (_, index) => `${label}-${index}`)
      },
      invalidate: () => {},
    })
    runtime.addDockChild(counted('low', 6), { priority: 10 })
    runtime.addDockChild(counted('peer', 0), { priority: 10 })
    runtime.addDockChild(counted('high', 6), { priority: 20 })
    runtime.addBottomChild(counted('editor', 2))
    runtime.addBottomChild(counted('footer', 1), 'bottom')
    runtime.addChild(textComponent('transcript-row'))
    counts.clear()

    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).map(row => row.trimEnd())).toEqual([
      'transcript-row',
      'high-0',
      'high-1',
      'high-2',
      'high-3',
      'high-4',
      'high-5',
      'editor-0',
      'editor-1',
      'footer-0',
    ])
    expect(Object.fromEntries(counts)).toEqual({ low: 1, peer: 1, high: 1, editor: 1, footer: 1 })

    terminal.resize(40, 14)
    await waitForRender()
    expect((await terminal.screen()).map(row => row.trimEnd())).toEqual([
      'transcript-row',
      'low-2',
      'low-3',
      'low-4',
      'low-5',
      'high-0',
      'high-1',
      'high-2',
      'high-3',
      'high-4',
      'high-5',
      'editor-0',
      'editor-1',
      'footer-0',
    ])
    await runtime.stop()
    terminal.dispose()
  })

  it('renders optional lanes at 120 columns, falls back at 80/40, and keeps the fixed tail', async () => {
    const terminal = new AltScreenTerminal(120, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    runtime.surfaces.register({ id: 'header', title: 'Header', placement: 'header', component: textComponent('header') })
    runtime.surfaces.register({ id: 'bottom', title: 'Bottom', placement: 'bottom', component: textComponent('bottom') })
    runtime.surfaces.register({ id: 'left', title: 'Left', placement: 'left', priority: 100, component: textComponent('left') })
    runtime.surfaces.register({ id: 'right', title: 'Right', placement: 'right', priority: 10, component: textComponent('right') })
    runtime.requestRender(true)
    await waitForRender()

    const wide = await terminal.screen()
    const body = wide.find(row => row.includes('transcript'))!
    expect(body.indexOf('left')).toBeLessThan(body.indexOf('transcript'))
    expect(body.indexOf('transcript')).toBeLessThan(body.indexOf('right'))
    expect(wide[0]).toContain('header')
    expect(wide.slice(-2)).toEqual(['editor', 'status'])

    terminal.resize(80, 12)
    await waitForRender()
    const medium = await terminal.screen()
    const mediumBody = medium.find(row => row.includes('transcript'))!
    expect(mediumBody).toContain('left')
    expect(mediumBody).not.toContain('right')
    expect(medium.some(row => row.trim() === 'right')).toBe(true)
    expect(medium.slice(-2)).toEqual(['editor', 'status'])

    terminal.resize(40, 12)
    await waitForRender()
    const narrow = await terminal.screen()
    expect(narrow.find(row => row.includes('transcript'))?.trim()).toBe('transcript')
    expect(narrow.some(row => row.trim() === 'left')).toBe(true)
    expect(narrow.some(row => row.trim() === 'right')).toBe(true)
    expect(narrow.some(row => row.trim() === 'bottom')).toBe(true)
    expect(narrow.some(row => row.includes('[Left]') || row.includes('[Right]') || row.includes('[Bottom]'))).toBe(false)
    expect(narrow.slice(-2)).toEqual(['editor', 'status'])
    expect(narrow.every(row => visibleWidth(row) <= 40)).toBe(true)

    await runtime.stop()
    terminal.dispose()
  })

  it('keeps the no-contribution frame exactly equivalent before and after a surface lifecycle', async () => {
    const terminal = new AltScreenTerminal(80, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    runtime.requestRender(true)
    await waitForRender()
    const baseline = await terminal.screen()

    const registration = runtime.surfaces.register({ id: 'temporary', placement: 'right', component: textComponent('temporary') })
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('temporary')
    registration.dispose()
    runtime.requestRender(true)
    await waitForRender()
    expect(await terminal.screen()).toEqual(baseline)

    await runtime.stop()
    terminal.dispose()
  })

  it('moves a side-only lane through bottom fallback and the 44-column reopen boundary', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    runtime.surfaces.register({ id: 'right', placement: 'right', component: textComponent('right') })
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).find(row => row.includes('transcript'))).toContain('right')

    terminal.resize(40, 8)
    await waitForRender()
    let screen = await terminal.screen()
    expect(screen.find(row => row.includes('transcript'))?.trim()).toBe('transcript')
    expect(screen.some(row => row.trim() === 'right')).toBe(true)

    terminal.resize(76, 8)
    await waitForRender()
    screen = await terminal.screen()
    expect(screen.find(row => row.includes('transcript'))).not.toContain('right')
    expect(screen.some(row => row.trim() === 'right')).toBe(true)

    terminal.resize(77, 8)
    await waitForRender()
    screen = await terminal.screen()
    expect(screen.find(row => row.includes('transcript'))).toContain('right')
    expect(screen.slice(-2)).toEqual(['editor', 'status'])

    await runtime.stop()
    terminal.dispose()
  })

  it('promotes a focused collapsed side without adding a lane at narrow width', async () => {
    const terminal = new AltScreenTerminal(73, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const received: string[] = []
    const pane = (body: string): MayflyFocusable => ({
      focused: false,
      render: () => [body],
      handleInput: data => received.push(`${body}:${data}`),
      invalidate: () => {},
    })
    const left = pane('body-left')
    const right = pane('body-right')
    runtime.surfaces.register({ id: 'left', placement: 'left', priority: 100, component: left })
    runtime.surfaces.register({ id: 'right', placement: 'right', priority: 0, component: right })
    runtime.requestRender(true)
    await waitForRender()
    let transcriptRow = (await terminal.screen()).find(row => row.includes('transcript'))!
    expect(transcriptRow).toContain('body-left')
    expect(transcriptRow).not.toContain('body-right')

    runtime.setFocus(right)
    await waitForRender()
    transcriptRow = (await terminal.screen()).find(row => row.includes('transcript'))!
    expect(transcriptRow).not.toContain('body-left')
    expect(transcriptRow).toContain('body-right')
    terminal.sendInput('x')
    expect(received).toEqual(['body-right:x'])

    await runtime.stop()
    terminal.dispose()
  })

  it('remeasures a lane when its rendered layout is invalidated mid-frame', async () => {
    const terminal = new AltScreenTerminal(80, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.surfaces.register({ id: 'header', placement: 'header', component: textComponent('header') })
    runtime.surfaces.register({ id: 'side', placement: 'right', narrow: 'hidden', component: focusableComponent('side') })
    runtime.requestRender(true)
    await waitForRender()
    runtime.surfaces.setFocused('side')
    await waitForRender()

    // Shrinking below the transcript floor collapses the focused side into
    // hidden overflow; the layout() call inside the header lane's render
    // retires the focus mid-flight, so the dock's header measurement reads a
    // different layout object and falls back to a fresh lane render.
    terminal.resize(30, 8)
    await waitForRender()
    expect(runtime.surfaces.focusedId).toBeUndefined()
    expect((await terminal.screen()).some(row => row.trim() === 'header')).toBe(true)

    await runtime.stop()
    terminal.dispose()
  })

  it('can register a collapsed side at 40 columns and recover its HStack at 120', async () => {
    const terminal = new AltScreenTerminal(40, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    runtime.surfaces.register({ id: 'left', placement: 'left', component: textComponent('left') })
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).some(row => row.trim() === 'left')).toBe(true)

    terminal.resize(120, 8)
    await waitForRender()
    const body = (await terminal.screen()).find(row => row.includes('transcript'))!
    expect(body.indexOf('left')).toBeLessThan(body.indexOf('transcript'))

    await runtime.stop()
    terminal.dispose()
  })

  it('preserves a compiled pane scroll as contained while transcript remains the only primary owner', async () => {
    const terminal = new AltScreenTerminal(80, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild({
      render: () => Array.from({ length: 20 }, (_, index) => `transcript-${String(index)}`),
      invalidate: () => {},
    })
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const colors = plainColors()
    const components = { visibleWidth, wrapText: wrapTextWithAnsi, truncateToWidth } as MayflyComponents
    const pane = compileMayflyUiNode(ui.scroll(ui.stack.column(
      Array.from({ length: 20 }, (_, index) => ui.text(`pane-${String(index)}`)),
    )), {
      components,
      colors,
      getViewport: () => ({ columns: runtime.columns, rows: runtime.rows }),
      screenMode: 'alternate',
      emit: () => {},
    })
    expect(pane.ok).toBe(true)
    if (!pane.ok) throw new Error(pane.message)
    const sideRegistration = runtime.surfaces.register({ id: 'pane', placement: 'right', component: pane.value.component })
    runtime.requestRender(true)
    await waitForRender()

    const frame = (runtime.tui as unknown as { currentLayout: LayoutFrame }).currentLayout
    const scrolls = layoutScrolls(frame.root)
    expect(scrolls).toHaveLength(2)
    const primary = scrolls.find(scroll => scroll.primary)!
    const contained = scrolls.find(scroll => !scroll.primary)!
    expect(contained).toMatchObject({ overscroll: 'contain', viewportHeight: 6, scrollTop: 0 })
    expect(primary.viewportHeight).toBe(6)
    const primaryBefore = primary.scrollTop

    expect(runtime.scrollContent('up', 2)).toBe(true)
    await waitForRender()
    expect(primary.scrollTop).toBeLessThan(primaryBefore)
    expect(contained.scrollTop).toBe(0)

    sideRegistration.dispose()
    const bottomRegistration = runtime.surfaces.register({ id: 'pane-bottom', placement: 'bottom', component: pane.value.component })
    runtime.requestRender(true)
    await waitForRender()
    let nextFrame = (runtime.tui as unknown as { currentLayout: LayoutFrame }).currentLayout
    let nextScrolls = layoutScrolls(nextFrame.root)
    expect(nextScrolls).toHaveLength(2)
    expect(nextScrolls.find(scroll => !scroll.primary)?.viewportHeight).toBe(2)

    bottomRegistration.dispose()
    runtime.surfaces.register({ id: 'pane-header', placement: 'header', component: pane.value.component })
    runtime.requestRender(true)
    await waitForRender()
    nextFrame = (runtime.tui as unknown as { currentLayout: LayoutFrame }).currentLayout
    nextScrolls = layoutScrolls(nextFrame.root)
    expect(nextScrolls).toHaveLength(2)
    expect(nextScrolls.find(scroll => !scroll.primary)?.viewportHeight).toBe(4)

    await runtime.stop()
    terminal.dispose()
  })

  it('forwards lane and tab invalidation through the surface manager', async () => {
    const terminal = new AltScreenTerminal(80, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const transcript = textComponent('transcript')
    runtime.addChild(transcript)
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    let invalidations = 0
    const tracked = (label: string): MayflyComponent => ({
      render: () => [label],
      invalidate: () => { invalidations += 1 },
    })
    const first = runtime.surfaces.register({ id: 'first', placement: 'header', component: tracked('first') })
    const second = runtime.surfaces.register({ id: 'second', placement: 'header', component: tracked('second') })
    runtime.requestRender(true)
    await waitForRender()

    const layoutRoot = (runtime.tui as unknown as { layoutRoot: MayflyComponent & { [LAYOUT_NODE](): LayoutNode } }).layoutRoot
    const rootNode = layoutRoot[LAYOUT_NODE]()
    expect(rootNode.type).toBe('vstack')
    if (rootNode.type !== 'vstack') throw new Error('expected vstack')
    const lane = rootNode.entries[0]!.component as MayflyComponent & { [LAYOUT_NODE](): LayoutNode }
    const laneNode = lane[LAYOUT_NODE]()
    expect(laneNode.type).toBe('vstack')
    if (laneNode.type !== 'vstack') throw new Error('expected lane vstack')
    const tabs = laneNode.entries[0]!.component
    lane.invalidate()
    tabs.invalidate()
    expect(invalidations).toBe(4)
    runtime.removeChild(transcript)

    first.dispose()
    second.dispose()
    expect(tabs.render(80)).toEqual([])
    await runtime.stop()
    terminal.dispose()
  })

  it('paints an over-budget bottom lane head-first with one shared rule', async () => {
    // A 12-row terminal gives the bottom lane four rows.
    const terminal = new AltScreenTerminal(40, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const ruled = (...rows: string[]): MayflyComponent => ({ render: () => rows, invalidate: () => {}, leadingRule: true } as MayflyComponent)
    runtime.surfaces.register({ id: 'workflow', placement: 'bottom', priority: 60, component: textComponent('workflow') })
    runtime.surfaces.register({ id: 'agents', placement: 'bottom', priority: 50, component: ruled('──────', 'Agents', 'a1', 'a2', 'a3') })
    runtime.surfaces.register({ id: 'todo', placement: 'bottom', priority: 30, component: ruled('──────', 'Todo', 't1') })
    runtime.surfaces.register({ id: 'activity', placement: 'bottom', priority: 10, size: { max: 1 }, component: textComponent('spin') })
    runtime.requestRender(true)
    await waitForRender()
    const screen = (await terminal.screen()).map(row => row.trimEnd())
    const dock = screen.slice(screen.indexOf('──────'), screen.indexOf('editor'))
    // The rule, then each pane's head nearest the editor first; the workflow
    // pane is out of rows, and no pane loses its head to another's tail.
    expect(dock).toEqual(['──────', 'Agents', 'Todo', 'spin'])

    // A layout that changed since the lane was last measured re-plans it.
    runtime.surfaces.register({ id: 'queue', placement: 'bottom', priority: 20, component: textComponent('queue') })
    const layoutRoot = (runtime.tui as unknown as { layoutRoot: MayflyComponent & { [LAYOUT_NODE](): LayoutNode } }).layoutRoot
    const lane = (layoutRoot[LAYOUT_NODE]() as unknown as { entries: { component: MayflyComponent & { [LAYOUT_NODE]?(): LayoutNode } }[] }).entries
      .map(entry => entry.component)
      .find(component => component !== layoutRoot && typeof component[LAYOUT_NODE] === 'function' && component.render(40).includes('spin'))!
    expect((lane[LAYOUT_NODE]!() as unknown as { entries: unknown[] }).entries.length).toBeGreaterThan(0)
    await runtime.stop()
    terminal.dispose()
  })

  it('lays out a new bottom lane before measurement and replans it after a structural change', async () => {
    const terminal = new AltScreenTerminal(40, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    try {
      const chrome = { render: () => ['────', 'first'], invalidate: () => {}, leadingRule: true }
      runtime.surfaces.register({ id: 'first', placement: 'bottom', component: chrome })
      const root = (runtime.tui as unknown as { layoutRoot: { [LAYOUT_NODE](): LayoutNode } }).layoutRoot[LAYOUT_NODE]()
      if (root.type !== 'vstack') throw new Error('expected root stack')
      const lane = root.entries[1]!.component as MayflyComponent & { [LAYOUT_NODE](): LayoutNode }
      const first = lane[LAYOUT_NODE]()
      if (first.type !== 'vstack') throw new Error('expected bottom stack')
      expect(first.entries.length).toBeGreaterThan(0)
      for (const entry of first.entries) entry.component.invalidate()
      lane.render(40)
      runtime.surfaces.register({ id: 'second', placement: 'bottom', component: textComponent('second') })
      const replaced = lane[LAYOUT_NODE]()
      if (replaced.type !== 'vstack') throw new Error('expected replaced bottom stack')
      expect(replaced.entries.flatMap(entry => entry.component.render(40)).join('\n')).toContain('second')
    } finally {
      await runtime.stop()
      terminal.dispose()
    }
  })

  it('repaints a bottom pane when its own rows change through replace', async () => {
    const terminal = new AltScreenTerminal(40, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    let rows = ['spin 0s']
    const live = { render: () => rows, invalidate: () => {} } as MayflyComponent
    const registration = runtime.surfaces.register({ id: 'activity', placement: 'bottom', priority: 10, size: { max: 1 }, component: live })
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('spin 0s')
    rows = ['spin 1s']
    // The pane keeps its component identity; its node, not the component, changed.
    registration.replace(live, undefined, true)
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('spin 1s')
    await runtime.stop()
    terminal.dispose()
  })

  it('reports measured lane viewports without recursive surface rendering', async () => {
    const terminal = new AltScreenTerminal(120, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const samples = new Map<string, { readonly columns: number, readonly rows: number }[]>()
    const measured = (id: string, rows: number): MayflyComponent => ({
      render: () => {
        const viewport = runtime.surfaceViewport(id)
        const seen = samples.get(id) ?? []
        seen.push(viewport)
        samples.set(id, seen)
        return Array.from({ length: rows }, () => id)
      },
      invalidate: () => {},
    })
    runtime.surfaces.register({ id: 'header', placement: 'header', component: measured('header', 1) })
    runtime.surfaces.register({ id: 'right', placement: 'right', component: measured('right', 1) })
    runtime.surfaces.register({ id: 'bottom', placement: 'bottom', component: measured('bottom', 2) })

    runtime.requestRender(true)
    await waitForRender()
    runtime.requestRender(true)
    await waitForRender()
    expect(samples.get('header')?.at(-1)).toEqual({ columns: 120, rows: 1 })
    expect(samples.get('right')?.at(-1)).toEqual({ columns: 32, rows: 7 })
    // Bottom panes render against the whole lane budget (a third of 12 rows);
    // the lane plan allots rows per pane.
    expect(samples.get('bottom')?.at(-1)).toEqual({ columns: 120, rows: 4 })

    runtime.surfaces.register({ id: 'right-peer', placement: 'right', component: textComponent('peer') })
    expect(runtime.surfaceViewport('right')).toEqual({ columns: 32, rows: 6 })
    expect(runtime.surfaceViewport('missing').columns).toBe(120)

    const layout = runtime.surfaces.layout(terminal.columns, terminal.rows)
    const { width: _width, ...rightWithoutWidth } = layout.right!
    const layoutSpy = vi.spyOn(runtime.surfaces, 'layout').mockReturnValue({ ...layout, right: rightWithoutWidth })
    expect(runtime.surfaceViewport('right').columns).toBe(120)
    layoutSpy.mockRestore()

    await runtime.stop()
    terminal.dispose()
  })

  it('reports the full terminal viewport for main-screen surfaces', async () => {
    const terminal = new FakeTerminal(90, 18)
    const runtime = startMayflyTerminal(terminal)
    runtime.surfaces.register({ id: 'main-pane', placement: 'right', component: textComponent('pane') })

    expect(runtime.surfaceViewport('main-pane')).toEqual({ columns: 90, rows: 18 })

    await runtime.stop()
  })

  it('keeps restored editor focus when a stale pane release follows passive activation', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    const editor = focusableComponent('editor')
    runtime.addBottomChild(editor)
    runtime.addBottomChild(textComponent('status'), 'bottom')
    runtime.setFocus(editor)
    const interactive = focusableComponent('interactive')
    runtime.surfaces.register({ id: 'interactive', placement: 'right', component: interactive, focusTarget: interactive })
    runtime.surfaces.register({ id: 'passive', placement: 'right', component: textComponent('passive'), focusTarget: null })
    runtime.setFocus(interactive)

    runtime.releaseSurfaceFocus('interactive')
    expect((runtime.tui as unknown as { getFocusedComponent(): MayflyComponent | null }).getFocusedComponent()).toBe(editor)
    expect(editor.focused).toBe(true)

    runtime.setFocus(interactive)
    expect(runtime.surfaces.activate('right', 'passive')).toBe(true)
    expect(editor.focused).toBe(true)
    runtime.releaseSurfaceFocus('interactive')
    expect((runtime.tui as unknown as { getFocusedComponent(): MayflyComponent | null }).getFocusedComponent()).toBe(editor)
    expect(editor.focused).toBe(true)

    await runtime.stop()
    terminal.dispose()
  })

  it('releases real focus for hidden narrow surfaces but retains it across bottom fallback', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const received: string[] = []
    const pane = (label: string): MayflyFocusable => ({
      focused: false,
      render(width) {
        const row = `${label} ${this.focused ? CURSOR_MARKER : ''}tail`
        return [visibleWidth(row) <= width ? row : row.slice(0, width)]
      },
      handleInput: data => received.push(`${label}:${data}`),
      invalidate: () => {},
    })

    const hiddenPane = pane('hidden')
    const hiddenRegistration = runtime.surfaces.register({ id: 'hidden', placement: 'right', narrow: 'hidden', component: hiddenPane })
    runtime.setFocus(hiddenPane)
    terminal.sendInput('a')
    expect(received).toEqual(['hidden:a'])
    terminal.resize(40, 8)
    await waitForRender()
    expect(hiddenPane.focused).toBe(false)
    terminal.sendInput('b')
    expect(received).toEqual(['hidden:a'])

    hiddenRegistration.dispose()
    terminal.resize(120, 8)
    const fallbackPane = pane('fallback')
    const fallbackRegistration = runtime.surfaces.register({ id: 'fallback', placement: 'right', narrow: 'bottom', component: fallbackPane })
    runtime.setFocus(fallbackPane)
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('tail')
    terminal.resize(40, 8)
    await waitForRender()
    expect(fallbackPane.focused).toBe(true)
    terminal.sendInput('c')
    expect(received).toEqual(['hidden:a', 'fallback:c'])
    const replacement = pane('replacement')
    fallbackRegistration.replace(replacement)
    expect(fallbackPane.focused).toBe(false)
    expect(replacement.focused).toBe(true)
    terminal.sendInput('d')
    expect(received).toEqual(['hidden:a', 'fallback:c', 'replacement:d'])

    await runtime.stop()
    terminal.dispose()
  })

  it('retargets lane activation, active unload, and overlay pre-focus', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const received: string[] = []
    const pane = (label: string): MayflyFocusable => ({
      focused: false,
      render: () => [label],
      handleInput: data => received.push(`${label}:${data}`),
      invalidate: () => {},
    })
    const a = pane('a')
    const b = pane('b')
    runtime.surfaces.register({ id: 'a', placement: 'right', narrow: 'hidden', component: a })
    const bRegistration = runtime.surfaces.register({ id: 'b', placement: 'right', component: b })
    runtime.setFocus(a)
    expect(runtime.surfaces.activate('right', 'b')).toBe(true)
    expect(a.focused).toBe(false)
    expect(b.focused).toBe(true)
    terminal.sendInput('x')
    expect(received).toEqual(['b:x'])

    expect(runtime.surfaces.activate('right', 'a')).toBe(true)
    const transferOverlay = pane('transfer-overlay')
    const transferHandle = runtime.showOverlay(transferOverlay)
    const nestedOverlay = pane('nested-overlay')
    const nestedHandle = runtime.showOverlay(nestedOverlay)
    expect(runtime.surfaces.activate('right', 'b')).toBe(true)
    nestedHandle.hide()
    transferHandle.hide()
    expect(b.focused).toBe(true)

    bRegistration.dispose()
    expect(b.focused).toBe(false)
    expect(a.focused).toBe(true)
    terminal.sendInput('y')
    expect(received).toEqual(['b:x', 'a:y'])

    const overlay = pane('overlay')
    const handle = runtime.showOverlay(overlay)
    expect(overlay.focused).toBe(true)
    terminal.resize(40, 8)
    await waitForRender()
    handle.hide()
    expect(a.focused).toBe(false)
    terminal.sendInput('z')
    expect(received).toEqual(['b:x', 'a:y'])

    await runtime.stop()
    terminal.dispose()
  })

  it('retargets rendered input focus when the active surface tab switches', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const received: string[] = []
    const pane = (body: string): MayflyFocusable => ({
      focused: false,
      render: () => [body],
      handleInput: data => received.push(`${body}:${data}`),
      invalidate: () => {},
    })
    const a = pane('body-a')
    const b = pane('body-b')
    runtime.surfaces.register({ id: 'a', placement: 'right', component: a })
    runtime.surfaces.register({ id: 'b', placement: 'right', component: b })
    runtime.setFocus(a)
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('body-a')

    expect(runtime.surfaces.activate('right', 'b')).toBe(true)
    await waitForRender()
    const screen = (await terminal.screen()).join('\n')
    expect(screen).toContain('body-b')
    expect(screen).not.toContain('body-a')
    expect(a.focused).toBe(false)
    expect(b.focused).toBe(true)
    terminal.sendInput('x')
    expect(received).toEqual(['body-b:x'])

    await runtime.stop()
    terminal.dispose()
  })

  it('preserves active side focus through bottom fallback and reverse resize', async () => {
    const terminal = new AltScreenTerminal(120, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(textComponent('editor'))
    runtime.addBottomChild(textComponent('status'), 'bottom')
    const received: string[] = []
    const pane = (body: string): MayflyFocusable => ({
      focused: false,
      render: () => [body],
      handleInput: data => received.push(`${body}:${data}`),
      invalidate: () => {},
    })
    const a = pane('body-a')
    const b = pane('body-b')
    runtime.surfaces.register({ id: 'a', placement: 'right', component: a })
    runtime.surfaces.register({ id: 'b', placement: 'right', component: b })
    expect(runtime.surfaces.activate('right', 'b')).toBe(true)
    runtime.setFocus(b)
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('body-b')

    terminal.resize(40, 8)
    await waitForRender()
    let screen = (await terminal.screen()).join('\n')
    expect(screen).toContain('body-b')
    expect(screen).not.toContain('body-a')
    terminal.sendInput('x')
    expect(received).toEqual(['body-b:x'])

    expect(runtime.surfaces.activate('bottom', 'a')).toBe(true)
    await waitForRender()
    screen = (await terminal.screen()).join('\n')
    expect(screen).toContain('body-a')
    expect(screen).not.toContain('body-b')
    expect(a.focused).toBe(true)
    terminal.resize(120, 8)
    await waitForRender()
    expect((await terminal.screen()).join('\n')).toContain('body-a')
    terminal.sendInput('y')
    expect(received).toEqual(['body-b:x', 'body-a:y'])

    await runtime.stop()
    terminal.dispose()
  })

  it('shrinks header and managed bottom before clipping the fixed editor/status tail', async () => {
    const terminal = new AltScreenTerminal(80, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const rows = (label: string, count: number): MayflyComponent => ({
      render: () => Array.from({ length: count }, (_, index) => `${label}-${String(index)}`),
      invalidate: () => {},
    })
    runtime.addChild(textComponent('transcript'))
    runtime.addBottomChild(rows('editor', 3))
    runtime.addBottomChild(rows('status', 2), 'bottom')
    runtime.surfaces.register({ id: 'header', placement: 'header', component: rows('header', 4) })
    runtime.surfaces.register({ id: 'bottom', placement: 'bottom', component: rows('bottom', 2) })
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen()).map(row => row.trimEnd())).toEqual([
      'header-0',
      'header-1',
      'transcript',
      'editor-0',
      'editor-1',
      'editor-2',
      'status-0',
      'status-1',
    ])

    terminal.resize(80, 6)
    await waitForRender()
    expect((await terminal.screen()).map(row => row.trimEnd())).toEqual(['transcript', 'editor-0', 'editor-1', 'editor-2', 'status-0', 'status-1'])

    terminal.resize(80, 12)
    await waitForRender()
    expect((await terminal.screen()).map(row => row.trimEnd())).toEqual([
      'header-0',
      'header-1',
      'header-2',
      'header-3',
      'transcript',
      'bottom-0',
      'bottom-1',
      'editor-0',
      'editor-1',
      'editor-2',
      'status-0',
      'status-1',
    ])

    await runtime.stop()
    terminal.dispose()
  })

  it('restores editor and footer cells overwritten by a large ambient JSON write', async () => {
    const terminal = new AltScreenTerminal(40, 12)
    const stdout = new TerminalOutputStream(terminal)
    const stderr = new TerminalOutputStream(terminal)
    const runtime = startMayflyTerminal(terminal, {
      screenMode: 'alternate',
      ambientOutput: { stdout, stderr },
    })
    runtime.addChild({
      render: () => Array.from({ length: 30 }, (_, index) => `transcript-${String(index).padStart(2, '0')}`),
      invalidate: () => {},
    })
    runtime.addBottomChild(textComponent('editor-top'))
    runtime.addBottomChild(textComponent(`editor-draft ${CURSOR_MARKER}`))
    runtime.addBottomChild(textComponent('editor-bottom'))
    runtime.addBottomChild(textComponent('footer-model'), 'bottom')
    runtime.addBottomChild(textComponent('footer-hints'), 'bottom')
    runtime.requestRender(true)
    await waitForRender()

    const clean = await terminal.screen()
    expect(clean.slice(-5)).toEqual([
      'editor-top',
      'editor-draft ',
      'editor-bottom',
      'footer-model',
      'footer-hints',
    ])

    const ambientJson = Array.from({ length: 10 }, (_, index) => {
      return JSON.stringify({ code: `host-${String(index)}-${'x'.repeat(80)}` })
    }).join('\r\n')
    terminal.externalWrite(ambientJson)
    const polluted = await terminal.screen()
    expect(polluted.join('\n')).toContain('host-')

    runtime.requestRender(true)
    await waitForRender()
    stdout.write(ambientJson)
    await waitForRender()
    const recovered = await terminal.screen()
    expect(recovered.join('\n')).not.toContain('host-')
    expect(recovered.slice(-5)).toEqual(clean.slice(-5))

    await runtime.stop()
    terminal.dispose()
  })

  it('releases ambient output during suspend and restores it on resume and stop', async () => {
    const terminal = new AltScreenTerminal(40, 8)
    const stdout = new TerminalOutputStream(terminal)
    const stderr = new TerminalOutputStream(terminal)
    const originalStdoutWrite = stdout.write
    const originalStderrWrite = stderr.write
    const runtime = startMayflyTerminal(terminal, {
      screenMode: 'alternate',
      ambientOutput: { stdout, stderr },
    })
    const activeStdoutWrite = stdout.write
    expect(activeStdoutWrite).not.toBe(originalStdoutWrite)
    expect(stderr.write).not.toBe(originalStderrWrite)

    await runtime.suspend(async () => {
      expect(stdout.write).toBe(originalStdoutWrite)
      expect(stderr.write).toBe(originalStderrWrite)
    })
    expect(stdout.write).not.toBe(originalStdoutWrite)
    expect(stdout.write).toBe(activeStdoutWrite)

    await runtime.stop()
    expect(stdout.write).toBe(originalStdoutWrite)
    expect(stderr.write).toBe(originalStderrWrite)
    terminal.dispose()
  })

  it('keeps raw wheel reports for the native viewport when no editor handler is installed', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild({
      render: () => Array.from({ length: 20 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.requestRender(true)
    await waitForRender()

    const before = (runtime.tui as TUI & { viewportTop?: number }).viewportTop ?? 0
    expect(before).toBeGreaterThan(0)
    terminal.sendInput('\x1b[<64;1;1M')
    await waitForRender()
    expect((runtime.tui as TUI & { viewportTop?: number }).viewportTop).toBe(before - 3)

    await runtime.stop()
    terminal.dispose()
  })

  it('keeps a focused editor from receiving wheel reports at the scroll boundary', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const received: string[] = []
    const editor: MayflyFocusable & { handleInput(data: string): void } = {
      focused: false,
      render: () => ['editor'],
      invalidate: () => {},
      handleInput: data => received.push(data),
    }
    runtime.addBottomChild(editor)
    runtime.addChild({
      render: () => Array.from({ length: 20 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.setFocus(editor)
    runtime.setContentScrollHandler(data => {
      const wheel = normalizeWheelInput(data)
      if (wheel === undefined) return false
      runtime.scrollContent(wheel === '\x1b[A' ? 'up' : 'down', 3)
      return true
    })
    runtime.requestRender(true)
    await waitForRender()

    terminal.sendInput('\x1b[<65;1;1M')
    await waitForRender()
    expect(received).toEqual([])

    await runtime.stop()
    terminal.dispose()
  })

  it('routes wheel reports by pointer position over a focused dock surface', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const wheels: Array<{ direction: 'up' | 'down', localX: number, localY: number }> = []
    const dock: MayflyFocusable & { handleWheel(direction: 'up' | 'down', localX: number, localY: number): boolean } = {
      focused: false,
      render: () => ['dock'],
      invalidate: () => {},
      handleWheel: (direction, localX, localY) => {
        wheels.push({ direction, localX, localY })
        return true
      },
    }
    runtime.addBottomChild(dock)
    runtime.addChild({
      render: () => Array.from({ length: 20 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.setFocus(dock)
    runtime.requestRender(true)
    await waitForRender()

    const before = (runtime.tui as TUI & { viewportTop?: number }).viewportTop ?? 0
    expect(before).toBeGreaterThan(0)
    terminal.sendInput('\x1b[<64;1;1M')
    await waitForRender()
    expect((runtime.tui as TUI & { viewportTop?: number }).viewportTop).toBe(before - 3)
    expect(wheels).toEqual([])

    terminal.sendInput('\x1b[<64;1;10M')
    await waitForRender()
    expect(wheels).toEqual([{ direction: 'up', localX: 0, localY: 0 }])
    expect((runtime.tui as TUI & { viewportTop?: number }).viewportTop).toBe(before - 3)

    // Horizontal wheel reports are dropped cleanly without scrolling.
    terminal.sendInput('\x1b[<66;1;10M')
    await waitForRender()
    expect(wheels).toEqual([{ direction: 'up', localX: 0, localY: 0 }])

    await runtime.stop()
    terminal.dispose()
  })

  it('leaves wheel input raw for a focused component outside the dock and surfaces', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const received: string[] = []
    const content: MayflyFocusable & { handleInput(data: string): void } = {
      focused: false,
      render: () => Array.from({ length: 20 }, (_, index) => `row-${index}`),
      invalidate: () => {},
      handleInput: data => received.push(data),
    }
    runtime.addChild(content)
    runtime.setFocus(content)
    runtime.requestRender(true)
    await waitForRender()

    const before = (runtime.tui as TUI & { viewportTop?: number }).viewportTop ?? 0
    expect(before).toBeGreaterThan(0)
    terminal.sendInput('\x1b[<64;1;1M')
    await waitForRender()
    expect((runtime.tui as TUI & { viewportTop?: number }).viewportTop).toBe(before - 3)
    expect(received).toEqual([])

    await runtime.stop()
    terminal.dispose()
  })

  it('keeps the dock fixed while wheel input scrolls the transcript by three rows', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addBottomChild(textComponent('dock-row'), 'bottom')
    runtime.addChild({
      render: () => Array.from({ length: 20 }, (_, index) => `row-${index}`),
      invalidate: () => {},
    })
    runtime.setContentScrollHandler(data => {
      const normalized = normalizeWheelInput(data)
      return normalized === '\x1b[A' && runtime.scrollContent('up', 3)
    })
    runtime.requestRender(true)
    await waitForRender()

    expect(runtime.tui.mode).toBe('fullscreen')
    expect(terminal.output).toContain('\x1b[?1049h')
    expect(terminal.output).toContain('\x1b[?1002h')
    const tail = await terminal.screen()
    expect(tail.at(-1)).toContain('dock-row')
    expect(tail[0]).toContain('row-11')

    const fullRedraws = runtime.tui.fullRedraws
    const outputAtScroll = terminal.output.length
    terminal.sendInput('\x1b[<64;1;1M')
    await waitForRender()
    const scrolled = await terminal.screen()
    expect(scrolled.at(-1)).toContain('dock-row')
    expect(scrolled[0]).toContain('row-8')
    expect(runtime.tui.fullRedraws).toBe(fullRedraws)
    expect(terminal.output.slice(outputAtScroll)).not.toContain('\x1b[2J')
    expect(runtime.contentTail()).toMatchObject({ away: true, unseen: 0 })

    runtime.followContent()
    await waitForRender()
    expect(runtime.contentTail()).toMatchObject({ away: false, unseen: 0 })
    await runtime.stop()
    expect(await terminal.bufferType()).toBe('normal')
    expect(terminal.output).toContain('\x1b[?1049l')
    terminal.dispose()
  })

  it('writes fewer row bytes for a follow-tail append with the output optimizer and keeps the grid', async () => {
    const run = async (outputOptimizer: boolean) => {
      const terminal = new AltScreenTerminal(40, 12)
      const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate', outputOptimizer })
      let rows = Array.from({ length: 30 }, (_, index) => `content-${String(index).padStart(2, '0')}`)
      runtime.addChild({ render: () => [...rows], invalidate: () => {} })
      runtime.addBottomChild(textComponent('editor-top'))
      runtime.addBottomChild(textComponent('editor-draft'))
      runtime.addBottomChild(textComponent('status-row'), 'bottom')
      runtime.requestRender(true)
      await waitForRender()
      const mark = terminal.written.length
      rows = [...rows, 'content-30']
      runtime.requestRender()
      await waitForRender()
      const output = terminal.written.slice(mark).join('')
      const countedRows = [...output.matchAll(/\x1b\[\d+;1H\x1b\[2K/g)].length
      const screen = await terminal.screen()
      await runtime.stop()
      terminal.dispose()
      return { countedRows, bytes: Buffer.byteLength(output), screen }
    }

    const naive = await run(false)
    const optimized = await run(true)
    expect(optimized.countedRows).toBeLessThan(naive.countedRows)
    expect(optimized.bytes).toBeLessThan(naive.bytes)
    // The optimized shift paints the same cells the naive row writes do.
    expect(optimized.screen).toEqual(naive.screen)
  })

  it('reuses the clamped content frame while child row arrays stay stable', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const overflows: FrameOverflowEntry[] = []
    const rows = ['x'.repeat(50)]
    const runtime = startMayflyTerminal(terminal, {
      overflow: { record: entry => overflows.push(entry) },
      screenMode: 'alternate',
    })
    runtime.addChild({ render: () => rows, invalidate: () => {} })
    runtime.requestRender(true)
    await waitForRender()
    const scanned = overflows.length
    expect(scanned).toBeGreaterThan(0)

    runtime.requestRender()
    await waitForRender()
    expect(overflows).toHaveLength(scanned)

    await runtime.stop()
    terminal.dispose()
  })

  it('measures only rows that changed and reports frame-relative indexes', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const overflows: FrameOverflowEntry[] = []
    let stable = ['stable', 'y'.repeat(50)]
    let volatileRenders = 0
    let volatileTail = 'z'.repeat(50)
    const runtime = startMayflyTerminal(terminal, {
      overflow: { record: entry => overflows.push(entry) },
      screenMode: 'alternate',
    })
    runtime.addChild({ render: () => stable, invalidate: () => {} })
    // A stateless child hands back a fresh array every frame.
    runtime.addChild({ render: () => { volatileRenders += 1; return ['fresh', volatileTail] }, invalidate: () => {} })
    const indexes = (): number[] => overflows.map(entry => entry.index)
    runtime.requestRender(true)
    await waitForRender()
    expect(volatileRenders).toBeGreaterThan(0)
    // Each over-wide row is measured once: frame row 1 (stable) and row 3 (fresh).
    expect(indexes().filter(index => index === 1)).toHaveLength(1)
    expect(indexes().filter(index => index === 3)).toHaveLength(1)
    expect(indexes().every(index => index === 1 || index === 3)).toBe(true)

    // A fresh array with unchanged rows reuses the previous clamp row by row.
    const framesBefore = volatileRenders
    runtime.requestRender()
    await waitForRender()
    expect(volatileRenders).toBeGreaterThan(framesBefore)
    expect(indexes().filter(index => index === 1)).toHaveLength(1)
    expect(indexes().filter(index => index === 3)).toHaveLength(1)
    expect(stripWriterWrappers(terminal.output)).toContain('y'.repeat(38))
    expect(stripWriterWrappers(terminal.output)).toContain('z'.repeat(38))

    // A changed row is measured again, at its frame-relative index.
    volatileTail = 'w'.repeat(50)
    runtime.requestRender()
    await waitForRender()
    expect(indexes().filter(index => index === 3)).toHaveLength(2)
    expect(stripWriterWrappers(terminal.output)).toContain('w'.repeat(38))

    // A replaced row array is the change signal: the stable child rescans its changed row.
    stable = ['stable', 'x'.repeat(45)]
    runtime.requestRender()
    await waitForRender()
    expect(indexes().filter(index => index === 1)).toHaveLength(2)
    expect(stripWriterWrappers(terminal.output)).toContain('x'.repeat(38))
    await runtime.stop()
    terminal.dispose()
  })

  it('clamps a virtual child row by row without reading an earlier frame', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const overflows: FrameOverflowEntry[] = []
    const runtime = startMayflyTerminal(terminal, { overflow: { record: entry => overflows.push(entry) }, screenMode: 'alternate' })
    // Every render hands back a fresh facade over a fresh source; each source counts the rows read from it.
    const frames: { reads: number }[] = []
    runtime.addChild({
      render: () => {
        const frame = { reads: 0 }
        frames.push(frame)
        return virtualRows({ length: 60, row: index => { frame.reads += 1; return index === 55 ? 'w'.repeat(50) : `row ${String(index)}` } })
      },
      invalidate: () => {},
    })
    runtime.requestRender(true)
    await waitForRender()
    for (let step = 0; step < 4; step += 1) {
      const before = frames.map(frame => frame.reads)
      // Scrolling up reads rows the earlier frames never produced; comparing against them would paint them now.
      expect(runtime.scrollContent('up', 3)).toBe(true)
      await waitForRender()
      expect(frames.slice(0, before.length).map(frame => frame.reads)).toEqual(before)
    }
    expect(overflows.length).toBeGreaterThan(0)
    expect(stripWriterWrappers(terminal.output)).toContain('w'.repeat(38))
    await runtime.stop()
    terminal.dispose()
  })

  it('keeps a stable transcript out of the per-frame clamp in the screen composition', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const { MayflyScreenService } = await import('../../src/core/screen.ts')
    const terminal = new AltScreenTerminal(40, 12)
    const overflows: FrameOverflowEntry[] = []
    const runtime = startMayflyTerminal(terminal, {
      overflow: { record: entry => overflows.push(entry) },
      screenMode: 'alternate',
    })
    const screen = new MayflyScreenService(new Context(), runtime)
    // The prelude re-composes every render, like the stateless banner used to.
    screen.mountContentSlot('transcript.prelude', { render: () => ['prelude'], invalidate: () => {} })
    const transcript = Array.from({ length: 60 }, (_, index) => `row ${String(index)}`)
    transcript[30] = 'w'.repeat(50)
    let transcriptRenders = 0
    screen.mountContentSlot('transcript.conversation', { render: () => { transcriptRenders += 1; return transcript }, invalidate: () => {} })
    runtime.requestRender(true)
    await waitForRender()
    expect(overflows).toHaveLength(1)
    expect(overflows[0]!.index).toBe(31)

    for (let step = 0; step < 4; step += 1) {
      expect(runtime.scrollContent('up', 3)).toBe(true)
      await waitForRender()
    }
    // Four scroll frames rendered the transcript again without rescanning it.
    expect(transcriptRenders).toBeGreaterThan(4)
    expect(overflows).toHaveLength(1)

    // A local echo joins the flow below the transcript; the transcript stays warm
    // and the echo is clamped once at its frame-relative row.
    const echo = ['echo', 'v'.repeat(50)]
    const local = screen.mountContentSlot('local.echo', { render: () => echo, invalidate: () => {} })
    await waitForRender()
    runtime.requestRender()
    await waitForRender()
    expect(overflows).toHaveLength(2)
    expect(overflows[1]!.index).toBe(62)
    local.dispose()
    await waitForRender()
    expect(overflows).toHaveLength(2)

    await runtime.stop()
    terminal.dispose()
  })

  it('routes wheel and legacy or enhanced navigation keys to a focused replacement panel', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const received: string[] = []
    const wheels: ('up' | 'down')[] = []
    const panel: MayflyFocusable & {
      handleInput(data: string): void
      handleWheel(direction: 'up' | 'down'): boolean
    } = {
      focused: false,
      render: () => ['panel'],
      invalidate: () => {},
      handleInput: data => received.push(data),
      handleWheel: direction => { wheels.push(direction); return true },
    }
    runtime.addBottomChild(panel)
    runtime.setFocus(panel)
    runtime.setContentScrollHandler(() => false)
    runtime.requestRender(true)
    await waitForRender()

    terminal.sendInput('\x1b[A')
    terminal.sendInput('\x1b[B')
    terminal.sendInput('\x1b[<65;1;10M')
    terminal.sendInput('\x1b[6~')
    terminal.sendInput('\x1b[57419;1:1u')
    terminal.sendInput('\x1b[57420;1:1u')
    terminal.sendInput('\x1b[57417;1:1u')
    terminal.sendInput('\x1b[57418;1:1u')
    terminal.sendInput('\x1b[57421;1:1u')
    terminal.sendInput('\x1b[57422;1:1u')
    terminal.sendInput('\x1b[57423;1:1u')
    terminal.sendInput('\x1b[57424;1:1u')
    terminal.sendInput('\x1b[57425;1:1u')
    terminal.sendInput('\x1b[57426;1:1u')

    expect(wheels).toEqual(['down'])
    expect(received).toEqual([
      '\x1b[A',
      '\x1b[B',
      '\x1b[6~',
      '\x1b[A',
      '\x1b[B',
      '\x1b[D',
      '\x1b[C',
      '\x1b[5~',
      '\x1b[6~',
      '\x1b[H',
      '\x1b[F',
      '\x1b[2~',
      '\x1b[3~',
    ])
    await runtime.stop()
  })

  it('copies a mouse drag selection through OSC 52 outside tmux', async () => {
    const savedTmux = process.env.TMUX
    delete process.env.TMUX
    const terminal = new AltScreenTerminal(40, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    try {
      runtime.addBottomChild(textComponent('dock-row'))
      runtime.addChild(textComponent('select this text'))
      runtime.requestRender(true)
      await waitForRender()

      terminal.sendInput('\x1b[<0;1;1M')
      terminal.sendInput('\x1b[<32;7;1M')
      terminal.sendInput('\x1b[<0;7;1m')
      await waitForRender()

      expect(terminal.output).toContain('\x1b]52;c;')
      expect(terminal.output).not.toContain('\x1bPtmux;')
      expect(terminal.output).toContain('Copied!')
    } finally {
      if (savedTmux === undefined) delete process.env.TMUX
      else process.env.TMUX = savedTmux
      await runtime.stop()
      terminal.dispose()
    }
  })

  it('reports a failed application-owned clipboard write without breaking selection', async () => {
    const savedTmux = process.env.TMUX
    delete process.env.TMUX
    class FailingClipboardTerminal extends AltScreenTerminal {
      override write(data: string): void {
        if (data.includes('\x1b]52;c;')) throw new Error('clipboard unavailable')
        super.write(data)
      }
    }
    const terminal = new FailingClipboardTerminal(40, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    try {
      runtime.addChild(textComponent('select this text'))
      runtime.requestRender(true)
      await waitForRender()

      terminal.sendInput('\x1b[<0;1;1M')
      terminal.sendInput('\x1b[<32;7;1M')
      terminal.sendInput('\x1b[<0;7;1m')
      await waitForRender()

      expect(terminal.output).toContain('Copy failed')
    } finally {
      if (savedTmux === undefined) delete process.env.TMUX
      else process.env.TMUX = savedTmux
      await runtime.stop()
      terminal.dispose()
    }
  })

  it('preserves the main screen during suspend and re-enters fullscreen afterwards', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    await runtime.suspend(async () => {
      expect(terminal.output.lastIndexOf('\x1b[?1049l')).toBeGreaterThan(terminal.output.lastIndexOf('\x1b[?1049h'))
    })
    expect(terminal.output.lastIndexOf('\x1b[?1049h')).toBeGreaterThan(terminal.output.lastIndexOf('\x1b[?1049l'))
    await runtime.stop()
  })

  it('clamps alternate-screen content through the injected overflow sink', async () => {
    const terminal = new FakeTerminal(20, 8)
    const entries: FrameOverflowEntry[] = []
    const runtime = startMayflyTerminal(terminal, {
      overflow: { record: entry => entries.push(entry) },
      screenMode: 'alternate',
    })
    runtime.addChild(textComponent('x'.repeat(30)))
    runtime.requestRender(true)
    await waitForRender()
    expect(entries).toEqual([{ index: 0, columns: 18, width: 30, line: 'x'.repeat(30) }])
    await runtime.stop()
  })
})

describe('suspend', () => {
  it('releases the renderer around fn and resumes with a full repaint', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild(textComponent('suspend-frame'))
    runtime.requestRender()
    await waitForRender()
    const startCountBefore = terminal.startCount
    const stopCountBefore = terminal.stopCount

    await expect(runtime.suspend(async () => 42)).resolves.toBe(42)
    expect(terminal.stopCount).toBe(stopCountBefore + 1)
    expect(terminal.startCount).toBe(startCountBefore + 1)
    // Mode 2031 notifications: disabled by the suspend stop, re-armed by the
    // resume — the re-arm must come after the disable.
    const output = terminal.output
    expect(output.lastIndexOf('\x1b[?2031h')).toBeGreaterThan(output.lastIndexOf('\x1b[?2031l'))
    // The forced repaint lands with the mounted content visible again.
    await waitForRender()
    expect(terminal.written.at(-1) ?? '').toContain('suspend-frame')
    await runtime.stop()
  })

  it('runs fn with the renderer already stopped', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    let stopCountInside = -1
    await runtime.suspend(async () => {
      stopCountInside = terminal.stopCount
      // No input handler is attached while suspended; simulated input is a
      // silent no-op, not an error.
      terminal.sendInput('x')
    })
    expect(stopCountInside).toBe(1)
    await runtime.stop()
  })

  it('propagates fn failures after resuming the renderer', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const startCountBefore = terminal.startCount
    await expect(runtime.suspend(async () => {
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(terminal.startCount).toBe(startCountBefore + 1)
    await runtime.stop()
  })

  it('rejects a second suspend while one is in flight', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    await runtime.suspend(async () => {
      await expect(runtime.suspend(async () => 1)).rejects.toThrow('already in flight')
    })
    await runtime.stop()
  })

  it('a stop during suspend tears down without draining or re-stopping the renderer', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const value = await runtime.suspend(async () => {
      await runtime.stop()
      // A child owns the tty: no drain, and the renderer's own suspend stop
      // is the only stop — no teardown-sequence replay.
      expect(terminal.drainCount).toBe(0)
      expect(terminal.stopCount).toBe(1)
      return 'settled'
    })
    // The settlement propagates unchanged and the resume skipped restart.
    expect(value).toBe('settled')
    expect(terminal.startCount).toBe(1)
    // A later stop stays idempotent.
    await runtime.stop()
    expect(terminal.drainCount).toBe(0)
    expect(terminal.stopCount).toBe(1)
  })

  it('a superseded runtime stopping mid-suspend leaves the successor alone', async () => {
    const first = startMayflyTerminal(new FakeTerminal())
    const secondTerminal = new FakeTerminal()
    await first.suspend(async () => {
      // A newer stack registers while the first is suspended (the mirror of
      // "keeps only the newest runtime active", raced against a suspend).
      startMayflyTerminal(secondTerminal)
      await first.stop()
      // The stop unregisters the superseded runtime only.
      expect(secondTerminal.stopCount).toBe(0)
    })
  })

  it('refuses to suspend a stopped runtime', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    await runtime.stop()
    await expect(runtime.suspend(async () => 1)).rejects.toThrow('stopped; suspend refused')
  })

  it('drains and stops normally after a resumed suspend', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    await runtime.suspend(async () => undefined)
    await runtime.stop()
    expect(terminal.drainCount).toBe(1)
    expect(terminal.stopCount).toBe(2)
  })
})

describe('overlay focus discipline', () => {
  it('keeps trusted default overlay width responsive while enforcing its hard maximum', async () => {
    const terminal = new FakeTerminal(40, 24)
    const runtime = startMayflyTerminal(terminal)
    const widths: number[] = []
    const overlay = { render: (width: number) => { widths.push(width); return ['overlay'] }, invalidate: () => {} }
    const handle = runtime.showOverlay(overlay, { width: '70%', minWidth: 150, maxWidth: 100 })

    widths.length = 0
    runtime.requestRender(true)
    await waitForRender()
    expect(widths.at(-1)).toBe(40)
    expect((runtime.tui as unknown as { overlayStack: { options?: { minWidth?: number } }[] }).overlayStack[0]!.options?.minWidth).toBe(40)
    terminal.resize(200, 24)
    widths.length = 0
    runtime.requestRender(true)
    await waitForRender()
    expect(widths.at(-1)).toBe(100)
    expect((runtime.tui as unknown as { overlayStack: { options?: { minWidth?: number } }[] }).overlayStack[0]!.options?.minWidth).toBe(100)
    handle.hide()

    const numericWidths: number[] = []
    const numeric = runtime.showOverlay({ render: width => { numericWidths.push(width); return ['numeric'] }, invalidate: () => {} }, { width: 60, maxWidth: 100 })
    runtime.requestRender(true)
    await waitForRender()
    expect(numericWidths.at(-1)).toBe(60)
    numeric.hide()

    const defaultWidths: number[] = []
    const defaulted = runtime.showOverlay({ render: width => { defaultWidths.push(width); return ['default'] }, invalidate: () => {} }, { maxWidth: 100 })
    runtime.requestRender(true)
    await waitForRender()
    expect(defaultWidths.at(-1)).toBe(80)
    defaulted.hide()

    const percentages: number[] = []
    const explicit = runtime.showOverlay({ render: width => { percentages.push(width); return ['explicit'] }, invalidate: () => {} }, { width: '50%' })
    runtime.requestRender(true)
    await waitForRender()
    expect(percentages.at(-1)).toBe(100)
    terminal.resize(80, 24)
    runtime.requestRender(true)
    await waitForRender()
    expect(percentages.at(-1)).toBe(40)
    explicit.hide()
    await runtime.stop()
  })

  it('reports capturing overlays across visible, hidden, and passive states', async () => {
    const runtime = startMayflyTerminal(new FakeTerminal())
    expect(runtime.hasCapturingOverlay()).toBe(false)

    const capturing = runtime.showOverlay(textComponent('capturing'))
    expect(runtime.hasCapturingOverlay()).toBe(true)
    capturing.setHidden(true)
    expect(runtime.hasCapturingOverlay()).toBe(false)
    capturing.hide()

    const passive = runtime.showOverlay(textComponent('passive'), { nonCapturing: true })
    expect(runtime.hasCapturingOverlay()).toBe(false)
    passive.hide()

    await runtime.stop()
  })

  it('focuses a shown overlay and restores the previous focus on hide', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const base = focusableComponent('base')
    runtime.addChild(base)
    runtime.setFocus(base)
    expect(base.focused).toBe(true)

    const overlay = focusableComponent('overlay')
    const handle = runtime.showOverlay(overlay, { width: 40, maxHeight: 10 })
    expect(overlay.focused).toBe(true)
    expect(base.focused).toBe(false)
    expect(handle.isFocused()).toBe(true)
    expect(handle.isHidden()).toBe(false)

    handle.hide()
    expect(overlay.focused).toBe(false)
    expect(base.focused).toBe(true)
    await runtime.stop()
  })

  it('supports temporary hide/show and focus/unfocus through the handle', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const overlay = focusableComponent('modal')
    const handle = runtime.showOverlay(overlay)

    handle.setHidden(true)
    expect(handle.isHidden()).toBe(true)
    expect(handle.isFocused()).toBe(false)

    handle.setHidden(false)
    expect(handle.isHidden()).toBe(false)
    expect(handle.isFocused()).toBe(true)

    handle.unfocus()
    expect(handle.isFocused()).toBe(false)

    handle.focus()
    expect(handle.isFocused()).toBe(true)

    handle.hide()
    await runtime.stop()
  })

  it('does not capture focus for a nonCapturing overlay', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const base = focusableComponent('editor')
    runtime.addChild(base)
    runtime.setFocus(base)

    const overlay = focusableComponent('hint')
    const handle = runtime.showOverlay(overlay, { nonCapturing: true, anchor: 'bottom-center', offsetY: -1 })
    expect(handle.isFocused()).toBe(false)
    expect(base.focused).toBe(true)
    handle.hide()
    await runtime.stop()
  })
})

describe('input listeners on the stable reference', () => {
  it('normalizes unmodified enhanced navigation press and repeat events', () => {
    const enhanced = [
      ['57419', '\x1b[A'],
      ['57420', '\x1b[B'],
      ['57417', '\x1b[D'],
      ['57418', '\x1b[C'],
      ['57421', '\x1b[5~'],
      ['57422', '\x1b[6~'],
      ['57423', '\x1b[H'],
      ['57424', '\x1b[F'],
      ['57425', '\x1b[2~'],
      ['57426', '\x1b[3~'],
    ] as const

    for (const [codepoint, normalized] of enhanced) {
      expect(normalizeKeyInput(`\x1b[${codepoint};1:1u`)).toBe(normalized)
      expect(normalizeKeyInput(`\x1b[${codepoint};1:2u`)).toBe(normalized)
    }
  })

  it('preserves enhanced navigation releases, modifiers, and unrelated input', () => {
    expect(normalizeKeyInput('\x1b[57419;1:3u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[57419;2:1u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[57417;5:1u')).toBeUndefined()
    expect(normalizeKeyInput('text')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[57376;1:1u')).toBeUndefined()
  })

  it('gives every raw-key path one Backspace, Esc, and Ctrl+C, however the terminal encodes them', () => {
    for (const backspace of ['\x7f', '\x1b[127u', '\x1b[127;1u', '\x1b[127;1:1u', '\x1b[127;1:2u', '\x1b[27;1;127~', '\x1b[127;2u']) {
      expect(normalizeKeyInput(backspace)).toBe('\x7f')
    }
    for (const escape of ['\x1b', '\x1b[27u', '\x1b[27;1u', '\x1b[27;1:1u']) expect(normalizeKeyInput(escape)).toBe('\x1b')
    for (const interrupt of ['\x03', '\x1b[99;5u', '\x1b[99;5:1u']) expect(normalizeKeyInput(interrupt)).toBe('\x03')
    // A release is not a press, and a word-delete chord keeps its modifier.
    expect(normalizeKeyInput('\x1b[127;1:3u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[27;1:3u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[127;3u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[127;5u')).toBeUndefined()
  })

  it('decodes encoded printable keys to their characters, and nothing else', () => {
    expect(normalizeKeyInput('\x1b[97u')).toBe('a')
    expect(normalizeKeyInput('\x1b[97;1:2u')).toBe('a')
    expect(normalizeKeyInput('\x1b[97:65;2u')).toBe('A')
    expect(normalizeKeyInput('\x1b[32u')).toBe(' ')
    expect(normalizeKeyInput('\x1b[49u')).toBe('1')
    expect(normalizeKeyInput('\x1b[27;1;97~')).toBe('a')
    expect(normalizeKeyInput('\x1b[20013u')).toBe('中')
    expect(normalizeKeyInput('\x1b[97;1:3u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[97;5u')).toBeUndefined()
    expect(normalizeKeyInput('\x1b[97;3u')).toBeUndefined()
    expect(normalizeKeyInput('a')).toBeUndefined()
  })

  it('normalizes SGR and legacy wheel reports at the core input boundary', () => {
    expect(normalizeWheelInput('\x1b[<64;10;4M')).toBe('\x1b[A')
    expect(normalizeWheelInput('\x1b[<65;10;4M')).toBe('\x1b[B')
    expect(normalizeWheelInput(`\x1b[M${String.fromCharCode(96)}${String.fromCharCode(33)}${String.fromCharCode(33)}`)).toBe('\x1b[A')
    expect(normalizeWheelInput('\x1b[<0;10;4M')).toBeUndefined()
    expect(normalizeWheelInput('\x1b[<66;10;4M')).toBeUndefined()
  })

  it('decodes wheel report positions at the core input boundary', () => {
    expect(wheelReport('\x1b[<64;10;4M')).toEqual({ button: 64, x: 10, y: 4 })
    expect(wheelReport(`\x1b[M${String.fromCharCode(96)}${String.fromCharCode(33)}${String.fromCharCode(33)}`)).toEqual({ button: 64, x: 1, y: 1 })
    expect(wheelReport('\x1b[<66;10;4M')).toEqual({ button: 66, x: 10, y: 4 })
    expect(wheelReport('\x1b[Z')).toBeUndefined()
  })

  it('routes normalized wheel input to the focused component', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const received: string[] = []
    const focused: MayflyFocusable & { handleInput(data: string): void } = {
      focused: false,
      render: () => ['editor'],
      invalidate: () => {},
      handleInput: data => received.push(data),
    }
    runtime.addChild(focused)
    runtime.setFocus(focused)

    terminal.sendInput('\x1b[<65;1;1M')
    expect(received).toEqual(['\x1b[B'])
    await runtime.stop()
  })

  it('routes wheel input pointer-first to a hovered surface pane', async () => {
    const terminal = new FakeTerminal(80, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const wheels: ('up' | 'down')[] = []
    const pane: MayflyFocusable & { handleWheel(direction: 'up' | 'down'): boolean } = {
      focused: false,
      render: () => ['pane'],
      invalidate: () => {},
      handleWheel: direction => { wheels.push(direction); return true },
    }
    runtime.surfaces.register({ id: 'focused-pane', placement: 'right', component: pane })
    runtime.addChild({ render: () => Array.from({ length: 20 }, (_, i) => `row-${i}`), invalidate: () => {} })
    runtime.addBottomChild(textComponent('dock'))
    runtime.requestRender(true)
    await waitForRender()

    // Wheel over the right lane routes to the pane even without focusing it.
    terminal.sendInput('\x1b[<64;70;2M')
    expect(wheels).toEqual(['up'])
    // Wheel over the left content area scrolls the primary transcript instead.
    const before = (runtime.tui as TUI & { viewportTop?: number }).viewportTop ?? 0
    terminal.sendInput('\x1b[<64;2;2M')
    expect(wheels).toEqual(['up'])
    expect((runtime.tui as TUI & { viewportTop?: number }).viewportTop).toBe(before - 3)
    await runtime.stop()
  })

  it('runs listeners before focus routing and honors consume/dispose', async () => {
    const terminal = new FakeTerminal()
    const runtime = startMayflyTerminal(terminal)
    const received: string[] = []
    const focused: MayflyFocusable & { handleInput(data: string): void } = {
      focused: false,
      render: () => ['editor'],
      invalidate: () => {},
      handleInput: (data) => received.push(data),
    }
    runtime.addChild(focused)
    runtime.setFocus(focused)

    let consume = true
    const remove = runtime.tui.addInputListener(data => (data === '\x0f' && consume ? { consume: true } : undefined))

    // A consumed sequence never reaches the focused component.
    terminal.sendInput('\x0f')
    expect(received).toEqual([])

    // A pass-through result (undefined) delegates to focus routing.
    terminal.sendInput('a')
    expect(received).toEqual(['a'])

    // The returned disposer detaches the listener.
    consume = false
    remove()
    terminal.sendInput('\x0f')
    expect(received).toEqual(['a', '\x0f'])
    await runtime.stop()
  })
})

describe('measuredLaneRows', () => {
  it('fits the header then the bottom lane into the terminal budget', () => {
    expect(measuredLaneRows(24, 2, 3)).toBe(5)
    expect(measuredLaneRows(10, 4, 4)).toBe(8)
    // The header wins the budget; the bottom lane takes only what remains.
    expect(measuredLaneRows(24, 2, 100)).toBe(23)
    expect(measuredLaneRows(24, 30, 3)).toBe(23)
    // Flooring and a zero/negative budget stay safe.
    expect(measuredLaneRows(10.9, 1.2, 2.7)).toBe(3)
    expect(measuredLaneRows(0, 2, 3)).toBe(0)
    expect(measuredLaneRows(24, -1, -1)).toBe(0)
  })
})

describe('content scroll reach and lifecycle edges', () => {
  it('jumps to the top with Home, between semantic prompts with ctrl+shift+arrows, and back to the end with End', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addBottomChild(textComponent('dock-row'), 'bottom')
    runtime.addChild({
      render: () => Array.from({ length: 30 }, (_, index) => index === 4 || index === 20 ? `\x1b]133;A\x07prompt-${String(index)}` : `row-${String(index)}`),
      invalidate: () => {},
    })
    runtime.requestRender(true)
    await waitForRender()
    expect(runtime.dockRows()).toBe(1)
    expect((await terminal.screen())[0]).toContain('row-')

    terminal.sendInput('\x1b[1~')
    await waitForRender()
    expect((await terminal.screen())[0]).toContain('row-0')

    terminal.sendInput('\x1b[1;6B')
    await waitForRender()
    expect((await terminal.screen())[0]).toContain('prompt-4')

    terminal.sendInput('\x1b[1;6B')
    await waitForRender()
    expect((await terminal.screen())[0]).toContain('prompt-20')

    terminal.sendInput('\x1b[4~')
    await waitForRender()
    expect((await terminal.screen()).at(-2)).toContain('row-29')
    await runtime.stop()
    terminal.dispose()
  })

  it('does not scroll the main-screen content past either end, and reports the move only when it moved', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild({ render: () => Array.from({ length: 30 }, (_, index) => `line-${String(index)}`), invalidate: () => {} })
    runtime.requestRender(true)
    await waitForRender()
    expect(runtime.scrollContent('down', 2)).toBe(false)
    expect(runtime.scrollContent('up', 2)).toBe(true)
    expect(runtime.scrollContent('down', 2)).toBe(true)
    await runtime.stop()
  })

  it('reports no scroll when the content fits the screen', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal)
    runtime.addChild(textComponent('short'))
    runtime.requestRender(true)
    await waitForRender()
    expect(runtime.scrollContent('up')).toBe(false)
    expect(runtime.scrollContent('down')).toBe(false)
    await runtime.stop()
  })

  it('removes only its own content scroll handler when a newer one has replaced it', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal)
    const first = vi.fn(() => false)
    const second = vi.fn(() => true)
    const releaseFirst = runtime.setContentScrollHandler(first)
    runtime.setContentScrollHandler(second)
    releaseFirst()
    runtime.addChild(textComponent('content'))
    runtime.requestRender(true)
    await waitForRender()
    terminal.sendInput('\x1b[A')
    await waitForRender()
    expect(second).toHaveBeenCalledWith('\x1b[A')
    expect(first).not.toHaveBeenCalled()
    await runtime.stop()
  })

  it('refuses a suspend that a stop overtakes while the stop sequences flush, and leaves the terminal down', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal)
    const child = vi.fn(async () => 1)
    const suspended = runtime.suspend(child)
    const stopping = runtime.stop()
    await expect(suspended).rejects.toThrow('mayfly terminal stopped while suspending')
    expect(child).not.toHaveBeenCalled()
    await stopping
  })
})

describe('content tail beside side lanes', () => {
  it('keeps a one-column content viewport usable without a scrollbar source', async () => {
    const terminal = new AltScreenTerminal(1, 8)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    try {
      runtime.addChild(textComponent('x'))
      runtime.requestRender(true)
      await waitForRender()
      expect(runtime.contentTail()).toMatchObject({ width: 1, away: false })
      expect((await terminal.screen()).join('')).toContain('x')
    } finally {
      await runtime.stop()
      terminal.dispose()
    }
  })

  it('places the tail between the left and right lanes and reports the width the content keeps', async () => {
    const terminal = new AltScreenTerminal(120, 12)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    runtime.addChild({ render: () => Array.from({ length: 40 }, (_, index) => `body-${String(index)}`), invalidate: () => {} })
    runtime.addBottomChild(textComponent('editor'))
    runtime.surfaces.register({ id: 'left', title: 'Left', placement: 'left', priority: 100, component: textComponent('left') })
    runtime.surfaces.register({ id: 'right', title: 'Right', placement: 'right', priority: 10, component: textComponent('right') })
    runtime.requestRender(true)
    await waitForRender()
    const tail = runtime.contentTail()
    expect(tail).toBeDefined()
    // The content begins right of the left lane and stops short of the right one: both keep a gutter column.
    expect(tail!.col).toBeGreaterThan(0)
    expect(tail!.col + tail!.width).toBeLessThan(120)
    expect(tail!.width).toBeGreaterThan(0)
    runtime.scrollContentTo(3.9)
    await waitForRender()
    expect(runtime.contentTail()).toMatchObject({ top: 3, away: true })
    runtime.scrollContentTo(-4)
    await waitForRender()
    expect(runtime.contentTail()).toMatchObject({ top: 0, away: true })
    runtime.scrollContentTo(1_000)
    await waitForRender()
    expect(runtime.contentTail()).toMatchObject({ away: false })
    await runtime.stop()
    terminal.dispose()
  })
})

describe('reader position under a shrinking content tail', () => {
  it('keeps a reader who scrolled away at the same row when the content shrinks under them and grows back', async () => {
    const terminal = new AltScreenTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    let length = 40
    runtime.addChild({ render: () => Array.from({ length }, (_, index) => `item-${String(index)}`), invalidate: () => {} })
    runtime.requestRender(true)
    await waitForRender()
    runtime.scrollContent('up', 5)
    await waitForRender()
    const reading = (await terminal.screen())[0]
    expect(reading).toMatch(/item-\d+/u)

    // A stream that rewrites its rows shrinks the content for a frame: the view clamps to the end, and the reader's place is held.
    length = 12
    runtime.requestRender(true)
    await waitForRender()
    length = 40
    runtime.requestRender(true)
    await waitForRender()
    expect((await terminal.screen())[0]).toBe(reading)
    expect(runtime.contentTail()).toMatchObject({ away: true })
    await runtime.stop()
    terminal.dispose()
  })

  it('stops routing wheel input to a content handler once its release runs', async () => {
    const terminal = new FakeTerminal(40, 10)
    const runtime = startMayflyTerminal(terminal)
    const handler = vi.fn(() => true)
    const release = runtime.setContentScrollHandler(handler)
    release()
    runtime.addChild(textComponent('content'))
    runtime.requestRender(true)
    await waitForRender()
    terminal.sendInput('\x1b[A')
    await waitForRender()
    expect(handler).not.toHaveBeenCalled()
    await runtime.stop()
  })
})

describe('mayfly terminal main-screen delegation edges', () => {
  it('has no content tail, follows nothing, and counts dock rows from the mounted children', async () => {
    const terminal = new FakeTerminal(40, 12)
    const runtime = startMayflyTerminal(terminal)
    try {
      expect(runtime.contentTail()).toBeUndefined()
      expect(() => runtime.scrollContentTo(10)).not.toThrow()
      expect(() => runtime.followContent()).not.toThrow()
      expect(runtime.dockRows()).toBe(0)
      runtime.addDockChild(textComponent('dock-row'))
      await waitForRender()
      expect(runtime.dockRows()).toBe(1)
    } finally {
      await runtime.stop()
    }
  })
})
