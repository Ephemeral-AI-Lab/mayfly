/**
 * Core pointer/wheel router, mode switching, hybrid press/drag discrimination,
 * overlay backdrop & z-order rules, views/lanes/footer/slot integration, and OverlayArm.
 * @module @ephemeral-ai/mayfly/tests/core/pointer-router
 */

import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ui } from '../../../ui/src/index.ts'
import { apply as uiProviderApply } from '../../../ui/src/provider.ts'
import { MayflyComponentsService } from '../../src/core/components.ts'
import { MayflyKeymapService } from '../../src/core/keymap.ts'
import {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  type MayflyPointerEvent,
  type MayflyPointerHit,
  type MayflyPointerTarget,
} from '../../src/core/mouse.ts'
import { OverlayArm } from '../../src/core/overlay-arm.ts'
import {
  DOUBLE_CLICK_MS,
  MOUSE_MODE_SEQUENCES,
  POINTER_WHEEL_LINES,
  PointerRouter,
  WINDOW_ACTIVATION_MS,
  type PointerLayoutSnapshot,
  type PointerOverlayComponent,
  type PointerOverlayEntry,
} from '../../src/core/pointer-router.ts'
import { MayflyScreenService } from '../../src/core/screen.ts'
import { hitSurfaceTab, hitSurfaceTabSpan, layoutSurfaceTabs } from '../../src/core/surface-manager.ts'
import { mountMayflySurfaceRenderer } from '../../src/core/surface-renderer.ts'
import { applyHoverBg, applyHoverHighlight, startMayflyTerminal } from '../../src/core/terminal.ts'
import { apply as themeDarkApply } from '../../src/core/theme-dark.ts'
import type { MayflyComponent, MayflyFocusable, MayflyFocusIdentity } from '../../src/core/types.ts'
import { AdmissionRow } from '../../src/core/ui-admission.ts'
import { truncateToWidth, visibleWidth } from '../../src/core/width.ts'
import { apply as frontendApply } from '../../src/frontend/index.ts'
import { plainColors } from '../helpers.ts'
import { FakeTerminal, waitForRender } from './fake-terminal.ts'

const colors = plainColors()
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const sgr = (code: number, x: number, y: number, release = false): string =>
  `\x1b[<${String(code)};${String(x + 1)};${String(y + 1)}${release ? 'm' : 'M'}`

function createRouterHarness(options: {
  alternate?: boolean
  initialMode?: 'on' | 'scroll' | 'off'
  env?: Readonly<Record<string, string | undefined>>
  overlays?: () => readonly PointerOverlayEntry[]
  layout?: () => PointerLayoutSnapshot | undefined
} = {}) {
  let clock = 1_000
  const writes: string[] = []
  const forwarded: string[] = []
  const scrolls: Array<{ direction: 'up' | 'down', amount: number }> = []
  let renders = 0
  const router = new PointerRouter({
    alternate: options.alternate ?? true,
    initialMode: options.initialMode,
    env: options.env ?? {},
    writeTerminal: seq => { writes.push(seq) },
    forwardToViewport: data => { forwarded.push(data); return { consume: true } },
    scrollContent: (direction, amount) => { scrolls.push({ direction, amount }); return true },
    requestRender: () => { renders += 1 },
    getOverlays: options.overlays ?? (() => []),
    getLayout: options.layout ?? (() => undefined),
    now: () => clock,
  })
  return {
    router,
    writes,
    forwarded,
    scrolls,
    get renders() { return renders },
    advance: (ms: number) => { clock += ms },
  }
}

function makeTarget(
  hit: MayflyPointerHit | ((x: number, y: number) => MayflyPointerHit),
  handlers: {
    onPointer?: (event: MayflyPointerEvent) => boolean
    onWheel?: (direction: 'up' | 'down', x: number, y: number) => boolean
    swallows?: () => boolean
    onBackdropClose?: () => boolean
    capturing?: boolean
    dismissible?: boolean
    contentScroll?: boolean
  } = {},
): PointerOverlayComponent {
  return {
    capturing: handlers.capturing,
    dismissible: handlers.dismissible,
    contentScroll: handlers.contentScroll,
    render: () => ['row'],
    invalidate: () => {},
    hitKind: (x, y) => typeof hit === 'function' ? hit(x, y) : hit,
    ...(handlers.onPointer === undefined ? {} : { handlePointer: handlers.onPointer }),
    ...(handlers.onWheel === undefined ? {} : { handleWheel: handlers.onWheel }),
    ...(handlers.swallows === undefined ? {} : { swallowsPointer: handlers.swallows }),
    ...(handlers.onBackdropClose === undefined ? {} : { requestBackdropClose: handlers.onBackdropClose }),
  }
}

describe('PointerRouter modes, focus activation, and malformed sequence containment', () => {
  it('switches mouse modes live, emits exact escape sequences on alt-screen, and stays silent on main-screen', () => {
    const h = createRouterHarness({ env: { MAYFLY_MOUSE: 'scroll' } })
    expect(h.router.mouseMode).toBe('scroll')
    h.router.applyTerminalMode()
    expect(h.writes).toEqual([MOUSE_MODE_SEQUENCES.scroll])

    // Same-mode switch emits nothing.
    h.router.setMouseMode('scroll')
    expect(h.writes).toHaveLength(1)

    h.router.setMouseMode('off')
    expect(h.writes.at(-1)).toBe(MOUSE_MODE_SEQUENCES.off)
    // In 'off' mode, clicks and wheels are cleanly dropped.
    expect(h.router.handleInput(sgr(0, 2, 2))).toEqual({ consume: true })
    expect(h.router.handleInput(sgr(64, 2, 2))).toEqual({ consume: true })
    expect(h.forwarded).toEqual([])
    expect(h.scrolls).toEqual([])

    h.router.setMouseMode('scroll')
    expect(h.writes.at(-1)).toBe(MOUSE_MODE_SEQUENCES.scroll)
    // In 'scroll' mode, vertical wheel scrolls while clicks and horizontal wheel are dropped.
    expect(h.router.handleInput(sgr(64, 2, 2))).toEqual({ consume: true })
    expect(h.scrolls).toEqual([{ direction: 'up', amount: POINTER_WHEEL_LINES }])
    expect(h.router.handleInput(sgr(66, 2, 2))).toEqual({ consume: true })
    expect(h.router.handleInput(sgr(0, 2, 2))).toEqual({ consume: true })
    expect(h.forwarded).toEqual([])

    h.router.setMouseMode('on')
    expect(h.writes.at(-1)).toBe(MOUSE_MODE_SEQUENCES.on)

    // Main screen never writes mouse tracking sequences and normalizes vertical wheel to direction keys.
    const main = createRouterHarness({ alternate: false })
    main.router.applyTerminalMode()
    main.router.setMouseMode('scroll')
    expect(main.writes).toEqual([])
    expect(main.router.handleInput(sgr(64, 1, 1))).toEqual({ data: '\x1b[A' })
    expect(main.router.handleInput(sgr(65, 1, 1))).toEqual({ data: '\x1b[B' })
    expect(main.router.handleInput(sgr(66, 1, 1))).toEqual({ consume: true })
    expect(main.router.handleInput(sgr(0, 1, 1))).toEqual({ consume: true })
    main.router.setMouseMode('off')
    expect(main.router.handleInput(sgr(64, 1, 1))).toEqual({ consume: true })
  })

  it('swallows malformed SGR sequences, passes regular keys through, and handles Focus-In/Out and Shift bypass', () => {
    const clicks: MayflyPointerEvent[] = []
    const chrome = makeTarget({ kind: 'chrome', targetKey: 'btn' }, { onPointer: e => { clicks.push(e); return true } })
    const h = createRouterHarness({
      layout: () => ({
        lanes: [{ id: 'bottom', rect: { x: 0, y: 0, width: 20, height: 2 }, target: chrome }],
      }),
    })

    // Malformed SGR sequences are consumed so they never reach text inputs.
    expect(h.router.handleInput('[<0;5;5M')).toEqual({ consume: true })
    expect(h.router.handleInput('\x1b[<0;12')).toEqual({ consume: true })
    expect(h.router.handleInput('a')).toBeUndefined()

    // Focus-In flags clicks within WINDOW_ACTIVATION_MS as window activation and forwards CSI I.
    expect(h.router.handleInput(FOCUS_IN_SEQUENCE)).toEqual({ consume: true })
    expect(h.forwarded).toEqual([FOCUS_IN_SEQUENCE])
    h.router.handleInput(sgr(0, 2, 0))
    h.router.handleInput(sgr(0, 2, 0, true))
    expect(clicks).toHaveLength(1)
    expect(clicks[0]!.isWindowActivation).toBe(true)

    // After WINDOW_ACTIVATION_MS passes, clicks are normal.
    h.advance(WINDOW_ACTIVATION_MS + 10)
    h.router.handleInput(sgr(0, 2, 0))
    h.router.handleInput(sgr(0, 2, 0, true))
    expect(clicks).toHaveLength(2)
    expect(clicks[1]!.isWindowActivation).toBe(false)

    // Focus-Out cancels an in-flight press and forwards CSI O.
    h.router.handleInput(sgr(0, 2, 0))
    expect(h.router.handleInput(FOCUS_OUT_SEQUENCE)).toEqual({ consume: true })
    expect(h.forwarded.at(-1)).toBe(FOCUS_OUT_SEQUENCE)
    h.router.handleInput(sgr(0, 2, 0, true))
    expect(clicks).toHaveLength(2)

    // Shift-held mouse events bypass Mayfly hit targets straight to viewportInput.
    h.forwarded.length = 0
    expect(h.router.handleInput(sgr(4, 2, 0))).toEqual({ consume: true })
    expect(h.forwarded).toEqual([sgr(4, 2, 0)])

    // Move over a chrome target is consumed (not forwarded), move over passthrough forwards to viewportInput,
    // and right/middle button events forward to viewportInput.
    h.forwarded.length = 0
    h.router.handleInput(sgr(35, 3, 1))
    h.router.handleInput(sgr(35, 25, 1))
    h.router.handleInput(sgr(2, 3, 1))
    h.router.handleInput(sgr(34, 4, 1))
    h.router.handleInput(sgr(2, 4, 1, true))
    expect(h.forwarded).toEqual([sgr(35, 25, 1), sgr(2, 3, 1), sgr(34, 4, 1), sgr(2, 4, 1, true)])
  })
})

describe('PointerRouter hybrid press/drag discriminator', () => {
  it('handles chrome clicks, double-click timing/slop, targetKey mismatch cancel, and swallowsPointer', () => {
    const events: MayflyPointerEvent[] = []
    let swallowed = false
    const target = makeTarget(
      x => x < 5 ? { kind: 'chrome', targetKey: 'left' } : x < 10 ? { kind: 'chrome', targetKey: 'right' } : { kind: 'chrome' },
      { onPointer: e => { events.push(e); return true }, swallows: () => swallowed },
    )
    const h = createRouterHarness({
      layout: () => ({
        lanes: [{ id: 'header', rect: { x: 0, y: 0, width: 20, height: 1 }, target }],
      }),
    })

    // Stationary click on 'left'; drag during chrome press is swallowed and never hits viewportInput.
    h.router.handleInput(sgr(0, 1, 0))
    h.router.handleInput(sgr(32, 2, 0))
    h.router.handleInput(sgr(0, 2, 0, true))
    expect(h.forwarded).toEqual([])
    expect(events.map(e => e.kind)).toEqual(['click'])

    // Second click within DOUBLE_CLICK_MS and +-1 col dispatches 'double-click'.
    h.advance(DOUBLE_CLICK_MS - 50)
    h.router.handleInput(sgr(0, 3, 0))
    h.router.handleInput(sgr(0, 3, 0, true))
    expect(events.map(e => e.kind)).toEqual(['click', 'double-click'])

    // Third click resets to single 'click'.
    h.advance(50)
    h.router.handleInput(sgr(0, 3, 0))
    h.router.handleInput(sgr(0, 3, 0, true))
    expect(events.map(e => e.kind)).toEqual(['click', 'double-click', 'click'])

    // Press on 'left' then release on 'right' cancels cleanly.
    h.router.handleInput(sgr(0, 1, 0))
    h.router.handleInput(sgr(0, 7, 0, true))
    expect(events).toHaveLength(3)

    // Control without fine targetKey validates via target rect bounds.
    h.router.handleInput(sgr(0, 12, 0))
    h.router.handleInput(sgr(0, 14, 0, true))
    expect(events).toHaveLength(4)

    // swallowsPointer() blocks click delivery on release.
    swallowed = true
    const dockTarget = makeTarget({ kind: 'chrome', targetKey: 'btn' }, { onPointer: e => { events.push(e); return true }, swallows: () => swallowed })
    const h2 = createRouterHarness({
      layout: () => ({
        dock: { rect: { x: 0, y: 5, width: 20, height: 1 }, lineOffset: 0, children: [{ component: dockTarget, start: 0, height: 1 }] },
        lanes: [],
      }),
    })
    h2.router.handleInput(sgr(0, 2, 5))
    h2.router.handleInput(sgr(0, 2, 5, true))
    expect(events).toHaveLength(4)
  })

  it('buffers selectable press: stationary click dispatches pointer, drag replays press to viewportInput', () => {
    const clicks: MayflyPointerEvent[] = []
    const editor = makeTarget({ kind: 'selectable', targetKey: 'editor' }, { onPointer: e => { clicks.push(e); return true } })
    const h = createRouterHarness({
      layout: () => ({
        lanes: [],
        dock: { rect: { x: 0, y: 10, width: 40, height: 2 }, lineOffset: 0, children: [{ component: editor, start: 0, height: 2 }] },
      }),
    })

    // Stationary release on selectable cell triggers click without touching viewportInput.
    h.router.handleInput(sgr(0, 5, 10))
    expect(h.forwarded).toEqual([])
    h.router.handleInput(sgr(0, 5, 10, true))
    expect(h.forwarded).toEqual([])
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({ kind: 'click', localX: 5, localY: 0 })

    // Drag to a different cell replays original press + forwards drag + release to viewportInput!
    const pressRaw = sgr(0, 5, 10)
    const drag1Raw = sgr(32, 8, 10)
    const drag2Raw = sgr(32, 12, 10)
    const releaseRaw = sgr(0, 12, 10, true)
    h.router.handleInput(pressRaw)
    expect(h.forwarded).toEqual([])
    h.router.handleInput(drag1Raw)
    expect(h.forwarded).toEqual([pressRaw, drag1Raw])
    h.router.handleInput(drag2Raw)
    h.router.handleInput(releaseRaw)
    expect(h.forwarded).toEqual([pressRaw, drag1Raw, drag2Raw, releaseRaw])
    expect(clicks).toHaveLength(1)

    // Release at a different cell without intervening drag cancels click cleanly.
    h.forwarded.length = 0
    h.router.handleInput(sgr(0, 5, 10))
    h.router.handleInput(sgr(0, 9, 10, true))
    expect(clicks).toHaveLength(1)
    expect(h.forwarded).toEqual([])

    // Stray drag/release with no pending press forwards cleanly.
    h.router.handleInput(sgr(32, 1, 1))
    h.router.handleInput(sgr(0, 1, 1, true))
    expect(h.forwarded).toEqual([sgr(32, 1, 1), sgr(0, 1, 1, true)])
  })

  it('passes scrollbar columns and none hits straight through to viewportInput', () => {
    const contentChild = makeTarget(x => x < 10 ? { kind: 'chrome', targetKey: 'toggle' } : { kind: 'none' }, {
      onPointer: () => true,
    })
    const h = createRouterHarness({
      layout: () => ({
        lanes: [],
        content: {
          rect: { x: 0, y: 0, width: 40, height: 10 },
          scrollTop: 5,
          barColumns: 2,
          contentWidth: 38,
          children: [{ component: contentChild, start: 0, height: 20 }],
        },
      }),
    })

    // Columns 38 and 39 are the rightmost 2 scrollbar columns -> passthrough to viewportInput.
    h.router.handleInput(sgr(0, 39, 3))
    h.router.handleInput(sgr(32, 39, 6))
    h.router.handleInput(sgr(0, 39, 6, true))
    expect(h.forwarded).toEqual([sgr(0, 39, 3), sgr(32, 39, 6), sgr(0, 39, 6, true)])

    // Expanded prose ('none') at x=20 passes straight through for drag-select / word-select.
    h.forwarded.length = 0
    h.router.handleInput(sgr(0, 20, 2))
    h.router.handleInput(sgr(0, 20, 2, true))
    expect(h.forwarded).toEqual([sgr(0, 20, 2), sgr(0, 20, 2, true)])

    // Clickable disclosure ('chrome') at x=4 dispatches at scrolled content row (scrollTop 5 + y 2 = 7).
    const pointerSpy = vi.spyOn(contentChild, 'handlePointer')
    h.router.handleInput(sgr(0, 4, 2))
    h.router.handleInput(sgr(0, 4, 2, true))
    expect(pointerSpy).toHaveBeenCalledWith(expect.objectContaining({ localX: 4, localY: 7 }), 38, 20)
  })
})

describe('PointerRouter overlays, backdrop dismissal, and pointer-first wheel routing', () => {
  it('hits topmost overlay, dismisses non-capturing popups on outside press, and respects backdrop/contentScroll rules', () => {
    const clicks: string[] = []
    let dismissedPopup = false
    let dismissedModal = false
    let modalArmed = false

    const popup = makeTarget({ kind: 'chrome', targetKey: 'popup:item' }, {
      capturing: false,
      onPointer: () => { clicks.push('popup'); return true },
      onBackdropClose: () => { dismissedPopup = true; return true },
      onWheel: dir => { clicks.push(`popup-wheel:${dir}`); return true },
    })
    const modal = makeTarget({ kind: 'chrome', targetKey: 'modal:btn' }, {
      capturing: true,
      dismissible: true,
      swallows: () => modalArmed,
      onPointer: () => { clicks.push('modal'); return true },
      onBackdropClose: () => { dismissedModal = true; return true },
      onWheel: dir => { clicks.push(`modal-wheel:${dir}`); return true },
    })
    const bgTarget = makeTarget({ kind: 'chrome', targetKey: 'bg' }, {
      onPointer: () => { clicks.push('bg'); return true },
    })

    let overlays: PointerOverlayEntry[] = [
      { component: popup, rect: { x: 2, y: 2, width: 10, height: 3 }, capturing: false },
    ]
    let editorOverlay: PointerLayoutSnapshot['editorOverlay']
    const h = createRouterHarness({
      overlays: () => overlays,
      layout: () => ({
        lanes: [{ id: 'bottom', rect: { x: 0, y: 15, width: 40, height: 2 }, target: bgTarget }],
        content: { rect: { x: 0, y: 0, width: 40, height: 15 }, scrollTop: 0, barColumns: 2, contentWidth: 38, children: [] },
        ...(editorOverlay === undefined ? {} : { editorOverlay }),
      }),
    })

    // Wheel inside non-capturing popup routes to popup.
    h.router.handleInput(sgr(65, 3, 3))
    expect(clicks).toEqual(['popup-wheel:down'])

    // Clicking outside non-capturing popup dismisses it on press AND delivers click to background target!
    h.router.handleInput(sgr(0, 5, 15))
    expect(dismissedPopup).toBe(true)
    h.router.handleInput(sgr(0, 5, 15, true))
    expect(clicks).toEqual(['popup-wheel:down', 'bg'])

    // Armed capturing overlay swallows clicks inside and on backdrop.
    overlays = [{ component: modal, rect: { x: 10, y: 4, width: 20, height: 6 }, capturing: true }]
    modalArmed = true
    h.router.handleInput(sgr(0, 12, 5))
    h.router.handleInput(sgr(0, 12, 5, true))
    h.router.handleInput(sgr(0, 1, 1))
    h.router.handleInput(sgr(0, 1, 1, true))
    expect(dismissedModal).toBe(false)
    expect(clicks).toEqual(['popup-wheel:down', 'bg'])

    // Unarmed capturing dismissible overlay: backdrop click calls requestBackdropClose (never background).
    modalArmed = false
    h.router.handleInput(sgr(0, 1, 1))
    h.router.handleInput(sgr(0, 1, 1, true))
    expect(dismissedModal).toBe(true)

    // Wheel outside capturing modal forwards to modal without scrolling background.
    h.router.handleInput(sgr(64, 1, 1))
    expect(clicks.at(-1)).toBe('modal-wheel:up')
    expect(h.scrolls).toEqual([])

    // Non-dismissible capturing modal swallows backdrop clicks.
    const locked = makeTarget({ kind: 'chrome', targetKey: 'locked' }, { capturing: true, dismissible: false })
    overlays = [{ component: locked, rect: { x: 10, y: 4, width: 20, height: 6 }, capturing: true }]
    h.router.handleInput(sgr(0, 1, 1))
    h.router.handleInput(sgr(0, 1, 1, true))
    expect(h.forwarded).toEqual([])

    // contentScroll editorOverlay (approval/plan card): transcript area allows drag-select & scroll without dismissing!
    overlays = []
    let approvalDismissed = false
    const approval = makeTarget({ kind: 'chrome', targetKey: 'allow' }, {
      capturing: true,
      dismissible: true,
      contentScroll: true,
      onPointer: () => { clicks.push('approval'); return true },
      onBackdropClose: () => { approvalDismissed = true; return true },
    })
    editorOverlay = { component: approval, rect: { x: 0, y: 16, width: 40, height: 4 } }
    // Click in content area (y=5) passes through for drag-select, NEVER dismissing approval!
    h.router.handleInput(sgr(0, 5, 5))
    h.router.handleInput(sgr(32, 10, 5))
    h.router.handleInput(sgr(0, 10, 5, true))
    expect(approvalDismissed).toBe(false)
    expect(h.forwarded).toEqual([sgr(0, 5, 5), sgr(32, 10, 5), sgr(0, 10, 5, true)])
    // Click outside content area (y=15, outside content.rect height 15) swallows safely.
    h.forwarded.length = 0
    h.router.handleInput(sgr(0, 5, 15))
    h.router.handleInput(sgr(0, 5, 15, true))
    expect(approvalDismissed).toBe(false)
    expect(h.forwarded).toEqual([])
    // Wheel over content area or inside unhandled contentScroll overlay scrolls primary content.
    h.router.handleInput(sgr(64, 5, 5))
    h.router.handleInput(sgr(65, 5, 17))
    expect(h.scrolls).toEqual([
      { direction: 'up', amount: POINTER_WHEEL_LINES },
      { direction: 'down', amount: POINTER_WHEEL_LINES },
    ])
    // Click inside approval card dispatches cleanly.
    h.router.handleInput(sgr(0, 5, 17))
    h.router.handleInput(sgr(0, 5, 17, true))
    expect(clicks.at(-1)).toBe('approval')
  })

  it('routes wheel pointer-first across lanes, dock children, and primary content fallback', () => {
    const calls: string[] = []
    const laneTarget = makeTarget({ kind: 'none' }, { onWheel: dir => { calls.push(`lane:${dir}`); return true } })
    const unhandledLane = makeTarget({ kind: 'none' }, { onWheel: () => false })
    const dockTarget = makeTarget({ kind: 'none' }, { onWheel: dir => { calls.push(`dock:${dir}`); return true } })
    const unhandledDock = makeTarget({ kind: 'none' }, { onWheel: () => false })

    const h = createRouterHarness({
      layout: () => ({
        lanes: [
          { id: 'left', rect: { x: 0, y: 0, width: 15, height: 10 }, target: laneTarget },
          { id: 'right', rect: { x: 30, y: 0, width: 10, height: 10 }, target: unhandledLane },
        ],
        dock: {
          rect: { x: 0, y: 10, width: 40, height: 4 },
          lineOffset: 0,
          children: [
            { component: dockTarget, start: 0, height: 2 },
            { component: unhandledDock, start: 2, height: 2 },
          ],
        },
        content: { rect: { x: 16, y: 0, width: 13, height: 10 }, scrollTop: 0, barColumns: 2, contentWidth: 11, children: [] },
      }),
    })

    h.router.handleInput(sgr(64, 5, 2))
    h.router.handleInput(sgr(65, 35, 2))
    h.router.handleInput(sgr(64, 5, 11))
    h.router.handleInput(sgr(65, 5, 13))
    h.router.handleInput(sgr(64, 20, 4))

    expect(calls).toEqual(['lane:up', 'dock:up'])
    expect(h.scrolls).toEqual([
      { direction: 'down', amount: POINTER_WHEEL_LINES },
      { direction: 'down', amount: POINTER_WHEEL_LINES },
      { direction: 'up', amount: POINTER_WHEEL_LINES },
    ])
  })
})

describe('OverlayArm, AdmissionRow, ViewsLane, SurfaceLaneContainer, and Screen integration', () => {
  it('OverlayArm.swallowsPointer stays true while armed and clears once elapsed', () => {
    vi.useFakeTimers()
    const onElapsed = vi.fn()
    const arm = new OverlayArm(200, onElapsed)
    expect(arm.swallowsPointer()).toBe(true)
    arm.start()
    expect(arm.swallowsPointer()).toBe(true)
    vi.advanceTimersByTime(200)
    expect(arm.swallowsPointer()).toBe(false)
    expect(onElapsed).toHaveBeenCalledOnce()
    arm.dispose()
  })

  it('AdmissionRow retains admitted child spans and resolves hitAt with or without underline marks', () => {
    const row = new AdmissionRow({
      components: { visibleWidth, truncateToWidth },
      colors,
      gap: 2,
      children: () => [
        { id: 'views/agents', band: 'left', priority: 0, forms: [{ rank: -1, component: { render: () => ['agents'], invalidate: () => {} } }] },
        { id: 'views/todo', band: 'left', priority: 1, forms: [{ rank: -1, component: { render: () => ['todo'], invalidate: () => {} } }] },
        { id: 'right.ctx', band: 'right', priority: 2, forms: [{ rank: -1, component: { render: () => ['42%'], invalidate: () => {} } }] },
      ],
    })
    expect(row.render(30)).toHaveLength(1)
    expect(row.getSpans()).toEqual([
      { id: 'views/agents', startCol: 0, endCol: 6 },
      { id: 'views/todo', startCol: 8, endCol: 12 },
      { id: 'right.ctx', startCol: 27, endCol: 30 },
    ])
    expect(row.hitAt(0)).toBe('views/agents')
    expect(row.hitAt(5)).toBe('views/agents')
    expect(row.hitAt(6)).toBeUndefined()
    expect(row.hitAt(8)).toBe('views/todo')
    expect(row.hitAt(28)).toBe('right.ctx')
    expect(row.hitAt(99)).toBeUndefined()
  })

  it('layoutSurfaceTabs and hitSurfaceTab align wide and overflowing lane tabs', () => {
    const entry = (id: string, title: string) => ({
      id,
      title,
      placement: 'right' as const,
      priority: 0,
      component: { render: () => [title], invalidate: () => {} },
    })
    const entries = [entry('one', 'One'), entry('two', 'Two'), entry('three', 'Three')]
    const wide = layoutSurfaceTabs({ placement: 'right', entries, active: entries[0]! }, 40)
    expect(wide.text).toBe('[One] Two Three')
    expect(hitSurfaceTab(wide.spans, 0)).toBe('one')
    expect(hitSurfaceTab(wide.spans, 5)).toBeUndefined()
    expect(hitSurfaceTab(wide.spans, 6)).toBe('two')
    expect(hitSurfaceTab(wide.spans, 10)).toBe('three')

    const narrow = layoutSurfaceTabs({ placement: 'right', entries, active: entries[0]! }, 12)
    expect(narrow.text).toContain('+1')
    expect(hitSurfaceTab(narrow.spans, 1)).toBe('one')
    expect(hitSurfaceTab(narrow.spans, 6)).toBe('two')
    expect(hitSurfaceTab(narrow.spans, 11)).toBeUndefined()
  })

  it('wires status.footer view clicks, ViewsGutterPanel, passive pane child clicks, lane tabs, and focusEditor on live screen', async () => {
    const terminal = new FakeTerminal(80, 18)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const ctx = new Context()
    await ctx.plugin(uiProviderApply)
    await ctx.plugin(frontendApply)
    const keymap = new MayflyKeymapService(ctx)
    keymap.register([{ id: 'ui.end', keys: 'end', scope: 'global', description: 'End' }])
    const screen = new MayflyScreenService(ctx, runtime)
    new MayflyComponentsService(ctx, { theme: { colors }, tui: runtime.tui })
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
    })

    // Live setMouseMode through MayflyScreenService and suspend/resume restore.
    screen.setMouseMode('scroll')
    expect(terminal.output).toContain(MOUSE_MODE_SEQUENCES.scroll)
    screen.setMouseMode('on')
    expect(terminal.output).toContain(MOUSE_MODE_SEQUENCES.on)
    await screen.suspend(async () => {})
    expect(terminal.output.lastIndexOf(MOUSE_MODE_SEQUENCES.on)).toBeGreaterThan(0)

    // Register two views with pointer-capable panels.
    const viewClicks: string[] = []
    const viewWheels: string[] = []
    let agentsIdentity: MayflyFocusIdentity | undefined
    const makeViewPanel = (name: string): MayflyFocusable & MayflyPointerTarget => ({
      focused: false,
      render: () => [`${name} row 0`, `${name} row 1`],
      invalidate: () => {},
      captureFocusIdentity: () => name === 'agents' ? agentsIdentity : undefined,
      hitKind: (x, y) => ({ kind: 'chrome', targetKey: `${name}:${String(x)}:${String(y)}` }),
      handlePointer: e => { viewClicks.push(`${name}:${String(e.localX)}:${String(e.localY)}`); return true },
      handleWheel: dir => { viewWheels.push(`${name}:${dir}`); return true },
    })
    const agentsPanel = makeViewPanel('agents')
    const todoPanel = makeViewPanel('todo')
    const agentsReg = runtime.surfaces.views.register({ id: 'agents', priority: 0, summary: { node: ui.text('Agents') } })
    agentsReg.setPanel(agentsPanel, agentsPanel)
    const todoReg = runtime.surfaces.views.register({ id: 'todo', priority: 1, summary: { node: ui.text('Todo') } })
    todoReg.setPanel(todoPanel, todoPanel)
    runtime.surfaces.views.bind({
      colors,
      focus: c => runtime.setFocus(c),
      release: () => runtime.releaseSurfaceFocus('@views'),
      requestRender: () => runtime.requestRender(),
      viewport: () => ({ columns: runtime.columns, rows: runtime.rows }),
    })

    // Mount editor, footer with hitChildId, and passive bottom pane with registerPaneChildClick.
    const editorClicks: number[] = []
    const editorComp: MayflyFocusable & MayflyPointerTarget = {
      focused: false,
      render: () => ['> prompt text'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'selectable', targetKey: 'editor' }),
      handlePointer: e => { editorClicks.push(e.localX); return true },
    }
    const editorSlot = screen.mountDockSlot('editor.prompt', editorComp)
    editorSlot.focus()

    const footerComp: MayflyComponent & { hitChildId(x: number): string | undefined } = {
      render: () => [' Agents  Todo  model'],
      invalidate: () => {},
      hitChildId: x => x >= 1 && x < 7 ? 'views/agents' : x >= 9 && x < 13 ? 'views/todo' : x >= 15 ? 'model' : undefined,
    }
    screen.mountDockSlot('status.footer', footerComp, 'bottom')

    const passiveClicks: string[] = []
    const passivePane: MayflyComponent & { hitChildId(x: number): string | undefined } = {
      render: () => ['  [Back to bottom]  notice text'],
      invalidate: () => {},
      hitChildId: x => x >= 2 && x < 18 ? 'notification.chip' : undefined,
    }
    runtime.surfaces.register({ id: 'mayfly.pane.notification', placement: 'bottom', priority: 9, component: passivePane, focusTarget: null })
    const offPassive = screen.registerPaneChildClick('mayfly.pane.notification', childId => {
      passiveClicks.push(childId)
      return true
    })

    // Register two interactive right-lane panes for tab-bar click switching.
    const paneClicks: string[] = []
    const makeRightPane = (id: string): MayflyFocusable & MayflyPointerTarget => ({
      focused: false,
      render: () => [`${id} body`],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'item' }),
      handlePointer: () => { paneClicks.push(id); return true },
    })
    const paneA = makeRightPane('pane-a')
    const paneB = makeRightPane('pane-b')
    runtime.surfaces.register({ id: 'pane-a', title: 'Alpha', placement: 'right', priority: 2, component: paneA })
    runtime.surfaces.register({ id: 'pane-b', title: 'Beta', placement: 'right', priority: 1, component: paneB })

    // Local content slot inside LocalActivityRegion (plus a passive 'none' sibling).
    const localClicks: number[] = []
    const localWheels: string[] = []
    const localSlot = screen.mountContentSlot('local.probe', {
      render: () => ['local row'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'local' }),
      handlePointer: (e: MayflyPointerEvent) => { localClicks.push(e.localX); return true },
      handleWheel: (dir: 'up' | 'down') => { localWheels.push(dir); return true },
    } as MayflyComponent)
    const inertLocalSlot = screen.mountContentSlot('local.inert', {
      render: () => ['inert row'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'none' }),
    } as MayflyComponent)

    runtime.requestRender(true)
    await waitForRender()

    // 1. Click passive notification chip: invokes handler WITHOUT ever focusing the passive pane!
    // Layout bottom-up: row 17 = footer (1 row), row 16 = editor (1 row), row 15 = bottom lane (1 row: passive pane).
    terminal.sendInput(sgr(0, 5, 15))
    terminal.sendInput(sgr(0, 5, 15, true))
    expect(passiveClicks).toEqual(['notification.chip'])
    expect(runtime.surfaces.focusedId).toBeUndefined()

    // Window activation click on passive chip and miss on passive pane do not fire handler.
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() - 10_000)
    terminal.sendInput(FOCUS_IN_SEQUENCE)
    terminal.sendInput(sgr(0, 5, 15))
    terminal.sendInput(sgr(0, 5, 15, true))
    vi.useRealTimers()
    expect(passiveClicks).toEqual(['notification.chip'])
    // Click outside chip span on passive pane -> 'none' passthrough.
    terminal.sendInput(sgr(0, 22, 15))
    terminal.sendInput(sgr(0, 22, 15, true))
    expect(passiveClicks).toEqual(['notification.chip'])

    // Stale disposer does not clear a newer registration.
    const offPassive2 = screen.registerPaneChildClick('mayfly.pane.notification', childId => {
      passiveClicks.push(`v2:${childId}`)
      return true
    })
    offPassive()
    terminal.sendInput(sgr(0, 5, 15))
    terminal.sendInput(sgr(0, 5, 15, true))
    expect(passiveClicks).toEqual(['notification.chip', 'v2:notification.chip'])
    offPassive2()

    // Direct non-left click & window-activation checks on footer & passive/interactive surfaces.
    // Click non-view child ('model' at col 16) in footer -> passthrough, does not enter views.
    terminal.sendInput(sgr(0, 16, 17))
    terminal.sendInput(sgr(0, 16, 17, true))
    expect(runtime.surfaces.views.isEntered).toBe(false)
    // Window-activation click on footer 'views/agents' is swallowed without entering.
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() - 10_000)
    terminal.sendInput(FOCUS_IN_SEQUENCE)
    terminal.sendInput(sgr(0, 2, 17))
    terminal.sendInput(sgr(0, 2, 17, true))
    vi.useRealTimers()
    expect(runtime.surfaces.views.isEntered).toBe(false)

    // 2. Click 'views/agents' in status.footer (row 17, col 2) after activation window -> enters 'agents' view!
    terminal.sendInput(sgr(0, 2, 17))
    terminal.sendInput(sgr(0, 2, 17, true))
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(true)
    expect(runtime.surfaces.views.active).toBe('agents')

    // 3. Click inside ViewsGutterPanel: with 2 views, ViewsLane holds 3 rows (2 content + 1 hint),
    // so panel spans rows 15..17, footer sits at row 14, editor sits at row 13.
    // Col 0 is the 1-col gutter ('none'); col 3 is innerX=2, localY=0 inside agentsPanel!
    terminal.sendInput(sgr(0, 0, 15))
    terminal.sendInput(sgr(0, 0, 15, true))
    expect(viewClicks).toEqual([])
    terminal.sendInput(sgr(0, 3, 15))
    terminal.sendInput(sgr(0, 3, 15, true))
    expect(viewClicks).toEqual(['agents:2:0'])
    terminal.sendInput(sgr(65, 3, 15))
    expect(viewWheels).toEqual(['agents:down'])
    // Wheel over gutter col 0 still scrolls the active view panel.
    terminal.sendInput(sgr(64, 0, 15))
    expect(viewWheels).toEqual(['agents:down', 'agents:up'])

    // 4. Open confirmation decisionStrip inside agents view -> blocks switching views, right-lane tab/pane clicks, AND editor click!
    agentsIdentity = { controlId: 'mayfly.decision.yes', horizontal: true }
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(true)
    expect(runtime.surfaces.views.clickSummary('todo')).toBe(false)
    expect(screen.focusEditor()).toBe(false)
    expect(runtime.surfaces.views.active).toBe('agents')
    // Clicking editor while confirmation blocks leave swallows click without calling editorClicks!
    terminal.sendInput(sgr(0, 4, 13))
    terminal.sendInput(sgr(0, 4, 13, true))
    expect(editorClicks).toEqual([])
    // Clicking right-lane tab or body while confirmation blocks leave keeps focus on '@views'!
    terminal.sendInput(sgr(0, 56, 0))
    terminal.sendInput(sgr(0, 56, 0, true))
    terminal.sendInput(sgr(0, 50, 1))
    terminal.sendInput(sgr(0, 50, 1, true))
    expect(runtime.surfaces.focusedId).toBe('@views')

    // Clear confirmation -> click 'views/todo' switches view, clicking 'views/todo' again toggles leave!
    agentsIdentity = undefined
    expect(runtime.surfaces.views.clickSummary('todo')).toBe(true)
    expect(runtime.surfaces.views.active).toBe('todo')
    expect(runtime.surfaces.views.clickSummary('todo')).toBe(true)
    expect(runtime.surfaces.views.isEntered).toBe(false)

    // 5. Re-enter view, then click editor (row 13) -> leaves view and focuses editor!
    expect(runtime.surfaces.views.enter('agents')).toBe(true)
    await waitForRender()
    terminal.sendInput(sgr(0, 4, 13))
    terminal.sendInput(sgr(0, 4, 13, true))
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(false)
    expect(editorSlot.component.focused).toBe(true)
    expect(editorClicks).toEqual([4])

    // 6. Click right-lane tab bar ('[Alpha] Beta') to switch to Beta, wheel over Beta & tab row!
    // Right lane has width 32 at x=48..79: '[Alpha] Beta' -> 'Beta' starts at 48 + 8 = 56; col 75 is empty tab bar.
    terminal.sendInput(sgr(0, 75, 0))
    terminal.sendInput(sgr(0, 75, 0, true))
    expect(runtime.surfaces.focusedId).toBeUndefined()
    // Window-activation click on tab bar is swallowed without switching tabs.
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() - 10_000)
    terminal.sendInput(FOCUS_IN_SEQUENCE)
    terminal.sendInput(sgr(0, 56, 0))
    terminal.sendInput(sgr(0, 56, 0, true))
    vi.useRealTimers()
    expect(runtime.surfaces.focusedId).toBeUndefined()
    terminal.sendInput(sgr(0, 56, 0))
    terminal.sendInput(sgr(0, 56, 0, true))
    await waitForRender()
    expect(runtime.surfaces.focusedId).toBe('pane-b')
    // Click body of pane-b (row 1, col 50) and wheel over pane-b and over tab bar.
    terminal.sendInput(sgr(0, 50, 1))
    terminal.sendInput(sgr(0, 50, 1, true))
    expect(paneClicks).toEqual(['pane-b'])
    terminal.sendInput(sgr(65, 50, 1))
    terminal.sendInput(sgr(65, 50, 0))

    // focusEditor() releases focused pane cleanly back to editor.
    expect(screen.focusEditor()).toBe(true)
    expect(runtime.surfaces.focusedId).toBeUndefined()
    expect(editorSlot.component.focused).toBe(true)
    await waitForRender()

    // Click and wheel inside local content slot (row 0, col 3), inert slot (row 1), and empty row (row 4).
    terminal.sendInput(sgr(0, 3, 0))
    terminal.sendInput(sgr(0, 3, 0, true))
    expect(localClicks).toEqual([3])
    terminal.sendInput(sgr(65, 3, 0))
    terminal.sendInput(sgr(64, 3, 4))
    expect(localWheels).toEqual(['down'])
    terminal.sendInput(sgr(0, 3, 1))
    terminal.sendInput(sgr(0, 3, 1, true))
    terminal.sendInput(sgr(0, 3, 4))
    terminal.sendInput(sgr(0, 3, 4, true))
    expect(localClicks).toEqual([3])

    // Editor replacement overlay exercises terminal.ts getLayout editorOverlay & screen.ts EditorSlotHost replacement.
    const editorOverlayClicks: number[] = []
    const replacementOverlay: MayflyFocusable & PointerOverlayComponent = {
      focused: false,
      capturing: true,
      dismissible: true,
      render: () => ['replacement row'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'repl' }),
      handlePointer: e => { editorOverlayClicks.push(e.localX); return true },
      requestBackdropClose: () => { screen.setEditorReplacement(null); return true },
    }
    screen.setEditorReplacement(replacementOverlay)
    expect(screen.focusEditor()).toBe(false)
    await waitForRender()
    terminal.sendInput(sgr(0, 5, 16))
    terminal.sendInput(sgr(0, 5, 16, true))
    expect(editorOverlayClicks).toEqual([5])
    // Backdrop click above replacement closes it via requestBackdropClose.
    terminal.sendInput(sgr(0, 5, 2))
    terminal.sendInput(sgr(0, 5, 2, true))
    await waitForRender()
    expect(screen.capturesInput).toBe(false)

    // Stacked overlays exercise focusOrder sorting in terminal.ts getOverlays().
    const ov1 = screen.showOverlay({ render: () => ['ov1'], invalidate: () => {} }, { anchor: 'top-left', width: 10 })
    const ov2 = screen.showOverlay({ render: () => ['ov2'], invalidate: () => {} }, { anchor: 'top-left', width: 10 })
    await waitForRender()
    terminal.sendInput(sgr(0, 2, 0))
    terminal.sendInput(sgr(0, 2, 0, true))
    ov1.hide()
    ov2.hide()

    // Deactivated slot hosts return 'none' / false safely.
    localSlot.dispose()
    inertLocalSlot.dispose()
    const deadSlot = localSlot.component as unknown as MayflyPointerTarget
    expect(deadSlot.hitKind?.(0, 0, 10, 1)).toEqual({ kind: 'none' })
    expect(deadSlot.handlePointer?.({
      kind: 'click',
      button: 'left',
      localX: 0,
      localY: 0,
      screenX: 0,
      screenY: 0,
      modifiers: { shift: false, alt: false, ctrl: false },
      isWindowActivation: false,
    }, 10, 1)).toBe(false)
    expect(deadSlot.handleWheel?.('down', 0, 0, 10, 1)).toBe(false)
    expect(deadSlot.swallowsPointer?.()).toBe(false)
    expect(deadSlot.canDismissOnBlankClick?.()).toBe(false)
    expect(deadSlot.dismissOnBlankClick?.()).toBe(false)
    expect(screen.views).toBe(runtime.surfaces.views)
  })

  it('covers PointerRouter fallback paths for overlays, editorOverlay, lanes, dock, content, and wheel', () => {
    const scrolled: Array<{ dir: 'up' | 'down', amount: number }> = []
    const forwarded: string[] = []
    let overlays: PointerOverlayEntry[] = []
    let layout: PointerLayoutSnapshot | undefined

    const router = new PointerRouter({
      alternate: true,
      initialMode: 'on',
      writeTerminal: () => {},
      forwardToViewport: data => { forwarded.push(data); return { consume: true } },
      scrollContent: (dir, amount) => { scrolled.push({ dir, amount }); return true },
      requestRender: () => {},
      getOverlays: () => overlays,
      getLayout: () => layout,
      now: () => 5000,
    })

    // 1. layout === undefined -> click forwards to viewport, wheel scrolls content.
    router.handleInput(sgr(0, 2, 2))
    router.handleInput(sgr(0, 2, 2, true))
    expect(forwarded).toHaveLength(2)
    router.handleInput(sgr(65, 2, 2))
    expect(scrolled).toEqual([{ dir: 'down', amount: POINTER_WHEEL_LINES }])

    // 2. Non-capturing overlays: one without requestBackdropClose, one clicked inside, returning 'none'.
    const nonCapDismiss = vi.fn(() => true)
    overlays = [
      {
        component: { render: () => ['a'], invalidate: () => {}, hitKind: () => ({ kind: 'none' }) },
        rect: { x: 0, y: 0, width: 5, height: 1 },
        capturing: false,
      },
      {
        component: {
          render: () => ['b'],
          invalidate: () => {},
          hitKind: () => ({ kind: 'none' }),
          requestBackdropClose: nonCapDismiss,
        },
        rect: { x: 10, y: 0, width: 5, height: 1 },
        capturing: false,
      },
    ]
    // Click inside second non-capturing overlay -> does NOT call requestBackdropClose, and 'none' hit passes through.
    forwarded.length = 0
    router.handleInput(sgr(0, 11, 0))
    router.handleInput(sgr(0, 11, 0, true))
    expect(nonCapDismiss).not.toHaveBeenCalled()
    expect(forwarded).toHaveLength(2)

    // 3. Capturing overlay whose handleWheel returns false: with contentScroll=true vs contentScroll=false.
    scrolled.length = 0
    overlays = [{
      component: {
        render: () => ['cap'],
        invalidate: () => {},
        contentScroll: true,
        handleWheel: () => false,
      },
      rect: { x: 5, y: 5, width: 10, height: 2 },
      capturing: true,
    }]
    router.handleInput(sgr(65, 6, 5)) // inside -> contentScroll falls through to scrollContent
    router.handleInput(sgr(64, 0, 0)) // outside -> contentScroll scrolls content
    expect(scrolled).toEqual([
      { dir: 'down', amount: POINTER_WHEEL_LINES },
      { dir: 'up', amount: POINTER_WHEEL_LINES },
    ])

    scrolled.length = 0
    const capOutsideWheel = vi.fn(() => true)
    overlays = [{
      component: {
        render: () => ['cap2'],
        invalidate: () => {},
        contentScroll: false,
        handleWheel: (_d, lx) => lx === 0 ? capOutsideWheel() : false,
      },
      rect: { x: 5, y: 5, width: 10, height: 2 },
      capturing: true,
    }]
    router.handleInput(sgr(65, 6, 5)) // inside, returns false, contentScroll=false -> swallowed
    expect(scrolled).toEqual([])
    router.handleInput(sgr(64, 0, 0)) // outside -> forwarded to overlay handleWheel(0, 0)
    expect(capOutsideWheel).toHaveBeenCalledOnce()

    // 4. editorOverlay wheel branches: inside handled, inside unhandled + contentScroll, inside unhandled + swallow, outside + forward.
    overlays = []
    scrolled.length = 0
    const edWheel = vi.fn(() => true)
    layout = {
      lanes: [],
      editorOverlay: {
        component: { render: () => ['ed'], invalidate: () => {}, contentScroll: false, handleWheel: edWheel },
        rect: { x: 0, y: 10, width: 20, height: 2 },
      },
    }
    router.handleInput(sgr(65, 2, 10)) // inside handled
    router.handleInput(sgr(64, 2, 2)) // outside forwarded to editorOverlay
    expect(edWheel).toHaveBeenCalledTimes(2)
    expect(scrolled).toEqual([])

    layout = {
      lanes: [],
      editorOverlay: {
        component: { render: () => ['ed'], invalidate: () => {}, contentScroll: true, handleWheel: () => false },
        rect: { x: 0, y: 10, width: 20, height: 2 },
      },
    }
    router.handleInput(sgr(65, 2, 10)) // inside unhandled + contentScroll -> scrolls content
    expect(scrolled).toEqual([{ dir: 'down', amount: POINTER_WHEEL_LINES }])

    scrolled.length = 0
    layout = {
      lanes: [],
      editorOverlay: {
        component: { render: () => ['ed'], invalidate: () => {}, contentScroll: false, handleWheel: () => false },
        rect: { x: 0, y: 10, width: 20, height: 2 },
      },
    }
    router.handleInput(sgr(65, 2, 10)) // inside unhandled + !contentScroll -> swallowed
    expect(scrolled).toEqual([])

    // 5. Lane returning 'none', dock child miss & dock child returning 'none', content child miss, and outside all rects.
    const emptyComp = { render: () => [''], invalidate: () => {}, hitKind: () => ({ kind: 'none' as const }) }
    layout = {
      lanes: [{ id: 'left', rect: { x: 0, y: 0, width: 10, height: 5 }, target: { hitKind: () => ({ kind: 'none' }) } }],
      dock: { rect: { x: 0, y: 10, width: 20, height: 4 }, lineOffset: 0, children: [{ component: emptyComp, start: 0, height: 1 }] },
      content: { rect: { x: 10, y: 0, width: 10, height: 10 }, scrollTop: 0, barColumns: 0, contentWidth: 10, children: [{ component: emptyComp, start: 0, height: 1 }] },
    }
    forwarded.length = 0
    for (const [x, y] of [[2, 2], [2, 10], [2, 12], [12, 5], [25, 25]] as const) {
      router.handleInput(sgr(0, x, y))
      router.handleInput(sgr(0, x, y, true))
    }
    expect(forwarded).toHaveLength(10)
    // Wheel on dock row with no child span falls through to scrollContent.
    scrolled.length = 0
    router.handleInput(sgr(65, 2, 12))
    expect(scrolled).toEqual([{ dir: 'down', amount: POINTER_WHEEL_LINES }])
  })

  it('forwards pointer & wheel hooks through surface-renderer OverlayComponent/PaneComponent and NodeSlotSurface', async () => {
    const terminal = new FakeTerminal(80, 16)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const ctx = new Context()
    await ctx.plugin(uiProviderApply)
    await ctx.plugin(frontendApply)
    await ctx.plugin(themeDarkApply)
    const keymap = new MayflyKeymapService(ctx)
    keymap.register([{ id: 'ui.end', keys: 'end', scope: 'global', description: 'End' }])
    const screen = new MayflyScreenService(ctx, runtime)
    new MayflyComponentsService(ctx, { theme: ctx.mayflyTheme, tui: runtime.tui })
    mountMayflySurfaceRenderer(ctx as Parameters<typeof mountMayflySurfaceRenderer>[0], runtime)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
    })

    const interactiveNode = (prefix: string) => ui.stack.column([
      ui.actions({
        id: `${prefix}-actions`,
        items: [{ id: 'run', label: 'Run' }],
      }),
      ui.scroll(
        ui.stack.column([ui.text('L1'), ui.text('L2'), ui.text('L3'), ui.text('L4')]),
        { height: 2 },
      ),
    ])

    // Register an interactive right pane, a passive bottom pane with child id, an overlay, and a node slot.
    const paneEvents: string[] = []
    const paneReg = ctx.mayflyPanes.register(
      {
        id: 'probe.pane',
        placement: 'right',
        onEvent: {
          action: event => {
            paneEvents.push(event.kind)
            return { kind: 'completed' }
          },
        },
      },
      interactiveNode('pane'),
    )
    const passiveClicked: string[] = []
    const passiveReg = ctx.mayflyPanes.register(
      { id: 'probe.passive', placement: 'bottom' },
      ui.stack.row([ui.child(ui.text('Chip'), { id: 'probe.chip' })]),
    )
    const offPassive = screen.registerPaneChildClick('probe.passive', childId => {
      passiveClicked.push(childId)
      return true
    })

    const overlayEvents: string[] = []
    let dismissed = false
    const overlayHandle = ctx.mayflyOverlays.open({
      id: 'probe.overlay',
      capturing: true,
      dismissible: true,
      anchor: 'top',
      width: 24,
      onEvent: {
        action: event => {
          overlayEvents.push(event.kind)
          if (event.kind === 'dismiss') {
            dismissed = true
            return { kind: 'completed', dismiss: true }
          }
          return { kind: 'completed' }
        },
      },
    }, interactiveNode('ov'))
    const slotEvents: string[] = []
    const slot = screen.mountNodeSlot('transcript.conversation', {
      region: 'content',
      onEvent: event => {
        slotEvents.push(event.kind)
      },
    })
    slot.set(interactiveNode('slot'))

    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()

    // Click and wheel INSIDE the top overlay (width 24 centered at x=28..51, row 0 = action, row 1 = scroll).
    terminal.sendInput(sgr(0, 29, 0))
    terminal.sendInput(sgr(0, 29, 0, true))
    terminal.sendInput(sgr(65, 29, 1))
    await new Promise(resolve => setTimeout(resolve, 20))

    // Backdrop click at (0, 10) outside overlay triggers requestBackdropClose -> dismiss event!
    terminal.sendInput(sgr(0, 0, 10))
    terminal.sendInput(sgr(0, 0, 10, true))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(dismissed).toBe(true)

    overlayHandle.close()
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()

    // Click and wheel inside interactive right pane (x=48..79, row 0 = action, row 1 = scroll).
    terminal.sendInput(sgr(0, 49, 0))
    terminal.sendInput(sgr(0, 49, 0, true))
    await waitForRender()
    terminal.sendInput(sgr(65, 49, 1))
    // Click passive bottom pane chip (at bottom lane right above dock).
    for (let row = 12; row < 16; row += 1) {
      terminal.sendInput(sgr(0, 1, row))
      terminal.sendInput(sgr(0, 1, row, true))
    }
    expect(passiveClicked).toContain('probe.chip')

    // Click and wheel inside NodeSlotSurface mounted in transcript.conversation (row 0 = action, row 1 = scroll).
    terminal.sendInput(sgr(0, 1, 0))
    terminal.sendInput(sgr(0, 1, 0, true))
    terminal.sendInput(sgr(65, 1, 1))
    // Also exercise NodeSlotSurface.hitChildId via a footer node slot.
    const footerNode = screen.mountNodeSlot('status.footer', { region: 'footer' })
    footerNode.set(ui.stack.row([ui.child(ui.text('Views'), { id: 'views/agents' })]))
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()
    terminal.sendInput(sgr(0, 2, 15))
    terminal.sendInput(sgr(0, 2, 15, true))

    // Armed overlay swallows pointer clicks until disarm.
    vi.useFakeTimers()
    const armedOverlay = ctx.mayflyOverlays.open({
      id: 'probe.armed',
      capturing: true,
      dismissible: true,
      anchor: 'top',
      width: 20,
      armMs: 300,
    }, interactiveNode('armed'))
    await vi.advanceTimersByTimeAsync(20)
    runtime.requestRender(true)
    await vi.advanceTimersByTimeAsync(20)
    terminal.sendInput(sgr(0, 31, 0))
    terminal.sendInput(sgr(0, 31, 0, true))
    terminal.sendInput(sgr(0, 0, 10))
    terminal.sendInput(sgr(0, 0, 10, true))
    vi.useRealTimers()

    armedOverlay.close()
    offPassive()
    footerNode.dispose()
    passiveReg.dispose()
    paneReg.dispose()
    slot.dispose()
    expect(overlayEvents).toContain('activate')
    expect(overlayEvents).toContain('dismiss')
    expect(paneEvents).toContain('activate')
    expect(slotEvents).toContain('activate')
  })
})

describe('Pointer hover highlighting and stale-hover prevention', () => {
  it('tracks hover deduplication, clamping, hoverFollowsPaint, and clears on focus-out/keyboard/drag/mode-change', () => {
    expect(MOUSE_MODE_SEQUENCES.on).toContain('\x1b[?1003h')
    expect(MOUSE_MODE_SEQUENCES.on).toContain('\x1b[?1002h')
    expect(MOUSE_MODE_SEQUENCES.scroll).toContain('\x1b[?1003l')
    expect(MOUSE_MODE_SEQUENCES.off).toContain('\x1b[?1003l')

    let swallowed = false
    let hitCalls = 0
    const contentTarget = makeTarget(
      (x, y) => {
        hitCalls += 1
        if (y === 0 && x < 10) return { kind: 'chrome', targetKey: 'btn-a', hoverRect: { x: 1, y: 0, width: 12, height: 1 } }
        if (y === 1) return { kind: 'selectable', targetKey: 'row-b', hoverRect: { x: 1, y: 1, width: 8, height: 2 } }
        if (y === 2) return { kind: 'selectable', targetKey: 'plain' }
        if (y === 3) return { kind: 'chrome', targetKey: 'empty', hoverRect: { x: 0, y: 0, width: 0, height: 1 } }
        if (y === 4) return { kind: 'chrome', targetKey: 'offscreen', hoverRect: { x: 30, y: 0, width: 5, height: 1 } }
        return { kind: 'none' }
      },
      { swallows: () => swallowed },
    )

    let scrollTop = 0
    let overlayOpen = false
    const makeLayout = (top = scrollTop): PointerLayoutSnapshot => ({
      viewport: { width: 20, height: 6 },
      lanes: [],
      content: {
        rect: { x: 2, y: 1, width: 12, height: 4 },
        scrollTop: top,
        barColumns: 2,
        contentWidth: 10,
        children: [{ component: contentTarget, start: 0, height: 6 }],
      },
    })
    const h = createRouterHarness({
      overlays: () => overlayOpen
        ? [{
            component: {
              render: () => ['modal'],
              invalidate: () => {},
              capturing: true,
              hitKind: () => ({ kind: 'chrome', targetKey: 'modal-item', hoverRect: { x: 0, y: 0, width: 5, height: 1 } }),
            },
            rect: { x: 0, y: 0, width: 6, height: 1 },
            capturing: true,
          }]
        : [],
      layout: () => makeLayout(),
    })

    // Initially no hover.
    expect(h.router.resolveHover()).toBeUndefined()

    // Move onto btn-a at screen (3, 1) -> content local (1, 0), hoverRect width 12 clamped to contentWidth 10!
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.renders).toBe(1)
    expect(h.router.resolveHover()).toEqual({ x: 3, y: 1, width: 9, height: 1 })
    expect(h.forwarded).toEqual([])

    // Duplicate move to the exact same cell performs zero work and zero renders.
    const callsAfterFirst = hitCalls
    h.router.handleInput(sgr(35, 3, 1))
    expect(hitCalls).toBe(callsAfterFirst)
    expect(h.renders).toBe(1)

    // Move within the same target & same hoverRect causes zero extra renders.
    h.router.handleInput(sgr(35, 4, 1))
    expect(h.renders).toBe(1)

    // Move to row-b (y=2 -> localY=1, height=2) updates hover and triggers 1 render.
    h.router.handleInput(sgr(35, 4, 2))
    expect(h.renders).toBe(2)
    expect(h.router.resolveHover()).toEqual({ x: 3, y: 2, width: 8, height: 2 })

    // hoverFollowsPaint: scrolling layoutOverride under stationary cursor (4, 2) moves localY to 2 ('plain', no hoverRect).
    expect(h.router.resolveHover(makeLayout(1))).toBeUndefined()
    // Opening a capturing overlay outside (4, 2) makes (4, 2) a modal backdrop -> no hover!
    overlayOpen = true
    expect(h.router.resolveHover(makeLayout(0))).toBeUndefined()
    overlayOpen = false

    // Armed / swallowing target suppresses hover.
    swallowed = true
    expect(h.router.resolveHover(makeLayout(0))).toBeUndefined()
    swallowed = false

    // Zero-width hoverRect and offscreen-clipped hoverRect both produce undefined.
    h.router.handleInput(sgr(35, 4, 4))
    expect(h.router.resolveHover()).toBeUndefined()
    scrollTop = 1
    h.router.handleInput(sgr(35, 4, 4))
    expect(h.router.resolveHover()).toBeUndefined()
    scrollTop = 0

    // Re-establish hover on btn-a, then test every clear trigger.
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.router.resolveHover()).toEqual({ x: 3, y: 1, width: 9, height: 1 })
    const rendersBeforeKey = h.renders
    // Non-mouse keyboard input clears hover and triggers 1 render.
    expect(h.router.handleInput('a')).toBeUndefined()
    expect(h.renders).toBe(rendersBeforeKey + 1)
    expect(h.router.resolveHover()).toBeUndefined()
    // Second keystroke with no active hover triggers 0 renders.
    expect(h.router.handleInput('b')).toBeUndefined()
    expect(h.renders).toBe(rendersBeforeKey + 1)

    // FOCUS_OUT clears hover and repaints.
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.router.resolveHover()).toBeDefined()
    const rendersBeforeFocusOut = h.renders
    h.router.handleInput(FOCUS_OUT_SEQUENCE)
    expect(h.renders).toBe(rendersBeforeFocusOut + 1)
    expect(h.router.resolveHover()).toBeUndefined()

    // Shift-held mouse event clears hover and repaints.
    h.router.handleInput(sgr(35, 3, 1))
    const rendersBeforeShift = h.renders
    h.router.handleInput(sgr(4, 3, 1))
    expect(h.renders).toBe(rendersBeforeShift + 1)
    expect(h.router.resolveHover()).toBeUndefined()

    // Starting a drag on a selectable target clears hover and forwards moves while dragging.
    h.router.handleInput(sgr(35, 4, 2))
    expect(h.router.resolveHover()).toBeDefined()
    h.router.handleInput(sgr(0, 4, 2)) // press (pendingPress set)
    h.router.handleInput(sgr(35, 5, 2)) // move while pendingPress -> ignored
    h.router.handleInput(sgr(32, 6, 2)) // drag -> draggingToViewport = true, clears hover!
    expect(h.router.resolveHover()).toBeUndefined()
    h.forwarded.length = 0
    h.router.handleInput(sgr(35, 7, 2)) // move while dragging -> forwarded
    expect(h.forwarded).toEqual([sgr(35, 7, 2)])
    h.router.handleInput(sgr(0, 7, 2, true)) // release ends drag

    // Starting drag on 'none' cell clears hover immediately.
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.router.resolveHover()).toBeDefined()
    h.router.handleInput(sgr(0, 0, 0))
    expect(h.router.resolveHover()).toBeUndefined()
    h.router.handleInput(sgr(0, 0, 0, true))

    // Wheel scrolling clears active hover and keeps hover suppressed across consecutive wheel notches
    // until a fresh pointer move restores it.
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.router.resolveHover()).toEqual({ x: 3, y: 1, width: 9, height: 1 })
    const rendersBeforeWheel = h.renders
    h.router.handleInput(sgr(65, 3, 1)) // wheel down -> clears hover + repaints once
    expect(h.router.resolveHover()).toBeUndefined()
    expect(h.renders).toBe(rendersBeforeWheel + 1)
    const rendersAfterFirstWheel = h.renders
    h.router.handleInput(sgr(65, 3, 1)) // 2nd wheel down with hover already clear -> zero extra hover renders
    expect(h.router.resolveHover()).toBeUndefined()
    expect(h.renders).toBe(rendersAfterFirstWheel)
    h.router.handleInput(sgr(35, 3, 1)) // fresh pointer move restores hover cleanly
    expect(h.router.resolveHover()).toEqual({ x: 3, y: 1, width: 9, height: 1 })

    // Horizontal wheel also clears hover even when no vertical scroll occurs.
    const rendersBeforeHorizWheel = h.renders
    h.router.handleInput(sgr(66, 3, 1))
    expect(h.router.resolveHover()).toBeUndefined()
    expect(h.renders).toBe(rendersBeforeHorizWheel + 1)

    // Switching setMouseMode('scroll') clears hover and repaints.
    h.router.handleInput(sgr(35, 3, 1))
    expect(h.router.resolveHover()).toBeDefined()
    const rendersBeforeScrollMode = h.renders
    h.router.setMouseMode('scroll')
    expect(h.renders).toBe(rendersBeforeScrollMode + 1)
    expect(h.router.resolveHover()).toBeUndefined()
  })

  it('paints theme selectedBg, monochrome underline fallback, inner SGR resets, padding, image skip, and CURSOR_MARKER preservation', () => {
    const selectedBg = (text: string) => `\x1b[48;2;43;43;48m${text}\x1b[49m`
    // Re-emits open after inner SGR m codes without punching holes.
    const styled = applyHoverBg(`ab\x1b[31mcd\x1b[0mef`, { selectedBg })
    expect(styled).toBe('\x1b[48;2;43;43;48mab\x1b[31m\x1b[48;2;43;43;48mcd\x1b[0m\x1b[48;2;43;43;48mef\x1b[49m')

    // Monochrome fallback uses underline (\x1b[4m / \x1b[24m) when selectedBg is identity or absent.
    expect(applyHoverBg('hi', { selectedBg: s => s })).toBe('\x1b[4mhi\x1b[24m')
    expect(applyHoverBg('hi', undefined)).toBe('\x1b[4mhi\x1b[24m')
    // Non-empty open with empty close falls back to \x1b[49m.
    expect(applyHoverBg('hi', { selectedBg: s => `\x1b[44m${s}` })).toBe('\x1b[44mhi\x1b[49m')

    // Reverse-video pills (\x1b[7m) accent with bold + colors.primary instead of darkening under selectedBg.
    const primary = (text: string) => `\x1b[38;2;154;134;230m${text}\x1b[39m`
    const pill = applyHoverBg('\x1b[7m Back to bottom · End \x1b[27m', { selectedBg, primary })
    expect(pill).toBe('\x1b[1m\x1b[38;2;154;134;230m\x1b[7m\x1b[1m\x1b[38;2;154;134;230m Back to bottom · End \x1b[27m\x1b[1m\x1b[38;2;154;134;230m\x1b[22m\x1b[39m')
    expect(pill).not.toContain('\x1b[48;2;43;43;48m')
    // Empty primary close falls back to \x1b[39m; monochrome pill falls back to underline.
    expect(applyHoverBg('\x1b[7m chip \x1b[27m', { primary: s => `\x1b[35m${s}` })).toContain('\x1b[22m\x1b[39m')
    expect(applyHoverBg('\x1b[7m chip \x1b[27m', { selectedBg: s => s, primary: s => s })).toContain('\x1b[4m')

    // Pads short lines to endCol, skips image lines, and preserves CURSOR_MARKER before/inside/after band (with CJK).
    const CURSOR = '\x1b_pi:c\x07'
    const screen = [
      'short',
      `\x1b_Ga=T,f=32;AAAA\x1b\\`,
      `${CURSOR}prefix mid suffix`,
      `ab${CURSOR}中def`,
      `abcdef${CURSOR}`,
    ]
    const out = applyHoverHighlight(screen, { x: 2, y: 0, width: 6, height: 5 }, { selectedBg }, 20)
    // Row 0 padded to col 8 (2 + 6) with selectedBg on cols 2..8.
    expect(out[0]).toContain('\x1b[48;2;43;43;48mort   \x1b[49m')
    // Row 1 (Kitty image line) untouched.
    expect(out[1]).toBe(screen[1])
    // Row 2 CURSOR_MARKER preserved at col 0 (before band).
    expect(out[2]!.startsWith(CURSOR)).toBe(true)
    expect(out[2]).toContain('\x1b[48;2;43;43;48m')
    // Row 3 CURSOR_MARKER preserved inside band right before '中'.
    expect(out[3]).toContain(CURSOR)
    expect(out[3]!.indexOf(CURSOR)).toBeLessThan(out[3]!.indexOf('中'))
    // Row 4 CURSOR_MARKER preserved inside band at col 6.
    expect(out[4]).toContain(CURSOR)

    // Cursor marker after band & after CJK char, plus CJK straddling startCol/endCol and short line before startCol.
    const afterOut = applyHoverHighlight([`中文ab${CURSOR}z`], { x: 0, y: 0, width: 4, height: 1 }, { selectedBg }, 20)
    expect(afterOut[0]).toContain(`ab${CURSOR}z`)
    const straddleOut = applyHoverHighlight(['中文测试'], { x: 1, y: 0, width: 4, height: 1 }, { selectedBg }, 20)
    expect(straddleOut[0]).toContain('\x1b[48;2;43;43;48m 文 \x1b[49m')
    const shortBefore = applyHoverHighlight(['a'], { x: 3, y: 0, width: 2, height: 1 }, { selectedBg }, 20)
    expect(shortBefore[0]).toBe('a  \x1b[48;2;43;43;48m  \x1b[49m')

    // Out-of-bounds / empty rect returns unchanged copy.
    expect(applyHoverHighlight(['abc'], { x: 10, y: 0, width: 5, height: 1 }, { selectedBg }, 5)).toEqual(['abc'])
    expect(applyHoverHighlight(['abc'], { x: 0, y: 5, width: 2, height: 1 }, { selectedBg }, 5)).toEqual(['abc'])
  })

  it('emits hoverRects across AdmissionRow, SurfaceLaneContainer, ViewsGutterPanel, StatusFooterSlotHost, LocalActivityRegion, and live TuiAltScreen paint', async () => {
    const comps = { visibleWidth, truncateToWidth }
    const admission = new AdmissionRow({
      colors,
      components: comps,
      children: () => [
        { id: 'views/agents', band: 'left', priority: 1, forms: [{ rank: 0, component: { render: () => ['Agents'], invalidate: () => {} } }] },
        { id: 'views/todo', band: 'left', priority: 2, forms: [{ rank: 0, component: { render: () => ['Todo'], invalidate: () => {} } }] },
      ],
    })
    admission.render(40)
    expect(admission.hitSpanAt(2)).toEqual({ id: 'views/agents', startCol: 0, endCol: 6 })
    expect(admission.hitSpanAt(9)).toEqual({ id: 'views/todo', startCol: 8, endCol: 12 })
    expect(admission.hitSpanAt(7)).toBeUndefined()

    const tabEntries = [
      { id: 'a', title: 'Alpha', placement: 'right' as const, priority: 0, component: { render: () => ['a'], invalidate: () => {} } },
      { id: 'b', title: 'Beta', placement: 'right' as const, priority: 1, component: { render: () => ['b'], invalidate: () => {} } },
    ]
    const tabs = layoutSurfaceTabs({ placement: 'right', entries: tabEntries, active: tabEntries[0]! }, 30)
    expect(hitSurfaceTabSpan(tabs.spans, 1)).toEqual({ id: 'a', startCol: 0, endCol: 7 })
    expect(hitSurfaceTabSpan(tabs.spans, 9)).toEqual({ id: 'b', startCol: 8, endCol: 12 })

    // Live TuiAltScreen hover rendering with theme selectedBg + active-selection suppression + contentScrollHandler key clear.
    const terminal = new FakeTerminal(80, 16)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const ctx = new Context()
    await ctx.plugin(uiProviderApply)
    await ctx.plugin(frontendApply)
    await ctx.plugin(themeDarkApply)
    const keymap = new MayflyKeymapService(ctx)
    keymap.register([{ id: 'ui.end', keys: 'end', scope: 'global', description: 'End' }])
    const screen = new MayflyScreenService(ctx, runtime)
    new MayflyComponentsService(ctx, { theme: ctx.mayflyTheme, tui: runtime.tui })
    mountMayflySurfaceRenderer(ctx as Parameters<typeof mountMayflySurfaceRenderer>[0], runtime)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
    })

    // Views + footer with hitChildSpan + passive bottom pane with hitChildSpan + interactive right panes + local slot with hoverRect.
    const viewPanel: MayflyFocusable & MayflyPointerTarget = {
      focused: false,
      render: () => ['view item 0'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'v0', hoverRect: { x: 0, y: 0, width: 11, height: 1 } }),
    }
    const vReg = runtime.surfaces.views.register({ id: 'agents', priority: 0, summary: { node: ui.text('Agents') } })
    vReg.setPanel(viewPanel, viewPanel)
    screen.mountDockSlot('status.footer', {
      render: () => [' Agents  status'],
      invalidate: () => {},
      hitChildSpan: (x: number, y: number) => y === 0 && x >= 1 && x < 7 ? { id: 'views/agents', rect: { x: 1, y: 0, width: 6, height: 1 } } : undefined,
    } as MayflyComponent, 'bottom')
    runtime.surfaces.register({
      id: 'passive.bar',
      placement: 'bottom',
      priority: 1,
      focusTarget: null,
      component: {
        render: () => ['  [Jump]  plain notice'],
        invalidate: () => {},
        hitChildSpan: (x: number, y: number) => y === 0 && x >= 2 && x < 8 ? { id: 'jump', rect: { x: 2, y: 0, width: 6, height: 1 } } : undefined,
      } as MayflyComponent,
    })
    const offJump = screen.registerPaneChildClick('passive.bar', () => true)
    runtime.surfaces.register({
      id: 'right-a',
      title: 'Alpha',
      placement: 'right',
      priority: 2,
      component: {
        focused: false,
        render: () => ['pane row'],
        invalidate: () => {},
        hitKind: () => ({ kind: 'chrome', targetKey: 'r0', hoverRect: { x: 0, y: 0, width: 8, height: 1 } }),
      } as MayflyFocusable,
    })
    runtime.surfaces.register({
      id: 'right-b',
      title: 'Beta',
      placement: 'right',
      priority: 1,
      component: { focused: false, render: () => ['beta'], invalidate: () => {} } as MayflyFocusable,
    })
    screen.mountContentSlot('local.hover', {
      render: () => ['click me'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'lh', hoverRect: { x: 0, y: 0, width: 8, height: 1 } }),
    } as MayflyComponent)

    const releaseKeyScroll = runtime.setContentScrollHandler(data => data === '\x1b[5~')
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()

    const bgSeq = ctx.mayflyTheme.colors.selectedBg('\0').split('\0')[0]!
    expect(bgSeq.length).toBeGreaterThan(0)
    let mark = terminal.output.length
    const freshOutput = (): string => terminal.output.slice(mark)
    const resetMark = (): void => { mark = terminal.output.length }

    // 1. Hover footer 'views/agents' chip (row 15, col 2) -> paints selectedBg!
    resetMark()
    terminal.sendInput(sgr(35, 2, 15))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)

    // 2. Hover right-lane tab 'Beta' (col 56, row 0) & right-lane pane body (col 50, row 1) -> paints selectedBg!
    resetMark()
    terminal.sendInput(sgr(35, 56, 0))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)
    resetMark()
    terminal.sendInput(sgr(35, 50, 1))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)

    // 3. Hover passive bottom pane chip (row 14, col 3) -> paints selectedBg, while passive prose (col 12) clears hover!
    resetMark()
    terminal.sendInput(sgr(35, 3, 14))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)
    terminal.sendInput(sgr(35, 12, 14))
    await waitForRender()

    // 4. Hover local content slot (row 0, col 2) -> paints selectedBg; PageUp via contentScrollHandler clears hover!
    resetMark()
    terminal.sendInput(sgr(35, 2, 0))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)
    terminal.sendInput('\x1b[5~')
    await waitForRender()

    // 5. Enter view -> hover ViewsGutterPanel (row 15, col 3 -> shifted +1 for gutter) -> paints selectedBg!
    runtime.surfaces.views.enter('agents')
    await waitForRender()
    resetMark()
    terminal.sendInput(sgr(35, 3, 15))
    await waitForRender()
    expect(freshOutput()).toContain(bgSeq)

    // 6. Active TuiAltScreen selection suppresses hover highlight.
    const altSel = runtime.tui as unknown as { selectionAnchor?: unknown, selectionFocus?: unknown }
    altSel.selectionAnchor = { row: 0, col: 0 }
    altSel.selectionFocus = { row: 0, col: 4 }
    resetMark()
    runtime.requestRender(true)
    await waitForRender()
    expect(freshOutput()).not.toContain(bgSeq)
    altSel.selectionAnchor = undefined
    altSel.selectionFocus = undefined

    releaseKeyScroll()
    offJump()
  })

  it('enters Ctrl+X focus on content NodeSlotSurface pointer click without scroll jump and handles Ctrl+End/End bottom jump', async () => {
    const terminal = new FakeTerminal(80, 16)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const ctx = new Context()
    await ctx.plugin(uiProviderApply)
    await ctx.plugin(frontendApply)
    await ctx.plugin(themeDarkApply)
    const keymap = new MayflyKeymapService(ctx)
    keymap.register([{ id: 'ui.end', keys: 'end', scope: 'global', description: 'End' }])
    const screen = new MayflyScreenService(ctx, runtime)
    new MayflyComponentsService(ctx, { theme: ctx.mayflyTheme, tui: runtime.tui })
    mountMayflySurfaceRenderer(ctx as Parameters<typeof mountMayflySurfaceRenderer>[0], runtime)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
    })

    // Register a view so we verify clicking the conversation slot cleanly leaves ViewsLane!
    const vPanel: MayflyFocusable = { focused: false, render: () => ['view row'], invalidate: () => {} }
    const vReg = runtime.surfaces.views.register({ id: 'agents', priority: 0, summary: { node: ui.text('Agents') } })
    vReg.setPanel(vPanel, vPanel)
    screen.mountDockSlot('editor.prompt', { focused: false, render: () => ['> '], invalidate: () => {} } as MayflyFocusable)

    const trace: string[] = []
    const events: string[] = []
    const slot = screen.mountNodeSlot('transcript.conversation', {
      region: 'content',
      hints: false,
      keys: { 'shift+g': 'bottom' },
      cursor: { control: 'stream', onMove: id => { trace.push(`move:${id ?? 'none'}`) } },
      onPointerFocus: itemId => { trace.push(`pointerFocus:${itemId}`) },
      onFocus: () => { trace.push('onFocus') },
      onFocusChange: focused => { trace.push(`focused:${String(focused)}`) },
      onLeave: () => { trace.push('onLeave'); slot.release() },
      onEvent: event => {
        if (event.kind === 'activate') events.push(`key:${event.actionId}`)
      },
    })
    slot.set(ui.list({
      id: 'stream',
      role: 'browse',
      items: [
        { id: 'msg-1', label: 'First message', body: ui.listBody([ui.text('body 1')]) },
        { id: 'msg-2', label: 'Second message', body: ui.listBody([ui.text('body 2')]) },
        { id: 'gap-tail', label: '', gap: true },
      ],
    }))
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()

    // Enter views lane first.
    expect(runtime.surfaces.views.enter('agents')).toBe(true)
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(true)

    // Window-activation click on row 1 ('msg-2') must NOT steal focus into conversation mode.
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() - 10_000)
    terminal.sendInput(FOCUS_IN_SEQUENCE)
    terminal.sendInput(sgr(0, 4, 1))
    terminal.sendInput(sgr(0, 4, 1, true))
    vi.useRealTimers()
    expect(trace.filter(entry => entry.startsWith('pointerFocus:'))).toEqual([])
    expect(runtime.surfaces.views.isEntered).toBe(true)

    // Real stationary click on row 1 ('msg-2'): fires onPointerFocus('msg-2') BEFORE focusing the slot,
    // leaves ViewsLane cleanly, and NEVER invokes keyboard onFocus().
    trace.length = 0
    terminal.sendInput(sgr(0, 4, 1))
    terminal.sendInput(sgr(0, 4, 1, true))
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(false)
    expect(trace.indexOf('pointerFocus:msg-2')).toBeGreaterThanOrEqual(0)
    expect(trace.indexOf('focused:true')).toBeGreaterThan(trace.indexOf('pointerFocus:msg-2'))
    expect(trace).not.toContain('onFocus')

    // Ctrl+End (\x1b[1;5F) and bare End (\x1b[F) on focused content slot dispatch the 'bottom' key action.
    terminal.sendInput('\x1b[1;5F')
    terminal.sendInput('\x1b[F')
    expect(events).toEqual(['key:bottom', 'key:bottom'])

    // Clicking while already focused does NOT re-fire onPointerFocus.
    const countBefore = trace.filter(entry => entry.startsWith('pointerFocus:')).length
    terminal.sendInput(sgr(0, 4, 0))
    terminal.sendInput(sgr(0, 4, 0, true))
    await waitForRender()
    expect(trace.filter(entry => entry.startsWith('pointerFocus:')).length).toBe(countBefore)

    // Both expandable items (`msg-1` + `body 1`, `msg-2` + `body 2`) are now open -> `gap-tail` sits on row 4.
    const gapRow = 4

    // Window-activation click on blank space must NOT dismiss Ctrl+X focus.
    vi.useFakeTimers()
    vi.setSystemTime(Date.now() - 10_000)
    terminal.sendInput(FOCUS_IN_SEQUENCE)
    terminal.sendInput(sgr(0, 4, gapRow))
    terminal.sendInput(sgr(0, 4, gapRow, true))
    vi.useRealTimers()
    expect(trace).not.toContain('onLeave')

    // Dragging starting from blank gap row hands off to viewport drag-select and does NOT dismiss Ctrl+X focus.
    terminal.sendInput(sgr(0, 4, gapRow))
    terminal.sendInput(sgr(32, 8, 1))
    terminal.sendInput(sgr(0, 8, 1, true))
    expect(trace).not.toContain('onLeave')

    // Clicking the rightmost scrollbar column does NOT dismiss Ctrl+X focus.
    terminal.sendInput(sgr(0, 79, gapRow))
    terminal.sendInput(sgr(0, 79, gapRow, true))
    expect(trace).not.toContain('onLeave')

    // Stationary click on a blank gap row inside the conversation slot exits Ctrl+X focus back to prompt!
    terminal.sendInput(sgr(0, 4, gapRow))
    terminal.sendInput(sgr(0, 4, gapRow, true))
    await waitForRender()
    expect(trace.filter(entry => entry === 'onLeave')).toHaveLength(1)
    expect(trace.at(-1)).toBe('focused:false')

    // Unfocused slot ignores blank clicks and reports dismissOnBlankClick() === false directly.
    const convHost = (screen as unknown as { fixed: Map<string, MayflyPointerTarget> }).fixed.get('transcript.conversation')!
    expect(convHost.canDismissOnBlankClick?.()).toBe(false)
    expect(convHost.dismissOnBlankClick?.()).toBe(false)
    const convSurface = (convHost as unknown as { target: MayflyPointerTarget }).target
    expect(convSurface.dismissOnBlankClick?.()).toBe(false)

    // Re-enter Ctrl+X focus, then stationary click on empty viewport space BELOW all content rows -> exits Ctrl+X too!
    terminal.sendInput(sgr(0, 4, 0))
    terminal.sendInput(sgr(0, 4, 0, true))
    await waitForRender()
    expect(trace.at(-1)).toBe('focused:true')
    terminal.sendInput(sgr(0, 4, 10))
    terminal.sendInput(sgr(0, 4, 10, true))
    await waitForRender()
    expect(trace.filter(entry => entry === 'onLeave')).toHaveLength(2)
    expect(trace.at(-1)).toBe('focused:false')

    slot.dispose()
  })

  it('handles contentScrollbar hover wake, thumb passthrough, track click/drag, draggable beginDrag, wheel containment, and unified blank-click dismiss', async () => {
    // 1. PointerRouter unit paths: contentScrollbar (hover wake, thumb passthrough, track click/drag, window-activation guard),
    //    draggable target beginDrag (overlay, lane, dock, content + swallow/undefined fallback), and containsWheel overscroll containment.
    const scrollbarEvents: string[] = []
    let thumbRow = 2
    let overflowing = true
    let selectionCleared = false
    let now = 5_000
    const dragMoves: Array<[number, number]> = []
    let overlaySwallow = false
    let overlayDragNull = false
    const overlayDragTarget: PointerOverlayComponent = {
      render: () => ['ov'],
      invalidate: () => {},
      capturing: true,
      swallowsPointer: () => overlaySwallow,
      hitKind: () => ({ kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }),
      beginDrag: (x, y) => {
        if (overlayDragNull) return undefined
        dragMoves.push([x, y])
        return (nx, ny) => {
          dragMoves.push([nx, ny])
          return true
        }
      },
    }
    const containedLane: MayflyPointerTarget = {
      hitKind: () => ({ kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }),
      beginDrag: (x, y) => {
        dragMoves.push([x, y])
        return (nx, ny) => { dragMoves.push([nx, ny]); return true }
      },
      handleWheel: () => false,
      containsWheel: () => true,
    }
    const containedDock: MayflyComponent & MayflyPointerTarget = {
      render: () => ['dock'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }),
      beginDrag: (x, y) => {
        dragMoves.push([x, y])
        return (nx, ny) => { dragMoves.push([nx, ny]); return true }
      },
      handleWheel: () => false,
      containsWheel: () => true,
    }
    const contentDragChild: MayflyComponent & MayflyPointerTarget = {
      render: () => ['child'],
      invalidate: () => {},
      hitKind: () => ({ kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }),
      beginDrag: (x, y) => {
        dragMoves.push([x, y])
        return (nx, ny) => { dragMoves.push([nx, ny]); return false }
      },
    }
    let overlays: PointerOverlayEntry[] = []
    let hostCanDismiss = false
    let hostDismissed = 0
    const forwarded: string[] = []
    const scrolls: Array<{ direction: 'up' | 'down', amount: number }> = []
    let renders = 0
    const router = new PointerRouter({
      alternate: true,
      initialMode: 'on',
      now: () => now,
      writeTerminal: () => {},
      forwardToViewport: data => { forwarded.push(data); return { consume: true } },
      scrollContent: (direction, amount) => { scrolls.push({ direction, amount }); return true },
      requestRender: () => { renders += 1 },
      clearSelection: () => {
        const had = selectionCleared
        selectionCleared = false
        return had
      },
      canDismissOnBlankClick: () => hostCanDismiss,
      dismissOnBlankClick: () => { hostDismissed += 1; hostCanDismiss = false; return true },
      contentScrollbar: {
        isOverflowing: () => overflowing,
        reveal: () => { scrollbarEvents.push('reveal'); return true },
        isOnThumb: (x, y) => x === 39 && y === thumbRow,
        jumpToRatio: ratio => { scrollbarEvents.push(`jump:${ratio.toFixed(2)}`); return true },
      },
      getOverlays: () => overlays,
      getLayout: () => ({
        viewport: { width: 40, height: 14 },
        lanes: [{ id: 'left', rect: { x: 0, y: 0, width: 10, height: 10 }, target: containedLane }],
        dock: {
          rect: { x: 0, y: 10, width: 40, height: 4 },
          lineOffset: 0,
          children: [{ component: containedDock, start: 0, height: 4 }],
        },
        content: {
          rect: { x: 10, y: 0, width: 30, height: 10 },
          scrollTop: 0,
          barColumns: 2,
          contentWidth: 28,
          children: [{ component: contentDragChild, start: 0, height: 3 }],
        },
      }),
    })

    // Hover on content scrollbar gutter wakes scrollbar without painting hover.
    router.handleInput(sgr(35, 39, 5))
    expect(scrollbarEvents).toEqual(['reveal'])
    expect(router.resolveHover()).toBeUndefined()

    // Press on thumb (39, 2) wakes and passes straight through to viewportInput for native grab-offset thumb drag.
    router.handleInput(sgr(0, 39, 2))
    router.handleInput(sgr(32, 39, 6))
    router.handleInput(sgr(0, 39, 6, true))
    expect(forwarded).toEqual([sgr(0, 39, 2), sgr(32, 39, 6), sgr(0, 39, 6, true)])

    // Window-activation press on track (39, 9) wakes scrollbar without jumping.
    scrollbarEvents.length = 0
    router.handleInput(FOCUS_IN_SEQUENCE)
    router.handleInput(sgr(0, 39, 9))
    router.handleInput(sgr(0, 39, 9, true))
    expect(scrollbarEvents).toEqual(['reveal'])

    // Regular press + drag + release on track jumps immediately and scrubs smoothly; move events during drag are swallowed.
    now += 1_000
    scrollbarEvents.length = 0
    selectionCleared = true
    router.handleInput(sgr(0, 39, 9))
    router.handleInput(sgr(35, 39, 5)) // ignored while activeDrag is active
    router.handleInput(sgr(32, 20, 0)) // horizontal drift still scrubs smoothly to top!
    router.handleInput(sgr(0, 20, 0, true))
    expect(scrollbarEvents).toEqual(['reveal', 'jump:1.00', 'jump:0.00'])

    // Non-overflowing contentScrollbar falls back cleanly to passthrough.
    overflowing = false
    forwarded.length = 0
    router.handleInput(sgr(0, 39, 4))
    router.handleInput(sgr(0, 39, 4, true))
    expect(forwarded).toEqual([sgr(0, 39, 4), sgr(0, 39, 4, true)])
    overflowing = true
    thumbRow = 2

    // Draggable targets across lane, dock, content child, and overlay (including swallow + undefined beginDrag + clearedSelection).
    router.handleInput(sgr(0, 5, 2))
    router.handleInput(sgr(32, 5, 4))
    router.handleInput(sgr(0, 5, 4, true))
    router.handleInput(sgr(0, 5, 11))
    router.handleInput(sgr(32, 5, 13))
    router.handleInput(sgr(0, 5, 13, true))
    router.handleInput(sgr(0, 15, 1))
    router.handleInput(sgr(32, 15, 2))
    router.handleInput(sgr(0, 15, 2, true))
    expect(dragMoves).toEqual([[5, 2], [5, 4], [5, 1], [5, 3], [5, 1], [5, 2]])

    overlays = [{ component: overlayDragTarget, rect: { x: 12, y: 2, width: 16, height: 6 }, capturing: true }]
    dragMoves.length = 0
    overlaySwallow = true
    router.handleInput(sgr(0, 27, 4))
    expect(dragMoves).toEqual([])
    overlaySwallow = false
    overlayDragNull = true
    selectionCleared = true
    router.handleInput(sgr(0, 27, 4))
    expect(dragMoves).toEqual([])
    overlayDragNull = false
    router.handleInput(sgr(0, 27, 4))
    router.handleInput(sgr(32, 10, 7))
    router.handleInput(sgr(0, 10, 7, true))
    expect(dragMoves).toEqual([[15, 2], [-2, 5]])
    overlays = []

    // Wheel over contained lane and contained dock does NOT chain into scrollContent and triggers zero extra renders.
    const rendersBeforeWheel = renders
    scrolls.length = 0
    router.handleInput(sgr(65, 5, 2))
    router.handleInput(sgr(65, 5, 11))
    expect(scrolls).toEqual([])
    expect(renders).toBe(rendersBeforeWheel)

    // Host blank-click dismiss on blank content row (y=6 below contentDragChild height 3): drag passes through, click dismisses.
    hostCanDismiss = true
    forwarded.length = 0
    router.handleInput(sgr(0, 15, 6))
    router.handleInput(sgr(32, 20, 6))
    router.handleInput(sgr(0, 20, 6, true))
    expect(hostDismissed).toBe(0)
    expect(forwarded).toHaveLength(3)
    router.handleInput(sgr(0, 15, 6))
    router.handleInput(sgr(0, 15, 6, true))
    expect(hostDismissed).toBe(1)

    // 2. Live screen integration: Views drawer, focused interactive pane, and mounted SearchLine all dismiss on content blank click,
    //    Views drawer and interactive panes contain wheel overscroll, and scrollbar drag works through ViewsGutterPanel, SurfaceLaneContainer, and OverlayComponent!
    const terminal = new FakeTerminal(80, 16)
    const runtime = startMayflyTerminal(terminal, { screenMode: 'alternate' })
    const ctx = new Context()
    await ctx.plugin(uiProviderApply)
    await ctx.plugin(frontendApply)
    await ctx.plugin(themeDarkApply)
    const keymap = new MayflyKeymapService(ctx)
    keymap.register([{ id: 'ui.end', keys: 'end', scope: 'global', description: 'End' }])
    const screen = new MayflyScreenService(ctx, runtime)
    new MayflyComponentsService(ctx, { theme: ctx.mayflyTheme, tui: runtime.tui })
    mountMayflySurfaceRenderer(ctx as Parameters<typeof mountMayflySurfaceRenderer>[0], runtime)
    cleanups.push(async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
    })

    let editorFocused = false
    const editorHost: MayflyFocusable = {
      get focused() { return editorFocused },
      set focused(v) { editorFocused = v },
      render: () => ['> prompt'],
      invalidate: () => {},
    }
    screen.mountDockSlot('editor.prompt', editorHost)
    const footerSlot = screen.mountDockSlot('status.footer', { render: () => ['status'], invalidate: () => {} }, 'bottom')
    const scrollLines = Array.from({ length: 24 }, (_, i) => ui.text(`Item ${String(i)}`))
    const viewReg = ctx.mayflyPanes.register(
      { id: 'logs', placement: 'views', priority: 1 },
      ui.scroll(ui.stack.column(scrollLines), { height: 4, scrollbar: true }),
    )
    viewReg.setSummary({ node: ui.text('Logs') })
    const rightReg = ctx.mayflyPanes.register(
      { id: 'side', placement: 'right' },
      ui.stack.column([
        ui.actions({ id: 'side-act', items: [{ id: 'go', label: 'Go' }] }),
        ui.scroll(ui.stack.column(scrollLines), { height: 5, scrollbar: true }),
      ]),
    )
    const passiveHeader = ctx.mayflyPanes.register(
      { id: 'hdr', placement: 'header' },
      ui.text('HeaderBanner'),
    )
    const longContent = screen.mountContentSlot('transcript.conversation', {
      render: () => Array.from({ length: 40 }, (_, i) => `StreamRow ${String(i)}`),
      invalidate: () => {},
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    runtime.requestRender(true)
    await waitForRender()

    // Open Views drawer -> wheel at bottom of Views drawer does NOT pull main stream away from tail; scrollbar drag works inside ViewsGutterPanel!
    expect(screen.enterViews('logs')).toBe(true)
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(true)
    const tailBeforeViewsWheel = screen.contentTail()!.top
    // ViewsGutterPanel sits at rows 12..15 (above or below footer at row 11). Wheel up/down inside Views drawer.
    for (let i = 0; i < 6; i += 1) terminal.sendInput(sgr(65, 10, 14))
    await waitForRender()
    expect(screen.contentTail()!.top).toBe(tailBeforeViewsWheel)
    // Drag scrollbar inside ViewsGutterPanel (col 78 = width 80 - gutter 1 - 1) and test gutter-edge out-of-bounds col 0.
    const viewsPanel = (screen as unknown as { viewsPanel: MayflyPointerTarget }).viewsPanel
    expect(viewsPanel.beginDrag?.(0, 1, 80, 4)).toBeUndefined()
    const viewsDrag = viewsPanel.beginDrag?.(78, 3, 80, 4)
    expect(viewsDrag).toBeDefined()
    expect(viewsDrag!(10, 0)).toBe(true)
    // Also exercise ViewsLane.beginPanelDrag stepping from tabs zone back to panel zone.
    runtime.surfaces.views.handleInput('\x1b[A') // step up to tabs zone when at top
    expect(viewsPanel.beginDrag?.(78, 2, 80, 4)).toBeDefined()

    // Clicking blank space in conversation stream (wait: content rows 0..39 are plain non-interactive text) dismisses Views drawer cleanly!
    terminal.sendInput(sgr(0, 10, 3))
    terminal.sendInput(sgr(0, 10, 3, true))
    await waitForRender()
    expect(runtime.surfaces.views.isEntered).toBe(false)
    expect(editorFocused).toBe(true)

    // Focus interactive right pane (row 0 is header banner -> right pane starts at row 1, action `Go` is at row 1 col 50)
    // -> wheel inside right pane does NOT scroll main stream; scrollbar drag works; blank click dismisses focus!
    const topBeforePane = screen.contentTail()!.top
    terminal.sendInput(sgr(0, 50, 1))
    terminal.sendInput(sgr(0, 50, 1, true))
    await waitForRender()
    expect(runtime.surfaces.focusedId).toBe('side')
    for (let i = 0; i < 6; i += 1) terminal.sendInput(sgr(65, 55, 3))
    await waitForRender()
    expect(screen.contentTail()!.top).toBe(topBeforePane)
    // Drag scrollbar in right pane (col 79, rows 2..6).
    terminal.sendInput(sgr(0, 79, 6))
    terminal.sendInput(sgr(32, 79, 2))
    terminal.sendInput(sgr(0, 79, 2, true))
    // Blank click in conversation stream releases right pane focus back to editor!
    terminal.sendInput(sgr(0, 10, 3))
    terminal.sendInput(sgr(0, 10, 3, true))
    await waitForRender()
    expect(runtime.surfaces.focusedId).toBeUndefined()
    expect(editorFocused).toBe(true)

    // Passive header pane does NOT contain wheel (wheeling over row 0 scrolls main conversation stream!).
    terminal.sendInput(sgr(64, 10, 0))
    await waitForRender()
    expect(screen.contentTail()!.top).toBeLessThan(topBeforePane)

    // Mounted SearchLine: blank click in conversation stream abandons search and focuses editor!
    const abandoned = vi.fn()
    screen.mountSearchLine({ prefix: '/', onChange: () => {}, onAccept: () => {}, onAbandon: abandoned })
    await waitForRender()
    terminal.sendInput(sgr(0, 10, 3))
    terminal.sendInput(sgr(0, 10, 3, true))
    await waitForRender()
    expect(abandoned).toHaveBeenCalledOnce()
    expect(editorFocused).toBe(true)

    // Stale disposer on setContentBlankDismissHandler does not clear a newer handler.
    const staleOff = runtime.setContentBlankDismissHandler?.({ canDismiss: () => false, dismiss: () => false })
    const liveOff = runtime.setContentBlankDismissHandler?.({ canDismiss: () => true, dismiss: () => true })
    staleOff?.()
    liveOff?.()

    // Main conversation stream scrollbar track click + drag on live TailScrollView!
    screen.followContent()
    await waitForRender()
    const tailTop = screen.contentTail()!.top
    expect(tailTop).toBeGreaterThan(0)
    // Rightmost column of content (before right pane of width 32 + 1 gap = col 46).
    const rightWidth = 32
    const barCol = 80 - rightWidth - 1 - 1
    terminal.sendInput(sgr(35, barCol, 2)) // hover wakes bar
    terminal.sendInput(sgr(0, barCol, 1)) // press near top of track -> jumps up!
    await waitForRender()
    expect(screen.contentTail()!.top).toBeLessThan(tailTop)
    terminal.sendInput(sgr(32, barCol, 12)) // drag down to bottom -> scrubs back down!
    terminal.sendInput(sgr(0, barCol, 12, true))
    await waitForRender()
    expect(screen.contentTail()!.top).toBeGreaterThan(0)

    // Inactive/hidden StableSlotHost returns undefined/false for beginDrag & containsWheel.
    const hiddenHost = (screen as unknown as { fixed: Map<string, MayflyPointerTarget & { hidden: boolean }> }).fixed.get('status.footer')!
    hiddenHost.hidden = true
    expect(hiddenHost.beginDrag?.(0, 0, 10, 1)).toBeUndefined()
    expect(hiddenHost.containsWheel?.(0, 0, 10, 1)).toBe(false)
    hiddenHost.hidden = false

    longContent.dispose()
    footerSlot.dispose()
    passiveHeader.dispose()
    rightReg.dispose()
    viewReg.dispose()
  })
})
