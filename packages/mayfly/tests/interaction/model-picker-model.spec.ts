/** Native catalog label formatting shared by model picker consumers.
 * @module @ephemeral-ai/mayfly/tests/interaction/model-picker-model
 */
import { expect, it } from 'vitest'
import { formatContextWindow, ModelPicker } from '../../src/components/model-picker.ts'

it.each([[512, '512'], [1024, '1k'], [1536, '1.5k'], [12 * 1024, '12k'], [1024 ** 3, '1g']])('formats %s context tokens as %s', (value, label) => {
  expect(formatContextWindow(Number(value))).toBe(label)
})

it('keeps an unknown or retired native default unselected instead of inventing an inherited effort', () => {
  const node = ModelPicker({
    title: 'Select a model', description: 'Choose the native route', thinking: 'Thinking', empty: 'No models',
    refresh: 'Refresh', refreshHint: 'refresh',
    rows: [
      { id: 'unset', label: 'Provider/Unset', group: 'Provider', strip: { efforts: ['low', 'high'] } },
      { id: 'retired', label: 'Provider/Retired', group: 'Provider', strip: { efforts: ['low', 'high'], inherited: 'removed', pinned: 'high' } },
    ],
  })
  if (node.child.kind !== 'list') throw new Error('The model picker must expose its shared list')
  expect(node.footer).toMatchObject({ kind: 'actions', id: 'model-picker-actions', items: [{ id: 'refresh', label: 'Refresh', hintLabel: 'refresh' }] })
  const [unset, retired] = node.child.items
  expect(unset?.segment).toEqual({ label: 'Thinking', options: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }] })
  expect(retired?.segment).toMatchObject({ selectedId: 'high' })
  expect(retired?.segment).not.toHaveProperty('inheritedId')
})

it('renders the root-only team toggle badge and footer action with optional disable confirmation', () => {
  const withConfirm = ModelPicker({
    title: 'Select a model', description: 'Choose', thinking: 'Thinking', empty: 'No models',
    refresh: 'Refresh', refreshHint: 'refresh',
    teamToggle: {
      enabled: true,
      label: 'Turn team mode off',
      hintLabel: 'team mode',
      badge: 'Agent teamwork: on',
      confirm: { title: 'Disable agent teamwork?', detail: 'Stop tools', confirmLabel: 'Disable', cancelLabel: 'Cancel' },
    },
    rows: [{ id: 'chat', label: 'DeepSeek/Chat', group: 'DeepSeek', current: true }],
  })
  expect(withConfirm.badges).toEqual([{ text: 'Agent teamwork: on', tone: 'accent' }])
  expect(withConfirm.footer).toMatchObject({
    kind: 'actions',
    id: 'model-picker-actions',
    items: [
      { id: 'refresh', label: 'Refresh', hintLabel: 'refresh' },
      { id: 'team-toggle', label: 'Turn team mode off', hintLabel: 'team mode', key: 'ctrl+t', confirm: { title: 'Disable agent teamwork?' } },
    ],
  })

  const withoutConfirm = ModelPicker({
    title: 'Select a model', description: 'Choose', thinking: 'Thinking', empty: 'No models',
    refresh: 'Refresh', refreshHint: 'refresh',
    teamToggle: { enabled: false, label: 'Turn team mode on', hintLabel: 'team mode', badge: 'Agent teamwork: off' },
    rows: [],
  })
  expect(withoutConfirm.badges).toEqual([{ text: 'Agent teamwork: off', tone: 'muted' }])
  expect(JSON.stringify(withoutConfirm.footer)).not.toContain('"confirm"')
})
