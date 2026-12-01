/**
 * Core mouse event parsing, malformed sequence detection, hit helpers, and mode resolution.
 * @module @ephemeral-ai/mayfly/tests/core/mouse
 */

import { describe, expect, it } from 'vitest'
import {
  FOCUS_IN_SEQUENCE,
  FOCUS_OUT_SEQUENCE,
  containsPoint,
  isMalformedMouseSequence,
  normalizePointerHit,
  parseMouseEvent,
  resolveMouseMode,
} from '../../src/core/mouse.ts'

describe('parseMouseEvent', () => {
  it('parses SGR 1006 press, release, drag, move, and modifier combinations with 0-based coordinates', () => {
    expect(parseMouseEvent('\x1b[<0;1;1M')).toEqual({
      kind: 'press',
      button: 'left',
      x: 0,
      y: 0,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<0;1;1M',
    })
    expect(parseMouseEvent('\x1b[<1;10;5M')).toEqual({
      kind: 'press',
      button: 'middle',
      x: 9,
      y: 4,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<1;10;5M',
    })
    expect(parseMouseEvent('\x1b[<2;10;5M')).toEqual({
      kind: 'press',
      button: 'right',
      x: 9,
      y: 4,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<2;10;5M',
    })
    expect(parseMouseEvent('\x1b[<0;10;5m')).toEqual({
      kind: 'release',
      button: 'left',
      x: 9,
      y: 4,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<0;10;5m',
    })
    expect(parseMouseEvent('\x1b[<32;-2;-4M')).toEqual({
      kind: 'drag',
      button: 'left',
      x: -3,
      y: -5,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<32;-2;-4M',
    })
    expect(parseMouseEvent('\x1b[<35;8;3M')).toEqual({
      kind: 'move',
      button: 'none',
      x: 7,
      y: 2,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<35;8;3M',
    })
    expect(parseMouseEvent('\x1b[<3;8;3M')).toEqual({
      kind: 'move',
      button: 'none',
      x: 7,
      y: 2,
      modifiers: { shift: false, alt: false, ctrl: false },
      raw: '\x1b[<3;8;3M',
    })
    expect(parseMouseEvent('\x1b[<28;5;6M')).toEqual({
      kind: 'press',
      button: 'left',
      x: 4,
      y: 5,
      modifiers: { shift: true, alt: true, ctrl: true },
      raw: '\x1b[<28;5;6M',
    })
  })

  it('parses SGR 1006 wheel events and ignores wheel release suffixes', () => {
    expect(parseMouseEvent('\x1b[<64;10;4M')).toMatchObject({ kind: 'wheel', direction: 'up', x: 9, y: 3 })
    expect(parseMouseEvent('\x1b[<65;10;4M')).toMatchObject({ kind: 'wheel', direction: 'down', x: 9, y: 3 })
    expect(parseMouseEvent('\x1b[<66;10;4M')).toMatchObject({ kind: 'wheel', direction: 'left', x: 9, y: 3 })
    expect(parseMouseEvent('\x1b[<67;10;4M')).toMatchObject({ kind: 'wheel', direction: 'right', x: 9, y: 3 })
    expect(parseMouseEvent('\x1b[<68;10;4M')).toMatchObject({
      kind: 'wheel',
      direction: 'up',
      modifiers: { shift: true, alt: false, ctrl: false },
    })
    expect(parseMouseEvent('\x1b[<64;10;4m')).toBeUndefined()
  })

  it('parses legacy X10 reports and rejects non-mouse sequences', () => {
    const x10 = (code: number, col = 1, row = 1): string =>
      `\x1b[M${String.fromCharCode(code + 32)}${String.fromCharCode(col + 32)}${String.fromCharCode(row + 32)}`
    expect(parseMouseEvent(x10(0, 4, 2))).toMatchObject({ kind: 'press', button: 'left', x: 3, y: 1 })
    expect(parseMouseEvent(x10(3, 4, 2))).toMatchObject({ kind: 'release', button: 'none', x: 3, y: 1 })
    expect(parseMouseEvent(x10(32, 4, 2))).toMatchObject({ kind: 'drag', button: 'left', x: 3, y: 1 })
    expect(parseMouseEvent(x10(35, 4, 2))).toMatchObject({ kind: 'move', button: 'none', x: 3, y: 1 })
    expect(parseMouseEvent(x10(64, 4, 2))).toMatchObject({ kind: 'wheel', direction: 'up', x: 3, y: 1 })
    expect(parseMouseEvent('hello')).toBeUndefined()
    expect(parseMouseEvent('\x1b[A')).toBeUndefined()
    expect(parseMouseEvent('\x1b[Mab')).toBeUndefined()
  })
})

describe('isMalformedMouseSequence', () => {
  it('detects ESC-stripped and truncated SGR mouse sequences without matching valid input', () => {
    expect(isMalformedMouseSequence('[<0;12;5M')).toBe(true)
    expect(isMalformedMouseSequence('[<32;-1;4m')).toBe(true)
    expect(isMalformedMouseSequence('\x1b[<0;12')).toBe(true)
    expect(isMalformedMouseSequence('\x1b[<-1;5;')).toBe(true)
    expect(isMalformedMouseSequence('\x1b[<0;12;5M')).toBe(false)
    expect(isMalformedMouseSequence('\x1b[A')).toBe(false)
    expect(isMalformedMouseSequence('plain text')).toBe(false)
  })
})

describe('containsPoint, normalizePointerHit, and resolveMouseMode', () => {
  it('checks rectangle bounds strictly', () => {
    const rect = { x: 4, y: 2, width: 10, height: 3 }
    expect(containsPoint(rect, 4, 2)).toBe(true)
    expect(containsPoint(rect, 13, 4)).toBe(true)
    expect(containsPoint(rect, 3, 2)).toBe(false)
    expect(containsPoint(rect, 14, 2)).toBe(false)
    expect(containsPoint(rect, 4, 1)).toBe(false)
    expect(containsPoint(rect, 4, 5)).toBe(false)
    expect(containsPoint({ x: 0, y: 0, width: 0, height: 5 }, 0, 0)).toBe(false)
    expect(containsPoint({ x: 0, y: 0, width: 5, height: 0 }, 0, 0)).toBe(false)
  })

  it('normalizes hit kinds and structured hits', () => {
    expect(normalizePointerHit(undefined)).toEqual({ kind: 'none' })
    expect(normalizePointerHit('chrome')).toEqual({ kind: 'chrome' })
    expect(normalizePointerHit('selectable')).toEqual({ kind: 'selectable' })
    expect(normalizePointerHit({ kind: 'chrome', targetKey: 'btn:ok' })).toEqual({ kind: 'chrome', targetKey: 'btn:ok' })
  })

  it('resolves mouse mode from MAYFLY_MOUSE env override, setting value, or default on', () => {
    expect(resolveMouseMode(undefined, {})).toBe('on')
    expect(resolveMouseMode('off', {})).toBe('off')
    expect(resolveMouseMode('0', {})).toBe('off')
    expect(resolveMouseMode('false', {})).toBe('off')
    expect(resolveMouseMode('none', {})).toBe('off')
    expect(resolveMouseMode('scroll', {})).toBe('scroll')
    expect(resolveMouseMode('wheel', {})).toBe('scroll')
    expect(resolveMouseMode('full', {})).toBe('on')
    expect(resolveMouseMode('1', {})).toBe('on')
    expect(resolveMouseMode('true', {})).toBe('on')
    expect(resolveMouseMode('bogus', {})).toBe('on')
    expect(resolveMouseMode(123, {})).toBe('on')
    expect(resolveMouseMode('on', { MAYFLY_MOUSE: ' OFF ' })).toBe('off')
    expect(resolveMouseMode('off', { MAYFLY_MOUSE: 'scroll' })).toBe('scroll')
    expect(resolveMouseMode('off', { MAYFLY_MOUSE: 'invalid' })).toBe('off')
    expect(FOCUS_IN_SEQUENCE).toBe('\x1b[I')
    expect(FOCUS_OUT_SEQUENCE).toBe('\x1b[O')
  })
})
