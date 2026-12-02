/** The search line above the editor: its two rows at 120 and 40 columns (CJK patterns too), the keys it takes while editable, and what freezing it leaves. */
import { describe, expect, it, vi } from 'vitest'
import { CURSOR_MARKER } from '@earendil-works/pi-tui'
import { SearchLine, type MayflySearchLineOptions } from '../../src/core/search-line.ts'
import { ACTION_CANCEL } from '../../src/core/key-actions.ts'
import { visibleWidth } from '../../src/core/width.ts'

const KEY = { enter: '\r', escape: '\x1b', ctrlC: '\x03', backspace: '\x7f' }

function line(prefix: '/' | '?' = '/') {
  const options = { prefix, onChange: vi.fn(), onAccept: vi.fn(), onAbandon: vi.fn() } satisfies MayflySearchLineOptions
  const host = { colors: () => undefined, keymap: () => undefined, requestRender: vi.fn() }
  const search = new SearchLine(options, host)
  return { search, options, host }
}
/** A frame with the terminal cursor marker taken out, so it reads as the text a person sees. */
const shown = (rows: readonly string[]): string[] => rows.map(row => row.split(CURSOR_MARKER).join(''))

describe('SearchLine frames', () => {
  it('draws the prefix, the pattern, and the status on two rows at 120 columns', () => {
    const { search } = line('/')
    search.focused = true
    search.setStatus('Type a regular expression · Enter to select · Esc to cancel')
    const rows = shown(search.render(120))
    expect(rows).toHaveLength(2)
    expect(rows[0]).toMatch(/^ {2}\/ /u)
    expect(rows[1]).toBe(`${' '.repeat(4)}Type a regular expression · Enter to select · Esc to cancel`)
    expect(rows.every(row => visibleWidth(row) <= 120)).toBe(true)
  })

  it('uses the question mark prefix for a backward search and keeps the status aligned under the pattern', () => {
    const { search } = line('?')
    search.setStatus('No matches · Esc to cancel')
    const rows = shown(search.render(120))
    expect(rows[0]!.startsWith('  ? ')).toBe(true)
    expect(rows[1]).toBe(`${' '.repeat(4)}No matches · Esc to cancel`)
  })

  it('types a CJK pattern and fits it to 40 columns, truncating the row rather than wrapping it', () => {
    const { search, options } = line('/')
    search.focused = true
    for (const character of '中文搜索结果很长很长很长很长很长很长很长很长') search.handleInput(character)
    expect(options.onChange).toHaveBeenLastCalledWith('中文搜索结果很长很长很长很长很长很长很长很长')
    const rows = shown(search.render(40))
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(40)
    expect(rows[0]!.startsWith('  / ')).toBe(true)
  })

  it('shows the pattern as plain text once frozen: no cursor, no more keys', () => {
    const { search } = line('/')
    search.focused = true
    search.handleInput('a')
    search.setEditable(false)
    expect(search.isEditable).toBe(false)
    const rows = search.render(40)
    expect(rows[0]).not.toContain(CURSOR_MARKER)
    expect(shown(rows)[0]).toBe('  / a')
  })
})

describe('SearchLine keys', () => {
  it('reports each change of the pattern, and ignores a key that changes nothing', () => {
    const { search, options } = line()
    search.focused = true
    search.handleInput('f')
    search.handleInput('o')
    search.handleInput('o')
    expect(options.onChange.mock.calls.map(call => call[0])).toEqual(['f', 'fo', 'foo'])
    // Left arrow moves the cursor, which is not a change of the pattern.
    search.handleInput('\x1b[D')
    expect(options.onChange).toHaveBeenCalledTimes(3)
  })

  it('accepts on Enter, and abandons on Esc, Ctrl+C, or Backspace on an empty pattern', () => {
    const { search, options } = line()
    search.focused = true
    search.handleInput(KEY.enter)
    expect(options.onAccept).toHaveBeenCalledTimes(1)
    expect(options.onAbandon).not.toHaveBeenCalled()
    search.handleInput(KEY.escape)
    search.handleInput(KEY.ctrlC)
    search.handleInput(KEY.backspace)
    expect(options.onAbandon).toHaveBeenCalledTimes(3)
    expect(options.onChange).not.toHaveBeenCalled()
  })

  it('edits a non-empty pattern on Backspace instead of abandoning it', () => {
    const { search, options } = line()
    search.focused = true
    search.handleInput('a')
    search.handleInput(KEY.backspace)
    expect(options.onAbandon).not.toHaveBeenCalled()
    expect(options.onChange.mock.calls.map(call => call[0])).toEqual(['a', ''])
  })

  it('pastes a multi-character batch into the pattern as one change', () => {
    const { search, options } = line()
    search.focused = true
    search.handleInput('中文 abc')
    expect(options.onChange).toHaveBeenLastCalledWith('中文 abc')
    expect(options.onChange).toHaveBeenCalledTimes(1)
  })

  it('takes no keys while it is frozen, so a key after Enter reaches the stream and not the pattern', () => {
    const { search, options } = line()
    search.focused = true
    search.setEditable(false)
    search.handleInput('x')
    search.handleInput(KEY.enter)
    search.handleInput(KEY.escape)
    expect(options.onChange).not.toHaveBeenCalled()
    expect(options.onAccept).not.toHaveBeenCalled()
    expect(options.onAbandon).not.toHaveBeenCalled()
  })

  it('holds the focus only while it is editable: un-freezing hands the cursor back to the line', () => {
    const { search, options } = line()
    search.focused = true
    search.setEditable(false)
    search.setEditable(true)
    search.handleInput('y')
    expect(options.onChange).toHaveBeenCalledWith('y')
  })
})

describe('SearchLine focus, colors, and keymap', () => {
  it('reports the focus it was given, and paints the prefix and status with the theme colors', () => {
    const options = { prefix: '/', onChange: vi.fn(), onAccept: vi.fn(), onAbandon: vi.fn() } satisfies MayflySearchLineOptions
    const host = {
      colors: () => ({ primary: (text: string) => `[p:${text}]`, muted: (text: string) => `[m:${text}]` }),
      keymap: () => undefined,
      requestRender: vi.fn(),
    }
    const search = new SearchLine(options, host as never)
    expect(search.focused).toBe(false)
    search.focused = true
    expect(search.focused).toBe(true)
    search.setStatus('2 matches')
    const rows = shown(search.render(60))
    expect(rows[0]!.startsWith('  [p:/ ]')).toBe(true)
    expect(rows[1]).toBe(`${' '.repeat(4)}[m:2 matches]`)
  })

  it('keeps the pattern and its keys working after the cached input is invalidated', () => {
    const { search, options } = line()
    search.focused = true
    search.handleInput('a')
    search.invalidate()
    search.handleInput('b')
    expect(options.onChange).toHaveBeenLastCalledWith('ab')
  })

  it('abandons on the keymap binding of the cancel action', () => {
    const options = { prefix: '/', onChange: vi.fn(), onAccept: vi.fn(), onAbandon: vi.fn() } satisfies MayflySearchLineOptions
    const host = {
      colors: () => undefined,
      keymap: () => ({ matches: (data: string, action: string) => data === 'q' && action === ACTION_CANCEL, getKeys: () => ['q'] }),
      requestRender: vi.fn(),
    }
    const search = new SearchLine(options, host as never)
    search.focused = true
    search.handleInput('q')
    expect(options.onAbandon).toHaveBeenCalledTimes(1)
    expect(options.onChange).not.toHaveBeenCalled()
  })
})

describe('SearchLine status', () => {
  it('repaints only when the status line changes', () => {
    const { search, host } = line()
    search.setStatus('1 match')
    search.setStatus('1 match')
    expect(host.requestRender).toHaveBeenCalledTimes(1)
    search.setStatus('2 matches')
    expect(host.requestRender).toHaveBeenCalledTimes(2)
  })
})

describe('SearchLine pointer interactions', () => {
  const click = (localX: number, localY: number, overrides: Partial<{ button: 'left' | 'right', isWindowActivation: boolean }> = {}) => ({
    kind: 'click' as const,
    button: overrides.button ?? 'left',
    localX,
    localY,
    screenX: localX,
    screenY: localY,
    modifiers: { shift: false, alt: false, ctrl: false },
    isWindowActivation: overrides.isWindowActivation ?? false,
  })

  it('places the cursor on editable clicks (ASCII, CJK, and horizontally scrolled) and resumes edit when clicking a frozen line', () => {
    const onReedit = vi.fn()
    const options = { prefix: '/', onChange: vi.fn(), onAccept: vi.fn(), onAbandon: vi.fn(), onReedit } satisfies MayflySearchLineOptions
    const host = { colors: () => undefined, keymap: () => undefined, requestRender: vi.fn() }
    const search = new SearchLine(options, host)
    search.focused = true
    search.handleInput('ab中文cd')

    // Row 1 (status), out-of-bounds, NaN, and non-left clicks are inert.
    expect(search.hitKind(4, 1, 40)).toEqual({ kind: 'none' })
    expect(search.hitKind(Number.NaN, 0, 40)).toEqual({ kind: 'none' })
    expect(search.hitKind(50, 0, 40)).toEqual({ kind: 'none' })
    expect(search.handlePointer(click(4, 1), 40)).toBe(false)
    expect(search.handlePointer(click(4, 0, { button: 'right' }), 40)).toBe(false)

    // Editable row 0 is `'selectable'` with no hover band and places cursor accurately on ASCII & wide CJK graphemes.
    expect(search.hitKind(6, 0, 40)).toEqual({ kind: 'selectable', targetKey: 'search-line:input' })
    // `  / ab中文cd`: col 4='a', 5='b', 6..7='中', 8..9='文', 10='c', 11='d'.
    expect(search.handlePointer(click(5, 0), 40)).toBe(true)
    search.handleInput('X')
    expect(options.onChange).toHaveBeenLastCalledWith('aXb中文cd')
    // Clicking second cell of wide char '中' (col 8 after inserting 'X') lands at '中'.
    expect(search.handlePointer(click(8, 0), 40)).toBe(true)
    search.handleInput('Y')
    expect(options.onChange).toHaveBeenLastCalledWith('aXbY中文cd')
    // Clicking past the end lands at end of pattern.
    expect(search.handlePointer(click(35, 0), 40)).toBe(true)
    search.handleInput('Z')
    expect(options.onChange).toHaveBeenLastCalledWith('aXbY中文cdZ')

    // Horizontally scrolled long pattern maps clicks accurately near end, middle, and start of the window.
    search.handleInput('0123456789abcdefghij')
    search.render(16)
    expect(search.handlePointer(click(6, 0), 16)).toBe(true)
    // Cursor is now in the middle of the long string -> clicking again exercises middle scroll window.
    expect(search.handlePointer(click(8, 0), 16)).toBe(true)

    // Frozen row 0 emits chrome hoverRect; window-activation click swallows without re-editing; regular click invokes onReedit.
    search.setEditable(false)
    expect(search.hitKind(5, 0, 40)).toEqual({
      kind: 'chrome',
      targetKey: 'search-line:edit',
      hoverRect: { x: 2, y: 0, width: 38, height: 1 },
    })
    expect(search.handlePointer(click(5, 0, { isWindowActivation: true }), 40)).toBe(true)
    expect(onReedit).not.toHaveBeenCalled()
    expect(search.handlePointer(click(5, 0), 40)).toBe(true)
    expect(onReedit).toHaveBeenCalledOnce()
  })
})
