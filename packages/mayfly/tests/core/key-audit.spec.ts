/**
 * The key audit: within one scope the shipped default keys never collide, no printable key is bound in the global or
 * editor scope, zero Alt or F-key defaults ship, and no source file outside `core/key-matching.ts` imports raw
 * pi-tui `matchesKey`. The grammar's focus states check the surface scope key by key.
 */
import { Context } from '@deepseek-ai/cordis'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { MayflyKeymapService } from '../../src/core/keymap.ts'
import { DEFAULT_ACTION_KEYS, keyActionKeys, printableKey } from '../../src/core/key-actions.ts'
import { keyGrammar, type EscapeStep, type GrammarBinding, type GrammarControl, type GrammarState } from '../../src/core/ui-key-grammar.ts'
import { INTERACTION_KEY_ACTIONS } from '../../src/interaction/key-definitions.ts'
import type { MayflyKeyAction, MayflyKeyScope } from '../../src/core/types.ts'

/** Defaults registered inline by their owners; `drift` proves this table still matches the source text. */
const PRODUCT_KEY_ACTIONS: readonly (MayflyKeyAction & { readonly source: string, readonly handler?: () => void })[] = [
  { id: 'mayfly.image.paste', keys: 'ctrl+v', scope: 'editor', source: '../../src/app/editor/index.ts' },
  { id: 'mayfly.transcript.toggle-collapse', keys: 'ctrl+o', source: '../../src/app/runtime.ts', handler: () => {} },
]

const defaults = (): MayflyKeyAction[] => [...INTERACTION_KEY_ACTIONS, ...PRODUCT_KEY_ACTIONS.map(({ source: _source, ...action }) => action)]
const keysOf = (action: MayflyKeyAction): string[] => [action.keys].flat().map(key => key.toLowerCase())
const scopeOf = (action: MayflyKeyAction): MayflyKeyScope => action.scope ?? 'global'
const FOCUS_SCOPES: readonly MayflyKeyScope[] = ['editor', 'surface', 'stream']
/** The defaults live in one scope: its own actions and the global ones. */
const liveIn = (scope: MayflyKeyScope): MayflyKeyAction[] => defaults().filter(action => scopeOf(action) === 'global' || scopeOf(action) === scope)

function registry(): MayflyKeymapService {
  const keymap = new MayflyKeymapService(new Context())
  keymap.register(defaults())
  return keymap
}

function walkTs(dir: string): string[] {
  const result: string[] = []
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) result.push(...walkTs(full))
    else if (entry.endsWith('.ts')) result.push(full)
  }
  return result
}

const ESCAPES: readonly (EscapeStep | undefined)[] = [undefined, 'close', 'home']
const CONTROLS: readonly GrammarControl[] = [
  { kind: 'none' }, { kind: 'scroll' }, { kind: 'toggle' }, { kind: 'submit' }, { kind: 'field-action' }, { kind: 'tab' }, { kind: 'tab', vertical: true }, { kind: 'empty-list' }, { kind: 'cancel' },
  { kind: 'action', decision: false }, { kind: 'action', decision: true },
  ...(['input', 'textarea', 'secret', 'number'] as const).flatMap(field => [true, false].flatMap(editing => [true, false].map(enterSubmits => ({ kind: 'text', field, editing, enterSubmits }) as const))),
  ...[true, false].flatMap(multiple => [true, false].flatMap(picker => [true, false].flatMap(adjustable => [false, true].map(stuck => ({ kind: 'select', multiple, picker, adjustable, ...(stuck ? { stuckLeft: true as const } : {}) }) as const)))),
  ...(['browse', 'choose'] as const).flatMap(role => [true, false].flatMap(multiple => [true, false].map(tree => ({ kind: 'row', role, multiple, tree }) as const))),
  { kind: 'row', role: 'browse', multiple: false, tree: false, segment: 'thinking' },
  { kind: 'row', role: 'browse', multiple: false, tree: false, segment: 'thinking', stuckLeft: true },
  { kind: 'row', role: 'browse', multiple: true, tree: true, expandable: true, stuckLeft: true },
  { kind: 'row', role: 'browse', multiple: false, tree: false, expandable: true },
]
const LISTS: readonly NonNullable<GrammarState['list']>[] = [
  { filterable: false, searching: false, query: false, pasting: false },
  { filterable: true, searching: false, query: false, pasting: false },
  { filterable: true, filterMode: 'slash', searching: false, query: false, pasting: false },
  { filterable: true, filterMode: 'slash', searching: true, query: true, pasting: false },
  { filterable: true, searching: true, query: true, pasting: false },
  { filterable: true, searching: false, query: true, pasting: true },
  { filterable: false, searching: false, query: false, pasting: false, numbered: { accept: true, count: 3 } },
]

function states(mode: GrammarState['mode'], controls: readonly GrammarControl[]): GrammarState[] {
  const result: GrammarState[] = []
  for (const control of controls) {
    const lists = control.kind === 'row' || control.kind === 'empty-list' ? LISTS : [undefined]
    for (const list of lists) for (const expanded of [false, true]) for (const escape of ESCAPES) for (const closable of [false, true]) {
      for (const keyed of [[], [{ control: 0, key: 'c', label: 'copy' }], [{ control: 0, key: 'ctrl+y', label: 'copy link' }]]) for (const tabs of [false, true]) for (const groups of [0, 2]) {
        for (const reset of [undefined, 'reset', 'inherit'] as const) for (const railBack of [false, true]) for (const groupStart of [false, true]) {
          result.push({ mode, expanded, control, ...(list === undefined ? {} : { list }), keyed, tabs, groups, siblings: groups, escape, closable, ...(reset === undefined ? {} : { reset }), ...(railBack ? { railBack } : {}), ...(groupStart ? { groupStart } : {}) })
        }
      }
    }
  }
  return result
}

/** The keys one binding matches, through the live registry. */
function matchedKeys(binding: GrammarBinding, keymap: MayflyKeymapService): string[] {
  if (binding.match.kind === 'action') return [...keyActionKeys(keymap, binding.match.action)]
  if (binding.match.kind === 'key') return [binding.match.key.toLowerCase()]
  return []
}

describe('default keys', () => {
  it('register as one batch without a collision within any scope', () => {
    const keymap = registry()
    expect(keymap.list()).toHaveLength(INTERACTION_KEY_ACTIONS.length + PRODUCT_KEY_ACTIONS.length)
    for (const scope of FOCUS_SCOPES) {
      const keys = liveIn(scope).flatMap(keysOf)
      expect(new Set(keys).size, scope).toBe(keys.length)
    }
  })

  it('share a key across disjoint scopes only where intentionally scoped', () => {
    const shared = new Map<string, string[]>()
    for (const action of defaults()) for (const key of keysOf(action)) shared.set(key, [...shared.get(key) ?? [], action.id])
    expect([...shared].filter(([, ids]) => ids.length > 1).sort()).toEqual([
      ['/', ['ui.filter', 'mayfly.stream.find-down']],
      ['[', ['ui.tab-prev', 'mayfly.stream.prev-turn']],
      [']', ['ui.tab-next', 'mayfly.stream.next-turn']],
      ['f', ['ui.search', 'mayfly.stream.feedback']],
      ['s', ['ui.save', 'mayfly.stream.queued-steer']],
      ['shift+tab', ['ui.prev-group', 'mayfly.interaction.cycle-mode']],
      ['tab', ['ui.next-group', 'mayfly.interaction.queue']],
      ['x', ['ui.delete', 'mayfly.stream.queued-cancel']],
    ])
  })

  it('use valid dotted ids and ship zero Alt or F-key defaults', () => {
    for (const action of defaults()) {
      expect(action.id, action.id).toMatch(/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)+$/u)
      for (const key of keysOf(action)) {
        expect(key.includes('alt+'), `${action.id} (${key})`).toBe(false)
        expect(/(?:^|\+)f\d+$/u.test(key), `${action.id} (${key})`).toBe(false)
      }
    }
  })

  it('register the defaults the compiler falls back to', () => {
    for (const action of INTERACTION_KEY_ACTIONS) expect(keyActionKeys(undefined, action.id), action.id).toEqual([action.keys].flat())
    expect(Object.keys(DEFAULT_ACTION_KEYS).sort()).toEqual(INTERACTION_KEY_ACTIONS.map(action => action.id).sort())
  })

  it.each(PRODUCT_KEY_ACTIONS)('keeps $id in step with its owner ($keys)', ({ id, keys, source }) => {
    const text = readFileSync(new URL(source, import.meta.url), 'utf8')
    expect(text).toMatch(new RegExp(`keys: \\[?'${String(keys).replace('+', '\\+')}'\\]?`, 'u'))
    expect(text).toContain(`id: '${id}'`)
  })

  it('binds no printable key to a global handler or in the editor scope', () => {
    for (const action of defaults().filter(candidate => candidate.handler !== undefined)) {
      expect(scopeOf(action), action.id).toBe('global')
      expect(keysOf(action).filter(printableKey), action.id).toEqual([])
    }
    for (const action of liveIn('editor')) expect(keysOf(action).filter(printableKey), action.id).toEqual([])
  })

  it('imports pi-tui matchesKey only inside core/key-matching.ts', () => {
    const srcRoot = fileURLToPath(new URL('../../src', import.meta.url))
    const offenders = walkTs(srcRoot)
      .filter(file => relative(srcRoot, file) !== 'core/key-matching.ts')
      .filter(file => /import[^;\n]*\bmatchesKey\b/u.test(readFileSync(file, 'utf8')))
      .map(file => relative(srcRoot, file))
    expect(offenders).toEqual([])
  })
})

describe('grammar keys', () => {
  it('never route one key to two intents in a focus state, apart from the recorded overlaps', () => {
    const keymap = registry()
    const overlaps = new Set<string>()
    for (const state of states('ui', CONTROLS)) {
      const claimed = new Map<string, string>()
      for (const binding of keyGrammar(state)) {
        for (const key of matchedKeys(binding, keymap)) {
          const previous = claimed.get(key)
          if (previous === undefined) claimed.set(key, binding.intent.kind)
          else if (previous !== binding.intent.kind) overlaps.add(`${key}: ${previous} then ${binding.intent.kind}`)
        }
      }
    }
    expect([...overlaps].sort()).toEqual(KNOWN_OVERLAPS)
  })

  it('binds no printable key, and no text key, in the editor scope', () => {
    const keymap = registry()
    for (const state of states('editor', [{ kind: 'editor' }])) {
      const bindings = keyGrammar(state)
      expect(bindings.at(-1)).toMatchObject({ match: { kind: 'any' }, intent: { kind: 'editor' } })
      for (const binding of bindings.slice(0, -1)) {
        expect(['digit', 'text', 'backspace', 'any'], JSON.stringify(binding.match)).not.toContain(binding.match.kind)
        expect(matchedKeys(binding, keymap).filter(printableKey), JSON.stringify(binding.match)).toEqual([])
      }
    }
  })
})

/** Overlaps the grammar has today: the same key reaches a second intent only after the first declines it. */
const KNOWN_OVERLAPS: readonly string[] = ['left: select-cycle then navigate', 'right: select-cycle then navigate']
