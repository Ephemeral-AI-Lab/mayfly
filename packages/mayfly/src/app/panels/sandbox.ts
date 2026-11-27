/**
 * Readonly cloud sandbox status badge, summary, import/export confirmation
 * panels, and interactive configuration panel.
 *
 * @module @ephemeral-ai/mayfly/app/panels/sandbox
 */

import type {
  MayflySandboxExportFileDiff,
  MayflySandboxExportPreview,
  MayflySandboxImportPreview,
  MayflySandboxStatus,
} from '@ephemeral-ai/mayfly-host/types'
import {
  DECISION_NO,
  DECISION_YES,
  panel,
  tabs,
  ui,
  type MayflyActionItem,
  type MayflyField,
  type MayflyFormAddress,
  type MayflyStatusNode,
  type MayflyTone,
  type MayflyTranslate,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import { SHED, shedNode } from '../../transcript/status-shed.ts'

/** Overlay id for the cloud sandbox import conflict confirmation surface. */
export const SANDBOX_IMPORT_OVERLAY_ID = 'mayfly.sandbox.import'
/** Action bar control identifier inside the sandbox import confirmation surface. */
export const SANDBOX_IMPORT_ACTIONS_ID = 'sandbox-import-actions'
/** Overlay id for the cloud sandbox export confirmation surface. */
export const SANDBOX_EXPORT_OVERLAY_ID = 'mayfly.sandbox.export'
/** Action bar control identifier inside the sandbox export confirmation surface. */
export const SANDBOX_EXPORT_ACTIONS_ID = 'sandbox-export-actions'
/** Overlay id for the cloud sandbox destroy confirmation surface. */
export const SANDBOX_DESTROY_OVERLAY_ID = 'mayfly.sandbox.destroy'
/** Action bar control identifier inside the sandbox destroy confirmation surface. */
export const SANDBOX_DESTROY_ACTIONS_ID = 'sandbox-destroy-actions'
/** Overlay id for the interactive cloud sandbox configuration panel. */
export const SANDBOX_CONFIG_OVERLAY_ID = 'mayfly.sandbox.config'
/** Tabs control id inside the cloud sandbox configuration panel. */
export const SANDBOX_CONFIG_TABS_ID = 'sandbox-config-pages'
/** Form id on the Connection tab. */
export const SANDBOX_CONNECTION_FORM_ID = 'sandbox-connection'
/** Form id on the Lifecycle tab. */
export const SANDBOX_LIFECYCLE_FORM_ID = 'sandbox-lifecycle'
/** Action bar id on the Status tab. */
export const SANDBOX_RUNTIME_ACTIONS_ID = 'sandbox-runtime-actions'
/** Footer action bar id on the configuration panel. */
export const SANDBOX_CONFIG_ACTIONS_ID = 'sandbox-config-actions'

/** Full form address for the Connection tab form. */
export const SANDBOX_CONNECTION_FORM_ADDRESS: MayflyFormAddress = {
  pagePath: [{ controlId: SANDBOX_CONFIG_TABS_ID, itemId: 'connection' }],
  formId: SANDBOX_CONNECTION_FORM_ID,
}

/** Full form address for the Lifecycle tab form. */
export const SANDBOX_LIFECYCLE_FORM_ADDRESS: MayflyFormAddress = {
  pagePath: [{ controlId: SANDBOX_CONFIG_TABS_ID, itemId: 'lifecycle' }],
  formId: SANDBOX_LIFECYCLE_FORM_ID,
}

/** Tab identifiers inside {@link sandboxConfigPanelNode}. */
export type SandboxConfigTabId = 'connection' | 'lifecycle' | 'status'

/** Non-secret cloud sandbox configuration values persisted in `mayfly.sandbox`. */
export interface SandboxConfigSettings {
  readonly apiUrl: string
  readonly sandboxUrl: string
  readonly domain: string
  readonly template: string
  readonly idlePauseMs: number
  readonly approvalHoldTimeoutMs: number
  readonly loopImageSizeGb: number
  readonly setupCompleted: boolean
}

/** Redacted `E2B_API_KEY` credential status presented in the config panel. */
export interface SandboxConfigCredentialView {
  readonly configured: boolean
  readonly writable: boolean
}

/** Readonly view model consumed by {@link sandboxConfigPanelNode}. */
export interface SandboxConfigPanelView {
  readonly activeTab?: SandboxConfigTabId | undefined
  readonly onboarding: boolean
  readonly writable: boolean
  readonly canSaveWorkspaceConfig?: boolean | undefined
  readonly workspaceConfigPath?: string | null | undefined
  readonly hostRoot?: string | null | undefined
  readonly settings: SandboxConfigSettings
  readonly credential: SandboxConfigCredentialView
  readonly status: MayflySandboxStatus | null | undefined
  readonly canRunSessionActions: boolean
  readonly hasInteractiveSession?: boolean | undefined
  readonly sandboxCapable?: boolean | undefined
}

/** Format a published LayerFS layer identifier as `main@L<n>`. */
export function formatPublishedLayerTag(publishedLayer: string | null): string | undefined {
  if (publishedLayer === null) return undefined
  const raw = publishedLayer.trim()
  if (raw === '') return undefined
  if (raw.startsWith('main@')) return raw
  const normalized = /^l\d+$/iu.test(raw)
    ? `L${raw.slice(1)}`
    : /^\d+$/u.test(raw)
      ? `L${raw}`
      : /^[0-9a-f]{12,}$/iu.test(raw)
        ? `L${raw.slice(0, 8)}`
        : raw
  return `main@${normalized}`
}

function baseStateLabel(state: MayflySandboxStatus['state']): string {
  switch (state) {
    case 'running':
      return '☁ active'
    case 'waking':
      return '↻ waking'
    case 'pausing':
      return '☾ pausing'
    case 'paused':
      return '☾ paused ($0)'
    case 'failed':
      return '☁ failed'
    case 'cold':
    case 'disposed':
      return ''
  }
}

function badgeTone(state: MayflySandboxStatus['state']): MayflyTone {
  switch (state) {
    case 'running':
      return 'accent'
    case 'waking':
    case 'pausing':
      return 'warning'
    case 'failed':
      return 'danger'
    case 'paused':
    case 'cold':
    case 'disposed':
      return 'muted'
  }
}

/**
 * Format the footer badge text for a Session's cloud sandbox.
 * Inactive or cold sandboxes return `''` so they occupy zero footer width.
 */
export function formatSandboxBadge(status: MayflySandboxStatus): string {
  if (!status.enabled) return ''
  const base = baseStateLabel(status.state)
  if (base === '') return ''
  const layer = formatPublishedLayerTag(status.publishedLayer)
  return layer === undefined ? base : `${base} · ${layer}`
}

/** Build the footer status node with responsive shedding ranks. */
export function buildSandboxStatusNode(status: MayflySandboxStatus | null | undefined): MayflyStatusNode | null {
  if (status === undefined || status === null || !status.enabled) return null
  const base = baseStateLabel(status.state)
  if (base === '') return null
  const tone = badgeTone(status.state)
  const layer = formatPublishedLayerTag(status.publishedLayer)
  if (layer === undefined) {
    return shedNode({ kind: 'text', content: base, tone }, [{ rank: SHED.git, node: null }])
  }
  return shedNode(
    { kind: 'text', content: `${base} · ${layer}`, tone },
    [
      { rank: SHED.effort, node: { kind: 'text', content: base, tone } },
      { rank: SHED.git, node: null },
    ],
  )
}

/** Format a concise single-line notification summary for `/sandbox [status]`. */
export function formatSandboxStatusSummary(status: MayflySandboxStatus, t: MayflyTranslate): string {
  if (!status.enabled) return t('Cloud sandbox is not active for this session')
  const stateText = status.state === 'cold'
    ? t('☁ cold')
    : status.state === 'disposed'
      ? t('☁ disposed')
      : formatSandboxBadge(status)
  const parts: string[] = [stateText]
  if (status.state === 'cold' || status.state === 'disposed') {
    const layer = formatPublishedLayerTag(status.publishedLayer)
    if (layer !== undefined) parts.push(layer)
  }
  if (status.currentBranch !== null) {
    parts.push(t('branch {branch}', { branch: status.currentBranch }))
  }
  if (status.storageTier !== null) {
    parts.push(status.storageTier)
  }
  if (status.activeLeases > 0) {
    parts.push(t('{count} active lease(s)', { count: status.activeLeases }))
  }
  if (status.lastError !== null) {
    parts.push(status.lastError)
  }
  return parts.join(' · ')
}

function formatStatusState(status: MayflySandboxStatus, t: MayflyTranslate): string {
  const base = status.state === 'cold'
    ? t('☁ cold')
    : status.state === 'disposed'
      ? t('☁ disposed')
      : baseStateLabel(status.state)
  return status.enabled ? base : `${base} (${t('inactive')})`
}

function buildStatusFieldsNode(
  view: SandboxConfigPanelView,
  t: MayflyTranslate,
): MayflyUiNode {
  const status = view.status
  if (status === undefined || status === null) {
    const message = view.sandboxCapable === false
      ? t('Cloud sandbox capability is unavailable on this Host.')
      : view.hasInteractiveSession === false
        ? t('No interactive session is active. Start or select a session to inspect or control its cloud sandbox.')
        : t('Cloud sandbox status is currently unavailable.')
    return ui.text(message, { tone: 'muted', overflow: 'wrap' })
  }
  const hostRoot = status.hostRoot ?? view.hostRoot ?? null
  const rows: MayflyField[] = [
    { label: t('State'), value: [{ text: formatStatusState(status, t), tone: badgeTone(status.state) }] },
    ...(hostRoot !== null && hostRoot !== ''
      ? [{ label: t('Workspace'), value: [{ text: hostRoot }] }]
      : []),
    { label: t('Sandbox ID'), value: [{ text: status.sandboxId ?? t('(none)') }] },
    { label: t('Branch'), value: [{ text: status.currentBranch ?? t('(none)') }] },
    { label: t('Published layer'), value: [{ text: formatPublishedLayerTag(status.publishedLayer) ?? t('(none)') }] },
    { label: t('Storage tier'), value: [{ text: status.storageTier ?? t('(none)') }] },
    { label: t('Active leases'), value: [{ text: String(status.activeLeases) }] },
    ...(status.lastError !== null && status.lastError !== ''
      ? [{ label: t('Last error'), value: [{ text: status.lastError, tone: 'danger' as const }] }]
      : []),
  ]
  return ui.fields(rows)
}

/**
 * Build the renderer-neutral tabbed cloud sandbox configuration and runtime
 * status panel.
 */
export function sandboxConfigPanelNode(
  view: SandboxConfigPanelView,
  t: MayflyTranslate,
): MayflyUiNode {
  const workspaceConfigPath = view.workspaceConfigPath ?? view.status?.workspaceConfigPath ?? null
  const hasWorkspaceScope = workspaceConfigPath !== null && workspaceConfigPath !== ''
  const fieldsEditable = (view.canSaveWorkspaceConfig ?? (hasWorkspaceScope && view.canRunSessionActions)) || view.writable

  const connectionPage = ui.stack.column([
    ...(view.onboarding
      ? [
          ui.text(
            t('Welcome to mayfly-cloud cloud sandbox mode. Enter your E2B_API_KEY and optional custom endpoint URLs below, or Skip to configure later via /sandbox.'),
            { tone: 'accent', overflow: 'wrap' },
          ),
        ]
      : []),
    ui.fields([
      {
        label: t('Scope'),
        value: [{
          text: hasWorkspaceScope
            ? t('Workspace: {path}', { path: workspaceConfigPath })
            : t('Host defaults'),
        }],
      },
      { label: t('Credential'), value: [{ text: 'E2B_API_KEY' }] },
      {
        label: t('Status'),
        value: [{
          text: t(view.credential.configured ? 'Configured' : 'Not configured'),
          tone: view.credential.configured ? 'success' : 'warning',
        }],
      },
    ]),
    ui.form({
      id: SANDBOX_CONNECTION_FORM_ID,
      fields: [
        {
          kind: 'secret',
          id: 'apiKey',
          label: t('API key'),
          value: '',
          placeholder: view.credential.configured ? t('Leave unchanged') : t('Paste E2B_API_KEY'),
          disabled: !view.credential.writable,
        },
        {
          kind: 'input',
          id: 'template',
          label: t('Template'),
          value: view.settings.template,
          placeholder: 'base',
          disabled: !fieldsEditable,
        },
        {
          kind: 'input',
          id: 'domain',
          label: t('Domain'),
          value: view.settings.domain,
          placeholder: 'e2b.app',
          disabled: !fieldsEditable,
        },
        {
          kind: 'input',
          id: 'apiUrl',
          label: t('API URL'),
          value: view.settings.apiUrl,
          placeholder: t('Optional: http://127.0.0.1:30030'),
          disabled: !fieldsEditable,
        },
        {
          kind: 'input',
          id: 'sandboxUrl',
          label: t('Sandbox URL'),
          value: view.settings.sandboxUrl,
          placeholder: t('Optional: http://127.0.0.1:30080'),
          disabled: !fieldsEditable,
        },
      ],
    }),
  ], { gap: 1 })

  const lifecyclePage = ui.stack.column([
    ui.form({
      id: SANDBOX_LIFECYCLE_FORM_ID,
      fields: [
        {
          kind: 'input',
          id: 'idlePauseSec',
          label: t('Idle pause (seconds)'),
          value: String(Math.round(view.settings.idlePauseMs / 1000)),
          disabled: !fieldsEditable,
        },
        {
          kind: 'input',
          id: 'approvalHoldTimeoutSec',
          label: t('Approval hold timeout (seconds)'),
          value: String(Math.round(view.settings.approvalHoldTimeoutMs / 1000)),
          disabled: !fieldsEditable,
        },
        {
          kind: 'input',
          id: 'loopImageSizeGb',
          label: t('Storage image size (GB)'),
          value: String(view.settings.loopImageSizeGb),
          disabled: !fieldsEditable,
        },
      ],
    }),
    ui.text(
      t('Sandboxes automatically pause after idle timeout ($0 compute while paused) and retain workspace state in LayerFS storage of the configured GB size.'),
      { tone: 'muted', overflow: 'wrap' },
    ),
  ], { gap: 1 })

  const statusPage = ui.stack.column([
    buildStatusFieldsNode(view, t),
    ui.actions({
      id: SANDBOX_RUNTIME_ACTIONS_ID,
      items: [
        { id: 'wake', label: t('Wake'), hintLabel: t('wake'), key: 'w', disabled: !view.canRunSessionActions },
        { id: 'pause', label: t('Pause'), hintLabel: t('pause'), key: 'p', disabled: !view.canRunSessionActions },
        { id: 'import', label: t('Import'), hintLabel: t('import'), key: 'i', disabled: !view.canRunSessionActions },
        { id: 'export', label: t('Export'), hintLabel: t('export'), key: 'e', disabled: !view.canRunSessionActions },
        { id: 'rebuild', label: t('Rebuild'), hintLabel: t('rebuild'), key: 'b', disabled: !view.canRunSessionActions },
        {
          id: 'destroy',
          label: t('Destroy'),
          hintLabel: t('destroy'),
          key: 'd',
          intent: 'danger',
          disabled: !view.canRunSessionActions,
          confirm: {
            title: t('Destroy cloud sandbox and persisted snapshot?'),
            detail: t('Destroying deletes the cloud sandbox and its paused snapshot (clearing .mayfly/sandbox.state.json) while keeping .mayfly/sandbox.json so the next run recreates from workspace config.'),
            confirmLabel: t('Destroy'),
            tone: 'danger',
          },
        },
        {
          id: 'clear-key',
          label: t('Clear API key'),
          hintLabel: t('clear key'),
          key: 'k',
          intent: 'danger',
          disabled: !view.credential.writable || !view.credential.configured,
          confirm: t('Clear the stored E2B_API_KEY credential?'),
        },
        { id: 'refresh', label: t('Refresh'), hintLabel: t('refresh'), semantic: 'refresh' },
      ],
    }),
  ], { gap: 1 })

  const footerItems: MayflyActionItem[] = [
    {
      id: 'save',
      label: t('Save'),
      hintLabel: t('save'),
      semantic: 'save',
      intent: 'primary',
      submit: [SANDBOX_CONNECTION_FORM_ADDRESS, SANDBOX_LIFECYCLE_FORM_ADDRESS],
      disabled: !fieldsEditable && !view.credential.writable,
    },
    ...(view.onboarding
      ? [
          {
            id: 'skip',
            label: t('Skip'),
            hintLabel: t('skip'),
            key: 'shift+s',
          },
        ]
      : []),
  ]

  return panel({
    title: t(view.onboarding ? 'Cloud Sandbox Setup' : 'Cloud Sandbox'),
    escapeLabel: 'close',
    body: tabs({
      tabs: {
        id: SANDBOX_CONFIG_TABS_ID,
        activeId: view.activeTab ?? 'connection',
        hintLabel: 'tabs',
        items: [
          { id: 'connection', label: t('Connection') },
          { id: 'lifecycle', label: t('Lifecycle') },
          { id: 'status', label: t('Status') },
        ],
      },
      pages: {
        connection: connectionPage,
        lifecycle: lifecyclePage,
        status: statusPage,
      },
    }),
    footer: ui.actions({
      id: SANDBOX_CONFIG_ACTIONS_ID,
      items: footerItems,
    }),
  })
}

const MAX_PREVIEW_FILE_ROWS = 80
const MAX_PATCH_LINES = 60
const MAX_PATCH_CHARS = 4_000

function diffPrefix(status: MayflySandboxExportFileDiff['status']): string {
  switch (status) {
    case 'added':
      return '+'
    case 'modified':
      return '~'
    case 'deleted':
      return '-'
  }
}

function diffTone(status: MayflySandboxExportFileDiff['status']): MayflyTone {
  switch (status) {
    case 'added':
      return 'success'
    case 'modified':
      return 'warning'
    case 'deleted':
      return 'danger'
  }
}

function patchLineTone(line: string): MayflyTone {
  if (line.startsWith('@@')) return 'accent'
  if (
    line.startsWith('--- ')
    || line.startsWith('+++ ')
    || line.startsWith('diff ')
    || line.startsWith('index ')
    || line.startsWith('Binary files ')
  ) {
    return 'muted'
  }
  if (line.startsWith('+')) return 'success'
  if (line.startsWith('-')) return 'danger'
  return 'default'
}

function buildBoundedPatchNodes(patch: string, t: MayflyTranslate): readonly MayflyUiNode[] {
  if (patch.trim() === '') return []
  const normalized = patch.replace(/\r\n?/gu, '\n')
  const codePoints = Array.from(normalized)
  let truncated = false
  let charBounded = normalized
  if (codePoints.length > MAX_PATCH_CHARS) {
    truncated = true
    charBounded = codePoints.slice(0, MAX_PATCH_CHARS).join('')
  }
  const rawLines = charBounded.split('\n')
  if (!truncated && rawLines.length > 1 && rawLines.at(-1) === '') {
    rawLines.pop()
  }
  let lines = rawLines
  if (rawLines.length > MAX_PATCH_LINES) {
    truncated = true
    lines = rawLines.slice(0, MAX_PATCH_LINES)
  }
  const nodes: MayflyUiNode[] = [ui.divider({ tone: 'muted' })]
  for (const line of lines) {
    nodes.push(
      ui.text(line === '' ? ' ' : line, {
        tone: patchLineTone(line),
        overflow: 'wrap',
      }),
    )
  }
  if (truncated) {
    nodes.push(ui.text(t('... [diff preview truncated]'), { tone: 'muted', overflow: 'wrap' }))
  }
  return nodes
}

function isExportConflict(
  file: MayflySandboxExportFileDiff,
  conflictSet: ReadonlySet<string>,
): boolean {
  return file.disposition === 'conflict' || conflictSet.has(file.path)
}

/**
 * Build the Yes/No confirmation surface before exporting cloud sandbox files
 * to the local Host workspace. `No` receives initial focus and `Esc` cancels.
 */
export function sandboxExportConfirmNode(
  preview: MayflySandboxExportPreview,
  t: MayflyTranslate,
): MayflyUiNode {
  const isPathsMode = preview.mode === 'paths'
  const branch = typeof preview.branch === 'string' && preview.branch.trim() !== ''
    ? preview.branch.trim()
    : undefined
  const targetPath = typeof preview.targetDir === 'string' && preview.targetDir.trim() !== ''
    ? `${preview.hostRoot.replace(/\/+$/u, '')}/${preview.targetDir.trim()}`
    : preview.hostRoot
  const baseSummary = isPathsMode
    ? branch !== undefined
      ? t('Paths from {branch} · Target: {path} · {count} file(s)', {
          branch,
          path: targetPath,
          count: preview.files.length,
        })
      : t('Target: {path} · {count} file(s)', {
          path: targetPath,
          count: preview.files.length,
        })
    : branch !== undefined
      ? t('Branch: {branch} · Target: {path} · {count} changed file(s)', {
           branch,
          path: targetPath,
          count: preview.files.length,
        })
      : t('Target: {path} · {count} changed file(s)', {
          path: targetPath,
          count: preview.files.length,
        })
  const unchangedCount = preview.unchangedCount ?? 0
  const summaryText = unchangedCount > 0
    ? `${baseSummary} · ${t('{count} unchanged', { count: unchangedCount })}`
    : baseSummary

  const conflictSet = new Set(preview.conflicts ?? [])
  const detectedConflicts = preview.files.filter(file => isExportConflict(file, conflictSet)).length
  const conflictCount = Math.max(preview.conflictCount ?? 0, conflictSet.size, detectedConflicts)
  const overwriteCount = preview.overwriteCount ?? 0
  const warningMessages: string[] = []
  if (conflictCount > 0) {
    warningMessages.push(
      t('{count} file(s) changed on both Host and Sandbox (conflict); confirming will overwrite local changes.', {
        count: conflictCount,
      }),
    )
  }
  if (!isPathsMode && preview.localDirty) {
    warningMessages.push(
      t('Local workspace has uncommitted Git changes; exporting overwrites matching files.'),
    )
  }
  if (overwriteCount > 0) {
    warningMessages.push(
      t('{count} existing local file(s) will be overwritten.', { count: overwriteCount }),
    )
  }
  const dangerIntent = warningMessages.length > 0

  const orderedFiles = [
    ...preview.files.filter(file => isExportConflict(file, conflictSet)),
    ...preview.files.filter(file => !isExportConflict(file, conflictSet)),
  ]
  const visibleFiles = orderedFiles.slice(0, MAX_PREVIEW_FILE_ROWS)
  const fileNodes: MayflyUiNode[] = visibleFiles.map(file =>
    isExportConflict(file, conflictSet)
      ? ui.text(`! ${file.path} (${t('conflict')})`, {
          tone: 'danger',
          overflow: 'wrap',
        })
      : ui.text(`${diffPrefix(file.status)} ${file.path}`, {
          tone: diffTone(file.status),
          overflow: 'wrap',
        }),
  )
  if (orderedFiles.length > MAX_PREVIEW_FILE_ROWS) {
    fileNodes.push(
      ui.text(t('... and {count} more file(s)', { count: orderedFiles.length - MAX_PREVIEW_FILE_ROWS }), {
        tone: 'muted',
        overflow: 'wrap',
      }),
    )
  }
  const scrollNodes = [...fileNodes, ...buildBoundedPatchNodes(preview.patch, t)]

  return panel({
    title: t('Export sandbox changes to local workspace?'),
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ui.text(summaryText, { tone: 'muted', overflow: 'wrap' }),
      ...warningMessages.map(message => ui.text(message, { tone: 'danger', overflow: 'wrap' })),
      ui.child(
        ui.scroll(ui.stack.column(scrollNodes), { id: 'sandbox-export-files', scrollbar: true }),
        { basis: 0, grow: 1, minSize: 1 },
      ),
    ]),
    footer: ui.actions({
      id: SANDBOX_EXPORT_ACTIONS_ID,
      items: [
        {
          id: DECISION_NO,
          label: t('No'),
          hintLabel: t('no'),
          key: 'n',
          defaultFocus: true,
        },
        {
          id: DECISION_YES,
          label: t('Yes'),
          hintLabel: t('yes'),
          key: 'y',
          intent: dangerIntent ? 'danger' : 'primary',
        },
      ],
    }),
  })
}

/**
 * Build the Yes/No confirmation surface before importing local Host workspace
 * files into the cloud sandbox when 3-way conflicts exist. `No` receives
 * initial focus, `Yes` uses danger intent, and `Esc` cancels.
 */
export function sandboxImportConfirmNode(
  preview: MayflySandboxImportPreview,
  t: MayflyTranslate,
): MayflyUiNode {
  const branch = preview.branch.trim() || 'main'
  const targetDir = typeof preview.targetDir === 'string' && preview.targetDir.trim() !== ''
    ? preview.targetDir.trim()
    : undefined
  const baseSummary = targetDir !== undefined
    ? t('Branch: {branch} · Target: {path} · {count} file(s)', {
        branch,
        path: targetDir,
        count: preview.fileCount,
      })
    : t('Branch: {branch} · {count} file(s)', {
        branch,
        count: preview.fileCount,
      })
  const summaryText = preview.unchangedCount > 0
    ? `${baseSummary} · ${t('{count} unchanged', { count: preview.unchangedCount })}`
    : baseSummary

  const conflictSet = new Set(preview.conflicts)
  const seenPaths = new Set<string>()
  const conflictRows: MayflyUiNode[] = []
  const otherRows: MayflyUiNode[] = []
  for (const file of preview.files) {
    seenPaths.add(file.path)
    if (file.disposition === 'conflict' || conflictSet.has(file.path)) {
      conflictRows.push(
        ui.text(`! ${file.path} (${t('conflict')})`, { tone: 'danger', overflow: 'wrap' }),
      )
    } else {
      otherRows.push(
        ui.text(`${diffPrefix(file.status)} ${file.path}`, {
          tone: diffTone(file.status),
          overflow: 'wrap',
        }),
      )
    }
  }
  for (const conflictPath of preview.conflicts) {
    if (!seenPaths.has(conflictPath)) {
      seenPaths.add(conflictPath)
      conflictRows.push(
        ui.text(`! ${conflictPath} (${t('conflict')})`, { tone: 'danger', overflow: 'wrap' }),
      )
    }
  }
  const conflictCount = Math.max(preview.conflictCount, conflictRows.length)
  const allFileRows = [...conflictRows, ...otherRows]
  const fileNodes = allFileRows.slice(0, MAX_PREVIEW_FILE_ROWS)
  const hiddenCount = Math.max(
    allFileRows.length - fileNodes.length,
    preview.truncated ? Math.max(0, preview.fileCount - fileNodes.length) : 0,
  )
  if (hiddenCount > 0) {
    fileNodes.push(
      ui.text(t('... and {count} more file(s)', { count: hiddenCount }), {
        tone: 'muted',
        overflow: 'wrap',
      }),
    )
  }
  const scrollNodes = [...fileNodes, ...buildBoundedPatchNodes(preview.patch, t)]
  if (scrollNodes.length === 0) {
    scrollNodes.push(ui.text(t('(none)'), { tone: 'muted', overflow: 'wrap' }))
  }

  return panel({
    title: t('Import local changes into cloud sandbox?'),
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ui.text(summaryText, { tone: 'muted', overflow: 'wrap' }),
      ...(conflictCount > 0
        ? [
            ui.text(
              t(
                '{count} sandbox file(s) were modified on both Host and Sandbox (conflict); confirming will checkpoint and overwrite them.',
                { count: conflictCount },
              ),
              { tone: 'danger', overflow: 'wrap' },
            ),
          ]
        : []),
      ui.child(
        ui.scroll(ui.stack.column(scrollNodes), { id: 'sandbox-import-files', scrollbar: true }),
        { basis: 0, grow: 1, minSize: 1 },
      ),
    ]),
    footer: ui.actions({
      id: SANDBOX_IMPORT_ACTIONS_ID,
      items: [
        {
          id: DECISION_NO,
          label: t('No'),
          hintLabel: t('no'),
          key: 'n',
          defaultFocus: true,
        },
        {
          id: DECISION_YES,
          label: t('Yes'),
          hintLabel: t('yes'),
          key: 'y',
          intent: 'danger',
        },
      ],
    }),
  })
}

/**
 * Build the Yes/No confirmation surface before destroying the cloud sandbox
 * and its paused snapshot (`.mayfly/sandbox.state.json`) while keeping
 * `.mayfly/sandbox.json`. `No` receives initial focus and `Esc` cancels.
 */
export function sandboxDestroyConfirmNode(
  status: MayflySandboxStatus | null | undefined,
  t: MayflyTranslate,
): MayflyUiNode {
  const infoRows: MayflyField[] = [
    ...(status?.hostRoot !== undefined && status.hostRoot !== null && status.hostRoot !== ''
      ? [{ label: t('Workspace'), value: [{ text: status.hostRoot }] }]
      : []),
    ...(status?.sandboxId !== undefined && status.sandboxId !== null && status.sandboxId !== ''
      ? [{ label: t('Sandbox ID'), value: [{ text: status.sandboxId }] }]
      : []),
  ]
  return panel({
    title: t('Destroy cloud sandbox and persisted snapshot?'),
    escapeLabel: 'cancel',
    body: ui.stack.column([
      ...(infoRows.length > 0 ? [ui.fields(infoRows)] : []),
      ui.text(
        t('Destroying deletes the cloud sandbox and its paused snapshot (clearing .mayfly/sandbox.state.json) while keeping .mayfly/sandbox.json so the next run recreates from workspace config.'),
        { tone: 'danger', overflow: 'wrap' },
      ),
    ], { gap: 1 }),
    footer: ui.actions({
      id: SANDBOX_DESTROY_ACTIONS_ID,
      items: [
        {
          id: DECISION_NO,
          label: t('No'),
          hintLabel: t('no'),
          key: 'n',
          defaultFocus: true,
        },
        {
          id: DECISION_YES,
          label: t('Yes'),
          hintLabel: t('yes'),
          key: 'y',
          intent: 'danger',
        },
      ],
    }),
  })
}
