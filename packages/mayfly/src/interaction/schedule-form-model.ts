/**
 * Pure dynamic form draft, validation, and Patch/Create request builder for Schedule tasks.
 * @module @ephemeral-ai/mayfly/interaction/schedule-form-model
 */

import type {
  ScheduleCatalogEntry,
  ScheduleCreateRequest,
  SchedulePatch,
  ScheduleTargetRequest,
  ScheduleTiming,
} from '@deepseek-ai/dsh-schedule/client'
import {
  panel,
  ui,
  type MayflyFieldError,
  type MayflyFieldValue,
  type MayflyFormField,
  type MayflyListItem,
  type MayflySubmission,
  type MayflyTranslate,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import { formatWallClock } from './schedule-model.ts'

export const SCHEDULE_FORM_ID = 'schedule-form'
export const SCHEDULE_FORM_SAVE_ID = 'schedule-form-save'
export const SCHEDULE_FORM_CANCEL_ID = 'schedule-form-cancel'

const MIN_EVERY_SECONDS = 60
const MAX_TITLE_LENGTH = 120
const DEFAULT_PRESET_VALUE = '__default__'
const UNIT_MULTIPLIER = { seconds: 1, minutes: 60, hours: 3_600, days: 86_400 } as const
const ZONE_SUGGESTIONS = ['UTC', 'Asia/Shanghai', 'Asia/Tokyo', 'America/New_York', 'America/Los_Angeles', 'Europe/London'] as const

export type ScheduleIntervalUnit = keyof typeof UNIT_MULTIPLIER
export type ScheduleTimingKind = ScheduleTiming['kind']
export type ScheduleTargetKind = ScheduleTargetRequest['kind']

/** Option item passed into the target preset selector when agent presets are available. */
export interface SchedulePresetOption {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
}

/** Mutable user-editable form draft preserved across dynamic field switches. */
export interface ScheduleFormDraft {
  readonly mode: 'create' | 'edit'
  readonly editingId?: ScheduleCatalogEntry['id']
  readonly expectedUpdatedAt?: string
  readonly initialEntry?: ScheduleCatalogEntry
  readonly title: string
  readonly prompt: string
  readonly kind: ScheduleTimingKind
  readonly afterValue: number | null
  readonly afterUnit: ScheduleIntervalUnit
  readonly atDate: string
  readonly atTime: string
  readonly everyValue: number | null
  readonly everyUnit: ScheduleIntervalUnit
  readonly time: string
  readonly weekdays: readonly string[]
  readonly cronExpression: string
  readonly rrule: string
  readonly timeZone: string
  readonly targetKind: ScheduleTargetKind
  readonly targetSessionId: string
  readonly cwd: string
  readonly agentPreset: string
}

/** Resolve the runtime's local IANA time zone with a safe UTC fallback. */
export function localIanaTimeZone(): string {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  return typeof zone === 'string' && zone.trim().length > 0 ? zone : 'UTC'
}

function localDateTimeParts(epochMs: number, timeZone: string): { readonly date: string; readonly time: string } {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(epochMs)
    const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00'
    return {
      date: `${get('year')}-${get('month')}-${get('day')}`,
      time: `${get('hour')}:${get('minute')}:${get('second')}`,
    }
  } catch {
    const iso = new Date(epochMs).toISOString()
    return { date: iso.slice(0, 10), time: iso.slice(11, 19) }
  }
}

function decomposeDuration(totalSeconds: number): { readonly value: number; readonly unit: ScheduleIntervalUnit } {
  for (const unit of ['days', 'hours', 'minutes'] as const) {
    const factor = UNIT_MULTIPLIER[unit]
    if (totalSeconds >= factor && totalSeconds % factor === 0) return { value: totalSeconds / factor, unit }
  }
  return { value: totalSeconds, unit: 'seconds' }
}

/** Build the initial create/edit draft with local IANA timezone defaults. */
export function createScheduleDraft(options: {
  readonly entry?: ScheduleCatalogEntry
  readonly defaultSessionId?: string
  readonly defaultCwd?: string
  readonly now: number
  readonly timeZone?: string
}): ScheduleFormDraft {
  const zone = options.timeZone ?? localIanaTimeZone()
  const nextHour = localDateTimeParts(options.now + 3_600_000, zone)
  const entry = options.entry
  if (entry === undefined) {
    return {
      mode: 'create',
      title: '',
      prompt: '',
      kind: 'after',
      afterValue: 15,
      afterUnit: 'minutes',
      atDate: nextHour.date,
      atTime: nextHour.time,
      everyValue: 1,
      everyUnit: 'hours',
      time: '09:00:00',
      weekdays: ['1', '3', '5'],
      cronExpression: '0 9 * * 1-5',
      rrule: `DTSTART;TZID=${zone}:${nextHour.date.replaceAll('-', '')}T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1`,
      timeZone: zone,
      targetKind: options.defaultSessionId === undefined ? 'new_once' : 'session',
      targetSessionId: options.defaultSessionId ?? '',
      cwd: options.defaultCwd ?? '',
      agentPreset: '',
    }
  }

  const after = entry.kind === 'after' ? decomposeDuration(entry.afterSeconds) : { value: 15, unit: 'minutes' as const }
  const every = entry.kind === 'every' ? decomposeDuration(entry.everySeconds) : { value: 1, unit: 'hours' as const }
  const entryZone = 'timeZone' in entry
    ? entry.timeZone
    : entry.kind === 'rrule'
      ? (/DTSTART;TZID=([^:\r\n]+)/u.exec(entry.rrule)?.[1] ?? zone)
      : zone
  const atParts = entry.kind === 'at' ? localDateTimeParts(Date.parse(entry.scheduledAt), entryZone) : nextHour
  return {
    mode: 'edit',
    editingId: entry.id,
    ...(entry.updatedAt === undefined ? {} : { expectedUpdatedAt: entry.updatedAt }),
    initialEntry: entry,
    title: entry.title,
    prompt: entry.prompt,
    kind: entry.kind,
    afterValue: after.value,
    afterUnit: after.unit,
    atDate: atParts.date,
    atTime: atParts.time,
    everyValue: every.value,
    everyUnit: every.unit,
    time: entry.kind === 'daily' || entry.kind === 'weekly' ? formatWallClock(entry.time) : '09:00:00',
    weekdays: entry.kind === 'weekly' ? entry.weekdays.map(String) : ['1', '3', '5'],
    cronExpression: entry.kind === 'cron' ? entry.expression : '0 9 * * 1-5',
    rrule: entry.kind === 'rrule' ? entry.rrule : `DTSTART;TZID=${entryZone}:${nextHour.date.replaceAll('-', '')}T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1`,
    timeZone: entryZone,
    targetKind: entry.target.kind,
    targetSessionId: entry.target.kind === 'session' ? entry.target.sessionId : (options.defaultSessionId ?? ''),
    cwd: entry.target.kind !== 'session' ? (entry.target.create.cwd ?? '') : (options.defaultCwd ?? ''),
    agentPreset: entry.target.kind !== 'session' ? (entry.target.create.agentPreset ?? '') : '',
  }
}

/** Return which field IDs are currently rendered for `(kind, targetKind)`. */
export function visibleScheduleFormFieldIds(kind: ScheduleTimingKind, targetKind: ScheduleTargetKind): ReadonlySet<string> {
  const ids = new Set(['title', 'prompt', 'kind', 'targetKind'])
  if (kind === 'after') ids.add('afterValue').add('afterUnit')
  else if (kind === 'at') ids.add('atDate').add('atTime').add('timeZone')
  else if (kind === 'every') ids.add('everyValue').add('everyUnit')
  else if (kind === 'daily') ids.add('time').add('timeZone')
  else if (kind === 'weekly') ids.add('weekdays').add('time').add('timeZone')
  else if (kind === 'cron') ids.add('cronExpression').add('timeZone')
  else ids.add('rrule')
  if (targetKind === 'session') ids.add('targetSessionId')
  else ids.add('cwd').add('agentPreset')
  return ids
}

/** Apply one `value-change` event cleanly onto the draft. */
export function patchScheduleDraft(draft: ScheduleFormDraft, fieldId: string, value: MayflyFieldValue): ScheduleFormDraft {
  switch (fieldId) {
    case 'title': return typeof value === 'string' ? { ...draft, title: value } : draft
    case 'prompt': return typeof value === 'string' ? { ...draft, prompt: value } : draft
    case 'kind': return typeof value === 'string' ? { ...draft, kind: value as ScheduleTimingKind } : draft
    case 'afterValue': return typeof value === 'number' || value === null ? { ...draft, afterValue: value } : draft
    case 'afterUnit': return typeof value === 'string' ? { ...draft, afterUnit: value as ScheduleIntervalUnit } : draft
    case 'atDate': return typeof value === 'string' ? { ...draft, atDate: value } : draft
    case 'atTime': return typeof value === 'string' ? { ...draft, atTime: value } : draft
    case 'everyValue': return typeof value === 'number' || value === null ? { ...draft, everyValue: value } : draft
    case 'everyUnit': return typeof value === 'string' ? { ...draft, everyUnit: value as ScheduleIntervalUnit } : draft
    case 'time': return typeof value === 'string' ? { ...draft, time: value } : draft
    case 'weekdays': return Array.isArray(value) ? { ...draft, weekdays: value.filter((item): item is string => typeof item === 'string') } : draft
    case 'cronExpression': return typeof value === 'string' ? { ...draft, cronExpression: value } : draft
    case 'rrule': return typeof value === 'string' ? { ...draft, rrule: value } : draft
    case 'timeZone': return typeof value === 'string' ? { ...draft, timeZone: value } : draft
    case 'targetKind': return typeof value === 'string' ? { ...draft, targetKind: value as ScheduleTargetKind } : draft
    case 'targetSessionId': return typeof value === 'string' ? { ...draft, targetSessionId: value } : draft
    case 'cwd': return typeof value === 'string' ? { ...draft, cwd: value } : draft
    case 'agentPreset': return typeof value === 'string' ? { ...draft, agentPreset: value === DEFAULT_PRESET_VALUE ? '' : value } : draft
    default: return draft
  }
}

/**
 * Sync the rendering baseline ONLY for newly revealed fields when `kind` or `targetKind` changes,
 * so previously mounted edited fields keep their live user drafts without triggering `conflict: true`.
 */
export function syncFormRenderDraft(
  renderBase: ScheduleFormDraft,
  liveDraft: ScheduleFormDraft,
  previousVisible: ReadonlySet<string>,
): ScheduleFormDraft {
  const nextVisible = visibleScheduleFormFieldIds(liveDraft.kind, liveDraft.targetKind)
  const copyIfNew = <K extends keyof ScheduleFormDraft>(key: K): Pick<ScheduleFormDraft, K> =>
    !previousVisible.has(String(key)) && nextVisible.has(String(key))
      ? { [key]: liveDraft[key] } as Pick<ScheduleFormDraft, K>
      : { [key]: renderBase[key] } as Pick<ScheduleFormDraft, K>
  return {
    ...renderBase,
    kind: renderBase.kind,
    targetKind: renderBase.targetKind,
    ...copyIfNew('afterValue'),
    ...copyIfNew('afterUnit'),
    ...copyIfNew('atDate'),
    ...copyIfNew('atTime'),
    ...copyIfNew('everyValue'),
    ...copyIfNew('everyUnit'),
    ...copyIfNew('time'),
    ...copyIfNew('weekdays'),
    ...copyIfNew('cronExpression'),
    ...copyIfNew('rrule'),
    ...copyIfNew('timeZone'),
    ...copyIfNew('targetSessionId'),
    ...copyIfNew('cwd'),
    ...copyIfNew('agentPreset'),
  }
}

/** Overlay `event.submission.forms` onto the live draft so unmodified + modified fields submit reliably. */
export function mergeSubmissionIntoDraft(draft: ScheduleFormDraft, submission: MayflySubmission): ScheduleFormDraft {
  let merged = draft
  for (const form of submission.forms) {
    if (form.formId !== SCHEDULE_FORM_ID) continue
    for (const field of form.fields) {
      if (field.value !== undefined) merged = patchScheduleDraft(merged, field.id, field.value)
    }
  }
  return merged
}

/** Build the dynamic `ui.form` panel for creating or editing a Schedule task. */
export function scheduleFormNode(options: {
  readonly draft: ScheduleFormDraft
  readonly activeKind: ScheduleTimingKind
  readonly activeTargetKind: ScheduleTargetKind
  readonly presets: readonly SchedulePresetOption[]
  readonly newSessionIntervalSeconds: number
  readonly error?: string
}, t: MayflyTranslate): MayflyUiNode {
  const { draft, activeKind, activeTargetKind, presets, newSessionIntervalSeconds, error } = options
  const unitOptions: readonly MayflyListItem[] = [
    { id: 'seconds', label: t('seconds') },
    { id: 'minutes', label: t('minutes') },
    { id: 'hours', label: t('hours') },
    { id: 'days', label: t('days') },
  ]
  const weekdayOptions: readonly MayflyListItem[] = [
    { id: '1', label: t('Mon') },
    { id: '2', label: t('Tue') },
    { id: '3', label: t('Wed') },
    { id: '4', label: t('Thu') },
    { id: '5', label: t('Fri') },
    { id: '6', label: t('Sat') },
    { id: '7', label: t('Sun') },
  ]
  const zoneSuggestions = [...new Set([draft.timeZone, ...ZONE_SUGGESTIONS])]
  const fields: MayflyFormField[] = [
    {
      kind: 'input',
      id: 'title',
      group: t('Basics'),
      label: t('Title'),
      value: draft.title,
      placeholder: t('Task title'),
      required: true,
      maxLength: MAX_TITLE_LENGTH,
    },
    {
      kind: 'textarea',
      id: 'prompt',
      group: t('Basics'),
      label: t('Prompt'),
      value: draft.prompt,
      placeholder: t('Instruction sent when due'),
      required: true,
    },
    {
      kind: 'select',
      id: 'kind',
      group: t('Timing'),
      label: t('Kind'),
      value: draft.kind,
      options: [
        { id: 'after', label: t('One-shot delay') },
        { id: 'at', label: t('Specific date & time') },
        { id: 'every', label: t('Fixed interval') },
        { id: 'daily', label: t('Daily') },
        { id: 'weekly', label: t('Weekly') },
        { id: 'cron', label: t('Cron expression') },
        { id: 'rrule', label: t('RRULE recurrence') },
      ],
    },
  ]

  if (activeKind === 'after') {
    fields.push(
      { kind: 'number', id: 'afterValue', group: t('Timing'), label: t('Delay'), value: draft.afterValue, min: 1, step: 1, required: true },
      { kind: 'select', id: 'afterUnit', group: t('Timing'), label: t('Unit'), value: draft.afterUnit, options: unitOptions },
    )
  } else if (activeKind === 'at') {
    fields.push(
      { kind: 'input', id: 'atDate', group: t('Timing'), label: t('Date'), value: draft.atDate, placeholder: 'YYYY-MM-DD', required: true },
      { kind: 'input', id: 'atTime', group: t('Timing'), label: t('Time'), value: draft.atTime, placeholder: 'HH:MM:SS', required: true },
      { kind: 'input', id: 'timeZone', group: t('Timing'), label: t('Time zone'), value: draft.timeZone, suggestions: zoneSuggestions, required: true },
    )
  } else if (activeKind === 'every') {
    const intervalHelp = activeTargetKind === 'new'
      ? t('Each delivery creates a new session (minimum interval: {seconds}s)', { seconds: newSessionIntervalSeconds })
      : t('Minimum interval for fixed rate is {seconds} seconds', { seconds: MIN_EVERY_SECONDS })
    fields.push(
      { kind: 'number', id: 'everyValue', group: t('Timing'), label: t('Interval'), value: draft.everyValue, min: 1, step: 1, required: true, help: intervalHelp },
      { kind: 'select', id: 'everyUnit', group: t('Timing'), label: t('Unit'), value: draft.everyUnit, options: unitOptions },
    )
  } else if (activeKind === 'daily') {
    fields.push(
      { kind: 'input', id: 'time', group: t('Timing'), label: t('Time'), value: draft.time, placeholder: 'HH:MM:SS', required: true },
      { kind: 'input', id: 'timeZone', group: t('Timing'), label: t('Time zone'), value: draft.timeZone, suggestions: zoneSuggestions, required: true },
    )
  } else if (activeKind === 'weekly') {
    fields.push(
      { kind: 'multiselect', id: 'weekdays', group: t('Timing'), label: t('Weekdays'), value: draft.weekdays, options: weekdayOptions, minSelected: 1, required: true },
      { kind: 'input', id: 'time', group: t('Timing'), label: t('Time'), value: draft.time, placeholder: 'HH:MM:SS', required: true },
      { kind: 'input', id: 'timeZone', group: t('Timing'), label: t('Time zone'), value: draft.timeZone, suggestions: zoneSuggestions, required: true },
    )
  } else if (activeKind === 'cron') {
    fields.push(
      { kind: 'input', id: 'cronExpression', group: t('Timing'), label: t('Cron'), value: draft.cronExpression, placeholder: '0 9 * * 1-5', required: true },
      { kind: 'input', id: 'timeZone', group: t('Timing'), label: t('Time zone'), value: draft.timeZone, suggestions: zoneSuggestions, required: true },
    )
  } else {
    fields.push({
      kind: 'textarea',
      id: 'rrule',
      group: t('Timing'),
      label: t('RRULE'),
      value: draft.rrule,
      placeholder: 'DTSTART;TZID=UTC:20261201T090000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=1',
      required: true,
    })
  }

  fields.push({
    kind: 'select',
    id: 'targetKind',
    group: t('Delivery'),
    label: t('Target type'),
    value: draft.targetKind,
    options: [
      { id: 'session', label: t('Existing session') },
      { id: 'new_once', label: t('New session (first delivery)') },
      { id: 'new', label: t('New session (every delivery)') },
    ],
  })

  if (activeTargetKind === 'session') {
    fields.push({
      kind: 'input',
      id: 'targetSessionId',
      group: t('Delivery'),
      label: t('Session ID'),
      value: draft.targetSessionId,
      required: true,
    })
  } else {
    fields.push({
      kind: 'input',
      id: 'cwd',
      group: t('Delivery'),
      label: t('Working directory'),
      value: draft.cwd,
      placeholder: t('Default workspace'),
    })
    const presetOptions: MayflyListItem[] = [
      { id: DEFAULT_PRESET_VALUE, label: t('Default preset') },
      ...presets,
      ...(draft.agentPreset !== '' && !presets.some(item => item.id === draft.agentPreset)
        ? [{ id: draft.agentPreset, label: draft.agentPreset }]
        : []),
    ]
    fields.push(presets.length > 0 || draft.agentPreset !== ''
      ? {
          kind: 'select',
          id: 'agentPreset',
          group: t('Delivery'),
          label: t('Agent preset'),
          value: draft.agentPreset === '' ? DEFAULT_PRESET_VALUE : draft.agentPreset,
          options: presetOptions,
        }
      : {
          kind: 'input',
          id: 'agentPreset',
          group: t('Delivery'),
          label: t('Agent preset'),
          value: draft.agentPreset,
          placeholder: t('Default preset'),
        })
  }

  return panel({
    title: draft.mode === 'create'
      ? t('Create task')
      : t('Edit: {title}', { title: draft.initialEntry?.title ?? draft.title }),
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ...(error === undefined ? [] : [ui.text(error, { tone: 'danger', overflow: 'wrap' })]),
      ui.form({
        id: SCHEDULE_FORM_ID,
        fields,
        submitActionId: SCHEDULE_FORM_SAVE_ID,
        submitLabel: t('Save'),
        cancelActionId: SCHEDULE_FORM_CANCEL_ID,
        cancelLabel: t('Cancel'),
        autofocus: true,
      }),
    ], { gap: 1 }),
    footer: ui.actions({
      id: 'schedule-form-actions',
      items: [
        {
          id: SCHEDULE_FORM_SAVE_ID,
          label: t('Save'),
          hintLabel: t('save'),
          semantic: 'save',
          intent: 'primary',
          submit: [{ pagePath: [], formId: SCHEDULE_FORM_ID }],
        },
        {
          id: SCHEDULE_FORM_CANCEL_ID,
          label: t('Cancel'),
          hintLabel: t('cancel'),
        },
      ],
    }),
  })
}

const fieldErr = (fieldId: string, message: string): MayflyFieldError => ({
  pagePath: [],
  formId: SCHEDULE_FORM_ID,
  fieldId,
  message,
})

function normalizeClockTime(raw: string): string | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d(?:\.\d{1,3})?))?$/u.exec(raw.trim())
  if (match === null) return undefined
  return `${match[1]}:${match[2]}:${match[3] ?? '00'}`
}

function isValidCalendarDate(raw: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(raw.trim())
  if (match === null) return false
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function isValidTimeZone(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return false
  if (trimmed === 'UTC') return true
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed })
    return true
  } catch {
    return false
  }
}

function validateClockAndZone(
  timeRaw: string,
  zoneRaw: string,
  timeField: 'atTime' | 'time',
  t: MayflyTranslate,
  errors: MayflyFieldError[],
): { readonly time: string; readonly zone: string } | undefined {
  const time = normalizeClockTime(timeRaw)
  if (time === undefined) errors.push(fieldErr(timeField, t('Enter time as HH:MM or HH:MM:SS')))
  const zone = zoneRaw.trim()
  if (!isValidTimeZone(zone)) errors.push(fieldErr('timeZone', t('Enter an IANA time zone (e.g. UTC or Asia/Shanghai)')))
  return time !== undefined && isValidTimeZone(zone) ? { time, zone } : undefined
}

/** Validate draft fields and construct an exact Host `ScheduleCreateRequest` (or inline field errors). */
export function validateAndBuildScheduleRequest(
  draft: ScheduleFormDraft,
  t: MayflyTranslate,
): { readonly ok: true; readonly request: ScheduleCreateRequest } | { readonly ok: false; readonly errors: readonly MayflyFieldError[] } {
  const errors: MayflyFieldError[] = []
  const title = draft.title.trim()
  if (title.length === 0) errors.push(fieldErr('title', t('Enter a task title')))
  else if (title.length > MAX_TITLE_LENGTH) errors.push(fieldErr('title', t('Title must be at most 120 characters')))

  const prompt = draft.prompt.trim()
  if (prompt.length === 0) errors.push(fieldErr('prompt', t('Enter a prompt')))

  let timing: ScheduleTiming | undefined
  if (draft.kind === 'after') {
    if (draft.afterValue === null || !Number.isSafeInteger(draft.afterValue) || draft.afterValue <= 0) {
      errors.push(fieldErr('afterValue', t('Enter a positive whole number')))
    } else {
      const after_seconds = draft.afterValue * UNIT_MULTIPLIER[draft.afterUnit]
      if (!Number.isSafeInteger(after_seconds) || after_seconds <= 0) errors.push(fieldErr('afterValue', t('Enter a positive whole number')))
      else timing = { kind: 'after', after_seconds }
    }
  } else if (draft.kind === 'at') {
    const validDate = isValidCalendarDate(draft.atDate)
    if (!validDate) errors.push(fieldErr('atDate', t('Enter date as YYYY-MM-DD')))
    const clock = validateClockAndZone(draft.atTime, draft.timeZone, 'atTime', t, errors)
    if (validDate && clock !== undefined) {
      timing = { kind: 'at', at: { date: draft.atDate.trim(), time: clock.time, time_zone: clock.zone } }
    }
  } else if (draft.kind === 'every') {
    if (draft.everyValue === null || !Number.isSafeInteger(draft.everyValue) || draft.everyValue <= 0) {
      errors.push(fieldErr('everyValue', t('Enter a positive whole number')))
    } else {
      const every_seconds = draft.everyValue * UNIT_MULTIPLIER[draft.everyUnit]
      if (!Number.isSafeInteger(every_seconds) || every_seconds < MIN_EVERY_SECONDS) {
        errors.push(fieldErr('everyValue', t('Interval must be at least {seconds} seconds', { seconds: MIN_EVERY_SECONDS })))
      } else {
        timing = { kind: 'every', every_seconds }
      }
    }
  } else if (draft.kind === 'daily') {
    const clock = validateClockAndZone(draft.time, draft.timeZone, 'time', t, errors)
    if (clock !== undefined) timing = { kind: 'daily', daily: { time: clock.time, time_zone: clock.zone } }
  } else if (draft.kind === 'weekly') {
    const weekdays = [...new Set(draft.weekdays.map(Number).filter(day => Number.isInteger(day) && day >= 1 && day <= 7))].sort((a, b) => a - b)
    if (weekdays.length === 0) errors.push(fieldErr('weekdays', t('Select at least one weekday')))
    const clock = validateClockAndZone(draft.time, draft.timeZone, 'time', t, errors)
    if (weekdays.length > 0 && clock !== undefined) {
      timing = { kind: 'weekly', weekly: { weekdays, time: clock.time, time_zone: clock.zone } }
    }
  } else if (draft.kind === 'cron') {
    const expression = draft.cronExpression.trim()
    const validCron = expression.split(/\s+/u).length === 5
    if (!validCron) errors.push(fieldErr('cronExpression', t('Enter a 5-field cron expression')))
    const zone = draft.timeZone.trim()
    if (!isValidTimeZone(zone)) errors.push(fieldErr('timeZone', t('Enter an IANA time zone (e.g. UTC or Asia/Shanghai)')))
    if (validCron && isValidTimeZone(zone)) timing = { kind: 'cron', cron: { expression, time_zone: zone } }
  } else {
    const rrule = draft.rrule.replace(/\r\n/gu, '\n').trim()
    if (!rrule.includes('DTSTART') || !rrule.includes('RRULE:')) errors.push(fieldErr('rrule', t('Include DTSTART and RRULE lines')))
    else timing = { kind: 'rrule', rrule }
  }

  let target: ScheduleTargetRequest
  if (draft.targetKind === 'session') {
    const sessionId = draft.targetSessionId.trim()
    if (sessionId.length === 0) errors.push(fieldErr('targetSessionId', t('Enter a target session ID')))
    target = { kind: 'session', sessionId: sessionId as ScheduleCreateRequest['target'] extends { sessionId: infer S } ? S : never }
  } else {
    const cwd = draft.cwd.trim()
    const agentPreset = draft.agentPreset.trim()
    const create = {
      ...(cwd === '' ? {} : { cwd }),
      ...(agentPreset === '' || agentPreset === DEFAULT_PRESET_VALUE ? {} : { agentPreset }),
    }
    target = Object.keys(create).length === 0
      ? { kind: draft.targetKind }
      : { kind: draft.targetKind, create }
  }

  if (errors.length > 0 || timing === undefined) return { ok: false, errors }
  return { ok: true, request: { title, prompt, timing, target } }
}

function sameTiming(entry: ScheduleCatalogEntry, next: ScheduleTiming, timeZone: string): boolean {
  if (entry.kind !== next.kind) return false
  if (entry.kind === 'after' && next.kind === 'after') return entry.afterSeconds === next.after_seconds
  if (entry.kind === 'every' && next.kind === 'every') return entry.everySeconds === next.every_seconds
  if (entry.kind === 'at' && next.kind === 'at') {
    if (typeof next.at === 'string') return entry.scheduledAt === next.at
    const current = localDateTimeParts(Date.parse(entry.scheduledAt), next.at.time_zone)
    return current.date === next.at.date && formatWallClock(current.time) === formatWallClock(next.at.time) && next.at.time_zone === timeZone
  }
  if (entry.kind === 'daily' && next.kind === 'daily') {
    return formatWallClock(entry.time) === formatWallClock(next.daily.time) && entry.timeZone === next.daily.time_zone
  }
  if (entry.kind === 'weekly' && next.kind === 'weekly') {
    return formatWallClock(entry.time) === formatWallClock(next.weekly.time)
      && entry.timeZone === next.weekly.time_zone
      && entry.weekdays.length === next.weekly.weekdays.length
      && entry.weekdays.every((day, index) => day === next.weekly.weekdays[index])
  }
  if (entry.kind === 'cron' && next.kind === 'cron') {
    return entry.expression === next.cron.expression && entry.timeZone === next.cron.time_zone
  }
  if (entry.kind === 'rrule' && next.kind === 'rrule') return entry.rrule.trim() === next.rrule.trim()
  return false
}

function sameTarget(current: ScheduleCatalogEntry['target'], next: ScheduleTargetRequest): boolean {
  if (current.kind !== next.kind) return false
  if (current.kind === 'session' && next.kind === 'session') return current.sessionId === next.sessionId
  if (current.kind !== 'session' && next.kind !== 'session') {
    return (current.create.cwd ?? '') === (next.create?.cwd ?? '')
      && (current.create.agentPreset ?? '') === (next.create?.agentPreset ?? '')
  }
  return false
}

/** Build a minimal `SchedulePatch` preserving stored timing/target when untouched in Edit mode. */
export function buildSchedulePatch(
  entry: ScheduleCatalogEntry,
  request: ScheduleCreateRequest,
  baselineZone: string,
): SchedulePatch {
  return {
    ...(entry.title === request.title ? {} : { title: request.title }),
    ...(entry.prompt === request.prompt ? {} : { prompt: request.prompt }),
    ...(sameTiming(entry, request.timing, baselineZone) ? {} : { timing: request.timing }),
    ...(request.target === undefined || sameTarget(entry.target, request.target) ? {} : { target: request.target }),
  }
}

/** Map a Host `schedule/input-invalid` diagnostic onto the most specific visible form field. */
export function mapScheduleServerError(
  draft: ScheduleFormDraft,
  message: string,
  t: MayflyTranslate,
): MayflyFieldError | undefined {
  const lower = message.toLowerCase()
  if (lower.includes('title')) return fieldErr('title', message)
  if (lower.includes('prompt')) return fieldErr('prompt', message)
  if (lower.includes('zone')) return fieldErr('timeZone', message)
  if (lower.includes('future')) return fieldErr('atDate', t('Date and time must be in the future'))
  if (lower.includes('cron')) return fieldErr('cronExpression', message)
  if (lower.includes('rrule') || lower.includes('dtstart')) return fieldErr('rrule', message)
  if (lower.includes('weekday')) return fieldErr('weekdays', message)
  if (lower.includes('session') || lower.includes('subagent')) return fieldErr('targetSessionId', message)
  if (draft.kind === 'every') return fieldErr('everyValue', message)
  if (draft.kind === 'after') return fieldErr('afterValue', message)
  if (draft.kind === 'daily' || draft.kind === 'weekly') return fieldErr('time', message)
  return undefined
}
