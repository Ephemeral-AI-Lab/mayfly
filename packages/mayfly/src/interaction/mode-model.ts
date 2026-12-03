/**
 * Renderer-neutral facts and layout builder for the compact `/mode` quick-switcher panel
 * (Plan mode, Swarm mode, Agent team, composable tool modules, and Permissions).
 *
 * @module @ephemeral-ai/mayfly/interaction/mode-model
 */

import { panel, ui, type MayflyListItem, type MayflyTranslate, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { teamDisableConfirmation } from './team-model.ts'

/** Control identity for the `/mode` quick-switcher choice list. */
export const MODE_LIST_ID = 'mode-list'

/** Composable `mayfly.tools` module switch states rendered inside `/mode`. */
export interface ModeToolModulesFacts {
  readonly writable: boolean
  readonly todo: boolean
  readonly schedule: boolean
  readonly web: boolean
  readonly goal: boolean
}

/** Live mode status rendered inside `mayfly.mode`. */
export interface ModePanelFacts {
  readonly hasSession: boolean
  readonly readonly: boolean
  readonly plan: 'on' | 'off' | 'pending' | 'unavailable'
  readonly swarm?: {
    readonly root: boolean
    readonly enabled: boolean
    readonly pending?: boolean
    readonly available: boolean
    readonly disabledReason?: string
  }
  readonly team: {
    readonly root: boolean
    readonly enabled: boolean
    readonly confirmDisable: boolean
    readonly hidden?: boolean
  }
  readonly tools?: ModeToolModulesFacts
  readonly permissions: {
    readonly preset?: string | undefined
    readonly yolo: boolean
    readonly canOpen: boolean
  }
}

function permissionBadge(permissions: ModePanelFacts['permissions'], t: MayflyTranslate): string | undefined {
  if (permissions.yolo && permissions.preset !== undefined) return `${permissions.preset} · ${t('yolo')}`
  if (permissions.yolo) return t('yolo')
  return permissions.preset
}

/**
 * Build the compact `/mode` quick-switcher overlay surface (`Plan mode`,
 * `Swarm mode`, `Agent team`, composable tool modules, and `Permissions`) with
 * numbered 1-key / Enter activation and Web-parity Team disable confirmation.
 */
export function modePanelModel(facts: ModePanelFacts, t: MayflyTranslate, teamT: MayflyTranslate): MayflyUiNode {
  const readonlyReason = facts.readonly ? t('This conversation is read-only') : undefined
  const planDisabled = facts.readonly || facts.plan === 'unavailable'
  const teamDisabled = facts.readonly || !facts.team.root
  const permissionsDisabled = facts.readonly || !facts.permissions.canOpen
  const permBadge = permissionBadge(facts.permissions, t)

  const items: MayflyListItem[] = [
    {
      id: 'plan',
      label: t('Plan mode'),
      badge: t(facts.plan),
      ...planDisabled ? {
        disabled: true,
        disabledReason: readonlyReason ?? t('plan mode is unavailable'),
      } : {},
    },
  ]

  if (facts.swarm !== undefined) {
    const swarmDisabled = facts.readonly || !facts.swarm.available || !facts.swarm.root
    items.push({
      id: 'swarm',
      label: t('Swarm mode'),
      badge: t(facts.swarm.pending === true ? 'pending' : facts.swarm.enabled ? 'on' : 'off'),
      ...swarmDisabled ? {
        disabled: true,
        disabledReason: readonlyReason ?? facts.swarm.disabledReason ?? t('Swarm mode is unavailable'),
      } : {},
    })
  }

  if (facts.team.hidden !== true) {
    items.push({
      id: 'team',
      label: teamT('Agent team'),
      badge: teamT(facts.team.enabled ? 'on' : 'off'),
      ...teamDisabled ? {
        disabled: true,
        disabledReason: readonlyReason ?? teamT('Team mode can only be configured on a root session'),
      } : facts.team.enabled && facts.team.confirmDisable ? {
        confirm: teamDisableConfirmation(teamT),
      } : {},
    })
  }

  if (facts.tools !== undefined) {
    const toolDisabled = facts.readonly || !facts.tools.writable
    const toolDisabledReason = readonlyReason ?? t('Settings are read-only')
    const entries: ReadonlyArray<readonly [id: string, label: string, enabled: boolean]> = [
      ['tool:todo', t('Todo tool'), facts.tools.todo],
      ['tool:schedule', t('Schedule tools'), facts.tools.schedule],
      ['tool:web', t('Web tools'), facts.tools.web],
      ['tool:goal', t('Goal tools (/goal)'), facts.tools.goal],
    ]
    for (const [id, label, enabled] of entries) {
      items.push({
        id,
        label,
        badge: t(enabled ? 'on' : 'off'),
        ...toolDisabled ? { disabled: true, disabledReason: toolDisabledReason } : {},
      })
    }
  }

  items.push({
    id: 'permissions',
    label: t('Permissions'),
    ...permBadge === undefined ? {} : { badge: permBadge },
    ...permissionsDisabled ? {
      disabled: true,
      disabledReason: readonlyReason ?? t('Permissions picker is unavailable'),
    } : {},
  })

  return panel({
    title: t('Mode'),
    subtitle: t(facts.hasSession ? 'Session modes' : 'Next session modes'),
    escapeLabel: 'close',
    body: ui.list({
      id: MODE_LIST_ID,
      role: 'choose',
      autofocus: true,
      numbered: true,
      selectedIds: [],
      items,
    }),
  })
}
