/**
 * Official Schedule catalog, bottom views pane, and full CRUD/run/history `/schedule` feature.
 * @module @ephemeral-ai/mayfly/app/features/schedule
 */

import type {
  MayflyFieldValue,
  MayflyPaneRegistration,
  MayflyTranslate,
  MayflyUiActionEvent,
  MayflyUiActionReply,
  MayflyUiObservationEvent,
} from '@ephemeral-ai/mayfly-ui'
import type { HostClient } from '../../client/types.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import {
  SCHEDULE_VIEW_LIST_ID,
  SCHEDULE_VIEW_PAUSE_ID,
  SCHEDULE_VIEW_RUN_ID,
  scheduleViewPanel,
  scheduleViewSummary,
} from '../panels/schedule.ts'
import {
  SCHEDULE_ACTION_IDS,
  SCHEDULE_LIST_ID,
  SCHEDULE_LIST_NARROW_ID,
  SCHEDULE_TABS_ID,
  SCHEDULE_HISTORY_LIST_ID,
  filterScheduleEntries,
  mountScheduleLocale,
  orderScheduleRecords,
  scheduleBrowserNode,
  scheduleHistoryNode,
  type ScheduleCatalogEntry,
  type ScheduleDeliveryRecord,
  type ScheduleStatusFilter,
  type ScheduleTab,
} from '../../interaction/schedule-model.ts'
import {
  buildSchedulePatch,
  createScheduleDraft,
  localIanaTimeZone,
  mapScheduleServerError,
  mergeSubmissionIntoDraft,
  patchScheduleDraft,
  scheduleFormNode,
  syncFormRenderDraft,
  validateAndBuildScheduleRequest,
  visibleScheduleFormFieldIds,
  type ScheduleFormDraft,
  type SchedulePresetOption,
} from '../../interaction/schedule-form-model.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from './lifecycle.ts'
import { RemoteCallError, remoteErrorMessage, remoteValue } from './official.ts'

/** Official selected-Session or Host-wide reminder record. */
export type RemoteScheduleRecord = ScheduleCatalogEntry

const VIEW_ID = 'mayfly.view.schedule'
const HISTORY_PAGE_SIZE = 20
const DEFAULT_DELIVERY_LIMITS = { newSessionIntervalSeconds: 60 } as const
const STATUS_FILTERS: readonly ScheduleStatusFilter[] = ['all', 'active', 'paused', 'ended']

type ScheduleOverlayPage =
  | { readonly kind: 'list' }
  | { readonly kind: 'form' }
  | {
      readonly kind: 'history'
      readonly id: ScheduleCatalogEntry['id']
      readonly title: string
      readonly records: readonly ScheduleDeliveryRecord[]
      readonly nextBefore?: ScheduleDeliveryRecord['messageId']
      readonly earlierRecordsUnavailable: boolean
      readonly earlierRecordsPruned: boolean
      readonly loading: boolean
      readonly cursorExpired: boolean
      readonly error?: string
    }

class RemoteScheduleController {
  private readonly options: RemoteFeatureContext
  private readonly t: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly pane: MayflyPaneRegistration
  private readonly hostListeners = new Map<HostClient, () => void>()
  private readonly hostConnections = new Map<HostClient, { generation: number; status: string; off: () => void }>()
  private readonly offTopology: () => void
  private readonly offViews: () => void
  private entries: readonly ScheduleCatalogEntry[] | undefined
  private ticket = 0
  private sourceRevision = 1
  private activeClient: HostClient | undefined
  private browser: RemoteBrowserPanel | undefined
  private browserAbort: AbortController | undefined
  private page: ScheduleOverlayPage = { kind: 'list' }
  private activeTab: ScheduleTab = 'all'
  private statusFilter: ScheduleStatusFilter = 'all'
  private focusedId: string | undefined
  private focusItem: { readonly id: string; readonly rev: number } | undefined
  private focusRev = 0
  private narrow: 'list' | 'detail' = 'list'
  private formDraft: ScheduleFormDraft | undefined
  private formRenderBase: ScheduleFormDraft | undefined
  private formError: string | undefined
  private presets: readonly SchedulePresetOption[] = []
  private newSessionIntervalSeconds: number = DEFAULT_DELIVERY_LIMITS.newSessionIntervalSeconds
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false

  constructor(options: RemoteFeatureContext) {
    this.options = options
    this.t = mountScheduleLocale(options.ctx)
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.pane = options.ctx.mayflyPanes.register({
      id: VIEW_ID,
      title: this.t('Schedule'),
      placement: 'views',
      priority: 12,
      onEvent: { action: (event, context) => this.handleViewAction(event, context.signal) },
    }, null)
    this.offViews = options.screen?.views?.subscribe(() => { this.syncTimer() }) ?? (() => {})
    this.offTopology = options.hosts.subscribe(this.reconcileHosts)
    this.reconcileHosts()
    this.lifecycle.start()
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.ticket += 1
    this.lifecycle.dispose()
    this.offTopology()
    this.offViews()
    for (const dispose of this.hostListeners.values()) dispose()
    this.hostListeners.clear()
    for (const entry of this.hostConnections.values()) entry.off()
    this.hostConnections.clear()
    this.browser?.close()
    this.stopTimer()
    this.pane.dispose()
  }

  private resolvedHost(): HostClient | undefined {
    return this.options.hosts.current()?.client ?? this.options.hosts.active?.() ?? this.options.hosts.list()[0]
  }

  private readonly reconcileHosts = (): void => {
    if (this.disposed) return
    const attached = new Set(this.options.hosts.list())
    for (const [client, dispose] of this.hostListeners) {
      if (attached.has(client)) continue
      dispose()
      this.hostListeners.delete(client)
    }
    for (const [client, state] of this.hostConnections) {
      if (attached.has(client)) continue
      state.off()
      this.hostConnections.delete(client)
    }
    for (const client of attached) {
      if (!this.hostListeners.has(client)) {
        this.hostListeners.set(client, client.remote.$on('schedule/changed', () => {
          if (client === (this.resolvedHost() ?? this.activeClient)) void this.refresh(this.lifecycle.currentGeneration())
        }))
      }
      if (!this.hostConnections.has(client)) {
        const snapshot = client.state.getSnapshot()
        const entry = {
          generation: snapshot.generation,
          status: snapshot.status,
          off: client.state.subscribe(() => {
            const next = client.state.getSnapshot()
            const changed = next.generation !== entry.generation || next.status !== entry.status
            entry.generation = next.generation
            entry.status = next.status
            if (!changed || client !== this.resolvedHost() || this.options.hosts.current() !== undefined) return
            if (isRemoteHostConnected(client)) void this.refresh(this.lifecycle.currentGeneration())
            else {
              this.entries = undefined
              this.publish()
            }
          }),
        }
        this.hostConnections.set(client, entry)
      }
    }
  }

  private readonly attach = (generation: number): void => {
    this.ticket += 1
    this.entries = undefined
    this.browser?.close()
    this.browser = undefined
    this.stopTimer()
    const host = this.lifecycle.selection(generation)?.client ?? this.resolvedHost()
    if (host !== undefined && isRemoteHostConnected(host)) void this.refresh(generation)
    this.publish()
  }

  private async refresh(generation: number, signal?: AbortSignal): Promise<void> {
    const client = this.lifecycle.selection(generation)?.client ?? this.resolvedHost()
    if (signal?.aborted || client === undefined || !isRemoteHostConnected(client)) return
    const ticket = ++this.ticket
    try {
      const result = await client.remote.schedule.catalog()
      if (signal?.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return
      this.entries = result.ok ? result.value : undefined
      this.activeClient = client
      this.sourceRevision += 1
    } catch {
      if (signal?.aborted || !this.lifecycle.owns(generation) || ticket !== this.ticket) return
      this.entries = undefined
    }
    this.publish()
  }

  private sessionActiveReminders(): readonly ScheduleCatalogEntry[] {
    const current = this.options.hosts.current()
    if (current === undefined || this.entries === undefined) return []
    return this.entries.filter(entry => entry.status === 'active' && entry.involvedSessionIds.includes(current.ref.sessionId))
  }

  private syncTimer(): void {
    if (this.disposed) return
    const overlayNeedsTick = this.browser?.closed === false
    const viewNeedsTick = this.sessionActiveReminders().length > 0
      && this.options.screen?.views?.isEntered === true
      && this.options.screen.views.active === VIEW_ID
    if (overlayNeedsTick || viewNeedsTick) {
      if (this.timer === undefined) {
        this.timer = setInterval(() => {
          this.publish()
        }, 1_000)
        this.timer.unref()
      }
    } else {
      this.stopTimer()
    }
  }

  private stopTimer(): void {
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }

  private publish(): void {
    const reminders = this.sessionActiveReminders()
    const locale = this.options.ctx.mayflyLocale.snapshot.locale
    if (reminders.length === 0) {
      this.pane.setSummary(null)
      this.pane.set(null)
    } else {
      const now = Date.now()
      this.pane.setSummary(scheduleViewSummary(reminders, this.t))
      this.pane.set(scheduleViewPanel(reminders, now, this.t, locale))
    }
    this.syncTimer()
    this.browser?.refresh()
  }

  private visibleEntries(): readonly ScheduleCatalogEntry[] {
    if (this.entries === undefined) return []
    const sessionId = this.options.hosts.current()?.ref.sessionId
    return orderScheduleRecords(filterScheduleEntries(this.entries, sessionId, this.activeTab, this.statusFilter), Date.now())
  }

  private currentFocusedEntry(): ScheduleCatalogEntry | undefined {
    const visible = this.visibleEntries()
    return visible.find(entry => entry.id === this.focusedId) ?? visible[0]
  }

  private upsertEntry(entry: ScheduleCatalogEntry): void {
    const existing = this.entries ?? []
    const index = existing.findIndex(item => item.id === entry.id)
    this.entries = index >= 0
      ? existing.map((item, idx) => (idx === index ? entry : item))
      : [entry, ...existing]
    this.sourceRevision += 1
    this.focusedId = entry.id
    this.focusItem = { id: entry.id, rev: ++this.focusRev }
  }

  private removeEntry(id: ScheduleCatalogEntry['id']): void {
    if (this.entries === undefined) return
    this.entries = this.entries.filter(item => item.id !== id)
    if (this.focusedId === id) this.focusedId = undefined
    this.sourceRevision += 1
  }

  private sourceStamps() {
    return [{ resourceId: 'remote.schedule', revision: this.sourceRevision }] as const
  }

  private view() {
    const locale = this.options.ctx.mayflyLocale.snapshot.locale
    const timeZone = localIanaTimeZone()
    if (this.page.kind === 'form' && this.formRenderBase !== undefined && this.formDraft !== undefined) {
      return scheduleFormNode({
        draft: this.formRenderBase,
        activeKind: this.formDraft.kind,
        activeTargetKind: this.formDraft.targetKind,
        presets: this.presets,
        newSessionIntervalSeconds: this.newSessionIntervalSeconds,
        ...(this.formError === undefined ? {} : { error: this.formError }),
      }, this.t)
    }
    if (this.page.kind === 'history') {
      return scheduleHistoryNode({
        id: this.page.id,
        title: this.page.title,
        records: this.page.records,
        ...(this.page.nextBefore === undefined ? {} : { nextBefore: this.page.nextBefore }),
        earlierRecordsUnavailable: this.page.earlierRecordsUnavailable,
        earlierRecordsPruned: this.page.earlierRecordsPruned,
        loading: this.page.loading,
        cursorExpired: this.page.cursorExpired,
        ...(this.page.error === undefined ? {} : { error: this.page.error }),
        canSelectSession: this.options.selectSession !== undefined,
        locale,
        timeZone,
      }, this.t)
    }
    return scheduleBrowserNode({
      entries: this.entries,
      currentSessionId: this.options.hosts.current()?.ref.sessionId,
      activeTab: this.activeTab,
      statusFilter: this.statusFilter,
      focusedId: this.focusedId,
      narrow: this.narrow,
      ...(this.focusItem === undefined ? {} : { focusItem: this.focusItem }),
      now: Date.now(),
      locale,
      timeZone,
    }, this.t)
  }

  private async loadFormSupport(client: HostClient, signal: AbortSignal): Promise<void> {
    const [limitsResult, presetsResult] = await Promise.allSettled([
      client.remote.schedule.deliveryLimits?.(),
      client.remote.agentPresets?.list?.(),
    ])
    if (signal.aborted || this.disposed) return
    if (limitsResult.status === 'fulfilled' && limitsResult.value?.ok === true) {
      this.newSessionIntervalSeconds = limitsResult.value.value.newSessionIntervalSeconds
    } else {
      this.newSessionIntervalSeconds = DEFAULT_DELIVERY_LIMITS.newSessionIntervalSeconds
    }
    if (presetsResult.status === 'fulfilled' && presetsResult.value?.ok === true) {
      this.presets = presetsResult.value.value.presets.map(preset => ({
        id: preset.id,
        label: preset.name ?? preset.id,
        ...(preset.broken === undefined ? {} : { disabled: true }),
      }))
    }
  }

  private openForm(client: HostClient, entry: ScheduleCatalogEntry | undefined, signal: AbortSignal): void {
    const selection = this.options.hosts.current()
    const draft = createScheduleDraft({
      ...(entry === undefined ? {} : { entry }),
      ...(selection?.ref.sessionId === undefined ? {} : { defaultSessionId: selection.ref.sessionId }),
      now: Date.now(),
    })
    this.formDraft = draft
    this.formRenderBase = draft
    this.formError = undefined
    this.page = { kind: 'form' }
    this.browser?.refresh()
    void this.loadFormSupport(client, signal).then(() => {
      if (!signal.aborted && !this.disposed && this.page.kind === 'form') this.browser?.refresh()
    })
  }

  private async runTask(client: HostClient, entry: ScheduleCatalogEntry, signal: AbortSignal): Promise<MayflyUiActionReply> {
    try {
      const outcome = await remoteValue(client.remote.schedule.run({ id: entry.id }, signal))
      if (signal.aborted) return { kind: 'cancelled' }
      if ('code' in outcome) {
        if (outcome.code === 'schedule_execution_pending') {
          return { kind: 'completed', feedback: { severity: 'warning', message: this.t('Already running; manual run ignored') } }
        }
        this.removeEntry(entry.id)
        this.publish()
        return { kind: 'failed', message: this.t('Task no longer exists') }
      }
      this.upsertEntry(outcome)
      this.publish()
      return { kind: 'completed', feedback: { severity: 'success', message: this.t('Delivered "{title}" now', { title: outcome.title }) } }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' }
      const message = error instanceof RemoteCallError && error.code === 'schedule/target-archived'
        ? this.t('Target session is archived and cannot receive deliveries')
        : remoteErrorMessage(error)
      return { kind: 'failed', message }
    }
  }

  private async togglePauseTask(client: HostClient, entry: ScheduleCatalogEntry, signal: AbortSignal): Promise<MayflyUiActionReply> {
    if (entry.status === 'ended') {
      return { kind: 'failed', message: this.t('Ended tasks cannot be resumed without editing timing') }
    }
    const nextActive = entry.status !== 'active'
    try {
      const outcome = await remoteValue(client.remote.schedule.edit({
        id: entry.id,
        action: 'update',
        patch: { active: nextActive },
        ...(entry.updatedAt === undefined ? {} : { expectedUpdatedAt: entry.updatedAt }),
      }, signal))
      if (signal.aborted) return { kind: 'cancelled' }
      if ('deleted' in outcome) {
        this.removeEntry(entry.id)
        this.publish()
        return { kind: 'completed' }
      }
      if ('code' in outcome) {
        if (outcome.code === 'schedule_conflict') {
          await this.reloadEntry(client, entry.id, signal)
          return { kind: 'conflict', node: this.view(), source: this.sourceStamps(), message: this.t('Task changed elsewhere; reloaded latest state') }
        }
        this.removeEntry(entry.id)
        this.publish()
        return { kind: 'failed', message: this.t('Task no longer exists') }
      }
      this.upsertEntry(outcome)
      this.publish()
      return {
        kind: 'completed',
        feedback: {
          severity: 'success',
          message: this.t(nextActive ? 'Task "{title}" resumed' : 'Task "{title}" paused', { title: outcome.title }),
        },
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' }
      return { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private async reloadEntry(client: HostClient, id: ScheduleCatalogEntry['id'], signal: AbortSignal): Promise<ScheduleCatalogEntry | undefined> {
    try {
      const latest = await remoteValue(client.remote.schedule.view({ id }))
      if (signal.aborted) return undefined
      if ('code' in latest) {
        this.removeEntry(id)
        this.publish()
        return undefined
      }
      this.upsertEntry(latest)
      this.publish()
      return latest
    } catch {
      return undefined
    }
  }

  private async deleteTask(client: HostClient, entry: ScheduleCatalogEntry, signal: AbortSignal): Promise<MayflyUiActionReply> {
    try {
      const outcome = await remoteValue(client.remote.schedule.edit({
        id: entry.id,
        action: 'delete',
        ...(entry.updatedAt === undefined ? {} : { expectedUpdatedAt: entry.updatedAt }),
      }, signal))
      if (signal.aborted) return { kind: 'cancelled' }
      if ('code' in outcome) {
        if (outcome.code === 'schedule_conflict') {
          await this.reloadEntry(client, entry.id, signal)
          return { kind: 'conflict', node: this.view(), source: this.sourceStamps(), message: this.t('Task changed elsewhere; reloaded latest state') }
        }
        this.removeEntry(entry.id)
        this.publish()
        return { kind: 'failed', message: this.t('Task no longer exists') }
      }
      this.removeEntry(entry.id)
      this.publish()
      return { kind: 'completed', feedback: { severity: 'success', message: this.t('Task "{title}" deleted', { title: entry.title }) } }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' }
      return { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private async clearEnded(client: HostClient, signal: AbortSignal): Promise<MayflyUiActionReply> {
    try {
      const result = await remoteValue(client.remote.schedule.deleteInactive())
      if (signal.aborted) return { kind: 'cancelled' }
      await this.refresh(this.lifecycle.currentGeneration(), signal)
      if (signal.aborted) return { kind: 'cancelled' }
      return {
        kind: 'completed',
        feedback: {
          severity: 'success',
          message: result.deleted === 0 ? this.t('No ended tasks remained') : this.t('Cleared {count} ended task(s)', { count: result.deleted }),
        },
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' }
      return { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private async loadHistory(
    client: HostClient,
    entry: Pick<ScheduleCatalogEntry, 'id' | 'title'>,
    signal: AbortSignal,
    before?: ScheduleDeliveryRecord['messageId'],
    cursorExpired = false,
  ): Promise<void> {
    const append = before !== undefined && this.page.kind === 'history' && this.page.id === entry.id
    this.page = {
      kind: 'history',
      id: entry.id,
      title: entry.title,
      records: append && this.page.kind === 'history' ? this.page.records : [],
      ...(append && this.page.kind === 'history' && this.page.nextBefore !== undefined ? { nextBefore: this.page.nextBefore } : {}),
      earlierRecordsUnavailable: append && this.page.kind === 'history' ? this.page.earlierRecordsUnavailable : false,
      earlierRecordsPruned: append && this.page.kind === 'history' ? this.page.earlierRecordsPruned : false,
      loading: true,
      cursorExpired,
    }
    this.browser?.refresh()
    try {
      const page = await remoteValue(client.remote.schedule.history({
        id: entry.id,
        limit: HISTORY_PAGE_SIZE,
        ...(before === undefined ? {} : { before }),
      }))
      if (signal.aborted || this.page.kind !== 'history' || this.page.id !== entry.id) return
      if ('code' in page) {
        if (page.code === 'delivery_cursor_not_found' && before !== undefined) {
          await this.loadHistory(client, entry, signal, undefined, true)
          return
        }
        this.page = { kind: 'list' }
        this.removeEntry(entry.id)
        this.publish()
        this.options.notice.set(this.t('Task no longer exists'), 'error')
        return
      }
      this.page = {
        kind: 'history',
        id: entry.id,
        title: entry.title,
        records: append ? [...this.page.records, ...page.records] : page.records,
        ...(page.nextBefore === undefined ? {} : { nextBefore: page.nextBefore }),
        earlierRecordsUnavailable: page.earlierRecordsUnavailable,
        earlierRecordsPruned: page.earlierRecordsPruned,
        loading: false,
        cursorExpired: false,
      }
    } catch (error) {
      if (signal.aborted || this.page.kind !== 'history' || this.page.id !== entry.id) return
      this.page = { ...this.page, loading: false, error: remoteErrorMessage(error) }
    }
    this.browser?.refresh()
  }

  private async submitForm(
    client: HostClient,
    event: Extract<MayflyUiActionEvent, { readonly kind: 'submit' }>,
    signal: AbortSignal,
  ): Promise<MayflyUiActionReply> {
    if (this.formDraft === undefined) return { kind: 'completed' }
    const merged = mergeSubmissionIntoDraft(this.formDraft, event.submission)
    this.formDraft = merged
    const built = validateAndBuildScheduleRequest(merged, this.t)
    if (!built.ok) return { kind: 'invalid', errors: built.errors }
    try {
      if (merged.mode === 'create') {
        const created = await remoteValue(client.remote.schedule.create(built.request, signal))
        if (signal.aborted) return { kind: 'cancelled' }
        this.upsertEntry(created)
        this.formDraft = undefined
        this.formRenderBase = undefined
        this.formError = undefined
        this.page = { kind: 'list' }
        this.publish()
        return {
          kind: 'accepted',
          node: this.view(),
          source: this.sourceStamps(),
          feedback: { severity: 'success', message: this.t('Task "{title}" created', { title: created.title }) },
        }
      }

      const baseline = merged.initialEntry!
      const patch = buildSchedulePatch(baseline, built.request, merged.timeZone)
      if (Object.keys(patch).length > 0) {
        const outcome = await remoteValue(client.remote.schedule.edit({
          id: merged.editingId!,
          action: 'update',
          patch,
          ...(merged.expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt: merged.expectedUpdatedAt }),
        }, signal))
        if (signal.aborted) return { kind: 'cancelled' }
        if ('deleted' in outcome || ('code' in outcome && outcome.code === 'schedule_not_found')) {
          this.removeEntry(merged.editingId!)
          this.formDraft = undefined
          this.formRenderBase = undefined
          this.page = { kind: 'list' }
          this.publish()
          return { kind: 'failed', node: this.view(), source: this.sourceStamps(), message: this.t('Task no longer exists') }
        }
        if ('code' in outcome && outcome.code === 'schedule_conflict') {
          const latest = await this.reloadEntry(client, merged.editingId!, signal)
          if (signal.aborted) return { kind: 'cancelled' }
          if (latest === undefined) {
            this.formDraft = undefined
            this.formRenderBase = undefined
            this.page = { kind: 'list' }
            return { kind: 'failed', node: this.view(), source: this.sourceStamps(), message: this.t('Task no longer exists') }
          }
          const refreshedDraft = createScheduleDraft({
            entry: latest,
            ...(this.options.hosts.current()?.ref.sessionId === undefined ? {} : { defaultSessionId: this.options.hosts.current()!.ref.sessionId }),
            now: Date.now(),
          })
          this.formDraft = refreshedDraft
          this.formRenderBase = refreshedDraft
          this.formError = this.t('Task changed elsewhere; reloaded latest state')
          return { kind: 'conflict', node: this.view(), source: this.sourceStamps(), message: this.formError }
        }
        this.upsertEntry(outcome)
      }
      const savedTitle = built.request.title
      this.formDraft = undefined
      this.formRenderBase = undefined
      this.formError = undefined
      this.page = { kind: 'list' }
      this.publish()
      return {
        kind: 'accepted',
        node: this.view(),
        source: this.sourceStamps(),
        feedback: { severity: 'success', message: this.t('Task "{title}" updated', { title: savedTitle }) },
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' }
      if (error instanceof RemoteCallError && error.code === 'schedule/input-invalid') {
        const mapped = mapScheduleServerError(merged, error.message, this.t)
        if (mapped !== undefined) return { kind: 'invalid', errors: [mapped] }
      }
      this.formError = remoteErrorMessage(error)
      return { kind: 'failed', node: this.view(), source: this.sourceStamps(), message: this.formError }
    }
  }

  private readonly handleObserve = (event: MayflyUiObservationEvent): void => {
    if (event.kind === 'tab-change' && event.controlId === SCHEDULE_TABS_ID) {
      const next = event.tabId === 'session' ? 'session' : 'all'
      if (this.activeTab === next) return
      this.activeTab = next
      this.narrow = 'list'
      this.focusedId = undefined
      this.browser?.refresh()
      return
    }
    if (event.kind === 'focus-change' && (event.controlId === SCHEDULE_LIST_ID || event.controlId === SCHEDULE_LIST_NARROW_ID)) {
      if (this.focusedId === event.itemId) return
      this.focusedId = event.itemId
      this.browser?.refresh()
      return
    }
    if (event.kind === 'value-change' && event.formId === 'schedule-form' && this.page.kind === 'form' && this.formDraft !== undefined && this.formRenderBase !== undefined) {
      const prevVisible = visibleScheduleFormFieldIds(this.formDraft.kind, this.formDraft.targetKind)
      this.formDraft = patchScheduleDraft(this.formDraft, event.controlId, event.value as MayflyFieldValue)
      if (event.controlId === 'kind' || event.controlId === 'targetKind') {
        this.formRenderBase = syncFormRenderDraft(this.formRenderBase, this.formDraft, prevVisible)
        this.browser?.refresh()
      }
    }
  }

  private readonly handleViewAction = async (event: MayflyUiActionEvent, signal: AbortSignal): Promise<MayflyUiActionReply> => {
    if (this.disposed || signal.aborted) return { kind: 'cancelled' }
    if (event.kind === 'selection-accept' && event.controlId === SCHEDULE_VIEW_LIST_ID) {
      const id = event.selectedIds[0]
      const target = this.sessionActiveReminders().find(entry => entry.id === id)
      if (target === undefined) return { kind: 'completed' }
      this.options.screen?.leaveViews?.()
      this.activeTab = 'session'
      this.focusedId = target.id
      this.focusItem = { id: target.id, rev: ++this.focusRev }
      this.page = { kind: 'list' }
      this.narrow = 'list'
      this.open(signal, target.id)
      return { kind: 'completed' }
    }
    if (event.kind !== 'activate') return { kind: 'completed' }
    const client = this.resolvedHost()
    const selectedId = event.inputs?.selections?.find(selection => selection.controlId === SCHEDULE_VIEW_LIST_ID)?.selectedIds[0]
    const entry = this.sessionActiveReminders().find(item => item.id === selectedId)
    if (client === undefined || entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
    if (event.actionId === SCHEDULE_VIEW_RUN_ID) return await this.runTask(client, entry, signal)
    if (event.actionId === SCHEDULE_VIEW_PAUSE_ID) return await this.togglePauseTask(client, entry, signal)
    return { kind: 'completed' }
  }

  private readonly handleOverlayAction = async (
    client: HostClient,
    event: MayflyUiActionEvent,
    signal: AbortSignal,
  ): Promise<MayflyUiActionReply> => {
    if (signal.aborted || this.disposed) return { kind: 'cancelled' }
    if (event.kind === 'submit' && event.submission.actionId === 'schedule-form-save') {
      return await this.submitForm(client, event, signal)
    }
    if (event.kind === 'selection-accept' && event.controlId === SCHEDULE_LIST_NARROW_ID) {
      const id = event.selectedIds[0]
      if (id !== undefined) this.focusedId = id
      this.narrow = 'detail'
      this.browser?.refresh()
      return { kind: 'completed' }
    }
    if (event.kind === 'selection-accept' && event.controlId === SCHEDULE_HISTORY_LIST_ID && this.page.kind === 'history') {
      const rawId = event.selectedIds[0]
      if (rawId === undefined || this.options.selectSession === undefined) return { kind: 'completed' }
      const seen = new Set<string>()
      const record = this.page.records.find((item, index) => {
        const key = seen.has(item.messageId) ? `${item.messageId}:${String(index)}` : item.messageId
        seen.add(key)
        return key === rawId
      })
      if (record === undefined) return { kind: 'completed' }
      try {
        await this.options.selectSession(record.targetSessionId, signal)
        if (signal.aborted) return { kind: 'cancelled' }
        this.browser?.close()
        return { kind: 'completed', dismiss: true }
      } catch (error) {
        return signal.aborted ? { kind: 'cancelled' } : { kind: 'failed', message: remoteErrorMessage(error) }
      }
    }
    if (event.kind !== 'activate') return { kind: 'completed' }

    switch (event.actionId) {
      case 'schedule-form-cancel': {
        this.formDraft = undefined
        this.formRenderBase = undefined
        this.formError = undefined
        this.page = { kind: 'list' }
        this.browser?.refresh()
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.refresh: {
        await this.refresh(this.lifecycle.currentGeneration(), signal)
        return { kind: signal.aborted ? 'cancelled' : 'completed' }
      }
      case SCHEDULE_ACTION_IDS.filter: {
        const nextIndex = (STATUS_FILTERS.indexOf(this.statusFilter) + 1) % STATUS_FILTERS.length
        this.statusFilter = STATUS_FILTERS[nextIndex]!
        this.focusedId = undefined
        this.browser?.refresh()
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.new: {
        this.openForm(client, undefined, signal)
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.edit: {
        const entry = this.currentFocusedEntry()
        if (entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
        this.openForm(client, entry, signal)
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.togglePause: {
        const entry = this.currentFocusedEntry()
        if (entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
        return await this.togglePauseTask(client, entry, signal)
      }
      case SCHEDULE_ACTION_IDS.run: {
        const entry = this.currentFocusedEntry()
        if (entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
        return await this.runTask(client, entry, signal)
      }
      case SCHEDULE_ACTION_IDS.history: {
        const entry = this.currentFocusedEntry()
        if (entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
        void this.loadHistory(client, entry, AbortSignal.any([this.browserAbort?.signal ?? signal]))
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.historyMore: {
        if (this.page.kind !== 'history' || this.page.nextBefore === undefined || this.page.loading) return { kind: 'completed' }
        void this.loadHistory(client, { id: this.page.id, title: this.page.title }, AbortSignal.any([this.browserAbort?.signal ?? signal]), this.page.nextBefore)
        return { kind: 'completed' }
      }
      case SCHEDULE_ACTION_IDS.delete: {
        const entry = this.currentFocusedEntry()
        if (entry === undefined) return { kind: 'failed', message: this.t('Select a task') }
        return await this.deleteTask(client, entry, signal)
      }
      case SCHEDULE_ACTION_IDS.clearEnded: {
        return await this.clearEnded(client, signal)
      }
      default:
        return { kind: 'completed' }
    }
  }

  private open(parent: AbortSignal, focusTaskId?: string): void {
    const current = this.options.hosts.current()
    const client = current?.client ?? this.resolvedHost()
    if (client === undefined || !isRemoteHostConnected(client)) {
      this.options.notice.set(this.t('Schedule unavailable'), 'error')
      return
    }
    if (this.browser?.closed === false) {
      if (focusTaskId !== undefined) {
        this.activeTab = 'session'
        this.focusedId = focusTaskId
        this.focusItem = { id: focusTaskId, rev: ++this.focusRev }
        this.page = { kind: 'list' }
        this.narrow = 'list'
        this.browser.refresh()
      }
      this.options.ctx.mayflyOverlays.focus('remote.schedule')
      return
    }

    this.activeTab = current === undefined ? 'all' : 'session'
    this.statusFilter = 'all'
    this.narrow = 'list'
    this.page = { kind: 'list' }
    this.formDraft = undefined
    this.formRenderBase = undefined
    this.formError = undefined
    if (focusTaskId !== undefined) {
      this.focusedId = focusTaskId
      this.focusItem = { id: focusTaskId, rev: ++this.focusRev }
    } else {
      this.focusedId = undefined
      this.focusItem = undefined
    }

    const lifetime = new AbortController()
    this.browserAbort = lifetime
    const signal = AbortSignal.any([lifetime.signal, parent])
    const expectedGeneration = this.lifecycle.currentGeneration()
    this.browser = openRemoteBrowser(this.options, {
      id: 'remote.schedule',
      scope: current === undefined ? { kind: 'app', targetId: 'schedule' } : { kind: 'session', sessionId: current.ref.sessionId },
      signal,
      dismissal: 'confirm-dirty',
      isCurrent: () => !signal.aborted && !this.disposed && (this.lifecycle.currentGeneration() === expectedGeneration)
        && ((this.options.hosts.current()?.client ?? this.resolvedHost()) === client),
      view: () => this.view(),
      source: () => this.sourceStamps(),
      observe: this.handleObserve,
      back: () => {
        if (this.page.kind === 'history') {
          this.page = { kind: 'list' }
          this.browser?.refresh()
          return true
        }
        if (this.page.kind === 'form') {
          this.formDraft = undefined
          this.formRenderBase = undefined
          this.formError = undefined
          this.page = { kind: 'list' }
          this.browser?.refresh()
          return true
        }
        if (this.narrow === 'detail') {
          this.narrow = 'list'
          this.browser?.refresh()
          return true
        }
        return false
      },
      action: async (event, context) => {
        const actionSignal = AbortSignal.any([signal, context.signal])
        return await this.handleOverlayAction(client, event, actionSignal)
      },
      onClosed: () => {
        lifetime.abort()
        this.browserAbort = undefined
        this.browser = undefined
        this.page = { kind: 'list' }
        this.formDraft = undefined
        this.formRenderBase = undefined
        this.formError = undefined
        this.syncTimer()
      },
    })
    this.syncTimer()
    void this.refresh(expectedGeneration, signal)
  }

  readonly execute = async (_rawInput: string, parent: AbortSignal): Promise<void> => {
    if (this.disposed || parent.aborted) return
    this.open(parent)
  }
}

/** Mount official Schedule reads, bottom `views` pane, change events, and `/schedule` manager. */
export function mountScheduleFeature(options: RemoteFeatureContext): () => void {
  const controller = new RemoteScheduleController(options)
  const unregister = options.commands.register({
    name: 'schedule',
    description: 'Inspect session reminders',
    scope: 'sessionless',
    execute: controller.execute,
  })
  return () => {
    unregister()
    controller.dispose()
  }
}
