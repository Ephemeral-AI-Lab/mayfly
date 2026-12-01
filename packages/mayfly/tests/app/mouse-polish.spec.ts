/**
 * Phase 2 app-level mouse polish: Launch Splash clickable recent sessions,
 * non-focusable NotificationLine clickable cues, and live `mayfly.mouse` preference resolution.
 * @module @ephemeral-ai/mayfly/tests/app/mouse-polish
 */
import { Context } from '@deepseek-ai/cordis'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { ui, type MayflyFeedback, type MayflyListNode, type MayflyUiEvent, type MayflyUiEventContext, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import * as MayflyUiProvider from '@ephemeral-ai/mayfly-ui/provider'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoteBannerComponent } from '../../src/app/banner.ts'
import { RemoteNotifications, type RemoteNotificationPresentation } from '../../src/app/notifications.ts'
import { RemoteStartupController } from '../../src/app/startup.ts'
import { HostKey, type HostClient, type HostConnectionState, type SessionRef } from '../../src/client/types.ts'
import { STREAM } from '../../src/components/transcript-view.ts'
import { resolveMouseMode, type MayflyPointerEvent } from '../../src/core/mouse.ts'
import type { MayflyNodeSlot, MayflyNodeSlotOptions } from '../../src/core/node-slot.ts'
import type { MayflyScreenService } from '../../src/core/screen.ts'
import type { MayflyComponents } from '../../src/core/types.ts'
import * as Frontend from '../../src/frontend/index.ts'
import type { TranscriptEntryModel } from '../../src/frontend/models.ts'
import { currentMayflySettings, DEFAULT_SETTINGS, resolveMayflySettings, type MayflySettings } from '../../src/frontend/settings.ts'
import { MAYFLY_VERSION } from '../../src/transcript/banner-content.ts'
import type { RemotePresentationFacts } from '../../src/transcript/remote-model.ts'
import { SPLASH_LIST_MAX, type SplashContent } from '../../src/transcript/splash.ts'
import { createTranscriptModel, TranscriptController, type TranscriptScreen } from '../../src/transcript/transcript-model.ts'
import { fakeMayflyComponents, plain, plainColors } from './render-fixture.ts'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function pointerEvent(overrides: Partial<MayflyPointerEvent> = {}): MayflyPointerEvent {
  return {
    kind: 'click',
    button: 'left',
    localX: 0,
    localY: 0,
    screenX: 0,
    screenY: 0,
    modifiers: { shift: false, alt: false, ctrl: false },
    isWindowActivation: false,
    ...overrides,
  }
}

function deferred() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function sessionSummary(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: SessionId(id),
    displayTitle: id,
    running: false,
    blank: false,
    updatedAt: Date.now(),
    retainedBy: { selected: 0, bound: 0, views: 0 },
    ...overrides,
  } as SessionSummary
}

function makeHost(key: string, rows: readonly SessionSummary[] = []) {
  const catalog = new Set<() => void>()
  const connections = new Set<() => void>()
  const refresh = vi.fn(async () => {})
  let summaries = rows
  let generation = 1
  let status: HostConnectionState['status'] = 'connected'
  const client = {
    key: HostKey(key),
    sessions: {
      refresh,
      list: {
        getSnapshot: () => ({ ids: summaries.map(row => row.id), byId: Object.fromEntries(summaries.map(row => [row.id, row])) }) as SessionListState,
        subscribe: (listener: () => void) => { catalog.add(listener); return () => { catalog.delete(listener) } },
      },
    },
    state: {
      getSnapshot: () => ({ status, generation }),
      subscribe: (listener: () => void) => { connections.add(listener); return () => { connections.delete(listener) } },
    },
  } as unknown as HostClient
  return {
    client,
    reconnect() { generation += 1; status = 'connected'; for (const listener of Array.from(connections)) listener() },
  }
}

const BASE_FACTS: RemotePresentationFacts = {
  ref: undefined,
  cwd: '/work/mayfly',
  title: undefined,
  model: 'deepseek-chat',
  provider: 'deepseek',
  mode: undefined,
  status: undefined,
  queue: [],
  contextTokens: 0,
  contextWindow: undefined,
  active: false,
  phase: 'idle',
}

const SPLASH: SplashContent = {
  version: MAYFLY_VERSION,
  labels: {
    slogan: 'ephemeral agents, enduring works',
    recent: 'Recent sessions',
    more: '↑ browse · /sessions for all',
    moreFocused: '↵ resume · esc back',
    empty: 'No sessions here yet',
    emptyHint: 'Describe a task below to start one.',
  },
  recent: [
    { id: 'sess-alpha', title: 'Alpha session', project: 'mayfly', age: '2m ago', live: true },
    { id: 'sess-beta', title: 'Beta session', project: 'mayfly', age: '1h ago', live: false },
  ],
}

describe('Launch Splash clickable recent sessions', () => {
  it('classifies recent session rows with 1-col gutter inset as chrome and dispatches clicks while ignoring activation/non-left/margins', () => {
    const components = fakeMayflyComponents()
    let splash: SplashContent | 'pending' | undefined = SPLASH
    let rows = 22
    let currentComponents: MayflyComponents = components
    const onSelectRecent = vi.fn()
    const banner = new RemoteBannerComponent(plainColors(), components, () => BASE_FACTS, {
      splash: () => splash,
      rows: () => rows,
      components: () => currentComponents,
      onSelectRecent,
    })

    const width = 100
    const rendered = plain(banner.render(width))
    const alphaY = rendered.findIndex(line => line.includes('Alpha session'))
    const betaY = rendered.findIndex(line => line.includes('Beta session'))
    const headingY = rendered.findIndex(line => line.includes('Recent sessions'))
    expect(alphaY).toBeGreaterThan(0)
    expect(betaY).toBe(alphaY + 1)
    expect(headingY).toBe(alphaY - 1)

    // GutterComponent squeezes width by 2 (inner=98) and pads 1 column on the left.
    const innerWidth = width - 2
    const listWidth = Math.min(innerWidth - 4, SPLASH_LIST_MAX)
    const startCol = 1 + Math.floor((innerWidth - listWidth) / 2)
    const endCol = startCol + listWidth - 1

    expect(banner.hitKind(startCol, alphaY, width, rows)).toEqual({
      kind: 'chrome',
      targetKey: 'splash-recent:0',
      hoverRect: { x: startCol, y: alphaY, width: listWidth, height: 1 },
    })
    expect(banner.hitKind(endCol, betaY, width, rows)).toEqual({
      kind: 'chrome',
      targetKey: 'splash-recent:1',
      hoverRect: { x: startCol, y: betaY, width: listWidth, height: 1 },
    })
    expect(banner.hitKind(startCol - 1, alphaY, width, rows)).toEqual({ kind: 'none' })
    expect(banner.hitKind(endCol + 1, alphaY, width, rows)).toEqual({ kind: 'none' })
    expect(banner.hitKind(startCol, headingY, width, rows)).toEqual({ kind: 'none' })
    expect(banner.hitKind(startCol, alphaY, 0, rows)).toEqual({ kind: 'none' })

    // Left click resumes the exact session index; right click and window-activation click are ignored.
    expect(banner.handlePointer(pointerEvent({ localX: startCol, localY: betaY }), width, rows)).toBe(true)
    expect(onSelectRecent).toHaveBeenCalledExactlyOnceWith(1)
    expect(banner.handlePointer(pointerEvent({ button: 'right', localX: startCol, localY: alphaY }), width, rows)).toBe(false)
    expect(banner.handlePointer(pointerEvent({ isWindowActivation: true, localX: startCol, localY: alphaY }), width, rows)).toBe(false)
    expect(banner.handlePointer(pointerEvent({ localX: startCol, localY: headingY }), width, rows)).toBe(false)
    expect(onSelectRecent).toHaveBeenCalledOnce()

    // ASCII presentation drops the mark and shifts recent rows upward; hit testing follows the exact layout.
    currentComponents = { ...components, presentation: { glyphs: 'ascii', monochrome: false, reducedMotion: false } }
    const asciiRendered = plain(banner.render(width))
    const asciiAlphaY = asciiRendered.findIndex(line => line.includes('Alpha session'))
    expect(asciiAlphaY).not.toBe(alphaY)
    expect(banner.hitKind(startCol, asciiAlphaY, width, rows)).toEqual({
      kind: 'chrome',
      targetKey: 'splash-recent:0',
      hoverRect: { x: startCol, y: asciiAlphaY, width: listWidth, height: 1 },
    })

    // Pending splash, normal banner, and banner without callback return 'none'.
    splash = 'pending'
    expect(banner.hitKind(startCol, asciiAlphaY, width, rows)).toEqual({ kind: 'none' })
    splash = undefined
    expect(banner.hitKind(startCol, asciiAlphaY, width, rows)).toEqual({ kind: 'none' })
    const noHandler = new RemoteBannerComponent(plainColors(), components, () => BASE_FACTS, { splash: () => SPLASH })
    expect(noHandler.hitKind(startCol, alphaY, width, rows)).toEqual({ kind: 'none' })
    const noRows = new RemoteBannerComponent(plainColors(), components, () => BASE_FACTS, { splash: () => SPLASH, onSelectRecent })
    expect(noRows.hitKind(startCol, 0, width, 1)).toEqual({ kind: 'none' })
  })

  it('fences RemoteStartupController.selectRecent against bounds, concurrent clicks, rejections, reconnects, and disposal', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(MayflyUiProvider)
    await ctx.plugin(Frontend)
    ctx.provide('mayflyKeymap', { matches: () => false } as never)
    let settings: MayflySettings = { ...DEFAULT_SETTINGS, startup: 'splash', reducedMotion: true }
    ctx.get('mayflyInteractionState')!.settingsSource = () => settings

    const primary = makeHost('one', [
      sessionSummary('first', { cwd: '/work', updatedAt: 200 }),
      sessionSummary('second', { cwd: '/work', updatedAt: 100 }),
    ])
    let client: HostClient | undefined = primary.client
    let current: SessionRef | undefined
    const topology = new Set<() => void>()
    const render = vi.fn()
    const resume = vi.fn<((id: string) => void | Promise<void>)>()
    const startup = new RemoteStartupController(ctx, { requestRender: render } as unknown as MayflyScreenService, {
      client: () => client,
      current: () => current,
      directory: () => '/work',
      subscribe: listener => { topology.add(listener); return () => { topology.delete(listener) } },
      resume,
      autocomplete: () => false,
    })
    cleanups.push(() => { startup.dispose() })

    // Before start / catalog load, clicks are ignored.
    expect(startup.selectRecent(0)).toBe(false)
    startup.start()
    await vi.waitFor(() => { expect((startup.splash() as SplashContent).recent).toHaveLength(2) })

    // Invalid indices are refused.
    expect(startup.selectRecent(-1)).toBe(false)
    expect(startup.selectRecent(2)).toBe(false)
    expect(startup.selectRecent(0.5)).toBe(false)

    // Synchronous resume works immediately.
    resume.mockReturnValueOnce(undefined)
    expect(startup.selectRecent(0)).toBe(true)
    expect(resume).toHaveBeenCalledExactlyOnceWith('first')

    // Async resume blocks concurrent double-clicks until settled (including rejection without unhandledRejection).
    const firstPending = deferred()
    resume.mockReturnValueOnce(firstPending.promise)
    expect(startup.selectRecent(1)).toBe(true)
    expect(startup.selectRecent(0)).toBe(false)
    firstPending.reject(new Error('network blip'))
    await Promise.resolve()
    await Promise.resolve()

    // Once rejected resume settles, another click is admitted.
    const secondPending = deferred()
    resume.mockReturnValueOnce(secondPending.promise)
    expect(startup.selectRecent(0)).toBe(true)
    expect(startup.selectRecent(1)).toBe(false)

    // Reconnect increments epoch and resets resuming, fencing the stale promise settlement.
    primary.reconnect()
    await vi.waitFor(() => { expect((startup.splash() as SplashContent).recent).toHaveLength(2) })
    const thirdPending = deferred()
    resume.mockReturnValueOnce(thirdPending.promise)
    expect(startup.selectRecent(1)).toBe(true)
    secondPending.resolve()
    await secondPending.promise
    // Stale settlement must not clear the new in-flight resume lock.
    expect(startup.selectRecent(0)).toBe(false)
    thirdPending.resolve()
    await thirdPending.promise

    // Leaving splash (selecting a session or changing startup setting) refuses clicks.
    current = { host: primary.client.key, sessionId: SessionId('first') }
    for (const listener of Array.from(topology)) listener()
    expect(startup.selectRecent(0)).toBe(false)
    current = undefined
    settings = { ...settings, startup: 'conversation' }
    ctx.emit('mayfly/settings-source-ready', settings)
    expect(startup.selectRecent(0)).toBe(false)

    // Disposal permanently refuses clicks and suppresses late settlement mutations.
    settings = { ...settings, startup: 'splash' }
    ctx.emit('mayfly/settings-source-ready', settings)
    await vi.waitFor(() => { expect((startup.splash() as SplashContent).recent).toHaveLength(2) })
    const fourthPending = deferred()
    resume.mockReturnValueOnce(fourthPending.promise)
    expect(startup.selectRecent(0)).toBe(true)
    startup.dispose()
    fourthPending.resolve()
    await fourthPending.promise
    expect(startup.selectRecent(0)).toBe(false)
  })
})

describe('NotificationLine clickable cues (non-focusable)', () => {
  it('registers passive pane child clicks, dispatches chip/toggle/conversation actions cleanly, and unregisters on dispose', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(MayflyUiProvider)
    await ctx.plugin(Frontend)

    const handlers = new Map<string, (childId: string) => boolean>()
    const unregister = vi.fn((paneId: string) => { handlers.delete(paneId) })
    ctx.provide('mayflyScreen', {
      registerPaneChildClick(paneId: string, handler: (childId: string) => boolean) {
        handlers.set(paneId, handler)
        return () => { unregister(paneId) }
      },
    } as never)

    let presentation: RemoteNotificationPresentation = { sessionId: 'one' }
    const notifications = new RemoteNotifications(ctx, () => presentation)
    cleanups.push(() => { notifications.dispose() })

    const click = (childId: string): boolean => handlers.get('mayfly.pane.notification')!(childId)
    expect(handlers.has('mayfly.pane.notification')).toBe(true)

    // Chip click emits `mayfly/request-new-messages` only when chip is active.
    const onNewMessages = vi.fn()
    const offNew = ctx.on('mayfly/request-new-messages', onNewMessages)
    cleanups.push(offNew)
    expect(click('notification.chip')).toBe(false)
    ctx.emit('mayfly/content-tail-changed', 'Back to bottom · End')
    expect(click('notification.chip')).toBe(true)
    expect(onNewMessages).toHaveBeenCalledOnce()

    // Toggle click emits `mayfly/request-toggle-agent-view` only in prompt mode when toggle is visible.
    const onToggle = vi.fn()
    const offToggle = ctx.on('mayfly/request-toggle-agent-view', onToggle)
    cleanups.push(offToggle)
    expect(click('notification.toggle')).toBe(false)
    presentation = { sessionId: 'one', toggle: 'Ctrl+P btw · Ctrl+L close' }
    notifications.refresh()
    expect(click('notification.toggle')).toBe(true)
    expect(onToggle).toHaveBeenCalledOnce()

    // Panel open suppresses all cue clicks.
    ctx.emit('mayfly/panel-open-changed', true)
    expect(click('notification.chip')).toBe(false)
    expect(click('notification.toggle')).toBe(false)
    ctx.emit('mayfly/panel-open-changed', false)

    // Conversation mode cues refuse when in prompt mode or when conversation slot is missing,
    // while the Back to bottom chip stays visible AND clickable in prompt, conversation, and search-select modes.
    expect(click('notification.key.back')).toBe(false)
    ctx.emit('mayfly/focus-mode-changed', 'conversation')
    expect(click('notification.toggle')).toBe(false)
    expect(click('notification.key.back')).toBe(false)
    const convNode = JSON.stringify(ctx.mayflyPanes.list().find(entry => entry.id === 'mayfly.pane.notification')?.node ?? null)
    expect(convNode).toContain('notification.key.back')
    expect(convNode).toContain('notification.chip')
    expect(click('notification.chip')).toBe(true)
    expect(onNewMessages).toHaveBeenCalledTimes(2)

    // Mount a real `'slot'` model for `'transcript.conversation'` matching TranscriptController's wire shape.
    const received: MayflyUiEvent[] = []
    let reportOnce: MayflyFeedback | undefined
    const endpoint = {
      async prepare(event: MayflyUiEvent, eventCtx: MayflyUiEventContext) {
        received.push(event)
        if (reportOnce !== undefined) {
          eventCtx.report(reportOnce)
          reportOnce = undefined
        }
        return Object.freeze({ reply: undefined, publish: () => false })
      },
    }
    const streamNode = ui.stack.column([
      ui.list({
        id: STREAM.list,
        role: 'browse',
        items: [
          { id: 'turn-1:prompt', label: 'hello' },
          { id: 'turn-1:answer', label: 'world' },
        ],
      }),
      ui.actions({
        id: STREAM.keys,
        scope: STREAM.list,
        items: [
          { id: STREAM.copy, semantic: 'copy', label: 'Copy', hidden: true },
          { id: STREAM.open, semantic: 'external', label: 'Open in editor', hidden: true },
        ],
      }),
    ])
    const slotModel = ctx.mayflyUiInteraction.upsert('slot', {
      id: 'transcript.conversation',
      node: streamNode,
      revision: 1,
      source: [],
      scope: { kind: 'app', targetId: 'transcript.conversation' },
      update: { reason: 'data' },
      events: endpoint,
      definition: {},
    })

    // Expand needs a focused row; once focused, emits selection-accept.
    slotModel.updateChoice({ pagePath: [], controlId: STREAM.list }, { kind: 'focus', id: 'turn-1:answer' })
    expect(click('notification.key.expand')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'selection-accept', controlId: STREAM.list, selectedIds: ['turn-1:answer'] })

    // Copy and open dispatch through declared STREAM.keys actions.
    expect(click('notification.key.copy')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', actionId: STREAM.copy })
    expect(click('notification.key.open')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', actionId: STREAM.open })

    // Search, copy-raw, and back dispatch key actions directly to the slot endpoint; feedback/queued cues respect row type.
    expect(click('notification.key.search')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.findDown })
    expect(click('notification.key.copy-raw')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.copyRaw })
    reportOnce = { severity: 'info', message: 'Reported from endpoint' }
    expect(click('notification.key.back')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.leave })
    expect(ctx.mayflyUiInteraction.notificationSnapshot()).toContainEqual(expect.objectContaining({ message: 'Reported from endpoint' }))

    // Unknown key id and wrong row types are rejected.
    expect(click('notification.key.unknown')).toBe(false)
    expect(click('notification.key.feedback')).toBe(false)
    expect(click('notification.key.queued-edit')).toBe(false)
    expect(click('notification.key.queued-steer')).toBe(false)
    expect(click('notification.key.queued-cancel')).toBe(false)

    // Assistant row unlocks feedback only.
    ctx.emit('mayfly/focus-row-changed', 'assistant')
    expect(click('notification.key.feedback')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.feedback })
    expect(click('notification.key.queued-edit')).toBe(false)

    // Queued row unlocks edit, steer, and cancel; steering row unlocks edit and cancel (not steer).
    ctx.emit('mayfly/focus-row-changed', 'queued')
    expect(click('notification.key.queued-edit')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.queuedEdit })
    expect(click('notification.key.queued-steer')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.queuedSteer })
    expect(click('notification.key.queued-cancel')).toBe(true)
    expect(received.at(-1)).toMatchObject({ kind: 'activate', controlId: 'keys', actionId: STREAM.queuedCancel })

    ctx.emit('mayfly/focus-row-changed', 'steering')
    expect(click('notification.key.queued-steer')).toBe(false)
    expect(click('notification.key.queued-edit')).toBe(true)
    expect(click('notification.key.queued-cancel')).toBe(true)

    // search-select mode allows expand/copy/search/copy-raw/back AND Back to bottom chip, but not open or queued/feedback actions.
    ctx.emit('mayfly/focus-mode-changed', 'search-select')
    const searchNode = JSON.stringify(ctx.mayflyPanes.list().find(entry => entry.id === 'mayfly.pane.notification')?.node ?? null)
    expect(searchNode).toContain('notification.key.back')
    expect(searchNode).toContain('notification.chip')
    expect(click('notification.chip')).toBe(true)
    expect(onNewMessages).toHaveBeenCalledTimes(3)
    expect(click('notification.key.open')).toBe(false)
    expect(click('notification.key.feedback')).toBe(false)
    expect(click('notification.key.queued-edit')).toBe(false)
    expect(click('notification.key.copy')).toBe(true)
    expect(click('notification.key.back')).toBe(true)

    // Expand with no focused row returns false.
    const emptySlot = ctx.mayflyUiInteraction.upsert('slot', {
      id: 'transcript.conversation',
      node: ui.list({ id: STREAM.list, role: 'browse', items: [] }),
      revision: 2,
      source: [],
      scope: { kind: 'app', targetId: 'transcript.conversation' },
      update: { reason: 'data' },
      events: endpoint,
      definition: {},
    })
    expect(emptySlot.choice({ pagePath: [], controlId: STREAM.list })?.focusedId).toBeUndefined()
    expect(click('notification.key.expand')).toBe(false)

    // Dispose unregisters the pane child click handler and ignores any stale callback invocation.
    const stale = handlers.get('mayfly.pane.notification')!
    notifications.dispose()
    expect(unregister).toHaveBeenCalledExactlyOnceWith('mayfly.pane.notification')
    expect(handlers.has('mayfly.pane.notification')).toBe(false)
    expect(stale('notification.chip')).toBe(false)
  })
})

describe('Live mayfly.mouse preference resolution', () => {
  it('resolves Host preference values and honors MAYFLY_MOUSE env overrides across live settings updates', async () => {
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(MayflyUiProvider)
    await ctx.plugin(Frontend)

    const state = ctx.get('mayflyInteractionState')!
    expect(currentMayflySettings(ctx).mouse).toBe('on')
    expect(resolveMouseMode(currentMayflySettings(ctx).mouse, {})).toBe('on')

    const applied: string[] = []
    const sync = (env: Readonly<Record<string, string | undefined>> = {}): void => {
      applied.push(resolveMouseMode(currentMayflySettings(ctx).mouse, env))
    }
    const off = ctx.on('mayfly/settings-source-ready', () => { sync({}) })
    cleanups.push(off)

    const scrollSettings = resolveMayflySettings({ mouse: 'scroll' })
    state.settingsSource = () => scrollSettings
    ctx.emit('mayfly/settings-source-ready', scrollSettings)

    const offSettings = resolveMayflySettings({ mouse: 'off' })
    state.settingsSource = () => offSettings
    ctx.emit('mayfly/settings-source-ready', offSettings)

    expect(applied).toEqual(['scroll', 'off'])
    // Environment override always takes precedence over the persisted setting.
    expect(resolveMouseMode(currentMayflySettings(ctx).mouse, { MAYFLY_MOUSE: 'on' })).toBe('on')
    expect(resolveMouseMode(currentMayflySettings(ctx).mouse, { MAYFLY_MOUSE: 'scroll' })).toBe('scroll')
    expect(resolveMouseMode('on', { MAYFLY_MOUSE: 'off' })).toBe('off')

    // Unload stops observing future settings emissions.
    off()
    state.settingsSource = () => resolveMayflySettings({ mouse: 'on' })
    ctx.emit('mayfly/settings-source-ready', state.settingsSource())
    expect(applied).toEqual(['scroll', 'off'])
  })
})

describe('TranscriptController mouse Ctrl+X entry and conversation-mode jumpNew', () => {
  it('pins the clicked block without jumping scroll, exposes its row actions, and lets jumpNew jump to bottom in conversation mode', () => {
    const published: (MayflyUiNode | null)[] = []
    let mountedOptions: MayflyNodeSlotOptions | undefined
    let currentCursor: string | undefined
    let layoutListener: (() => void) | undefined
    let trackedRowValue: number | undefined = 8
    const focusRow = vi.fn((_control: string, itemId: string) => { currentCursor = itemId })
    const lease: MayflyNodeSlot = {
      id: 'transcript.conversation',
      disposed: false,
      set: (node) => { published.push(node) },
      setTurns: () => {},
      setMarked: () => {},
      focus: () => {},
      release: () => {},
      setKeys: () => {},
      spotlight: () => {},
      focusRow,
      track: () => {},
      trackedRow: () => trackedRowValue,
      cursorRow: () => 2,
      cursor: () => currentCursor,
      dispose: () => {},
    }
    const followContent = vi.fn()
    const scrollContentTo = vi.fn()
    let away = false
    let top = 20
    const screen = {
      mountNodeSlot: (_id: string, opts: MayflyNodeSlotOptions) => {
        mountedOptions = opts
        return lease
      },
      followContent,
      requestRender: vi.fn(),
      watchContentTail: (listener: () => void) => { layoutListener = listener; return () => { layoutListener = undefined } },
      contentTail: () => ({ away, top, viewport: 10, rows: 30 }),
      scrollContentTo,
      scrollContent: vi.fn(() => true),
    } as unknown as TranscriptScreen

    const modes: string[] = []
    const rows: (string | undefined)[] = []
    const controller = new TranscriptController({
      t: key => key,
      queued: () => [],
      publishCost: () => 0,
      rows: { copy: () => {}, open: () => {}, queued: () => {}, feedback: () => {} },
      focusMode: mode => { modes.push(mode) },
      focusRow: row => { rows.push(row) },
    })
    cleanups.push(() => { controller.dispose() })

    const entries: TranscriptEntryModel[] = [
      { id: 'user:1', kind: 'transcript-user', seq: 1, updatedSeq: 1, turn: 1, text: 'first question', attachments: [] },
      { id: 'assistant:1', kind: 'transcript-assistant', seq: 2, updatedSeq: 2, turn: 1, step: 1, streaming: false, messageId: 'msg-1', text: 'first answer' },
      { id: 'user:2', kind: 'transcript-user', seq: 3, updatedSeq: 3, turn: 2, text: 'second question', attachments: [] },
      { id: 'assistant:2', kind: 'transcript-assistant', seq: 4, updatedSeq: 4, turn: 2, step: 1, streaming: false, messageId: 'msg-2', text: 'second answer' },
    ]
    let currentModel = createTranscriptModel('s1', entries)
    controller.setView('main', () => currentModel)
    controller.show('main')
    controller.attach(screen)

    const latestList = (): MayflyListNode => {
      const node = published.at(-1)!
      return (node.kind === 'stack' ? node.children[0]!.node : node) as MayflyListNode
    }
    const firstAnswerId = latestList().items.find(item => item.label.includes('first answer') && item.disabled !== true)?.id
      ?? latestList().items.find(item => item.id.includes('assistant:1') && item.disabled !== true)!.id
    const newestSelectableId = latestList().items.findLast(item => item.disabled !== true)!.id
    expect(firstAnswerId).not.toBe(newestSelectableId)

    away = true
    top = 0
    followContent.mockClear()
    scrollContentTo.mockClear()
    focusRow.mockClear()

    // Simulate mouse click on an earlier assistant block while scrolled up (prompt -> conversation without scroll jump).
    mountedOptions!.onPointerFocus!(firstAnswerId)
    mountedOptions!.onFocusChange!(true)
    layoutListener?.()
    expect(followContent).not.toHaveBeenCalled()
    expect(scrollContentTo).not.toHaveBeenCalled()
    expect(focusRow).toHaveBeenCalledWith(STREAM.list, firstAnswerId)
    expect(latestList().focusItem?.id).toBe(firstAnswerId)
    expect(modes.at(-1)).toBe('conversation')
    expect(rows.at(-1)).toBe('assistant')

    // Clicking Back to bottom (`jumpNew()`) in conversation mode moves selection to the newest row and follows tail.
    controller.jumpNew()
    expect(followContent).toHaveBeenCalledOnce()
    expect(latestList().focusItem?.id).toBe(newestSelectableId)
    expect(focusRow).toHaveBeenLastCalledWith(STREAM.list, newestSelectableId)

    // Leaving conversation mode and re-entering via keyboard Ctrl+X still jumps to tail and newest row.
    mountedOptions!.onFocusChange!(false)
    followContent.mockClear()
    mountedOptions!.onFocusChange!(true)
    mountedOptions!.onFocus!()
    expect(followContent).toHaveBeenCalledOnce()
    expect(latestList().focusItem?.id).toBe(newestSelectableId)

    // If an unread New messages marker arrives while scrolled away in conversation mode, jumpNew scrolls to the marker first,
    // and once already at/past the marker, jumps the cursor to the newest row and follows the tail.
    away = false
    top = 20
    controller.refresh(true)
    away = true
    top = 0
    trackedRowValue = 8
    currentModel = createTranscriptModel('s1', [
      ...entries,
      { id: 'user:3', kind: 'transcript-user', seq: 5, updatedSeq: 5, turn: 3, text: 'new turn', attachments: [] },
    ])
    controller.refresh(true)
    const afterNewTurnId = latestList().items.findLast(item => item.disabled !== true)!.id
    followContent.mockClear()
    scrollContentTo.mockClear()
    controller.jumpNew()
    expect(scrollContentTo).toHaveBeenCalledWith(5)
    expect(followContent).not.toHaveBeenCalled()
    top = 5
    controller.jumpNew()
    expect(followContent).toHaveBeenCalledOnce()
    expect(latestList().focusItem?.id).toBe(afterNewTurnId)
    expect(focusRow).toHaveBeenLastCalledWith(STREAM.list, afterNewTurnId)
  })
})
