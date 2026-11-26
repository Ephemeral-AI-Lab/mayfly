/**
 * Renderer-neutral unit tests for schedule browser, dynamic form builder/validation,
 * delivery history view, bottom `views` panel builder, and responsive width fitting.
 * @module @ephemeral-ai/mayfly/tests/interaction/schedule-model
 */

import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { apply as uiProvider } from '@ephemeral-ai/mayfly-ui/provider'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import * as frontend from '../../src/frontend/index.ts'
import {
  filterScheduleEntries,
  formatReminderFrequency,
  formatReminderLocalTime,
  formatReminderRelative,
  mountScheduleLocale,
  orderScheduleRecords,
  scheduleBrowserNode,
  scheduleHistoryNode,
  scheduleRuleSummary,
  scheduleTargetBadge,
  type ScheduleCatalogEntry,
} from '../../src/interaction/schedule-model.ts'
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
} from '../../src/interaction/schedule-form-model.ts'
import {
  SCHEDULE_VIEW_PAUSE_ID,
  SCHEDULE_VIEW_RUN_ID,
  scheduleViewPanel,
  scheduleViewSummary,
} from '../../src/app/panels/schedule.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { expectLinesFit, SCAN_WIDTHS } from '../core/width-scan.ts'
import type { MayflySubmission, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'

const translate = (key: string, values?: Readonly<Record<string, string | number>>): string =>
  key.replace(/\{(\w+)\}/gu, (_m, name: string) => String(values?.[name] ?? `{${name}}`))

const sid = (value: string) => value as SessionId
const taskId = (value: string) => value as ScheduleCatalogEntry['id']
const msgId = (value: string) => value as NonNullable<ScheduleCatalogEntry['lastDelivery']>['messageId']

function makeEntry(overrides: Partial<ScheduleCatalogEntry> & { readonly kind?: ScheduleCatalogEntry['kind'] } = {}): ScheduleCatalogEntry {
  const kind = overrides.kind ?? 'after'
  const base = kind === 'after'
    ? { kind: 'after' as const, afterSeconds: 900 }
    : kind === 'at'
      ? { kind: 'at' as const }
      : kind === 'every'
        ? { kind: 'every' as const, everySeconds: 3600 }
        : kind === 'daily'
          ? { kind: 'daily' as const, time: '09:00:00.000', timeZone: 'Asia/Shanghai' }
          : kind === 'weekly'
            ? { kind: 'weekly' as const, weekdays: [1, 3, 5], time: '09:00:00.000', timeZone: 'UTC' }
            : kind === 'cron'
              ? { kind: 'cron' as const, expression: '0 9 * * 1-5', timeZone: 'UTC' }
              : { kind: 'rrule' as const, rrule: 'DTSTART;TZID=UTC:20261201T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1' }
  return {
    id: taskId('t1'),
    title: 'Daily standup',
    prompt: 'Post status summary',
    scheduledAt: '2026-11-26T09:00:00.000Z',
    status: 'active',
    target: { kind: 'session', sessionId: sid('sess-1') },
    involvedSessionIds: [sid('sess-1')],
    ...base,
    ...overrides,
  } as ScheduleCatalogEntry
}

function fits(node: MayflyUiNode): void {
  for (const width of SCAN_WIDTHS) {
    const surface = createRealSurface(node, width, { components: probeComponents() })
    try {
      expectLinesFit('schedule', surface.render(), width)
    } finally {
      surface.dispose()
    }
  }
}

describe('schedule presentation and locale', () => {
  it('registers self-contained EN/ZH schedule locale cleanly', async () => {
    const ctx = new Context()
    const ui = await ctx.plugin({ name: 'test-ui', apply: uiProvider })
    const front = await ctx.plugin(frontend)
    const t = mountScheduleLocale(ctx)
    ctx.mayflyLocale.setPreference('zh')
    expect(t('This session')).toBe('当前会话')
    expect(t('tasks')).toBe('定时任务')
    expect(t('Every {value} {unit}', { value: 5, unit: t('minutes') })).toBe('每5分钟一次')
    ctx.mayflyLocale.setPreference('en')
    expect(t('This session')).toBe('This session')
    expect(t('tasks')).toBe('tasks')
    await front.dispose()
    await ui.dispose()
    await ctx.fiber.dispose()
  })

  it('orders active overdue, upcoming, paused, and ended records cleanly and handles edge instants', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const overdue = makeEntry({ id: taskId('overdue'), scheduledAt: '2026-11-26T07:50:00.000Z' })
    const due = makeEntry({ id: taskId('due'), scheduledAt: '2026-11-26T08:00:00.000Z' })
    const upcoming = makeEntry({ id: taskId('upcoming'), scheduledAt: '2026-11-26T10:00:00.000Z' })
    const pausedEarly = makeEntry({ id: taskId('paused-1'), status: 'paused', scheduledAt: '2026-11-26T08:30:00.000Z' })
    const pausedLate = makeEntry({ id: taskId('paused-2'), status: 'paused', scheduledAt: '2026-11-26T09:30:00.000Z' })
    const endedOld = makeEntry({ id: taskId('ended-1'), status: 'ended', scheduledAt: '2026-11-25T08:00:00.000Z' })
    const endedNew = makeEntry({ id: taskId('ended-2'), status: 'ended', scheduledAt: '2026-11-26T06:00:00.000Z' })
    const ordered = orderScheduleRecords([endedOld, pausedLate, upcoming, endedNew, pausedEarly, due, overdue], now)
    expect(ordered.map(entry => entry.id)).toEqual(['overdue', 'due', 'upcoming', 'paused-1', 'paused-2', 'ended-2', 'ended-1'])
    expect(formatReminderLocalTime('not-a-date', 'en')).toBe('not-a-date')
    expect(formatReminderLocalTime('2026-11-26T08:00:00.000Z', 'en', 'Invalid/Zone')).toContain('2026')
    expect(formatReminderRelative('bad', now, translate)).toBe('bad')
  })

  it('renders browser across all 7 timing kinds, all 3 targets, metadata fields, filters, narrow detail, and width scans', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const entries: ScheduleCatalogEntry[] = [
      makeEntry({ id: taskId('k-after'), kind: 'after', executionActive: true }),
      makeEntry({ id: taskId('k-at'), kind: 'at', status: 'paused', target: { kind: 'session', sessionId: sid('sess-2') }, involvedSessionIds: [sid('sess-2')] }),
      makeEntry({ id: taskId('k-every'), kind: 'every', everySeconds: 120, status: 'ended', target: { kind: 'new_once', sessionId: sid('sess-new'), create: { cwd: '/repo', agentPreset: 'coder' } } }),
      makeEntry({ id: taskId('k-daily'), kind: 'daily', deliveryFloorEndsAt: '2026-11-26T08:05:00.000Z', lastDelivery: { scheduledAt: '2026-11-25T09:00:00.000Z', deliveredAt: '2026-11-25T09:00:02.000Z', messageId: msgId('m1'), targetSessionId: sid('sess-1') } }),
      makeEntry({ id: taskId('k-weekly'), kind: 'weekly' }),
      makeEntry({ id: taskId('k-cron'), kind: 'cron', target: { kind: 'new', create: {} }, involvedSessionIds: [] }),
      makeEntry({ id: taskId('k-rrule'), kind: 'rrule', scheduledAt: '2026-11-26T07:00:00.000Z' }),
    ]
    for (const entry of entries) expect(scheduleRuleSummary(entry, translate).length).toBeGreaterThan(0)
    expect(formatReminderFrequency(entries[4]!, translate)).toBe('Weekly')
    expect(scheduleTargetBadge(entries[0]!, 'sess-1', translate)).toBe('this session')
    expect(scheduleTargetBadge(entries[1]!, 'sess-1', translate)).toBe('session')
    expect(scheduleTargetBadge(entries[2]!, 'sess-1', translate)).toBe('new once')
    expect(scheduleTargetBadge(entries[5]!, 'sess-1', translate)).toBe('new')
    expect(filterScheduleEntries(entries, undefined, 'session', 'all')).toEqual([])
    expect(filterScheduleEntries(entries, 'sess-1', 'all', 'paused').map(e => e.id)).toEqual(['k-at'])

    for (const activeTab of ['session', 'all'] as const) {
      for (const statusFilter of ['all', 'active', 'paused', 'ended'] as const) {
        const node = scheduleBrowserNode({
          entries,
          currentSessionId: 'sess-1',
          activeTab,
          statusFilter,
          focusedId: entries[3]!.id,
          narrow: 'list',
          focusItem: { id: entries[3]!.id, rev: 1 },
          now,
          locale: 'en',
          timeZone: 'UTC',
        }, translate)
        fits(node)
      }
    }
    fits(scheduleBrowserNode({
      entries,
      currentSessionId: 'sess-1',
      activeTab: 'session',
      statusFilter: 'all',
      focusedId: entries[0]!.id,
      narrow: 'detail',
      now,
    }, translate))
    fits(scheduleBrowserNode({
      entries: [],
      currentSessionId: 'sess-1',
      activeTab: 'session',
      statusFilter: 'all',
      focusedId: undefined,
      narrow: 'list',
      now,
    }, translate))
    fits(scheduleBrowserNode({
      entries: undefined,
      currentSessionId: undefined,
      activeTab: 'all',
      statusFilter: 'all',
      focusedId: undefined,
      narrow: 'list',
      now,
    }, translate))
  })

  it('renders delivery history and bottom view panel cleanly across widths', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const historyNode = scheduleHistoryNode({
      id: 't1',
      title: 'Standup',
      records: [
        { scheduledAt: '2026-11-26T07:00:00.000Z', deliveredAt: '2026-11-26T07:00:01.000Z', messageId: msgId('m1'), targetSessionId: sid('sess-1'), prompt: 'Ping' },
        { scheduledAt: '2026-11-25T07:00:00.000Z', deliveredAt: '2026-11-25T07:00:01.000Z', messageId: msgId('m1'), targetSessionId: sid('sess-2') },
      ],
      nextBefore: 'm1',
      earlierRecordsUnavailable: true,
      earlierRecordsPruned: true,
      loading: false,
      cursorExpired: true,
      error: 'transient warning',
      canSelectSession: true,
      locale: 'en',
      timeZone: 'UTC',
    }, translate)
    fits(historyNode)
    expect(JSON.stringify(historyNode)).toContain('Load older')

    const reminders = [
      makeEntry({ id: taskId('v1'), executionActive: true }),
      makeEntry({ id: taskId('v2'), scheduledAt: '2026-11-26T07:50:00.000Z' }),
      makeEntry({ id: taskId('v3'), scheduledAt: '2026-11-26T09:00:00.000Z' }),
    ]
    expect(scheduleViewSummary([], translate)).toBeNull()
    expect(scheduleViewPanel([], now, translate)).toBeNull()
    expect(JSON.stringify(scheduleViewSummary(reminders, translate))).toContain('tasks ')
    expect(JSON.stringify(scheduleViewSummary(reminders, translate))).not.toContain('schedule')
    expect(JSON.stringify(scheduleViewSummary(reminders, translate))).toContain('3')
    const viewPanel = scheduleViewPanel(reminders, now, translate)!
    fits(viewPanel)
    const serialized = JSON.stringify(viewPanel)
    expect(serialized).toContain(SCHEDULE_VIEW_RUN_ID)
    expect(serialized).toContain(SCHEDULE_VIEW_PAUSE_ID)
    expect(serialized).toContain('Execution is already in progress')
  })
})

describe('schedule form draft, validation, and patching', () => {
  it('defaults timezone locally, preserves user edits across dynamic kind/target changes, and builds all 7 kinds', () => {
    expect(localIanaTimeZone().length).toBeGreaterThan(0)
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    let draft = createScheduleDraft({ defaultSessionId: 'sess-1', defaultCwd: '/repo', now, timeZone: 'Asia/Shanghai' })
    expect(draft.timeZone).toBe('Asia/Shanghai')
    expect(draft.targetKind).toBe('session')

    let renderBase = draft
    const sync = (fieldId: string, value: Parameters<typeof patchScheduleDraft>[2]) => {
      const prev = visibleScheduleFormFieldIds(draft.kind, draft.targetKind)
      draft = patchScheduleDraft(draft, fieldId, value)
      if (fieldId === 'kind' || fieldId === 'targetKind') renderBase = syncFormRenderDraft(renderBase, draft, prev)
    }

    sync('title', 'Deploy check')
    sync('prompt', 'Check rollout health')
    sync('kind', 'daily')
    sync('time', '14:30')
    expect(renderBase.title).toBe('') // keeps unchanged baseline for mounted fields -> no conflict!
    expect(draft.title).toBe('Deploy check')

    const dailyRes = validateAndBuildScheduleRequest(draft, translate)
    expect(dailyRes).toEqual({
      ok: true,
      request: {
        title: 'Deploy check',
        prompt: 'Check rollout health',
        timing: { kind: 'daily', daily: { time: '14:30:00', time_zone: 'Asia/Shanghai' } },
        target: { kind: 'session', sessionId: 'sess-1' },
      },
    })

    for (const kind of ['after', 'at', 'every', 'daily', 'weekly', 'cron', 'rrule'] as const) {
      sync('kind', kind)
      sync('targetKind', kind === 'cron' ? 'new' : kind === 'weekly' ? 'new_once' : 'session')
      const form = scheduleFormNode({
        draft: renderBase,
        activeKind: draft.kind,
        activeTargetKind: draft.targetKind,
        presets: [{ id: 'coder', label: 'Coder' }],
        newSessionIntervalSeconds: 120,
      }, translate)
      fits(form)
    }

    // Check every validation & build path
    sync('kind', 'after'); sync('afterValue', 2); sync('afterUnit', 'hours'); sync('targetKind', 'new_once'); sync('agentPreset', 'coder')
    expect(validateAndBuildScheduleRequest(draft, translate)).toEqual({
      ok: true,
      request: {
        title: 'Deploy check',
        prompt: 'Check rollout health',
        timing: { kind: 'after', after_seconds: 7200 },
        target: { kind: 'new_once', create: { cwd: '/repo', agentPreset: 'coder' } },
      },
    })

    sync('kind', 'at'); sync('atDate', '2027-01-15'); sync('atTime', '08:45'); sync('timeZone', 'UTC')
    expect(validateAndBuildScheduleRequest(draft, translate)).toMatchObject({
      ok: true,
      request: { timing: { kind: 'at', at: { date: '2027-01-15', time: '08:45:00', time_zone: 'UTC' } } },
    })

    sync('kind', 'every'); sync('everyValue', 5); sync('everyUnit', 'minutes'); sync('targetKind', 'new'); sync('agentPreset', '__default__'); sync('cwd', '')
    expect(validateAndBuildScheduleRequest(draft, translate)).toMatchObject({
      ok: true,
      request: { timing: { kind: 'every', every_seconds: 300 }, target: { kind: 'new' } },
    })

    sync('kind', 'weekly'); sync('weekdays', ['5', '1', '5']); sync('time', '10:00:00')
    expect(validateAndBuildScheduleRequest(draft, translate)).toMatchObject({
      ok: true,
      request: { timing: { kind: 'weekly', weekly: { weekdays: [1, 5], time: '10:00:00', time_zone: 'UTC' } } },
    })

    sync('kind', 'cron'); sync('cronExpression', '15 9 * * 1-5')
    expect(validateAndBuildScheduleRequest(draft, translate)).toMatchObject({
      ok: true,
      request: { timing: { kind: 'cron', cron: { expression: '15 9 * * 1-5', time_zone: 'UTC' } } },
    })

    sync('kind', 'rrule'); sync('rrule', 'DTSTART;TZID=UTC:20261201T090000\r\nRRULE:FREQ=WEEKLY')
    expect(validateAndBuildScheduleRequest(draft, translate)).toMatchObject({
      ok: true,
      request: { timing: { kind: 'rrule', rrule: 'DTSTART;TZID=UTC:20261201T090000\nRRULE:FREQ=WEEKLY' } },
    })
  })

  it('validates all invalid inputs, merges submissions, computes minimal edit patches, and maps server errors', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const base = createScheduleDraft({ now, timeZone: 'UTC' })
    const blank = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(base, 'title', '   '), 'afterValue', 0), 'targetKind', 'session')
    const err1 = validateAndBuildScheduleRequest(blank, translate)
    expect(err1.ok).toBe(false)
    if (!err1.ok) expect(err1.errors.map(e => e.fieldId)).toEqual(expect.arrayContaining(['title', 'prompt', 'afterValue', 'targetSessionId']))

    const longTitle = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(base, 'title', 'x'.repeat(121)), 'prompt', 'ok'), 'everyUnit', 'seconds')
    expect(validateAndBuildScheduleRequest(patchScheduleDraft(patchScheduleDraft(longTitle, 'kind', 'every'), 'everyValue', 30), translate)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ fieldId: 'title' }),
        expect.objectContaining({ fieldId: 'everyValue' }),
      ]),
    })

    const badAt = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(longTitle, 'title', 'ok'), 'kind', 'at'), 'atDate', '2026-02-30'), 'atTime', '99:00')
    expect(validateAndBuildScheduleRequest(patchScheduleDraft(badAt, 'timeZone', 'Bad/Zone'), translate)).toMatchObject({
      ok: false,
      errors: expect.arrayContaining([
        expect.objectContaining({ fieldId: 'atDate' }),
        expect.objectContaining({ fieldId: 'atTime' }),
        expect.objectContaining({ fieldId: 'timeZone' }),
      ]),
    })

    const badWeekly = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(longTitle, 'title', 'ok'), 'kind', 'weekly'), 'weekdays', [])
    expect(validateAndBuildScheduleRequest(badWeekly, translate)).toMatchObject({ ok: false })
    const badEveryNull = patchScheduleDraft(patchScheduleDraft(longTitle, 'kind', 'every'), 'everyValue', null)
    expect(validateAndBuildScheduleRequest(badEveryNull, translate)).toMatchObject({ ok: false })
    const badAfterOverflow = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(longTitle, 'title', 'ok'), 'afterValue', Number.MAX_SAFE_INTEGER), 'afterUnit', 'days')
    expect(validateAndBuildScheduleRequest(badAfterOverflow, translate)).toMatchObject({ ok: false })
    const badCron = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(longTitle, 'title', 'ok'), 'kind', 'cron'), 'cronExpression', '* *')
    expect(validateAndBuildScheduleRequest(patchScheduleDraft(badCron, 'timeZone', ''), translate)).toMatchObject({ ok: false })
    const badRrule = patchScheduleDraft(patchScheduleDraft(patchScheduleDraft(longTitle, 'title', 'ok'), 'kind', 'rrule'), 'rrule', 'invalid')
    expect(validateAndBuildScheduleRequest(badRrule, translate)).toMatchObject({ ok: false })

    // Submission merge & patch diffing
    const entry = makeEntry({ id: taskId('e1'), kind: 'daily', updatedAt: '2026-11-26T00:00:00.000Z' })
    const editDraft = createScheduleDraft({ entry, now })
    const sub: MayflySubmission = {
      actionId: 'schedule-form-save',
      draftRevision: 1,
      source: [],
      forms: [{
        pagePath: [],
        formId: 'schedule-form',
        draftRevision: 1,
        fields: [
          { id: 'title', change: 'set', value: 'Daily standup' },
          { id: 'prompt', change: 'set', value: 'Updated prompt' },
        ],
      }],
    }
    const merged = mergeSubmissionIntoDraft(editDraft, sub)
    const built = validateAndBuildScheduleRequest(merged, translate)
    expect(built.ok).toBe(true)
    if (built.ok) {
      expect(buildSchedulePatch(entry, built.request, editDraft.timeZone)).toEqual({ prompt: 'Updated prompt' })
    }

    // Fallback input field when presets list is empty + error display
    fits(scheduleFormNode({
      draft: patchScheduleDraft(base, 'targetKind', 'new'),
      activeKind: 'after',
      activeTargetKind: 'new',
      presets: [],
      newSessionIntervalSeconds: 60,
      error: 'Host refused rule',
    }, translate))

    // Server error mapping
    expect(mapScheduleServerError(base, 'title too long', translate)?.fieldId).toBe('title')
    expect(mapScheduleServerError(base, 'prompt required', translate)?.fieldId).toBe('prompt')
    expect(mapScheduleServerError(base, 'invalid time_zone', translate)?.fieldId).toBe('timeZone')
    expect(mapScheduleServerError(base, 'not_future', translate)?.fieldId).toBe('atDate')
    expect(mapScheduleServerError(base, 'bad cron syntax', translate)?.fieldId).toBe('cronExpression')
    expect(mapScheduleServerError(base, 'missing DTSTART', translate)?.fieldId).toBe('rrule')
    expect(mapScheduleServerError(base, 'bad weekday', translate)?.fieldId).toBe('weekdays')
    expect(mapScheduleServerError(base, 'subagent session rejected', translate)?.fieldId).toBe('targetSessionId')
    expect(mapScheduleServerError(patchScheduleDraft(base, 'kind', 'every'), 'frequency too high', translate)?.fieldId).toBe('everyValue')
    expect(mapScheduleServerError(base, 'after_seconds invalid', translate)?.fieldId).toBe('afterValue')
    expect(mapScheduleServerError(patchScheduleDraft(base, 'kind', 'daily'), 'bad time', translate)?.fieldId).toBe('time')
    expect(mapScheduleServerError(patchScheduleDraft(base, 'kind', 'rrule'), 'unknown', translate)).toBeUndefined()
  })

  it('covers edit-mode drafts, all patchScheduleDraft branches, and sameTiming/sameTarget diffing', () => {
    const now = Date.parse('2026-11-26T08:00:00.000Z')
    const editEntries: ScheduleCatalogEntry[] = [
      makeEntry({ id: taskId('e-after'), kind: 'after', afterSeconds: 86_400 }),
      makeEntry({ id: taskId('e-after-sec'), kind: 'after', afterSeconds: 45 }),
      makeEntry({ id: taskId('e-at'), kind: 'at', scheduledAt: '2026-12-01T10:15:00.000Z', target: { kind: 'new_once', sessionId: sid('s-new'), create: { cwd: '/app', agentPreset: 'architect' } } }),
      makeEntry({ id: taskId('e-every'), kind: 'every', everySeconds: 7_200, target: { kind: 'new', create: {} } }),
      makeEntry({ id: taskId('e-daily'), kind: 'daily', time: '09:30:00.000', timeZone: 'UTC' }),
      makeEntry({ id: taskId('e-weekly'), kind: 'weekly', weekdays: [2, 4], time: '11:00:00', timeZone: 'UTC' }),
      makeEntry({ id: taskId('e-cron'), kind: 'cron', expression: '0 8 * * *', timeZone: 'UTC' }),
      makeEntry({ id: taskId('e-rrule'), kind: 'rrule', rrule: 'DTSTART;TZID=America/New_York:20261201T090000\nRRULE:FREQ=DAILY' }),
      makeEntry({ id: taskId('e-rrule-plain'), kind: 'rrule', rrule: 'DTSTART:20261201T090000Z\nRRULE:FREQ=DAILY' }),
    ]

    for (const current of editEntries) {
      const editDraft = createScheduleDraft({ entry: current, defaultSessionId: 'sess-1', defaultCwd: '/app', now, timeZone: 'UTC' })
      const built = validateAndBuildScheduleRequest(editDraft, translate)
      expect(built.ok).toBe(true)
      if (built.ok) expect(buildSchedulePatch(current, built.request, editDraft.timeZone)).toEqual({})
    }

    // Mutate timing & target so buildSchedulePatch emits diffs across variants
    const daily = editEntries[4]!
    const dailyMutated = validateAndBuildScheduleRequest(
      patchScheduleDraft(patchScheduleDraft(createScheduleDraft({ entry: daily, now, timeZone: 'UTC' }), 'time', '10:00:00'), 'targetKind', 'new'),
      translate,
    )
    if (dailyMutated.ok) expect(buildSchedulePatch(daily, dailyMutated.request, 'UTC')).toEqual({ timing: { kind: 'daily', daily: { time: '10:00:00', time_zone: 'UTC' } }, target: { kind: 'new' } })

    const atEntry = editEntries[2]!
    const atIsoPatch = buildSchedulePatch(atEntry, { title: atEntry.title, prompt: atEntry.prompt, timing: { kind: 'at', at: atEntry.scheduledAt }, target: { kind: 'new_once', create: { cwd: '/app', agentPreset: 'architect' } } }, 'UTC')
    expect(atIsoPatch).toEqual({})

    const everyEntry = editEntries[3]!
    const everyPatch = buildSchedulePatch(everyEntry, { title: everyEntry.title, prompt: 'New prompt', timing: { kind: 'every', every_seconds: 1800 }, target: { kind: 'session', sessionId: sid('sess-9') } }, 'UTC')
    expect(everyPatch).toMatchObject({ prompt: 'New prompt', timing: { kind: 'every', every_seconds: 1800 } })

    // Exhaust every patchScheduleDraft key, wrong value types, and unknown field
    const d0 = createScheduleDraft({ defaultSessionId: 'sess-1', now, timeZone: 'UTC' })
    const fields: Array<[string, Parameters<typeof patchScheduleDraft>[2]]> = [
      ['title', 'T'], ['prompt', 'P'], ['kind', 'at'], ['afterValue', null], ['afterUnit', 'days'],
      ['atDate', '2026-12-01'], ['atTime', '12:00'], ['everyValue', 5], ['everyUnit', 'minutes'],
      ['time', '07:00'], ['weekdays', ['1', 99 as never]], ['cronExpression', '0 7 * * *'],
      ['rrule', 'DTSTART\nRRULE:FREQ=DAILY'], ['timeZone', 'Europe/London'], ['targetKind', 'new'],
      ['targetSessionId', 's-2'], ['cwd', '/w'], ['agentPreset', 'fast'], ['unknownField', 'ignored'],
    ]
    let d1 = d0
    for (const [k, v] of fields) d1 = patchScheduleDraft(d1, k, v)
    expect(d1.cwd).toBe('/w')
    // Non-matching value types keep draft intact
    expect(patchScheduleDraft(d1, 'title', 123)).toBe(d1)
    expect(patchScheduleDraft(d1, 'afterValue', 'bad')).toBe(d1)
    expect(patchScheduleDraft(d1, 'everyValue', 'bad')).toBe(d1)
    expect(patchScheduleDraft(d1, 'weekdays', 'not-array')).toBe(d1)
    // Target diff checks between session vs new_once vs same session
    const sessEntry = makeEntry({ id: taskId('s-diff'), kind: 'after', target: { kind: 'session', sessionId: sid('sess-1') } })
    expect(buildSchedulePatch(sessEntry, { title: 'x', prompt: sessEntry.prompt, timing: { kind: 'after', after_seconds: 900 }, target: { kind: 'session', sessionId: sid('sess-2') } }, 'UTC')).toMatchObject({ title: 'x', target: { kind: 'session', sessionId: sid('sess-2') } })
    // Unchanged submission fields skip non-form entries
    expect(mergeSubmissionIntoDraft(d1, { actionId: 'a', draftRevision: 1, source: [], forms: [{ pagePath: [], formId: 'other-form', draftRevision: 1, fields: [{ id: 'title', change: 'set', value: 'Wrong' }] }, { pagePath: [], formId: 'schedule-form', draftRevision: 1, fields: [{ id: 'title', change: 'unchanged' }] }] }).title).toBe('T')
  })
})
