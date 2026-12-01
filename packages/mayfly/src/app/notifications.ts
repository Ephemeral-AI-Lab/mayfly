/**
 * The reference notification row over Remote-local presentation and feedback.
 * No Host Session events or Agent objects are retained here.
 * @module @ephemeral-ai/mayfly/app/notifications
 */

import type { Context, Events } from '@deepseek-ai/cordis'
import { ACTIVITY_LOCALE, mountTranscriptLocale } from '../transcript/locale.ts'
import { NotificationLine, type NotificationFacts, type NotificationKeyPart, type NotificationRowFacts } from '../components/notification-line.ts'
import { STREAM } from '../components/transcript-view.ts'
import { memoizedLocaleTranslator } from '../frontend/locale.ts'

import type { MayflyFeedback, MayflyFeedbackRecord, MayflyTranslate } from '@ephemeral-ai/mayfly-ui'

declare module '@deepseek-ai/cordis' {
  interface Events {
    /** The notification row's conversation toggle cue was clicked. */
    'mayfly/request-toggle-agent-view'(): void
  }
}

/** Transient command and operation feedback owned by the remote editor. */
export interface RemoteNotice {
  /** Replace the current notice; an empty string clears it. */
  set(text: string, severity?: MayflyFeedbackRecord['severity'], detail?: string): void
}

/** Readonly facts of the currently displayed Remote conversation and prompt. */
export interface RemoteNotificationPresentation {
  readonly hostKey?: string | undefined
  readonly sessionId?: string | undefined
  readonly running?: boolean | undefined
  readonly quietHints?: 'full' | 'off' | undefined
  /** Translated conversation-switch and close key hints when another conversation is retained. */
  readonly toggle?: string | undefined
}

const HINTS = [
  'Ctrl+X conversation · ↓ views', 'Enter steer · Tab queue · Esc interrupt',
  'Ctrl+C clear · Ctrl+G editor', 'Shift+Tab plan · Ctrl+N model · ? help',
] as const
const RANK: Readonly<Record<MayflyFeedbackRecord['severity'], number>> = { info: 0, success: 1, warning: 2, error: 3 }
type RemoteFocusMode = Parameters<Events['mayfly/focus-mode-changed']>[0]
type RemoteFocusRow = Parameters<Events['mayfly/focus-row-changed']>[0]

function visibleNotice(records: readonly MayflyFeedbackRecord[], sessionId: string | undefined): NotificationFacts | undefined {
  const visible = records.filter(record => record.scope.kind === 'app' || record.scope.kind === 'session' && record.scope.sessionId === sessionId)
    .toSorted((left, right) => RANK[left.severity] - RANK[right.severity] || left.createdAt - right.createdAt)
  const top = visible.at(-1)
  return top === undefined ? undefined : {
    severity: top.severity, message: top.message,
    ...top.tail === undefined ? {} : { tail: top.tail }, ...visible.length > 1 ? { waiting: visible.length - 1 } : {},
  }
}

const STREAM_KEY_ACTIONS: Readonly<Record<string, string>> = {
  'notification.key.queued-edit': STREAM.queuedEdit,
  'notification.key.queued-steer': STREAM.queuedSteer,
  'notification.key.queued-cancel': STREAM.queuedCancel,
  'notification.key.feedback': STREAM.feedback,
  'notification.key.search': STREAM.findDown,
  'notification.key.copy-raw': STREAM.copyRaw,
  'notification.key.back': STREAM.leave,
}

function modeKeys(mode: RemoteFocusMode, row: RemoteFocusRow, t: MayflyTranslate): readonly NotificationKeyPart[] | undefined {
  if (mode === 'conversation' && (row === 'queued' || row === 'steering')) return [
    { id: 'notification.key.queued-edit', text: t('e edit'), priority: 1 },
    ...row === 'steering' ? [] : [{ id: 'notification.key.queued-steer', text: t('s send now'), priority: 3 }],
    { id: 'notification.key.queued-cancel', text: t('x cancel'), priority: 2 },
    { id: 'notification.key.expand', text: t('Enter expand'), priority: 4 },
    { id: 'notification.key.copy', text: t('c copy'), priority: 6 },
    { text: t('↑/↓ select'), priority: 5 },
    { id: 'notification.key.back', text: t('Esc/q back'), priority: 0 },
  ]
  if (mode === 'conversation' && row === 'assistant') return [
    { text: t('↑/↓ select'), priority: 1 },
    { id: 'notification.key.feedback', text: t('f feedback'), priority: 3 },
    { text: t('[/] turn'), priority: 4 },
    { id: 'notification.key.expand', text: t('Enter expand'), priority: 2 },
    { id: 'notification.key.copy', text: t('c copy'), priority: 5 },
    { id: 'notification.key.search', text: t('/ ? search'), priority: 4 },
    { id: 'notification.key.open', text: t('Ctrl+G editor'), priority: 6 },
    { id: 'notification.key.copy-raw', text: t('Shift+C JSON'), priority: 7 },
    { id: 'notification.key.back', text: t('Esc/q back'), priority: 0 },
  ]
  if (mode === 'conversation') return [
    { text: t('↑/↓ select'), priority: 1 },
    { text: t('[/] turn'), priority: 3 },
    { id: 'notification.key.expand', text: t('Enter expand'), priority: 2 },
    { id: 'notification.key.copy', text: t('c copy'), priority: 4 },
    { id: 'notification.key.search', text: t('/ ? search'), priority: 3 },
    { id: 'notification.key.open', text: t('Ctrl+G editor'), priority: 5 },
    { id: 'notification.key.copy-raw', text: t('Shift+C JSON'), priority: 6 },
    { id: 'notification.key.back', text: t('Esc/q back'), priority: 0 },
  ]
  if (mode === 'search-select') return [
    { text: t('↑/↓ or n/N match'), priority: 1 },
    { id: 'notification.key.expand', text: t('Enter expand'), priority: 2 },
    { id: 'notification.key.copy', text: t('c copy'), priority: 4 },
    { id: 'notification.key.search', text: t('/ ? new search'), priority: 3 },
    { id: 'notification.key.copy-raw', text: t('Shift+C JSON'), priority: 5 },
    { id: 'notification.key.back', text: t('Esc end search'), priority: 0 },
  ]
  return undefined
}

/** Instance-owned notification pane, core focus hints, and command feedback. */
export class RemoteNotifications {
  readonly notice: RemoteNotice
  private readonly cleanups: Array<() => void> = []
  private readonly pane
  private readonly owner
  private readonly t: MayflyTranslate
  private chip: string | undefined
  private wait: string | undefined
  private promptHint: string | undefined
  private recall: { readonly index: number, readonly total: number } | undefined
  private mode: RemoteFocusMode = 'prompt'
  private row: RemoteFocusRow
  private panelOpen = false
  private running = false
  private group = 0
  private shape = ''
  private serial = 0
  private scopeKey: string
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(
    private readonly ctx: Context,
    private readonly presentation: () => RemoteNotificationPresentation,
  ) {
    mountTranscriptLocale(ctx, 'transcript.activity', ACTIVITY_LOCALE)
    this.t = memoizedLocaleTranslator(ctx, 'transcript.activity').translate
    this.scopeKey = JSON.stringify([presentation().hostKey, presentation().sessionId])
    this.owner = ctx.mayflyUiInteraction.createNotificationOwner('mayfly.remote.prompt')
    this.notice = { set: (text, severity = 'info', detail) => {
      if (this.disposed) return
      if (text === '') { this.owner.clear('command'); return }
      const sessionId = presentation().sessionId
      const message = text.replace(/\s*[\r\n]+\s*/gu, ' · ').trim()
      this.owner.report('command', sessionId === undefined ? { kind: 'app', targetId: 'prompt' } : { kind: 'session', sessionId }, {
        severity, message, ...detail === undefined ? message === text ? {} : { detail: text } : { detail },
      }, `command/${++this.serial}`)
    } }
    this.pane = ctx.mayflyPanes.register({ id: 'mayfly.pane.notification', placement: 'bottom', priority: 9, narrow: 'bottom' }, NotificationLine(this.current()))
    const offChildClick = ctx.get('mayflyScreen')?.registerPaneChildClick?.('mayfly.pane.notification', childId => this.handleChildClick(childId))
    this.cleanups.push(
      ...offChildClick === undefined ? [] : [offChildClick],
      ctx.mayflyUiInteraction.subscribe(() => { this.refresh() }),
      ctx.mayflyLocale.subscribe(() => { this.refresh() }),
      ctx.on('mayfly/focus-mode-changed', next => { this.mode = next; this.refresh() }),
      ctx.on('mayfly/focus-row-changed', next => { this.row = next; this.refresh() }),
      ctx.on('mayfly/panel-open-changed', next => { this.panelOpen = next; this.refresh() }),
      ctx.on('mayfly/prompt-wait-changed', next => { this.wait = next; this.refresh() }),
      ctx.on('mayfly/prompt-hint-changed', next => { this.promptHint = next; this.refresh() }),
      ctx.on('mayfly/prompt-recall-changed', next => { this.recall = next; this.refresh() }),
      ctx.on('mayfly/content-tail-changed', next => { this.chip = next; this.refresh() }),
    )
    this.refresh()
    ctx.effect(() => () => { this.dispose() })
  }

  /** Preserve independent editor-extension feedback identities and full details. */
  report(id: string, feedback: MayflyFeedback): void {
    if (this.disposed) return
    this.refresh()
    const sessionId = this.presentation().sessionId
    this.owner.report(`editor-extension/${id}`, sessionId === undefined ? { kind: 'app', targetId: 'prompt' } : { kind: 'session', sessionId }, feedback, id)
  }

  /** An editor change retires this input owner's transient feedback. */
  clear(): void {
    if (!this.disposed) this.owner.clearAll()
  }

  refresh(): void {
    if (this.disposed) return
    const presentation = this.presentation()
    const scopeKey = JSON.stringify([presentation.hostKey, presentation.sessionId])
    if (scopeKey !== this.scopeKey) {
      this.scopeKey = scopeKey
      this.owner.clearAll()
    }
    const running = presentation.running === true
    if (running !== this.running) {
      this.running = running
      this.group = 0
      if (this.timer !== undefined) clearInterval(this.timer)
      this.timer = running ? setInterval(() => { this.group = (this.group + 1) % HINTS.length; this.refresh() }, 15_000) : undefined
      this.timer?.unref()
    }
    const facts = this.panelOpen ? undefined : this.current(presentation)
    const shape = JSON.stringify([this.panelOpen, facts])
    if (shape === this.shape) return
    this.shape = shape
    this.pane.set(this.panelOpen ? null : NotificationLine(facts))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup()
    this.owner.dispose()
    this.pane.dispose()
  }

  private handleChildClick(childId: string): boolean {
    if (this.disposed || this.panelOpen) return false
    if (childId === 'notification.chip') {
      if (this.chip === undefined) return false
      this.ctx.emit('mayfly/request-new-messages')
      return true
    }
    if (childId === 'notification.toggle') {
      if (this.mode !== 'prompt' || this.presentation().toggle === undefined) return false
      this.ctx.emit('mayfly/request-toggle-agent-view')
      return true
    }
    if (this.mode !== 'conversation' && this.mode !== 'search-select') return false
    const slot = this.ctx.mayflyUiInteraction.get('slot', 'transcript.conversation')
    if (slot === undefined) return false
    if (childId === 'notification.key.expand') {
      const focused = slot.choice({ pagePath: [], controlId: STREAM.list })?.focusedId
      if (focused === undefined) return false
      slot.emit({ kind: 'selection-accept', pagePath: [], controlId: STREAM.list, selectedIds: [focused] })
      return true
    }
    if (childId === 'notification.key.copy' || (childId === 'notification.key.open' && this.mode === 'conversation')) {
      slot.emit({ kind: 'activate', pagePath: [], controlId: STREAM.keys, actionId: childId === 'notification.key.copy' ? STREAM.copy : STREAM.open })
      return true
    }
    const actionId = STREAM_KEY_ACTIONS[childId]
    if (actionId === undefined) return false
    if (actionId === STREAM.queuedEdit || actionId === STREAM.queuedCancel) {
      if (this.mode !== 'conversation' || (this.row !== 'queued' && this.row !== 'steering')) return false
    } else if (actionId === STREAM.queuedSteer) {
      if (this.mode !== 'conversation' || this.row !== 'queued') return false
    } else if (actionId === STREAM.feedback) {
      if (this.mode !== 'conversation' || this.row !== 'assistant') return false
    }
    void slot.endpoint.prepare(
      { kind: 'activate', pagePath: [], controlId: 'keys', actionId },
      { surfaceId: slot.id, source: [], signal: new AbortController().signal, revision: slot.revision, operationId: `notification/${++this.serial}`, report: feedback => { this.report('notification', feedback) } },
    )
    return true
  }

  private current(facts = this.presentation()): NotificationRowFacts {
    const notice = visibleNotice(this.ctx.mayflyUiInteraction.notificationSnapshot(), facts.sessionId)
    const base = { ...notice === undefined ? {} : { notice }, ...this.chip === undefined ? {} : { chip: this.chip } }
    if (this.mode !== 'prompt') {
      const keys = modeKeys(this.mode, this.row, this.t)
      return { ...base, ...keys === undefined ? {} : { keys } }
    }
    const recall = this.recall === undefined ? undefined : this.t('↑ history {index}/{total}', this.recall)
    const hint = recall ?? this.promptHint ?? (facts.toggle === undefined ? this.t(HINTS[this.running && facts.quietHints !== 'off' ? this.group : 0]!) : undefined)
    return {
      ...base, ...facts.toggle === undefined ? {} : { toggle: facts.toggle },
      ...notice === undefined ? { ...this.wait === undefined ? {} : { wait: this.wait }, ...hint === undefined ? {} : { hint } } : {},
    }
  }
}
