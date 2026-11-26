/**
 * Pure builder and narrow-width layout invariants for the `/mode` quick-switcher panel.
 * @module @ephemeral-ai/mayfly/tests/interaction/mode-model
 */

import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply as uiProvider } from '@ephemeral-ai/mayfly-ui/provider'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import { MODE_LIST_ID, modePanelModel, type ModePanelFacts } from '../../src/interaction/mode-model.ts'
import { fakeMayflyComponents, plain, plainColors } from '../app/render-fixture.ts'

const translate = (key: string): string => key

async function renderRows(facts: ModePanelFacts, width: number): Promise<readonly string[]> {
  const ctx = new Context()
  const ui = await ctx.plugin({ name: 'mode-model-test-ui', apply: uiProvider })
  try {
    const compiled = compileMayflyUiNode(modePanelModel(facts, translate, translate), {
      components: fakeMayflyComponents(),
      colors: plainColors(),
      getViewport: () => ({ columns: width, rows: 24 }),
      screenMode: 'alternate',
      emit: () => {},
    })
    if (!compiled.ok) throw new Error(compiled.message)
    return plain(compiled.value.component.render(width))
  } finally {
    await ui.dispose()
    await ctx.fiber.dispose()
  }
}

describe('modePanelModel', () => {
  it('renders sessionless next-session modes, preset badge, and no team disable confirm', async () => {
    const node = modePanelModel({
      hasSession: false,
      readonly: false,
      plan: 'pending',
      team: { root: true, enabled: true, confirmDisable: false },
      permissions: { preset: 'Default', yolo: false, canOpen: true },
    }, translate, translate)
    const serialized = JSON.stringify(node)
    expect(serialized).toContain('Next session modes')
    expect(serialized).toContain('Plan mode')
    expect(serialized).toContain('pending')
    expect(serialized).toContain('Agent team')
    expect(serialized).toContain('Permissions')
    expect(serialized).toContain('Default')
    expect(serialized).not.toContain('Disable agent teamwork?')
    expect(serialized).toContain(MODE_LIST_ID)

    for (const width of [1, 20, 40, 80, 120]) {
      const lines = await renderRows({
        hasSession: false,
        readonly: false,
        plan: 'off',
        team: { root: true, enabled: false, confirmDisable: false },
        permissions: { preset: 'Bypass', yolo: true, canOpen: true },
      }, width)
      expect(lines.every(row => row.length <= width)).toBe(true)
    }
  })

  it('disables team on non-root sessions, attaches Web confirm on active root disable, and guards readonly', () => {
    const activeConfirm = modePanelModel({
      hasSession: true,
      readonly: false,
      plan: 'on',
      team: { root: true, enabled: true, confirmDisable: true },
      permissions: { preset: 'Custom', yolo: true, canOpen: true },
    }, translate, translate)
    const serializedConfirm = JSON.stringify(activeConfirm)
    expect(serializedConfirm).toContain('Session modes')
    expect(serializedConfirm).toContain('Custom · yolo')
    expect(serializedConfirm).toContain('Disable agent teamwork?')

    const nonRoot = modePanelModel({
      hasSession: true,
      readonly: false,
      plan: 'unavailable',
      team: { root: false, enabled: false, confirmDisable: false },
      permissions: { preset: undefined, yolo: true, canOpen: true },
    }, translate, translate)
    const serializedNonRoot = JSON.stringify(nonRoot)
    expect(serializedNonRoot).toContain('plan mode is unavailable')
    expect(serializedNonRoot).toContain('Team mode can only be configured on a root session')
    expect(serializedNonRoot).toContain('yolo')

    const readonly = modePanelModel({
      hasSession: true,
      readonly: true,
      plan: 'off',
      team: { root: false, enabled: false, confirmDisable: false },
      permissions: { preset: undefined, yolo: false, canOpen: false },
    }, translate, translate)
    const serializedReadonly = JSON.stringify(readonly)
    expect(serializedReadonly).toContain('This conversation is read-only')
  })
})
