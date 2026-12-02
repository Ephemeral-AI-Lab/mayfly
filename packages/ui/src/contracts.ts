/** Renderer-independent contracts shared by official and third-party Cordis plugins.
 * @module @ephemeral-ai/mayfly-ui/contracts
 */

import type {} from '@deepseek-ai/cordis'
import type { MayflyFieldValue, MayflyFormAddress, MayflyPagePath, MayflyPageSegment, MayflySelectionAddress, MayflySnapshotChange, MayflySnapshotUpdate, MayflySourceStamp, MayflyUiEventContext, MayflyUiEventEndpoint, MayflyUiEventHandlers, MayflyUiScope } from './interaction.ts'
export type * from './interaction.ts'

/**
 * The translator a Mayfly component takes: a message key (the English string) and the values interpolated into its
 * `{name}` placeholders. Type only; the host binds the real function. `memo: true` hits only when the owner passes
 * the same function again, so hoist it per locale revision.
 */
export type MayflyTranslate = (key: string, values?: Readonly<Record<string, string | number>>) => string

interface MayflyRegistration {
  readonly disposed: boolean
  dispose(): void
}

interface MayflyNodeRegistration<Node> extends MayflyRegistration {
  readonly revision: number
  set(node: Node | null, update?: MayflySnapshotUpdate): void
}

/** Service-owned asynchronous snapshot source; the node remains pure data. */
interface MayflySnapshotRequest { readonly cursor?: string, readonly signal: AbortSignal }
interface MayflySnapshotPage<Node> { readonly node: Node, readonly nextCursor?: string, readonly total?: number }
export type MayflySnapshotProvider<Node> = (request: MayflySnapshotRequest) => MayflySnapshotPage<Node> | Promise<MayflySnapshotPage<Node>>

export type MayflyTone = 'default' | 'muted' | 'primary' | 'accent' | 'user' | 'success' | 'warning' | 'danger'
export type MayflyTextStyle = 'strong' | 'italic' | 'strike' | 'inverse'
/** The glyph animations of a loader and of a loader span. */
export type MayflyLoaderVariant = 'bloom' | 'fill' | 'gap' | 'breath' | 'pulse'
export interface MayflyInlineSpan {
  readonly text: string
  readonly tone?: MayflyTone
  readonly styles?: readonly MayflyTextStyle[]
  /** One motion channel, in rich text only: the letters shimmer, or the span is one animated loader cell (its `text` is `''`). */
  readonly motion?: 'shimmer' | 'loader'
  /** The animation of a `loader` span; `gap` by default. */
  readonly variant?: MayflyLoaderVariant
  /**
   * A one-row line wider than its row takes from its elastic spans before it clips its end, so what follows them survives:
   * the widest shortens behind an ellipsis (`true` or `'end'` clips the end, `'middle'` elides the middle, `'start'` elides
   * the start), and once it would keep fewer than 3 cells all of them go. Wrapping rows ignore it.
   */
  readonly elastic?: boolean | 'end' | 'middle' | 'start'
}
export interface MayflyField { readonly label: string, readonly value: readonly MayflyInlineSpan[] }

/**
 * How text wider than its row behaves: wrap onto more rows, stay one row ellipsized at the end, or stay one row with
 * the middle or the start elided so the distinguishing end shows (paths, titles). Rich text takes `wrap` and `truncate`.
 */
type MayflyTextOverflow = 'wrap' | 'truncate' | 'middle' | 'start'
/**
 * One append unit of a chunked content field. Producers keep their chunk objects and publish the same identities as the
 * field grows, so admission validates each piece once and the renderer reuses its line index; a chunk whose text ends
 * mid-line still joins the next chunk on one row.
 */
export interface MayflyContentChunk { readonly text: string }
/**
 * A large content field: one string, or an append-only list of chunks joined in order. Chunks are the form a stream
 * takes — job output, logs — where each publish appends pieces instead of resending the whole field.
 */
export type MayflyContentField = string | readonly MayflyContentChunk[]
export interface MayflyTextNode { readonly kind: 'text', readonly content: MayflyContentField, readonly tone?: MayflyTone, readonly overflow?: MayflyTextOverflow, readonly styles?: readonly MayflyTextStyle[] }
export interface MayflyMarkdownNode { readonly kind: 'markdown', readonly source: MayflyContentField }
export interface MayflyFieldsNode { readonly kind: 'fields', readonly rows: readonly MayflyField[] }
export interface MayflyCodeNode {
  readonly kind: 'code'
  readonly code: MayflyContentField
  readonly language?: string
  readonly numbered?: boolean
  /** The number of the first line (default 1), for code that is a window of a longer text. */
  readonly start?: number
  /** Whether a muted row names the language above the code (default true); the language still picks the highlighting. */
  readonly label?: boolean
}
export interface MayflyDiffNode {
  readonly kind: 'diff'
  readonly before: string
  readonly after: string
  /** The number of the first line after the change, and before it unless `beforeStart` says otherwise (default 1). */
  readonly start?: number
  /** The number of the first line before the change (default `start`). */
  readonly beforeStart?: number
  /** A line-number gutter: a removed line shows its number before the change, any other its number after it (default true). */
  readonly numbered?: boolean
  /** The least width of the number column, so several diffs shown together share one gutter (default 1). */
  readonly numberWidth?: number
  /** Draw an `@@` header even for one hunk (default: only when there is more than one). */
  readonly hunkHeader?: boolean
  /** Context lines around each change, 0 to 3 (default 1). */
  readonly context?: number
  /** At most this many rows, then `… +N rows · Ctrl+O`. */
  readonly maxRows?: number
  /** The row that ends a diff cut at `maxRows`, in place of `… +N rows · Ctrl+O` (the caller's own count and wording). */
  readonly tail?: string
  /** Syntax highlighting of the code of every row, by language name. */
  readonly language?: string
}
export interface MayflyRichTextNode { readonly kind: 'rich-text', readonly spans: readonly MayflyInlineSpan[], readonly overflow?: Extract<MayflyTextOverflow, 'wrap' | 'truncate'> }
export interface MayflyDiagramNode { readonly kind: 'diagram', readonly diagram: 'mermaid', readonly source: MayflyContentField }
export type MayflySectionContentNode = MayflyTextNode | MayflyFieldsNode | MayflyCodeNode | MayflyDiffNode | MayflySectionsNode
export interface MayflySection { readonly title?: string, readonly body: MayflySectionContentNode, readonly collapsed?: boolean }
export interface MayflySectionsNode { readonly kind: 'sections', readonly sections: readonly MayflySection[] }

export interface MayflyViewportCondition { readonly minWidth?: number, readonly maxWidth?: number, readonly minHeight?: number, readonly maxHeight?: number }
export interface MayflyUiChild {
  readonly node: MayflyUiNode
  readonly id?: string
  readonly tab?: MayflyPageSegment
  readonly basis?: number | 'auto'
  readonly grow?: number
  readonly shrink?: number
  readonly minSize?: number
  readonly maxSize?: number
  readonly when?: MayflyViewportCondition
  /** Admission order in a row: children that carry one are admitted while they fit, lower first. */
  readonly priority?: number
  /** Where an admitted child sits in its row (default `left`). */
  readonly band?: 'left' | 'center' | 'right'
  /** `underline`: a heavy line under the child's words, on a second row of the admission row (the entered item of a status row). */
  readonly mark?: 'underline'
  /** What a child that does not fit does: `truncate` takes the room that is left (at least 8 cells) and fills the row, `hide` drops out while later children may still fit; without one it and every later child drop. */
  readonly overflow?: 'truncate' | 'hide'
}
export interface MayflyStackNode {
  readonly kind: 'stack'
  readonly direction: 'row' | 'column'
  readonly gap?: 0 | 1 | 2 | 3
  /** Draw a vertical column rule in the gaps between children (a browser or rail). */
  readonly rule?: 'column'
  readonly align?: 'stretch' | 'start' | 'center' | 'end'
  readonly children: readonly MayflyUiChild[]
}
export interface MayflySurfaceNode {
  readonly kind: 'surface'
  readonly title?: string
  readonly subtitle?: string
  readonly badges?: readonly MayflyInlineSpan[]
  readonly chrome?: 'none' | 'lane' | 'surface' | 'overlay'
  /** A lane that takes the whole editor slot and hides the status row (a panel, not a decision card). */
  readonly coverStatus?: boolean
  readonly padding?: 0 | 1 | 2
  readonly child: MayflyUiNode
  readonly footer?: MayflyUiNode
  /** `right` puts the title in the top-right corner (a long one is elided at its start unless `titleCut` says otherwise); badges take the left. */
  readonly titleAlign?: 'left' | 'right'
  /** Which end of a title too long for the rule is cut: `start` keeps its end (a path), `end` keeps its start (a name). A right-aligned title defaults to `start`, a left-aligned one to `end`. */
  readonly titleCut?: 'start' | 'end'
  /** The border tone; the chrome's own (focus color for an overlay, quiet for a surface) otherwise. */
  readonly border?: MayflyTone
  /** What `Esc` does, as the hint row names it; `reject` dismisses as a rejection. */
  readonly escapeLabel?: 'close' | 'back' | 'cancel' | 'reject' | 'leave' | 'no'
  /** `none` draws no key-hint row, `completions` draws one only while the editor's completion list is open. */
  readonly hint?: 'auto' | 'none' | 'completions'
}
export interface MayflyScrollNode {
  readonly kind: 'scroll'
  readonly id?: string
  readonly child: MayflyUiNode
  readonly follow?: 'none' | 'start' | 'end'
  readonly scrollbar?: boolean
  /** A viewport of exactly this many rows (default 6 once any of `height`, `expandedHeight`, `fit`, `pill` is set). */
  readonly height?: number
  /** The viewport's rows while the scroll is expanded with `Ctrl+E` (default 14). */
  readonly expandedHeight?: number
  /** Shrink the viewport to short content, and draw the scrollbar only when the content overflows. */
  readonly fit?: boolean
  /** `↓ N new · End` over the last row while the view is scrolled away from a followed tail. */
  readonly pill?: boolean
  /** `false`: `Ctrl+E` does not expand the viewport and the key row does not name it (a fixed-length panel). */
  readonly expandable?: boolean
  /** While rows remain below the viewport its last row says how many (`↓ 6 more`); the count follows the scroll and the row is content again at the end. */
  readonly more?: boolean
}
export interface MayflyTabItem {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  /** A muted count after the label (a rail draws it right-aligned); a string reads as given, e.g. `2/6`. */
  readonly count?: number | string
  readonly backId?: string
  /** A wizard's last page, the one that lists the answers: it is not counted in the strip's `n/m` progress. */
  readonly review?: boolean
  /** Draws a warning `!` in place of the count. */
  readonly attention?: boolean
  /** A vertical rail's heading: consecutive items with the same group sit under one muted, upper-cased heading. */
  readonly group?: string
  /** Which end of a long rail label survives: `end` (default) keeps the start, `start` keeps the distinguishing end. */
  readonly clip?: 'end' | 'start'
}
export interface MayflyTabsNode {
  readonly kind: 'tabs'
  readonly id: string
  readonly activeId: string
  readonly items: readonly MayflyTabItem[]
  readonly mode?: 'tabs' | 'wizard'
  /** `vertical` draws a rail (below 60 columns it becomes the horizontal strip); `horizontal` is the default. */
  readonly orientation?: 'horizontal' | 'vertical'
  /** The word the hint row uses for `Alt+←/→`, and for the arrows while the strip has focus (default `tabs`). */
  readonly hintLabel?: string
}
export interface MayflyListSegmentOption { readonly id: string, readonly label: string, readonly disabled?: boolean, readonly disabledReason?: string }
/** A horizontal option strip bound to one list row; left/right steps it while the row is focused and `selection-accept` reports it as `segmentId`. */
export interface MayflyListSegment {
  readonly label?: string
  readonly options: readonly MayflyListSegmentOption[]
  readonly selectedId?: string
  /** The option the row uses while it is unpinned: drawn `(default)`, and stepping onto it (or `Delete`) unpins the row. */
  readonly inheritedId?: string
}
/** Content a list row may open under itself. It is never a control, so a body never takes focus or holds a key. */
export type MayflyListBodyNode = MayflyContentNode | MayflyImageNode | MayflyProgressNode | MayflySpacerNode | MayflyDividerNode | MayflyListBodyStackNode
interface MayflyListBodyChild extends Omit<MayflyUiChild, 'node' | 'tab'> { readonly node: MayflyListBodyNode }
export interface MayflyListBodyStackNode extends Omit<MayflyStackNode, 'children'> { readonly children: readonly MayflyListBodyChild[] }
/**
 * One column of a list row. The cells of a list's rows line up: column `n` is as wide as the widest cell `n` of any row
 * (capped by `max`), the rows' own spans lead each row, and the columns follow left to right, two columns apart.
 */
export interface MayflyListCell {
  readonly spans: readonly MayflyInlineSpan[]
  /** Where the text sits in the column; `right` suits a number. */
  readonly align?: 'left' | 'right'
  /** The room the column keeps when its cells are empty or short, so a figure that comes and goes (a live counter) does not move the columns after it. */
  readonly min?: number
  /** The widest the column grows, in columns; a longer cell is cut with an ellipsis. Such a column also gives room first when the row is narrow. */
  readonly max?: number
  /** A narrow row gives up whole columns, the highest `shed` first; a column without one stays. */
  readonly shed?: number
}

export interface MayflyListItem {
  readonly id: string
  /** Plain text: what a filter and the accessible name read. `labelSpans` paints it instead when present. */
  readonly label: string
  readonly labelSpans?: readonly MayflyInlineSpan[]
  /** Columns after the label that line up across the list's rows. */
  readonly cells?: readonly MayflyListCell[]
  /** Spans aligned to the right edge of the row; they carry their own spacing. */
  readonly right?: readonly MayflyInlineSpan[]
  /** The right spans while this row holds the cursor. */
  readonly rightFocus?: readonly MayflyInlineSpan[]
  /** Lines of text (`│ ╰` guide) or content that opens under the row; a body makes the row expandable. */
  readonly body?: string | MayflyListBodyNode
  /** The body is always open and the row is not a disclosure. */
  readonly bodyAlways?: boolean
  /**
   * With `bodyAlways` and a node body: the row has no head line of its own. These spans lead the body's first row (after
   * the cursor gutter) and the body is laid out in the columns that remain, so its other rows start under it.
   */
  readonly bodyLead?: readonly MayflyInlineSpan[]
  /** The row starts open. */
  readonly expanded?: boolean
  /** Wrap the row's text onto more rows instead of truncating it. */
  readonly wrap?: boolean
  /** With `wrap`, the most lines shown before `▸ N more lines · Enter`. */
  readonly wrapMax?: number
  /** With `wrap`, the columns the continuation lines start beyond the row's prefix: the width of a glyph that leads the text, so they align under it. */
  readonly hang?: number
  readonly meter?: { readonly value: number, readonly max: number, readonly width?: number, readonly tone?: MayflyTone }
  /** Columns of indent before the row's own glyphs. */
  readonly indent?: number
  /** A non-selectable muted rule row; the text is right-aligned. */
  readonly rule?: string
  /** A non-selectable blank row. */
  readonly gap?: boolean
  readonly detail?: string
  readonly detailSpans?: readonly MayflyInlineSpan[]
  readonly badge?: string
  /** The live row of a picker: its label turns the theme color (`primary`) and a `✓` follows it (replaces a `[current]` badge). */
  readonly current?: boolean
  readonly group?: string
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly parentId?: string
  /**
   * The id of the item whose block this row belongs to. A list with `marker: 'band'` draws the band behind the cursor
   * item and every row under it, so a block that spans rows (a head and its body) is marked whole.
   */
  readonly under?: string
  readonly searchText?: string
  readonly segment?: MayflyListSegment
  /** Actions (by id) that cannot run while this row is the selection they target, with the reason shown in place of the action. */
  readonly unavailableActions?: Readonly<Record<string, string>>
  /** Shared decision shown before accepting this single row. */
  readonly confirm?: string | MayflyConfirmation
  /**
   * The row is a text field typed in place (an `Other` answer): while the cursor is on it, the keys that edit text edit
   * it instead of choosing or filtering, and the row counts as selected while the text is not empty. The text lives in the
   * surface model and is reported in the submission's `selections[].inputs`, keyed by item id.
   */
  readonly input?: { readonly placeholder?: string }
}
/** What a list marks in its rows: a regular expression, matched against each painted line (a match a wrap cut in two is not found). */
export interface MayflyListHighlight {
  /** A JavaScript regular expression source; one that does not compile marks nothing. At most 256 characters. */
  readonly pattern: string
  /** Match case (default: any case). */
  readonly caseSensitive?: boolean
  /**
   * Which match inside the cursor row's block (the row and the rows under it, in order, counted from 0) is the current one: it
   * is drawn stronger and the window centers on it, so a match deep in a tall block is in view.
   */
  readonly current?: number
}
export interface MayflyListNode {
  readonly kind: 'list'
  readonly id: string
  readonly role: 'browse' | 'choose'
  readonly mode?: 'single' | 'multiple'
  /** The selected item ids; absent means none selected (`[]`). */
  readonly selectedIds?: readonly string[]
  readonly items: readonly MayflyListItem[]
  readonly filter?: string
  readonly filterable?: boolean
  /** `'type'` (default): printable keys start a search. `'slash'`: only `/` does, so bare letters stay free for accelerators. */
  readonly filterMode?: 'type' | 'slash'
  readonly tree?: boolean
  readonly numbered?: boolean | 'focus'
  readonly minSelected?: number
  readonly maxSelected?: number
  readonly acceptActionId?: string
  readonly empty?: MayflyUiNode
  /**
   * `'selection'` keeps a muted arrow on the cursor row after focus leaves the list (a list whose detail follows it).
   * `'band'` draws no arrow: the cursor row, and its body, take the palette's selected background across the row while the list has focus.
   */
  readonly marker?: 'cursor' | 'selection' | 'band'
  /** Draw `●` `○` on a multiple choose list; single choose lists never draw the check column. */
  readonly marks?: boolean
  /** Show at most this many rows, windowed around the cursor, with an `↑ n more · ↓ n more` row. */
  readonly maxRows?: number
  /** Text to find: wherever it matches in a row's painted text it is drawn in reverse video. The rows themselves do not change. */
  readonly highlight?: MayflyListHighlight
  /** A blank row before each group heading but the first, so groups read apart. */
  readonly groupGap?: boolean
  /** The cursor row opens its body or branch while it holds the cursor. */
  readonly expandFocused?: boolean
  /** The word the hint row gives `Enter`; `none` leaves `Enter` unbound and unnamed (a list whose detail already shows beside it). */
  readonly acceptVerb?: 'open' | 'choose' | 'expand' | 'edit' | 'restore' | 'none'
  /** The list takes focus first when its surface opens. */
  readonly autofocus?: boolean
  /** Moves the cursor to `id` (and opens its parents) whenever `rev` changes. */
  readonly focusItem?: { readonly id: string, readonly rev: number }
  /** The word the hint row gives the list's `↑/↓`. */
  readonly hintLabel?: string
}
interface MayflyFormFieldBase {
  readonly id: string
  readonly label: string
  readonly error?: string
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly required?: boolean
  readonly origin?: 'inherited' | 'explicit'
  readonly resetValue?: MayflyFieldValue
  /** One muted line under the field while it holds focus; the first thing a narrow form drops. */
  readonly help?: string
  /** Fields that share a `group` sit under one `── Group ──` heading; a new value starts the next heading. */
  readonly group?: string
}
/** The text-entry constraints beyond length: `pattern` is checked when the field commits, and `suggestions` complete on `Tab`. */
interface MayflyTextFieldRules {
  /** A regular expression (at most 256 characters) the committed value must match. */
  readonly pattern?: string
  /** The error shown when `pattern` fails; a localized "Invalid value" otherwise. */
  readonly patternMessage?: string
  /** Completions offered while the field is edited: the first one matching what is typed is marked `⇥`, and `Tab` takes it. */
  readonly suggestions?: readonly string[]
}
export type MayflyFormField = MayflyFormFieldBase & (
  | ({ readonly kind: 'input' | 'textarea' | 'secret', readonly value: string, readonly placeholder?: string, readonly minLength?: number, readonly maxLength?: number } & MayflyTextFieldRules)
  | { readonly kind: 'number', readonly value: number | null, readonly min?: number, readonly max?: number, readonly step?: number, readonly unit?: string }
  | { readonly kind: 'select', readonly value: string | null, readonly options: readonly MayflyListItem[] }
  | { readonly kind: 'multiselect', readonly value: readonly string[], readonly options: readonly MayflyListItem[], readonly minSelected?: number, readonly maxSelected?: number }
  | { readonly kind: 'toggle', readonly value: boolean | null }
)
export interface MayflyFormNode {
  readonly kind: 'form'
  readonly id: string
  readonly fields: readonly MayflyFormField[]
  readonly submitActionId?: string
  /** Button text for `submitActionId`; defaults to a localized "Submit". */
  readonly submitLabel?: string
  readonly cancelActionId?: string
  /** Button text for `cancelActionId`; defaults to a localized "Cancel". */
  readonly cancelLabel?: string
  readonly enterSubmits?: string
  /** With `enterSubmits`, only the last field submits; other fields commit and move on. */
  readonly submitOnLastField?: boolean
  /** The form's first field takes focus first when its surface opens (or when a republish brings the form in). */
  readonly autofocus?: boolean
}
/** Shared Yes/No decision shown before an action runs; No is focused first. */
export interface MayflyConfirmation {
  readonly title: string
  /** Consequences shown under the question. */
  readonly detail?: string
  readonly confirmLabel?: string
  readonly cancelLabel?: string
  readonly tone?: 'danger'
}
/**
 * A meaning shared by every panel (spec §3.5). An action that declares one runs from the `ui.<meaning>` action's
 * binding (`delete` is `x` until a user rebinds `ui.delete`), so one rebind moves the key in every panel at once.
 */
export type MayflyCommonMeaning = 'save' | 'copy' | 'delete' | 'refresh' | 'external' | 'search'
export interface MayflyActionItem {
  readonly id: string
  readonly label: string
  readonly intent?: 'primary' | 'secondary' | 'danger'
  readonly disabled?: boolean
  readonly disabledReason?: string
  readonly busy?: boolean
  readonly confirm?: string | MayflyConfirmation
  readonly submit?: readonly MayflyFormAddress[]
  readonly read?: readonly MayflyFormAddress[]
  readonly selections?: readonly MayflySelectionAddress[]
  readonly defaultFocus?: boolean
  /** Not drawn as a button and not a focus stop; still runs from its `key` accelerator or as a form's `enterSubmits` target. */
  readonly hidden?: boolean
  readonly dismiss?: boolean
  readonly navigate?: MayflyPagePath
  /** Surface accelerator key id, and with `action` that action's default. Semantic navigation keys are reserved; printable keys are rejected on surfaces with a filterable list. Exclusive with `semantic`. */
  readonly key?: string
  /** A common meaning: the item runs from that meaning's current binding. Exclusive with `key` and `action`. */
  readonly semantic?: MayflyCommonMeaning
  /** A named component action, `<owner>.<action>` (`ui.*` is reserved); `key` is its default and a user may rebind it. */
  readonly action?: string
  /** The word the hint row shows after the key; the label otherwise. */
  readonly hintLabel?: string
}
/** `scope` names controls on the same page: the group's keys act, and show their hints, only while one of them has focus. */
export interface MayflyActionsNode { readonly kind: 'actions', readonly id: string, readonly items: readonly MayflyActionItem[], readonly scope?: string | readonly string[] }
export interface MayflyLoaderNode {
  readonly kind: 'loader'
  /** What is loading; without one the loader is a bare glyph. */
  readonly message?: string
  /** The glyph animation (`gap` by default). */
  readonly variant?: MayflyLoaderVariant
  readonly elapsedMs?: number
  readonly cancelActionId?: string
  readonly cancelLabel?: string
}
export interface MayflyEmptyNode { readonly kind: 'empty', readonly title: string, readonly description?: string, readonly actions?: MayflyActionsNode }
export interface MayflyProgressNode {
  readonly kind: 'progress'
  readonly label?: string
  readonly value: number
  readonly max: number
  /** `cells` draws `▰▱`, `rule` the heavy and light rule `━─`; a bar with neither `style` nor `width` fills its row with partial blocks. */
  readonly style?: 'cells' | 'rule'
  /** The bar's cells (10 for `cells`, 24 for `rule`). */
  readonly width?: number
  /** The filled part's tone (`primary` by default). */
  readonly tone?: MayflyTone
  /** `n/N` after the bar (default true). */
  readonly showCount?: boolean
  /** The percentage after the bar. */
  readonly showPercent?: boolean
  /** A renderer-owned one-shot: when `rev` first arrives the bar drains linearly from `from` to `value` over `ms`. */
  readonly transition?: { readonly from: number, readonly ms: number, readonly rev: number }
}
/** One narrower form of a {@link MayflyShedNode}: what takes the node's place once the row sheds down to `rank`. */
export interface MayflyShedForm {
  /** The shed rank (0 to 1000): the lower ranks give way first, across every shed node of the row. */
  readonly rank: number
  /** The narrower form, or `null` to hide the node. */
  readonly node: MayflyStatusNode | null
}
/**
 * A status node that has narrower forms. While its row does not fit, the row gives up the forms in rank order, lowest first
 * and across all of its shed nodes, until it fits: a node falls back to its form of the highest rank reached, and a `null`
 * form hides it. A row that fits shows every node in full.
 */
export interface MayflyShedNode {
  readonly kind: 'shed'
  /** The full form. */
  readonly node: MayflyStatusNode
  readonly narrower: readonly MayflyShedForm[]
}
export interface MayflySpacerNode { readonly kind: 'spacer', readonly size?: 1 | 2 }
export interface MayflyDividerNode {
  readonly kind: 'divider'
  /** A horizontal rule (default) or a column-filling vertical line between two panes. */
  readonly orientation?: 'horizontal' | 'vertical'
  readonly label?: string
  /** `center`: the label sits in the middle of the rule, with a rule on each side (default: at the start). */
  readonly align?: 'start' | 'center'
  /** Columns kept blank after the rule (0 to 8): the right margin of a rule in a gutter, as the left gutter is its left. */
  readonly inset?: number
  /** The rule's tone; the quiet border color without one. */
  readonly tone?: MayflyTone
}
/**
 * An inline image. The wire carries a reference, never bytes: the host tree supplies a loader that resolves
 * `attachmentId`, and `alt` shows until the bytes arrive and on a terminal without an image protocol.
 */
export interface MayflyImageNode {
  readonly kind: 'image'
  readonly attachmentId: string
  /** The text fallback, e.g. `[Image #1 84 KB]`. */
  readonly alt: string
  /** The tallest the image may paint, in terminal rows. */
  readonly maxRows?: number
}

/** A `[label size ×]` attachment shown inside the prompt's input row; the host owns the list and removes one on `token-remove`. */
interface MayflyPromptToken { readonly id: string, readonly label: string, readonly size?: string }
/** One earlier message the prompt can recall (history, newest first). */
export interface MayflyPromptRecall { readonly text: string }
/** One row of the prompt's completion list. */
interface MayflyPromptCompletion {
  readonly id: string
  readonly label: string
  /** Muted text after the label, behind a dash. */
  readonly detail?: string
  /** Muted text aligned to the right edge, such as the command's key. */
  readonly right?: string
}
/**
 * The prompt: the one text control that is not a field. It draws a symbol, tokens, and the buffer in one input row, a
 * placeholder while it is empty, and a completion list under the buffer. Core edits the buffer with the terminal editor
 * (kill ring, undo, paste folding, and input methods are the editor's) and keeps the draft in the surface model, so a
 * republish never loses what was typed. The host answers `completion-accept`, `token-remove`, and `submit` by
 * publishing a new node, and `reset` replaces the draft.
 */
export interface MayflyPromptNode {
  readonly kind: 'prompt'
  readonly id: string
  /** The leading symbol, with its trailing space (default `'> '`). */
  readonly symbol?: string
  readonly symbolTone?: MayflyTone
  /** The draft the control starts with. */
  readonly value?: string
  readonly tokens?: readonly MayflyPromptToken[]
  /** Messages `↑`/`↓` walk on an empty buffer, in order: queued first, then history, newest first. */
  readonly recall?: readonly MayflyPromptRecall[]
  /** The word the right corner uses for a history entry (default `history`). */
  readonly recallLabel?: string
  /** Muted ghost text while the buffer is empty; an array is a ladder, longest first, and the longest that fits shows. */
  readonly placeholder?: string | readonly string[]
  readonly completions?: { readonly items: readonly MayflyPromptCompletion[] }
  /** Replaces the draft with `value` once per `rev`. */
  readonly reset?: { readonly rev: number, readonly value: string }
  /** The word the hint row gives `Enter` (default `send`). */
  readonly submitLabel?: string
  readonly autofocus?: boolean
}

/** One level of a slider. */
export interface MayflySliderLevel {
  readonly id: string
  /** The text drawn under the track. */
  readonly label: string
  readonly disabled?: boolean
  readonly disabledReason?: string
}

/**
 * The slider: a horizontal discrete level selector (a thinking effort). Core draws a rule with a marker over the active
 * level and the level labels under it, steps it with `←`/`→`, `Home`/`End`, and unpins it with `Delete`, and keeps the
 * pinned level in the surface model, so a republish never loses what was chosen. `selectedId` seeds the pinned level;
 * `inheritedId` is the level the control follows while nothing is pinned (a provider default): it carries `(default)`,
 * stepping onto it unpins, and `Delete` returns to it. `Enter` answers `slider-accept` with the pinned level, or `null`
 * while nothing is pinned.
 */
export interface MayflySliderNode {
  readonly kind: 'slider'
  readonly id: string
  readonly levels: readonly MayflySliderLevel[]
  /** The level pinned at the start. */
  readonly selectedId?: string
  /** The level followed while nothing is pinned. */
  readonly inheritedId?: string
  /** The caption over the left end of the track (`Faster`). */
  readonly startCaption?: string
  /** The caption over the right end of the track (`Smarter`). */
  readonly endCaption?: string
  /** The word the hint row gives `←`/`→` (default `adjust`). */
  readonly hintLabel?: string
  readonly autofocus?: boolean
}

/** One answer on a review page: where the answer lives and the step that asked for it. */
export interface MayflyReviewItem {
  /** The wizard step (tab item id) the row jumps back to. */
  readonly id: string
  readonly label: string
  /** The control that holds the answer, read from the surface's drafts: a list's selection (and typed row) or a form field. */
  readonly source:
    | { readonly kind: 'list', readonly pagePath: MayflyPagePath, readonly controlId: string }
    | { readonly kind: 'form', readonly pagePath: MayflyPagePath, readonly formId: string, readonly fieldId: string }
}

/**
 * The review page of a wizard: one numbered row per step with the answer the surface holds for it (`skippedLabel` in
 * warning when there is none), then a `submitLabel` row. Core reads the drafts, so the wire carries no values: `1`-`N`
 * or `Enter` on an answer returns to its step in the `tabs` strip named by `tabsId`, and the submit row runs
 * `submitActionId`, an action declared on the surface. The page behaves as a choose list.
 */
export interface MayflyReviewNode {
  readonly kind: 'review'
  readonly id: string
  /** The wizard strip the rows jump in. */
  readonly tabsId: string
  readonly items: readonly MayflyReviewItem[]
  readonly skippedLabel: string
  readonly submitLabel: string
  readonly submitActionId: string
  readonly autofocus?: boolean
}

export interface MayflyChartPoint { readonly x: number, readonly y: number | null }
export interface MayflyChartSeries { readonly id: string, readonly label?: string, readonly tone?: MayflyTone, readonly points: readonly MayflyChartPoint[] }
export interface MayflyBarChartSeries { readonly id: string, readonly label?: string, readonly tone?: MayflyTone, readonly values: readonly (number | null)[], readonly empty?: boolean }
export interface MayflyChartLevel { readonly value: number | string, readonly label: string, readonly tone?: MayflyTone }
interface MayflyLineChartNode {
  readonly kind: 'chart'
  readonly chart: 'line' | 'point'
  readonly series: readonly MayflyChartSeries[]
  readonly title?: string
  readonly xLabel?: string
  readonly yLabel?: string
  readonly height?: number
  /** The text of the x tick at each integer x (a date for a day index); a tick between two keeps the nearest one's. */
  readonly xLabels?: readonly string[]
  /** `compact` writes the y ticks as `420.8M`, `12k`; the plain number otherwise. */
  readonly yFormat?: 'compact'
  /** `false` leaves out the series legend a chart of two or more series draws under the plot. */
  readonly legend?: boolean
}
interface MayflyBarChartNode {
  readonly kind: 'chart'
  readonly chart: 'bar'
  /** A vertical chart piles (`stacked`) or sets side by side (`grouped`, the default) the series of a category, or stretches each category to a hundred percent (`normalized`); a horizontal chart is always normalized. */
  readonly layout?: 'grouped' | 'stacked' | 'normalized'
  readonly orientation?: 'vertical' | 'horizontal'
  /** The x label of each category; a vertical chart with more categories than columns merges neighbours (their values add). */
  readonly categories: readonly string[]
  readonly series: readonly MayflyBarChartSeries[]
  readonly title?: string
  readonly yLabel?: string
  /** The rows of the plot (default 8). */
  readonly height?: number
  /** `compact` writes the y labels as `420.8M`, `12k`; the plain number otherwise. */
  readonly yFormat?: 'compact'
  /** `false` leaves out the series legend a vertical chart of two or more series draws under the x labels. */
  readonly legend?: boolean
}
interface MayflySparklineChartNode { readonly kind: 'chart', readonly chart: 'sparkline', readonly values: readonly (number | null)[], readonly label?: string, readonly tone?: MayflyTone }
interface MayflyHeatmapChartNode {
  readonly kind: 'chart'
  readonly chart: 'heatmap'
  readonly columns: readonly string[]
  readonly rows: readonly string[]
  readonly values: readonly (readonly (number | string | null)[])[]
  readonly levels: readonly MayflyChartLevel[]
  readonly title?: string
  /** `1` draws one cell per value in `· ░ ▒ ▓ █` with no gap (a year of days); `2` the two-cell default. */
  readonly cell?: 1 | 2
  /** The header's labels, one per column (one-cell mode writes each where its column starts); the column names otherwise. */
  readonly columnLabels?: readonly string[]
  /** Replaces the level legend with one range row, `Less · ░ ▒ ▓ █ More`, over the levels in order. */
  readonly range?: { readonly less: string, readonly more: string }
}
export type MayflyChartNode = MayflyLineChartNode | MayflyBarChartNode | MayflySparklineChartNode | MayflyHeatmapChartNode

export type MayflyContentNode = MayflyTextNode | MayflyMarkdownNode | MayflyFieldsNode | MayflyCodeNode | MayflyDiffNode | MayflySectionsNode | MayflyRichTextNode | MayflyDiagramNode | MayflyChartNode
export type MayflyUiNode = MayflyContentNode | MayflyShedNode | MayflyStackNode | MayflySurfaceNode | MayflyScrollNode | MayflyTabsNode | MayflyListNode | MayflyFormNode | MayflyActionsNode | MayflyLoaderNode | MayflyEmptyNode | MayflyProgressNode | MayflySpacerNode | MayflyDividerNode | MayflyImageNode | MayflyPromptNode | MayflySliderNode | MayflyReviewNode

interface MayflyRegistryUpsert<Entry> { readonly kind: 'upsert', readonly entry: Entry }
interface MayflyRegistryRemove { readonly kind: 'remove', readonly id: string, readonly revision: number }
export type MayflyRegistryDelta<Entry> = MayflyRegistryUpsert<Entry> | MayflyRegistryRemove

type MayflyPanePlacement = 'header' | 'left' | 'right' | 'bottom' | 'views'
export interface MayflyInteractionDefinition { readonly scope?: MayflyUiScope, readonly source?: readonly MayflySourceStamp[] }
export interface MayflyInteractionSnapshot { readonly scope: MayflyUiScope, readonly source: readonly MayflySourceStamp[] }
/**
 * A views pane's entry in the status row: a motion-free status node, and the count the view's tab carries when it is
 * entered (`Agents 5`). The summary is a separate publication from the pane's node, so a view updates its row without
 * republishing its panel.
 */
export interface MayflyPaneSummary { readonly node: MayflyStatusNode }
/**
 * A pane contribution. `size` is measured in columns for `left`/`right`
 * panes and in rows for `bottom` panes, where the stacked dock grants each
 * pane at least `min` rows (default 1, its head row) and never more than
 * `max` before truncating its tail.
 *
 * A `views` pane is a view of the status row: it declares a `summary` that joins the row, and its node is the panel
 * shown in place of the row while the view is entered. It takes neither `size` nor `narrow`, and its `title` names
 * its tab. Lower `priority` values come first in the row.
 */
export interface MayflyPaneDefinition extends MayflyInteractionDefinition { readonly id: string, readonly title?: string, readonly priority?: number, readonly placement: MayflyPanePlacement, readonly size?: { readonly min?: number, readonly preferred?: number | 'auto', readonly max?: number }, readonly narrow?: 'bottom' | 'overlay' | 'hidden', readonly summary?: MayflyPaneSummary, readonly onEvent?: MayflyUiEventHandlers<MayflyUiNode | null>, readonly load?: MayflySnapshotProvider<MayflyUiNode | null> }
export interface MayflyPaneEntry extends MayflyInteractionSnapshot { readonly id: string, readonly definition: MayflyPaneDefinition, readonly node: MayflyUiNode | null, readonly revision: number, readonly update: MayflySnapshotChange, readonly events: MayflyUiEventEndpoint<MayflyUiNode | null>, readonly summary?: MayflyPaneSummary | null }
/** `setSummary(null)` takes a views pane out of the status row; the pane's panel and revision are untouched. Only a views pane has a summary. */
export interface MayflyPaneRegistration extends MayflyNodeRegistration<MayflyUiNode> { refresh(): Promise<void>, loadMore(): Promise<boolean>, setSummary(summary: MayflyPaneSummary | null): void }
export interface MayflyPaneRegistry { register(definition: MayflyPaneDefinition, initialNode?: MayflyUiNode | null): MayflyPaneRegistration, list(): readonly MayflyPaneEntry[], subscribe(listener: (delta: MayflyRegistryDelta<MayflyPaneEntry>) => void): () => void }

export type MayflyOverlayAnchor = 'center' | 'top' | 'bottom' | 'left' | 'right'
export interface MayflyOverlayDefinition extends MayflyInteractionDefinition { readonly id: string, readonly title?: string, readonly presentation?: 'overlay' | 'editor', readonly capturing?: boolean, readonly dismissible?: boolean, readonly dismissal?: 'confirm-dirty' | 'discard', readonly anchor?: MayflyOverlayAnchor, readonly width?: number | `${number}%`, readonly minWidth?: number, readonly maxHeight?: number | `${number}%`, readonly contentScroll?: boolean, readonly armMs?: number, readonly onEvent?: MayflyUiEventHandlers, readonly load?: MayflySnapshotProvider<MayflyUiNode> }
export interface MayflyOverlayEntry extends MayflyInteractionSnapshot { readonly id: string, readonly definition: MayflyOverlayDefinition, readonly node: MayflyUiNode, readonly revision: number, readonly order: number, readonly hidden: boolean, readonly focusRevision: number, readonly update: MayflySnapshotChange, readonly events: MayflyUiEventEndpoint }
export interface MayflyOverlayHandle extends MayflyRegistration { readonly revision: number, readonly closed: boolean, set(node: MayflyUiNode, update?: MayflySnapshotUpdate): void, focus(): void, hide(): void, show(): void, close(): void }
export interface MayflyOverlayRegistry { open(definition: MayflyOverlayDefinition, initialNode: MayflyUiNode): MayflyOverlayHandle, close(id: string): boolean, focus(id: string): boolean, list(): readonly MayflyOverlayEntry[], subscribe(listener: (delta: MayflyRegistryDelta<MayflyOverlayEntry>) => void): () => void }

export type MayflyStatusNode = MayflyTextNode | MayflyRichTextNode | MayflyFieldsNode | MayflyProgressNode | MayflyStatusStackNode | MayflyShedNode
export interface MayflyStatusChild extends Omit<MayflyUiChild, 'node' | 'tab'> { readonly node: MayflyStatusNode }
interface MayflyStatusStackNode extends Omit<MayflyStackNode, 'children'> { readonly children: readonly MayflyStatusChild[] }
export interface MayflyStatusDefinition { readonly id: string, readonly priority?: number, readonly band?: 'left' | 'center' | 'right', readonly overflow?: 'truncate' | 'hide' }
export interface MayflyStatusEntry { readonly id: string, readonly definition: MayflyStatusDefinition, readonly node: MayflyStatusNode | null, readonly revision: number }
export interface MayflyStatusRegistration extends MayflyRegistration { readonly revision: number, set(node: MayflyStatusNode | null): void }
export interface MayflyStatusRegistry { register(definition: MayflyStatusDefinition, initialNode?: MayflyStatusNode | null): MayflyStatusRegistration, list(): readonly MayflyStatusEntry[], subscribe(listener: (delta: MayflyRegistryDelta<MayflyStatusEntry>) => void): () => void }

export interface MayflyEditorCompletionItem { readonly id: string, readonly label: string, readonly insertText: string, readonly detail?: string, readonly problem?: string }
export interface MayflyEditorCompletionRequest { readonly query: string, readonly trigger: '/' | '@' | '#' | 'manual' }
interface MayflyEditorDiagnostic { readonly id: string, readonly message: string, readonly tone?: MayflyTone }
export interface MayflyEditorAttachment { readonly id: string, readonly label: string, readonly mediaType?: string, readonly size?: number }
export interface MayflyEditorSubmitRequest { readonly text: string, readonly attachments: readonly MayflyEditorAttachment[] }
export interface MayflyEditorSubmitValue { readonly text: string }
type MayflyEditorContentNode = Exclude<MayflyContentNode, MayflyDiagramNode | MayflyChartNode>
export type MayflyEditorExtensionNode = MayflyEditorContentNode | MayflyProgressNode | MayflySpacerNode | MayflyDividerNode | MayflyEditorExtensionStackNode | MayflyEditorExtensionSurfaceNode
interface MayflyEditorExtensionChild extends Omit<MayflyUiChild, 'node' | 'tab'> { readonly node: MayflyEditorExtensionNode }
interface MayflyEditorExtensionStackNode extends Omit<MayflyStackNode, 'children'> { readonly children: readonly MayflyEditorExtensionChild[] }
interface MayflyEditorExtensionSurfaceNode extends Omit<MayflySurfaceNode, 'child' | 'footer'> { readonly child: MayflyEditorExtensionNode, readonly footer?: MayflyEditorExtensionNode }
export interface MayflyEditorDecoration { readonly before?: MayflyEditorExtensionNode, readonly after?: MayflyEditorExtensionNode, readonly hint?: string, readonly diagnostics?: readonly MayflyEditorDiagnostic[], readonly actions?: readonly MayflyActionItem[] }
export interface MayflyEditorExtensionDefinition extends MayflyInteractionDefinition { readonly id: string, readonly priority?: number, readonly onEvent?: MayflyUiEventHandlers<MayflyEditorDecoration>, readonly complete?: (request: MayflyEditorCompletionRequest, context: MayflyUiEventContext) => readonly MayflyEditorCompletionItem[] | Promise<readonly MayflyEditorCompletionItem[]>, readonly transformSubmit?: (request: MayflyEditorSubmitRequest, context: MayflyUiEventContext) => MayflyEditorSubmitValue | Promise<MayflyEditorSubmitValue> }
export interface MayflyEditorExtensionEntry extends MayflyInteractionSnapshot { readonly id: string, readonly definition: MayflyEditorExtensionDefinition, readonly decoration: MayflyEditorDecoration, readonly revision: number, readonly update: MayflySnapshotChange, readonly events: MayflyUiEventEndpoint<MayflyEditorDecoration> }
export interface MayflyEditorExtensionRegistration extends MayflyRegistration { readonly revision: number, set(decoration: MayflyEditorDecoration, update?: MayflySnapshotUpdate): void }
export interface MayflyEditorExtensionRegistry { register(definition: MayflyEditorExtensionDefinition, initialDecoration?: MayflyEditorDecoration): MayflyEditorExtensionRegistration, list(): readonly MayflyEditorExtensionEntry[], subscribe(listener: (delta: MayflyRegistryDelta<MayflyEditorExtensionEntry>) => void): () => void }

declare module '@deepseek-ai/cordis' {
  interface Context {
    mayflyPanes: MayflyPaneRegistry
    mayflyOverlays: MayflyOverlayRegistry
    mayflyStatus: MayflyStatusRegistry
    mayflyEditorExtensions: MayflyEditorExtensionRegistry
  }
}
