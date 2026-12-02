/**
 * Cross-layer integration tests driving raw SGR mouse, drag, wheel, and
 * Focus-In/Focus-Out escape sequences through the real Mayfly stack:
 * `startMayflyTerminal` (`TuiAltScreen` + `PointerRouter`) + `MayflyScreenService`
 * + `mountMayflySurfaceRenderer` + `ViewsLane` + `mountStatusFooter`
 * + `mountRemoteEditor` (`EditorExtensionRuntime` + `RemoteNotifications`)
 * + `mountRemoteCompletionDrawer` + `TranscriptController` + `RemoteBannerComponent`
 * + `mayflyOverlays` (`OverlayArm`, `decisionStrip`, `contentScroll`).
 *
 * Every click target is located from the live headless-xterm viewport grid
 * (`VtAltTerminal.activeRows()`), proving exact screen-cell agreement across
 * gutters, frames, borders, padding, lanes, dock, overlays, and virtual lists.
 *
 * @module @ephemeral-ai/mayfly/tests/core/mouse-integration
 */

import { Context } from '@deepseek-ai/cordis'
import { ui, type MayflyUiEvent } from '@ephemeral-ai/mayfly-ui'
import * as MayflyUiProvider from '@ephemeral-ai/mayfly-ui/provider'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountRemoteCompletionDrawer } from '../../src/app/completion-drawer.ts'
import { mountRemoteEditor } from '../../src/app/editor.ts'
import { RemoteBannerComponent } from '../../src/app/banner.ts'
import { MayflyComponentsService } from '../../src/core/components.ts'
import { contextHintTranslator, mountContextHintLocale } from '../../src/core/context-hint-locale.ts'
import { MayflyKeymapService } from '../../src/core/keymap.ts'
import { FOCUS_IN_SEQUENCE, FOCUS_OUT_SEQUENCE } from '../../src/core/mouse.ts'
import { MOUSE_MODE_SEQUENCES, POINTER_WHEEL_LINES } from '../../src/core/pointer-router.ts'
import { MayflyScreenService } from '../../src/core/screen.ts'
import { mountMayflySurfaceRenderer } from '../../src/core/surface-renderer.ts'
import { startMayflyTerminal, type MayflyTerminalRuntime } from '../../src/core/terminal.ts'
import * as ThemeDark from '../../src/core/theme-dark.ts'
import * as Frontend from '../../src/frontend/index.ts'
import type { TranscriptEntryModel } from '../../src/frontend/models.ts'
import { ThemeModelService } from '../../src/frontend/theme.ts'
import { INTERACTION_KEY_ACTIONS } from '../../src/interaction/key-definitions.ts'
import { TranscriptPresentationPolicy } from '../../src/transcript/presentation-policy.ts'
import { mountStatusFooter } from '../../src/transcript/status-rows.ts'
import { createTranscriptModel, TranscriptController } from '../../src/transcript/transcript-model.ts'
import { waitForRender } from './fake-terminal.ts'
import { VtAltTerminal, type VtCell } from './vt-alt-terminal.ts'
import type { MayflySemanticColors } from '../../src/core/types.ts'

/** Encode a 0-based `(x, y)` cell as an SGR 1006 mouse sequence (`1`-based wire coords). */
function sgr(button: number, x: number, y: number, release = false): string {
  return `\x1b[<${String(button)};${String(x + 1)};${String(y + 1)}${release ? 'm' : 'M'}`
}

/** Send an SGR all-motion hover report (`button = 35`) at 0-based screen cell `(x, y)`. */
function moveAt(terminal: VtAltTerminal, x: number, y: number): void {
  terminal.sendInput(sgr(35, x, y, false))
}

/** Parse the live theme's `selectedBg` truecolor SGR open escape and packed 24-bit xterm RGB integer. */
function selectedBgInfo(colors: Pick<MayflySemanticColors, 'selectedBg'>): { readonly open: string, readonly rgb: number } {
  const sample = colors.selectedBg('\0')
  const pivot = sample.indexOf('\0')
  const open = pivot > 0 ? sample.slice(0, pivot) : '\x1b[4m'
  const match = /\x1b\[48;2;(\d+);(\d+);(\d+)m/u.exec(open)
  if (match === null) throw new Error(`Expected truecolor selectedBg escape, got: ${JSON.stringify(open)}`)
  const rgb = (Number(match[1]) << 16) | (Number(match[2]) << 8) | Number(match[3])
  return { open, rgb }
}

/** Parse the live theme's `primary` truecolor foreground SGR open escape and packed 24-bit xterm RGB integer. */
function primaryFgInfo(colors: Pick<MayflySemanticColors, 'primary'>): { readonly open: string, readonly rgb: number } {
  const sample = colors.primary('\0')
  const pivot = sample.indexOf('\0')
  const open = pivot > 0 ? sample.slice(0, pivot) : ''
  const match = /\x1b\[38;2;(\d+);(\d+);(\d+)m/u.exec(open)
  if (match === null) throw new Error(`Expected truecolor primary escape, got: ${JSON.stringify(open)}`)
  const rgb = (Number(match[1]) << 16) | (Number(match[2]) << 8) | Number(match[3])
  return { open, rgb }
}

/** Return sorted 0-based columns on `row` whose xterm cell is bold + inverse + `primary` foreground (pill hover). */
function primaryPillHoverColsOnRow(cells: readonly (readonly VtCell[])[], row: number, primaryRgb: number): number[] {
  const line = cells[row] ?? []
  const cols: number[] = []
  for (let x = 0; x < line.length; x += 1) {
    const cell = line[x]!
    if ((cell.attrs & 1) !== 0 && (cell.attrs & 32) !== 0 && cell.fgMode !== 0 && cell.fg === primaryRgb) cols.push(x)
  }
  return cols
}

/** Return sorted 0-based columns on `row` whose xterm cell carries `rgb` as its background color. */
function bgColsOnRow(cells: readonly (readonly VtCell[])[], row: number, rgb: number): number[] {
  const line = cells[row] ?? []
  const cols: number[] = []
  for (let x = 0; x < line.length; x += 1) {
    const cell = line[x]!
    if (cell.bgMode !== 0 && cell.bg === rgb) cols.push(x)
  }
  return cols
}

/** Build a contiguous 0-based integer column range `[start, end)` for exact hover assertions. */
function rangeCols(start: number, end: number): number[] {
  return Array.from({ length: Math.max(0, end - start) }, (_, idx) => start + idx)
}

/** Send a stationary left click (press + release) at 0-based screen cell `(x, y)`. */
function clickAt(terminal: VtAltTerminal, x: number, y: number, modifiers = 0): void {
  terminal.sendInput(sgr(0 | modifiers, x, y, false))
  terminal.sendInput(sgr(0 | modifiers, x, y, true))
}

/** Send a left-button drag from `(x1, y1)` through `(x2, y2)` and release at `(x2, y2)`. */
function dragAcross(terminal: VtAltTerminal, x1: number, y1: number, x2: number, y2: number, modifiers = 0): void {
  terminal.sendInput(sgr(0 | modifiers, x1, y1, false))
  const midX = x1 === x2 ? x1 : x1 + Math.sign(x2 - x1)
  terminal.sendInput(sgr(32 | modifiers, midX, y1, false))
  terminal.sendInput(sgr(32 | modifiers, x2, y2, false))
  terminal.sendInput(sgr(0 | modifiers, x2, y2, true))
}

/** Send a vertical wheel notch at 0-based screen cell `(x, y)`. */
function wheelAt(terminal: VtAltTerminal, direction: 'up' | 'down', x: number, y: number): void {
  terminal.sendInput(sgr(direction === 'up' ? 64 : 65, x, y, false))
}

/** Locate the first 0-based `(x, y)` occurrence of `needle` inside rendered VT rows. */
function findText(rows: readonly string[], needle: string, fromRow = 0): { readonly x: number, readonly y: number } {
  for (let y = fromRow; y < rows.length; y += 1) {
    const x = rows[y]!.indexOf(needle)
    if (x >= 0) return { x, y }
  }
  throw new Error(`Could not find "${needle}" in screen:\n${rows.map((r, i) => `${String(i).padStart(2, '0')}: ${r}`).join('\n')}`)
}

/** Extract all base64-decoded OSC 52 clipboard writes emitted to `terminal.written`. */
function copiedOsc52(terminal: VtAltTerminal): string[] {
  const matches = [...terminal.output.matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)\x07/gu)]
  return matches.map(match => Buffer.from(match[1]!, 'base64').toString('utf8'))
}

interface FullStack {
  readonly ctx: Context
  readonly vt: VtAltTerminal
  readonly runtime: MayflyTerminalRuntime
  readonly screen: MayflyScreenService
  readonly flush: () => Promise<string[]>
  readonly dispose: () => Promise<void>
}

async function bootFullStack(columns = 80, rows = 24, options: { readonly outputOptimizer?: boolean } = {}): Promise<FullStack> {
  const ctx = new Context()
  const vt = new VtAltTerminal(columns, rows)
  const runtime = startMayflyTerminal(vt, { screenMode: 'alternate', ...(options.outputOptimizer === true ? { outputOptimizer: true } : {}) })
  await ctx.plugin(MayflyUiProvider)
  await ctx.plugin(Frontend)
  await ctx.plugin(ThemeModelService)
  await ctx.plugin(ThemeDark)
  mountContextHintLocale(ctx, runtime.requestRender)
  new MayflyKeymapService(ctx)
  await ctx.plugin(MayflyScreenService, runtime)
  await ctx.plugin(MayflyComponentsService, { theme: ctx.mayflyTheme, tui: runtime.tui })
  mountMayflySurfaceRenderer(
    ctx as Parameters<typeof mountMayflySurfaceRenderer>[0],
    runtime,
    contextHintTranslator(ctx),
    ctx.get('mayflyUiImages'),
  )
  const flush = async (): Promise<string[]> => {
    await Promise.resolve()
    runtime.requestRender(true)
    await waitForRender()
    return vt.activeRows()
  }
  return {
    ctx,
    vt,
    runtime,
    screen: ctx.mayflyScreen,
    flush,
    dispose: async () => {
      await ctx.fiber.dispose()
      await runtime.stop()
      vt.dispose()
    },
  }
}

describe('cross-layer mouse integration', () => {
  const stacks: FullStack[] = []
  let savedTmux: string | undefined

  beforeEach(() => {
    savedTmux = process.env.TMUX
    delete process.env.TMUX
  })

  afterEach(async () => {
    while (stacks.length > 0) await stacks.pop()!.dispose()
    if (savedTmux === undefined) delete process.env.TMUX
    else process.env.TMUX = savedTmux
    vi.useRealTimers()
  })

  async function mountStack(columns = 80, rows = 24, options: { readonly outputOptimizer?: boolean } = {}): Promise<FullStack> {
    const stack = await bootFullStack(columns, rows, options)
    stacks.push(stack)
    return stack
  }

  it('routes status.footer views/<id> clicks through AdmissionRow & ViewsLane and translates ViewsGutterPanel 1-col inset', async () => {
    const stack = await mountStack(80, 24)
    const { ctx, vt, runtime, screen, flush } = stack

    // Mount real status footer + real editor so focus can move between editor and views.
    mountStatusFooter(ctx, screen)
    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    // Non-view status item (must stay non-clickable in StatusFooterSlotHost).
    const statusReg = ctx.mayflyStatus.register({ id: 'model', priority: 50, band: 'right' }, ui.text('deepseek-chat', { tone: 'muted' }))

    // Two real views panes with interactive lists/confirm actions.
    const taskEvents: MayflyUiEvent[] = []
    const agentEvents: MayflyUiEvent[] = []
    const tasksPane = ctx.mayflyPanes.register(
      {
        id: 'tasks',
        placement: 'views',
        priority: 10,
        onEvent: { action: async event => { taskEvents.push(event); return { kind: 'completed' } } },
      },
      ui.list({
        id: 'task-list',
        role: 'choose',
        items: Array.from({ length: 10 }, (_, idx) => ({ id: `task-${String(idx)}`, label: `TaskItem-${String(idx)}` })),
      }),
    )
    tasksPane.setSummary({ node: ui.text('Tasks (10)') })
    const agentsPane = ctx.mayflyPanes.register(
      {
        id: 'agents',
        placement: 'views',
        priority: 20,
        onEvent: { action: async event => { agentEvents.push(event); return { kind: 'completed' } } },
      },
      ui.stack.column([
        ui.text('Agent roster'),
        ui.actions({
          id: 'agent-actions',
          items: [{ id: 'stop-agent', label: 'StopWorker', confirm: { title: 'Stop this worker?' } }],
        }),
      ]),
    )
    agentsPane.setSummary({ node: ui.text('Agents (1)') })

    let grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(false)

    // 1. Clicking non-view right-band status item ('deepseek-chat') does NOT enter views.
    const modelPos = findText(grid, 'deepseek-chat')
    clickAt(vt, modelPos.x + 2, modelPos.y)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(false)

    // 2. Focus-In window activation guard swallows footer view chip click without entering.
    const tasksChip0 = findText(grid, 'Tasks (10)')
    vt.sendInput(FOCUS_IN_SEQUENCE)
    clickAt(vt, tasksChip0.x + 1, tasksChip0.y)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(false)

    // Wait past 350ms window-activation guard.
    await new Promise(resolve => setTimeout(resolve, 370))

    // 3. Click 'Tasks (10)' chip in real status.footer -> enters 'tasks' view!
    clickAt(vt, tasksChip0.x + 2, tasksChip0.y)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(true)
    expect(runtime.surfaces.views.active).toBe('tasks')
    expect(runtime.surfaces.focusedId).toBe('@views')

    // Verify underline row exists directly below the footer chip row, and clicking blank space
    // on the underline row under inactive 'Agents (1)' does NOT spuriously switch views!
    const agentsChipOpen = findText(grid, 'Agents (1)')
    expect(grid[agentsChipOpen.y + 1]).toContain('━')
    clickAt(vt, agentsChipOpen.x + 2, agentsChipOpen.y + 1)
    grid = await flush()
    expect(runtime.surfaces.views.active).toBe('tasks')

    // 4. Inside ViewsGutterPanel: col 0 is the 1-col GutterComponent margin (ignored),
    // while clicking exact painted text of 'TaskItem-1' selects task-1!
    const task1Pos = findText(grid, 'TaskItem-1')
    clickAt(vt, 0, task1Pos.y)
    await flush()
    expect(taskEvents).toHaveLength(0)

    clickAt(vt, task1Pos.x + 1, task1Pos.y)
    await flush()
    expect(taskEvents.some(e => e.kind === 'selection-accept' && e.selectedIds[0] === 'task-1')).toBe(true)

    // Wheel down over ViewsGutterPanel scrolls the task list.
    const beforeScroll = grid.join('\n')
    wheelAt(vt, 'down', task1Pos.x, task1Pos.y)
    wheelAt(vt, 'down', task1Pos.x, task1Pos.y)
    grid = await flush()
    expect(grid.join('\n')).not.toBe(beforeScroll)

    // 5. Click 'Agents (1)' chip in footer -> switches active view to 'agents'!
    const agentsChip = findText(grid, 'Agents (1)')
    clickAt(vt, agentsChip.x + 1, agentsChip.y)
    grid = await flush()
    expect(runtime.surfaces.views.active).toBe('agents')

    // 6. Click 'StopWorker' button inside agents view -> opens confirmation decisionStrip!
    const stopBtn = findText(grid, 'StopWorker')
    clickAt(vt, stopBtn.x + 1, stopBtn.y)
    grid = await flush()
    expect(grid.some(row => row.includes('Stop this worker?'))).toBe(true)
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(true)

    // While confirmation is open, clicking 'Tasks (10)' chip MUST NOT switch views!
    const tasksChipLocked = findText(grid, 'Tasks (10)')
    clickAt(vt, tasksChipLocked.x + 1, tasksChipLocked.y)
    grid = await flush()
    expect(runtime.surfaces.views.active).toBe('agents')
    expect(grid.some(row => row.includes('Stop this worker?'))).toBe(true)

    // Click 'y yes' hint inside decisionStrip -> confirms action and closes confirmation!
    const yesHint = findText(grid, 'y yes')
    clickAt(vt, yesHint.x + 1, yesHint.y)
    grid = await flush()
    expect(agentEvents.some(e => e.kind === 'activate' && e.actionId === 'stop-agent')).toBe(true)
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(false)

    // 7. Click active 'Agents (1)' chip again -> leaves views lane & restores editor focus!
    const agentsChipLeave = findText(grid, 'Agents (1)')
    clickAt(vt, agentsChipLeave.x + 1, agentsChipLeave.y)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(false)
    expect(editorHandle.extensions.focused).toBe(true)

    tasksPane.dispose()
    agentsPane.dispose()
    statusReg.dispose()
    editorHandle.dispose()
  })

  it('fires NotificationLine chip, toggle, and mode-key clicks while keeping mayfly.pane.notification non-focusable and notices drag-selectable', async () => {
    const stack = await mountStack(100, 24)
    const { ctx, vt, runtime, screen, flush } = stack

    const copiedRows: string[] = []
    const newMessages = vi.fn()
    const toggleAgent = vi.fn()
    ctx.on('mayfly/request-new-messages', newMessages)
    ctx.on('mayfly/request-toggle-agent-view', toggleAgent)

    // Mount real TranscriptController with a collapsed turn + assistant answer.
    const transcript = new TranscriptController({
      t: (key) => key,
      queued: () => [],
      focusMode: mode => { ctx.emit('mayfly/focus-mode-changed', mode) },
      focusRow: row => { ctx.emit('mayfly/focus-row-changed', row) },
      rows: {
        copy: (text) => { copiedRows.push(text) },
        open: () => {},
        queued: () => {},
      },
    })
    const userEntry = (turn: number, text: string): TranscriptEntryModel => ({
      id: `user:${String(turn)}`, kind: 'transcript-user', seq: turn * 10, updatedSeq: turn * 10, turn, text, attachments: [],
    })
    const toolEntry = (id: string, turn: number): TranscriptEntryModel => ({
      id, kind: 'transcript-tool', seq: turn * 10 + 1, updatedSeq: turn * 10 + 1, turn, step: 1, callId: id,
      name: 'bash', family: 'command', activity: 'commands', detail: 'echo hello', arguments: '{}', startedAt: 1_000,
      terminal: { command: 'echo hello', exitCode: 0, output: 'hello' },
      result: { text: 'hello', isError: false, endedAt: 2_000 },
    } as unknown as TranscriptEntryModel)
    const answerEntry = (turn: number, text: string): TranscriptEntryModel => ({
      id: `assistant:${String(turn)}`, kind: 'transcript-assistant', seq: turn * 10 + 2, updatedSeq: turn * 10 + 2, turn, step: 2, text, streaming: false,
    })

    const model = createTranscriptModel('sess-1', [
      userEntry(1, 'Inspect files'),
      toolEntry('tc1', 1),
      answerEntry(1, 'Final answer for copy check.'),
    ], false, 1, [{ turn: 1, startedAt: 1_000, endedAt: 3_000, outcome: 'completed' } as never])
    transcript.setView('main', model)
    transcript.show('main')
    transcript.attach(screen)

    // Mount real RemoteEditor (which owns real RemoteNotifications -> mayfly.pane.notification).
    let toggleHint: string | undefined = 'Ctrl+P main · Ctrl+L close'
    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    }, () => ({ toggle: toggleHint }))

    // Publish tail chip + keep toggle visible in prompt mode.
    ctx.emit('mayfly/content-tail-changed', 'Back to bottom · End')
    let grid = await flush()

    // 1. Click 'notification.chip' ('Back to bottom · End') -> emits request-new-messages, never focuses pane!
    const chipPos = findText(grid, 'Back to bottom')
    clickAt(vt, chipPos.x + 2, chipPos.y)
    await flush()
    expect(newMessages).toHaveBeenCalledTimes(1)
    expect(runtime.surfaces.focusedId).toBeUndefined()
    expect(editorHandle.extensions.focused).toBe(true)

    // 2. Click 'notification.toggle' ('Ctrl+P main') -> emits request-toggle-agent-view, never focuses pane!
    const togglePos = findText(grid, 'Ctrl+P main')
    clickAt(vt, togglePos.x + 2, togglePos.y)
    await flush()
    expect(toggleAgent).toHaveBeenCalledTimes(1)
    expect(runtime.surfaces.focusedId).toBeUndefined()

    // 3. Notice prose carries NO child id -> drag-selecting across notice text copies via TuiAltScreen OSC 52!
    ctx.emit('mayfly/content-tail-changed', undefined)
    toggleHint = undefined
    editorHandle.refresh()
    editorHandle.notice.set('NoticeProseSelectable', 'success')
    grid = await flush()
    const noticePos = findText(grid, 'NoticeProseSelectable')
    const oscBefore = copiedOsc52(vt).length
    dragAcross(vt, noticePos.x, noticePos.y, noticePos.x + 10, noticePos.y)
    await flush()
    const copiedAfter = copiedOsc52(vt).slice(oscBefore)
    expect(copiedAfter.some(text => text.includes('NoticeProse'))).toBe(true)
    expect(runtime.surfaces.focusedId).toBeUndefined()

    // 4. Focus conversation stream -> NotificationLine shows clickable mode keys!
    expect(screen.focusConversation()).toBe(true)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)

    // Click 'c copy' (`notification.key.copy`) -> copies focused transcript row!
    const copyKeyPos = findText(grid, 'c copy')
    clickAt(vt, copyKeyPos.x + 1, copyKeyPos.y)
    await flush()
    expect(copiedRows.length).toBeGreaterThan(0)
    expect(copiedRows[0]).toContain('Final answer for copy check.')
    expect(runtime.surfaces.focusedId).toBeUndefined()

    // Click 'Esc/q back' (`notification.key.back`) -> leaves conversation back to prompt!
    const backKeyPos = findText(grid, 'Esc/q back')
    clickAt(vt, backKeyPos.x + 1, backKeyPos.y)
    await flush()
    expect(editorHandle.extensions.focused).toBe(true)
    expect(runtime.surfaces.focusedId).toBeUndefined()

    editorHandle.dispose()
    transcript.dispose()
  })

  it('enforces OverlayArm pointer swallow, dirty-form backdrop confirmation + decisionStrip hint click, and contentScroll passthrough', async () => {
    const stack = await mountStack(80, 24)
    const { ctx, vt, screen, flush } = stack

    // Mount background transcript so contentScroll passthrough has selectable prose.
    const transcript = new TranscriptController({
      t: (key) => key,
      queued: () => [],
    })
    transcript.setView('main', createTranscriptModel('sess-bg', [
      { id: 'user:1', kind: 'transcript-user', seq: 1, updatedSeq: 1, turn: 1, text: 'Question', attachments: [] },
      { id: 'assistant:1', kind: 'transcript-assistant', seq: 2, updatedSeq: 2, turn: 1, step: 1, text: 'BackgroundTranscriptSelectable prose line.', streaming: false },
    ], false, 1))
    transcript.show('main')
    transcript.attach(screen)
    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    // 1. Armed capturing overlay with a dirtyable form + action button.
    const overlayEvents: MayflyUiEvent[] = []
    let closed = false
    const formOverlay = ctx.mayflyOverlays.open(
      {
        id: 'armed-form',
        title: 'Edit Profile',
        capturing: true,
        dismissible: true,
        dismissal: 'confirm-dirty',
        armMs: 120,
        width: 50,
        maxHeight: 12,
        onEvent: {
          action: async event => {
            overlayEvents.push(event)
            if (event.kind === 'dismiss') {
              closed = true
              formOverlay.dispose()
              return { kind: 'cancelled' }
            }
            return { kind: 'completed' }
          },
        },
      },
      ui.stack.column([
        ui.form({
          id: 'profile',
          fields: [{ kind: 'toggle', id: 'enabled', label: 'EnableFlag', value: false }],
        }),
        ui.actions({
          id: 'acts',
          items: [{ id: 'save', label: 'SaveNow' }],
        }),
      ]),
    )

    let grid = await flush()

    // While armed: clicking SaveNow AND clicking outside backdrop are BOTH swallowed!
    const savePosArmed = findText(grid, 'SaveNow')
    clickAt(vt, savePosArmed.x + 1, savePosArmed.y)
    clickAt(vt, 1, 0)
    grid = await flush()
    expect(overlayEvents).toHaveLength(0)
    expect(closed).toBe(false)

    // Wait for OverlayArm window to elapse.
    await new Promise(resolve => setTimeout(resolve, 150))
    grid = await flush()

    // Click toggle field -> dirties form!
    const flagPos = findText(grid, 'EnableFlag')
    clickAt(vt, flagPos.x + 1, flagPos.y)
    grid = await flush()
    expect(ctx.mayflyUiInteraction.get('overlay', 'armed-form')?.dirty).toBe(true)

    // Click backdrop outside overlay -> requestBackdropClose() opens confirmation decisionStrip instead of closing!
    clickAt(vt, 0, 0)
    grid = await flush()
    expect(closed).toBe(false)
    expect(grid.some(row => row.includes('Discard unsaved changes?'))).toBe(true)

    // Click 'n no' hint inside decisionStrip -> cancels confirmation, stays on dirty form!
    const noHint = findText(grid, 'n no')
    clickAt(vt, noHint.x + 1, noHint.y)
    grid = await flush()
    expect(closed).toBe(false)
    expect(grid.some(row => row.includes('EnableFlag'))).toBe(true)

    // Click backdrop again -> reopens confirmation -> click 'y yes' hint -> closes overlay!
    clickAt(vt, 0, 0)
    grid = await flush()
    const yesHint = findText(grid, 'y yes')
    clickAt(vt, yesHint.x + 1, yesHint.y)
    grid = await flush()
    expect(closed).toBe(true)

    // 2. Editor-slot contentScroll overlay (like approval/plan card): transcript stays drag-selectable
    // and outside clicks NEVER dismiss it!
    let approvalDismissed = false
    const approvalOverlay = ctx.mayflyOverlays.open(
      {
        id: 'approval-card',
        presentation: 'editor',
        capturing: true,
        dismissible: false,
        contentScroll: true,
        onEvent: {
          action: async event => {
            if (event.kind === 'dismiss') approvalDismissed = true
            return { kind: 'completed' }
          },
        },
      },
      ui.surface({
        chrome: 'lane',
        title: 'Approve command',
        child: ui.actions({ id: 'approve-acts', items: [{ id: 'allow', label: 'AllowOnce' }] }),
      }),
    )
    grid = await flush()
    const bgPos = findText(grid, 'BackgroundTranscriptSelectable')
    const oscBefore = copiedOsc52(vt).length
    dragAcross(vt, bgPos.x, bgPos.y, bgPos.x + 15, bgPos.y)
    await flush()
    expect(approvalDismissed).toBe(false)
    expect(copiedOsc52(vt).slice(oscBefore).some(text => text.includes('BackgroundTrans'))).toBe(true)

    approvalOverlay.dispose()
    editorHandle.dispose()
    transcript.dispose()
  })

  it('positions editor cursor at exact (col = 2 + charIndex, row) inside flush double-rule EditorExtensionRuntime, handles drag-select, extension actions, and CompletionDrawer', async () => {
    const stack = await mountStack(80, 24)
    const { ctx, vt, screen, flush } = stack

    // Register an editor extension with a clickable modifier action button.
    const extActions: MayflyUiEvent[] = []
    const extReg = ctx.mayflyEditorExtensions.register(
      {
        id: 'mouse-ext',
        onEvent: { action: async event => { extActions.push(event); return { kind: 'completed' } } },
      },
      {
        actions: [{ id: 'run-ext', label: 'RunExtTool', key: 'alt+r' }],
      },
    )

    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })
    const drawerHandle = mountRemoteCompletionDrawer(ctx, screen, editorHandle.editor, ctx.mayflyTheme.colors, ctx.mayflyComponents)

    // Provide slash completions via autocomplete provider.
    editorHandle.editor.setAutocompleteProvider({
      triggerCharacters: ['/'],
      getSuggestions: async (lines, cursorLine, cursorCol) => {
        const before = (lines[cursorLine] ?? '').slice(0, cursorCol)
        if (!before.startsWith('/')) return null
        return {
          prefix: before,
          items: [
            { value: '/help', label: '/help', description: 'Show help' },
            { value: '/settings', label: '/settings', description: 'Open settings' },
            { value: '/status', label: '/status', description: 'Show status' },
          ],
        }
      },
      applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
        const current = lines[cursorLine] ?? ''
        const head = current.slice(0, Math.max(0, cursorCol - prefix.length)) + item.value
        return { lines: lines.map((line, idx) => idx === cursorLine ? head + current.slice(cursorCol) : line), cursorLine, cursorCol: head.length }
      },
    })

    // 1. Place multiline text into editor and verify flush double-rule geometry + exact (col = 2 + charIndex, row) clicks.
    editorHandle.editor.setText('alpha beta gamma\nsecond line here')
    let grid = await flush()

    const alphaPos = findText(grid, 'alpha beta gamma')
    const secondPos = findText(grid, 'second line here')
    expect(alphaPos.x).toBe(2)
    expect(secondPos.x).toBe(2)
    expect(grid[alphaPos.y]!.slice(0, 2)).toBe('> ')
    expect(grid[alphaPos.y - 1]).toBe('─'.repeat(80))
    expect(grid[secondPos.y + 1]).toBe('─'.repeat(80))
    for (let row = alphaPos.y - 1; row <= secondPos.y + 1; row += 1) {
      expect(grid[row]).not.toMatch(/[╭╮╰╯│]/u)
    }

    // Click directly on 'b' of 'beta' (col = 2 + 6 on line 0)
    clickAt(vt, 2 + 6, alphaPos.y)
    await flush()
    expect(editorHandle.editor.caretOffset()).toBe(6)

    // Click directly on 'l' of 'line' on row 1 (col = 2 + 7 -> offset 17 + 7 = 24)
    clickAt(vt, 2 + 7, secondPos.y)
    await flush()
    expect(editorHandle.editor.caretOffset()).toBe('alpha beta gamma\n'.length + 7)

    // 2. Unfocus editor (move focus elsewhere), then click directly on 'g' of 'gamma' (col = 2 + 11):
    // must BOTH restore editor focus AND place caret at offset 11!
    screen.setFocus(null)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)
    const alphaUnfocused = findText(grid, 'alpha beta gamma')
    expect(alphaUnfocused.x).toBe(2)
    clickAt(vt, 2 + 11, alphaUnfocused.y)
    await flush()
    expect(editorHandle.extensions.focused).toBe(true)
    expect(editorHandle.editor.caretOffset()).toBe(11)

    // 3. Drag-select across text inside the editor prompt ('selectable' handoff -> TuiAltScreen OSC 52 copy!).
    const oscBefore = copiedOsc52(vt).length
    dragAcross(vt, alphaPos.x, alphaPos.y, alphaPos.x + 9, alphaPos.y)
    await flush()
    expect(copiedOsc52(vt).slice(oscBefore).some(text => text.includes('alpha beta'))).toBe(true)

    // 4. Click extension action button ('RunExtTool') inside the compiled editor shell!
    const extBtn = findText(grid, 'RunExtTool')
    clickAt(vt, extBtn.x + 1, extBtn.y)
    await flush()
    expect(extActions.some(e => e.kind === 'activate' && e.actionId === 'run-ext')).toBe(true)

    // 5. Open CompletionDrawer with '/', verify flush arrow (col 0) & label alignment (col 2), wheel down, then click '/settings'!
    editorHandle.editor.setText('')
    vt.sendInput('/')
    await waitForRender()
    grid = await flush()
    expect(editorHandle.editor.isShowingAutocomplete()).toBe(true)

    const helpItem = findText(grid, '/help')
    const settingsItem = findText(grid, '/settings')
    expect(helpItem.x).toBe(2)
    expect(settingsItem.x).toBe(2)
    expect(grid[helpItem.y]!.slice(0, 2)).toBe('→ ')
    expect(grid[helpItem.y]).not.toContain('│')
    expect(grid[settingsItem.y]).not.toContain('│')
    wheelAt(vt, 'down', settingsItem.x, settingsItem.y)
    await flush()
    expect(editorHandle.editor.completion()?.index).toBe(1)

    clickAt(vt, settingsItem.x + 1, settingsItem.y)
    grid = await flush()
    expect(editorHandle.editor.isShowingAutocomplete()).toBe(false)
    expect(editorHandle.editor.getText()).toBe('/settings')

    // 6. Reopen CompletionDrawer, then click outside on the top row -> dismisses drawer cleanly!
    editorHandle.editor.setText('')
    vt.sendInput('/')
    await waitForRender()
    await flush()
    expect(editorHandle.editor.isShowingAutocomplete()).toBe(true)
    clickAt(vt, 5, 1)
    await flush()
    expect(editorHandle.editor.isShowingAutocomplete()).toBe(false)

    drawerHandle.dispose()
    editorHandle.dispose()
    extReg.dispose()
  })

  it('toggles folded blocks in TranscriptView inside TailScrollView while preserving drag-select & copy and wheel scrolling', async () => {
    const stack = await mountStack(80, 22)
    const { ctx, vt, runtime, screen, flush } = stack

    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    const presentation = new TranscriptPresentationPolicy()
    const transcript = new TranscriptController({
      presentation,
      t: (key, values) => {
        if (values === undefined) return key
        return key.replace(/\{(\w+)\}/gu, (_, name: string) => String(values[name] ?? ''))
      },
      queued: () => [],
    })

    const longPrompt = Array.from({ length: 8 }, (_, idx) => `PromptLine-${String(idx + 1)}`).join('\n')
    const longAnswer = Array.from({ length: 120 }, (_, idx) => `Paragraph ${String(idx + 1)}: DetailedAnswerProseToken_${String(idx + 1)} explaining how lazy virtual rows wrap across multiple terminal lines cleanly.`).join('\n\n')
    const makeTool = (id: string, turn: number, name: string, detail: string, output: string): TranscriptEntryModel => ({
      id, kind: 'transcript-tool', seq: turn * 10 + 1, updatedSeq: turn * 10 + 1, turn, step: 1, callId: id,
      name, family: 'command', activity: 'commands', detail, arguments: '{}', startedAt: turn * 1_000,
      terminal: { command: detail, exitCode: 0, output },
      result: { text: output, isError: false, endedAt: turn * 1_000 + 500 },
    } as unknown as TranscriptEntryModel)
    const model = createTranscriptModel('sess-scroll', [
      { id: 'user:1', kind: 'transcript-user', seq: 10, updatedSeq: 10, turn: 1, text: longPrompt, attachments: [] },
      makeTool('tc1', 1, 'bash', 'cat src/index.ts', 'line1\nline2\nline3\nline4\nline5\nline6'),
      { id: 'assistant:1', kind: 'transcript-assistant', seq: 12, updatedSeq: 12, turn: 1, step: 2, text: longAnswer, streaming: false },
      { id: 'user:2', kind: 'transcript-user', seq: 20, updatedSeq: 20, turn: 2, text: 'Second turn question', attachments: [] },
      makeTool('tc2', 2, 'bash', 'echo hello', 'verbose-tool-output-2\ntail-line-2\ntail-line-3\ntail-line-4\ntail-line-5'),
      { id: 'assistant:2', kind: 'transcript-assistant', seq: 22, updatedSeq: 22, turn: 2, step: 2, text: 'SelectableTailProse final summary.', streaming: false },
    ], false, 1, [
      { turn: 1, startedAt: 1_000, endedAt: 3_000, outcome: 'completed' } as never,
      { turn: 2, startedAt: 4_000, endedAt: 5_000, outcome: 'completed' } as never,
    ])
    transcript.setView('main', model)
    transcript.show('main')
    transcript.attach(screen)

    let grid = await flush()

    // 1. Standard tier: Turn 2 sits below a 120-paragraph lazy Markdown answer. Standard shows
    // the last 3 lines of settled Bash output (`tail-line-3`..`tail-line-5`) and hides earlier
    // lines (`verbose-tool-output-2`) until expanded. Clicking Turn 2's `▾` disclosure glyph
    // expands Turn 2 from standard (`Ctrl+O to expand`) to verbose (shows `verbose-tool-output-2`),
    // proving live FrameClampedContainer span heights after prepareRows, and enters Ctrl+X
    // conversation selection on that turn header!
    expect(grid.some(row => row.includes('Ctrl+O to expand'))).toBe(true)
    expect(grid.some(row => row.includes('tail-line-5'))).toBe(true)
    expect(grid.some(row => row.includes('verbose-tool-output-2'))).toBe(false)
    const expandedGlyph = findText(grid, '▾ ')
    clickAt(vt, expandedGlyph.x, expandedGlyph.y)
    grid = await flush()
    expect(grid.some(row => row.includes('verbose-tool-output-2'))).toBe(true)
    expect(grid.some(row => row.includes('Ctrl+O to expand'))).toBe(false)
    expect(editorHandle.extensions.focused).toBe(false)

    // Clicking `▾` again folds Turn 2 back from verbose to standard!
    const verboseGlyph = findText(grid, '▾ ')
    clickAt(vt, verboseGlyph.x, verboseGlyph.y)
    grid = await flush()
    expect(grid.some(row => row.includes('verbose-tool-output-2'))).toBe(false)
    expect(grid.some(row => row.includes('Ctrl+O to expand'))).toBe(true)
    expect(editorHandle.extensions.focused).toBe(false)

    // Clicking the editor frame cleanly leaves conversation focus back to the prompt!
    const editorPrompt = findText(grid, '> ')
    clickAt(vt, editorPrompt.x + 2, editorPrompt.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(true)

    // 2. Compact tier: Turn 2 folds into a single `▸` process-title row (hiding Bash completely).
    // Clicking anywhere on the collapsed `▸` row expands it to `▾` + verbose output and enters Ctrl+X mode;
    // clicking `▾` collapses back to `▸`!
    presentation.apply({ transcriptView: 'compact' })
    transcript.refreshPresentationPolicy()
    grid = await flush()
    expect(grid.some(row => row.includes('▸ '))).toBe(true)
    expect(grid.some(row => row.includes('Bash(echo hello)'))).toBe(false)

    const collapsedTurn2 = findText(grid, '▸ ')
    clickAt(vt, collapsedTurn2.x + 4, collapsedTurn2.y)
    grid = await flush()
    expect(grid.some(row => row.includes('▾ '))).toBe(true)
    expect(grid.some(row => row.includes('Bash(echo hello)'))).toBe(true)
    expect(grid.some(row => row.includes('verbose-tool-output-2'))).toBe(true)
    expect(editorHandle.extensions.focused).toBe(false)

    const openCompactGlyph = findText(grid, '▾ ')
    clickAt(vt, openCompactGlyph.x, openCompactGlyph.y)
    grid = await flush()
    expect(grid.some(row => row.includes('▸ '))).toBe(true)
    expect(grid.some(row => row.includes('Bash(echo hello)'))).toBe(false)
    expect(editorHandle.extensions.focused).toBe(false)

    // 3. Drag-selecting expanded assistant prose hands straight off to TuiAltScreen OSC 52 copy!
    const prosePos = findText(grid, 'SelectableTailProse')
    const oscBefore = copiedOsc52(vt).length
    dragAcross(vt, prosePos.x, prosePos.y, prosePos.x + 14, prosePos.y)
    await flush()
    expect(copiedOsc52(vt).slice(oscBefore).some(text => text.includes('SelectableTail'))).toBe(true)

    // 4. Wheel up over transcript scrolls TailScrollView up by POINTER_WHEEL_LINES per notch!
    const topBefore = runtime.contentTail()!.top
    expect(topBefore).toBeGreaterThan(0)
    wheelAt(vt, 'up', 10, 4)
    await flush()
    expect(runtime.contentTail()!.top).toBe(Math.max(0, topBefore - POINTER_WHEEL_LINES))

    // 5. Scroll to very top so Turn 1's folded prompt (`▸ ... more lines`) is visible, then click it to expand!
    screen.scrollContentTo(0)
    grid = await flush()
    const morePromptPos = findText(grid, 'more lines')
    clickAt(vt, morePromptPos.x + 1, morePromptPos.y)
    grid = await flush()
    expect(grid.some(row => row.includes('PromptLine-8'))).toBe(true)

    editorHandle.dispose()
    transcript.dispose()
  })

  it('clicks launch splash recent sessions through RemoteBannerComponent and enforces mouse modes, Focus-Out, Shift bypass, and malformed SGR swallowing', async () => {
    const stack = await mountStack(90, 26)
    const { ctx, vt, screen, flush } = stack

    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    const selectedRecent: number[] = []
    const banner = new RemoteBannerComponent(
      ctx.mayflyTheme.colors,
      ctx.mayflyComponents,
      () => ({
        ref: undefined,
        cwd: '/work/mayfly',
        title: undefined,
        model: undefined,
        provider: undefined,
        mode: undefined,
        status: undefined,
        contextTokens: 0,
        contextWindow: undefined,
        active: false,
        phase: 'idle',
        queue: [],
      }),
      {
        colors: () => ctx.mayflyTheme.colors,
        components: () => ctx.mayflyComponents,
        splash: () => ({
          version: '0.5.0',
          labels: {
            slogan: 'ephemeral agents, enduring works',
            recent: 'Recent sessions',
            more: '↑ browse',
            moreFocused: '↵ resume',
            empty: 'No sessions',
            emptyHint: 'Type below',
          },
          recent: [
            { id: 's-0', title: 'AlphaSplashSession', project: 'mayfly', age: '1m', live: true },
            { id: 's-1', title: 'BetaSplashSession', project: 'mayfly', age: '5m', live: false },
          ],
        }),
        onSelectRecent: index => { selectedRecent.push(index) },
        rows: () => Math.max(1, screen.rows - screen.editorRowsFromBottom),
      },
    )
    const preludeSlot = screen.mountContentSlot('transcript.prelude', banner)

    const grid = await flush()
    const betaPos = findText(grid, 'BetaSplashSession')

    // 1. Focus-Out cancels an in-flight press so a late release does not click!
    vt.sendInput(sgr(0, betaPos.x + 1, betaPos.y, false))
    vt.sendInput(FOCUS_OUT_SEQUENCE)
    vt.sendInput(sgr(0, betaPos.x + 1, betaPos.y, true))
    expect(selectedRecent).toEqual([])

    // 2. Shift-held click bypasses Mayfly click targets (for native selection).
    clickAt(vt, betaPos.x + 1, betaPos.y, 4)
    expect(selectedRecent).toEqual([])

    // 3. Normal left click on 'BetaSplashSession' resumes recent index 1!
    clickAt(vt, betaPos.x + 1, betaPos.y)
    expect(selectedRecent).toEqual([1])

    // 4. Live setMouseMode transitions emit exact terminal sequences and enforce scroll/off policies!
    screen.setMouseMode('scroll')
    expect(vt.output).toContain(MOUSE_MODE_SEQUENCES.scroll)
    clickAt(vt, betaPos.x + 1, betaPos.y)
    expect(selectedRecent).toEqual([1])

    screen.setMouseMode('off')
    expect(vt.output).toContain(MOUSE_MODE_SEQUENCES.off)
    clickAt(vt, betaPos.x + 1, betaPos.y)
    expect(selectedRecent).toEqual([1])

    screen.setMouseMode('on')
    expect(vt.output).toContain(MOUSE_MODE_SEQUENCES.on)
    const alphaPos = findText(grid, 'AlphaSplashSession')
    clickAt(vt, alphaPos.x + 1, alphaPos.y)
    expect(selectedRecent).toEqual([1, 0])

    // 5. Malformed / truncated SGR sequences never leak into the focused editor!
    editorHandle.editor.setText('clean')
    vt.sendInput('[<0;12;18M')
    vt.sendInput('\x1b[<0;12;18')
    await flush()
    expect(editorHandle.editor.getText()).toBe('clean')

    preludeSlot.dispose()
    editorHandle.dispose()
  })

  it('highlights status.footer views/<id>, ViewsGutterPanel 1-col list rows, and NotificationLine cues with live selectedBg while skipping passive text', async () => {
    const stack = await mountStack(100, 24)
    const { ctx, vt, screen, flush } = stack
    const { open: hoverOpen, rgb: hoverRgb } = selectedBgInfo(ctx.mayflyTheme.colors)

    // Initial 'on' mode emits all-motion tracking (?1003h) on startup.
    expect(vt.output).toContain('\x1b[?1003h')

    mountStatusFooter(ctx, screen)
    const editorHandle = mountRemoteEditor(
      ctx,
      screen,
      ctx.mayflyComponents,
      ctx.mayflyTheme.colors,
      { submit: () => {}, onError: () => {}, cancel: () => {}, exit: () => {} },
      () => ({ toggle: 'F7 btw' }),
    )
    const statusReg = ctx.mayflyStatus.register({ id: 'model', priority: 50, band: 'right' }, ui.text('deepseek-chat', { tone: 'muted' }))
    const tasksPane = ctx.mayflyPanes.register(
      { id: 'tasks', placement: 'views', priority: 10 },
      ui.list({
        id: 'task-list',
        role: 'choose',
        items: [
          { id: 'task-0', label: 'TaskItem-0' },
          { id: 'task-1', label: 'TaskItem-1' },
          { id: 'task-2', label: 'TaskItem-2' },
        ],
      }),
    )
    tasksPane.setSummary({ node: ui.text('Tasks (3)') })
    const agentsPane = ctx.mayflyPanes.register(
      { id: 'agents', placement: 'views', priority: 20 },
      ui.text('Agents body'),
    )
    agentsPane.setSummary({ node: ui.text('Agents (1)') })

    let grid = await flush()
    const tasksChip = findText(grid, 'Tasks (3)')
    const modelText = findText(grid, 'deepseek-chat')

    // 1. Hovering status.footer `views/tasks` chip highlights ONLY the exact chip columns with selectedBg.
    let mark = vt.output.length
    moveAt(vt, tasksChip.x + 2, tasksChip.y)
    await waitForRender()
    let cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, tasksChip.y, hoverRgb)).toEqual(rangeCols(tasksChip.x, tasksChip.x + 'Tasks (3)'.length))

    // 2. Hovering passive status text (`deepseek-chat`) produces NO hover band.
    mark = vt.output.length
    moveAt(vt, modelText.x + 2, modelText.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, tasksChip.y, hoverRgb)).toEqual([])

    // 3. Open `views/tasks` panel -> verify underline row (row 1 of 2-row status footer) does NOT highlight,
    // and unfocused list row inside `ViewsGutterPanel` highlights with exact 1-col GutterComponent X alignment!
    clickAt(vt, tasksChip.x + 2, tasksChip.y)
    grid = await flush()
    const tasksChipOpen = findText(grid, 'Tasks (3)')
    const agentsChipOpen = findText(grid, 'Agents (1)')
    const underlineY = tasksChipOpen.y + 1
    expect(grid[underlineY]).toContain('━')

    // Hover underline row under active chip and blank space under inactive chip -> zero hover!
    moveAt(vt, tasksChipOpen.x + 2, underlineY)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, underlineY, hoverRgb)).toEqual([])
    moveAt(vt, agentsChipOpen.x + 2, underlineY)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, underlineY, hoverRgb)).toEqual([])
    expect(bgColsOnRow(cells, tasksChipOpen.y, hoverRgb)).toEqual([])

    // Hover unfocused TaskItem-1 inside ViewsGutterPanel (1-col left/right gutter + 1-col list band inset => cols [2, 98)).
    const task1 = findText(grid, 'TaskItem-1')
    mark = vt.output.length
    moveAt(vt, task1.x + 2, task1.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, task1.y, hoverRgb)).toEqual(rangeCols(2, 98))
    // Left gutter (col 0), list left margin (col 1), list right margin (col 98), right gutter (col 99) stay clean.
    expect(cells[task1.y]![0]!.bg).not.toBe(hoverRgb)
    expect(cells[task1.y]![1]!.bg).not.toBe(hoverRgb)
    expect(cells[task1.y]![98]!.bg).not.toBe(hoverRgb)
    expect(cells[task1.y]![99]!.bg).not.toBe(hoverRgb)

    // Close views panel before testing NotificationLine.
    screen.leaveViews()
    await flush()

    // 4. NotificationLine: clickable cues (`notification.chip`, `notification.toggle`, `notification.key.*`) highlight
    // their exact cue columns while passive notice prose does NOT highlight!
    ctx.emit('mayfly/content-tail-changed', 'Back to bottom · End')
    editorHandle.notice.set('PassiveNoticeProse', 'warning')
    grid = await flush()

    const { open: primaryOpen, rgb: primaryRgb } = primaryFgInfo(ctx.mayflyTheme.colors)
    const chipPos = findText(grid, 'Back to bottom · End')
    const togglePos = findText(grid, 'F7 btw')
    const noticePos = findText(grid, 'PassiveNoticeProse')

    // Hover reverse-video notification.chip -> lights up entire pill (` Back to bottom · End `) in bold + colors.primary
    // rather than darkening under selectedBg!
    mark = vt.output.length
    moveAt(vt, chipPos.x + 2, chipPos.y)
    await waitForRender()
    cells = await vt.activeCells()
    const chipDelta = vt.output.slice(mark)
    expect(chipDelta).toContain(`\x1b[1m${primaryOpen}`)
    expect(chipDelta).not.toContain(hoverOpen)
    expect(primaryPillHoverColsOnRow(cells, chipPos.y, primaryRgb)).toEqual(
      rangeCols(chipPos.x - 1, chipPos.x + 'Back to bottom · End'.length + 1),
    )
    // Chronological split keeps `\x1b[7m` from leaking onto spaces or `F7 btw` to the right of the pill.
    expect((cells[chipPos.y]![togglePos.x]!.attrs & 32)).toBe(0)
    expect(bgColsOnRow(cells, chipPos.y, hoverRgb)).toEqual([])

    // Hover notification.toggle (`F7 btw`) -> exact toggle cue columns, NOT passive notice prose!
    mark = vt.output.length
    moveAt(vt, togglePos.x + 1, togglePos.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, togglePos.y, hoverRgb)).toEqual(rangeCols(togglePos.x, togglePos.x + 'F7 btw'.length))

    // Hover passive notice prose -> ZERO selectedBg!
    mark = vt.output.length
    moveAt(vt, noticePos.x + 3, noticePos.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, noticePos.y, hoverRgb)).toEqual([])

    // Conversation mode keys (`c copy`, `Esc/q back`): each clickable cue highlights its own exact span!
    ctx.emit('mayfly/content-tail-changed', undefined)
    ctx.emit('mayfly/focus-mode-changed', 'conversation')
    grid = await flush()
    const copyCue = findText(grid, 'c copy')
    const backCue = findText(grid, 'Esc/q back')

    mark = vt.output.length
    moveAt(vt, copyCue.x + 1, copyCue.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    const copyBgCols = bgColsOnRow(cells, copyCue.y, hoverRgb)
    expect(copyBgCols).toContain(copyCue.x)
    expect(copyBgCols).toContain(copyCue.x + 'c copy'.length - 1)
    expect(copyBgCols).not.toContain(backCue.x)

    mark = vt.output.length
    moveAt(vt, backCue.x + 2, backCue.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    const backBgCols = bgColsOnRow(cells, backCue.y, hoverRgb)
    expect(backBgCols).toContain(backCue.x)
    expect(backBgCols).toContain(backCue.x + 'Esc/q back'.length - 1)
    expect(backBgCols).not.toContain(copyCue.x)

    editorHandle.dispose()
    agentsPane.dispose()
    tasksPane.dispose()
    statusReg.dispose()
  })

  it('highlights floating overlay ui.list rows and hint fragments, suppresses hover during OverlayArm, and locks hover to hints during decisionStrip', async () => {
    const stack = await mountStack(80, 24)
    const { ctx, vt, screen, flush } = stack
    const { open: hoverOpen, rgb: hoverRgb } = selectedBgInfo(ctx.mayflyTheme.colors)

    ctx.mayflyKeymap.register([...INTERACTION_KEY_ACTIONS])
    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    const overlay = ctx.mayflyOverlays.open(
      {
        id: 'hover.overlay',
        capturing: true,
        dismissible: true,
        dismissal: 'confirm-dirty',
        armMs: 120,
        anchor: 'center',
        width: 48,
      },
      ui.surface({
        title: 'Hover Modal',
        chrome: 'overlay',
        child: ui.stack.column([
          ui.list({
            id: 'modal-list',
            role: 'choose',
            items: [
              { id: 'm1', label: 'ModalRowOne' },
              { id: 'm2', label: 'ModalRowTwo' },
            ],
          }),
          ui.form({
            id: 'modal-form',
            fields: [
              { id: 'enabled', kind: 'toggle', label: 'EnableFlag', value: false },
            ],
          }),
        ]),
      }),
    )

    let grid = await flush()
    const rowTwo = findText(grid, 'ModalRowTwo')
    const escHint = findText(grid, 'Esc close')
    const ruleRow = findText(grid, '━━━━')
    const overlayLeft = ruleRow.x
    const overlayRight = grid[ruleRow.y]!.lastIndexOf('━') + 1
    expect(overlayRight - overlayLeft).toBe(48)

    // 1. While OverlayArm is active (< 120ms), hovering list row AND hint fragment produces NO hover band!
    let mark = vt.output.length
    moveAt(vt, rowTwo.x + 2, rowTwo.y)
    await waitForRender()
    let cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, rowTwo.y, hoverRgb)).toEqual([])

    moveAt(vt, escHint.x + 2, escHint.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, escHint.y, hoverRgb)).toEqual([])

    // 2. Once OverlayArm expires (> 120ms), hovering unfocused list row highlights the exact same `Ctrl+X`
    // band columns as focused ModalRowOne (overlay 2-col padding + 1-col list band inset => [overlayLeft+3, overlayRight-3))!
    await new Promise<void>(resolve => setTimeout(resolve, 160))
    grid = await flush()
    const rowOne = findText(grid, 'ModalRowOne')
    mark = vt.output.length
    moveAt(vt, rowTwo.x + 2, rowTwo.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    const focusedRowCols = bgColsOnRow(cells, rowOne.y, hoverRgb)
    expect(focusedRowCols).toEqual([])
    expect(bgColsOnRow(cells, rowTwo.y, hoverRgb)).toEqual(rangeCols(overlayLeft + 3, overlayRight - 3))
    expect(cells[rowTwo.y]![overlayLeft]!.bg).not.toBe(hoverRgb)
    expect(cells[rowTwo.y]![overlayRight - 1]!.bg).not.toBe(hoverRgb)

    // 3. Hovering bottom hint fragments (`Enter choose`, `Esc close`) highlights ONLY each fragment's exact columns!
    const enterHintAfterArm = findText(grid, 'Enter choose')
    const escHintAfterArm = findText(grid, 'Esc close')
    mark = vt.output.length
    moveAt(vt, enterHintAfterArm.x + 2, enterHintAfterArm.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, enterHintAfterArm.y, hoverRgb)).toEqual(rangeCols(enterHintAfterArm.x, enterHintAfterArm.x + 'Enter choose'.length))

    mark = vt.output.length
    moveAt(vt, escHintAfterArm.x + 2, escHintAfterArm.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, escHintAfterArm.y, hoverRgb)).toEqual(rangeCols(escHintAfterArm.x, escHintAfterArm.x + 'Esc close'.length))

    // 4. Dirty the form + backdrop click -> opens decisionStrip (`Discard unsaved changes? y yes · n no · Esc no`).
    // Locked rows above the strip must NOT highlight; ONLY `y yes` / `n no` / `Esc no` hints highlight!
    const togglePos = findText(grid, 'EnableFlag')
    clickAt(vt, togglePos.x + 2, togglePos.y)
    await flush()
    clickAt(vt, 0, 0)
    grid = await flush()
    expect(grid.some(row => row.includes('Discard unsaved changes?'))).toBe(true)

    const yesHint = findText(grid, 'y yes')
    const noHint = findText(grid, 'n no')
    const escNoHint = findText(grid, 'Esc no')
    const lockedHeader = findText(grid, 'Discard unsaved changes?')

    // Hover locked confirmation header -> ZERO hover highlight!
    mark = vt.output.length
    moveAt(vt, lockedHeader.x + 2, lockedHeader.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, lockedHeader.y, hoverRgb)).toEqual([])

    // Hover `y yes`, `n no`, and `Esc no` -> each highlights ONLY its own exact fragment columns!
    for (const [hintPos, label] of [[yesHint, 'y yes'], [noHint, 'n no'], [escNoHint, 'Esc no']] as const) {
      mark = vt.output.length
      moveAt(vt, hintPos.x + 1, hintPos.y)
      await waitForRender()
      cells = await vt.activeCells()
      expect(vt.output.slice(mark)).toContain(hoverOpen)
      expect(bgColsOnRow(cells, hintPos.y, hoverRgb)).toEqual(rangeCols(hintPos.x, hintPos.x + label.length))
    }

    overlay.close()
    editorHandle.dispose()
  })

  it('keeps TranscriptView hover-free across blocks and wheel scrolling while highlighting CompletionDrawer and editor actions without corrupting CURSOR_MARKER', async () => {
    const stack = await mountStack(80, 22)
    const { ctx, vt, screen, flush } = stack
    const { open: hoverOpen, rgb: hoverRgb } = selectedBgInfo(ctx.mayflyTheme.colors)

    const extReg = ctx.mayflyEditorExtensions.register(
      {
        id: 'hover.ext',
        onEvent: { action: async () => ({ kind: 'completed' }) },
        complete: async () => [
          { id: 'alpha', label: '/alpha', insertText: '/alpha', detail: 'Valid command' },
          { id: 'broken', label: '/broken', insertText: '/broken', detail: 'Broken command', problem: 'Source offline' },
        ],
      },
      {
        actions: [{ id: 'run', label: 'RunExt', key: 'alt+r' }],
      },
    )

    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })
    const drawerHandle = mountRemoteCompletionDrawer(ctx, screen, editorHandle.editor, ctx.mayflyTheme.colors, ctx.mayflyComponents)

    const presentation = new TranscriptPresentationPolicy()
    presentation.apply({ transcriptView: 'compact' })
    const transcript = new TranscriptController({
      presentation,
      t: (key, values) => values === undefined ? key : key.replace(/\{(\w+)\}/gu, (_, name: string) => String(values[name] ?? '')),
      queued: () => [],
    })

    const longPrompt = Array.from({ length: 8 }, (_, idx) => `PromptLine-${String(idx + 1)}`).join('\n')
    const longAnswer = Array.from({ length: 60 }, (_, idx) => `Paragraph ${String(idx + 1)}: ExpandedBodyToken_${String(idx + 1)} explaining prose hover rules.`).join('\n\n')
    const makeTool = (id: string, turn: number, detail: string): TranscriptEntryModel => ({
      id, kind: 'transcript-tool', seq: turn * 10 + 1, updatedSeq: turn * 10 + 1, turn, step: 1, callId: id,
      name: 'bash', family: 'command', activity: 'commands', detail, arguments: '{}', startedAt: turn * 1_000,
      terminal: { command: detail, exitCode: 0, output: 'ok' },
      result: { text: 'ok', isError: false, endedAt: turn * 1_000 + 500 },
    } as unknown as TranscriptEntryModel)
    const model = createTranscriptModel('sess-hover', [
      { id: 'user:1', kind: 'transcript-user', seq: 10, updatedSeq: 10, turn: 1, text: longPrompt, attachments: [] },
      makeTool('tc1', 1, 'cat a.ts'),
      { id: 'assistant:1', kind: 'transcript-assistant', seq: 12, updatedSeq: 12, turn: 1, step: 2, text: longAnswer, streaming: false },
      { id: 'user:2', kind: 'transcript-user', seq: 20, updatedSeq: 20, turn: 2, text: 'Second question', attachments: [] },
      makeTool('tc2', 2, 'echo hi'),
      { id: 'assistant:2', kind: 'transcript-assistant', seq: 22, updatedSeq: 22, turn: 2, step: 2, text: 'ExpandedProseTarget final line.', streaming: false },
    ], false, 1, [
      { turn: 1, startedAt: 1_000, endedAt: 3_000, outcome: 'completed' } as never,
      { turn: 2, startedAt: 4_000, endedAt: 5_000, outcome: 'completed' } as never,
    ])
    transcript.setView('main', model)
    transcript.show('main')
    transcript.attach(screen)

    editorHandle.editor.setText('hello')
    let grid = await flush()

    // 1. TranscriptView: collapsed `▸ 1 tool call`, expanded prose, folded prompt, and blank gaps show ZERO hover!
    const collapsedRow = findText(grid, '▸ ')
    const proseRow = findText(grid, 'ExpandedProseTarget')
    const gapY = proseRow.y - 1
    expect(grid[gapY]!.replace(/[█░\s]/gu, '')).toBe('')
    let mark = vt.output.length
    moveAt(vt, collapsedRow.x + 3, collapsedRow.y)
    await waitForRender()
    let cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, collapsedRow.y, hoverRgb)).toEqual([])

    mark = vt.output.length
    moveAt(vt, proseRow.x + 2, proseRow.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, proseRow.y, hoverRgb)).toEqual([])

    mark = vt.output.length
    moveAt(vt, 5, gapY)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, gapY, hoverRgb)).toEqual([])

    // 2. Wheel scrolling UP/DOWN over the stream scrolls cleanly without painting any hover band,
    // and hovering folded prompt blocks at the top also stays hover-free.
    wheelAt(vt, 'up', collapsedRow.x + 3, collapsedRow.y)
    await waitForRender()
    const scrolledRows = await vt.activeRows()
    const newCollapsedPos = scrolledRows.findIndex(row => row.includes('▸ '))
    expect(newCollapsedPos).not.toBe(collapsedRow.y)
    cells = await vt.activeCells()
    if (newCollapsedPos >= 0) expect(bgColsOnRow(cells, newCollapsedPos, hoverRgb)).toEqual([])

    wheelAt(vt, 'down', collapsedRow.x + 3, collapsedRow.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, collapsedRow.y, hoverRgb)).toEqual([])

    screen.scrollContentTo(0)
    grid = await flush()
    const foldedPrompt = findText(grid, 'more lines')
    mark = vt.output.length
    moveAt(vt, foldedPrompt.x + 2, foldedPrompt.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, foldedPrompt.y, hoverRgb)).toEqual([])
    expect(bgColsOnRow(cells, 0, hoverRgb)).toEqual([])

    // 3. Editor text area shows NO hover band, while clickable extension action button DOES highlight and keeps CURSOR_MARKER intact!
    // Also verify a zero-width click on an unowned blank gap does NOT leave TuiAltScreen selectionAnchor suppressing future hover.
    const helloPos = findText(grid, 'hello')
    const runExtPos = findText(grid, 'RunExt')
    const cursorBefore = await vt.activeCursor()
    const topGapY = grid.findIndex((row, idx) => idx > foldedPrompt.y && idx < helloPos.y - 2 && row.replace(/[█░\s]/gu, '') === '')
    expect(topGapY).toBeGreaterThan(foldedPrompt.y)

    clickAt(vt, 5, topGapY)
    await waitForRender()

    mark = vt.output.length
    moveAt(vt, helloPos.x + 2, helloPos.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, helloPos.y, hoverRgb)).toEqual([])
    expect(await vt.activeCursor()).toEqual(cursorBefore)

    mark = vt.output.length
    moveAt(vt, runExtPos.x + 2, runExtPos.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    const extCols = bgColsOnRow(cells, runExtPos.y, hoverRgb)
    expect(extCols).toContain(runExtPos.x)
    expect(extCols).toContain(runExtPos.x + 'RunExt'.length - 1)
    expect(await vt.activeCursor()).toEqual(cursorBefore)

    // Wheel while hovering RunExt immediately clears RunExt hover!
    wheelAt(vt, 'down', runExtPos.x + 2, runExtPos.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, runExtPos.y, hoverRgb)).toEqual([])

    // 4. CompletionDrawer: valid candidate row highlights; problem row, problem note row, and wait row do NOT highlight!
    editorHandle.editor.setText('')
    ctx.emit('mayfly/prompt-wait-changed', 'Loading completions…')
    vt.sendInput('/')
    await waitForRender()
    // Move selection to `/broken` so its problem note row (`Source offline`) renders below it.
    editorHandle.editor.moveCompletion?.('down')
    grid = await flush()

    const alphaRow = findText(grid, '/alpha')
    const brokenRow = findText(grid, '/broken')
    const problemNoteRow = findText(grid, 'Source offline')
    const waitRow = findText(grid, 'Loading completions')
    expect(alphaRow.x).toBe(2)
    expect(brokenRow.x).toBe(2)

    // Valid candidate `/alpha` highlights across the full flush drawer width `x: 0..W` (including col 0)!
    mark = vt.output.length
    moveAt(vt, 0, alphaRow.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(hoverOpen)
    expect(bgColsOnRow(cells, alphaRow.y, hoverRgb)).toEqual(rangeCols(0, 80))

    // Problem item, problem note, and wait rows do NOT highlight!
    for (const inert of [brokenRow, problemNoteRow, waitRow]) {
      moveAt(vt, inert.x + 1, inert.y)
      await waitForRender()
      cells = await vt.activeCells()
      expect(bgColsOnRow(cells, inert.y, hoverRgb)).toEqual([])
      expect(bgColsOnRow(cells, alphaRow.y, hoverRgb)).toEqual([])
    }

    drawerHandle.dispose()
    transcript.dispose()
    editorHandle.dispose()
    extReg.dispose()
  })

  it('highlights Launch Splash recent rows with 1-col gutter alignment, clears hover on blank/key/Focus-Out/drag/mode-switch, and preserves OutputOptimizer shadow', async () => {
    const stack = await mountStack(90, 26, { outputOptimizer: true })
    const { ctx, vt, screen, flush } = stack
    const { open: hoverOpen, rgb: hoverRgb } = selectedBgInfo(ctx.mayflyTheme.colors)

    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    const selectedRecent: number[] = []
    const banner = new RemoteBannerComponent(
      ctx.mayflyTheme.colors,
      ctx.mayflyComponents,
      () => ({
        ref: undefined,
        cwd: '/work/mayfly',
        title: undefined,
        model: undefined,
        provider: undefined,
        mode: undefined,
        status: undefined,
        contextTokens: 0,
        contextWindow: undefined,
        active: false,
        phase: 'idle',
        queue: [],
      }),
      {
        colors: () => ctx.mayflyTheme.colors,
        components: () => ctx.mayflyComponents,
        splash: () => ({
          version: '0.5.0',
          labels: {
            slogan: 'ephemeral agents, enduring works',
            recent: 'Recent sessions',
            more: '↑ browse',
            moreFocused: '↵ resume',
            empty: 'No sessions',
            emptyHint: 'Type below',
          },
          recent: [
            { id: 's-0', title: 'AlphaSplashSession', project: 'mayfly', age: '1m', live: true },
            { id: 's-1', title: 'BetaSplashSession', project: 'mayfly', age: '5m', live: false },
          ],
        }),
        onSelectRecent: index => { selectedRecent.push(index) },
        rows: () => Math.max(1, screen.rows - screen.editorRowsFromBottom),
      },
    )
    const preludeSlot = screen.mountContentSlot('transcript.prelude', banner)

    const grid = await flush()
    const alphaPos = findText(grid, 'AlphaSplashSession')
    const betaPos = findText(grid, 'BetaSplashSession')
    const recentHeader = findText(grid, 'Recent sessions')

    // 1. Hover BetaSplashSession -> exact 1-col GutterComponent-aligned splash list rect highlights with selectedBg!
    // The list header `Recent sessions` starts at the exact left edge of the centered splash list (`leadCols + 1`).
    let mark = vt.output.length
    moveAt(vt, betaPos.x + 2, betaPos.y)
    await waitForRender()
    let cells = await vt.activeCells()
    const firstHoverDelta = vt.output.slice(mark)
    expect(firstHoverDelta).toContain(hoverOpen)
    const betaBgCols = bgColsOnRow(cells, betaPos.y, hoverRgb)
    expect(betaBgCols[0]).toBe(recentHeader.x)
    expect(betaBgCols).toContain(betaPos.x)
    expect(cells[betaPos.y]![recentHeader.x - 1]!.bg).not.toBe(hoverRgb)

    // 2. OutputOptimizer shadow validity: moving hover from Beta -> Alpha emits ONLY the 2 changed rows
    // with zero full-screen clears (\x1b[2J) and zero OSC 22 passthrough sequences!
    mark = vt.output.length
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    cells = await vt.activeCells()
    const incrementalDelta = vt.output.slice(mark)
    expect(incrementalDelta).toContain(hoverOpen)
    expect(incrementalDelta).not.toContain('\x1b[2J')
    expect(incrementalDelta).not.toContain('\x1b]22;')
    const rowWrites = [...incrementalDelta.matchAll(/\x1b\[(\d+);1H\x1b\[2K/gu)].map(m => Number(m[1]))
    expect(rowWrites).toEqual([alphaPos.y + 1, betaPos.y + 1])
    expect(bgColsOnRow(cells, alphaPos.y, hoverRgb)[0]).toBe(recentHeader.x)
    expect(bgColsOnRow(cells, betaPos.y, hoverRgb)).toEqual([])

    // 3a. Clear hover by moving to a blank/non-clickable cell.
    moveAt(vt, 0, 0)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, alphaPos.y, hoverRgb)).toEqual([])

    // 3b. Clear hover on any keyboard key press!
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb).length).toBeGreaterThan(0)
    vt.sendInput('a')
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb)).toEqual([])

    // 3c. Clear hover on FOCUS_OUT (\x1b[O])!
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb).length).toBeGreaterThan(0)
    vt.sendInput(FOCUS_OUT_SEQUENCE)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb)).toEqual([])

    // 3d. Clear hover on starting a drag-select over non-clickable header text, and verify clicking a Mayfly
    // target clears stale TuiAltScreen selection so live hover resumes immediately afterward!
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb).length).toBeGreaterThan(0)
    dragAcross(vt, recentHeader.x, recentHeader.y, recentHeader.x + 6, recentHeader.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb)).toEqual([])

    // Clicking AlphaSplashSession clears stale selection and dispatches the click; subsequent hover highlights Beta!
    clickAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(selectedRecent).toEqual([0])
    moveAt(vt, betaPos.x + 2, betaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), betaPos.y, hoverRgb).length).toBeGreaterThan(0)

    // 3e. Clear hover on switching to 'scroll' mode (and motion stays inert in 'scroll')!
    screen.setMouseMode('scroll')
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), betaPos.y, hoverRgb)).toEqual([])
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb)).toEqual([])

    // 3f. Restore 'on', hover Alpha, then switch to 'off' -> clears hover immediately!
    screen.setMouseMode('on')
    await waitForRender()
    moveAt(vt, alphaPos.x + 2, alphaPos.y)
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb).length).toBeGreaterThan(0)
    screen.setMouseMode('off')
    await waitForRender()
    expect(bgColsOnRow(await vt.activeCells(), alphaPos.y, hoverRgb)).toEqual([])

    preludeSlot.dispose()
    editorHandle.dispose()
  })

  it('keeps conversation stream hover-free while supporting Ctrl+X click selection, drag-select & copy, Back to bottom chip + wheel hover clear, and ViewsLane confirmation lock', async () => {
    const stack = await mountStack(100, 24)
    const { ctx, vt, runtime, screen, flush } = stack
    ctx.mayflyKeymap.register([...INTERACTION_KEY_ACTIONS])
    const { open: hoverOpen, rgb: hoverRgb } = selectedBgInfo(ctx.mayflyTheme.colors)
    const { open: primaryOpen, rgb: primaryRgb } = primaryFgInfo(ctx.mayflyTheme.colors)

    mountStatusFooter(ctx, screen)
    const editorHandle = mountRemoteEditor(ctx, screen, ctx.mayflyComponents, ctx.mayflyTheme.colors, {
      submit: () => {},
      onError: () => {},
      cancel: () => {},
      exit: () => {},
    })

    const copiedTexts: string[] = []
    const feedbackIds: string[] = []
    const queuedActions: Array<{ readonly kind: string, readonly id: string | undefined }> = []
    const modes: string[] = []
    const presentation = new TranscriptPresentationPolicy()
    const transcript = new TranscriptController({
      presentation,
      t: (key, values) => values === undefined ? key : key.replace(/\{(\w+)\}/gu, (_, name: string) => String(values[name] ?? '')),
      queued: () => [{ id: 'q-1', text: 'QueuedFollowupDraft', lane: 'turn' as const }],
      focusMode: mode => { modes.push(mode); ctx.emit('mayfly/focus-mode-changed', mode) },
      focusRow: row => { ctx.emit('mayfly/focus-row-changed', row) },
      rows: {
        copy: text => { copiedTexts.push(text) },
        open: () => {},
        queued: (kind, id) => { queuedActions.push({ kind, id }) },
        feedback: messageId => { feedbackIds.push(messageId) },
      },
    })
    const offJump = ctx.on('mayfly/request-new-messages', () => { transcript.jumpNew() })
    const offTail = screen.watchContentTail(() => {
      const away = screen.contentTail()?.away === true
      ctx.emit('mayfly/content-tail-changed', away ? 'Back to bottom · End' : undefined)
    })

    const longPrompt = Array.from({ length: 6 }, (_, idx) => `PromptWrapLine-${String(idx + 1)}`).join('\n')
    const tallAnswer = Array.from({ length: 30 }, (_, idx) => `TallAnswerPara-${String(idx + 1)} detailed explanation block.`).join('\n\n')
    const makeTool = (id: string, turn: number, detail: string, output: string): TranscriptEntryModel => ({
      id, kind: 'transcript-tool', seq: turn * 10 + 1, updatedSeq: turn * 10 + 1, turn, step: 1, callId: id,
      name: 'bash', family: 'command', activity: 'commands', detail, arguments: '{}', startedAt: turn * 1_000,
      terminal: { command: detail, exitCode: 0, output },
      result: { text: output, isError: false, endedAt: turn * 1_000 + 500 },
    } as unknown as TranscriptEntryModel)
    const model = createTranscriptModel('sess-ctrlx', [
      { id: 'user:1', kind: 'transcript-user', seq: 10, updatedSeq: 10, turn: 1, text: longPrompt, attachments: [] },
      makeTool('tc1', 1, 'echo turn1', 'turn1-verbose-body'),
      { id: 'assistant:1', kind: 'transcript-assistant', seq: 12, updatedSeq: 12, turn: 1, step: 2, messageId: 'msg-1', text: 'FirstAnswerCopyTarget\nSecondLineOfFirstAnswer.', streaming: false },
      { id: 'user:2', kind: 'transcript-user', seq: 20, updatedSeq: 20, turn: 2, text: 'TallAnswerQuestion', attachments: [] },
      { id: 'assistant:2', kind: 'transcript-assistant', seq: 22, updatedSeq: 22, turn: 2, step: 2, messageId: 'msg-2', text: tallAnswer, streaming: false },
      { id: 'user:3', kind: 'transcript-user', seq: 30, updatedSeq: 30, turn: 3, text: 'NewestTurnQuestion', attachments: [] },
      { id: 'assistant:3', kind: 'transcript-assistant', seq: 32, updatedSeq: 32, turn: 3, step: 2, messageId: 'msg-3', text: 'NewestAnswerTailToken', streaming: false },
    ], false, 1, [
      { turn: 1, startedAt: 1_000, endedAt: 2_000, outcome: 'completed' } as never,
      { turn: 2, startedAt: 3_000, endedAt: 4_000, outcome: 'completed' } as never,
      { turn: 3, startedAt: 5_000, endedAt: 6_000, outcome: 'completed' } as never,
    ])
    transcript.setView('main', model)
    transcript.show('main')
    transcript.attach(screen)

    // First flush lays out the full multi-turn stream; then scroll to the top (Turn 1 visible, away from tail).
    await flush()
    screen.scrollContentTo(0)
    let grid = await flush()
    expect(screen.contentTail()?.away).toBe(true)
    expect(grid.some(row => row.includes('Back to bottom · End'))).toBe(true)

    // 1. Moving across conversation stream blocks (prompt, answer, tool, blank gap) emits ZERO hover highlight.
    const promptLine1 = findText(grid, 'PromptWrapLine-1')
    const promptMore = findText(grid, 'more lines')
    const firstAnswerLine1 = findText(grid, 'FirstAnswerCopyTarget')
    const firstAnswerLine2 = findText(grid, 'SecondLineOfFirstAnswer.')
    const blankGapY = firstAnswerLine1.y - 1
    expect(grid[blankGapY]!.replace(/[█░\s]/gu, '')).toBe('')

    let mark = vt.output.length
    moveAt(vt, promptLine1.x + 2, promptLine1.y)
    await waitForRender()
    let cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    for (let y = promptLine1.y; y <= promptMore.y; y += 1) {
      expect(bgColsOnRow(cells, y, hoverRgb)).toEqual([])
    }

    // Moving across multi-line assistant answer and blank gap produces zero hover band and zero repaints
    mark = vt.output.length
    moveAt(vt, firstAnswerLine1.x + 2, firstAnswerLine1.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, firstAnswerLine1.y, hoverRgb)).toEqual([])
    expect(bgColsOnRow(cells, firstAnswerLine2.y, hoverRgb)).toEqual([])

    moveAt(vt, 5, blankGapY)
    await waitForRender()
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, blankGapY, hoverRgb)).toEqual([])
    expect(bgColsOnRow(cells, firstAnswerLine1.y, hoverRgb)).toEqual([])

    // 2. Dragging across text inside an expanded conversation block hands off via Buffered-Press
    // to TuiAltScreen drag-to-select & OSC 52 copy WITHOUT entering conversation focus mode!
    const oscBefore = copiedOsc52(vt).length
    dragAcross(vt, firstAnswerLine1.x, firstAnswerLine1.y, firstAnswerLine1.x + 12, firstAnswerLine1.y)
    await flush()
    expect(copiedOsc52(vt).slice(oscBefore).some(text => text.includes('FirstAnswerC'))).toBe(true)
    expect(editorHandle.extensions.focused).toBe(true)

    // 3. Stationary 1st click on expanded Turn 1 assistant answer scrolled away from tail:
    //    - Enters Ctrl+X conversation mode right on that block WITHOUT jumping scroll to the bottom!
    //    - Pins Ctrl+X bandRow on that block; hovering neither the selected block nor any other block paints hover highlights.
    //    - NotificationLine shows BOTH block action keys (`f feedback`, `c copy`, `Esc/q back`) AND clickable `Back to bottom · End` pill!
    //    - Clicking `c copy` and `f feedback` act on that exact clicked block!
    const scrollBeforeClick = screen.contentTail()!.top
    clickAt(vt, firstAnswerLine1.x + 3, firstAnswerLine1.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)
    expect(screen.contentTail()!.top).toBe(scrollBeforeClick)
    expect(screen.contentTail()?.away).toBe(true)

    // Selected block keeps Ctrl+X bandRow; hovering it or another block produces NO hover highlight!
    const selectedLine1 = findText(grid, 'FirstAnswerCopyTarget')
    const toolLine1 = findText(grid, 'Bash(echo turn1)')
    mark = vt.output.length
    moveAt(vt, selectedLine1.x + 2, selectedLine1.y)
    await waitForRender()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)

    mark = vt.output.length
    moveAt(vt, toolLine1.x + 2, toolLine1.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, toolLine1.y, hoverRgb)).toEqual([])
    expect(bgColsOnRow(cells, selectedLine1.y, hoverRgb).length).toBeGreaterThan(20)

    // NotificationLine shows BOTH conversation action keys on the left AND `Back to bottom · End` pill on the right!
    const copyCue = findText(grid, 'c copy')
    const feedbackCue = findText(grid, 'f feedback')
    const convChip = findText(grid, 'Back to bottom · End')
    expect(copyCue.y).toBe(convChip.y)
    expect(feedbackCue.y).toBe(convChip.y)

    // Hover right-side `Back to bottom · End` pill inside conversation mode keysRow -> entire inverse pill
    // (including both leading & trailing padding spaces) lights up in bold + colors.primary alongside the left `conversation` chip!
    const modeChip = findText(grid, ' conversation ')
    expect(modeChip.y).toBe(convChip.y)
    mark = vt.output.length
    moveAt(vt, convChip.x + 2, convChip.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).toContain(`\x1b[1m${primaryOpen}`)
    expect(primaryPillHoverColsOnRow(cells, convChip.y, primaryRgb)).toEqual([
      ...rangeCols(modeChip.x, modeChip.x + ' conversation '.length),
      ...rangeCols(convChip.x - 1, convChip.x + 'Back to bottom · End'.length + 1),
    ])

    // Wheel scrolling while hovering the pill immediately clears pill hover so scrolling never leaves a stale hover!
    wheelAt(vt, 'down', convChip.x + 2, convChip.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(primaryPillHoverColsOnRow(cells, convChip.y, primaryRgb)).toEqual(
      rangeCols(modeChip.x, modeChip.x + ' conversation '.length),
    )
    // Scroll back to top so Turn 1 stays in view for the clicks below.
    screen.scrollContentTo(0)
    grid = await flush()

    // Clicking `c copy` and `f feedback` act on Turn 1's clicked assistant answer (`msg-1`)!
    clickAt(vt, copyCue.x + 1, copyCue.y)
    clickAt(vt, feedbackCue.x + 1, feedbackCue.y)
    await flush()
    expect(copiedTexts.at(-1)).toContain('FirstAnswerCopyTarget')
    expect(feedbackIds).toEqual(['msg-1'])

    // 4. Clicking `▸ ... more lines` expands Turn 1's folded prompt; clicking an already-selected header toggles it!
    const morePos = findText(grid, 'more lines')
    clickAt(vt, morePos.x + 2, morePos.y)
    grid = await flush()
    expect(grid.some(row => row.includes('PromptWrapLine-6'))).toBe(true)

    // Double-clicking the expanded Turn 1 prompt folds it back!
    const expandedPromptLine = findText(grid, 'PromptWrapLine-1')
    clickAt(vt, expandedPromptLine.x + 2, expandedPromptLine.y)
    grid = await flush()
    expect(grid.some(row => row.includes('more lines'))).toBe(true)

    // 5. While ALREADY in conversation mode, clicking the lower visible portion of tall multi-line `assistant:2`
    // must NOT jump scroll up to its top row!
    screen.scrollContentTo(38)
    grid = await flush()
    const tallMid = findText(grid, 'TallAnswerPara-')
    const topBeforeTallClick = screen.contentTail()!.top
    clickAt(vt, tallMid.x + 2, tallMid.y)
    grid = await flush()
    expect(screen.contentTail()!.top).toBe(topBeforeTallClick)

    // 6. Clicking `Back to bottom · End` while in Ctrl+X conversation mode jumps cleanly to the bottom,
    // moves selection to the newest row (QueuedFollowupDraft), and does NOT snap back up!
    const convChipMid = findText(grid, 'Back to bottom · End')
    clickAt(vt, convChipMid.x + 2, convChipMid.y)
    grid = await flush()
    expect(screen.contentTail()?.away).toBe(false)
    expect(grid.some(row => row.includes('QueuedFollowupDraft'))).toBe(true)
    expect(grid.some(row => row.includes('e edit'))).toBe(true)
    expect(grid.some(row => row.includes('s send now'))).toBe(true)
    expect(grid.some(row => row.includes('x cancel'))).toBe(true)

    // Clicking queued row action (`e edit`) acts on the newest queued message!
    const editQueuedCue = findText(grid, 'e edit')
    clickAt(vt, editQueuedCue.x + 1, editQueuedCue.y)
    grid = await flush()
    expect(queuedActions).toEqual([{ kind: 'edit', id: 'q-1' }])
    expect(editorHandle.extensions.focused).toBe(true)

    // 7. Ctrl+End while editor has a non-empty draft jumps cleanly to bottom without clobbering the draft!
    editorHandle.editor.setText('keep my draft')
    screen.scrollContentTo(0)
    grid = await flush()
    expect(screen.contentTail()?.away).toBe(true)
    vt.sendInput('\x1b[1;5F')
    grid = await flush()
    expect(screen.contentTail()?.away).toBe(false)
    expect(editorHandle.editor.getText()).toBe('keep my draft')

    // Ctrl+End while in Ctrl+X conversation mode scrolled up also jumps cleanly to bottom!
    screen.scrollContentTo(0)
    grid = await flush()
    const topTurn1 = findText(grid, 'FirstAnswerCopyTarget')
    const topBlankY = topTurn1.y - 1
    expect(grid[topBlankY]!.replace(/[█░\s]/gu, '')).toBe('')
    clickAt(vt, topTurn1.x + 2, topTurn1.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)
    expect(screen.contentTail()?.away).toBe(true)

    // Dragging starting from a blank gap row while in Ctrl+X mode selects/copies text WITHOUT exiting Ctrl+X!
    const oscFromBlank = copiedOsc52(vt).length
    dragAcross(vt, topTurn1.x, topBlankY, topTurn1.x + 10, topTurn1.y)
    grid = await flush()
    expect(copiedOsc52(vt).slice(oscFromBlank).some(text => text.includes('FirstAnswer'))).toBe(true)
    expect(editorHandle.extensions.focused).toBe(false)

    // Stationary click on a blank gap row inside the conversation stream exits Ctrl+X selection cleanly back to prompt!
    clickAt(vt, 5, topBlankY)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(true)
    expect(modes.at(-1)).toBe('prompt')
    cells = await vt.activeCells()
    expect(bgColsOnRow(cells, topTurn1.y, hoverRgb)).toEqual([])

    // Re-enter Ctrl+X on Turn 1, then verify Ctrl+End jumps cleanly to bottom!
    clickAt(vt, topTurn1.x + 2, topTurn1.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)
    vt.sendInput('\x1b[1;5F')
    grid = await flush()
    expect(screen.contentTail()?.away).toBe(false)
    expect(grid.some(row => row.includes('NewestAnswerTailToken'))).toBe(true)

    // Clicking the editor frame leaves conversation mode back to prompt!
    const editorText = findText(grid, 'keep my draft')
    clickAt(vt, editorText.x + 2, editorText.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(true)
    expect(modes.at(-1)).toBe('prompt')

    // 7b. Short conversation: clicking empty viewport space BELOW the last message exits Ctrl+X block selection too!
    const shortModel = createTranscriptModel('sess-short', [
      { id: 'user:s1', kind: 'transcript-user', seq: 1, updatedSeq: 1, turn: 1, text: 'ShortQuestion', attachments: [] },
      { id: 'assistant:s1', kind: 'transcript-assistant', seq: 2, updatedSeq: 2, turn: 1, step: 2, messageId: 'short-1', text: 'ShortAnswerTarget', streaming: false },
    ], false, 1, [{ turn: 1, startedAt: 1_000, endedAt: 1_500, outcome: 'completed' } as never])
    transcript.setView('short', shortModel)
    transcript.show('short')
    grid = await flush()
    const shortAns = findText(grid, 'ShortAnswerTarget')
    const queuedShort = findText(grid, 'QueuedFollowupDraft')
    clickAt(vt, shortAns.x + 2, shortAns.y)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(false)
    const emptyBelowY = queuedShort.y + 2
    expect(grid[emptyBelowY]!.trim()).toBe('')
    clickAt(vt, 10, emptyBelowY)
    grid = await flush()
    expect(editorHandle.extensions.focused).toBe(true)
    expect(modes.at(-1)).toBe('prompt')
    transcript.show('main')
    grid = await flush()

    // 8. ViewsLane confirmation lock blocks hovering and clicking conversation blocks so focus stays locked on decisionStrip!
    const lockedPane = ctx.mayflyPanes.register(
      { id: 'ops', placement: 'views', priority: 10 },
      ui.actions({
        id: 'ops-actions',
        items: [{ id: 'wipe', label: 'WipeSession', confirm: { title: 'Confirm wipe?' } }],
      }),
    )
    lockedPane.setSummary({ node: ui.text('Ops (1)') })
    grid = await flush()
    const opsChip = findText(grid, 'Ops (1)')
    clickAt(vt, opsChip.x + 1, opsChip.y)
    grid = await flush()
    const wipeBtn = findText(grid, 'WipeSession')
    clickAt(vt, wipeBtn.x + 1, wipeBtn.y)
    grid = await flush()
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(true)

    const newestAnswer = findText(grid, 'NewestAnswerTailToken')
    mark = vt.output.length
    moveAt(vt, newestAnswer.x + 2, newestAnswer.y)
    await waitForRender()
    cells = await vt.activeCells()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    expect(bgColsOnRow(cells, newestAnswer.y, hoverRgb)).toEqual([])

    clickAt(vt, newestAnswer.x + 2, newestAnswer.y)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(true)
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(true)

    // Clicking blank space in the stream while confirmation-locked STILL keeps Views drawer open!
    const lockedTop = screen.contentTail()!.top
    // Scroll up slightly to find a blank row in stream or use gap row between turns.
    const blankLockedRow = grid.findIndex((row, index) => index > 0 && index < opsChip.y - 2 && row.trim() === '')
    if (blankLockedRow >= 0) {
      clickAt(vt, 10, blankLockedRow)
      grid = await flush()
      expect(runtime.surfaces.views.isEntered).toBe(true)
    }
    // Wheeling inside the open Views drawer never pulls the main stream!
    wheelAt(vt, 'up', wipeBtn.x + 1, wipeBtn.y)
    grid = await flush()
    expect(screen.contentTail()!.top).toBe(lockedTop)

    // Cancel confirmation (press Esc) -> now Views drawer is NOT locked, so blank click in conversation stream dismisses it cleanly!
    vt.sendInput('\x1b')
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(true)
    expect(runtime.surfaces.views.blocksPointerLeave()).toBe(false)
    // Switch to `short` view so empty space below all rows is unambiguously blank stream viewport space.
    transcript.show('short')
    grid = await flush()
    const queuedWhileViews = findText(grid, 'QueuedFollowupDraft')
    const openBlankRow = queuedWhileViews.y + 2
    expect(grid[openBlankRow]!.trim()).toBe('')
    clickAt(vt, 10, openBlankRow)
    grid = await flush()
    expect(runtime.surfaces.views.isEntered).toBe(false)
    expect(editorHandle.extensions.focused).toBe(true)
    transcript.show('main')
    grid = await flush()

    // 9. Windowed list in a modal overlay supports direct drag-to-copy without Shift!
    const modalHandle = ctx.mayflyOverlays.open({
      id: 'copyable-list',
      capturing: true,
      dismissible: true,
      anchor: 'center',
      width: 44,
    }, ui.surface({
      title: 'Sessions',
      chrome: 'overlay',
      child: ui.list({
        id: 'sess',
        role: 'browse',
        items: [
          { id: 's1', label: 'SessionTokenAlpha99' },
          { id: 's2', label: 'SessionTokenBeta42' },
        ],
      }),
    }))
    grid = await flush()
    const sessPos = findText(grid, 'SessionTokenAlpha99')
    const oscBeforeListDrag = copiedOsc52(vt).length
    dragAcross(vt, sessPos.x, sessPos.y, sessPos.x + 'SessionTokenAlpha'.length, sessPos.y)
    await flush()
    expect(copiedOsc52(vt).slice(oscBeforeListDrag).some(text => text.includes('SessionTokenAlpha'))).toBe(true)
    modalHandle.close()
    await flush()

    // 10. Modal overlay ScrollRegion scrollbar omits full-height selectedBg hover stripe and supports smooth press+drag scrubbing!
    const scrollModal = ctx.mayflyOverlays.open({
      id: 'drag-scroll-modal',
      capturing: true,
      dismissible: true,
      anchor: 'center',
      width: 44,
    }, ui.surface({
      title: 'LongLog',
      chrome: 'overlay',
      child: ui.scroll(
        ui.stack.column(Array.from({ length: 24 }, (_, i) => ui.text(`LogLine-${String(i).padStart(2, '0')}`))),
        { height: 4, scrollbar: true },
      ),
    }))
    grid = await flush()
    const log0Pos = findText(grid, 'LogLine-00')
    const ruleRow = grid.find(row => row.includes('━━━━━━'))!
    const barX = ruleRow.lastIndexOf('━') - 2
    // Hovering modal scrollbar column emits NO full-height selectedBg stripe!
    mark = vt.output.length
    moveAt(vt, barX, log0Pos.y + 1)
    await waitForRender()
    expect(vt.output.slice(mark)).not.toContain(hoverOpen)
    // Press + drag modal scrollbar down to bottom scrubs cleanly to LogLine-23, then dragging back up returns to LogLine-00!
    dragAcross(vt, barX, log0Pos.y + 1, barX - 4, log0Pos.y + 5)
    grid = await flush()
    expect(grid.join('\n')).toContain('LogLine-23')
    dragAcross(vt, barX, log0Pos.y + 3, barX - 4, log0Pos.y - 2)
    grid = await flush()
    expect(grid.join('\n')).toContain('LogLine-00')
    scrollModal.close()
    await flush()

    lockedPane.dispose()
    offTail()
    offJump()
    transcript.dispose()
    editorHandle.dispose()
  })
})
