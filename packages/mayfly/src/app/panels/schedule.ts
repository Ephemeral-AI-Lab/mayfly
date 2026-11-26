/**
 * Pure bottom `views` summary and expanded panel builders for active session reminders.
 * @module @ephemeral-ai/mayfly/app/panels/schedule
 */

import { ui, type MayflyInlineSpan, type MayflyListItem, type MayflyPaneSummary, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyLocaleId } from '../../frontend/locale.ts'
import {
  formatReminderFrequency,
  formatReminderRelative,
  orderScheduleRecords,
  type ScheduleCatalogEntry,
} from '../../interaction/schedule-model.ts'
import { remoteCountSummary, remoteViewList } from './view-items.ts'

/** List control id shared by the bottom schedule view and controller actions. */
export const SCHEDULE_VIEW_LIST_ID = 'schedule-view-list'
/** Manual run action id in the bottom schedule view. */
export const SCHEDULE_VIEW_RUN_ID = 'schedule-view-run'
/** Pause action id in the bottom schedule view. */
export const SCHEDULE_VIEW_PAUSE_ID = 'schedule-view-pause'

function markOf(entry: ScheduleCatalogEntry, now: number): MayflyInlineSpan {
  if (entry.executionActive === true) return { text: '▶', tone: 'accent' }
  return Date.parse(entry.scheduledAt) <= now ? { text: '!', tone: 'warning' } : { text: '●', tone: 'accent' }
}

/** Build the compact status-row summary for active reminders in the current session. */
export function scheduleViewSummary(reminders: readonly ScheduleCatalogEntry[], t: MayflyTranslate): MayflyPaneSummary | null {
  if (reminders.length === 0) return null
  return { node: remoteCountSummary({ text: '●', tone: 'accent' }, t('schedule'), reminders.length) }
}

/** Build the expanded `mayfly.view.schedule` list panel for active session reminders. */
export function scheduleViewPanel(
  reminders: readonly ScheduleCatalogEntry[],
  now: number,
  t: MayflyTranslate,
  _locale?: MayflyLocaleId,
): MayflyUiNode | null {
  if (reminders.length === 0) return null
  const ordered = orderScheduleRecords(reminders, now)
  const items: readonly MayflyListItem[] = ordered.map(entry => {
    const overdue = Date.parse(entry.scheduledAt) <= now
    const statusText = entry.executionActive === true ? t('Running') : formatReminderRelative(entry.scheduledAt, now, t)
    const statusTone: MayflyInlineSpan['tone'] = entry.executionActive === true ? 'accent' : overdue ? 'warning' : 'muted'
    return {
      id: entry.id,
      label: entry.title,
      labelSpans: [markOf(entry, now), { text: ' ' }],
      cells: [
        { spans: [{ text: entry.title }], max: 36 },
        { spans: [{ text: formatReminderFrequency(entry, t), tone: 'muted' }], max: 22, shed: 1 },
        { spans: [{ text: statusText, tone: statusTone }] },
      ],
      unavailableActions: entry.executionActive === true ? { [SCHEDULE_VIEW_RUN_ID]: t('Execution is already in progress') } : {},
    }
  })

  return remoteViewList(
    SCHEDULE_VIEW_LIST_ID,
    items,
    ui.actions({
      id: 'schedule-view-actions',
      items: [
        {
          id: SCHEDULE_VIEW_RUN_ID,
          label: t('Run now'),
          hintLabel: t('run'),
          key: 'r',
          hidden: true,
          selections: [{ pagePath: [], controlId: SCHEDULE_VIEW_LIST_ID }],
        },
        {
          id: SCHEDULE_VIEW_PAUSE_ID,
          label: t('Pause'),
          hintLabel: t('pause'),
          key: 'p',
          hidden: true,
          selections: [{ pagePath: [], controlId: SCHEDULE_VIEW_LIST_ID }],
        },
      ],
    }),
  )
}
