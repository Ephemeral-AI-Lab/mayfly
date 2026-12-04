/** The status footer as one balanced wire row for the footer node slot: left control/views band + right environment/context band.
 * @module @ephemeral-ai/mayfly/transcript/status-rows
 */
import type { MayflyStatusEntry, MayflyStatusRegistry, MayflyUiChild, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { ui } from '@ephemeral-ai/mayfly-ui'
import type { MayflyScreenService } from '../core/screen.ts'

/** What the footer shows besides the registered entries. */
export interface StatusFooterState {
  /** The entry id of the item whose view is entered (its panel is painted under the footer), if one is. */
  readonly active?: string | undefined
}

/** One entry as an admission child of the row: priority, band, overflow, and active underline mark. */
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

/**
 * The footer: one balanced priority-admission row separating interactive control/views (left band) from readonly
 * environment and context telemetry (right band). Sheddable telemetry compacts automatically so active views and modes
 * stay visible without adding a second row; entering a view draws a `━` underline under that item with zero horizontal shift.
 * @param entries - the registry's entries followed by the views lane's items.
 * @param state - active entered view id, if any.
 * @returns the node, or `null` when no entry has anything to show.
 */
export function buildStatusFooter(entries: readonly MayflyStatusEntry[], state: StatusFooterState): MayflyUiNode | null {
  const shown = entries.filter(entry => entry.node !== null)
    .toSorted((left, right) => (left.definition.priority ?? 0) - (right.definition.priority ?? 0) || left.id.localeCompare(right.id))
  if (shown.length === 0) return null
  return ui.surface({ chrome: 'none', padding: 1, child: ui.stack.row(shown.map(entry => childOf(entry, state.active))) })
}

/** What the footer owner asks of the screen: the node slot and the lane's read-only window. */
type StatusFooterScreen = Pick<MayflyScreenService, 'mountNodeSlot' | 'views'>

/** The footer needs a registry and a Fiber effect; it does not depend on a Cordis realm. */
interface StatusFooterOwner {
  readonly mayflyStatus: Pick<MayflyStatusRegistry, 'list' | 'subscribe'>
  effect(execute: () => () => void): () => Promise<void>
}

/**
 * Lease the footer node slot and keep it showing the single-row status footer: republishes only when entries or the active
 * entered view change. The lease and listeners retire with the Fiber.
 * @param ctx - the plugin context; needs `mayflyStatus`.
 * @param screen - the screen that holds the footer slot and the views lane.
 */
export function mountStatusFooter(ctx: StatusFooterOwner, screen: StatusFooterScreen): () => Promise<void> {
  const slot = screen.mountNodeSlot('status.footer', { region: 'footer' })
  const { views } = screen
  let published = ''
  const refresh = (): void => {
    const entries = [...ctx.mayflyStatus.list(), ...views.statusEntries()]
    const active = views.isEntered && views.active !== undefined ? `views/${views.active}` : undefined
    const state: StatusFooterState = active === undefined ? {} : { active }
    const key = `${active ?? ''}|${entries.map(entry => `${entry.id}:${String(entry.revision)}`).join(',')}`
    if (key === published) return
    published = key
    slot.set(buildStatusFooter(entries, state))
  }
  return ctx.effect(() => {
    const offStatus = ctx.mayflyStatus.subscribe(refresh)
    const offViews = views.subscribe(refresh)
    refresh()
    return () => {
      offStatus()
      offViews()
      slot.dispose()
    }
  })
}
