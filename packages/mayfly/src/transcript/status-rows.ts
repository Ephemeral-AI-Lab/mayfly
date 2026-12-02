/** The status footer as one wire node for the footer node slot: readonly environment row + adaptive interactive Views row.
 * @module @ephemeral-ai/mayfly/transcript/status-rows
 */
import type { MayflyStatusEntry, MayflyStatusRegistry, MayflyUiChild, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { ui } from '@ephemeral-ai/mayfly-ui'
import type { MayflyScreenService } from '../core/screen.ts'
import { observeTranscriptLocale, transcriptTranslator } from './locale.ts'

/** Terminal row height below which an unentered two-row footer collapses to one row to preserve stream height. */
export const COMPACT_FOOTER_MAX_ROWS = 18

/** What the footer shows besides the registered entries. */
export interface StatusFooterState {
  /** The entry id of the item whose view is entered (its panel is painted under the footer), if one is. */
  readonly active?: string | undefined
  /** Translated focus chip rendered at the right edge of the Views row while in view mode (`view` / `视图`). */
  readonly viewChip?: string | undefined
  /** Whether a tight terminal height collapses unentered environment and view entries into one row. */
  readonly compact?: boolean | undefined
}

/** One entry as an admission child of its row: priority, band, overflow, and active underline mark. */
function childOf(entry: MayflyStatusEntry, active: string | undefined): MayflyUiChild {
  const { definition } = entry
  return ui.child(entry.node!, {
    id: entry.id,
    priority: definition.priority ?? 0,
    band: definition.band ?? 'left',
    ...(definition.overflow === undefined ? {} : { overflow: definition.overflow }),
    ...(entry.id === active ? { mark: 'underline' as const } : {}),
  })
}

function viewChipChild(viewChip: string | undefined, active: string | undefined): readonly MayflyUiChild[] {
  if (active === undefined || viewChip === undefined || viewChip === '') return []
  return [ui.child(
    ui.richText([{ text: ` ${viewChip} `, tone: 'primary', styles: ['strong', 'inverse'] }]),
    { band: 'right', priority: 0, overflow: 'hide' },
  )]
}

/**
 * The footer: separates readonly environment telemetry (Row 1) from interactive status-bar views (Row 2) whenever both
 * are present, keeping daily single-session chat at one row and preventing horizontal shift when entering view mode.
 * Under `compact` (tight vertical terminals with no entered view), both sets merge into one row with views admitted first.
 * @param entries - the registry's entries followed by the views lane's items.
 * @param state - active entered view, optional right-anchored view mode chip, and compact height flag.
 * @returns the node, or `null` when no entry has anything to show.
 */
export function buildStatusFooter(entries: readonly MayflyStatusEntry[], state: StatusFooterState): MayflyUiNode | null {
  const shown = entries.filter(entry => entry.node !== null)
    .toSorted((left, right) => (left.definition.priority ?? 0) - (right.definition.priority ?? 0) || left.id.localeCompare(right.id))
  if (shown.length === 0) return null
  const envEntries = shown.filter(entry => !entry.id.startsWith('views/'))
  const viewEntries = shown.filter(entry => entry.id.startsWith('views/'))
  const chip = viewChipChild(state.viewChip, state.active)
  if (viewEntries.length === 0) {
    return ui.surface({ chrome: 'none', padding: 1, child: ui.stack.row(envEntries.map(entry => childOf(entry, undefined))) })
  }
  if (envEntries.length === 0) {
    return ui.surface({ chrome: 'none', padding: 1, child: ui.stack.row([...viewEntries.map(entry => childOf(entry, state.active)), ...chip]) })
  }
  if (state.compact === true && state.active === undefined) {
    const prioritized = [
      ...viewEntries.map((entry, index) => ui.child(entry.node!, {
        id: entry.id,
        priority: index,
        band: 'left',
        ...(entry.definition.overflow === undefined ? {} : { overflow: entry.definition.overflow }),
      })),
      ...envEntries.map(entry => ui.child(entry.node!, {
        id: entry.id,
        priority: viewEntries.length + (entry.definition.priority ?? 0),
        band: entry.definition.band ?? 'left',
        ...(entry.definition.overflow === undefined ? {} : { overflow: entry.definition.overflow }),
      })),
    ]
    return ui.surface({ chrome: 'none', padding: 1, child: ui.stack.row(prioritized) })
  }
  return ui.surface({
    chrome: 'none',
    padding: 1,
    child: ui.stack.column([
      ui.stack.row(envEntries.map(entry => childOf(entry, undefined))),
      ui.stack.row([...viewEntries.map(entry => childOf(entry, state.active)), ...chip]),
    ]),
  })
}

/** What the footer owner asks of the screen: the node slot, viewport height, and the lane's read-only window. */
type StatusFooterScreen = Pick<MayflyScreenService, 'mountNodeSlot' | 'views'> & { readonly rows?: number }

/** The footer needs a registry and a Fiber effect; it does not depend on a Cordis realm. */
interface StatusFooterOwner {
  readonly mayflyStatus: Pick<MayflyStatusRegistry, 'list' | 'subscribe'>
  effect(execute: () => () => void): () => Promise<void>
}

/**
 * Lease the footer node slot and keep it showing the adaptive status footer: republishes only when entries, the active
 * entered view, locale chip, or compact height mode changes. The lease and listeners retire with the Fiber.
 * @param ctx - the plugin context; needs `mayflyStatus`.
 * @param screen - the screen that holds the footer slot and the views lane.
 */
export function mountStatusFooter(ctx: StatusFooterOwner, screen: StatusFooterScreen): () => Promise<void> {
  const slot = screen.mountNodeSlot('status.footer', { region: 'footer' })
  const { views } = screen
  const isCordis = typeof (ctx as { readonly get?: unknown }).get === 'function'
    && typeof (ctx as { readonly inject?: unknown }).inject === 'function'
  const t = isCordis ? transcriptTranslator(ctx as never, 'transcript') : (key: string) => key
  let published = ''
  const refresh = (): void => {
    const entries = [...ctx.mayflyStatus.list(), ...views.statusEntries()]
    const active = views.isEntered && views.active !== undefined ? `views/${views.active}` : undefined
    const viewChip = active === undefined ? undefined : t('view')
    const compact = screen.rows !== undefined && screen.rows > 0 && screen.rows < COMPACT_FOOTER_MAX_ROWS && active === undefined
    const state: StatusFooterState = {
      ...(active === undefined ? {} : { active }),
      ...(viewChip === undefined ? {} : { viewChip }),
      ...(compact ? { compact: true } : {}),
    }
    const key = `${active ?? ''}|${viewChip ?? ''}|${compact ? '1' : '0'}|${entries.map(entry => `${entry.id}:${String(entry.revision)}`).join(',')}`
    if (key === published) return
    published = key
    slot.set(buildStatusFooter(entries, state))
  }
  return ctx.effect(() => {
    const offStatus = ctx.mayflyStatus.subscribe(refresh)
    const offViews = views.subscribe(refresh)
    const offLocale = isCordis ? observeTranscriptLocale(ctx as never, refresh) : undefined
    refresh()
    return () => {
      offStatus()
      offViews()
      offLocale?.()
      slot.dispose()
    }
  })
}
