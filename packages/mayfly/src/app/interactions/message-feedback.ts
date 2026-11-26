/**
 * Per-message feedback over the native `messageFeedback` Remote: the ratings of the displayed Session, read once per
 * exact Host Client generation, and the lightweight card that rates, re-rates, or clears one finalized assistant
 * message. The Host owns compare-and-set: every write carries the version last observed, and a conflict reply
 * carries the authoritative item, which replaces the cached one.
 * @module @ephemeral-ai/mayfly/app/interactions/message-feedback
 */

import type { Context } from '@deepseek-ai/cordis'
import type { FeedbackCategory } from '@deepseek-ai/dsh-command-feedback/types'
import { MessageId } from '@deepseek-ai/dsh-llm/brand'
import type { MessageFeedbackFailure, MessageFeedbackItem, MessageFeedbackRating } from '@deepseek-ai/dsh-message-feedback/types'
import { panel, ui, type MayflyOverlayHandle, type MayflyUiActionEvent, type MayflyUiActionReply, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { HostClient, SessionRef } from '../../client/types.ts'
import { memoizedLocaleTranslator, type MayflyLocaleCatalog } from '../../frontend/locale.ts'

/** The largest note the Host accepts, in UTF-8 bytes. */
export const MESSAGE_FEEDBACK_NOTE_MAX_BYTES = 8192

/** The fixed category taxonomy the Host records, in the order the card lists it. */
export const MESSAGE_FEEDBACK_CATEGORIES: readonly FeedbackCategory[] = Object.freeze([
  'task-result', 'instruction-following', 'product-interaction', 'service-stability', 'resource-cost', 'security-privacy-permission', 'other',
])

const zh: Readonly<Record<string, string>> = {
  'Message feedback': '回复反馈',
  'Rating': '评价',
  'Good response': '好的回答',
  'Bad response': '有问题的回答',
  'Feedback category': '反馈分类',
  'None': '不选',
  'Task result': '任务结果',
  'Instruction understanding and following': '指令理解与遵循',
  'Product features and interaction': '产品功能与交互',
  'Stability and speed': '稳定性和速度',
  'Resource usage and cost': '资源使用与费用',
  'Security, privacy, and permissions': '安全隐私与权限',
  'Other': '其他',
  'Feedback details': '反馈详情',
  'optional': '可选',
  'Submitting feedback uploads this session prefix through the rated message to DeepSeek telemetry unless DSH_TELEMETRY_DISABLED is set on the Host.':
    '提交反馈会将截至该回复的当前会话前缀上传至 DeepSeek 遥测服务（除非 Host 已设置 DSH_TELEMETRY_DISABLED）。',
  'Submit': '提交',
  'submit': '提交',
  'Delete feedback': '删除反馈',
  'delete': '删除',
  'Thanks for your feedback': '感谢你的反馈',
  'Feedback removed': '已删除反馈',
  'This feedback changed elsewhere; the latest state is shown': '这条反馈已在别处改动，已显示最新状态',
  'The note is too long: at most {max} bytes': '描述太长：最多 {max} 字节',
  'This session is no longer persisted': '此会话已不再保存',
  'This message is not a persisted assistant message': '这条消息不是已保存的助手回复',
  'Could not save feedback': '反馈保存失败',
  'Choose a rating': '请选择评价',
}

/** The feedback card's vocabulary: English keys and their Chinese values. */
export const MESSAGE_FEEDBACK_LOCALE: MayflyLocaleCatalog = Object.freeze({
  en: Object.freeze(Object.fromEntries(Object.keys(zh).map(key => [key, key]))),
  zh: Object.freeze(zh),
})

const NAMESPACE = 'mayfly.message-feedback'
const OVERLAY_ID = 'mayfly.message-feedback'
const FORM_ID = 'message-feedback'

/** The Session whose conversation is displayed, with the exact Client that serves it. */
export interface MessageFeedbackSelection {
  readonly ref: SessionRef
  readonly client: Pick<HostClient, 'remote' | 'state'>
}

/** What the feedback owner reads and tells besides the Remote. */
export interface MessageFeedbackOptions {
  /** The displayed Session, or `undefined` when none is attached. */
  readonly selection: () => MessageFeedbackSelection | undefined
  /** The cached ratings changed: the stream republishes its marks. */
  readonly changed: () => void
  /** A short confirmation or failure line for the user. */
  readonly notice: (text: string, severity?: 'success' | 'warning' | 'error') => void
}

/** One Session's cached feedback under one exact Client generation. */
interface FeedbackEntry {
  readonly client: MessageFeedbackSelection['client']
  readonly generation: number
  status: 'loading' | 'ready' | 'error'
  items: ReadonlyMap<string, MessageFeedbackItem>
  ratings: ReadonlyMap<string, MessageFeedbackRating>
}

const EMPTY_ITEMS: ReadonlyMap<string, MessageFeedbackItem> = new Map()
const EMPTY_RATINGS: ReadonlyMap<string, MessageFeedbackRating> = new Map()

function sessionKey(ref: SessionRef): string {
  return `${ref.host}\0${ref.sessionId}`
}

function generationOf(client: MessageFeedbackSelection['client']): number {
  return client.state.getSnapshot().generation
}

/** The UTF-8 byte length of a note, as the Host measures it. */
export function noteBytes(note: string): number {
  return new TextEncoder().encode(note).byteLength
}

/** Owns the displayed Session's feedback cache and the one feedback card. */
export class RemoteMessageFeedbackController {
  private readonly entries = new Map<string, FeedbackEntry>()
  private readonly t
  private disposed = false
  private active: MayflyOverlayHandle | undefined
  private offOverlay: (() => void) | undefined
  /** Advances whenever the card closes or a newer one opens; late replies of an older card are dropped. */
  private cardGeneration = 0

  constructor(private readonly ctx: Context, private readonly options: MessageFeedbackOptions) {
    ctx.inject(['mayflyLocale'], (localeCtx) => {
      localeCtx.effect(() => localeCtx.mayflyLocale.register(NAMESPACE, MESSAGE_FEEDBACK_LOCALE))
    })
    this.t = memoizedLocaleTranslator(ctx, NAMESPACE).translate
    ctx.effect(() => () => { this.dispose() })
  }

  /**
   * The ratings of the displayed Session, by message id. A Session not read under the current Client generation
   * starts its one read and has no ratings until it lands.
   * @returns the ratings, or `undefined` when no Session is displayed.
   */
  ratings(): ReadonlyMap<string, MessageFeedbackRating> | undefined {
    const selection = this.options.selection()
    if (selection === undefined || this.disposed) return undefined
    return this.entryOf(selection).ratings
  }

  /**
   * Open the feedback card for one finalized assistant message of the displayed Session.
   * @param messageId - the message's durable id.
   */
  open(messageId: string): void {
    const selection = this.options.selection()
    if (selection === undefined || this.disposed) return
    this.closeCard()
    const generation = ++this.cardGeneration
    const key = sessionKey(selection.ref)
    const entry = this.entryOf(selection)
    const owns = (): boolean => {
      if (this.disposed || generation !== this.cardGeneration) return false
      const current = this.options.selection()
      return current !== undefined && sessionKey(current.ref) === key && current.client === selection.client
        && generationOf(current.client) === entry.generation && this.entries.get(key) === entry
    }
    const view = (): MayflyUiNode => this.card(entry.items.get(messageId))
    this.active = this.ctx.mayflyOverlays.open({
      id: OVERLAY_ID, presentation: 'editor', capturing: true, dismissal: 'confirm-dirty', scope: { kind: 'session', sessionId: selection.ref.sessionId },
      onEvent: { action: async (event) => {
        if (!owns()) return { kind: 'cancelled', dismiss: true }
        if (event.kind === 'dismiss') { this.closeCard(); return { kind: 'cancelled' } }
        const reply = await this.act(event, selection, entry, messageId, () => { if (owns()) this.active?.set(view()) })
        return owns() ? reply : { kind: 'cancelled' }
      } },
    }, view())
    this.offOverlay = this.ctx.mayflyOverlays.subscribe((delta) => {
      if (generation === this.cardGeneration && delta.kind === 'remove' && delta.id === OVERLAY_ID) this.closeCard()
    })
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.closeCard()
    this.entries.clear()
  }

  private closeCard(): void {
    this.cardGeneration += 1
    this.offOverlay?.()
    this.offOverlay = undefined
    const active = this.active
    this.active = undefined
    active?.close()
  }

  /** The entry of a Session under its Client's current generation, starting its read when there is none. */
  private entryOf(selection: MessageFeedbackSelection): FeedbackEntry {
    const key = sessionKey(selection.ref)
    const generation = generationOf(selection.client)
    const cached = this.entries.get(key)
    if (cached !== undefined && cached.client === selection.client && cached.generation === generation) return cached
    const entry: FeedbackEntry = { client: selection.client, generation, status: 'loading', items: cached?.items ?? EMPTY_ITEMS, ratings: cached?.ratings ?? EMPTY_RATINGS }
    this.entries.set(key, entry)
    void this.load(key, entry, selection.ref)
    return entry
  }

  private async load(key: string, entry: FeedbackEntry, ref: SessionRef): Promise<void> {
    let ready = false
    try {
      const carried = await entry.client.remote.messageFeedback.list({ sessionId: ref.sessionId })
      if (this.disposed || this.entries.get(key) !== entry) return
      if (carried.ok && carried.value.ok) {
        this.replace(entry, new Map(carried.value.value.items.map(item => [String(item.messageId), item])))
        ready = true
      }
    } catch {
      if (this.disposed || this.entries.get(key) !== entry) return
    }
    // A Host without the feedback service, or a read that failed, keeps the stream unmarked; a write reports its own failure.
    entry.status = ready ? 'ready' : 'error'
    if (ready) this.options.changed()
  }

  private replace(entry: FeedbackEntry, items: ReadonlyMap<string, MessageFeedbackItem>): void {
    entry.items = items
    entry.ratings = new Map([...items].map(([id, item]) => [id, item.rating]))
  }

  /** Store one authoritative item (or its absence) and republish the marks. */
  private commit(entry: FeedbackEntry, messageId: string, item: MessageFeedbackItem | null): void {
    const items = new Map(entry.items)
    if (item === null) items.delete(messageId)
    else items.set(messageId, item)
    this.replace(entry, items)
    this.options.changed()
  }

  private describe(error: MessageFeedbackFailure): string {
    switch (error.code) {
      case 'session-not-found': return this.t('This session is no longer persisted')
      case 'target-not-found': return this.t('This message is not a persisted assistant message')
      case 'version-conflict': return this.t('This feedback changed elsewhere; the latest state is shown')
      case 'note-too-large': return this.t('The note is too long: at most {max} bytes', { max: error.maxBytes })
      case 'note-blank': return this.t('Could not save feedback')
    }
  }

  private async act(event: MayflyUiActionEvent, selection: MessageFeedbackSelection, entry: FeedbackEntry, messageId: string, rerender: () => void): Promise<MayflyUiActionReply> {
    if (event.kind !== 'activate') return { kind: 'completed' }
    const existing = entry.items.get(messageId)
    const remote = selection.client.remote.messageFeedback
    const id = MessageId(messageId)
    const sessionId = selection.ref.sessionId
    try {
      if (event.actionId === 'delete') {
        if (existing === undefined) return { kind: 'completed', dismiss: true }
        const carried = await remote.delete({ sessionId, messageId: id, ifVersion: existing.version })
        if (!carried.ok) return { kind: 'failed', message: carried.error.message }
        if (carried.value.ok) {
          this.commit(entry, messageId, null)
          this.options.notice(this.t('Feedback removed'), 'success')
          return { kind: 'completed', dismiss: true }
        }
        return this.rejected(carried.value.error, entry, messageId, rerender)
      }
      if (event.actionId !== 'submit') return { kind: 'completed' }
      const fields = event.inputs?.forms[0]?.fields ?? []
      const value = (field: string): unknown => fields.find(candidate => candidate.id === field)?.value
      const rating = value('rating')
      if (rating !== 'positive' && rating !== 'negative') return { kind: 'failed', message: this.t('Choose a rating') }
      const category = value('category')
      const rawNote = value('note')
      const note = typeof rawNote === 'string' && rawNote.trim() !== '' ? rawNote : undefined
      if (note !== undefined && noteBytes(note) > MESSAGE_FEEDBACK_NOTE_MAX_BYTES) {
        return { kind: 'failed', message: this.t('The note is too long: at most {max} bytes', { max: MESSAGE_FEEDBACK_NOTE_MAX_BYTES }) }
      }
      const carried = await remote.put({
        sessionId, messageId: id, rating,
        ...note === undefined ? {} : { note },
        ...typeof category === 'string' && (MESSAGE_FEEDBACK_CATEGORIES as readonly string[]).includes(category) ? { category: category as FeedbackCategory } : {},
        ifVersion: existing?.version ?? null,
      })
      if (!carried.ok) return { kind: 'failed', message: carried.error.message }
      if (carried.value.ok) {
        this.commit(entry, messageId, carried.value.value)
        this.options.notice(this.t('Thanks for your feedback'), 'success')
        return { kind: 'completed', dismiss: true }
      }
      return this.rejected(carried.value.error, entry, messageId, rerender)
    } catch (error) {
      return { kind: 'failed', message: error instanceof Error ? error.message : this.t('Could not save feedback') }
    }
  }

  /** A business rejection: a conflict adopts the Host's current item and shows it on the card. */
  private rejected(error: MessageFeedbackFailure, entry: FeedbackEntry, messageId: string, rerender: () => void): MayflyUiActionReply {
    if (error.code === 'version-conflict') {
      this.commit(entry, messageId, error.current)
      rerender()
    }
    return { kind: 'failed', message: this.describe(error) }
  }

  private card(existing: MessageFeedbackItem | undefined): MayflyUiNode {
    const t = this.t
    const labels: Readonly<Record<FeedbackCategory, string>> = {
      'task-result': t('Task result'),
      'instruction-following': t('Instruction understanding and following'),
      'product-interaction': t('Product features and interaction'),
      'service-stability': t('Stability and speed'),
      'resource-cost': t('Resource usage and cost'),
      'security-privacy-permission': t('Security, privacy, and permissions'),
      'other': t('Other'),
    }
    return panel({
      title: t('Message feedback'),
      escapeLabel: 'cancel',
      body: ui.stack.column([
        // The disclosure stands above the fields, so it is read before anything is submitted.
        ui.text(t('Submitting feedback uploads this session prefix through the rated message to DeepSeek telemetry unless DSH_TELEMETRY_DISABLED is set on the Host.'), { tone: 'warning' }),
        ui.form({ id: FORM_ID, autofocus: true, fields: [
          { kind: 'select', id: 'rating', label: t('Rating'), value: existing?.rating ?? 'positive', options: [
            { id: 'positive', label: `▲ ${t('Good response')}` }, { id: 'negative', label: `▼ ${t('Bad response')}` },
          ] },
          { kind: 'select', id: 'category', label: t('Feedback category'), value: existing?.category ?? '', options: [
            { id: '', label: t('None') }, ...MESSAGE_FEEDBACK_CATEGORIES.map(id => ({ id, label: labels[id] })),
          ] },
          { kind: 'textarea', id: 'note', label: t('Feedback details'), value: existing?.note ?? '', placeholder: t('optional') },
        ] }),
      ]),
      footer: ui.actions({ id: 'message-feedback-actions', items: [
        { id: 'submit', label: t('Submit'), hintLabel: t('submit'), intent: 'primary', semantic: 'save', read: [{ pagePath: [], formId: FORM_ID }] },
        ...existing === undefined ? [] : [{ id: 'delete', label: t('Delete feedback'), hintLabel: t('delete'), intent: 'danger' as const, semantic: 'delete' as const }],
      ] }),
    })
  }
}
