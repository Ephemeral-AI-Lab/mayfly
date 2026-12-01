/** Renderer preference resolution over native values and volatile cells. */
import { describe, expect, it, vi } from 'vitest'
import { currentMayflySettings, DEFAULT_SETTINGS, resolveMayflySettings, settingsOverrides } from '../../src/frontend/settings.ts'

describe('frontend settings resolution', () => {
  it('layers declared native fields over defaults and ignores absent and unknown fields', () => {
    expect(resolveMayflySettings(undefined)).toEqual(DEFAULT_SETTINGS)
    expect(resolveMayflySettings(null)).toEqual(DEFAULT_SETTINGS)
    expect(resolveMayflySettings('not a settings record')).toEqual(DEFAULT_SETTINGS)
    expect(settingsOverrides({ theme: undefined, unknown: 'ignored' })).toEqual({})
    const resolved = resolveMayflySettings({ theme: 'light', reducedMotion: true, updateCheck: false, mouse: 'scroll', unknown: 'ignored' })
    expect(resolved).toEqual({ ...DEFAULT_SETTINGS, theme: 'light', reducedMotion: true, updateCheck: false, mouse: 'scroll' })
    expect(resolved).not.toBe(DEFAULT_SETTINGS)
    expect(DEFAULT_SETTINGS.theme).toBe('dark')
    expect(DEFAULT_SETTINGS.mouse).toBe('on')
  })

  it('reads volatile cells on each resolution and preserves structured preference values', () => {
    let language = 'en'
    let mouse: 'on' | 'scroll' | 'off' = 'on'
    const get = vi.fn(() => language)
    const getMouse = vi.fn(() => mouse)
    const keybindings = { 'ui.copy': { keys: ['ctrl+k'], label: 'Copy' } }
    const value = { language: { get }, mouse: { get: getMouse }, keybindings }
    expect(settingsOverrides(value)).toEqual({ language: 'en', mouse: 'on', keybindings })
    expect(resolveMayflySettings(value).keybindings).toBe(keybindings)
    language = 'zh'
    mouse = 'off'
    expect(resolveMayflySettings(value)).toMatchObject({ language: 'zh', mouse: 'off' })
    expect(get).toHaveBeenCalledTimes(3)
    expect(getMouse).toHaveBeenCalledTimes(3)
  })

  it('falls back to defaults when interaction state is not mounted and reads settingsSource when present', () => {
    expect(currentMayflySettings({ get: () => undefined })).toBe(DEFAULT_SETTINGS)
    const custom = { ...DEFAULT_SETTINGS, mouse: 'scroll' as const }
    expect(currentMayflySettings({ get: () => ({ settingsSource: () => custom }) })).toBe(custom)
  })
})
