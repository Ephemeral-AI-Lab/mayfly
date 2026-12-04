/** Readonly tool and MCP catalog presentation shared by native and Remote owners.
 * @module @ephemeral-ai/mayfly/interaction/catalog-model
 */
import { browser, panel, ui, type MayflyActionItem, type MayflyListItem, type MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { MayflyTranslate } from '../frontend/locale.ts'
import { firstSentence, type ToolSchemaFacts } from './mcp-model.ts'

export {
  firstSentence,
  listPanel,
  resourceBodyPanel,
  resourcePanel,
  serverConfigNode,
  serverItems,
  serverPage,
  toolPanel,
  type McpCatalogFacts,
  type McpServerFacts,
  type ResourceState,
  type ServerTab,
} from './mcp-model.ts'

/** The schema body without a surface, shared by the browser and the standalone detail view. */
export function toolDetailBody(schema: ToolSchemaFacts, t: MayflyTranslate): MayflyUiNode {
  return ui.stack.column([ui.child(ui.scroll(ui.stack.column([
    ui.fields([{ label: t('Name'), value: [{ text: schema.name }] }]),
    ui.divider({ label: t('Description') }),
    schema.description.length === 0 ? ui.text(t('(no description)'), { tone: 'muted' }) : ui.markdown(schema.description),
    ui.divider({ label: t('Parameters') }),
    schema.parameters === undefined ? ui.text(t('(no parameters)'), { tone: 'muted' }) : ui.code(JSON.stringify(schema.parameters, null, 2), { language: 'json' }),
  ]), { scrollbar: true }), { basis: 0, grow: 1, minSize: 1 })])
}

/** One list page for the tool browser. */
function toolList(id: string, items: readonly MayflyListItem[], t: MayflyTranslate): MayflyUiNode {
  return ui.list({
    id, role: 'browse', filterable: true, filterMode: 'slash', marker: 'selection', acceptVerb: 'open', selectedIds: [], items,
    empty: ui.empty({ title: t('No tools visible to this session') }),
  })
}

/** The immutable responsive tool browser, parameterized by the owner's current facts. */
export function toolsBrowserNode(schemas: readonly ToolSchemaFacts[], focused: string | undefined, detailMode: boolean, available: boolean, t: MayflyTranslate): MayflyUiNode {
  const items = schemas.map(schema => ({ id: schema.name, label: schema.name, detail: firstSentence(schema.description) }))
  const selected = schemas.find(schema => schema.name === focused) ?? schemas[0]
  const detailOpen = detailMode && selected !== undefined
  const actions: MayflyActionItem[] = [{ id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh', hidden: true }]
  return panel({
    title: detailOpen && selected !== undefined ? selected.name : t('Tools'),
    escapeLabel: detailOpen ? 'back' : 'close',
    body: ui.stack.column([
      ...available ? [] : [ui.text(t('Tool catalog unavailable'), { tone: 'danger' })],
      ui.child(browser({
        list: toolList('tools', items, t),
        listNarrow: toolList('tools-narrow', items, t),
        detail: selected === undefined ? ui.text(t('No tools visible to this session'), { tone: 'muted' }) : toolDetailBody(selected, t),
        narrow: detailOpen ? 'detail' : 'list',
      }), { grow: 1, minSize: 1 }),
      ui.actions({ id: 'catalog-actions', items: actions }),
    ]),
  })
}
