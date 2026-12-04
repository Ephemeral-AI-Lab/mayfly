/**
 * Named key actions shared by core routing and interaction registration (spec §3.5). Every key the runtime dispatches
 * belongs to one: the kit's `ui.*` navigation and common-meaning actions, or a product action that keeps its
 * `mayfly.*` id. A key is an action's current binding, never its identity. The constant names predate the `ui.*`
 * rename and are kept so the grammar reads the same; their values are the named actions.
 *
 * @module @ephemeral-ai/mayfly/core/key-actions
 */
import type { MayflyKeymap } from './types.ts'

// Navigation: the kit's DEFAULT_KEYMAP.
export const ACTION_MOVE_UP = 'ui.up'
export const ACTION_MOVE_DOWN = 'ui.down'
export const ACTION_SEGMENT_LEFT = 'ui.left'
export const ACTION_SEGMENT_RIGHT = 'ui.right'
export const ACTION_SUBMIT = 'ui.accept'
export const ACTION_CANCEL = 'ui.cancel'
export const ACTION_TOGGLE = 'ui.toggle'
export const ACTION_NEXT_CONTROL = 'ui.next-group'
export const ACTION_SHIFT_TAB = 'ui.prev-group'
export const ACTION_PAGE_UP = 'ui.page-up'
export const ACTION_PAGE_DOWN = 'ui.page-down'
export const ACTION_HOME = 'ui.home'
export const ACTION_END = 'ui.end'
export const ACTION_RESET_FIELD = 'ui.reset'
export const ACTION_FILTER = 'ui.filter'
export const ACTION_CLEAR_SEARCH = 'ui.clear'
export const ACTION_EXPAND = 'ui.expand'
export const ACTION_NEWLINE = 'ui.newline'
export const ACTION_PREV_TAB = 'ui.tab-prev'
export const ACTION_NEXT_TAB = 'ui.tab-next'
export const ACTION_SCROLL_LINE_UP = 'ui.scroll-line-up'
export const ACTION_SCROLL_LINE_DOWN = 'ui.scroll-line-down'
export const ACTION_TREE_EXPAND_ALL = 'ui.tree-expand-all'
export const ACTION_TREE_COLLAPSE_ALL = 'ui.tree-collapse-all'
// Common meanings: one action across the product, whichever panel uses it.
export const ACTION_SAVE = 'ui.save'
export const ACTION_COPY = 'ui.copy'
export const ACTION_DELETE = 'ui.delete'
export const ACTION_REFRESH = 'ui.refresh'
export const ACTION_EXTERNAL_EDITOR = 'ui.external'
export const ACTION_SEARCH = 'ui.search'
// Product actions keep their ids.
export const ACTION_INTERRUPT = 'mayfly.interaction.interrupt'
export const ACTION_QUEUE = 'mayfly.interaction.queue'
export const ACTION_BACKSPACE = 'mayfly.interaction.backspace'
export const ACTION_CYCLE_MODE = 'mayfly.interaction.cycle-mode'
export const ACTION_CYCLE_MODEL = 'mayfly.interaction.cycle-model'
export const ACTION_PREV_AGENT_VIEW = 'mayfly.interaction.prev-agent-view'
export const ACTION_NEXT_AGENT_VIEW = 'mayfly.interaction.next-agent-view'
export const ACTION_CLOSE_AGENT_VIEW = 'mayfly.interaction.close-agent-view'
export const ACTION_FOCUS_STREAM = 'mayfly.focus.stream'
// Stream browsing actions.
export const ACTION_STREAM_FIND_DOWN = 'mayfly.stream.find-down'
export const ACTION_STREAM_FIND_UP = 'mayfly.stream.find-up'
export const ACTION_STREAM_MATCH_AGAIN = 'mayfly.stream.match-again'
export const ACTION_STREAM_MATCH_BACK = 'mayfly.stream.match-back'
export const ACTION_STREAM_COPY_RAW = 'mayfly.stream.copy-raw'
export const ACTION_STREAM_PREV_TURN = 'mayfly.stream.prev-turn'
export const ACTION_STREAM_NEXT_TURN = 'mayfly.stream.next-turn'
export const ACTION_STREAM_TOP = 'mayfly.stream.top'
export const ACTION_STREAM_BOTTOM = 'mayfly.stream.bottom'
export const ACTION_STREAM_LEAVE = 'mayfly.stream.leave'
export const ACTION_STREAM_QUEUED_EDIT = 'mayfly.stream.queued-edit'
export const ACTION_STREAM_QUEUED_STEER = 'mayfly.stream.queued-steer'
export const ACTION_STREAM_QUEUED_CANCEL = 'mayfly.stream.queued-cancel'
export const ACTION_STREAM_QUEUED_UNDO = 'mayfly.stream.queued-undo'
export const ACTION_STREAM_FEEDBACK = 'mayfly.stream.feedback'

/**
 * Default keys of the core actions in pi-tui key ids: prefix-less, zero Alt and zero F-key defaults,
 * designed to stay conflict-free across terminal emulators, SSH clients, and multiplexers.
 */
export const DEFAULT_ACTION_KEYS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  [ACTION_MOVE_UP]: ['up'],
  [ACTION_MOVE_DOWN]: ['down'],
  [ACTION_SEGMENT_LEFT]: ['left'],
  [ACTION_SEGMENT_RIGHT]: ['right'],
  [ACTION_SUBMIT]: ['enter'],
  [ACTION_CANCEL]: ['escape'],
  [ACTION_TOGGLE]: ['space'],
  [ACTION_NEXT_CONTROL]: ['tab'],
  [ACTION_SHIFT_TAB]: ['shift+tab'],
  [ACTION_PAGE_UP]: ['pageUp'],
  [ACTION_PAGE_DOWN]: ['pageDown'],
  [ACTION_HOME]: ['home'],
  [ACTION_END]: ['end'],
  [ACTION_RESET_FIELD]: ['delete'],
  [ACTION_FILTER]: ['/'],
  [ACTION_CLEAR_SEARCH]: ['ctrl+u'],
  [ACTION_EXPAND]: ['z'],
  [ACTION_NEWLINE]: ['shift+enter'],
  [ACTION_PREV_TAB]: ['['],
  [ACTION_NEXT_TAB]: [']'],
  [ACTION_SCROLL_LINE_UP]: ['shift+k'],
  [ACTION_SCROLL_LINE_DOWN]: ['shift+j'],
  [ACTION_TREE_EXPAND_ALL]: ['*'],
  [ACTION_TREE_COLLAPSE_ALL]: ['-'],
  [ACTION_SAVE]: ['s'],
  [ACTION_COPY]: ['c'],
  [ACTION_DELETE]: ['x'],
  [ACTION_REFRESH]: ['r'],
  [ACTION_EXTERNAL_EDITOR]: ['ctrl+g'],
  [ACTION_SEARCH]: ['f'],
  [ACTION_INTERRUPT]: ['ctrl+c'],
  [ACTION_QUEUE]: ['tab'],
  [ACTION_BACKSPACE]: ['backspace'],
  [ACTION_CYCLE_MODE]: ['shift+tab'],
  [ACTION_CYCLE_MODEL]: ['ctrl+n'],
  [ACTION_PREV_AGENT_VIEW]: ['shift+left'],
  [ACTION_NEXT_AGENT_VIEW]: ['shift+right'],
  [ACTION_CLOSE_AGENT_VIEW]: ['ctrl+]'],
  [ACTION_FOCUS_STREAM]: ['ctrl+x'],
  [ACTION_STREAM_FIND_DOWN]: ['/'],
  [ACTION_STREAM_FIND_UP]: ['?'],
  [ACTION_STREAM_MATCH_AGAIN]: ['n'],
  [ACTION_STREAM_MATCH_BACK]: ['shift+n'],
  [ACTION_STREAM_COPY_RAW]: ['shift+c'],
  [ACTION_STREAM_PREV_TURN]: ['['],
  [ACTION_STREAM_NEXT_TURN]: [']'],
  [ACTION_STREAM_TOP]: ['g'],
  [ACTION_STREAM_BOTTOM]: ['shift+g'],
  [ACTION_STREAM_LEAVE]: ['q'],
  [ACTION_STREAM_QUEUED_EDIT]: ['e'],
  [ACTION_STREAM_QUEUED_STEER]: ['s'],
  [ACTION_STREAM_QUEUED_CANCEL]: ['x'],
  [ACTION_STREAM_QUEUED_UNDO]: ['u'],
  [ACTION_STREAM_FEEDBACK]: ['f'],
})

const DISPLAY_KEY_BY_ID: Readonly<Record<string, string>> = {
  enter: 'Enter', escape: 'Esc', backspace: 'Backspace', delete: 'Delete', space: 'Space', tab: 'Tab',
  up: '↑', down: '↓', left: '←', right: '→', pageUp: 'PgUp', pageDown: 'PgDn', home: 'Home', end: 'End',
}

export function displayKey(key: string): string {
  const known = DISPLAY_KEY_BY_ID[key]
  if (known !== undefined) return known
  if (/^f\d+$/u.test(key)) return key.toUpperCase()
  return key.split('+').map(part => {
    if (part === 'ctrl') return 'Ctrl'
    if (part === 'alt') return 'Alt'
    if (part === 'shift') return 'Shift'
    if (part === 'meta') return 'Meta'
    if (/^f\d+$/u.test(part)) return part.toUpperCase()
    return DISPLAY_KEY_BY_ID[part] ?? (part.length === 1 ? part.toUpperCase() : part)
  }).join('+')
}

/** The named keys of pi-tui's key-id notation; any other base is one printable character. */
const NAMED_KEYS = new Set([
  'enter', 'escape', 'tab', 'space', 'backspace', 'delete', 'insert', 'up', 'down', 'left', 'right',
  'pageUp', 'pageDown', 'home', 'end', ...Array.from({ length: 12 }, (_, index) => `f${String(index + 1)}`),
])

/** Whether a string is a pi-tui key id: distinct modifiers, then a named key or one printable character. */
export function isKeyId(key: string): boolean {
  const parts = key.split('+')
  const base = parts.at(-1)!
  const modifiers = parts.slice(0, -1)
  if (new Set(modifiers).size !== modifiers.length || modifiers.some(modifier => !['ctrl', 'alt', 'shift', 'meta'].includes(modifier))) return false
  return NAMED_KEYS.has(base) || (base.length === 1 && !/[\x00-\x20\x7f]/u.test(base))
}

/** A key id that inserts text rather than chording a modifier or naming a function key. */
export function printableKey(key: string): boolean {
  const normalized = key.toLowerCase()
  if (normalized === 'space') return true
  const parts = normalized.split('+')
  const base = parts.at(-1)!
  return base.length === 1 && parts.slice(0, -1).every(modifier => modifier === 'shift')
}

/** Whether a key id carries a non-printable modifier chord (such as `ctrl+r` or `alt+r`). */
export function modifierKey(key: string): boolean {
  if (printableKey(key)) return false
  const parts = key.toLowerCase().split('+')
  const base = parts.at(-1)!
  const modifiers = parts.slice(0, -1)
  return base.length > 0 && modifiers.length > 0 && modifiers.every(modifier => ['ctrl', 'alt', 'shift', 'meta'].includes(modifier))
}

/** Resolve configured keys, falling back only for compiler use without a keymap fixture. */
export function keyActionKeys(keymap: MayflyKeymap | undefined, actionId: string): readonly string[] {
  return keymap === undefined || typeof keymap.getKeys !== 'function' ? DEFAULT_ACTION_KEYS[actionId] ?? [] : keymap.getKeys(actionId)
}
