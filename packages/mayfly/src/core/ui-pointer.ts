/**
 * On-demand pointer hit-testing, wheel routing, and semantic click dispatch for
 * compiled Mayfly UI surfaces. Shares exact layout geometry with `ui-stacks.ts`
 * and every pattern painter so painted cells and clicked cells never drift,
 * without mutating frozen wire nodes or synthesizing terminal key bytes.
 *
 * @module @ephemeral-ai/mayfly/core/ui-pointer
 */

import { CURSOR_MARKER, type Component } from '@earendil-works/pi-tui'
import { allocateStackSizes, visibleStackEntries } from '@earendil-works/pi-tui/dist/components/stack.js'
import type { LayoutRect } from '@earendil-works/pi-tui/dist/layout.js'
import { getLayoutNode, type LayoutViewport } from '@earendil-works/pi-tui/dist/layout-node.js'
import type {
  MayflyActionItem,
  MayflyActionsNode,
  MayflyFormField,
  MayflyFormNode,
  MayflyListItem,
  MayflyListNode,
  MayflyPagePath,
  MayflyPromptNode,
  MayflySliderNode,
  MayflyTabsNode,
  MayflyUiChild,
  MayflyUiEvent,
} from '@ephemeral-ai/mayfly-ui'
import { AdmissionRow } from './ui-admission.ts'
import { hitFormFieldAt, type FormFieldHit, type FormFieldPaint } from './ui-form-paint.ts'
import { choicePinned, choiceRow, choiceSegment, choiceVisibleCount, type UiChoiceState } from './ui-interaction-choice.ts'
import { fieldActions } from './ui-interaction-field-actions.ts'
import { stepNumber } from './ui-interaction-form.ts'
import { sliderActive } from './ui-interaction-slider.ts'
import type { UiSurfaceModel } from './ui-interaction-surface.ts'
import type { GrammarIntent } from './ui-key-grammar.ts'
import { FlowListPainter, flowListCanVirtualize, hitListAt, type FlowListHit, type ListHit, type ListPaintOptions } from './ui-list-paint.ts'
import { listSelectedIds } from './ui-list-selection.ts'
import { containsPoint, type MayflyPointerEvent, type MayflyPointerHit, type PointerRect } from './mouse.ts'
import { measureActionSpans, measureHintSpans, type HintPart, type PatternFocus } from './ui-patterns.ts'
import { hitPromptAt, type PromptHit, type PromptPaint, type UiPromptEditor } from './ui-prompt.ts'
import { declaredWidthOf, isVirtualRows, unclampedRows } from './ui-rows.ts'
import { BarredScrollView, ScrollRegion, type ScrollRegionHit } from './ui-scroll-region.ts'
import { hitSliderAt, type SliderHit } from './ui-slider-paint.ts'
import { PageHold, RowStack } from './ui-stacks.ts'
import type { UiVirtualListEntry } from './ui-surface-state.ts'
import { hitTabAt, type TabHit } from './ui-tabs-paint.ts'
import type { MayflyComponents, MayflyEditor, MayflySemanticColors } from './types.ts'
import { admittedListIndex, admittedListItem } from './ui-validator.ts'
import { visibleWidth } from './width.ts'

/** Vertical rows scrolled per pointer wheel notch. */
export const POINTER_WHEEL_STEP = 3

/** Structural metadata recorded once per compiled component during compilation. */
export type PointerComponentMeta =
  | { readonly kind: 'framed-surface', readonly body: Component, readonly gutter: number }
  | { readonly kind: 'tabs', readonly node: MayflyTabsNode, readonly pagePath: MayflyPagePath }
  | { readonly kind: 'slider', readonly node: MayflySliderNode, readonly pagePath: MayflyPagePath, readonly key: string }
  | {
    readonly kind: 'actions'
    readonly node: MayflyActionsNode
    readonly pagePath: MayflyPagePath
    readonly vertical: boolean
    readonly items: () => readonly MayflyActionItem[]
  }
  | { readonly kind: 'field-actions', readonly form: MayflyFormNode, readonly field: MayflyFormField, readonly pagePath: MayflyPagePath }
  | {
    readonly kind: 'form-field'
    readonly form: MayflyFormNode
    readonly field: MayflyFormField
    readonly key: string
    readonly pagePath: MayflyPagePath
    readonly labelWidth: number
    readonly heading?: string
  }
  | {
    readonly kind: 'list'
    readonly node: MayflyListNode
    readonly pagePath: MayflyPagePath
    readonly paintBody: (item: MayflyListItem, width: number) => readonly string[]
    readonly empty?: Component
  }
  | { readonly kind: 'prompt', readonly node: MayflyPromptNode, readonly pagePath: MayflyPagePath, readonly key: string }
  | { readonly kind: 'hosted-prompt', readonly node: MayflyPromptNode, readonly key: string }
  | { readonly kind: 'scroll-region', readonly region: ScrollRegion, readonly key: string }
  | { readonly kind: 'scroll-view', readonly scroll: BarredScrollView, readonly child: Component, readonly key: string }
  | { readonly kind: 'loader-cancel', readonly cancelActionId: string, readonly cancelLabel?: string, readonly pagePath: MayflyPagePath, readonly key: string }
  | { readonly kind: 'hint', readonly indent: number, readonly open?: () => boolean }

/** Per-compilation pointer registry mapping compiled components to semantic descriptors. */
export class UiPointerRegistry {
  private readonly components = new Map<Component, PointerComponentMeta>()
  private readonly childIds = new Map<Component, string>()
  private readonly rowStacks = new Map<Component, readonly MayflyUiChild[]>()

  register(component: Component, meta: PointerComponentMeta): void {
    this.components.set(component, meta)
  }

  registerChildId(component: Component, id: string): void {
    this.childIds.set(component, id)
  }

  registerRowStack(stack: RowStack, children: readonly MayflyUiChild[]): void {
    this.rowStacks.set(stack, children)
  }

  metaOf(component: Component): PointerComponentMeta | undefined {
    return this.components.get(component)
  }

  childIdOf(component: Component): string | undefined {
    return this.childIds.get(component)
  }

  rowStackChildren(component: Component): readonly MayflyUiChild[] | undefined {
    return this.rowStacks.get(component)
  }
}

/** One box along the root-to-leaf layout path containing a pointer cell. */
export interface PointerHitBox {
  readonly component: Component
  readonly rect: LayoutRect
  readonly clip: LayoutRect
  readonly lineOffset: number
}

/** One resolved hint fragment paired with its grammar intent (if clickable). */
export interface ResolvedHintFragment {
  readonly id: string
  readonly intent: GrammarIntent | undefined
}

/** Selected hint row rendered at a width, shared by paint and hit-test. */
export interface ResolvedHintRow {
  readonly parts: readonly HintPart[]
  readonly fragments: readonly ResolvedHintFragment[]
}

/** Resolved semantic child id and surface-local 0-based bounding rect from `hitChildSpan`. */
export interface ChildSpanHit {
  readonly id: string
  readonly rect: PointerRect
}

/** Narrow host bridge implemented by `CompiledSurface` for pointer hit-testing and dispatch. */
export interface PointerSurfaceHost {
  readonly root: Component
  readonly registry: UiPointerRegistry
  readonly interaction: UiSurfaceModel | undefined
  readonly colors: MayflySemanticColors
  readonly components: MayflyComponents
  readonly editor: MayflyEditor | undefined
  readonly flow: boolean
  readonly focused: boolean
  readonly activeKey: string | undefined
  readonly editingKey: string | undefined
  readonly expandedScroll: { readonly key: string, readonly component: Component, readonly scroll: BarredScrollView } | undefined
  readonly decisionOpen: boolean
  readonly layoutScrolls: boolean
  readonly viewport: { readonly columns: number, readonly rows: number }
  readonly translate: (key: string, values?: Readonly<Record<string, string | number>>) => string
  measure<Result>(paint: () => Result): Result
  mapSurfaceY(localY: number, width: number, height: number): number | undefined
  mapTreeRectToSurface(treeRect: PointerRect, width: number, height: number): PointerRect | undefined
  resolveHintRow(width: number, indent: number): ResolvedHintRow | undefined
  patternFocusFor(group: string): PatternFocus
  tabsGroupKey(controlId: string, pagePath: MayflyPagePath): string
  listGroupKey(controlId: string, pagePath: MayflyPagePath): string
  formGroupKey(controlId: string, pagePath: MayflyPagePath): string
  actionGroupKey(node: MayflyActionsNode, pagePath: MayflyPagePath): string
  activeTab(controlId: string, pagePath: MayflyPagePath): string | undefined
  completedSteps(controlId: string, pagePath: MayflyPagePath): readonly string[]
  listWindow(node: MayflyListNode): readonly UiVirtualListEntry[]
  listRowLimit(): number
  flowListPainter(node: MayflyListNode): FlowListPainter | undefined
  rowInputCaret(node: MayflyListNode, choice: UiChoiceState | undefined): number | undefined
  buildFormFieldPaint(meta: Extract<PointerComponentMeta, { readonly kind: 'form-field' }>, width: number): FormFieldPaint
  promptEditor(key: string, node: MayflyPromptNode, pagePath: MayflyPagePath): UiPromptEditor
  promptPaint(meta: Extract<PointerComponentMeta, { readonly kind: 'prompt' }>, width: number): PromptPaint
  commitActiveEditing(exceptKey?: string): void
  focusControlByKey(key: string): boolean
  focusRow(node: MayflyListNode, itemId: string, pagePath: MayflyPagePath): void
  focusEditor(): void
  applyGrammarIntent(intent: GrammarIntent): boolean
  emit(event: MayflyUiEvent): void
  selectCycle(key: string, delta: -1 | 1): void
  beginSelectEditing(key: string): void
  finishSelectEditing(key: string, cancel: boolean): void
  setEditing(key: string | undefined): void
  fieldValue(key: string): unknown
  setFieldValue(key: string, value: unknown): void
  textEditorFor(key: string): MayflyEditor | undefined
  resolveFieldConflict(formId: string, fieldId: string, actionId: string, pagePath: MayflyPagePath): boolean
  pageList(node: MayflyListNode, direction: 'up' | 'down', pageSize: number): boolean
  wheelList(node: MayflyListNode, direction: 'up' | 'down', count: number): boolean
  activateTab(node: MayflyTabsNode, pagePath: MayflyPagePath, tabId: string): boolean
  stepTab(node: MayflyTabsNode, pagePath: MayflyPagePath, delta: -1 | 1): boolean
  syncRowInput(node: MayflyListNode, item: MayflyListItem): void
  markDirty(): void
}

function intersectRect(left: LayoutRect, right: LayoutRect): LayoutRect | undefined {
  const x = Math.max(left.x, right.x)
  const y = Math.max(left.y, right.y)
  const endX = Math.min(left.x + left.width, right.x + right.width)
  const endY = Math.min(left.y + left.height, right.y + right.height)
  return endX <= x || endY <= y ? undefined : { x, y, width: endX - x, height: endY - y }
}

/**
 * Walk only the root-to-leaf layout boxes containing `(targetX, targetY)`,
 * sharing `visibleStackEntries` / `allocateStackSizes` with `ColumnStack`, `RowStack`,
 * and pi-tui's `renderLayoutFrame` without allocating a screen buffer or materializing
 * virtual row facades.
 */
export function hitLayoutPath(
  root: Component,
  width: number,
  height: number | undefined,
  targetX: number,
  targetY: number,
  layoutViewport: LayoutViewport,
  registry: UiPointerRegistry,
  constrained: boolean,
): readonly PointerHitBox[] {
  const renderCache = new Map<Component, Map<number, string[]>>()
  const renderCached = (component: Component, safeW: number, inScroll: boolean): string[] => {
    let byWidth = renderCache.get(component)
    if (byWidth === undefined) { byWidth = new Map(); renderCache.set(component, byWidth) }
    let lines = byWidth.get(safeW)
    if (lines === undefined) { lines = component.render(safeW); byWidth.set(safeW, lines) }
    return inScroll ? unclampedRows(lines) : lines
  }
  const measureHeight = (component: Component, safeW: number, inScroll: boolean): number => {
    const meta = registry.metaOf(component)
    if (meta?.kind === 'framed-surface') {
      const hPad = Math.min(meta.gutter, Math.max(0, Math.floor((safeW - 1) / 2)))
      return measureHeight(meta.body, Math.max(1, safeW - hPad * 2), inScroll) + 2
    }
    return renderCached(component, safeW, inScroll).length
  }
  const measureWidth = (component: Component, safeW: number, inScroll: boolean): number => {
    const lines = renderCached(component, safeW, inScroll)
    const declared = declaredWidthOf(lines)
    if (declared !== undefined) return declared
    return lines.reduce((max, line) => Math.max(max, visibleWidth(line)), 0)
  }

  const clipContaining = (clip: LayoutRect, rect: LayoutRect): LayoutRect | undefined => {
    const next = intersectRect(clip, rect)
    return next !== undefined && containsPoint(next, targetX, targetY) ? next : undefined
  }

  const visit = (
    component: Component,
    x: number,
    y: number,
    w: number,
    h: number | undefined,
    clip: LayoutRect,
    isConstrained: boolean,
    inScroll: boolean,
  ): PointerHitBox[] => {
    const safeW = Math.max(1, Math.floor(w))
    const meta = registry.metaOf(component)
    if (meta?.kind === 'framed-surface') {
      const hPad = Math.min(meta.gutter, Math.max(0, Math.floor((safeW - 1) / 2)))
      const contentWidth = Math.max(1, safeW - hPad * 2)
      const totalH = h === undefined ? measureHeight(meta.body, contentWidth, inScroll) + 2 : Math.max(0, Math.floor(h))
      const rect: LayoutRect = { x, y, width: safeW, height: totalH }
      const boxClip = clipContaining(clip, rect)
      if (boxClip === undefined) return []
      const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset: 0 }
      const innerRect: LayoutRect = { x: x + hPad, y: y + 1, width: contentWidth, height: Math.max(0, totalH - 2) }
      const innerClip = clipContaining(boxClip, innerRect)
      if (innerClip === undefined) return [self]
      return [self, ...visit(meta.body, innerRect.x, innerRect.y, contentWidth, isConstrained ? innerRect.height : undefined, innerClip, isConstrained, inScroll)]
    }

    if (component instanceof PageHold) {
      const heldH = h === undefined ? renderCached(component, safeW, inScroll).length : Math.max(0, Math.floor(h))
      const rect: LayoutRect = { x, y, width: safeW, height: heldH }
      const boxClip = clipContaining(clip, rect)
      if (boxClip === undefined) return []
      const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset: 0 }
      return [self, ...visit(component.inner, x, y, safeW, isConstrained ? heldH : undefined, boxClip, isConstrained, inScroll)]
    }

    const layoutNode = getLayoutNode(component)
    if (layoutNode === undefined) {
      const lines = renderCached(component, safeW, inScroll)
      const allocatedH = h === undefined ? lines.length : Math.max(0, Math.floor(h))
      const rect: LayoutRect = { x, y, width: safeW, height: allocatedH }
      const boxClip = clipContaining(clip, rect)
      if (boxClip === undefined) return []
      let lineOffset = 0
      if (lines.length > allocatedH && allocatedH > 0 && !isVirtualRows(lines)) {
        const cursorLine = lines.findIndex(line => line.includes(CURSOR_MARKER))
        if (cursorLine >= allocatedH) lineOffset = cursorLine - allocatedH + 1
      }
      const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset }
      if (component instanceof ScrollRegion) {
        const rx = targetX - rect.x
        const ry = targetY - rect.y
        if (component.hitAt(rx, ry) === undefined && rx < component.contentWidth) {
          const innerClip = clipContaining(boxClip, { x: rect.x, y: rect.y, width: component.contentWidth, height: component.viewportHeight })
          if (innerClip !== undefined) {
            return [self, ...visit(component.scrollChild, rect.x, rect.y - component.contentOffset, component.contentWidth, undefined, innerClip, false, true)]
          }
        }
      }
      if (meta?.kind === 'list' && meta.empty !== undefined && meta.node.items.length === 0) {
        return [self, ...visit(meta.empty, rect.x, rect.y, rect.width, undefined, boxClip, false, inScroll)]
      }
      return [self]
    }

    if (layoutNode.type === 'scroll') {
      const scroll = layoutNode.state
      const contentWidth = scroll.getContentWidth(safeW)
      const scrollChild = meta?.kind === 'scroll-view' ? meta.child : layoutNode.component
      const innerWidth = meta?.kind === 'scroll-view' && contentWidth > meta.scroll.barColumns
        ? contentWidth - meta.scroll.barColumns
        : contentWidth
      const viewportH = h === undefined ? measureHeight(scrollChild, innerWidth, true) : Math.max(0, Math.floor(h))
      const rect: LayoutRect = { x, y, width: safeW, height: viewportH }
      const boxClip = clipContaining(clip, rect)
      if (boxClip === undefined) return []
      const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset: 0 }
      if (meta?.kind === 'scroll-view' && meta.scroll.hitAt(targetX - rect.x, targetY - rect.y, rect.width, rect.height) !== undefined) {
        return [self]
      }
      const innerClip = clipContaining(boxClip, { x, y, width: innerWidth, height: viewportH })
      if (innerClip === undefined) return [self]
      return [self, ...visit(scrollChild, x, y - scroll.scrollTop, innerWidth, undefined, innerClip, false, true)]
    }

    const entries = visibleStackEntries(layoutNode.entries, layoutViewport)
    const gapTotal = Math.max(0, entries.length - 1) * layoutNode.gap
    if (layoutNode.type === 'vstack') {
      const intrinsicHeights = entries.map(entry => typeof entry.basis === 'number' ? entry.basis : measureHeight(entry.component, safeW, inScroll))
      const sizes = allocateStackSizes(entries, intrinsicHeights, h, layoutNode.gap)
      const naturalH = sizes.reduce((sum, size) => sum + size, 0) + gapTotal
      const allocatedH = h === undefined ? naturalH : Math.max(0, Math.floor(h))
      const rect: LayoutRect = { x, y, width: safeW, height: allocatedH }
      const boxClip = clipContaining(clip, rect)
      if (boxClip === undefined) return []
      const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset: 0 }
      let childY = y
      for (let index = 0; index < entries.length; index += 1) {
        const entry = entries[index]!
        const size = sizes[index]!
        if (size > 0 && targetY >= childY && targetY < childY + size) {
          const childClip = clipContaining(boxClip, { x, y: childY, width: safeW, height: size })
          if (childClip !== undefined) {
            const bounded = isConstrained || typeof entry.basis === 'number' || entry.maxSize !== undefined
            return [self, ...visit(entry.component, x, childY, safeW, bounded ? size : undefined, childClip, isConstrained, inScroll)]
          }
          break
        }
        childY += size + layoutNode.gap
      }
      return [self]
    }

    const intrinsicWidths = entries.map(entry => typeof entry.basis === 'number' ? 0 : measureWidth(entry.component, safeW, inScroll))
    const widths = allocateStackSizes(entries, intrinsicWidths, safeW, layoutNode.gap)
    const intrinsicHeights = entries.map((entry, index) => widths[index] === 0 ? 0 : measureHeight(entry.component, widths[index]!, inScroll))
    const allocatedH = h === undefined ? intrinsicHeights.reduce((max, ch) => Math.max(max, ch), 0) : Math.max(0, Math.floor(h))
    const rect: LayoutRect = { x, y, width: safeW, height: allocatedH }
    const boxClip = clipContaining(clip, rect)
    if (boxClip === undefined) return []
    const self: PointerHitBox = { component, rect, clip: boxClip, lineOffset: 0 }
    let childX = x
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]!
      const childW = widths[index]!
      if (childW > 0 && targetX >= childX && targetX < childX + childW) {
        const naturalChildH = intrinsicHeights[index]!
        const childH = layoutNode.align === 'stretch' ? allocatedH : Math.min(allocatedH, naturalChildH)
        let childY = y
        if (layoutNode.align === 'center') childY += Math.floor((allocatedH - childH) / 2)
        else if (layoutNode.align === 'end') childY += allocatedH - childH
        const childClip = clipContaining(boxClip, { x: childX, y: childY, width: childW, height: childH })
        if (childClip !== undefined) {
          return [self, ...visit(entry.component, childX, childY, childW, isConstrained ? childH : undefined, childClip, isConstrained, inScroll)]
        }
        break
      }
      childX += childW + layoutNode.gap
    }
    return [self]
  }

  const safeWidth = Math.max(1, Math.floor(width))
  const clipHeight = height === undefined ? Math.max(1, measureHeight(root, safeWidth, false)) : Math.max(1, Math.floor(height))
  return visit(root, 0, 0, safeWidth, constrained ? clipHeight : undefined, { x: 0, y: 0, width: safeWidth, height: clipHeight }, constrained, false)
}

const NON_CLICKABLE_HINTS = new Set<GrammarIntent['kind']>(['numbered', 'row-input', 'text-type', 'swallow', 'editor'])

/** Whether a grammar intent attached to a rendered hint fragment can execute from a click without typed text. */
function isClickableHintIntent(intent: GrammarIntent | undefined): intent is GrammarIntent {
  return intent !== undefined && !NON_CLICKABLE_HINTS.has(intent.kind)
}

/** Whether a hit list currently sits inside a split-pane `stack.row` alongside a visible detail sibling. */
function hasSplitDetailSibling(path: readonly PointerHitBox[], registry: UiPointerRegistry, layoutViewport: LayoutViewport): boolean {
  for (let index = path.length - 1; index >= 0; index -= 1) {
    const component = path[index]!.component
    const children = registry.rowStackChildren(component)
    if (children === undefined) continue
    const layoutNode = getLayoutNode(component)
    if (layoutNode?.type !== 'hstack') continue
    const entries = visibleStackEntries(layoutNode.entries, layoutViewport)
    const entrySet = new Set(entries.map(entry => entry.component))
    let nonChromeCount = 0
    for (let childIndex = 0; childIndex < layoutNode.entries.length; childIndex += 1) {
      const layoutEntry = layoutNode.entries[childIndex]!
      if (!entrySet.has(layoutEntry.component)) continue
      const wireChild = children[childIndex]
      const kind = wireChild?.node.kind
      if (kind === 'tabs' || kind === 'divider') continue
      nonChromeCount += 1
    }
    if (nonChromeCount >= 2) return true
  }
  return false
}

/** Project a control-local rect inside `box` through its clip and viewport projection into surface-local coordinates. */
function projectBoxRect(
  host: PointerSurfaceHost,
  box: PointerHitBox,
  localRect: PointerRect,
  safeW: number,
  safeH: number,
): PointerRect | undefined {
  const treeRect: LayoutRect = {
    x: box.rect.x + localRect.x,
    y: box.rect.y + localRect.y - box.lineOffset,
    width: localRect.width,
    height: localRect.height,
  }
  const clipped = intersectRect(box.clip, treeRect)
  if (clipped === undefined) return undefined
  return host.mapTreeRectToSurface(clipped, safeW, safeH)
}

/** Semantic target resolved at a surface-local coordinate before dispatch, carrying optional surface-local hover rect. */
type ResolvedSurfaceTarget =
  | { readonly kind: 'hint', readonly id: string, readonly intent: GrammarIntent, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'tabs', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'tabs' }>, readonly hit: TabHit, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'slider', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'slider' }>, readonly hit: SliderHit, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'action', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'actions' }>, readonly item: MayflyActionItem, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'field-action', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'field-actions' }>, readonly actionId: string, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'form-field', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'form-field' }>, readonly hit: FormFieldHit, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'flow-list', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'list' }>, readonly hit: FlowListHit }
  | { readonly kind: 'list', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'list' }>, readonly hit: ListHit, readonly hasSplitDetail: boolean, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'prompt', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'prompt' }>, readonly hit: PromptHit, readonly hoverRect?: PointerRect | undefined }
  | { readonly kind: 'hosted-prompt', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'hosted-prompt' }>, readonly col: number, readonly row: number }
  | { readonly kind: 'scroll-region', readonly region: ScrollRegion, readonly hit: ScrollRegionHit, readonly hoverRect?: PointerRect | undefined, readonly track?: { readonly y: number, readonly height: number } | undefined }
  | { readonly kind: 'scroll-view', readonly scroll: BarredScrollView, readonly hit: ScrollRegionHit, readonly track?: { readonly y: number, readonly height: number } | undefined }
  | { readonly kind: 'loader-cancel', readonly meta: Extract<PointerComponentMeta, { readonly kind: 'loader-cancel' }>, readonly hoverRect?: PointerRect | undefined }

/** Resolve the clickable hint fragment at `localX` of a hint box, along with its control-local span rect. */
function hitHintFragment(
  host: PointerSurfaceHost,
  width: number,
  indent: number,
  localX: number,
): { readonly id: string, readonly intent: GrammarIntent, readonly rect: PointerRect } | undefined {
  const resolved = host.resolveHintRow(width, indent)
  if (resolved === undefined) return undefined
  const spans = measureHintSpans(resolved.parts, indent)
  const hit = spans.find(span => localX >= span.startCol && localX < span.endCol)
  if (hit === undefined) return undefined
  const fragment = resolved.fragments[hit.index]
  if (fragment === undefined || !isClickableHintIntent(fragment.intent)) return undefined
  return {
    id: fragment.id,
    intent: fragment.intent,
    rect: { x: hit.startCol, y: 0, width: Math.max(1, hit.endCol - hit.startCol), height: 1 },
  }
}

/** Resolve a `list` component box hit (handling query/counter headers, flow virtual list, and windowed list). */
function hitListBox(
  host: PointerSurfaceHost,
  meta: Extract<PointerComponentMeta, { readonly kind: 'list' }>,
  box: PointerHitBox,
  localX: number,
  localY: number,
  hasSplitDetail: boolean,
  safeW: number,
  safeH: number,
): ResolvedSurfaceTarget | undefined {
  const { node, pagePath } = meta
  const choice = host.interaction?.choice({ pagePath, controlId: node.id })
  const entries = host.listWindow(node)
  const query = choice?.query ?? node.filter ?? ''
  const visibleCount = choice === undefined ? node.items.length : choiceVisibleCount(choice)
  const flowVirtual = host.flow && flowListCanVirtualize(node, choice)
  const searching = choice?.searching === true
  const hasQueryRow = searching || query.length > 0
  const hasCounterRow = !flowVirtual && node.maxRows === undefined && visibleCount > entries.length
  const bodyTop = (hasQueryRow ? 1 : 0) + (hasCounterRow ? 1 : 0)
  if (hasQueryRow && localY === 0) {
    if (node.filterable !== true || choice === undefined) return undefined
    const filterRect: PointerRect = box.rect.width > 2
      ? { x: 1, y: 0, width: box.rect.width - 2, height: 1 }
      : { x: 0, y: 0, width: box.rect.width, height: 1 }
    return {
      kind: 'list',
      meta,
      hit: { kind: 'filter', rect: filterRect },
      hasSplitDetail,
      hoverRect: projectBoxRect(host, box, filterRect, safeW, safeH),
    }
  }
  if (localY < bodyTop) return undefined
  const bodyY = localY - bodyTop
  if (entries.length === 0) return undefined
  if (flowVirtual) {
    const painter = host.flowListPainter(node)
    const hit = painter?.hitAt(localX, bodyY)
    if (hit === undefined || hit.disabled) return undefined
    return { kind: 'flow-list', meta, hit }
  }
  const focus = host.patternFocusFor(host.listGroupKey(node.id, pagePath))
  const fallbackLimit = host.flow && focus.focused ? host.viewport.rows : host.listRowLimit()
  const listHeight = Math.max(1, fallbackLimit - bodyTop)
  const { filter: _filter, ...unfiltered } = node
  const segment = (item: MayflyListItem) => {
    if (item.segment === undefined) return undefined
    return choice === undefined
      ? { segment: item.segment, pinned: item.segment.selectedId ?? null, active: item.segment.selectedId ?? item.segment.inheritedId }
      : { segment: item.segment, pinned: choicePinned(choice, item.id), active: choiceSegment(choice, item.id) }
  }
  const options: ListPaintOptions = {
    rows: entries,
    cursorId: choice?.focusedId ?? (focus.key === '' ? undefined : focus.key),
    focused: focus.focused && focus.key !== '',
    marker: focus.marker,
    selectedIds: choice?.selectedIds ?? listSelectedIds(node),
    before: entries[0]!.position,
    after: visibleCount - entries.at(-1)!.position - 1,
    total: visibleCount,
    inputs: choice?.inputs,
    inputCaret: host.rowInputCaret(node, choice),
    translate: host.translate,
    flow: host.flow,
    body: meta.paintBody,
    segmentLabel: host.translate('Options'),
    segment,
  }
  const hit = hitListAt(
    { ...unfiltered, items: entries.map(entry => entry.item) },
    box.rect.width,
    listHeight,
    host.colors,
    options,
    localX,
    bodyY,
  )
  if (hit === undefined) return undefined
  const localRect: PointerRect = { ...hit.rect, y: hit.rect.y + bodyTop }
  return {
    kind: 'list',
    meta,
    hit,
    hasSplitDetail,
    ...(host.flow ? {} : { hoverRect: projectBoxRect(host, box, localRect, safeW, safeH) }),
  }
}

function resolvePointerPath(
  host: PointerSurfaceHost,
  localX: number,
  localY: number,
  width: number,
  height: number,
): { readonly safeW: number, readonly safeH: number, readonly col: number, readonly treeY: number, readonly layoutViewport: LayoutViewport, readonly path: readonly PointerHitBox[] } | undefined {
  const safeW = Math.max(1, Math.floor(width))
  const safeH = Math.max(1, Math.floor(height))
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) return undefined
  const col = Math.floor(localX)
  const row = Math.floor(localY)
  if (col < 0 || col >= safeW || row < 0) return undefined
  const treeY = host.mapSurfaceY(row, safeW, safeH)
  if (treeY === undefined) return undefined
  const layoutViewport: LayoutViewport = { width: safeW, height: host.layoutScrolls ? safeH : Number.MAX_SAFE_INTEGER }
  const path = host.measure(() => hitLayoutPath(host.root, safeW, host.layoutScrolls ? safeH : undefined, col, treeY, layoutViewport, host.registry, host.layoutScrolls))
  return { safeW, safeH, col, treeY, layoutViewport, path }
}

/** Resolve the topmost interactive target at `(localX, localY)` in surface-local 0-based coordinates. */
function resolveSurfaceTarget(host: PointerSurfaceHost, localX: number, localY: number, width: number, height: number): ResolvedSurfaceTarget | undefined {
  const expanded = host.expandedScroll
  if (expanded !== undefined) {
    const safeW = Math.max(1, Math.floor(width))
    const safeH = Math.max(1, Math.floor(height))
    if (!Number.isFinite(localX) || !Number.isFinite(localY)) return undefined
    const col = Math.floor(localX)
    const row = Math.floor(localY)
    if (col < 0 || col >= safeW || row < 0) return undefined
    const hintResolved = host.resolveHintRow(safeW, 2)
    const hintRows = hintResolved === undefined ? 0 : 1
    const scrollHeight = Math.max(1, safeH - hintRows)
    if (row >= scrollHeight && row < scrollHeight + hintRows) {
      const hintHit = hitHintFragment(host, safeW, 2, col)
      if (hintHit === undefined) return undefined
      const hoverRect = intersectRect({ x: 0, y: 0, width: safeW, height: safeH }, { ...hintHit.rect, y: scrollHeight })
      return { kind: 'hint', id: hintHit.id, intent: hintHit.intent, hoverRect }
    }
    if (row < scrollHeight) {
      const scrollHit = expanded.scroll.hitAt(col, row, safeW, scrollHeight)
      if (scrollHit !== undefined) return { kind: 'scroll-view', scroll: expanded.scroll, hit: scrollHit, track: { y: 0, height: scrollHeight } }
    }
    return undefined
  }

  const resolved = resolvePointerPath(host, localX, localY, width, height)
  if (resolved === undefined) return undefined
  const { safeW, safeH, col, treeY, layoutViewport, path } = resolved

  for (let index = path.length - 1; index >= 0; index -= 1) {
    const box = path[index]!
    const meta = host.registry.metaOf(box.component)
    if (meta === undefined) continue
    const cx = col - box.rect.x
    const cy = (treeY - box.rect.y) + box.lineOffset
    switch (meta.kind) {
      case 'hint': {
        if (meta.open?.() === false) break
        const hit = hitHintFragment(host, box.rect.width, meta.indent, cx)
        if (hit !== undefined) {
          return { kind: 'hint', id: hit.id, intent: hit.intent, hoverRect: projectBoxRect(host, box, hit.rect, safeW, safeH) }
        }
        break
      }
      case 'tabs': {
        const current: MayflyTabsNode = { ...meta.node, activeId: host.activeTab(meta.node.id, meta.pagePath) ?? meta.node.activeId }
        const focus = host.patternFocusFor(host.tabsGroupKey(meta.node.id, meta.pagePath))
        const hit = hitTabAt(current, box.rect.width, focus, host.completedSteps(meta.node.id, meta.pagePath), undefined, cx, cy)
        if (hit !== undefined) return { kind: 'tabs', meta, hit, hoverRect: projectBoxRect(host, box, hit.rect, safeW, safeH) }
        break
      }
      case 'slider': {
        const model = host.interaction?.slider({ pagePath: meta.pagePath, controlId: meta.node.id })
        const hit = hitSliderAt(meta.node, box.rect.width, host.focused && host.activeKey === meta.key, { model }, cx, cy)
        if (hit !== undefined) return { kind: 'slider', meta, hit, hoverRect: projectBoxRect(host, box, hit.rect, safeW, safeH) }
        break
      }
      case 'actions': {
        const renderedItems = meta.items()
        const focus = host.patternFocusFor(host.actionGroupKey(meta.node, meta.pagePath))
        const spans = measureActionSpans({ ...meta.node, items: renderedItems }, box.rect.width, focus, meta.vertical)
        const span = spans.find(candidate => candidate.row === cy && cx >= candidate.startCol && cx < candidate.endCol)
        if (span === undefined) break
        const raw = meta.node.items.find(item => item.id === span.id)
        if (raw === undefined || raw.hidden === true || raw.disabled === true || raw.busy === true) break
        if (host.interaction?.actionPending({ pagePath: meta.pagePath, controlId: raw.id }) === true) break
        const rect: PointerRect = { x: span.startCol, y: span.row, width: Math.max(1, span.endCol - span.startCol), height: 1 }
        return { kind: 'action', meta, item: raw, hoverRect: projectBoxRect(host, box, rect, safeW, safeH) }
      }
      case 'field-actions': {
        const address = { pagePath: meta.pagePath, formId: meta.form.id, fieldId: meta.field.id }
        const current = fieldActions(host.interaction?.form(address), meta.field.id)
        if (current.length === 0) break
        const focus = host.patternFocusFor(host.formGroupKey(meta.form.id, meta.pagePath))
        const spans = measureActionSpans(
          { kind: 'actions', id: meta.field.id, items: current.map(action => ({ id: `${meta.field.id}/${action.id}`, label: host.translate(action.label) })) },
          box.rect.width,
          focus,
          false,
        )
        const span = spans.find(candidate => candidate.row === cy && cx >= candidate.startCol && cx < candidate.endCol)
        if (span === undefined) break
        const actionId = span.id.slice(meta.field.id.length + 1)
        const rect: PointerRect = { x: span.startCol, y: span.row, width: Math.max(1, span.endCol - span.startCol), height: 1 }
        return { kind: 'field-action', meta, actionId, hoverRect: projectBoxRect(host, box, rect, safeW, safeH) }
      }
      case 'form-field': {
        const address = { pagePath: meta.pagePath, formId: meta.form.id, fieldId: meta.field.id }
        if (host.interaction?.form(address)?.pending !== undefined || meta.field.disabled === true) break
        const paint = host.buildFormFieldPaint(meta, box.rect.width)
        const hit = hitFormFieldAt(paint, cx, cy, meta.heading)
        if (hit !== undefined) {
          const hoverRect = hit.kind === 'text-box' || (hit.kind === 'picker-option' && hit.disabled)
            ? undefined
            : projectBoxRect(host, box, hit.rect, safeW, safeH)
          return { kind: 'form-field', meta, hit, hoverRect }
        }
        break
      }
      case 'list': {
        const split = hasSplitDetailSibling(path.slice(0, index), host.registry, layoutViewport)
        const hit = hitListBox(host, meta, box, cx, cy, split, safeW, safeH)
        if (hit !== undefined) return hit
        break
      }
      case 'prompt': {
        const paint = host.promptPaint(meta, box.rect.width)
        const hit = hitPromptAt(paint, cx, cy)
        if (hit !== undefined) {
          const hoverRect = hit.kind === 'input' ? undefined : projectBoxRect(host, box, hit.rect, safeW, safeH)
          return { kind: 'prompt', meta, hit, hoverRect }
        }
        break
      }
      case 'hosted-prompt': {
        const symbolWidth = host.components.visibleWidth(meta.node.symbol ?? '> ')
        return { kind: 'hosted-prompt', meta, col: Math.max(0, cx - symbolWidth), row: Math.max(0, cy) }
      }
      case 'scroll-region': {
        const hit = meta.region.hitAt(cx, cy)
        if (hit !== undefined) {
          if (hit.kind === 'scrollbar') {
            const track = projectBoxRect(host, box, { x: 0, y: 0, width: box.rect.width, height: meta.region.viewportHeight }, safeW, safeH)
            return { kind: 'scroll-region', region: meta.region, hit, track: track ?? { y: 0, height: meta.region.viewportHeight } }
          }
          return { kind: 'scroll-region', region: meta.region, hit, hoverRect: projectBoxRect(host, box, hit.rect, safeW, safeH) }
        }
        break
      }
      case 'scroll-view': {
        const hit = meta.scroll.hitAt(cx, cy, box.rect.width, box.rect.height)
        if (hit !== undefined) {
          const track = projectBoxRect(host, box, { x: 0, y: 0, width: box.rect.width, height: box.rect.height }, safeW, safeH)
          return { kind: 'scroll-view', scroll: meta.scroll, hit, track: track ?? { y: 0, height: box.rect.height } }
        }
        break
      }
      case 'loader-cancel': {
        const textWidth = visibleWidth(`Esc ${(meta.cancelLabel ?? host.translate('Cancel')).toLowerCase()}`)
        const startX = box.rect.width > 2 ? 2 : 0
        const rect: PointerRect = { x: startX, y: 0, width: Math.max(1, Math.min(box.rect.width - startX, textWidth)), height: 1 }
        return { kind: 'loader-cancel', meta, hoverRect: projectBoxRect(host, box, rect, safeW, safeH) }
      }
      case 'framed-surface':
        break
    }
  }
  return undefined
}

function withHover(kind: MayflyPointerHit['kind'], targetKey: string, hoverRect: PointerRect | undefined): MayflyPointerHit {
  return hoverRect === undefined ? { kind, targetKey } : { kind, targetKey, hoverRect }
}

function flowFocusedId(host: PointerSurfaceHost, node: MayflyListNode, pagePath: MayflyPagePath): string | undefined {
  const focusedId = host.interaction?.choice({ pagePath, controlId: node.id })?.focusedId
  if (focusedId !== undefined) return focusedId
  const key = host.patternFocusFor(host.listGroupKey(node.id, pagePath)).key
  return key === '' ? undefined : key
}

/** Classify a surface-local coordinate into `'chrome'`, `'selectable'`, or `'none'` with a semantic `targetKey` and optional `hoverRect`. */
export function hitKindForSurface(host: PointerSurfaceHost, localX: number, localY: number, width: number, height: number): MayflyPointerHit {
  const target = resolveSurfaceTarget(host, localX, localY, width, height)
  if (host.decisionOpen) {
    if (target?.kind === 'hint') return withHover('chrome', `hint:${target.id}`, target.hoverRect)
    return { kind: 'chrome', targetKey: 'decision:locked' }
  }
  if (target === undefined) return { kind: 'none' }
  switch (target.kind) {
    case 'hint': return withHover('chrome', `hint:${target.id}`, target.hoverRect)
    case 'tabs': return withHover('chrome', target.hit.kind === 'tab' ? `tab:${target.meta.node.id}:${target.hit.id}` : `tab-step:${target.meta.node.id}:${String(target.hit.delta)}`, target.hoverRect)
    case 'slider': return withHover('chrome', target.hit.kind === 'level' ? `slider:${target.meta.node.id}:${target.hit.id}` : `slider-step:${target.meta.node.id}:${String(target.hit.delta)}`, target.hoverRect)
    case 'action': return withHover('chrome', `action:${target.meta.node.id}:${target.item.id}`, target.hoverRect)
    case 'field-action': return withHover('chrome', `field-action:${target.meta.form.id}:${target.meta.field.id}:${target.actionId}`, target.hoverRect)
    case 'form-field': {
      const { form, field } = target.meta
      const { hit } = target
      if (hit.kind === 'picker-option') return hit.disabled ? { kind: 'none' } : withHover('chrome', `picker:${form.id}:${field.id}:${hit.optionId}`, target.hoverRect)
      if (hit.kind === 'select-chevron' || hit.kind === 'number-chevron') return withHover('chrome', `chevron:${form.id}:${field.id}:${String(hit.delta)}`, target.hoverRect)
      if (hit.kind === 'suggestion') return withHover('chrome', `suggestion:${form.id}:${field.id}:${String(hit.index)}`, target.hoverRect)
      if (field.kind === 'toggle' || field.kind === 'select' || field.kind === 'multiselect') return withHover('chrome', `field:${form.id}:${field.id}`, target.hoverRect)
      return withHover('selectable', `field:${form.id}:${field.id}`, target.hoverRect)
    }
    case 'flow-list': {
      const { node } = target.meta
      const kind = target.hit.onDisclosure || target.hit.isMoreRow ? 'chrome' : 'selectable'
      return { kind, targetKey: `flow:${node.id}:${target.hit.itemId}` }
    }
    case 'list': {
      const { hit, meta } = target
      if (hit.kind === 'more') return withHover('chrome', `list-more:${meta.node.id}:${hit.direction}`, target.hoverRect)
      if (hit.kind === 'filter') return withHover('chrome', `list-filter:${meta.node.id}`, target.hoverRect)
      if (hit.isInputRow) return withHover('selectable', `list:${meta.node.id}:${hit.itemId}`, target.hoverRect)
      if (hit.onDisclosure) return withHover('chrome', `list-disclosure:${meta.node.id}:${hit.itemId}`, target.hoverRect)
      if (hit.onSegment) return withHover('chrome', `list-segment:${meta.node.id}:${hit.itemId}`, target.hoverRect)
      return withHover('selectable', `list:${meta.node.id}:${hit.itemId}`, target.hoverRect)
    }
    case 'prompt': {
      const { hit, meta } = target
      if (hit.kind === 'token-remove') return withHover('chrome', `prompt-token:${meta.node.id}:${hit.tokenId}`, target.hoverRect)
      if (hit.kind === 'completion') return withHover('chrome', `prompt-completion:${meta.node.id}:${hit.itemId}`, target.hoverRect)
      return { kind: 'selectable', targetKey: `prompt:${meta.node.id}` }
    }
    case 'hosted-prompt': return { kind: 'selectable', targetKey: `editor:${target.meta.node.id}` }
    case 'scroll-region':
      return target.hit.kind === 'scrollbar'
        ? { kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }
        : withHover('chrome', `scroll:${target.hit.kind}`, target.hoverRect)
    case 'scroll-view':
      return { kind: 'chrome', targetKey: 'scroll:scrollbar', draggable: true }
    case 'loader-cancel': return withHover('chrome', `loader-cancel:${target.meta.cancelActionId}`, target.hoverRect)
  }
}

/** Dispatch a resolved hint intent cleanly, normalizing multi-key hint bindings for single clicks. */
function runHintIntent(host: PointerSurfaceHost, intent: GrammarIntent): boolean {
  if (intent.kind === 'branch') return host.applyGrammarIntent({ kind: 'branch' })
  if (intent.kind === 'search-type') return host.applyGrammarIntent({ kind: 'search-start' })
  return host.applyGrammarIntent(intent)
}

/** Dispatch a stationary click or double-click at surface-local coordinates. */
export function handlePointerForSurface(host: PointerSurfaceHost, event: MayflyPointerEvent, width: number, height: number): boolean {
  if (event.button !== 'left') return false
  const target = resolveSurfaceTarget(host, event.localX, event.localY, width, height)

  if (host.decisionOpen) {
    if (event.isWindowActivation) return true
    if (target?.kind === 'hint') {
      runHintIntent(host, target.intent)
      host.markDirty()
    }
    return true
  }

  if (target === undefined) return false

  // Window activation guard: never trigger destructive/committing actions, approvals, submits, or toggles on focus-in clicks.
  if (event.isWindowActivation) {
    if (target.kind === 'hosted-prompt') {
      host.focusEditor()
      const editor = host.editor as (MayflyEditor & { placeCursorAtPoint?(col: number, row: number): boolean }) | undefined
      editor?.placeCursorAtPoint?.(target.col, target.row)
      host.markDirty()
      return true
    }
    if (target.kind === 'prompt' && target.hit.kind === 'input') {
      host.focusControlByKey(target.meta.key)
      const editor = host.promptEditor(target.meta.key, target.meta.node, target.meta.pagePath)
      const draft = host.interaction?.prompt({ pagePath: target.meta.pagePath, controlId: target.meta.node.id })
      if (draft !== undefined) editor.sync(draft.text)
      editor.placeCursorAtPoint(target.hit.col, target.hit.row)
      host.markDirty()
      return true
    }
    return true
  }

  switch (target.kind) {
    case 'hint': {
      runHintIntent(host, target.intent)
      host.markDirty()
      return true
    }
    case 'tabs': {
      host.commitActiveEditing()
      const changed = target.hit.kind === 'tab'
        ? host.activateTab(target.meta.node, target.meta.pagePath, target.hit.id)
        : host.stepTab(target.meta.node, target.meta.pagePath, target.hit.delta)
      if (changed) host.markDirty()
      return changed
    }
    case 'slider': {
      host.commitActiveEditing()
      host.focusControlByKey(target.meta.key)
      const address = { pagePath: target.meta.pagePath, controlId: target.meta.node.id }
      const model = host.interaction
      if (target.hit.kind === 'step') {
        model?.updateSlider(address, { kind: 'step', delta: target.hit.delta })
      } else {
        const current = model?.slider(address)
        const activeId = current === undefined ? undefined : sliderActive(current)
        if (target.hit.id !== activeId) model?.updateSlider(address, { kind: 'set', id: target.hit.id })
        if (event.kind === 'double-click' || target.hit.id === activeId) model?.updateSlider(address, { kind: 'accept' })
      }
      host.markDirty()
      return true
    }
    case 'action': {
      host.commitActiveEditing()
      if (host.interaction !== undefined) host.interaction.invoke(target.item.id, target.meta.pagePath)
      else host.emit({ kind: 'activate', pagePath: target.meta.pagePath, controlId: target.item.id, actionId: target.item.id })
      host.markDirty()
      return true
    }
    case 'field-action': {
      host.commitActiveEditing()
      const resolved = host.resolveFieldConflict(target.meta.form.id, target.meta.field.id, target.actionId, target.meta.pagePath)
      if (resolved) host.markDirty()
      return resolved
    }
    case 'form-field': {
      return handleFormFieldClick(host, target.meta, target.hit)
    }
    case 'flow-list': {
      host.commitActiveEditing()
      const { node, pagePath } = target.meta
      const address = { pagePath, controlId: node.id }
      const itemId = target.hit.itemId
      const wasFocused = host.focused && flowFocusedId(host, node, pagePath) === itemId
      host.interaction?.updateChoice(address, { kind: 'focus', id: itemId })
      host.focusRow(node, itemId, pagePath)
      const shouldActivate = target.hit.onDisclosure
        || target.hit.isMoreRow
        || (target.hit.isHeadRow && target.hit.isCollapsed)
        || wasFocused
        || event.kind === 'double-click'
      if (shouldActivate) {
        const choice = host.interaction?.choice(address)
        const index = admittedListIndex(node.items, itemId)
        const nativeExpandable = index >= 0 && choice !== undefined && choiceRow(choice, index).expandable
        if (nativeExpandable) host.interaction!.updateChoice(address, { kind: 'expand', id: itemId })
        else host.emit({ kind: 'selection-accept', pagePath, controlId: node.id, selectedIds: [itemId] })
      }
      host.markDirty()
      return true
    }
    case 'list': {
      return handleListClick(host, target.meta, target.hit, target.hasSplitDetail, event)
    }
    case 'prompt': {
      host.commitActiveEditing()
      host.focusControlByKey(target.meta.key)
      const address = { pagePath: target.meta.pagePath, controlId: target.meta.node.id }
      if (target.hit.kind === 'token-remove') {
        host.interaction?.updatePrompt(address, { kind: 'token-remove', tokenId: target.hit.tokenId })
      } else if (target.hit.kind === 'completion') {
        host.interaction?.updatePrompt(address, { kind: 'complete-accept', itemId: target.hit.itemId })
      } else {
        const editor = host.promptEditor(target.meta.key, target.meta.node, target.meta.pagePath)
        const draft = host.interaction?.prompt(address)
        if (draft !== undefined) editor.sync(draft.text)
        editor.placeCursorAtPoint(target.hit.col, target.hit.row)
      }
      host.markDirty()
      return true
    }
    case 'hosted-prompt': {
      host.focusEditor()
      const editor = host.editor as (MayflyEditor & { placeCursorAtPoint?(col: number, row: number, options?: { readonly activate?: boolean }): boolean }) | undefined
      editor?.placeCursorAtPoint?.(target.col, target.row, event.kind === 'double-click' ? { activate: true } : undefined)
      host.markDirty()
      return true
    }
    case 'scroll-region': {
      let moved = false
      if (target.hit.kind === 'pill') moved = target.region.jumpToTail()
      else if (target.hit.kind === 'more') moved = target.region.scrollBy(Math.max(1, target.region.viewportHeight - 1))
      else moved = target.region.jumpToRatio(target.hit.ratio)
      if (moved) host.markDirty()
      return true
    }
    case 'scroll-view': {
      if (target.hit.kind === 'scrollbar' && target.scroll.jumpToRatio(target.hit.ratio)) host.markDirty()
      return true
    }
    case 'loader-cancel': {
      host.emit({ kind: 'activate', pagePath: target.meta.pagePath, controlId: target.meta.cancelActionId, actionId: target.meta.cancelActionId })
      host.markDirty()
      return true
    }
  }
}

function handleFormFieldClick(
  host: PointerSurfaceHost,
  meta: Extract<PointerComponentMeta, { readonly kind: 'form-field' }>,
  hit: FormFieldHit,
): boolean {
  const { form, field, key, pagePath } = meta
  const address = { pagePath, formId: form.id, fieldId: field.id }
  if (host.interaction?.form(address)?.pending !== undefined || field.disabled === true) return false
  // Commit any in-progress edit or picker on another field before focusing this one.
  host.commitActiveEditing(key)
  const wasEditingThis = host.editingKey === key
  if (host.activeKey !== key) host.focusControlByKey(key)

  if (field.kind === 'toggle') {
    host.setFieldValue(key, !host.fieldValue(key))
    host.markDirty()
    return true
  }
  if (field.kind === 'select' || field.kind === 'multiselect') {
    if (hit.kind === 'select-chevron') {
      host.selectCycle(key, hit.delta)
      host.markDirty()
      return true
    }
    if (hit.kind === 'picker-option') {
      if (hit.disabled) return true
      host.interaction?.updateForm(address, { kind: 'picker', fieldId: field.id, intent: { kind: 'focus', id: hit.optionId } })
      if (field.kind === 'select') {
        host.interaction?.updateForm(address, { kind: 'picker', fieldId: field.id, intent: { kind: 'select', ids: [hit.optionId] } })
        host.finishSelectEditing(key, false)
      } else {
        host.interaction?.updateForm(address, { kind: 'picker', fieldId: field.id, intent: { kind: 'toggle', id: hit.optionId } })
      }
      host.markDirty()
      return true
    }
    if (wasEditingThis) host.finishSelectEditing(key, false)
    else host.beginSelectEditing(key)
    host.markDirty()
    return true
  }

  // Text / textarea / secret / number
  if (hit.kind === 'number-chevron' && field.kind === 'number') {
    const next = stepNumber(field, String(host.fieldValue(key)), hit.delta)
    if (next !== undefined) host.setFieldValue(key, next)
    host.markDirty()
    return true
  }
  if (hit.kind === 'suggestion') {
    const editor = host.textEditorFor(key)
    editor?.setText(hit.value)
    host.setFieldValue(key, hit.value)
    host.markDirty()
    return true
  }
  host.setEditing(key)
  const editor = host.textEditorFor(key) as (MayflyEditor & { placeCursorAtPoint?(col: number, row: number): boolean }) | undefined
  if (editor !== undefined) {
    editor.focused = host.focused
    if (hit.kind === 'text-box') editor.placeCursorAtPoint?.(hit.col, hit.row)
  }
  host.markDirty()
  return true
}

function handleListClick(
  host: PointerSurfaceHost,
  meta: Extract<PointerComponentMeta, { readonly kind: 'list' }>,
  hit: ListHit,
  hasSplitDetail: boolean,
  event: MayflyPointerEvent,
): boolean {
  host.commitActiveEditing()
  const { node, pagePath } = meta
  const address = { pagePath, controlId: node.id }
  const choice = host.interaction?.choice(address)

  if (hit.kind === 'filter') {
    host.interaction!.updateChoice(address, { kind: 'query', query: choice!.query })
    host.markDirty()
    return true
  }
  if (hit.kind === 'more') {
    const pageSize = Math.max(1, Math.min(10, host.viewport.rows - 1))
    const moved = host.pageList(node, hit.direction, pageSize)
    if (moved) host.markDirty()
    return true
  }

  const index = admittedListIndex(node.items, hit.itemId)
  const item = index < 0 ? undefined : admittedListItem(node.items, index)
  if (item === undefined) return false

  const rowKey = JSON.stringify([pagePath, 'list', node.id, item.id])
  const wasFocused = host.focused && host.activeKey === rowKey && (choice === undefined || choice.focusedId === item.id)

  if (hit.onDisclosure) {
    host.interaction?.updateChoice(address, { kind: 'focus', id: item.id })
    host.focusRow(node, item.id, pagePath)
    host.interaction?.updateChoice(address, { kind: 'expand', id: item.id })
    host.markDirty()
    return true
  }
  if (hit.onSegment) {
    host.interaction?.updateChoice(address, { kind: 'focus', id: item.id })
    host.focusRow(node, item.id, pagePath)
    host.interaction?.updateChoice(address, { kind: 'segment', id: item.id, direction: hit.segmentDelta ?? 1 })
    host.markDirty()
    return true
  }
  if (hit.isInputRow) {
    host.interaction?.updateChoice(address, { kind: 'focus', id: item.id })
    host.focusRow(node, item.id, pagePath)
    host.syncRowInput(node, item)
    host.markDirty()
    return true
  }

  // Focus the clicked row first so choice & renderer state agree.
  host.interaction?.updateChoice(address, { kind: 'focus', id: item.id })
  host.focusRow(node, item.id, pagePath)

  const selected = choice?.selectedIds ?? listSelectedIds(node)
  if (node.role === 'choose') {
    if (node.mode === 'multiple') {
      const next = selected.includes(item.id) ? selected.filter(id => id !== item.id) : [...selected, item.id]
      host.emit({ kind: 'selection-toggle', pagePath, controlId: node.id, selectedIds: next })
    } else {
      host.emit({ kind: 'selection-accept', pagePath, controlId: node.id, selectedIds: [item.id] })
    }
    host.markDirty()
    return true
  }

  // Browse list: single-click accepts only for flat non-expandable `acceptVerb === 'choose'` pickers without a split detail sibling.
  const expandable = choice === undefined ? item.body !== undefined && item.bodyAlways !== true : choiceRow(choice, index).expandable
  const enterToggles = expandable && (item.body !== undefined || (node.mode === 'multiple' && node.tree === true))
  const singleClickAccepts = !hasSplitDetail && node.tree !== true && !expandable && node.acceptVerb === 'choose'
  if (singleClickAccepts) {
    host.emit({ kind: 'selection-accept', pagePath, controlId: node.id, selectedIds: [item.id] })
  } else if (event.kind === 'double-click' || wasFocused) {
    if (enterToggles) host.interaction?.updateChoice(address, { kind: 'expand', id: item.id })
    else if (node.acceptVerb !== 'none') host.emit({ kind: 'selection-accept', pagePath, controlId: node.id, selectedIds: [item.id] })
  }
  host.markDirty()
  return true
}

/** Start a scrollbar drag gesture when pressing an overflowing `ScrollRegion` or `BarredScrollView` scrollbar column. */
export function beginDragForSurface(
  host: PointerSurfaceHost,
  localX: number,
  localY: number,
  width: number,
  height: number,
): ((nextLocalX: number, nextLocalY: number) => boolean) | undefined {
  if (host.decisionOpen) return undefined
  const target = resolveSurfaceTarget(host, localX, localY, width, height)
  if (target === undefined || (target.kind !== 'scroll-region' && target.kind !== 'scroll-view') || target.hit.kind !== 'scrollbar') {
    return undefined
  }
  const track = target.track!
  const scrollTarget = target.kind === 'scroll-region' ? target.region : target.scroll
  const scrub = (nextLocalY: number): boolean => {
    const ratio = track.height <= 1 ? 0 : Math.max(0, Math.min(1, (Math.floor(nextLocalY) - track.y) / (track.height - 1)))
    const revealed = scrollTarget.revealScrollbar()
    const moved = scrollTarget.jumpToRatio(ratio)
    if (moved || revealed) host.markDirty()
    return moved || revealed
  }
  scrub(localY)
  return (_nextLocalX, nextLocalY) => scrub(nextLocalY)
}

/** Route vertical pointer wheel steps to the innermost scroll region, scroll view, or windowed list under `(localX, localY)`. */
export function handleWheelForSurface(
  host: PointerSurfaceHost,
  direction: 'up' | 'down',
  localX: number,
  localY: number,
  width: number,
  height: number,
): boolean {
  const delta = direction === 'up' ? -POINTER_WHEEL_STEP : POINTER_WHEEL_STEP
  const expanded = host.expandedScroll
  if (expanded !== undefined) {
    if (!Number.isFinite(localX) || !Number.isFinite(localY)) return false
    const before = expanded.scroll.scrollTop
    expanded.scroll.scrollBy(delta)
    if (expanded.scroll.scrollTop !== before) host.markDirty()
    return expanded.scroll.scrollTop !== before
  }

  const resolved = resolvePointerPath(host, localX, localY, width, height)
  if (resolved === undefined) return false
  const { path } = resolved

  for (let index = path.length - 1; index >= 0; index -= 1) {
    const box = path[index]!
    const meta = host.registry.metaOf(box.component)
    if (meta?.kind === 'scroll-region') {
      if (meta.region.scrollBy(delta)) {
        host.markDirty()
        return true
      }
      continue
    }
    if (meta?.kind === 'scroll-view') {
      const before = meta.scroll.scrollTop
      meta.scroll.scrollBy(delta)
      if (meta.scroll.scrollTop !== before) {
        host.markDirty()
        return true
      }
      continue
    }
    if (meta?.kind === 'list' && !host.flow && !host.decisionOpen && host.interaction !== undefined) {
      if (host.wheelList(meta.node, direction, POINTER_WHEEL_STEP)) {
        host.markDirty()
        return true
      }
    }
  }
  return false
}

/**
 * Resolve the innermost `MayflyUiChild.id` and its exact surface-local `PointerRect`
 * under `(localX, localY)` — covering both `AdmissionRow` child spans (`views/<id>`,
 * `notification.toggle`, `notification.key.*`) and regular `RowStack`/`ColumnStack`
 * child boxes (`notification.chip`).
 */
export function hitChildSpanForSurface(
  host: PointerSurfaceHost,
  localX: number,
  localY: number,
  width: number,
  height: number,
): ChildSpanHit | undefined {
  const resolved = resolvePointerPath(host, localX, localY, width, height)
  if (resolved === undefined) return undefined
  const { safeW, safeH, col, treeY, path } = resolved

  for (let index = path.length - 1; index >= 0; index -= 1) {
    const box = path[index]!
    if (box.component instanceof AdmissionRow && (treeY - box.rect.y) + box.lineOffset === 0) {
      const span = box.component.hitSpanAt(col - box.rect.x)
      if (span !== undefined) {
        const localRect: PointerRect = { x: span.startCol, y: 0, width: Math.max(1, span.endCol - span.startCol), height: 1 }
        const rect = projectBoxRect(host, box, localRect, safeW, safeH)
        if (rect !== undefined) return { id: span.id, rect }
      }
    }
    const id = host.registry.childIdOf(box.component)
    if (id !== undefined) {
      const rect = projectBoxRect(host, box, { x: 0, y: 0, width: box.rect.width, height: box.rect.height }, safeW, safeH)
      if (rect !== undefined) return { id, rect }
    }
  }
  return undefined
}
