/**
 * Cloud sandbox footer badge, `/sandbox` configuration and action surface,
 * Yes/No export confirmation, first-time `mayfly-cloud` preset onboarding,
 * width-scan, and exact generation/unload fencing.
 *
 * @module @ephemeral-ai/mayfly/tests/app/sandbox-feature
 */

import type { RemoteResult, SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type {
  MayflySandboxActionRequest,
  MayflySandboxActionResult,
  MayflySandboxExportPreview,
  MayflySandboxImportPreview,
  MayflySandboxStatus,
} from '@ephemeral-ai/mayfly-host/types'
import {
  DECISION_NO,
  DECISION_YES,
  type MayflyUiActionEvent,
  type MayflyUiEvent,
  type MayflyUiEventContext,
} from '@ephemeral-ai/mayfly-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RemoteFeatureSelection } from '../../src/app/features.ts'
import { mountRemoteProductivityLocales } from '../../src/app/features/locales.ts'
import { mountSandboxFeature } from '../../src/app/features/sandbox.ts'
import { RemoteCallError } from '../../src/app/features/official.ts'
import {
  SANDBOX_CONFIG_ACTIONS_ID,
  SANDBOX_CONFIG_OVERLAY_ID,
  SANDBOX_CONFIG_TABS_ID,
  SANDBOX_CONNECTION_FORM_ADDRESS,
  SANDBOX_DESTROY_ACTIONS_ID,
  SANDBOX_DESTROY_OVERLAY_ID,
  SANDBOX_EXPORT_ACTIONS_ID,
  SANDBOX_IMPORT_ACTIONS_ID,
  SANDBOX_IMPORT_OVERLAY_ID,
  SANDBOX_LIFECYCLE_FORM_ADDRESS,
  SANDBOX_RUNTIME_ACTIONS_ID,
  buildSandboxStatusNode,
  formatPublishedLayerTag,
  formatSandboxBadge,
  formatSandboxStatusSummary,
  sandboxConfigPanelNode,
  sandboxDestroyConfirmNode,
  sandboxExportConfirmNode,
  sandboxImportConfirmNode,
  type SandboxConfigPanelView,
  type SandboxConfigSettings,
} from '../../src/app/panels/sandbox.ts'
import { UiSurfaceModel } from '../../src/core/ui-interaction-surface.ts'
import { visibleWidth } from '../../src/core/width.ts'
import { interpolateLocaleMessage } from '../../src/frontend/locale.ts'
import { buildStatusFooter } from '../../src/transcript/status-rows.ts'
import { SHED } from '../../src/transcript/status-shed.ts'
import { ADVERSARIAL, SCAN_WIDTHS, expectLinesFit } from '../core/width-scan.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { projection } from './approval-feature-fixture.ts'
import { bad, good, taskFixture } from './task-feature-fixture.ts'

function statusOf(overrides: Partial<MayflySandboxStatus> = {}): MayflySandboxStatus {
  return {
    enabled: true,
    state: 'running',
    sandboxId: 'sbx-1',
    storageTier: 'loop-ext4',
    activeLeases: 0,
    currentBranch: 'main',
    publishedLayer: null,
    lastWakeMs: 120,
    lastPauseMs: null,
    lastError: null,
    hostRoot: '/work/project',
    workspaceConfigPath: '/work/project/.mayfly/sandbox.json',
    workspaceConfig: null,
    ...overrides,
  }
}

function settingsOf(overrides: Partial<SandboxConfigSettings> = {}): SandboxConfigSettings {
  return {
    apiUrl: '',
    sandboxUrl: '',
    domain: 'e2b.app',
    template: 'base',
    idlePauseMs: 60_000,
    approvalHoldTimeoutMs: 45_000,
    loopImageSizeGb: 16,
    setupCompleted: false,
    ...overrides,
  }
}

function panelViewOf(overrides: Partial<SandboxConfigPanelView> = {}): SandboxConfigPanelView {
  return {
    activeTab: 'connection',
    onboarding: false,
    writable: true,
    settings: settingsOf(),
    credential: { configured: false, writable: true },
    status: statusOf(),
    canRunSessionActions: true,
    hasInteractiveSession: true,
    sandboxCapable: true,
    ...overrides,
  }
}

const SAMPLE_PREVIEW: MayflySandboxExportPreview = {
  hostRoot: '/work/project',
  localDirty: false,
  patch: 'diff --git a/src/a.ts b/src/a.ts',
  files: [
    { path: 'src/added.ts', status: 'added', sizeBytes: 42 },
    { path: 'src/modified.ts', status: 'modified', sizeBytes: 128 },
    { path: 'src/deleted.ts', status: 'deleted' },
  ],
}

function eventCtx(
  surfaceId = 'mayfly.sandbox.export',
  source: readonly { readonly resourceId: string, readonly revision: string | number }[] = [],
  signal = new AbortController().signal,
): MayflyUiEventContext {
  return {
    signal,
    surfaceId,
    source,
    revision: 1,
    operationId: 'op-1',
    report: () => {},
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const dispose of cleanups.splice(0).reverse()) await dispose()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

interface FixtureOptions {
  readonly selected?: boolean
  readonly access?: RemoteFeatureSelection['access']
  readonly initialPreset?: string | null
  readonly omitCredentials?: boolean
  readonly omitSettings?: boolean
  readonly writable?: boolean
  readonly credentialConfigured?: boolean
  readonly credentialWritable?: boolean
  readonly initialSandboxSettings?: Partial<SandboxConfigSettings>
  readonly initialSandboxStatus?: Partial<MayflySandboxStatus>
}

async function fixture(opts: FixtureOptions = {}) {
  vi.useFakeTimers()
  const f = await taskFixture(opts.selected ?? true)
  mountRemoteProductivityLocales(f.ctx)

  const agentPresetFace = projection<unknown>(opts.initialPreset ?? null)
  const promptMock = vi.fn(async (..._args: unknown[]): Promise<unknown> => good(undefined))
  const currentSel = f.options.hosts.current()
  if (currentSel !== undefined) {
    if (opts.access !== undefined) Object.assign(currentSel, { access: opts.access })
    Object.assign(currentSel.binding.session, { prompt: promptMock })
    const origFaceOf = currentSel.binding.session.projections.faceOf
    currentSel.binding.session.projections.faceOf = ((key: string) =>
      key === 'agentPreset' ? agentPresetFace : origFaceOf(key as never)) as typeof origFaceOf
  }
  const hostsActive = vi.fn(() => f.options.hosts.list()[0])
  Object.assign(f.options.hosts, { active: hostsActive })

  let settingsDoc: SettingsDescribeValue = {
    writable: opts.writable ?? true,
    hasDocument: true,
    namespaces: [
      {
        ns: 'mayfly',
        revision: 7,
        autoGenerate: true,
        applies: 'live',
        schema: {},
        value: opts.initialSandboxSettings === undefined
          ? {}
          : { sandbox: { ...opts.initialSandboxSettings } },
        secrets: [],
      } as unknown as SettingsNamespaceView,
    ],
  }

  let credentialConfigured = opts.credentialConfigured ?? false
  let credentialWritable = opts.credentialWritable ?? true

  const settingsDescribe = vi.fn(async (): Promise<unknown> => good(settingsDoc))
  const settingsMutate = vi.fn(async (ns: string, ops: readonly SettingsPathOpView[], expected: number): Promise<unknown> => {
    const target = settingsDoc.namespaces.find(candidate => candidate.ns === ns)
    if (target === undefined || target.revision !== expected) {
      return { ok: false, error: new RemoteCallError('settings/conflict', 'stale revision') }
    }
    const nextValue = structuredClone(target.value) as Record<string, unknown>
    for (const op of ops) {
      let cursor = nextValue
      for (const segment of op.path.slice(0, -1)) {
        cursor[segment] ??= {}
        cursor = cursor[segment] as Record<string, unknown>
      }
      if (op.op === 'set') cursor[op.path.at(-1)!] = op.value
      else delete cursor[op.path.at(-1)!]
    }
    const saved: SettingsNamespaceView = {
      ...target,
      revision: target.revision + 1,
      value: nextValue as SettingsNamespaceView['value'],
    }
    settingsDoc = {
      ...settingsDoc,
      namespaces: settingsDoc.namespaces.map(candidate => candidate.ns === ns ? saved : candidate),
    }
    return good(saved)
  })

  const credentialsDescribe = vi.fn(async (refs: readonly string[]): Promise<unknown> =>
    good(Object.fromEntries(refs.map(ref => [ref, { configured: credentialConfigured, writable: credentialWritable }]))),
  )
  const credentialsSet = vi.fn(async (_ref: string, _key: string): Promise<unknown> => {
    credentialConfigured = true
    return good(undefined)
  })
  const credentialsUnset = vi.fn(async (_ref: string): Promise<unknown> => {
    credentialConfigured = false
    return good(undefined)
  })

  let currentSandboxStatus: MayflySandboxStatus = statusOf({
    state: 'cold',
    enabled: false,
    sandboxId: null,
    storageTier: null,
    currentBranch: null,
    ...opts.initialSandboxStatus,
  })
  const capabilities = vi.fn(async (..._args: unknown[]): Promise<unknown> => good({ features: ['sandbox'] }))
  const sandboxStatus = vi.fn(
    async (..._args: unknown[]): Promise<RemoteResult<MayflySandboxStatus>> =>
      good(currentSandboxStatus),
  )
  const sandboxAction = vi.fn(
    async (request: MayflySandboxActionRequest, _signal?: AbortSignal): Promise<RemoteResult<MayflySandboxActionResult>> => {
      if (request.action === 'save-config') {
        currentSandboxStatus = {
          ...currentSandboxStatus,
          workspaceConfig: request.workspaceConfig ?? {},
        }
        return good({
          action: 'save-config',
          status: currentSandboxStatus,
          message: 'Workspace sandbox configuration saved to .mayfly/sandbox.json',
        })
      }
      if (request.action === 'destroy') {
        currentSandboxStatus = statusOf({
          enabled: true,
          state: 'cold',
          sandboxId: null,
          storageTier: null,
          currentBranch: 'work',
          publishedLayer: null,
          workspaceConfig: currentSandboxStatus.workspaceConfig ?? null,
        })
        return good({
          action: 'destroy',
          status: currentSandboxStatus,
          message: 'Cloud sandbox and snapshot destroyed; next run will recreate from workspace config',
        })
      }
      currentSandboxStatus = statusOf({
        state: request.action === 'pause' ? 'paused' : 'running',
        workspaceConfig: currentSandboxStatus.workspaceConfig ?? null,
      })
      return good({
        action: request.action,
        status: currentSandboxStatus,
        message: `${request.action} ok`,
      })
    },
  )

  Object.assign(f.client.remote, {
    mayflyHost: { capabilities, sandboxStatus, sandboxAction },
    ...(opts.omitSettings ? {} : { settings: { describe: settingsDescribe, mutate: settingsMutate } }),
    ...(opts.omitCredentials ? {} : { credentials: { describe: credentialsDescribe, set: credentialsSet, unset: credentialsUnset } }),
  })

  const stop = mountSandboxFeature(f.options)
  cleanups.push(async () => {
    stop()
    await f.dispose()
  })

  const badgeJson = () =>
    JSON.stringify(f.ctx.mayflyStatus.list().find(item => item.id === 'mayfly.status.sandbox')?.node ?? null)
  const configOverlay = () =>
    f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_CONFIG_OVERLAY_ID)
  const emitArgs = (name: string, ...args: unknown[]) => {
    for (const cb of f.events.get(name) ?? []) {
      ;(cb as (...params: unknown[]) => void)(...args)
    }
  }

  return {
    ...f,
    promptMock,
    capabilities,
    sandboxStatus,
    sandboxAction,
    settingsDescribe,
    settingsMutate,
    credentialsDescribe,
    credentialsSet,
    credentialsUnset,
    agentPresetFace,
    stop,
    badgeJson,
    configOverlay,
    emitArgs,
    setSettingsDoc: (next: SettingsDescribeValue) => { settingsDoc = next },
    getSettingsDoc: () => settingsDoc,
    setCredentialState: (configured: boolean, writable = credentialWritable) => {
      credentialConfigured = configured
      credentialWritable = writable
    },
    setAccess: (nextAccess: NonNullable<RemoteFeatureSelection['access']>, notify = true) => {
      Object.assign(f.options.hosts.current()!, { access: nextAccess })
      if (notify) for (const listener of f.topology) listener()
    },
    setPresetProjection: (preset: string | null) => {
      agentPresetFace.set(preset)
    },
  }
}

describe('sandbox presentation models and export confirmation surface', () => {
  it('formats published layer tags, footer badges, shedding ranks, and status summaries across all states', () => {
    expect(formatPublishedLayerTag(null)).toBeUndefined()
    expect(formatPublishedLayerTag('   ')).toBeUndefined()
    expect(formatPublishedLayerTag('L3')).toBe('main@L3')
    expect(formatPublishedLayerTag('l3')).toBe('main@L3')
    expect(formatPublishedLayerTag('3')).toBe('main@L3')
    expect(
      formatPublishedLayerTag('329af3fc133c143ceac7d32646122529c813e9e220c4649ac9f77f6e5eac90738e'),
    ).toBe('main@L329af3fc')
    expect(formatPublishedLayerTag('main@L9')).toBe('main@L9')
    expect(formatPublishedLayerTag('snap-a')).toBe('main@snap-a')

    expect(buildSandboxStatusNode(undefined)).toBeNull()
    expect(buildSandboxStatusNode(null)).toBeNull()
    expect(buildSandboxStatusNode(statusOf({ enabled: false }))).toBeNull()
    expect(formatSandboxBadge(statusOf({ enabled: false }))).toBe('')
    expect(buildSandboxStatusNode(statusOf({ state: 'cold' }))).toBeNull()
    expect(buildSandboxStatusNode(statusOf({ state: 'disposed' }))).toBeNull()

    expect(formatSandboxBadge(statusOf({ state: 'running' }))).toBe('☁ active')
    expect(formatSandboxBadge(statusOf({ state: 'waking' }))).toBe('↻ waking')
    expect(formatSandboxBadge(statusOf({ state: 'pausing' }))).toBe('☾ pausing')
    expect(formatSandboxBadge(statusOf({ state: 'paused' }))).toBe('☾ paused ($0)')
    expect(formatSandboxBadge(statusOf({ state: 'failed' }))).toBe('☁ failed')
    expect(formatSandboxBadge(statusOf({ state: 'paused', publishedLayer: '2' }))).toBe('☾ paused ($0) · main@L2')

    const plainPaused = buildSandboxStatusNode(statusOf({ state: 'paused' })) as {
      readonly node: { readonly content: string, readonly tone: string }
      readonly narrower: readonly unknown[]
    }
    expect(plainPaused.node).toEqual({ kind: 'text', content: '☾ paused ($0)', tone: 'muted' })
    expect(plainPaused.narrower).toEqual([{ rank: SHED.git, node: null }])

    const layeredActive = buildSandboxStatusNode(statusOf({ state: 'running', publishedLayer: 'L5' })) as {
      readonly node: { readonly content: string, readonly tone: string }
      readonly narrower: readonly unknown[]
    }
    expect(layeredActive.node).toEqual({ kind: 'text', content: '☁ active · main@L5', tone: 'accent' })
    expect(layeredActive.narrower).toEqual([
      { rank: SHED.effort, node: { kind: 'text', content: '☁ active', tone: 'accent' } },
      { rank: SHED.git, node: null },
    ])

    expect(buildSandboxStatusNode(statusOf({ state: 'waking' }))).toMatchObject({
      node: { content: '↻ waking', tone: 'warning' },
    })
    expect(buildSandboxStatusNode(statusOf({ state: 'failed' }))).toMatchObject({
      node: { content: '☁ failed', tone: 'danger' },
    })

    expect(formatSandboxStatusSummary(statusOf({ enabled: false }), interpolateLocaleMessage)).toBe(
      'Cloud sandbox is not active for this session',
    )
    expect(
      formatSandboxStatusSummary(
        statusOf({
          state: 'cold',
          publishedLayer: 'L1',
          currentBranch: 'work',
          storageTier: 'native-fs',
          activeLeases: 2,
          lastError: 'quota warning',
        }),
        interpolateLocaleMessage,
      ),
    ).toBe('☁ cold · main@L1 · branch work · native-fs · 2 active lease(s) · quota warning')
    expect(
      formatSandboxStatusSummary(
        statusOf({
          state: 'disposed',
          publishedLayer: null,
          currentBranch: null,
          storageTier: null,
          activeLeases: 0,
          lastError: null,
        }),
        interpolateLocaleMessage,
      ),
    ).toBe('☁ disposed')
  })

  it('uses single-width, non-Emoji_Presentation glyphs for every sandbox badge and passes footer width-scan', () => {
    const activeStates = ['running', 'waking', 'pausing', 'paused', 'failed'] as const
    const emojiPresentation = /\p{Emoji_Presentation}/u

    for (const state of activeStates) {
      const badge = formatSandboxBadge(statusOf({ state }))
      const [glyph] = Array.from(badge)
      expect(glyph).toBeDefined()
      expect(visibleWidth(glyph!)).toBe(1)
      expect(emojiPresentation.test(badge)).toBe(false)
      expect(visibleWidth(badge)).toBe(Array.from(badge).length)

      for (const publishedLayer of [null, 'L3'] as const) {
        const status = statusOf({ state, publishedLayer })
        const node = buildSandboxStatusNode(status)
        expect(node).not.toBeNull()
        const footer = buildStatusFooter(
          [
            {
              id: 'mayfly.status.sandbox',
              definition: { id: 'mayfly.status.sandbox', priority: 11 },
              node,
              revision: 1,
            },
          ],
          {},
        )
        expect(footer).not.toBeNull()

        for (const width of SCAN_WIDTHS) {
          const surface = createRealSurface(footer!, width, { components: probeComponents() })
          try {
            const lines = surface.render()
            expectLinesFit(`sandbox-badge/${state}/${publishedLayer ?? 'plain'}`, lines, width)
            if (width >= 80) {
              // oxlint-disable-next-line no-control-regex -- strip ANSI SGR sequences to inspect visible footer text
              const plain = lines.join('\n').replace(/\x1b\[[0-9;]*m/gu, '')
              expect(plain).toContain(formatSandboxBadge(status))
            }
          } finally {
            surface.dispose()
          }
        }
      }
    }

    for (const state of ['cold', 'disposed'] as const) {
      const summary = formatSandboxStatusSummary(
        statusOf({ state, currentBranch: null, storageTier: null }),
        interpolateLocaleMessage,
      )
      const [glyph] = Array.from(summary)
      expect(visibleWidth(glyph!)).toBe(1)
      expect(emojiPresentation.test(summary)).toBe(false)
    }
  })

  it('focuses No initially on the export confirmation surface, cancels on Esc, renders branch vs paths modes, and survives width-scan', () => {
    // Branch mode (clean, with branch + targetDir)
    const branchCleanNode = sandboxExportConfirmNode(
      { ...SAMPLE_PREVIEW, mode: 'branch', branch: 'main', targetDir: 'sub', localDirty: false },
      interpolateLocaleMessage,
    )
    const branchCleanJson = JSON.stringify(branchCleanNode)
    expect(branchCleanJson).toContain('Branch: main · Target: /work/project/sub · 3 changed file(s)')
    expect(branchCleanJson).not.toContain('uncommitted Git changes')
    expect(branchCleanJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"primary"`)

    // Branch mode (clean Git / non-Git directory, but overwriteCount > 0 -> overwrite warning + danger Yes)
    const branchOverwriteCleanGitNode = sandboxExportConfirmNode(
      { ...SAMPLE_PREVIEW, mode: 'branch', branch: 'main', localDirty: false, overwriteCount: 2 },
      interpolateLocaleMessage,
    )
    const branchOverwriteCleanGitJson = JSON.stringify(branchOverwriteCleanGitNode)
    expect(branchOverwriteCleanGitJson).toContain('Branch: main · Target: /work/project · 3 changed file(s)')
    expect(branchOverwriteCleanGitJson).not.toContain('uncommitted Git changes')
    expect(branchOverwriteCleanGitJson).toContain('2 existing local file(s) will be overwritten.')
    expect(branchOverwriteCleanGitJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"danger"`)

    // Branch mode (dirty, with branch + overwriteCount > 0 -> shows both warnings + danger Yes)
    const branchDirtyNode = sandboxExportConfirmNode(
      { ...SAMPLE_PREVIEW, mode: 'branch', branch: 'feat-1', localDirty: true, overwriteCount: 1 },
      interpolateLocaleMessage,
    )
    const branchDirtyJson = JSON.stringify(branchDirtyNode)
    expect(branchDirtyJson).toContain('Branch: feat-1 · Target: /work/project · 3 changed file(s)')
    expect(branchDirtyJson).toContain('Local workspace has uncommitted Git changes; exporting overwrites matching files.')
    expect(branchDirtyJson).toContain('1 existing local file(s) will be overwritten.')
    expect(branchDirtyJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"danger"`)

    // Paths mode (new files only: overwriteCount = 0; suppresses whole-repo Git dirty warning even if localDirty is true)
    const pathsNewNode = sandboxExportConfirmNode(
      {
        ...SAMPLE_PREVIEW,
        mode: 'paths',
        branch: 'feat-1',
        localDirty: true,
        overwriteCount: 0,
        files: [{ path: 'docs/report.md', status: 'added', sizeBytes: 64 }],
      },
      interpolateLocaleMessage,
    )
    const pathsNewJson = JSON.stringify(pathsNewNode)
    expect(pathsNewJson).toContain('Paths from feat-1 · Target: /work/project · 1 file(s)')
    expect(pathsNewJson).not.toContain('uncommitted Git changes')
    expect(pathsNewJson).not.toContain('will be overwritten')
    expect(pathsNewJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"primary"`)

    // Paths mode (existing local files overwritten: overwriteCount > 0, without explicit branch)
    const pathsOverwriteNode = sandboxExportConfirmNode(
      {
        ...SAMPLE_PREVIEW,
        mode: 'paths',
        localDirty: false,
        overwriteCount: 2,
        files: [
          { path: 'src/a.ts', status: 'modified', sizeBytes: 120 },
          { path: 'src/b.ts', status: 'modified', sizeBytes: 80 },
        ],
      },
      interpolateLocaleMessage,
    )
    const pathsOverwriteJson = JSON.stringify(pathsOverwriteNode)
    expect(pathsOverwriteJson).toContain('Target: /work/project · 2 file(s)')
    expect(pathsOverwriteJson).toContain('2 existing local file(s) will be overwritten.')
    expect(pathsOverwriteJson).not.toContain('uncommitted Git changes')
    expect(pathsOverwriteJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"danger"`)

    const seen: MayflyUiEvent[] = []
    const surface = createRealSurface(
      sandboxExportConfirmNode({ ...SAMPLE_PREVIEW, localDirty: true }, interpolateLocaleMessage),
      80,
      { components: probeComponents(), events: event => seen.push(event) },
    )
    try {
      const rendered = surface.render()
      expectLinesFit('sandbox-export-initial', rendered, 80)
      surface.press('\r')
      expect(seen).toContainEqual(
        expect.objectContaining({ kind: 'activate', actionId: DECISION_NO }),
      )
      seen.length = 0
      surface.press('\x1b')
      expect(seen.some(event => event.kind === 'activate' && event.actionId === DECISION_YES)).toBe(false)
    } finally {
      surface.dispose()
    }

    for (const { name, text } of ADVERSARIAL) {
      for (const mode of ['branch', 'paths'] as const) {
        const adversarialPreview: MayflySandboxExportPreview = {
          hostRoot: text,
          localDirty: true,
          mode,
          branch: text,
          targetDir: text,
          overwriteCount: 2,
          conflictCount: 1,
          conflicts: [text],
          unchangedCount: 3,
          patch: text,
          files: [
            { path: text, status: 'modified', disposition: 'conflict' },
            { path: text, status: 'added', disposition: 'added' },
            { path: text, status: 'modified', disposition: 'fast-forward' },
            { path: text, status: 'deleted', disposition: 'deleted' },
          ],
        }
        for (const width of SCAN_WIDTHS) {
          const s = createRealSurface(sandboxExportConfirmNode(adversarialPreview, interpolateLocaleMessage), width, {
            components: probeComponents(),
          })
          try {
            expectLinesFit(`sandbox-export/${mode}/${name}`, s.render(), width)
          } finally {
            s.dispose()
          }
        }
      }
    }
  })

  it('renders 3-way conflicts, unchanged counts, and bounded scrollable unified diff previews on export and import confirmation surfaces', () => {
    expect(SANDBOX_IMPORT_OVERLAY_ID).toBe('mayfly.sandbox.import')

    const sampleUnifiedPatch = [
      'diff --git a/src/conflict.ts b/src/conflict.ts',
      'index 1111111..2222222 100644',
      '--- a/src/conflict.ts',
      '+++ b/src/conflict.ts',
      '@@ -1,6 +1,6 @@',
      ' const header = true',
      '',
      '---',
      '+++counter',
      '-const value = "host"',
      '+const value = "sandbox"',
      'Binary files differ (host 12B -> sandbox 24B)',
      '',
    ].join('\n')

    // 1. Export confirmation with conflict, unchangedCount, >80 files cap, and unified diff coloring
    const manyExportFiles = Array.from({ length: 82 }, (_, index) => ({
      path: `src/f-${index}.ts`,
      status: index === 5 ? ('modified' as const) : ('added' as const),
      disposition: index === 5 ? ('conflict' as const) : ('added' as const),
    }))
    const exportConflictNode = sandboxExportConfirmNode(
      {
        hostRoot: '/work/project',
        localDirty: false,
        mode: 'branch',
        branch: 'work',
        unchangedCount: 4,
        conflictCount: 2,
        conflicts: ['src/f-5.ts', 'src/f-10.ts'],
        overwriteCount: 0,
        patch: sampleUnifiedPatch,
        files: manyExportFiles,
      },
      interpolateLocaleMessage,
    )
    const exportConflictJson = JSON.stringify(exportConflictNode)
    expect(exportConflictJson).toContain('Branch: work · Target: /work/project · 82 changed file(s) · 4 unchanged')
    expect(exportConflictJson).toContain(
      '2 file(s) changed on both Host and Sandbox (conflict); confirming will overwrite local changes.',
    )
    expect(exportConflictJson).toContain('! src/f-5.ts (conflict)')
    expect(exportConflictJson).toContain('! src/f-10.ts (conflict)')
    // Conflicts are sorted ahead of non-conflicted added files
    expect(exportConflictJson.indexOf('! src/f-5.ts (conflict)')).toBeLessThan(
      exportConflictJson.indexOf('+ src/f-0.ts'),
    )
    expect(exportConflictJson).toContain('... and 2 more file(s)')
    expect(exportConflictJson).toContain('"tone":"accent","overflow":"wrap","kind":"text","content":"@@ -1,6 +1,6 @@"')
    expect(exportConflictJson).toContain('"tone":"muted","overflow":"wrap","kind":"text","content":"--- a/src/conflict.ts"')
    expect(exportConflictJson).toContain('"tone":"muted","overflow":"wrap","kind":"text","content":"+++ b/src/conflict.ts"')
    // Deleted `--` (`---`) and added `++counter` (`+++counter`) code lines keep danger/success tones
    expect(exportConflictJson).toContain('"tone":"danger","overflow":"wrap","kind":"text","content":"---"')
    expect(exportConflictJson).toContain('"tone":"success","overflow":"wrap","kind":"text","content":"+++counter"')
    expect(exportConflictJson).toContain('"tone":"danger","overflow":"wrap","kind":"text","content":"-const value = \\"host\\""')
    expect(exportConflictJson).toContain('"tone":"success","overflow":"wrap","kind":"text","content":"+const value = \\"sandbox\\""')
    expect(exportConflictJson).toContain(
      '"tone":"muted","overflow":"wrap","kind":"text","content":"Binary files differ (host 12B -> sandbox 24B)"',
    )
    expect(exportConflictJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"danger"`)

    // Line-cap (>60 lines) and char-cap (>4000 chars) truncation in diff preview, plus blank patch omission
    const overLinePatch = Array.from({ length: 75 }, (_, i) => `+line ${i}`).join('\n')
    expect(JSON.stringify(sandboxExportConfirmNode({ ...SAMPLE_PREVIEW, patch: overLinePatch }, interpolateLocaleMessage)))
      .toContain('... [diff preview truncated]')
    const overCharPatch = `+${'x'.repeat(4_200)}`
    expect(JSON.stringify(sandboxExportConfirmNode({ ...SAMPLE_PREVIEW, patch: overCharPatch }, interpolateLocaleMessage)))
      .toContain('... [diff preview truncated]')
    const blankPatchNode = sandboxExportConfirmNode({ ...SAMPLE_PREVIEW, patch: '   \n  ' }, interpolateLocaleMessage)
    expect(JSON.stringify(blankPatchNode)).not.toContain('"kind":"divider"')

    // 2. Import confirmation surface: focuses No initially, cancels on Esc, danger Yes, branch/targetDir/unchanged/conflicts/truncated/patch
    const importPreview: MayflySandboxImportPreview = {
      hostRoot: '/work/project',
      branch: 'work',
      mode: 'paths',
      targetDir: 'packages/app',
      fileCount: 90,
      archiveBytes: 2_048,
      unchangedCount: 7,
      conflictCount: 2,
      conflicts: ['src/index.ts', 'src/extra-conflict.ts'],
      excludedSecretsCount: 1,
      truncated: true,
      patch: sampleUnifiedPatch,
      files: [
        { path: 'src/new.ts', status: 'added', disposition: 'added', sizeBytes: 50 },
        { path: 'src/ff.ts', status: 'modified', disposition: 'fast-forward', sizeBytes: 80 },
        { path: 'src/index.ts', status: 'modified', disposition: 'conflict', sizeBytes: 120 },
      ],
    }
    const importNode = sandboxImportConfirmNode(importPreview, interpolateLocaleMessage)
    const importJson = JSON.stringify(importNode)
    expect(importJson).toContain('Import local changes into cloud sandbox?')
    expect(importJson).toContain('Branch: work · Target: packages/app · 90 file(s) · 7 unchanged')
    expect(importJson).toContain(
      '2 sandbox file(s) were modified on both Host and Sandbox (conflict); confirming will checkpoint and overwrite them.',
    )
    expect(importJson).toContain('! src/index.ts (conflict)')
    expect(importJson).toContain('! src/extra-conflict.ts (conflict)')
    expect(importJson.indexOf('! src/index.ts (conflict)')).toBeLessThan(importJson.indexOf('+ src/new.ts'))
    expect(importJson).toContain('~ src/ff.ts')
    expect(importJson).toContain('... and 86 more file(s)')
    expect(importJson).toContain('"tone":"success","overflow":"wrap","kind":"text","content":"+const value = \\"sandbox\\""')
    expect(importJson).toContain(`"id":${JSON.stringify(DECISION_YES)},"label":"Yes","hintLabel":"yes","key":"y","intent":"danger"`)

    // Minimal import preview (blank branch fallback, null targetDir, 0 unchanged, empty files & patch)
    const minimalImportNode = sandboxImportConfirmNode(
      {
        hostRoot: '/work/project',
        branch: '   ',
        mode: 'workspace',
        targetDir: null,
        fileCount: 0,
        archiveBytes: 0,
        unchangedCount: 0,
        conflictCount: 0,
        conflicts: [],
        excludedSecretsCount: 0,
        truncated: false,
        patch: '',
        files: [],
      },
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(minimalImportNode)).toContain('Branch: main · 0 file(s)')
    expect(JSON.stringify(minimalImportNode)).toContain('(none)')

    const seenImportEvents: MayflyUiEvent[] = []
    const importSurface = createRealSurface(importNode, 80, {
      components: probeComponents(),
      events: event => seenImportEvents.push(event),
    })
    try {
      expectLinesFit('sandbox-import-initial', importSurface.render(), 80)
      importSurface.press('\r')
      expect(seenImportEvents).toContainEqual(
        expect.objectContaining({ kind: 'activate', actionId: DECISION_NO }),
      )
      seenImportEvents.length = 0
      importSurface.press('\x1b')
      expect(seenImportEvents.some(event => event.kind === 'activate' && event.actionId === DECISION_YES)).toBe(false)
    } finally {
      importSurface.dispose()
    }

    // Adversarial width-scan across all SCAN_WIDTHS for sandboxImportConfirmNode
    for (const { name, text } of ADVERSARIAL) {
      for (const targetDir of [null, text] as const) {
        const advImport: MayflySandboxImportPreview = {
          hostRoot: text,
          branch: text,
          mode: targetDir === null ? 'workspace' : 'paths',
          targetDir,
          fileCount: 3,
          archiveBytes: 512,
          unchangedCount: 2,
          conflictCount: 1,
          conflicts: [text],
          excludedSecretsCount: 0,
          truncated: false,
          patch: `--- a/${text}\n+++ b/${text}\n@@ -1 +1 @@\n-${text}\n+${text}`,
          files: [
            { path: text, status: 'modified', disposition: 'conflict' },
            { path: text, status: 'added', disposition: 'added' },
            { path: text, status: 'modified', disposition: 'fast-forward' },
          ],
        }
        for (const width of SCAN_WIDTHS) {
          const s = createRealSurface(sandboxImportConfirmNode(advImport, interpolateLocaleMessage), width, {
            components: probeComponents(),
          })
          try {
            expectLinesFit(`sandbox-import/${targetDir === null ? 'ws' : 'paths'}/${name}`, s.render(), width)
          } finally {
            s.dispose()
          }
        }
      }
    }
  })

  it('focuses No initially on the destroy confirmation surface, cancels on Esc, shows workspace/sandboxId, and survives width-scan', () => {
    const seen: MayflyUiEvent[] = []
    const destroyNode = sandboxDestroyConfirmNode(
      statusOf({ hostRoot: '/work/project', sandboxId: 'sbx-destroy-42' }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(destroyNode)).toContain('/work/project')
    expect(JSON.stringify(destroyNode)).toContain('sbx-destroy-42')
    expect(JSON.stringify(destroyNode)).toContain('.mayfly/sandbox.json')

    const surface = createRealSurface(destroyNode, 80, {
      components: probeComponents(),
      events: event => seen.push(event),
    })
    try {
      const rendered = surface.render()
      expectLinesFit('sandbox-destroy-initial', rendered, 80)
      surface.press('\r')
      expect(seen).toContainEqual(
        expect.objectContaining({ kind: 'activate', actionId: DECISION_NO }),
      )
      seen.length = 0
      surface.press('\x1b')
      expect(seen.some(event => event.kind === 'activate' && event.actionId === DECISION_YES)).toBe(false)
    } finally {
      surface.dispose()
    }

    // Empty / null status omits optional fields cleanly
    const bareDestroy = sandboxDestroyConfirmNode(
      statusOf({ hostRoot: null, sandboxId: null }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(bareDestroy)).not.toContain('Workspace:')
    const nullDestroy = sandboxDestroyConfirmNode(null, interpolateLocaleMessage)
    expect(JSON.stringify(nullDestroy)).toContain('Destroy cloud sandbox and persisted snapshot?')

    for (const { name, text } of ADVERSARIAL) {
      const adversarialStatus = statusOf({
        hostRoot: text,
        sandboxId: text,
      })
      for (const width of SCAN_WIDTHS) {
        const s = createRealSurface(sandboxDestroyConfirmNode(adversarialStatus, interpolateLocaleMessage), width, {
          components: probeComponents(),
        })
        try {
          expectLinesFit(`sandbox-destroy/${name}`, s.render(), width)
        } finally {
          s.dispose()
        }
      }
    }
  })

  it('renders sandboxConfigPanelNode across all tabs, workspace vs Host-defaults scopes, and passes width-scan with adversarial inputs', () => {
    // Workspace scope enables fields & Save even when global Host settings are read-only
    const wsReadonlyHost = sandboxConfigPanelNode(
      panelViewOf({
        activeTab: 'connection',
        writable: false,
        credential: { configured: true, writable: false },
        workspaceConfigPath: '/work/project/.mayfly/sandbox.json',
        canRunSessionActions: true,
      }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(wsReadonlyHost)).toContain('Workspace: /work/project/.mayfly/sandbox.json')
    expect(JSON.stringify(wsReadonlyHost)).toContain('"id":"save","label":"Save","hintLabel":"save","semantic":"save","intent":"primary","submit":[{"pagePath":[{"controlId":"sandbox-config-pages","itemId":"connection"}],"formId":"sandbox-connection"},{"pagePath":[{"controlId":"sandbox-config-pages","itemId":"lifecycle"}],"formId":"sandbox-lifecycle"}],"disabled":false')

    // Host defaults scope when workspaceConfigPath is absent
    const hostDefaultsView = sandboxConfigPanelNode(
      panelViewOf({
        activeTab: 'connection',
        writable: false,
        credential: { configured: false, writable: false },
        workspaceConfigPath: null,
        status: null,
        canRunSessionActions: false,
      }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(hostDefaultsView)).toContain('Host defaults')

    // Status tab shows Workspace from status.hostRoot or view.hostRoot, plus Destroy action
    const statusWithHostRoot = sandboxConfigPanelNode(
      panelViewOf({
        activeTab: 'status',
        hostRoot: '/fallback/root',
        status: statusOf({ hostRoot: null }),
      }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(statusWithHostRoot)).toContain('/fallback/root')
    expect(JSON.stringify(statusWithHostRoot)).toContain('"id":"destroy"')
    const tabs = ['connection', 'lifecycle', 'status'] as const
    for (const tab of tabs) {
      for (const onboarding of [false, true]) {
        for (const readonlyMode of [false, true]) {
          const view = panelViewOf({
            activeTab: tab,
            onboarding,
            writable: !readonlyMode,
            credential: { configured: !onboarding, writable: !readonlyMode },
            canRunSessionActions: !readonlyMode,
            status: tab === 'status' && readonlyMode
              ? null
              : tab === 'status' && onboarding
                ? statusOf({
                    enabled: false,
                    state: 'cold',
                    sandboxId: null,
                    currentBranch: null,
                    publishedLayer: null,
                    storageTier: null,
                    lastError: 'cold failure',
                  })
                : statusOf({ state: 'disposed', publishedLayer: 'L7', lastError: 'disposed error' }),
            hasInteractiveSession: !readonlyMode,
            sandboxCapable: !readonlyMode,
          })
          const node = sandboxConfigPanelNode(view, interpolateLocaleMessage)
          for (const width of SCAN_WIDTHS) {
            const surface = createRealSurface(node, width, { components: probeComponents() })
            try {
              const lines = surface.render()
              expectLinesFit(`sandbox-config/${tab}/onboard=${onboarding}/ro=${readonlyMode}`, lines, width)
              if (width === 80) {
                // oxlint-disable-next-line no-control-regex -- strip ANSI SGR sequences for rendered content assertions
                const plain = lines.join('\n').replace(/\x1b\[[0-9;]*m/gu, '')
                expect(plain).not.toContain('Mayfly UI rejected')
                if (onboarding) expect(plain).toContain('Skip')
                if (tab === 'lifecycle') expect(plain).toContain('$0 compute while paused')
                if (tab === 'status' && !readonlyMode) expect(plain).toContain('Active leases')
              }
            } finally {
              surface.dispose()
            }
          }
        }
      }
    }

    // Status tab fallback copy when session is absent vs status transiently unavailable
    const noSessionNode = sandboxConfigPanelNode(
      panelViewOf({ activeTab: 'status', status: null, hasInteractiveSession: false, sandboxCapable: true }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(noSessionNode)).toContain('No interactive session is active')
    const unavailableStatusNode = sandboxConfigPanelNode(
      panelViewOf({ activeTab: 'status', status: null, hasInteractiveSession: true, sandboxCapable: true }),
      interpolateLocaleMessage,
    )
    expect(JSON.stringify(unavailableStatusNode)).toContain('Cloud sandbox status is currently unavailable')

    // Adversarial text width-scan across all 3 tabs
    for (const { name, text } of ADVERSARIAL) {
      for (const activeTab of tabs) {
        const advView = panelViewOf({
          activeTab,
          onboarding: activeTab === 'connection',
          settings: settingsOf({
            template: text,
            domain: text,
            apiUrl: text,
            sandboxUrl: text,
          }),
          status: statusOf({
            hostRoot: text,
            workspaceConfigPath: text,
            sandboxId: text,
            currentBranch: text,
            publishedLayer: text,
            lastError: text,
          }),
        })
        const node = sandboxConfigPanelNode(advView, interpolateLocaleMessage)
        for (const width of SCAN_WIDTHS) {
          const s = createRealSurface(node, width, { components: probeComponents() })
          try {
            expectLinesFit(`sandbox-config/${activeTab}/${name}`, s.render(), width)
          } finally {
            s.dispose()
          }
        }
      }
    }
  })
})

describe('mountSandboxFeature passive badge and /sandbox command', () => {
  it.each(['readonly', 'resumable'] as const)(
    'keeps %s side views passive with zero capability, sandboxStatus, or onboarding reads',
    async access => {
      const f = await fixture({ selected: true, access, initialPreset: 'mayfly-cloud' })
      await vi.advanceTimersByTimeAsync(10_000)
      expect(f.capabilities).not.toHaveBeenCalled()
      expect(f.sandboxStatus).not.toHaveBeenCalled()
      expect(f.settingsDescribe).not.toHaveBeenCalled()
      expect(f.credentialsDescribe).not.toHaveBeenCalled()
      expect(f.configOverlay()).toBeUndefined()
      expect(f.badgeJson()).toBe('null')
    },
  )

  it('polls passively for interactive sessions, hides cold/unavailable states, and fences reconnect/unload', async () => {
    const empty = await fixture({ selected: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(empty.sandboxStatus).not.toHaveBeenCalled()
    expect(empty.badgeJson()).toBe('null')

    const f = await fixture()
    f.sandboxStatus.mockResolvedValueOnce(good(statusOf({ state: 'running', publishedLayer: 'L2' })))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.badgeJson()).toContain('☁ active · main@L2')

    f.sandboxStatus.mockResolvedValueOnce(good(statusOf({ state: 'paused', publishedLayer: 'L2' })))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.badgeJson()).toContain('☾ paused ($0) · main@L2')

    f.sandboxStatus.mockResolvedValueOnce(bad('transient error') as unknown as RemoteResult<MayflySandboxStatus>)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(f.badgeJson()).toBe('null')

    const pendingPoll = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    f.sandboxStatus.mockReturnValueOnce(pendingPoll.promise)
    await vi.advanceTimersByTimeAsync(5_000)
    const pollSignal = f.sandboxStatus.mock.calls.at(-1)![1] as AbortSignal
    f.setAccess('readonly')
    expect(pollSignal.aborted).toBe(true)
    expect(f.badgeJson()).toBe('null')
    pendingPoll.resolve(good(statusOf({ state: 'running' })))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.badgeJson()).toBe('null')

    f.setAccess('interactive', false)
    f.setConnection('disconnected', true)
    await vi.advanceTimersByTimeAsync(0)
    const callsWhileDisconnected = f.capabilities.mock.calls.length
    f.capabilities.mockResolvedValueOnce(good({ features: [] }))
    f.setConnection('connected', false)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.capabilities).toHaveBeenCalledTimes(callsWhileDisconnected + 1)
    expect(f.badgeJson()).toBe('null')

    f.capabilities.mockRejectedValueOnce(new Error('probe failed'))
    f.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.badgeJson()).toBe('null')

    f.capabilities.mockResolvedValueOnce(good({ features: ['sandbox'] }))
    f.reconnect()
    f.silentlyDeselect()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.badgeJson()).toBe('null')

    f.stop()
    f.stop()
    expect(f.ctx.mayflyStatus.list().find(item => item.id === 'mayfly.status.sandbox')).toBeUndefined()
  })

  it('executes /sandbox status, wake, pause, import, rebuild, usage validation, and zh localization', async () => {
    const f = await fixture()
    await vi.advanceTimersByTimeAsync(0)

    const aborted = new AbortController()
    aborted.abort()
    await f.run('sandbox', 'wake', aborted.signal)
    expect(f.sandboxAction).not.toHaveBeenCalled()

    const expectedUsage =
      'usage: /sandbox [config | status | wake | pause | import [path...] [--branch <name>] | export [path...] [--branch <name>] | rebuild | destroy]'
    for (const invalidArgs of [
      '--help',
      'unknown-sub',
      'wake extra',
      'config --foo',
      'status extra',
      'import --foo',
      'export --branch',
      'export --branch=',
      'export --branch --other',
      'export --branch=-bad',
      'export --branch a --branch b',
      'export --branch=a --branch=b',
      'export --branch a --branch=b',
      'import ""',
      'import "   "',
      'import "unclosed',
      'import trailing\\',
    ]) {
      await f.run('sandbox', invalidArgs)
      expect(f.options.notice.set).toHaveBeenLastCalledWith(expectedUsage, 'error')
    }
    expect(f.sandboxAction).not.toHaveBeenCalled()

    f.select(false)
    await f.run('sandbox', 'status')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('No session is active', 'error')

    f.select(true)
    await vi.advanceTimersByTimeAsync(0)
    f.ctx.mayflyLocale.setPreference('zh')
    f.sandboxStatus.mockResolvedValueOnce(
      good(statusOf({ state: 'running', currentBranch: 'work', storageTier: 'loop-ext4', activeLeases: 1 })),
    )
    await f.run('sandbox', 'status')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(
      '☁ active · 分支 work · loop-ext4 · 1 个活动租约',
      'info',
    )
    expect(f.badgeJson()).toContain('☁ active')

    f.ctx.mayflyLocale.setPreference('en')
    f.capabilities.mockResolvedValueOnce(good({ features: [] }))
    await f.run('sandbox', 'status')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(expect.stringContaining('sandbox is unavailable'), 'error')

    f.capabilities.mockResolvedValueOnce(good({ features: [] }))
    await f.run('sandbox', 'wake')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(expect.stringContaining('sandbox is unavailable'), 'error')

    for (const verb of ['wake  ', 'pause', 'import', 'rebuild'] as const) {
      const cleanVerb = verb.trim()
      await f.run('sandbox', verb)
      expect(f.sandboxAction).toHaveBeenLastCalledWith(
        { sessionId: 'session', action: cleanVerb },
        expect.any(AbortSignal),
      )
      expect(f.options.notice.set).toHaveBeenLastCalledWith(`${cleanVerb} ok`, 'info')
    }
    expect(f.badgeJson()).toContain('☁ active')

    // Dual-granularity /sandbox import: positional paths, quoted paths with spaces/escapes, unquoted backslash spaces, leading-dash filenames, `--` separator, and --branch
    await f.run('sandbox', 'import src/a.ts')
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'import', paths: ['src/a.ts'] },
      expect.any(AbortSignal),
    )

    await f.run(
      'sandbox',
      `import "docs/my file.md" '  spaced.txt ' docs/unquoted\\ space.md "-draft.md" "esc/\\"q\\"\\\\p.md" --branch feat-1 -- -raw-dash.md --branch`,
    )
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      {
        sessionId: 'session',
        action: 'import',
        branch: 'feat-1',
        paths: [
          'docs/my file.md',
          '  spaced.txt ',
          'docs/unquoted space.md',
          '-draft.md',
          'esc/"q"\\p.md',
          '-raw-dash.md',
          '--branch',
        ],
      },
      expect.any(AbortSignal),
    )

    f.setAccess('readonly')
    await f.run('sandbox', 'pause')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('This conversation is read-only', 'error')

    f.setAccess('interactive')
    await vi.advanceTimersByTimeAsync(0)
    f.sandboxAction.mockResolvedValueOnce(
      bad('E2B_API_KEY credential is required') as unknown as RemoteResult<MayflySandboxActionResult>,
    )
    await f.run('sandbox', 'wake')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('E2B_API_KEY credential is required', 'error')

    const delayedAction = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(delayedAction.promise)
    const inflight = f.run('sandbox', 'rebuild')
    await vi.advanceTimersByTimeAsync(0)
    const noticeCount = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    delayedAction.resolve(good({ action: 'rebuild', status: statusOf(), message: 'late rebuild' }))
    await inflight
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticeCount)
  })

  it('requires explicit human Yes confirmation for /sandbox export and cancels safely on No, Esc, or reconnect', async () => {
    const f = await fixture()
    await vi.advanceTimersByTimeAsync(0)

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'empty preview',
        exportPreview: { ...SAMPLE_PREVIEW, files: [] },
      }),
    )
    await f.run('sandbox', 'export')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('No sandbox file changes to export', 'info')
    expect(f.ctx.mayflyOverlays.list()).toHaveLength(0)

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'unchanged preview',
        exportPreview: { ...SAMPLE_PREVIEW, files: [], unchangedCount: 6 },
      }),
    )
    await f.run('sandbox', 'export')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('No sandbox file changes to export (6 unchanged)', 'info')
    expect(f.ctx.mayflyOverlays.list()).toHaveLength(0)

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'preview ready',
        exportPreview: SAMPLE_PREVIEW,
      }),
    )
    const exportNo = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    const overlayNo = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')
    expect(overlayNo).toBeDefined()
    await overlayNo!.definition.onEvent!.action!(
      { kind: 'activate', actionId: 'unrelated', controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await overlayNo!.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_NO, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await exportNo
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox export cancelled', 'info')
    expect(f.sandboxAction).toHaveBeenCalledTimes(3)

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'preview ready',
        exportPreview: SAMPLE_PREVIEW,
      }),
    )
    const exportEsc = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    const overlayEsc = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    await overlayEsc.definition.onEvent!.action!(
      { kind: 'dismiss', pagePath: [] },
      eventCtx(),
    )
    await exportEsc
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox export cancelled', 'info')
    expect(f.sandboxAction).toHaveBeenCalledTimes(4)

    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'export-preview',
          status: statusOf(),
          message: 'dirty preview ready',
          exportPreview: { ...SAMPLE_PREVIEW, localDirty: true },
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'export-apply',
          status: statusOf({ publishedLayer: 'L4' }),
          appliedFiles: ['src/added.ts', 'src/modified.ts'],
          deletedFiles: ['src/deleted.ts'],
          message: 'Exported 2 written and 1 deleted file(s) to local workspace',
        }),
      )
    const exportYes = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    const overlayYes = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    await overlayYes.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await exportYes
    // 0-conflict previews omit onConflict: 'overwrite' so Host stays fail-closed against TOCTOU conflicts
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-apply', confirm: true, allowDirty: true },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith(
      'Exported 2 written and 1 deleted file(s) to local workspace',
      'info',
    )
    expect(f.badgeJson()).toContain('☁ active · main@L4')

    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'export-preview',
          status: statusOf(),
          message: 'clean preview ready',
          exportPreview: { ...SAMPLE_PREVIEW, localDirty: false },
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'export-apply',
          status: statusOf({ publishedLayer: 'L5' }),
          appliedFiles: ['src/added.ts'],
          deletedFiles: [],
          message: 'Exported clean preview',
        }),
      )
    const exportCleanYes = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    const overlayClean = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    await overlayClean.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await exportCleanYes
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-apply', confirm: true },
      expect.any(AbortSignal),
    )

    // /sandbox export --branch main forwards branch to both export-preview and export-apply
    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'export-preview',
          status: statusOf(),
          message: 'branch preview ready',
          exportPreview: { ...SAMPLE_PREVIEW, mode: 'branch', branch: 'main', localDirty: false },
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'export-apply',
          status: statusOf({ publishedLayer: 'L6' }),
          appliedFiles: ['src/added.ts'],
          deletedFiles: [],
          message: 'Exported main branch',
        }),
      )
    const exportBranchYes = f.run('sandbox', 'export --branch main')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-preview', includeDiff: true, branch: 'main' },
      expect.any(AbortSignal),
    )
    const overlayBranch = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    expect(JSON.stringify(overlayBranch.node)).toContain('Branch: main · Target: /work/project · 3 changed file(s)')
    await overlayBranch.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await exportBranchYes
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-apply', confirm: true, branch: 'main' },
      expect.any(AbortSignal),
    )

    // Synchronous close during confirmSessionOverlay registration settles cleanly without leaking panel references
    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'sync-close preview',
        exportPreview: SAMPLE_PREVIEW,
      }),
    )
    const origOpen = f.ctx.mayflyOverlays.open.bind(f.ctx.mayflyOverlays)
    vi.spyOn(f.ctx.mayflyOverlays, 'open').mockImplementationOnce((def, node) => {
      const handle = origOpen(def, node)
      handle.close()
      return handle
    })
    await f.run('sandbox', 'export')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox export cancelled', 'info')
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === 'mayfly.sandbox.export')).toBe(false)

    // /sandbox export report.md --branch=feat-1 forwards paths & branch and omits allowDirty in paths mode even when localDirty is true
    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'export-preview',
          status: statusOf(),
          message: 'paths preview ready',
          exportPreview: {
            hostRoot: '/work/project',
            localDirty: true,
            mode: 'paths',
            branch: 'feat-1',
            overwriteCount: 1,
            conflictCount: 1,
            conflicts: ['report.md'],
            patch: '--- a/report.md\n+++ b/report.md\n@@ -1 +1 @@\n-old\n+new',
            files: [{ path: 'report.md', status: 'modified', disposition: 'conflict', sizeBytes: 512 }],
          },
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'export-apply',
          status: statusOf(),
          appliedFiles: ['report.md'],
          deletedFiles: [],
          message: 'Exported report.md',
        }),
      )
    const exportPathsYes = f.run('sandbox', 'export report.md --branch=feat-1')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-preview', includeDiff: true, branch: 'feat-1', paths: ['report.md'] },
      expect.any(AbortSignal),
    )
    const overlayPaths = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    expect(JSON.stringify(overlayPaths.node)).toContain('Paths from feat-1 · Target: /work/project · 1 file(s)')
    expect(JSON.stringify(overlayPaths.node)).toContain(
      '1 file(s) changed on both Host and Sandbox (conflict); confirming will overwrite local changes.',
    )
    expect(JSON.stringify(overlayPaths.node)).toContain('! report.md (conflict)')
    expect(JSON.stringify(overlayPaths.node)).toContain('1 existing local file(s) will be overwritten.')
    expect(JSON.stringify(overlayPaths.node)).not.toContain('uncommitted Git changes')
    await overlayPaths.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await exportPathsYes
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'export-apply', confirm: true, onConflict: 'overwrite', branch: 'feat-1', paths: ['report.md'] },
      expect.any(AbortSignal),
    )

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'export-preview',
        status: statusOf(),
        message: 'preview ready',
        exportPreview: SAMPLE_PREVIEW,
      }),
    )
    const exportReconnect = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === 'mayfly.sandbox.export')).toBe(true)
    const noticesBeforeReconnect = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    await exportReconnect
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === 'mayfly.sandbox.export')).toBe(false)
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeReconnect)

    const capGate = Promise.withResolvers<unknown>()
    f.capabilities.mockReturnValueOnce(capGate.promise)
    f.reconnect()
    const statusCapGate = Promise.withResolvers<unknown>()
    f.capabilities.mockReturnValueOnce(statusCapGate.promise)
    const staleStatusCap = f.run('sandbox', 'status')
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    capGate.resolve(good({ features: ['sandbox'] }))
    statusCapGate.resolve(good({ features: ['sandbox'] }))
    await staleStatusCap

    const statusReadGate = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    f.sandboxStatus.mockReturnValueOnce(statusReadGate.promise)
    const staleStatusRead = f.run('sandbox', 'status')
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    statusReadGate.resolve(good(statusOf()))
    await staleStatusRead

    const previewGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(previewGate.promise)
    const stalePreview = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    previewGate.resolve(good({ action: 'export-preview', status: statusOf(), message: 'late', exportPreview: SAMPLE_PREVIEW }))
    await stalePreview

    const applyGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction
      .mockResolvedValueOnce(good({ action: 'export-preview', status: statusOf(), message: 'ok', exportPreview: SAMPLE_PREVIEW }))
      .mockReturnValueOnce(applyGate.promise)
    const staleApply = f.run('sandbox', 'export')
    await vi.advanceTimersByTimeAsync(0)
    const overlayApply = f.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    const actionDone = overlayApply.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    await actionDone
    await vi.advanceTimersByTimeAsync(0)
    const noticesBeforeApplyRetire = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    applyGate.resolve(good({ action: 'export-apply', status: statusOf(), message: 'late apply' }))
    await staleApply
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeApplyRetire)
  })

  it('executes /sandbox destroy and /sandbox clean with explicit confirmation, cancel notices, and generation/dispose fences', async () => {
    const f = await fixture({
      initialSandboxStatus: {
        enabled: true,
        state: 'paused',
        sandboxId: 'sbx-to-destroy',
        publishedLayer: 'L6',
        hostRoot: '/work/project',
        workspaceConfigPath: '/work/project/.mayfly/sandbox.json',
      },
    })
    await vi.advanceTimersByTimeAsync(0)

    // 1. Readonly & capability checks
    f.setAccess('readonly')
    await f.run('sandbox', 'destroy')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('This conversation is read-only', 'error')

    f.setAccess('interactive')
    await vi.advanceTimersByTimeAsync(0)
    f.capabilities.mockResolvedValueOnce(good({ features: [] }))
    await f.run('sandbox', 'clean')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(expect.stringContaining('sandbox is unavailable'), 'error')

    // 2. Cancel via DECISION_NO on /sandbox destroy
    const destroyNo = f.run('sandbox', 'destroy')
    await vi.advanceTimersByTimeAsync(0)
    const overlayNo = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)
    expect(overlayNo).toBeDefined()
    expect(JSON.stringify(overlayNo!.node)).toContain('sbx-to-destroy')
    await overlayNo!.definition.onEvent!.action!(
      { kind: 'activate', actionId: 'unrelated', controlId: SANDBOX_DESTROY_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await overlayNo!.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_NO, controlId: SANDBOX_DESTROY_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await destroyNo
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox destroy cancelled', 'info')
    expect(f.sandboxAction).not.toHaveBeenCalled()

    // 3. Cancel via Esc dismiss on /sandbox clean
    const cleanEsc = f.run('sandbox', 'clean')
    await vi.advanceTimersByTimeAsync(0)
    const overlayEsc = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)!
    await overlayEsc.definition.onEvent!.action!(
      { kind: 'dismiss', pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await cleanEsc
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox destroy cancelled', 'info')
    expect(f.sandboxAction).not.toHaveBeenCalled()

    // 4. Confirm via DECISION_YES on /sandbox destroy -> calls action: 'destroy', confirm: true
    const destroyYes = f.run('sandbox', 'destroy')
    await vi.advanceTimersByTimeAsync(0)
    const overlayYes = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)!
    await overlayYes.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_DESTROY_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await destroyYes
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'destroy', confirm: true },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith(
      'Cloud sandbox and snapshot destroyed; next run will recreate from workspace config',
      'info',
    )
    expect(f.badgeJson()).toBe('null')

    // 5. Confirm via DECISION_YES on /sandbox clean synonym
    const cleanYes = f.run('sandbox', 'clean')
    await vi.advanceTimersByTimeAsync(0)
    const overlayCleanYes = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)!
    await overlayCleanYes.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_DESTROY_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await cleanYes
    expect(f.sandboxAction).toHaveBeenCalledTimes(2)
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'destroy', confirm: true },
      expect.any(AbortSignal),
    )

    // 6. Reconnect while destroy overlay is open closes overlay and fences notices
    const destroyReconnect = f.run('sandbox', 'destroy')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)).toBe(true)
    const noticesBefore = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    await destroyReconnect
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)).toBe(false)
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBefore)

    // 7. Reconnect during status read and during destroy action fences late results
    const statusGate = Promise.withResolvers<RemoteResult<MayflySandboxStatus>>()
    f.sandboxStatus.mockReturnValueOnce(statusGate.promise)
    const staleStatusDestroy = f.run('sandbox', 'destroy')
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    statusGate.resolve(good(statusOf()))
    await staleStatusDestroy

    const destroyActionGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(destroyActionGate.promise)
    const staleDestroyAction = f.run('sandbox', 'destroy')
    await vi.advanceTimersByTimeAsync(0)
    const overlayMidDestroy = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_DESTROY_OVERLAY_ID)!
    await overlayMidDestroy.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_DESTROY_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_DESTROY_OVERLAY_ID),
    )
    await vi.advanceTimersByTimeAsync(0)
    const noticesBeforeActionRetire = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    destroyActionGate.resolve(good({ action: 'destroy', status: statusOf({ state: 'cold', sandboxId: null }), message: 'late' }))
    await staleDestroyAction
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeActionRetire)
  })

  it('executes conflict-aware /sandbox import: 0-file no-op, 0-conflict instant apply, conflict confirmation (No/Esc/Yes), fallback, and generation fences', async () => {
    const f = await fixture()
    await vi.advanceTimersByTimeAsync(0)

    const baseImportPreview: MayflySandboxImportPreview = {
      hostRoot: '/work/project',
      branch: 'work',
      mode: 'workspace',
      targetDir: null,
      fileCount: 2,
      archiveBytes: 256,
      unchangedCount: 3,
      conflictCount: 0,
      conflicts: [],
      excludedSecretsCount: 0,
      truncated: false,
      patch: '',
      files: [
        { path: 'src/a.ts', status: 'added', disposition: 'added', sizeBytes: 100 },
        { path: 'src/b.ts', status: 'modified', disposition: 'fast-forward', sizeBytes: 156 },
      ],
    }

    // 1. 0-file no-op (both unchangedCount > 0 and unchangedCount === 0) without calling action: 'import'
    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'import-preview',
        status: statusOf({ state: 'cold', sandboxId: null }),
        message: '0 changes',
        importPreview: { ...baseImportPreview, fileCount: 0, unchangedCount: 5, files: [] },
      }),
    )
    await f.run('sandbox', 'import')
    expect(f.sandboxAction).toHaveBeenCalledTimes(1)
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'import-preview' },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith(
      'No local workspace changes to import (5 unchanged)',
      'info',
    )
    expect(f.ctx.mayflyOverlays.list()).toHaveLength(0)

    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'import-preview',
        status: statusOf({ state: 'cold', sandboxId: null }),
        message: 'empty workspace',
        importPreview: { ...baseImportPreview, fileCount: 0, unchangedCount: 0, files: [] },
      }),
    )
    await f.run('sandbox', 'import')
    expect(f.sandboxAction).toHaveBeenCalledTimes(2)
    expect(f.options.notice.set).toHaveBeenLastCalledWith('No local workspace changes to import', 'info')

    // 2. 0-conflict instant apply: proceeds directly to action: 'import' with zero confirmation popup
    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'import-preview',
          status: statusOf(),
          message: 'preview clean',
          importPreview: baseImportPreview,
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'import',
          status: statusOf({ publishedLayer: 'L3' }),
          importedFiles: 2,
          message: 'Imported 2 file(s) into work',
        }),
      )
    await f.run('sandbox', 'import src/a.ts src/b.ts --branch work')
    expect(f.ctx.mayflyOverlays.list()).toHaveLength(0)
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'import', branch: 'work', paths: ['src/a.ts', 'src/b.ts'] },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Imported 2 file(s) into work', 'info')
    expect(f.badgeJson()).toContain('☁ active · main@L3')

    // 3. Conflict preview triggers SANDBOX_IMPORT_OVERLAY_ID: No cancels without calling action: 'import'
    const conflictImportPreview: MayflySandboxImportPreview = {
      ...baseImportPreview,
      conflictCount: 1,
      conflicts: ['src/b.ts'],
      patch: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-sandbox\n+host',
      files: [
        { path: 'src/a.ts', status: 'added', disposition: 'added', sizeBytes: 100 },
        { path: 'src/b.ts', status: 'modified', disposition: 'conflict', sizeBytes: 156 },
      ],
    }
    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'import-preview',
        status: statusOf(),
        message: '1 conflict',
        importPreview: conflictImportPreview,
      }),
    )
    const callsBeforeConflictNo = f.sandboxAction.mock.calls.length
    const importNo = f.run('sandbox', 'import')
    await vi.advanceTimersByTimeAsync(0)
    const overlayNo = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)
    expect(overlayNo).toBeDefined()
    expect(JSON.stringify(overlayNo!.node)).toContain('! src/b.ts (conflict)')
    expect(JSON.stringify(overlayNo!.node)).toContain(
      '1 sandbox file(s) were modified on both Host and Sandbox (conflict); confirming will checkpoint and overwrite them.',
    )
    await overlayNo!.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_NO, controlId: SANDBOX_IMPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_IMPORT_OVERLAY_ID),
    )
    await importNo
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Sandbox import cancelled', 'info')
    expect(f.sandboxAction).toHaveBeenCalledTimes(callsBeforeConflictNo + 1)

    // 4. Esc dismiss on conflict overlay cancels without calling action: 'import' (including zh localization)
    f.ctx.mayflyLocale.setPreference('zh')
    f.sandboxAction.mockResolvedValueOnce(
      good({
        action: 'import-preview',
        status: statusOf(),
        message: '1 conflict',
        importPreview: conflictImportPreview,
      }),
    )
    const importEsc = f.run('sandbox', 'import')
    await vi.advanceTimersByTimeAsync(0)
    const overlayEsc = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)!
    expect(JSON.stringify(overlayEsc.node)).toContain('! src/b.ts (冲突)')
    await overlayEsc.definition.onEvent!.action!(
      { kind: 'dismiss', pagePath: [] },
      eventCtx(SANDBOX_IMPORT_OVERLAY_ID),
    )
    await importEsc
    expect(f.options.notice.set).toHaveBeenLastCalledWith('已取消导入到云沙箱', 'info')
    f.ctx.mayflyLocale.setPreference('en')

    // 5. Yes confirmation on conflict overlay calls action: 'import' with onConflict: 'overwrite'
    f.sandboxAction
      .mockResolvedValueOnce(
        good({
          action: 'import-preview',
          status: statusOf(),
          message: '1 conflict',
          importPreview: conflictImportPreview,
        }),
      )
      .mockResolvedValueOnce(
        good({
          action: 'import',
          status: statusOf({ publishedLayer: 'L8' }),
          importedFiles: 2,
          message: 'Checkpointed and imported 2 file(s)',
        }),
      )
    const importYes = f.run('sandbox', 'import src/b.ts --branch work')
    await vi.advanceTimersByTimeAsync(0)
    const overlayYes = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)!
    await overlayYes.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_IMPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_IMPORT_OVERLAY_ID),
    )
    await importYes
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      {
        sessionId: 'session',
        action: 'import',
        onConflict: 'overwrite',
        branch: 'work',
        paths: ['src/b.ts'],
      },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Checkpointed and imported 2 file(s)', 'info')
    expect(f.badgeJson()).toContain('☁ active · main@L8')

    // 6. Reconnect fences during import-preview, while conflict overlay is open, and during import apply
    const previewGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(previewGate.promise)
    const stalePreview = f.run('sandbox', 'import')
    await vi.advanceTimersByTimeAsync(0)
    const noticesBeforeStalePreview = (f.options.notice.set as ReturnType<typeof vi.fn>).mock.calls.length
    f.reconnect()
    previewGate.resolve(good({ action: 'import-preview', status: statusOf(), message: 'late', importPreview: conflictImportPreview }))
    await stalePreview
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeStalePreview)

    f.sandboxAction.mockResolvedValueOnce(
      good({ action: 'import-preview', status: statusOf(), message: 'conflict', importPreview: conflictImportPreview }),
    )
    const staleOverlayImport = f.run('sandbox', 'import')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)).toBe(true)
    f.reconnect()
    await staleOverlayImport
    expect(f.ctx.mayflyOverlays.list().some(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)).toBe(false)
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeStalePreview)

    const importApplyGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction
      .mockResolvedValueOnce(
        good({ action: 'import-preview', status: statusOf(), message: 'conflict', importPreview: conflictImportPreview }),
      )
      .mockReturnValueOnce(importApplyGate.promise)
    const staleApplyImport = f.run('sandbox', 'import')
    await vi.advanceTimersByTimeAsync(0)
    const midOverlay = f.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)!
    await midOverlay.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_IMPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_IMPORT_OVERLAY_ID),
    )
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    importApplyGate.resolve(good({ action: 'import', status: statusOf(), message: 'late import' }))
    await staleApplyImport
    expect(f.options.notice.set).toHaveBeenCalledTimes(noticesBeforeStalePreview)
  })
})

describe('/sandbox config panel controller', () => {
  function submitEvent(
    source: readonly { readonly resourceId: string, readonly revision: string | number }[],
    connectionFields: Readonly<Record<string, string>> = {},
    lifecycleFields: Readonly<Record<string, string>> = {},
  ): Extract<MayflyUiActionEvent, { kind: 'submit' }> {
    return {
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source,
        forms: [
          {
            ...SANDBOX_CONNECTION_FORM_ADDRESS,
            draftRevision: 1,
            fields: Object.entries(connectionFields).map(([id, value]) => ({ id, change: 'set' as const, value })),
          },
          {
            ...SANDBOX_LIFECYCLE_FORM_ADDRESS,
            draftRevision: 1,
            fields: Object.entries(lifecycleFields).map(([id, value]) => ({ id, change: 'set' as const, value })),
          },
        ],
      },
    }
  }

  it('opens /sandbox and /sandbox config, focuses existing overlay, supports sessionless mode, and reports missing host', async () => {
    const noHost = await fixture({ selected: false })
    noHost.detach()
    await noHost.run('sandbox', '')
    expect(noHost.options.notice.set).toHaveBeenLastCalledWith('No host is connected', 'error')
    expect(noHost.configOverlay()).toBeUndefined()

    // Sessionless mode opens panel with muted no-session notice on Status tab and tolerates missing credentials
    const sessionless = await fixture({ selected: false, omitCredentials: true })
    await sessionless.run('sandbox', '')
    const overlay = sessionless.configOverlay()
    expect(overlay).toBeDefined()
    expect(overlay!.definition.dismissal).toBe('confirm-dirty')
    expect(JSON.stringify(overlay!.node)).toContain('No interactive session is active')
    expect(sessionless.sandboxStatus).not.toHaveBeenCalled()

    // Focusing when already open focuses without opening another overlay or calling settings.describe again
    const focusSpy = vi.spyOn(sessionless.ctx.mayflyOverlays, 'focus')
    const describeCalls = sessionless.settingsDescribe.mock.calls.length
    await sessionless.run('sandbox', 'config')
    expect(focusSpy).toHaveBeenCalledWith(SANDBOX_CONFIG_OVERLAY_ID)
    expect(sessionless.settingsDescribe).toHaveBeenCalledTimes(describeCalls)

    // Explicit open failure notices once if still valid, and fences retired opens across reconnect
    const failing = await fixture({ selected: false })
    failing.settingsDescribe.mockRejectedValueOnce(new Error('settings unreachable'))
    await failing.run('sandbox', 'config')
    expect(failing.options.notice.set).toHaveBeenLastCalledWith('settings unreachable', 'error')

    const gate = Promise.withResolvers<unknown>()
    failing.settingsDescribe.mockReturnValueOnce(gate.promise)
    const pendingOpen = failing.run('sandbox', 'config')
    failing.reconnect()
    gate.resolve(good(failing.getSettingsDoc()))
    await pendingOpen
    expect(failing.configOverlay()).toBeUndefined()
  })

  it('validates URLs and integer bounds, saves sessionless Host-default settings + E2B_API_KEY via UiSurfaceModel, handles conflicts & partial failures', async () => {
    const f = await fixture({
      selected: false,
      initialSandboxSettings: {
        apiUrl: '',
        sandboxUrl: '',
        domain: 'e2b.app',
        template: 'base',
        idlePauseMs: 60_000,
        approvalHoldTimeoutMs: 45_000,
        loopImageSizeGb: 16,
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    await f.run('sandbox', 'config')
    const overlay = f.configOverlay()!
    const act = async (event: MayflyUiActionEvent, src = f.configOverlay()!.source, signal = new AbortController().signal) => {
      const current = f.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, src, signal))
      prepared.publish()
      return prepared.reply
    }

    // 1. Validation failures across connection and lifecycle tabs
    const badUrlReply = await act(submitEvent(overlay.source, {
      apiUrl: 'ftp://bad.example',
      sandboxUrl: 'not-a-url',
    }))
    expect(badUrlReply).toMatchObject({
      kind: 'invalid',
      navigate: SANDBOX_CONNECTION_FORM_ADDRESS.pagePath,
      errors: [
        { fieldId: 'apiUrl', message: 'Enter an HTTP or HTTPS URL' },
        { fieldId: 'sandboxUrl', message: 'Enter an HTTP or HTTPS URL' },
      ],
    })

    const badNumbersReply = await act(submitEvent(overlay.source, {}, {
      idlePauseSec: '4',
      approvalHoldTimeoutSec: '12.5',
      loopImageSizeGb: '0',
    }))
    expect(badNumbersReply).toMatchObject({
      kind: 'invalid',
      navigate: SANDBOX_LIFECYCLE_FORM_ADDRESS.pagePath,
      errors: [
        { fieldId: 'idlePauseSec', message: 'Enter an integer >= 5 seconds' },
        { fieldId: 'approvalHoldTimeoutSec', message: 'Enter an integer >= 5 seconds' },
        { fieldId: 'loopImageSizeGb', message: 'Enter an integer >= 1 GB' },
      ],
    })
    expect(f.settingsMutate).not.toHaveBeenCalled()
    expect(f.credentialsSet).not.toHaveBeenCalled()

    // 2. Drive real UiSurfaceModel edits and save (also verifying blank template/domain fallback to base/e2b.app)
    const surface = new UiSurfaceModel(SANDBOX_CONFIG_OVERLAY_ID, overlay)
    const stopSurfaceSync = f.ctx.mayflyOverlays.subscribe(() => {
      const next = f.configOverlay()
      if (next !== undefined && next.events === surface.endpoint) {
        surface.receive(next)
      }
    })
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiKey' }, 'e2b_secret_123')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' }, '  custom-tpl  ')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'domain' }, '  sandbox.internal ')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiUrl' }, 'http://127.0.0.1:30030')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'sandboxUrl' }, 'https://sbx.internal:30080')
    surface.edit({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'idlePauseSec' }, '120')
    surface.edit({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'approvalHoldTimeoutSec' }, '90')
    surface.edit({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'loopImageSizeGb' }, '32')
    surface.invoke('save')
    await vi.waitFor(() => { expect(f.credentialsSet).toHaveBeenCalledTimes(1) })
    await vi.advanceTimersByTimeAsync(0)

    expect(f.settingsMutate).toHaveBeenCalledWith(
      'mayfly',
      [
        { op: 'set', path: ['sandbox', 'template'], value: 'custom-tpl' },
        { op: 'set', path: ['sandbox', 'domain'], value: 'sandbox.internal' },
        { op: 'set', path: ['sandbox', 'apiUrl'], value: 'http://127.0.0.1:30030' },
        { op: 'set', path: ['sandbox', 'sandboxUrl'], value: 'https://sbx.internal:30080' },
        { op: 'set', path: ['sandbox', 'idlePauseMs'], value: 120_000 },
        { op: 'set', path: ['sandbox', 'approvalHoldTimeoutMs'], value: 90_000 },
        { op: 'set', path: ['sandbox', 'loopImageSizeGb'], value: 32 },
        { op: 'set', path: ['sandbox', 'setupCompleted'], value: true },
      ],
      7,
    )
    expect(f.credentialsSet).toHaveBeenCalledWith('E2B_API_KEY', 'e2b_secret_123')
    expect(surface.feedbackSnapshot()).toEqual(
      expect.arrayContaining([expect.objectContaining({ severity: 'success', message: 'Sandbox configuration saved' })]),
    )

    // 3. Trimmed empty template/domain fall back to defaults 'base' / 'e2b.app'
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' }, '   ')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'domain' }, '')
    surface.invoke('save')
    await vi.waitFor(() => { expect(f.settingsMutate).toHaveBeenCalledTimes(2) })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.settingsMutate).toHaveBeenLastCalledWith(
      'mayfly',
      expect.arrayContaining([
        { op: 'set', path: ['sandbox', 'template'], value: 'base' },
        { op: 'set', path: ['sandbox', 'domain'], value: 'e2b.app' },
      ]),
      8,
    )
    stopSurfaceSync()
    surface.dispose()

    // 4. Stale source stamp -> conflict; remote settings/conflict -> conflict; credential update -> conflict
    const staleOverlay = f.configOverlay()!
    const oldSource = staleOverlay.source
    f.setSettingsDoc({
      ...f.getSettingsDoc(),
      namespaces: f.getSettingsDoc().namespaces.map(ns => ({ ...ns, revision: 25 })),
    })
    expect(await act(submitEvent(oldSource))).toMatchObject({
      kind: 'conflict',
      message: 'Sandbox settings changed elsewhere; review before saving',
    })

    // Sync via settings/document-updated and test server-side settings/conflict
    f.emitArgs('settings/document-updated', 'other-ns', 99)
    f.emitArgs('settings/document-updated', 'mayfly', 25)
    await vi.advanceTimersByTimeAsync(0)
    f.settingsMutate.mockResolvedValueOnce({
      ok: false,
      error: new RemoteCallError('settings/conflict', 'concurrent write'),
    })
    expect(await act(submitEvent(f.configOverlay()!.source, { template: 'v2' }))).toMatchObject({
      kind: 'conflict',
      message: 'Sandbox settings changed elsewhere; review before saving',
    })

    // Credential reference-updated event causes stale credential-observation stamp conflict
    const sourceBeforeCredEvent = f.configOverlay()!.source
    f.emitArgs('credentials/reference-updated', 'E2B_API_KEY')
    await vi.advanceTimersByTimeAsync(0)
    expect(await act(submitEvent(sourceBeforeCredEvent, { apiKey: 'new_secret' }))).toMatchObject({
      kind: 'conflict',
      message: 'The credential changed elsewhere; review before saving',
    })

    // 5. Partial write failure (settings succeed, credentials.set throws secret) redacts secret and retains new revision
    f.credentialsSet.mockRejectedValueOnce(new Error('raw_secret_xyz rejected'))
    const partial = await act(submitEvent(f.configOverlay()!.source, {
      apiKey: 'raw_secret_xyz',
      template: 'partial-tpl',
    }))
    expect(partial).toMatchObject({
      kind: 'failed',
      acceptedFields: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' }],
      message: expect.stringContaining('[redacted] rejected'),
    })
    expect(JSON.stringify(partial)).not.toContain('raw_secret_xyz')
    // Subsequent save uses updated revision (26) cleanly
    const retrySave = await act(submitEvent(f.configOverlay()!.source, { apiKey: 'good_secret' }))
    expect(retrySave).toMatchObject({ kind: 'accepted' })
    expect(f.settingsMutate).toHaveBeenLastCalledWith(
      'mayfly',
      expect.any(Array),
      26,
    )
  })

  it('merges workspaceConfig on open and saves workspace-scoped config via sandboxAction(save-config) while keeping E2B_API_KEY strictly in credentials', async () => {
    const ws = await fixture({
      selected: true,
      writable: true,
      credentialConfigured: false,
      credentialWritable: true,
      initialSandboxSettings: {
        domain: 'corp.internal',
        template: 'base',
        idlePauseMs: 60_000,
        approvalHoldTimeoutMs: 45_000,
        loopImageSizeGb: 16,
        setupCompleted: false,
      },
      initialSandboxStatus: {
        hostRoot: '/work/repo',
        workspaceConfigPath: '/work/repo/.mayfly/sandbox.json',
        workspaceConfig: {
          template: 'ws-rust',
          loopImageSizeGb: 24,
        },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    await ws.run('sandbox', 'config')
    const overlay = ws.configOverlay()!
    const serializedOpen = JSON.stringify(overlay.node)
    expect(serializedOpen).toContain('Workspace: /work/repo/.mayfly/sandbox.json')
    expect(serializedOpen).toContain('"id":"template","label":"Template","value":"ws-rust"')
    expect(serializedOpen).toContain('"id":"domain","label":"Domain","value":"corp.internal"')
    expect(serializedOpen).toContain('"id":"loopImageSizeGb","label":"Storage image size (GB)","value":"24"')

    const surface = new UiSurfaceModel(SANDBOX_CONFIG_OVERLAY_ID, overlay)
    const stopSync = ws.ctx.mayflyOverlays.subscribe(() => {
      const next = ws.configOverlay()
      if (next !== undefined && next.events === surface.endpoint) {
        surface.receive(next)
      }
    })
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiKey' }, 'e2b_ws_secret_999')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' }, 'ws-python')
    surface.edit({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiUrl' }, 'http://127.0.0.1:30030')
    surface.edit({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'idlePauseSec' }, '180')
    surface.invoke('save')
    await vi.waitFor(() => { expect(ws.credentialsSet).toHaveBeenCalledTimes(1) })
    await vi.advanceTimersByTimeAsync(0)

    expect(ws.sandboxAction).toHaveBeenCalledWith(
      {
        sessionId: 'session',
        action: 'save-config',
        workspaceConfig: {
          apiUrl: 'http://127.0.0.1:30030',
          sandboxUrl: '',
          domain: 'corp.internal',
          template: 'ws-python',
          idlePauseMs: 180_000,
          approvalHoldTimeoutMs: 45_000,
          loopImageSizeGb: 24,
        },
      },
      expect.any(AbortSignal),
    )
    // E2B_API_KEY must NEVER appear anywhere in sandboxAction / workspaceConfig
    expect(JSON.stringify(ws.sandboxAction.mock.calls)).not.toContain('e2b_ws_secret_999')
    expect(JSON.stringify(ws.sandboxAction.mock.calls)).not.toContain('apiKey')
    expect(ws.credentialsSet).toHaveBeenCalledWith('E2B_API_KEY', 'e2b_ws_secret_999')
    // Best-effort setupCompleted mark in Host global mayfly settings
    expect(ws.settingsMutate).toHaveBeenCalledWith(
      'mayfly',
      [{ op: 'set', path: ['sandbox', 'setupCompleted'], value: true }],
      7,
    )
    stopSync()
    surface.dispose()

    // Best-effort setupCompleted failure is ignored when workspace save-config succeeds, and partial credential failure redacts secret
    const wsAct = async (event: MayflyUiActionEvent, src = ws.configOverlay()!.source) => {
      const current = ws.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, src))
      prepared.publish()
      return prepared.reply
    }
    ws.setSettingsDoc({
      ...ws.getSettingsDoc(),
      namespaces: ws.getSettingsDoc().namespaces.map(ns => ({ ...ns, revision: 99, value: { sandbox: { setupCompleted: false } } })),
    })
    ws.settingsMutate.mockRejectedValueOnce(new Error('settings lock busy'))
    expect(await wsAct(submitEvent(ws.configOverlay()!.source, { template: 'ws-go' }))).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'success', message: 'Sandbox configuration saved' },
    })

    ws.credentialsSet.mockRejectedValueOnce(new Error('ws_raw_key_leak rejected'))
    const wsPartial = await wsAct(submitEvent(ws.configOverlay()!.source, { apiKey: 'ws_raw_key_leak', template: 'ws-zig' }))
    expect(wsPartial).toMatchObject({
      kind: 'failed',
      acceptedFields: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' }],
      message: expect.stringContaining('[redacted] rejected'),
    })
    expect(JSON.stringify(wsPartial)).not.toContain('ws_raw_key_leak')

    // Workspace-scoped save also succeeds when Host global settings are read-only (writable: false)
    const roHost = await fixture({
      selected: true,
      writable: false,
      credentialConfigured: true,
      credentialWritable: false,
    })
    await vi.advanceTimersByTimeAsync(0)
    await roHost.run('sandbox', 'config')
    const roOverlay = roHost.configOverlay()!
    const roPrepared = await roOverlay.events.prepare(
      submitEvent(roOverlay.source, { template: 'readonly-host-ws-tpl' }),
      eventCtx(SANDBOX_CONFIG_OVERLAY_ID, roOverlay.source),
    )
    roPrepared.publish()
    expect(roPrepared.reply).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'success', message: 'Sandbox configuration saved' },
    })
    expect(roHost.sandboxAction).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session',
        action: 'save-config',
        workspaceConfig: expect.objectContaining({ template: 'readonly-host-ws-tpl' }),
      }),
      expect.any(AbortSignal),
    )
    expect(roHost.settingsMutate).not.toHaveBeenCalled()
  })

  it('handles readonly settings, split credential writability, clear-key, refresh, and runtime actions (including destroy) on Status tab', async () => {
    // Sessionless split writability: Host settings read-only, credential writable -> allows saving API key, rejects setting changes
    const splitSessionless = await fixture({ selected: false, writable: false, credentialConfigured: true, credentialWritable: true })
    await splitSessionless.run('sandbox', 'config')
    const splitSessionlessAct = async (event: MayflyUiActionEvent, src = splitSessionless.configOverlay()!.source) => {
      const current = splitSessionless.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, src))
      prepared.publish()
      return prepared.reply
    }
    expect(await splitSessionlessAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: splitSessionless.configOverlay()!.source,
        forms: [{
          ...SANDBOX_CONNECTION_FORM_ADDRESS,
          draftRevision: 1,
          fields: [{ id: 'template', change: 'set', value: 'changed' }],
        }],
      },
    })).toMatchObject({ kind: 'failed', message: 'Settings are read-only' })
    expect(await splitSessionlessAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: splitSessionless.configOverlay()!.source,
        forms: [{
          ...SANDBOX_CONNECTION_FORM_ADDRESS,
          draftRevision: 1,
          fields: [{ id: 'apiKey', change: 'set', value: 'only-key' }],
        }],
      },
    })).toMatchObject({ kind: 'accepted' })
    expect(splitSessionless.settingsMutate).not.toHaveBeenCalled()
    expect(splitSessionless.credentialsSet).toHaveBeenCalledWith('E2B_API_KEY', 'only-key')
    splitSessionless.stop()
    await splitSessionless.dispose()

    // Interactive session with Status tab actions (clear-key, refresh, wake, pause, export, destroy)
    const split = await fixture({ writable: false, credentialConfigured: true, credentialWritable: true })
    await vi.advanceTimersByTimeAsync(0)
    await split.run('sandbox', 'config')
    const splitOverlay = split.configOverlay()!
    const splitAct = async (event: MayflyUiActionEvent, src = split.configOverlay()!.source) => {
      const current = split.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, src))
      prepared.publish()
      return prepared.reply
    }

    // clear-key succeeds, then external credential refuses clear-key
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [{ controlId: SANDBOX_CONFIG_TABS_ID, itemId: 'status' }],
    })).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'success', message: 'Stored E2B_API_KEY cleared' },
    })
    expect(split.credentialsUnset).toHaveBeenCalledWith('E2B_API_KEY')

    // Stale credential stamp on clear-key -> conflict
    const staleCredSource = split.configOverlay()!.source
    split.emitArgs('credentials/reference-updated', 'E2B_API_KEY')
    await vi.advanceTimersByTimeAsync(0)
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    }, staleCredSource)).toMatchObject({
      kind: 'conflict',
      message: 'The credential changed elsewhere; review before continuing',
    })

    // External credential cannot be cleared or written
    split.setCredentialState(true, false)
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    })).toMatchObject({
      kind: 'failed',
      message: 'The external credential cannot be cleared here',
    })
    expect(await splitAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: split.configOverlay()!.source,
        forms: [{
          ...SANDBOX_CONNECTION_FORM_ADDRESS,
          draftRevision: 1,
          fields: [{ id: 'apiKey', change: 'set', value: 'blocked' }],
        }],
      },
    })).toMatchObject({ kind: 'failed', message: 'The credential source is read-only' })

    // Tab observation + refresh + runtime actions (wake, pause, export)
    splitOverlay.definition.onEvent!.observe!({
      kind: 'tab-change',
      controlId: SANDBOX_CONFIG_TABS_ID,
      tabId: 'status',
      pagePath: [],
    }, eventCtx(SANDBOX_CONFIG_OVERLAY_ID))
    split.sandboxStatus.mockResolvedValueOnce(good(statusOf({ state: 'running', publishedLayer: 'L3' })))
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'refresh',
      pagePath: [{ controlId: SANDBOX_CONFIG_TABS_ID, itemId: 'status' }],
    })).toEqual({ kind: 'completed' })
    expect(JSON.stringify(split.configOverlay()!.node)).toContain('"activeId":"status"')
    expect(JSON.stringify(split.configOverlay()!.node)).toContain('main@L3')

    // Explicit refresh failure reports failed
    split.settingsDescribe.mockRejectedValueOnce(new Error('refresh boom'))
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'refresh',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'refresh boom' })

    // Runtime actions: wake, pause, and export (triggers existing confirmation overlay)
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'accepted', feedback: { severity: 'info', message: 'wake ok' } })
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'pause',
      pagePath: [],
    })).toMatchObject({ kind: 'accepted', feedback: { severity: 'info', message: 'pause ok' } })

    split.sandboxAction
      .mockResolvedValueOnce(good({
        action: 'export-preview',
        status: statusOf({ state: 'running' }),
        message: 'preview ready',
        exportPreview: SAMPLE_PREVIEW,
      }))
      .mockResolvedValueOnce(good({
        action: 'export-apply',
        status: statusOf({ state: 'running', publishedLayer: 'L9' }),
        message: 'Exported via panel',
      }))
    const panelExport = splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'export',
      pagePath: [],
    })
    await vi.advanceTimersByTimeAsync(0)
    const exportConfirm = split.ctx.mayflyOverlays.list().find(entry => entry.id === 'mayfly.sandbox.export')!
    await exportConfirm.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_EXPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(),
    )
    expect(await panelExport).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'info', message: 'Exported via panel' },
    })
    expect(JSON.stringify(split.configOverlay()!.node)).toContain('main@L9')

    // Status tab Import button uses conflict-aware executeImport (confirming Yes sends onConflict: 'overwrite')
    split.sandboxAction
      .mockResolvedValueOnce(good({
        action: 'import-preview',
        status: statusOf({ state: 'running' }),
        message: '1 conflict',
        importPreview: {
          hostRoot: '/work/project',
          branch: 'main',
          mode: 'workspace',
          targetDir: null,
          fileCount: 1,
          archiveBytes: 64,
          unchangedCount: 0,
          conflictCount: 1,
          conflicts: ['src/app.ts'],
          excludedSecretsCount: 0,
          truncated: false,
          patch: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new',
          files: [{ path: 'src/app.ts', status: 'modified', disposition: 'conflict', sizeBytes: 64 }],
        },
      }))
      .mockResolvedValueOnce(good({
        action: 'import',
        status: statusOf({ state: 'running', publishedLayer: 'L10' }),
        message: 'Imported via panel',
      }))
    const panelImport = splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'import',
      pagePath: [],
    })
    await vi.advanceTimersByTimeAsync(0)
    const importConfirm = split.ctx.mayflyOverlays.list().find(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)!
    expect(importConfirm).toBeDefined()
    await importConfirm.definition.onEvent!.action!(
      { kind: 'activate', actionId: DECISION_YES, controlId: SANDBOX_IMPORT_ACTIONS_ID, pagePath: [] },
      eventCtx(SANDBOX_IMPORT_OVERLAY_ID),
    )
    expect(await panelImport).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'info', message: 'Imported via panel' },
    })
    expect(split.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'import', onConflict: 'overwrite' },
      expect.any(AbortSignal),
    )
    expect(JSON.stringify(split.configOverlay()!.node)).toContain('main@L10')

    // Session deselection/switch while Status tab Import confirm overlay is open cancels actionOp without failing host config panel
    split.sandboxAction.mockResolvedValueOnce(good({
      action: 'import-preview',
      status: statusOf({ state: 'running' }),
      message: '1 conflict',
      importPreview: {
        hostRoot: '/work/project',
        branch: 'main',
        mode: 'workspace',
        targetDir: null,
        fileCount: 1,
        archiveBytes: 64,
        unchangedCount: 0,
        conflictCount: 1,
        conflicts: ['src/app.ts'],
        excludedSecretsCount: 0,
        truncated: false,
        patch: '',
        files: [{ path: 'src/app.ts', status: 'modified', disposition: 'conflict', sizeBytes: 64 }],
      },
    }))
    const cancelledBySessionChange = split.configOverlay()!.definition.onEvent!.action!(
      {
        kind: 'activate',
        controlId: SANDBOX_RUNTIME_ACTIONS_ID,
        actionId: 'import',
        pagePath: [],
      },
      eventCtx(SANDBOX_CONFIG_OVERLAY_ID, split.configOverlay()!.source),
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(split.ctx.mayflyOverlays.list().some(entry => entry.id === SANDBOX_IMPORT_OVERLAY_ID)).toBe(true)
    split.select(false)
    expect(await cancelledBySessionChange).toEqual({ kind: 'cancelled' })
    expect(split.configOverlay()).toBeDefined()
    split.select(true)
    await vi.advanceTimersByTimeAsync(0)

    // Status tab destroy button invokes sandboxAction({ action: 'destroy', confirm: true }), updates poller, and refreshes panel
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'destroy',
      pagePath: [{ controlId: SANDBOX_CONFIG_TABS_ID, itemId: 'status' }],
    })).toMatchObject({
      kind: 'accepted',
      feedback: {
        severity: 'info',
        message: 'Cloud sandbox and snapshot destroyed; next run will recreate from workspace config',
      },
    })
    expect(split.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'destroy', confirm: true },
      expect.any(AbortSignal),
    )
    expect(split.badgeJson()).toBe('null')
    expect(JSON.stringify(split.configOverlay()!.node)).toContain('☁ cold')

    // Runtime action guards: capability absent, resumable, readonly, and action failure
    split.capabilities.mockResolvedValueOnce(good({ features: [] }))
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: expect.stringContaining('sandbox is unavailable') })

    split.sandboxAction.mockResolvedValueOnce(bad('wake refused') as unknown as RemoteResult<MayflySandboxActionResult>)
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'wake refused' })

    split.setAccess('resumable')
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'No interactive session is active' })

    split.setAccess('readonly')
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'This conversation is read-only' })

    // Unrelated action & dismiss on config overlay
    expect(await splitAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'unknown',
      pagePath: [],
    })).toEqual({ kind: 'completed' })
    await splitAct({ kind: 'dismiss', pagePath: [] })
    expect(split.configOverlay()).toBeUndefined()
  })
})

describe('first-time mayfly-cloud preset auto-popup onboarding', () => {
  it('opens onboarding on initial mayfly-cloud attach, supports Skip persistence, and skips duplicate triggers in same Host generation', async () => {
    const f = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: false,
    })
    await vi.advanceTimersByTimeAsync(0)

    const overlay = f.configOverlay()
    expect(overlay).toBeDefined()
    expect(JSON.stringify(overlay!.node)).toContain('Welcome to mayfly-cloud')
    expect(JSON.stringify(overlay!.node)).toContain('"id":"skip"')

    // Skip marks setupCompleted = true and dismisses
    const skipReply = await overlay!.definition.onEvent!.action!(
      { kind: 'activate', controlId: SANDBOX_CONFIG_ACTIONS_ID, actionId: 'skip', pagePath: [] },
      eventCtx(SANDBOX_CONFIG_OVERLAY_ID, overlay!.source),
    )
    expect(skipReply).toEqual({ kind: 'completed', dismiss: true })
    expect(f.settingsMutate).toHaveBeenCalledWith(
      'mayfly',
      [{ op: 'set', path: ['sandbox', 'setupCompleted'], value: true }],
      7,
    )
    f.ctx.mayflyOverlays.close(SANDBOX_CONFIG_OVERLAY_ID)
    expect(f.configOverlay()).toBeUndefined()

    // Reset setupCompleted=false and re-fire preset events in same Host generation -> MUST skip
    f.setSettingsDoc({
      ...f.getSettingsDoc(),
      namespaces: f.getSettingsDoc().namespaces.map(ns => ({ ...ns, value: { sandbox: { setupCompleted: false } } })),
    })
    const describeCallsBefore = f.settingsDescribe.mock.calls.length
    f.setPresetProjection('default')
    f.setPresetProjection('mayfly-cloud')
    f.emitArgs('agent-preset/selected', f.options.hosts.current()!.ref.sessionId, 'mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.settingsDescribe).toHaveBeenCalledTimes(describeCallsBefore)
    expect(f.configOverlay()).toBeUndefined()

    // New Host generation (reconnect) allows one check again and opens onboarding
    f.reconnect()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeDefined()

    // Detaching closes open config overlay and removes preset/settings/credential listeners
    f.detach()
    expect(f.configOverlay()).toBeUndefined()
    expect(f.events.get('agent-preset/selected')?.size ?? 0).toBe(0)
    expect(f.events.get('settings/document-updated')?.size ?? 0).toBe(0)
    expect(f.events.get('credentials/reference-updated')?.size ?? 0).toBe(0)
  })

  it('opens onboarding when switching an active session into mayfly-cloud via projection or agent-preset/selected', async () => {
    const f = await fixture({
      initialPreset: 'default',
      credentialConfigured: true,
      initialSandboxSettings: { apiUrl: '', sandboxUrl: '', template: 'base' },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeUndefined()

    // Foreign session event is ignored
    f.emitArgs('agent-preset/selected', 'other-session', 'mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeUndefined()

    // Switching current session via agent-preset/selected triggers onboarding (even when key exists if default URL/template)
    f.emitArgs('agent-preset/selected', f.options.hosts.current()!.ref.sessionId, 'mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeDefined()
    expect(JSON.stringify(f.configOverlay()!.node)).toContain('Welcome to mayfly-cloud')
  })

  it('skips onboarding when setupCompleted, live sandboxId, custom configured endpoints, or blocking overlay exists', async () => {
    // 1. setupCompleted === true
    const done = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: false,
      initialSandboxSettings: { setupCompleted: true },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(done.configOverlay()).toBeUndefined()

    // 2. Live sandboxId != null
    const live = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: false,
      initialSandboxStatus: { sandboxId: 'sbx-live-99' },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(live.configOverlay()).toBeUndefined()

    // 3. Configured key + custom endpoint URL or custom template
    const custom = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: true,
      initialSandboxSettings: { apiUrl: 'http://127.0.0.1:30030', template: 'base' },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(custom.configOverlay()).toBeUndefined()

    // 4. mayfly.provider.onboarding already open
    const blocked = await fixture({ initialPreset: 'default', credentialConfigured: false })
    await vi.advanceTimersByTimeAsync(0)
    const providerOverlay = blocked.ctx.mayflyOverlays.open(
      { id: 'mayfly.provider.onboarding', presentation: 'editor', capturing: true },
      { kind: 'text', content: 'onboarding' },
    )
    blocked.setPresetProjection('mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    expect(blocked.configOverlay()).toBeUndefined()
    providerOverlay.close()

    // 5. Workspace already has .mayfly/sandbox.json (even with template: 'base') AND credential.configured === true -> skips
    const wsConfigured = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: true,
      initialSandboxSettings: { setupCompleted: false },
      initialSandboxStatus: {
        sandboxId: null,
        workspaceConfig: { template: 'base' },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(wsConfigured.configOverlay()).toBeUndefined()

    // 6. Workspace has .mayfly/sandbox.json with apiUrl/sandboxUrl AND credential.configured === true -> skips
    const wsEndpointConfigured = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: true,
      initialSandboxSettings: { setupCompleted: false },
      initialSandboxStatus: {
        sandboxId: null,
        workspaceConfig: { sandboxUrl: 'http://127.0.0.1:30080' },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(wsEndpointConfigured.configOverlay()).toBeUndefined()

    // 7. Workspace has .mayfly/sandbox.json BUT credential.configured === false -> opens onboarding with workspace values prefilled
    const wsMissingKey = await fixture({
      initialPreset: 'mayfly-cloud',
      credentialConfigured: false,
      initialSandboxSettings: { setupCompleted: false },
      initialSandboxStatus: {
        sandboxId: null,
        workspaceConfig: { template: 'team-custom-tpl' },
      },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(wsMissingKey.configOverlay()).toBeDefined()
    expect(JSON.stringify(wsMissingKey.configOverlay()!.node)).toContain('team-custom-tpl')
  })

  it('fences in-flight onboarding checks across detach, session change, and dispose, and cleans up on dispose', async () => {
    const f = await fixture({ initialPreset: 'default', credentialConfigured: false })
    await vi.advanceTimersByTimeAsync(0)

    const gate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(gate.promise)
    f.setPresetProjection('mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)

    // Dispose controller before async check settles
    f.stop()
    gate.resolve(good(f.getSettingsDoc()))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeUndefined()
    expect(f.events.get('agent-preset/selected')?.size ?? 0).toBe(0)
  })

  it('handles minimal Hosts without settings/credentials, disabled capability, runtime cancellation, and pre-open config fences', async () => {
    // 1. Minimal Host missing settings & credentials opens cleanly in readonly mode and guards unset/set
    const minimal = await fixture({ omitSettings: true, omitCredentials: true })
    minimal.capabilities.mockResolvedValueOnce(good({ features: [] }))
    await minimal.run('sandbox', 'config')
    const minimalOverlay = minimal.configOverlay()!
    expect(minimalOverlay).toBeDefined()
    expect(JSON.stringify(minimalOverlay.node)).toContain('Cloud sandbox capability is unavailable on this Host.')

    const minimalAct = async (event: MayflyUiActionEvent, signal = new AbortController().signal) => {
      const current = minimal.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, current.source, signal))
      prepared.publish()
      return prepared.reply
    }
    expect(await minimalAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'The external credential cannot be cleared here' })
    minimal.stop()
    await minimal.dispose()

    // 2. Host with settings missing mayfly namespace & omitCredentials -> credential source is read-only
    const sparse = await fixture({ omitCredentials: true })
    sparse.setSettingsDoc({ writable: true, hasDocument: false, namespaces: [] })
    await sparse.run('sandbox', 'config')
    const sparseAct = async (event: MayflyUiActionEvent, signal = new AbortController().signal) => {
      const current = sparse.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, current.source, signal))
      prepared.publish()
      return prepared.reply
    }
    expect(await sparseAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: sparse.configOverlay()!.source,
        forms: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, draftRevision: 1, fields: [{ id: 'apiKey', change: 'set', value: 'k' }] }],
      },
    })).toMatchObject({ kind: 'failed', message: 'The credential source is read-only' })

    // Non-activate/non-submit UI action event + client switch fence on runtime action
    expect(await sparseAct({
      kind: 'selection-accept',
      controlId: SANDBOX_CONFIG_TABS_ID,
      pagePath: [],
      selectedIds: [],
    })).toEqual({ kind: 'completed' })
    sparse.silentlyDeselect()
    expect(await sparseAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'wake',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'No interactive session is active' })
    sparse.stop()
    await sparse.dispose()

    // 3. Partial capability/sandboxStatus read failure, stale background refresh, save error before write, and clear-key error
    const f = await fixture({ credentialConfigured: true, writable: true, credentialWritable: true })
    f.sandboxStatus.mockRejectedValueOnce(new Error('transient status error'))
    await f.run('sandbox', 'config')
    const fAct = async (event: MayflyUiActionEvent, signal = new AbortController().signal) => {
      const current = f.configOverlay()!
      const prepared = await current.events.prepare(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, current.source, signal))
      prepared.publish()
      return prepared.reply
    }

    // Stale lower revision in background settings refresh is ignored
    const gate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(gate.promise)
    f.emitArgs('settings/document-updated', 'mayfly', 7)
    gate.resolve(good({
      ...f.getSettingsDoc(),
      namespaces: f.getSettingsDoc().namespaces.map(ns => ({ ...ns, revision: 3 })),
    }))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()!.source[0]).toEqual({ resourceId: 'mayfly', revision: 7 })

    // Workspace save-config failure before settingsWritten=true & clear-key failure
    f.sandboxAction.mockRejectedValueOnce(new Error('save-config down'))
    expect(await fAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: f.configOverlay()!.source,
        forms: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, draftRevision: 1, fields: [{ id: 'template', change: 'set', value: 'x' }] }],
      },
    })).toMatchObject({
      kind: 'failed',
      message: 'Sandbox configuration could not be saved: save-config down',
    })

    f.credentialsUnset.mockRejectedValueOnce(new Error('unset refused'))
    expect(await fAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'unset refused' })

    // Aborted signals mid-flight on save & skip cancel cleanly inside handlers
    const midAbort = new AbortController()
    const saveGate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(saveGate.promise)
    const pendingAbortedSave = f.configOverlay()!.definition.onEvent!.action!(
      {
        kind: 'submit',
        controlId: SANDBOX_CONFIG_ACTIONS_ID,
        pagePath: [],
        submission: {
          actionId: 'save',
          draftRevision: 1,
          source: f.configOverlay()!.source,
          forms: [],
        },
      },
      eventCtx(SANDBOX_CONFIG_OVERLAY_ID, f.configOverlay()!.source, midAbort.signal),
    )
    midAbort.abort()
    saveGate.resolve(good(f.getSettingsDoc()))
    expect(await pendingAbortedSave).toEqual({ kind: 'cancelled' })

    // Host disconnect closes config overlay
    f.setConnection('disconnected', true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeUndefined()

    // Reconnect and check blocking config overlay prevents auto-popup onboarding
    f.setConnection('connected', true)
    await f.run('sandbox', 'config')
    f.setPresetProjection('mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    expect(JSON.stringify(f.configOverlay()!.node)).not.toContain('Welcome to mayfly-cloud')

    // credentials.describe missing E2B_API_KEY entry, and writable=true without set/unset methods
    Object.assign(f.client.remote, {
      credentials: {
        describe: vi.fn(async () => good({})),
        set: vi.fn(async () => good(undefined)),
      },
    })
    f.ctx.mayflyOverlays.close(SANDBOX_CONFIG_OVERLAY_ID)
    await f.run('sandbox', 'config')
    expect(await fAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'The external credential cannot be cleared here' })

    Object.assign(f.client.remote, {
      credentials: {
        describe: vi.fn(async () => good({ E2B_API_KEY: { configured: true, writable: true } })),
      },
    })
    expect(await fAct({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: f.configOverlay()!.source,
        forms: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, draftRevision: 1, fields: [{ id: 'apiKey', change: 'set', value: 'secret-k' }] }],
      },
    })).toMatchObject({ kind: 'failed', message: 'Credential management is unavailable on this Host' })
    expect(await fAct({
      kind: 'activate',
      controlId: SANDBOX_RUNTIME_ACTIONS_ID,
      actionId: 'clear-key',
      pagePath: [],
    })).toMatchObject({ kind: 'failed', message: 'Credential management is unavailable on this Host' })
  })

  it('fences aborted commands, runtime actions, manual refresh, and mid-flight onboarding overlays cleanly', async () => {
    const f = await fixture({ initialPreset: 'default', credentialConfigured: false })
    await vi.advanceTimersByTimeAsync(0)

    // 1. Pre-aborted /sandbox config does not read settings or open panel
    const preAborted = new AbortController()
    preAborted.abort()
    const describesBefore = f.settingsDescribe.mock.calls.length
    await f.run('sandbox', 'config', preAborted.signal)
    expect(f.settingsDescribe).toHaveBeenCalledTimes(describesBefore)
    expect(f.configOverlay()).toBeUndefined()

    // 2. Command fences across capabilities probe in /sandbox status and /sandbox wake
    const statusCapGate = Promise.withResolvers<unknown>()
    f.capabilities.mockReturnValueOnce(statusCapGate.promise)
    const pendingStatus = f.run('sandbox', 'status')
    f.silentlyDeselect()
    statusCapGate.resolve(good({ features: ['sandbox'] }))
    await pendingStatus
    expect(f.options.notice.set).not.toHaveBeenCalled()
    f.select(true)

    const wakeCapGate = Promise.withResolvers<unknown>()
    f.capabilities.mockReturnValueOnce(wakeCapGate.promise)
    const pendingWake = f.run('sandbox', 'wake')
    f.silentlyDeselect()
    wakeCapGate.resolve(good({ features: ['sandbox'] }))
    await pendingWake
    expect(f.sandboxAction).not.toHaveBeenCalled()
    f.select(true)
    await vi.advanceTimersByTimeAsync(0)

    // 3. sandboxStatus failure during config panel open falls back to status: null without failing open
    f.sandboxStatus.mockRejectedValueOnce(new Error('status endpoint flaky'))
    await f.run('sandbox', 'config')
    expect(f.configOverlay()).toBeDefined()
    expect(JSON.stringify(f.configOverlay()!.node)).toContain('Cloud sandbox status is currently unavailable.')

    const callRaw = (event: MayflyUiActionEvent, signal: AbortSignal) =>
      f.configOverlay()!.definition.onEvent!.action!(event, eventCtx(SANDBOX_CONFIG_OVERLAY_ID, f.configOverlay()!.source, signal))

    // 4. Aborted manual refresh while pending -> cancelled; rejected refresh after abort -> cancelled
    const refreshAbort = new AbortController()
    const refreshGate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(refreshGate.promise)
    const pendingRefresh = callRaw({ kind: 'activate', controlId: SANDBOX_RUNTIME_ACTIONS_ID, actionId: 'refresh', pagePath: [] }, refreshAbort.signal)
    refreshAbort.abort()
    refreshGate.resolve(good(f.getSettingsDoc()))
    expect(await pendingRefresh).toEqual({ kind: 'cancelled' })

    const refreshFailAbort = new AbortController()
    const refreshFailGate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(refreshFailGate.promise)
    const pendingFailedRefresh = callRaw({ kind: 'activate', controlId: SANDBOX_RUNTIME_ACTIONS_ID, actionId: 'refresh', pagePath: [] }, refreshFailAbort.signal)
    refreshFailAbort.abort()
    refreshFailGate.reject(new Error('network reset'))
    expect(await pendingFailedRefresh).toEqual({ kind: 'cancelled' })

    // 5. Runtime action failure & reconnect fence mid-action
    f.sandboxAction.mockRejectedValueOnce(new Error('wake transport error'))
    expect(await callRaw({ kind: 'activate', controlId: SANDBOX_RUNTIME_ACTIONS_ID, actionId: 'wake', pagePath: [] }, new AbortController().signal))
      .toMatchObject({ kind: 'failed', message: 'wake transport error' })

    const actionGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(actionGate.promise)
    const pendingAction = callRaw({ kind: 'activate', controlId: SANDBOX_RUNTIME_ACTIONS_ID, actionId: 'wake', pagePath: [] }, new AbortController().signal)
    await vi.advanceTimersByTimeAsync(0)
    f.reconnect()
    actionGate.resolve(good({ action: 'wake', status: statusOf(), message: 'late wake' }))
    expect(await pendingAction).toEqual({ kind: 'cancelled' })
    expect(f.configOverlay()).toBeUndefined()

    // 6. Mid-flight onboarding check canceled by blocking overlay appearing while snapshot read is pending
    f.ctx.mayflyOverlays.close(SANDBOX_CONFIG_OVERLAY_ID)
    const onboardGate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(onboardGate.promise)
    f.setPresetProjection('mayfly-cloud')
    await vi.advanceTimersByTimeAsync(0)
    const blocker = f.ctx.mayflyOverlays.open(
      { id: 'mayfly.provider.onboarding', presentation: 'editor', capturing: true },
      { kind: 'text', content: 'opened concurrently' },
    )
    onboardGate.resolve(good(f.getSettingsDoc()))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.configOverlay()).toBeUndefined()
    blocker.close()

    // 7. Skip, clear-key, and save aborted mid-flight cancel cleanly
    await f.run('sandbox', 'config')
    const skipAbort = new AbortController()
    const skipGate = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(skipGate.promise)
    const pendingSkip = callRaw({ kind: 'activate', controlId: SANDBOX_CONFIG_ACTIONS_ID, actionId: 'skip', pagePath: [] }, skipAbort.signal)
    skipAbort.abort()
    skipGate.resolve(good(f.getSettingsDoc()))
    expect(await pendingSkip).toEqual({ kind: 'cancelled' })

    const clearAbort = new AbortController()
    const clearGate = Promise.withResolvers<unknown>()
    f.credentialsUnset.mockReturnValueOnce(clearGate.promise)
    f.setCredentialState(true, true)
    const pendingClearAbort = callRaw({ kind: 'activate', controlId: SANDBOX_RUNTIME_ACTIONS_ID, actionId: 'clear-key', pagePath: [] }, clearAbort.signal)
    await vi.advanceTimersByTimeAsync(0)
    clearAbort.abort()
    clearGate.resolve(good(undefined))
    expect(await pendingClearAbort).toEqual({ kind: 'cancelled' })

    const mutateAbort = new AbortController()
    const mutateGate = Promise.withResolvers<RemoteResult<MayflySandboxActionResult>>()
    f.sandboxAction.mockReturnValueOnce(mutateGate.promise)
    const pendingMutateAbort = callRaw({
      kind: 'submit',
      controlId: SANDBOX_CONFIG_ACTIONS_ID,
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: f.configOverlay()!.source,
        forms: [{ ...SANDBOX_CONNECTION_FORM_ADDRESS, draftRevision: 1, fields: [{ id: 'template', change: 'set', value: 'mid-abort' }] }],
      },
    }, mutateAbort.signal)
    await vi.advanceTimersByTimeAsync(0)
    mutateAbort.abort()
    mutateGate.resolve(good({
      action: 'save-config',
      status: statusOf({ workspaceConfig: { template: 'mid-abort' } }),
      message: 'saved',
    }))
    expect(await pendingMutateAbort).toEqual({ kind: 'cancelled' })
  })

  it('supports /swarm command (prompt, attachments, sessionless startupSwarm, bare, on [title], off, status, errors, and cancellation)', async () => {
    const empty = await fixture({ selected: false })
    await empty.run('swarm', '')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('No session is active', 'error')
    await empty.run('swarm', 'status')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('No session is active', 'error')
    await empty.run('swarm', 'refactor auth')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('No session is active', 'error')

    // Sessionless startupSwarm toggles on/off/status cleanly
    let pendingSwarm = false
    Object.assign(empty.options, {
      startupSwarm: {
        pending: () => pendingSwarm,
        set: (enabled: boolean) => { pendingSwarm = enabled },
      },
    })
    await empty.run('swarm', 'on')
    expect(pendingSwarm).toBe(true)
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('Swarm mode on for the next session', 'info')
    await empty.run('swarm', 'status')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('Swarm mode on for the next session', 'info')
    await empty.run('swarm', 'off')
    expect(pendingSwarm).toBe(false)
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('Swarm mode off for the next session', 'info')
    await empty.run('swarm', 'status')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('No session is active', 'error')

    // Sessionless /swarm <prompt> auto-creates a session, prepares Swarm, enables it, and sends the prompt
    const ensureSession = vi.fn(async () => {
      empty.select(true)
      const sel = empty.options.hosts.current()!
      Object.assign(sel.binding.session, { prompt: empty.promptMock })
      return sel
    })
    const preparePrompt = vi.fn(async () => {})
    Object.assign(empty.options, { ensureSession, preparePrompt })
    empty.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await empty.run('swarm', 'audit auth and payment modules in parallel')
    expect(ensureSession).toHaveBeenCalledOnce()
    expect(preparePrompt).toHaveBeenCalledWith(expect.anything(), expect.any(AbortSignal), 'swarm')
    expect(empty.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'configure-swarm', swarmEnabled: true },
      expect.any(AbortSignal),
    )
    expect(empty.promptMock).toHaveBeenLastCalledWith(
      [{ type: 'text', text: 'audit auth and payment modules in parallel' }],
      'queue',
      expect.any(AbortSignal),
    )

    // Sessionless /swarm <prompt> error & stale selection fences
    empty.select(false)
    ensureSession.mockRejectedValueOnce(new Error('create failed'))
    await empty.run('swarm', 'fail create')
    expect(empty.options.notice.set).toHaveBeenLastCalledWith('create failed', 'error')
    ensureSession.mockImplementationOnce(async () => {
      const sel = empty.options.hosts.current()
      return sel ?? ({ ref: { host: empty.client.key, sessionId: 'ghost' }, client: empty.client, binding: {} } as never)
    })
    await empty.run('swarm', 'raced selection')
    expect(preparePrompt).toHaveBeenCalledTimes(1)

    const f = await fixture({ selected: true })

    // Attachments rejected on non-prompt subcommands, accepted on /swarm <prompt> and bare /swarm
    const attachment = { type: 'file' as const, receiptId: 'r-1' }
    await f.options.commands.execute('swarm', 'on', new AbortController().signal, [attachment])
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Attachments only accompany a prompt: /swarm <prompt>', 'error')

    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await f.options.commands.execute('swarm', 'review attached file', new AbortController().signal, [attachment])
    expect(f.promptMock).toHaveBeenLastCalledWith(
      [attachment, { type: 'text', text: 'review attached file' }],
      'queue',
      expect.any(AbortSignal),
    )

    // Bare /swarm with attachment sends attachment-only prompt
    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await f.options.commands.execute('swarm', '', new AbortController().signal, [attachment])
    expect(f.promptMock).toHaveBeenLastCalledWith([attachment], 'queue', expect.any(AbortSignal))

    // Prompt error surfaces cleanly
    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    f.promptMock.mockResolvedValueOnce(bad('prompt rejected'))
    await f.run('swarm', 'do parallel work')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('prompt rejected', 'error')

    f.capabilities.mockResolvedValueOnce(good({ features: [] }))
    await f.run('swarm', 'on')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(expect.stringContaining('sandbox is unavailable'), 'error')

    // Bare /swarm and /swarm on <title> dispatch configure-swarm
    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await f.run('swarm', '')
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'configure-swarm', swarmEnabled: true },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Swarm Mode enabled for session', 'info')

    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await f.run('swarm', 'on   ')
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'configure-swarm', swarmEnabled: true },
      expect.any(AbortSignal),
    )

    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true }),
      message: 'Swarm Mode enabled for session',
    }))
    await f.run('swarm', 'on Alpha Team')
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'configure-swarm', swarmEnabled: true, swarmTitle: 'Alpha Team' },
      expect.any(AbortSignal),
    )

    // /swarm status reports enabled vs disabled
    f.sandboxStatus.mockResolvedValueOnce(good(statusOf({ enabled: false, state: 'cold', sandboxId: null, swarmEnabled: true })))
    await f.run('swarm', 'status')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Swarm Mode: enabled', 'info')

    f.sandboxStatus.mockResolvedValueOnce(good(statusOf({ enabled: false, state: 'cold', sandboxId: null })))
    await f.run('swarm', 'status')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Swarm Mode: disabled', 'info')

    // /swarm off disables Swarm Mode
    f.sandboxAction.mockResolvedValueOnce(good({
      action: 'configure-swarm',
      status: statusOf({ enabled: false, state: 'cold', sandboxId: null }),
      message: 'Swarm Mode disabled for session',
    }))
    await f.run('swarm', 'off')
    expect(f.sandboxAction).toHaveBeenLastCalledWith(
      { sessionId: 'session', action: 'configure-swarm', swarmEnabled: false },
      expect.any(AbortSignal),
    )
    expect(f.options.notice.set).toHaveBeenLastCalledWith('Swarm Mode disabled for session', 'info')

    // Minimal preset refusal surfaces Host error message
    f.sandboxAction.mockResolvedValueOnce(
      bad('Swarm Mode is not supported on preset "minimal" because subagent delegation is disabled.') as unknown as RemoteResult<MayflySandboxActionResult>,
    )
    await f.run('swarm', 'on')
    expect(f.options.notice.set).toHaveBeenLastCalledWith(
      expect.stringContaining('preset "minimal"'),
      'error',
    )

    // Readonly view and pre-aborted signal
    f.setAccess('readonly')
    await f.run('swarm', 'on')
    expect(f.options.notice.set).toHaveBeenLastCalledWith('This conversation is read-only', 'error')

    const aborted = new AbortController()
    aborted.abort()
    await f.options.commands.execute('swarm', 'on', aborted.signal)
  })
})
