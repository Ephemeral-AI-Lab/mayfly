/**
 * Per-workspace `.mayfly/` cloud sandbox configuration (`sandbox.json`),
 * git-ignored runtime state (`sandbox.state.json`), secret-field refusal,
 * atomic persistence helpers, and global/workspace settings merge.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/workspace-config
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import path from 'node:path'
import type { MayflySandboxStorageTier, MayflySandboxWorkspaceConfig } from '../types.ts'
import { assertNoSecretFields } from './layerfs-bridge.ts'
import type { MayflySandboxSettings } from './service.ts'

export const MAYFLY_WORKSPACE_DIR = '.mayfly'
export const SANDBOX_CONFIG_FILENAME = 'sandbox.json'
export const SANDBOX_STATE_FILENAME = 'sandbox.state.json'
export const SANDBOX_GITIGNORE_FILENAME = '.gitignore'

const MIN_IDLE_PAUSE_MS = 5_000
const MIN_APPROVAL_HOLD_TIMEOUT_MS = 5_000
const MIN_LOOP_IMAGE_SIZE_GB = 1

const STRING_CONFIG_KEYS = ['apiUrl', 'sandboxUrl', 'domain', 'template'] as const
const NUMBER_CONFIG_RULES = [
  { key: 'idlePauseMs', min: MIN_IDLE_PAUSE_MS },
  { key: 'approvalHoldTimeoutMs', min: MIN_APPROVAL_HOLD_TIMEOUT_MS },
  { key: 'loopImageSizeGb', min: MIN_LOOP_IMAGE_SIZE_GB },
] as const

/** Non-secret persisted runtime state stored in `.mayfly/sandbox.state.json`. */
export interface PersistedWorkspaceSandboxState {
  readonly version: 1
  readonly sandboxId: string
  readonly template: string | null
  readonly currentBranch: string
  readonly publishedLayer: string | null
  readonly storageTier: MayflySandboxStorageTier | null
  readonly state: 'running' | 'paused'
  readonly updatedAt: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function writeTextAtomic(filePath: string, content: string): void {
  const dir = path.dirname(filePath)
  const suffix = `${String(process.pid)}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.tmp-${suffix}`)
  writeFileSync(tmpPath, content, 'utf8')
  renameSync(tmpPath, filePath)
}

function normalizeWorkspaceConfigFields(raw: Record<string, unknown>, strict: boolean): MayflySandboxWorkspaceConfig {
  const out: Record<string, string | number> = {}
  for (const key of STRING_CONFIG_KEYS) {
    const val = raw[key]
    if (val === undefined) continue
    if (typeof val !== 'string') {
      if (strict) throw new TypeError(`Workspace sandbox config "${key}" must be a string`)
      continue
    }
    const trimmed = val.trim()
    if (trimmed !== '') {
      out[key] = trimmed
    }
  }
  for (const { key, min } of NUMBER_CONFIG_RULES) {
    const val = raw[key]
    if (val === undefined) continue
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min) {
      if (strict) throw new RangeError(`Workspace sandbox config "${key}" must be a finite number >= ${String(min)}`)
      continue
    }
    out[key] = val
  }
  return out as MayflySandboxWorkspaceConfig
}

/** Resolve a canonical absolute workspace root path. */
export function normalizeWorkspaceRoot(hostRoot: string): string {
  return path.resolve(hostRoot)
}

/** Return `<hostRoot>/.mayfly`. */
export function workspaceMayflyDir(hostRoot: string): string {
  return path.join(normalizeWorkspaceRoot(hostRoot), MAYFLY_WORKSPACE_DIR)
}

/** Return `<hostRoot>/.mayfly/sandbox.json`. */
export function workspaceSandboxConfigPath(hostRoot: string): string {
  return path.join(workspaceMayflyDir(hostRoot), SANDBOX_CONFIG_FILENAME)
}

/** Return `<hostRoot>/.mayfly/sandbox.state.json`. */
export function workspaceSandboxStatePath(hostRoot: string): string {
  return path.join(workspaceMayflyDir(hostRoot), SANDBOX_STATE_FILENAME)
}

/**
 * Create `<hostRoot>/.mayfly` if missing and ensure `.mayfly/.gitignore`
 * contains `sandbox.state.json` without clobbering existing entries.
 */
export function ensureWorkspaceMayflyDir(hostRoot: string): void {
  const dir = workspaceMayflyDir(hostRoot)
  mkdirSync(dir, { recursive: true })
  const gitignorePath = path.join(dir, SANDBOX_GITIGNORE_FILENAME)
  let existing = ''
  try {
    existing = readFileSync(gitignorePath, 'utf8')
  } catch {
    // Missing .gitignore is initialized cleanly below.
  }
  const lines = existing.split(/\r?\n/u).map(line => line.trim())
  if (lines.includes(SANDBOX_STATE_FILENAME)) {
    return
  }
  const prefix = existing === '' ? '' : (existing.endsWith('\n') ? existing : `${existing}\n`)
  writeTextAtomic(gitignorePath, `${prefix}${SANDBOX_STATE_FILENAME}\n`)
}

/**
 * Read and validate `<hostRoot>/.mayfly/sandbox.json`, returning `null` when
 * absent or unreadable while ignoring unknown, secret, or out-of-bounds fields.
 */
export function readWorkspaceSandboxConfig(hostRoot: string): MayflySandboxWorkspaceConfig | null {
  let rawText: string
  try {
    rawText = readFileSync(workspaceSandboxConfigPath(hostRoot), 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!isPlainRecord(parsed)) {
    return null
  }
  return normalizeWorkspaceConfigFields(parsed, false)
}

/**
 * Refuse secret fields, validate and normalize workspace sandbox config, ensure
 * `.mayfly/` and `.gitignore`, and atomically write `<hostRoot>/.mayfly/sandbox.json`.
 */
export function writeWorkspaceSandboxConfig(
  hostRoot: string,
  config: MayflySandboxWorkspaceConfig,
): MayflySandboxWorkspaceConfig {
  assertNoSecretFields(config, 'workspace sandbox config')
  const normalized = normalizeWorkspaceConfigFields(config as unknown as Record<string, unknown>, true)
  ensureWorkspaceMayflyDir(hostRoot)
  writeTextAtomic(workspaceSandboxConfigPath(hostRoot), `${JSON.stringify(normalized, null, 2)}\n`)
  return normalized
}

/** Read and validate `<hostRoot>/.mayfly/sandbox.state.json`, or `null` if absent/invalid. */
export function readWorkspaceSandboxState(hostRoot: string): PersistedWorkspaceSandboxState | null {
  let rawText: string
  try {
    rawText = readFileSync(workspaceSandboxStatePath(hostRoot), 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return null
  }
  if (!isPlainRecord(parsed) || parsed['version'] !== 1) {
    return null
  }
  const sandboxId = typeof parsed['sandboxId'] === 'string' ? parsed['sandboxId'].trim() : ''
  const currentBranch = typeof parsed['currentBranch'] === 'string' ? parsed['currentBranch'].trim() : ''
  const updatedAt = typeof parsed['updatedAt'] === 'string' ? parsed['updatedAt'].trim() : ''
  const state = parsed['state']
  if (sandboxId === '' || currentBranch === '' || updatedAt === '' || (state !== 'running' && state !== 'paused')) {
    return null
  }
  const rawTemplate = parsed['template']
  const template = typeof rawTemplate === 'string' && rawTemplate.trim() !== '' ? rawTemplate.trim() : null
  const rawLayer = parsed['publishedLayer']
  const publishedLayer = typeof rawLayer === 'string' && rawLayer.trim() !== '' ? rawLayer.trim() : null
  const rawTier = parsed['storageTier']
  const storageTier: MayflySandboxStorageTier | null =
    rawTier === 'native-fs' || rawTier === 'loop-ext4' || rawTier === 'tmpfs' ? rawTier : null
  return {
    version: 1,
    sandboxId,
    template,
    currentBranch,
    publishedLayer,
    storageTier,
    state,
    updatedAt,
  }
}

/** Persist non-secret workspace sandbox state atomically to `<hostRoot>/.mayfly/sandbox.state.json`. */
export function writeWorkspaceSandboxState(hostRoot: string, state: PersistedWorkspaceSandboxState): void {
  const normalized = normalizeWorkspaceRoot(hostRoot)
  if (!existsSync(normalized)) return
  ensureWorkspaceMayflyDir(normalized)
  const payload: PersistedWorkspaceSandboxState = {
    version: 1,
    sandboxId: state.sandboxId.trim(),
    template: state.template !== null && state.template.trim() !== '' ? state.template.trim() : null,
    currentBranch: state.currentBranch.trim(),
    publishedLayer: state.publishedLayer !== null && state.publishedLayer.trim() !== '' ? state.publishedLayer.trim() : null,
    storageTier: state.storageTier,
    state: state.state,
    updatedAt: state.updatedAt,
  }
  writeTextAtomic(workspaceSandboxStatePath(normalized), `${JSON.stringify(payload, null, 2)}\n`)
}

/** Remove `<hostRoot>/.mayfly/sandbox.state.json` (preserving `sandbox.json` and `.gitignore`). */
export function deleteWorkspaceSandboxState(hostRoot: string): void {
  try {
    unlinkSync(workspaceSandboxStatePath(hostRoot))
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err
    }
  }
}

/** Merge Host global `mayfly.sandbox` settings with non-empty workspace overrides. */
export function mergeWorkspaceSandboxSettings(
  globalSettings: MayflySandboxSettings,
  workspaceConfig: MayflySandboxWorkspaceConfig | null | undefined,
): MayflySandboxSettings {
  const merged: Record<string, string | number> = {}
  for (const key of STRING_CONFIG_KEYS) {
    const wsVal = workspaceConfig?.[key]
    const globalVal = globalSettings[key]
    const chosen = typeof wsVal === 'string' && wsVal.trim() !== ''
      ? wsVal.trim()
      : (typeof globalVal === 'string' && globalVal.trim() !== '' ? globalVal.trim() : undefined)
    if (chosen !== undefined) {
      merged[key] = chosen
    }
  }
  for (const { key } of NUMBER_CONFIG_RULES) {
    const wsVal = workspaceConfig?.[key]
    const globalVal = globalSettings[key]
    const chosen = typeof wsVal === 'number' && Number.isFinite(wsVal)
      ? wsVal
      : (typeof globalVal === 'number' && Number.isFinite(globalVal) ? globalVal : undefined)
    if (chosen !== undefined) {
      merged[key] = chosen
    }
  }
  return merged as MayflySandboxSettings
}
