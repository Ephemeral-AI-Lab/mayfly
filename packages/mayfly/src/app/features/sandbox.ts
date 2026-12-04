/**
 * Passive cloud sandbox footer badge, `/sandbox` configuration and
 * lifecycle/transfer command, and first-time `mayfly-cloud` preset onboarding
 * popup with exact Host/Session/connection-generation fencing.
 *
 * @module @ephemeral-ai/mayfly/app/features/sandbox
 */

import type {
  CredentialInfo,
  PromptContentPart,
  SettingsDescribeValue,
  SettingsNamespaceView,
  SettingsPathOpView,
} from '@deepseek-ai/dsh-api-remotes/client'
import type { CommandSubmitAttachment } from '@deepseek-ai/dsh-commands/types'
import type {
  MayflySandboxActionKind,
  MayflySandboxStatus,
  MayflySandboxWorkspaceConfig,
} from '@ephemeral-ai/mayfly-host/types'
import {
  DECISION_NO,
  DECISION_YES,
  type MayflyFieldAddress,
  type MayflyFieldError,
  type MayflySourceStamp,
  type MayflyStatusRegistration,
  type MayflySubmission,
  type MayflyTranslate,
  type MayflyUiActionReply,
  type MayflyUiNode,
} from '@ephemeral-ai/mayfly-ui'
import type { HostClient } from '../../client/types.ts'
import { memoizedLocaleTranslator } from '../../frontend/locale.ts'
import { RemoteSandboxPoller } from '../../hosts/sandbox.ts'
import type { RemoteFeatureContext, RemoteFeatureSelection } from '../features.ts'
import type {} from '../operations/swarm-source.ts'
import { isRemoteFeatureSelection } from '../interactions/selection.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import {
  SANDBOX_CONFIG_OVERLAY_ID,
  SANDBOX_CONFIG_TABS_ID,
  SANDBOX_CONNECTION_FORM_ADDRESS,
  SANDBOX_CONNECTION_FORM_ID,
  SANDBOX_DESTROY_OVERLAY_ID,
  SANDBOX_EXPORT_OVERLAY_ID,
  SANDBOX_IMPORT_OVERLAY_ID,
  SANDBOX_LIFECYCLE_FORM_ADDRESS,
  SANDBOX_LIFECYCLE_FORM_ID,
  buildSandboxStatusNode,
  formatSandboxStatusSummary,
  sandboxConfigPanelNode,
  sandboxDestroyConfirmNode,
  sandboxExportConfirmNode,
  sandboxImportConfirmNode,
  type SandboxConfigCredentialView,
  type SandboxConfigSettings,
  type SandboxConfigTabId,
} from '../panels/sandbox.ts'
import { hasMayflyHostFeature, unavailableCapability } from './capabilities.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from './lifecycle.ts'
import {
  RemoteCallError,
  RemoteFeatureController,
  onRemoteSettingsDocumentUpdated,
  remoteErrorMessage,
  remoteProperty,
  remoteValue,
  type RemoteFeatureOperation,
} from './official.ts'
import { remoteAgentPresetSelection } from './presets.ts'

type DirectSandboxAction = Extract<MayflySandboxActionKind, 'wake' | 'pause' | 'rebuild'>
type SandboxConfirmOverlayKind = 'import' | 'export' | 'destroy'
type SandboxSettingValue = Extract<SettingsPathOpView, { op: 'set' }>['value']

interface SandboxTransferArgs {
  readonly branch?: string | undefined
  readonly paths: readonly string[]
}

type ParsedSandboxCommand =
  | { readonly kind: 'config' | 'status' | 'wake' | 'pause' | 'rebuild' | 'destroy' }
  | ({ readonly kind: 'import' | 'export' } & SandboxTransferArgs)

type ParsedSwarmCommand =
  | { readonly kind: 'status' | 'off' }
  | { readonly kind: 'on', readonly title?: string | undefined }
  | { readonly kind: 'prompt', readonly prompt: string }

const SANDBOX_USAGE =
  'usage: /sandbox [config | status | wake | pause | import [path...] [--branch <name>] | export [path...] [--branch <name>] | rebuild | destroy]'

const MAYFLY_CLOUD_PRESET_ID = 'mayfly-cloud'
const E2B_API_KEY_REF = 'E2B_API_KEY'
const PROVIDER_ONBOARDING_OVERLAY_ID = 'mayfly.provider.onboarding'

const DEFAULT_SANDBOX_SETTINGS: SandboxConfigSettings = {
  apiUrl: '',
  sandboxUrl: '',
  domain: 'e2b.app',
  template: 'base',
  idlePauseMs: 60_000,
  approvalHoldTimeoutMs: 45_000,
  loopImageSizeGb: 16,
  setupCompleted: false,
}

interface SandboxSettingsSnapshot {
  readonly settings: SandboxConfigSettings
  readonly revision: number | undefined
  readonly writable: boolean
}

interface SandboxSessionStatusSnapshot {
  readonly status: MayflySandboxStatus | null
  readonly hasInteractiveSession: boolean
  readonly sandboxCapable: boolean
  readonly canRunSessionActions: boolean
}

interface SandboxPanelSnapshot extends SandboxSettingsSnapshot, SandboxSessionStatusSnapshot {
  readonly baseSettings: SandboxConfigSettings
  readonly credential: SandboxConfigCredentialView
}

interface ConfigPanelHandle {
  readonly operation: RemoteFeatureOperation
  readonly panel: RemoteBrowserPanel
  refreshStatus(): void
}

function isDirectAction(value: string): value is DirectSandboxAction {
  return value === 'wake' || value === 'pause' || value === 'rebuild'
}

interface SandboxArgToken {
  readonly value: string
  readonly leadingUnquotedDash: boolean
}

function tokenizeSandboxArgs(input: string): SandboxArgToken[] | undefined {
  const tokens: SandboxArgToken[] = []
  let current = ''
  let hasToken = false
  let leadingUnquotedDash = false
  let quote: '"' | "'" | null = null
  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index]!
    if (quote !== null) {
      if (ch === '\\' && quote === '"' && index + 1 < input.length && (input[index + 1] === '"' || input[index + 1] === '\\')) {
        current += input[index + 1]!
        index += 1
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }
    if (ch === '\\') {
      if (index + 1 >= input.length) return undefined
      current += input[index + 1]!
      hasToken = true
      index += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (hasToken) {
        tokens.push({ value: current, leadingUnquotedDash })
        current = ''
        hasToken = false
        leadingUnquotedDash = false
      }
      continue
    }
    if (!hasToken && ch === '-') {
      leadingUnquotedDash = true
    }
    current += ch
    hasToken = true
  }
  if (quote !== null) return undefined
  if (hasToken) tokens.push({ value: current, leadingUnquotedDash })
  return tokens
}

function parseSandboxCommand(rawInput: string): ParsedSandboxCommand | undefined {
  const tokens = tokenizeSandboxArgs(rawInput)
  if (tokens === undefined) return undefined
  if (tokens.length === 0) return { kind: 'config' }
  const first = tokens[0]!
  if (first.leadingUnquotedDash) return undefined
  const rawVerb = first.value.toLowerCase()
  const verb = rawVerb === 'clean' ? 'destroy' : rawVerb
  const args = tokens.slice(1)
  if (
    verb === 'config'
    || verb === 'status'
    || verb === 'wake'
    || verb === 'pause'
    || verb === 'rebuild'
    || verb === 'destroy'
  ) {
    return args.length === 0 ? { kind: verb } : undefined
  }
  if (verb !== 'import' && verb !== 'export') {
    return undefined
  }
  let branch: string | undefined
  let endOfOptions = false
  const paths: string[] = []
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!
    if (!endOfOptions && token.leadingUnquotedDash) {
      if (token.value === '--') {
        endOfOptions = true
        continue
      }
      if (token.value === '--branch') {
        if (branch !== undefined) return undefined
        const next = args[index + 1]
        if (next === undefined || next.value.trim() === '' || next.leadingUnquotedDash) {
          return undefined
        }
        branch = next.value.trim()
        index += 1
        continue
      }
      if (token.value.startsWith('--branch=')) {
        if (branch !== undefined) return undefined
        const value = token.value.slice('--branch='.length).trim()
        if (value === '' || value.startsWith('-')) {
          return undefined
        }
        branch = value
        continue
      }
      return undefined
    }
    if (token.value.trim() === '') {
      return undefined
    }
    paths.push(token.value)
  }
  return { kind: verb, branch, paths }
}

function parseSwarmCommand(rawInput: string, hasAttachments = false): ParsedSwarmCommand {
  const trimmed = rawInput.trim()
  if (trimmed === '') return hasAttachments ? { kind: 'prompt', prompt: '' } : { kind: 'on' }
  if (/^off$/iu.test(trimmed)) return { kind: 'off' }
  if (/^status$/iu.test(trimmed)) return { kind: 'status' }
  const onMatch = /^on(?:\s+([\s\S]+))?$/iu.exec(trimmed)
  if (onMatch !== null) {
    const title = onMatch[1]?.trim()
    return title !== undefined && title !== '' ? { kind: 'on', title } : { kind: 'on' }
  }
  return { kind: 'prompt', prompt: trimmed }
}

function buildTransferActionFields(
  transfer: SandboxTransferArgs | undefined,
): { readonly branch?: string, readonly paths?: readonly string[] } {
  if (transfer === undefined) return {}
  return {
    ...(transfer.branch !== undefined ? { branch: transfer.branch } : {}),
    ...(transfer.paths.length > 0 ? { paths: transfer.paths } : {}),
  }
}

function isTabId(value: string): value is SandboxConfigTabId {
  return value === 'connection' || value === 'lifecycle' || value === 'status'
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function parseStrictInteger(raw: string, min: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/u.test(trimmed)) return undefined
  const parsed = Number(trimmed)
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : undefined
}

function parseSandboxSettingsRecord(raw: unknown): SandboxConfigSettings {
  const stringField = (key: string, fallback: string): string => {
    const value = remoteProperty(raw, key)
    return typeof value === 'string' ? value : fallback
  }
  const numberField = (key: string, fallback: number, min: number): number => {
    const value = remoteProperty(raw, key)
    return typeof value === 'number' && Number.isFinite(value) && value >= min ? value : fallback
  }
  const setupCompleted = remoteProperty(raw, 'setupCompleted')
  return {
    apiUrl: stringField('apiUrl', DEFAULT_SANDBOX_SETTINGS.apiUrl),
    sandboxUrl: stringField('sandboxUrl', DEFAULT_SANDBOX_SETTINGS.sandboxUrl),
    domain: stringField('domain', DEFAULT_SANDBOX_SETTINGS.domain),
    template: stringField('template', DEFAULT_SANDBOX_SETTINGS.template),
    idlePauseMs: numberField('idlePauseMs', DEFAULT_SANDBOX_SETTINGS.idlePauseMs, 1),
    approvalHoldTimeoutMs: numberField('approvalHoldTimeoutMs', DEFAULT_SANDBOX_SETTINGS.approvalHoldTimeoutMs, 1),
    loopImageSizeGb: numberField('loopImageSizeGb', DEFAULT_SANDBOX_SETTINGS.loopImageSizeGb, 1),
    setupCompleted: typeof setupCompleted === 'boolean' ? setupCompleted : DEFAULT_SANDBOX_SETTINGS.setupCompleted,
  }
}

function parseMayflyNamespace(
  descriptor: SettingsNamespaceView | undefined,
  writable: boolean,
): SandboxSettingsSnapshot {
  if (descriptor === undefined) {
    return {
      settings: DEFAULT_SANDBOX_SETTINGS,
      revision: undefined,
      writable: false,
    }
  }
  return {
    settings: parseSandboxSettingsRecord(remoteProperty(descriptor.value, 'sandbox')),
    revision: descriptor.revision,
    writable,
  }
}

function parseSettingsDescribe(described: SettingsDescribeValue): SandboxSettingsSnapshot {
  const descriptor = described.namespaces.find(candidate => candidate.ns === 'mayfly')
  return parseMayflyNamespace(descriptor, described.writable)
}

function mergeWorkspaceConfigIntoSettings(
  base: SandboxConfigSettings,
  workspaceConfig: MayflySandboxWorkspaceConfig | null | undefined,
): SandboxConfigSettings {
  if (workspaceConfig === undefined || workspaceConfig === null) return base
  const pickString = (ws: string | undefined, fallback: string): string =>
    typeof ws === 'string' && ws.trim() !== '' ? ws.trim() : fallback
  const pickNumber = (ws: number | undefined, fallback: number, min: number): number =>
    typeof ws === 'number' && Number.isFinite(ws) && ws >= min ? ws : fallback
  return {
    apiUrl: pickString(workspaceConfig.apiUrl, base.apiUrl),
    sandboxUrl: pickString(workspaceConfig.sandboxUrl, base.sandboxUrl),
    domain: pickString(workspaceConfig.domain, base.domain),
    template: pickString(workspaceConfig.template, base.template),
    idlePauseMs: pickNumber(workspaceConfig.idlePauseMs, base.idlePauseMs, 1),
    approvalHoldTimeoutMs: pickNumber(workspaceConfig.approvalHoldTimeoutMs, base.approvalHoldTimeoutMs, 1),
    loopImageSizeGb: pickNumber(workspaceConfig.loopImageSizeGb, base.loopImageSizeGb, 1),
    setupCompleted: base.setupCompleted,
  }
}

function hasConfiguredWorkspaceConfig(
  workspaceConfig: MayflySandboxWorkspaceConfig | null | undefined,
): boolean {
  if (workspaceConfig === undefined || workspaceConfig === null) return false
  const hasNonEmpty = (val: string | undefined): boolean =>
    typeof val === 'string' && val.trim() !== ''
  return (
    hasNonEmpty(workspaceConfig.template)
    || hasNonEmpty(workspaceConfig.apiUrl)
    || hasNonEmpty(workspaceConfig.sandboxUrl)
  )
}

function submittedField(
  submission: MayflySubmission,
  formId: string,
  fieldId: string,
): { readonly present: boolean, readonly change?: string, readonly value?: unknown } {
  const field = submission.forms
    .find(form => form.formId === formId)
    ?.fields.find(item => item.id === fieldId)
  if (field === undefined) return { present: false }
  return { present: true, change: field.change, value: field.value }
}

function submittedString(
  submission: MayflySubmission,
  formId: string,
  fieldId: string,
  fallback: string,
): string {
  const field = submittedField(submission, formId, fieldId)
  return field.present && typeof field.value === 'string' ? field.value : fallback
}

function isSandboxOnboardingOverlayOpen(overlays: readonly { readonly id: string }[]): boolean {
  return overlays.some(
    entry => entry.id === PROVIDER_ONBOARDING_OVERLAY_ID || entry.id === SANDBOX_CONFIG_OVERLAY_ID,
  )
}

class RemoteSandboxController extends RemoteFeatureController<RemoteFeatureContext> {
  private readonly options: RemoteFeatureContext
  private readonly t: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly poller: RemoteSandboxPoller
  private readonly offPoller: () => void
  private readonly status: MayflyStatusRegistration
  private readonly onboardingAttempted = new WeakMap<HostClient, number>()
  private readonly presetCleanups = new Set<() => void>()
  private readonly confirmPanels = new Map<SandboxConfirmOverlayKind, RemoteBrowserPanel>()
  private configPanel: ConfigPanelHandle | undefined
  private probeLifetime = new AbortController()
  private ticket = 0
  private configOpenSequence = 0
  private lastSwarmEnabled: boolean | undefined
  private stopped = false

  constructor(options: RemoteFeatureContext) {
    super(options)
    this.options = options
    this.t = memoizedLocaleTranslator(options.ctx, 'remote-sandbox').translate
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.poller = new RemoteSandboxPoller((ref, signal) => {
      const current = options.hosts.current()
      if (
        current === undefined
        || (current.access !== undefined && current.access !== 'interactive')
        || !isRemoteFeatureSelection(current, current.client, ref)
      ) {
        return Promise.reject(new Error('Sandbox poll selection changed'))
      }
      return current.client.remote.mayflyHost.sandboxStatus({ sessionId: ref.sessionId }, signal)
    })
    this.offPoller = this.poller.subscribe(this.publish)
    this.status = options.ctx.mayflyStatus.register({ id: 'mayfly.status.sandbox', priority: 22, band: 'right', overflow: 'hide' }, null)
    this.lifecycle.start()
  }

  override dispose(): void {
    if (this.stopped) return
    this.stopped = true
    this.ticket += 1
    this.configOpenSequence += 1
    this.clearPresetWatchers()
    this.lifecycle.dispose()
    this.probeLifetime.abort()
    this.configPanel?.panel.close()
    this.configPanel = undefined
    this.closeConfirmPanels()
    this.offPoller()
    this.status.dispose()
    void this.poller.dispose()
    super.dispose()
  }

  readonly execute = async (rawInput: string, parent: AbortSignal): Promise<void> => {
    if (this.stopped || parent.aborted) return
    const parsed = parseSandboxCommand(rawInput)
    if (parsed === undefined) {
      this.options.notice.set(this.t(SANDBOX_USAGE), 'error')
      return
    }
    if (parsed.kind === 'config') {
      await this.openConfigPanel(parent, { onboarding: false })
      return
    }
    const current = this.options.hosts.current()
    if (current === undefined) {
      this.options.notice.set(this.t('No session is active'), 'error')
      return
    }
    const operation = this.sessionOperation(current, parent)
    if (operation === undefined) return
    try {
      if (parsed.kind === 'status') {
        await this.runStatus(current, operation)
        return
      }
      operation.assertWritable()
      const capable = await hasMayflyHostFeature(current.client, 'sandbox', operation.signal)
      if (!operation.valid()) return
      if (!capable) {
        this.options.notice.set(unavailableCapability('sandbox'), 'error')
        return
      }
      if (parsed.kind === 'import') {
        const outcome = await this.executeImport(current, operation, parsed)
        if (!operation.valid()) return
        this.options.notice.set(outcome.message, 'info')
        return
      }
      if (parsed.kind === 'export') {
        const outcome = await this.executeExport(current, operation, parsed)
        if (!operation.valid()) return
        this.options.notice.set(outcome.message, 'info')
        return
      }
      if (parsed.kind === 'destroy') {
        const outcome = await this.executeDestroy(current, operation)
        if (!operation.valid()) return
        this.options.notice.set(outcome.message, 'info')
        return
      }
      const result = await remoteValue(
        current.client.remote.mayflyHost.sandboxAction(
          {
            sessionId: current.ref.sessionId,
            action: parsed.kind,
          },
          operation.signal,
        ),
      )
      if (!operation.valid()) return
      this.poller.accept(current.ref, result.status)
      this.options.notice.set(result.message, 'info')
    } catch (error) {
      if (operation.valid()) {
        this.options.notice.set(remoteErrorMessage(error), 'error')
      }
    } finally {
      operation.dispose()
    }
  }

  readonly executeSwarm = async (
    rawInput: string,
    parent: AbortSignal,
    attachments: readonly CommandSubmitAttachment[] = [],
  ): Promise<void> => {
    if (this.stopped || parent.aborted) return
    const parsed = parseSwarmCommand(rawInput, attachments.length > 0)
    if (attachments.length > 0 && parsed.kind !== 'prompt') {
      this.options.notice.set(this.t('Attachments only accompany a prompt: /swarm <prompt>'), 'error')
      return
    }
    let current = this.options.hosts.current()
    if (current === undefined) {
      if (parsed.kind === 'on' || parsed.kind === 'off') {
        if (this.options.startupSwarm === undefined) {
          this.options.notice.set(this.t('No session is active'), 'error')
          return
        }
        const enabled = parsed.kind === 'on'
        this.options.startupSwarm.set(enabled)
        this.options.notice.set(
          this.t(enabled ? 'Swarm mode on for the next session' : 'Swarm mode off for the next session'),
          'info',
        )
        return
      }
      if (parsed.kind === 'status') {
        if (this.options.startupSwarm?.pending() === true) {
          this.options.notice.set(this.t('Swarm mode on for the next session'), 'info')
        } else {
          this.options.notice.set(this.t('No session is active'), 'error')
        }
        return
      }
      if (this.options.ensureSession === undefined) {
        this.options.notice.set(this.t('No session is active'), 'error')
        return
      }
      try {
        const created = await this.options.ensureSession(parent)
        if (this.stopped || parent.aborted) return
        const live = this.options.hosts.current()
        if (
          live === undefined
          || live.client !== created.client
          || live.binding !== created.binding
          || live.ref.host !== created.ref.host
          || live.ref.sessionId !== created.ref.sessionId
        ) {
          return
        }
        await this.options.preparePrompt?.(live, parent, 'swarm')
        if (this.stopped || parent.aborted) return
        const prepared = this.options.hosts.current()
        if (
          prepared === undefined
          || prepared.client !== created.client
          || prepared.binding !== created.binding
          || prepared.ref.host !== created.ref.host
          || prepared.ref.sessionId !== created.ref.sessionId
        ) {
          return
        }
        current = prepared
      } catch (error) {
        if (!this.stopped && !parent.aborted) {
          this.options.notice.set(remoteErrorMessage(error), 'error')
        }
        return
      }
    }
    const operation = this.sessionOperation(current, parent)
    if (operation === undefined) return
    try {
      const capable = await hasMayflyHostFeature(current.client, 'sandbox', operation.signal)
      if (!operation.valid()) return
      if (!capable) {
        this.options.notice.set(unavailableCapability('sandbox'), 'error')
        return
      }
      if (parsed.kind === 'status') {
        const status = await remoteValue(
          current.client.remote.mayflyHost.sandboxStatus({ sessionId: current.ref.sessionId }, operation.signal),
        )
        if (!operation.valid()) return
        this.poller.accept(current.ref, status)
        this.options.ctx.emit('mayfly/swarm-state-changed')
        this.options.notice.set(
          this.t(status.swarmEnabled === true ? 'Swarm Mode: enabled' : 'Swarm Mode: disabled'),
          'info',
        )
        return
      }
      operation.assertWritable()
      const enableSwarm = parsed.kind === 'on' || parsed.kind === 'prompt'
      const result = await remoteValue(
        current.client.remote.mayflyHost.sandboxAction(
          {
            sessionId: current.ref.sessionId,
            action: 'configure-swarm',
            swarmEnabled: enableSwarm,
            ...(parsed.kind === 'on' && parsed.title !== undefined ? { swarmTitle: parsed.title } : {}),
          },
          operation.signal,
        ),
      )
      if (!operation.valid()) return
      this.poller.accept(current.ref, result.status)
      this.options.ctx.emit('mayfly/swarm-state-changed')
      if (parsed.kind === 'prompt') {
        const content: PromptContentPart[] = [
          ...(attachments as readonly PromptContentPart[]),
          ...(parsed.prompt === '' ? [] : [{ type: 'text' as const, text: parsed.prompt }]),
        ]
        const promptResult = await current.binding.session.prompt(content, 'queue', operation.signal)
        if (!operation.valid()) return
        if (!promptResult.ok) {
          this.options.notice.set(promptResult.error.message, 'error')
          return
        }
        return
      }
      this.options.notice.set(result.message, 'info')
    } catch (error) {
      if (operation.valid()) {
        this.options.notice.set(remoteErrorMessage(error), 'error')
      }
    } finally {
      operation.dispose()
    }
  }

  private resolveHostClient(): HostClient | undefined {
    return this.options.hosts.current()?.client
      ?? this.options.hosts.active?.()
      ?? this.options.hosts.list()[0]
  }

  private async readSettings(client: HostClient): Promise<SandboxSettingsSnapshot> {
    if (typeof client.remote.settings?.describe !== 'function') {
      return { settings: DEFAULT_SANDBOX_SETTINGS, revision: undefined, writable: false }
    }
    const described = await remoteValue(client.remote.settings.describe())
    return parseSettingsDescribe(described)
  }

  private async readCredential(client: HostClient): Promise<SandboxConfigCredentialView> {
    if (typeof client.remote.credentials?.describe !== 'function') {
      return { configured: false, writable: false }
    }
    const views = await remoteValue(client.remote.credentials.describe([E2B_API_KEY_REF]))
    const entry: CredentialInfo | undefined = views[E2B_API_KEY_REF]
    return entry === undefined
      ? { configured: false, writable: false }
      : { configured: entry.configured, writable: entry.writable }
  }

  private async readSessionStatus(
    client: HostClient,
    signal: AbortSignal,
  ): Promise<SandboxSessionStatusSnapshot> {
    const selection = this.options.hosts.current()
    const interactive = selection !== undefined
      && selection.client === client
      && (selection.access === undefined || selection.access === 'interactive')
    if (!interactive) {
      return {
        status: null,
        hasInteractiveSession: false,
        sandboxCapable: true,
        canRunSessionActions: false,
      }
    }
    const capable = await hasMayflyHostFeature(client, 'sandbox', signal).catch(() => false)
    if (signal.aborted) {
      return {
        status: null,
        hasInteractiveSession: true,
        sandboxCapable: capable,
        canRunSessionActions: false,
      }
    }
    if (!capable) {
      return {
        status: null,
        hasInteractiveSession: true,
        sandboxCapable: false,
        canRunSessionActions: false,
      }
    }
    try {
      const status = await remoteValue(
        client.remote.mayflyHost.sandboxStatus({ sessionId: selection.ref.sessionId }, signal),
      )
      if (!signal.aborted && isRemoteFeatureSelection(this.options.hosts.current(), client, selection.ref)) {
        this.poller.accept(selection.ref, status)
      }
      return {
        status,
        hasInteractiveSession: true,
        sandboxCapable: true,
        canRunSessionActions: true,
      }
    } catch {
      return {
        status: null,
        hasInteractiveSession: true,
        sandboxCapable: true,
        canRunSessionActions: true,
      }
    }
  }

  private async readPanelSnapshot(
    client: HostClient,
    signal: AbortSignal,
  ): Promise<SandboxPanelSnapshot> {
    const [settingsSnapshot, credential, sessionStatus] = await Promise.all([
      this.readSettings(client),
      this.readCredential(client),
      this.readSessionStatus(client, signal),
    ])
    const effectiveSettings = sessionStatus.hasInteractiveSession
      ? mergeWorkspaceConfigIntoSettings(settingsSnapshot.settings, sessionStatus.status?.workspaceConfig)
      : settingsSnapshot.settings
    return {
      ...settingsSnapshot,
      baseSettings: settingsSnapshot.settings,
      settings: effectiveSettings,
      ...sessionStatus,
      credential,
    }
  }

  private async openConfigPanel(
    parent: AbortSignal | undefined,
    config: {
      readonly onboarding: boolean
      readonly client?: HostClient
      readonly prefetched?: SandboxPanelSnapshot
    },
  ): Promise<void> {
    if (this.stopped || parent?.aborted) return
    if (this.options.ctx.mayflyOverlays.focus(SANDBOX_CONFIG_OVERLAY_ID)) return
    const client = config.client ?? this.resolveHostClient()
    if (client === undefined) {
      this.options.notice.set(this.t('No host is connected'), 'error')
      return
    }
    const sequence = ++this.configOpenSequence
    const operation = this.hostOperation(client, parent)
    if (operation === undefined) return
    try {
      const initial = config.prefetched ?? await this.readPanelSnapshot(client, operation.signal)
      if (
        !operation.valid()
        || sequence !== this.configOpenSequence
        || this.options.ctx.mayflyOverlays.focus(SANDBOX_CONFIG_OVERLAY_ID)
      ) {
        operation.dispose()
        return
      }
      this.mountConfigPanel(operation, client, initial, config.onboarding)
    } catch (error) {
      if (operation.valid()) {
        this.options.notice.set(remoteErrorMessage(error), 'error')
      }
      operation.dispose()
    }
  }

  private mountConfigPanel(
    operation: RemoteFeatureOperation,
    client: HostClient,
    initial: SandboxPanelSnapshot,
    initialOnboarding: boolean,
  ): void {
    this.configPanel?.panel.close()
    let currentState: SandboxPanelSnapshot = initial
    let onboarding = initialOnboarding
    let activeTab: SandboxConfigTabId = 'connection'
    let credentialRevision = 0
    let refreshGeneration = 0
    let mounted: RemoteBrowserPanel | undefined

    const source = (): readonly MayflySourceStamp[] => [
      ...(currentState.revision === undefined
        ? []
        : [{ resourceId: 'mayfly', revision: currentState.revision }]),
      { resourceId: 'credential-observation', revision: credentialRevision },
    ]

    const view = () => sandboxConfigPanelNode({
      activeTab,
      onboarding,
      writable: currentState.writable,
      canSaveWorkspaceConfig: currentState.canRunSessionActions,
      workspaceConfigPath: currentState.status?.workspaceConfigPath,
      hostRoot: currentState.status?.hostRoot,
      settings: currentState.settings,
      credential: currentState.credential,
      status: currentState.status,
      canRunSessionActions: currentState.canRunSessionActions,
      hasInteractiveSession: currentState.hasInteractiveSession,
      sandboxCapable: currentState.sandboxCapable,
    }, this.t)

    const snapshot = () => ({ node: view(), source: source() })

    const refresh = async (): Promise<void> => {
      const generation = ++refreshGeneration
      try {
        const next = await this.readPanelSnapshot(client, operation.signal)
        if (
          !operation.valid()
          || generation !== refreshGeneration
          || (next.revision !== undefined && currentState.revision !== undefined && next.revision < currentState.revision)
        ) {
          return
        }
        currentState = next
        mounted?.refresh()
      } catch {
        // Explicit actions report failures; stale background reads retain drafts.
      }
    }

    const isCancelled = (signal: AbortSignal): boolean => !operation.valid() || signal.aborted

    const handleSkip = async (signal: AbortSignal): Promise<MayflyUiActionReply> => {
      try {
        const latest = await this.readSettings(client)
        if (isCancelled(signal)) return { kind: 'cancelled' }
        if (latest.writable && latest.revision !== undefined && !latest.settings.setupCompleted) {
          await remoteValue(
            client.remote.settings.mutate(
              'mayfly',
              [{ op: 'set', path: ['sandbox', 'setupCompleted'], value: true }],
              latest.revision,
            ),
          )
        }
      } catch {
        // Skip closes onboarding even if the optional settings mark cannot be written.
      }
      if (isCancelled(signal)) return { kind: 'cancelled' }
      return { kind: 'completed', dismiss: true }
    }

    const handleClearKey = async (
      stamps: readonly MayflySourceStamp[],
      signal: AbortSignal,
    ): Promise<MayflyUiActionReply> => {
      refreshGeneration += 1
      try {
        const latest = await this.readPanelSnapshot(client, signal)
        if (isCancelled(signal)) return { kind: 'cancelled' }
        currentState = latest
        const expectedCredential = stamps.find(stamp => stamp.resourceId === 'credential-observation')?.revision
        if (expectedCredential !== undefined && expectedCredential !== credentialRevision) {
          return {
            kind: 'conflict',
            ...snapshot(),
            message: this.t('The credential changed elsewhere; review before continuing'),
          }
        }
        if (!latest.credential.writable) {
          return {
            kind: 'failed',
            ...snapshot(),
            message: this.t('The external credential cannot be cleared here'),
          }
        }
        if (typeof client.remote.credentials?.unset !== 'function') {
          return {
            kind: 'failed',
            ...snapshot(),
            message: this.t('Credential management is unavailable on this Host'),
          }
        }
        await remoteValue(client.remote.credentials.unset(E2B_API_KEY_REF))
        if (isCancelled(signal)) return { kind: 'cancelled' }
        const updated = await this.readPanelSnapshot(client, signal)
        if (isCancelled(signal)) return { kind: 'cancelled' }
        currentState = updated
        return {
          kind: 'accepted',
          ...snapshot(),
          feedback: { severity: 'success', message: this.t('Stored E2B_API_KEY cleared') },
        }
      } catch (error) {
        if (isCancelled(signal)) return { kind: 'cancelled' }
        return { kind: 'failed', ...snapshot(), message: remoteErrorMessage(error) }
      }
    }

    const handleRuntimeAction = async (
      actionId: DirectSandboxAction | 'import' | 'export' | 'destroy',
      signal: AbortSignal,
    ): Promise<MayflyUiActionReply> => {
      const selection = this.options.hosts.current()
      if (selection === undefined || selection.client !== client) {
        return { kind: 'failed', ...snapshot(), message: this.t('No interactive session is active') }
      }
      if (selection.access === 'readonly') {
        return { kind: 'failed', ...snapshot(), message: this.t('This conversation is read-only') }
      }
      if (selection.access === 'resumable') {
        return { kind: 'failed', ...snapshot(), message: this.t('No interactive session is active') }
      }
      const actionOp = this.sessionOperation(selection, AbortSignal.any([operation.signal, signal]))
      if (actionOp === undefined) return { kind: 'cancelled' }
      try {
        const capable = await hasMayflyHostFeature(selection.client, 'sandbox', actionOp.signal)
        if (!operation.valid() || !actionOp.valid()) return { kind: 'cancelled' }
        if (!capable) {
          return { kind: 'failed', ...snapshot(), message: unavailableCapability('sandbox') }
        }
        if (actionId === 'import' || actionId === 'export') {
          const outcome = actionId === 'import'
            ? await this.executeImport(selection, actionOp)
            : await this.executeExport(selection, actionOp)
          if (!operation.valid() || !actionOp.valid()) return { kind: 'cancelled' }
          currentState = {
            ...currentState,
            status: outcome.status,
            settings: mergeWorkspaceConfigIntoSettings(currentState.baseSettings, outcome.status.workspaceConfig),
          }
          mounted?.refresh()
          return {
            kind: 'accepted',
            ...snapshot(),
            feedback: { severity: 'info', message: outcome.message },
          }
        }
        const result = await remoteValue(
          selection.client.remote.mayflyHost.sandboxAction(
            {
              sessionId: selection.ref.sessionId,
              action: actionId,
              ...(actionId === 'destroy' ? { confirm: true } : {}),
            },
            actionOp.signal,
          ),
        )
        if (!operation.valid() || !actionOp.valid()) return { kind: 'cancelled' }
        this.poller.accept(selection.ref, result.status)
        if (actionId === 'destroy') {
          const refreshed = await this.readPanelSnapshot(client, actionOp.signal).catch(() => undefined)
          if (!operation.valid() || !actionOp.valid()) return { kind: 'cancelled' }
          const nextBase = refreshed?.baseSettings ?? currentState.baseSettings
          currentState = {
            ...(refreshed ?? currentState),
            status: result.status,
            settings: mergeWorkspaceConfigIntoSettings(nextBase, result.status.workspaceConfig),
          }
        } else {
          currentState = {
            ...currentState,
            status: result.status,
            settings: mergeWorkspaceConfigIntoSettings(currentState.baseSettings, result.status.workspaceConfig),
          }
        }
        mounted?.refresh()
        return {
          kind: 'accepted',
          ...snapshot(),
          feedback: { severity: 'info', message: result.message },
        }
      } catch (error) {
        if (!operation.valid() || !actionOp.valid() || signal.aborted) return { kind: 'cancelled' }
        return { kind: 'failed', ...snapshot(), message: remoteErrorMessage(error) }
      } finally {
        actionOp.dispose()
      }
    }

    const handleSave = async (
      submission: MayflySubmission,
      signal: AbortSignal,
    ): Promise<MayflyUiActionReply> => {
      const keyEntry = submittedField(submission, SANDBOX_CONNECTION_FORM_ID, 'apiKey')
      const rawKey = keyEntry.present && keyEntry.change !== 'unchanged' && typeof keyEntry.value === 'string'
        ? keyEntry.value
        : ''
      const apiKey = rawKey.trim()

      const templateRaw = submittedString(submission, SANDBOX_CONNECTION_FORM_ID, 'template', currentState.settings.template)
      const domainRaw = submittedString(submission, SANDBOX_CONNECTION_FORM_ID, 'domain', currentState.settings.domain)
      const apiUrlRaw = submittedString(submission, SANDBOX_CONNECTION_FORM_ID, 'apiUrl', currentState.settings.apiUrl)
      const sandboxUrlRaw = submittedString(submission, SANDBOX_CONNECTION_FORM_ID, 'sandboxUrl', currentState.settings.sandboxUrl)
      const idlePauseRaw = submittedString(
        submission,
        SANDBOX_LIFECYCLE_FORM_ID,
        'idlePauseSec',
        String(Math.round(currentState.settings.idlePauseMs / 1000)),
      )
      const approvalHoldRaw = submittedString(
        submission,
        SANDBOX_LIFECYCLE_FORM_ID,
        'approvalHoldTimeoutSec',
        String(Math.round(currentState.settings.approvalHoldTimeoutMs / 1000)),
      )
      const loopSizeRaw = submittedString(
        submission,
        SANDBOX_LIFECYCLE_FORM_ID,
        'loopImageSizeGb',
        String(currentState.settings.loopImageSizeGb),
      )

      const errors: MayflyFieldError[] = []
      const apiUrl = apiUrlRaw.trim()
      if (apiUrl !== '' && !isValidHttpUrl(apiUrl)) {
        errors.push({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiUrl', message: this.t('Enter an HTTP or HTTPS URL') })
      }
      const sandboxUrl = sandboxUrlRaw.trim()
      if (sandboxUrl !== '' && !isValidHttpUrl(sandboxUrl)) {
        errors.push({ ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'sandboxUrl', message: this.t('Enter an HTTP or HTTPS URL') })
      }
      const idlePauseSec = parseStrictInteger(idlePauseRaw, 5)
      if (idlePauseSec === undefined) {
        errors.push({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'idlePauseSec', message: this.t('Enter an integer >= 5 seconds') })
      }
      const approvalHoldSec = parseStrictInteger(approvalHoldRaw, 5)
      if (approvalHoldSec === undefined) {
        errors.push({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'approvalHoldTimeoutSec', message: this.t('Enter an integer >= 5 seconds') })
      }
      const loopImageSizeGb = parseStrictInteger(loopSizeRaw, 1)
      if (loopImageSizeGb === undefined) {
        errors.push({ ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'loopImageSizeGb', message: this.t('Enter an integer >= 1 GB') })
      }
      if (errors.length > 0) {
        return { kind: 'invalid', errors, navigate: errors[0]!.pagePath }
      }

      const template = templateRaw.trim() || 'base'
      const domain = domainRaw.trim() || 'e2b.app'
      const idlePauseMs = idlePauseSec! * 1000
      const approvalHoldTimeoutMs = approvalHoldSec! * 1000

      refreshGeneration += 1
      let settingsWritten = false
      let writtenFields: MayflyFieldAddress[] = []
      try {
        const latest = await this.readPanelSnapshot(client, signal)
        if (isCancelled(signal)) return { kind: 'cancelled' }
        currentState = latest

        const expectedRevisionRaw = submission.source.find(stamp => stamp.resourceId === 'mayfly')?.revision
        const expectedRevision = typeof expectedRevisionRaw === 'number' ? expectedRevisionRaw : undefined
        const expectedCredential = submission.source.find(stamp => stamp.resourceId === 'credential-observation')?.revision

        const ops: SettingsPathOpView[] = []
        const candidateFields: MayflyFieldAddress[] = []
        const addOp = (
          changed: boolean,
          key: Exclude<keyof SandboxConfigSettings, 'setupCompleted'>,
          value: SandboxSettingValue,
          address: MayflyFieldAddress,
        ): void => {
          if (!changed) return
          ops.push({ op: 'set', path: ['sandbox', key], value })
          candidateFields.push(address)
        }

        addOp(template !== latest.settings.template, 'template', template, { ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'template' })
        addOp(domain !== latest.settings.domain, 'domain', domain, { ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'domain' })
        addOp(apiUrl !== latest.settings.apiUrl, 'apiUrl', apiUrl, { ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'apiUrl' })
        addOp(sandboxUrl !== latest.settings.sandboxUrl, 'sandboxUrl', sandboxUrl, { ...SANDBOX_CONNECTION_FORM_ADDRESS, fieldId: 'sandboxUrl' })
        addOp(idlePauseMs !== latest.settings.idlePauseMs, 'idlePauseMs', idlePauseMs, { ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'idlePauseSec' })
        addOp(approvalHoldTimeoutMs !== latest.settings.approvalHoldTimeoutMs, 'approvalHoldTimeoutMs', approvalHoldTimeoutMs, { ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'approvalHoldTimeoutSec' })
        addOp(loopImageSizeGb! !== latest.settings.loopImageSizeGb, 'loopImageSizeGb', loopImageSizeGb!, { ...SANDBOX_LIFECYCLE_FORM_ADDRESS, fieldId: 'loopImageSizeGb' })

        const selection = this.options.hosts.current()
        const workspaceSelection = selection !== undefined
          && selection.client === client
          && (selection.access === undefined || selection.access === 'interactive')
          && latest.sandboxCapable
          ? selection
          : undefined

        if (workspaceSelection === undefined && latest.revision !== undefined && expectedRevision !== latest.revision) {
          return {
            kind: 'conflict',
            ...snapshot(),
            message: this.t('Sandbox settings changed elsewhere; review before saving'),
          }
        }
        if (apiKey.length > 0) {
          if (expectedCredential !== undefined && expectedCredential !== credentialRevision) {
            return {
              kind: 'conflict',
              ...snapshot(),
              message: this.t('The credential changed elsewhere; review before saving'),
            }
          }
          if (!latest.credential.writable) {
            return {
              kind: 'failed',
              ...snapshot(),
              message: this.t('The credential source is read-only'),
            }
          }
          if (typeof client.remote.credentials?.set !== 'function') {
            return {
              kind: 'failed',
              ...snapshot(),
              message: this.t('Credential management is unavailable on this Host'),
            }
          }
        }

        if (workspaceSelection !== undefined) {
          const workspaceConfig: MayflySandboxWorkspaceConfig = {
            apiUrl,
            sandboxUrl,
            domain,
            template,
            idlePauseMs,
            approvalHoldTimeoutMs,
            loopImageSizeGb: loopImageSizeGb!,
          }
          const savedResult = await remoteValue(
            workspaceSelection.client.remote.mayflyHost.sandboxAction(
              {
                sessionId: workspaceSelection.ref.sessionId,
                action: 'save-config',
                workspaceConfig,
              },
              signal,
            ),
          )
          if (isCancelled(signal)) return { kind: 'cancelled' }
          if (isRemoteFeatureSelection(this.options.hosts.current(), client, workspaceSelection.ref)) {
            this.poller.accept(workspaceSelection.ref, savedResult.status)
          }
          currentState = {
            ...currentState,
            status: savedResult.status,
            settings: mergeWorkspaceConfigIntoSettings(
              currentState.baseSettings,
              savedResult.status.workspaceConfig ?? workspaceConfig,
            ),
          }
          settingsWritten = true
          writtenFields = candidateFields

          if (latest.writable && latest.revision !== undefined && !latest.baseSettings.setupCompleted) {
            try {
              const marked = await remoteValue(
                client.remote.settings.mutate(
                  'mayfly',
                  [{ op: 'set', path: ['sandbox', 'setupCompleted'], value: true }],
                  latest.revision,
                ),
              )
              const parsed = parseMayflyNamespace(marked, latest.writable)
              currentState = {
                ...currentState,
                revision: parsed.revision,
                baseSettings: parsed.settings,
                settings: mergeWorkspaceConfigIntoSettings(
                  parsed.settings,
                  savedResult.status.workspaceConfig ?? workspaceConfig,
                ),
              }
            } catch {
              // Best-effort onboarding mark never fails a committed workspace config save.
            }
          }
        } else {
          if (!latest.writable && (candidateFields.length > 0 || apiKey.length === 0)) {
            return {
              kind: 'failed',
              ...snapshot(),
              message: this.t('Settings are read-only'),
            }
          }

          if (latest.writable && latest.revision !== undefined && expectedRevision !== undefined) {
            ops.push({ op: 'set', path: ['sandbox', 'setupCompleted'], value: true })
            const saved = await remoteValue(client.remote.settings.mutate('mayfly', ops, expectedRevision))
            const parsed = parseMayflyNamespace(saved, latest.writable)
            currentState = { ...currentState, ...parsed, baseSettings: parsed.settings }
            settingsWritten = true
            writtenFields = candidateFields
          }
        }
        if (isCancelled(signal)) return { kind: 'cancelled' }

        if (apiKey.length > 0) {
          await remoteValue(client.remote.credentials!.set(E2B_API_KEY_REF, apiKey))
        }
        if (isCancelled(signal)) return { kind: 'cancelled' }

        const updated = await this.readPanelSnapshot(client, signal)
        if (isCancelled(signal)) return { kind: 'cancelled' }
        currentState = updated
        onboarding = false
        return {
          kind: 'accepted',
          ...snapshot(),
          feedback: { severity: 'success', message: this.t('Sandbox configuration saved') },
        }
      } catch (error) {
        if (isCancelled(signal)) return { kind: 'cancelled' }
        try {
          const latest = await this.readPanelSnapshot(client, signal)
          if (isCancelled(signal)) return { kind: 'cancelled' }
          currentState = latest
        } catch {
          // Keep the last confirmed native revision if the follow-up read fails.
        }
        if (error instanceof RemoteCallError && error.code === 'settings/conflict') {
          return {
            kind: 'conflict',
            ...snapshot(),
            message: this.t('Sandbox settings changed elsewhere; review before saving'),
          }
        }
        const message = this.t(
          settingsWritten
            ? 'Sandbox settings saved, but the API key could not be saved'
            : 'Sandbox configuration could not be saved',
        )
        return {
          kind: 'failed',
          ...snapshot(),
          ...(settingsWritten ? { acceptedFields: writtenFields } : {}),
          message: `${message}: ${remoteErrorMessage(error, [rawKey])}`,
        }
      }
    }

    mounted = openRemoteBrowser(this.options, {
      id: SANDBOX_CONFIG_OVERLAY_ID,
      scope: { kind: 'app', targetId: 'sandbox' },
      signal: operation.signal,
      dismissal: 'confirm-dirty',
      isCurrent: () => operation.valid(),
      view,
      source,
      observe: event => {
        if (
          event.kind === 'tab-change'
          && event.pagePath.length === 0
          && event.controlId === SANDBOX_CONFIG_TABS_ID
          && isTabId(event.tabId)
        ) {
          activeTab = event.tabId
        }
      },
      action: async (event, eventContext): Promise<MayflyUiActionReply> => {
        if (isCancelled(eventContext.signal)) return { kind: 'cancelled' }
        if (event.kind === 'submit') {
          return await handleSave(event.submission, eventContext.signal)
        }
        if (event.kind !== 'activate') return { kind: 'completed' }
        if (event.actionId === 'skip') {
          return await handleSkip(eventContext.signal)
        }
        if (event.actionId === 'refresh') {
          refreshGeneration += 1
          try {
            const next = await this.readPanelSnapshot(client, eventContext.signal)
            if (isCancelled(eventContext.signal)) return { kind: 'cancelled' }
            currentState = next
            mounted?.refresh()
            return { kind: 'completed' }
          } catch (error) {
            return !isCancelled(eventContext.signal)
              ? { kind: 'failed', message: remoteErrorMessage(error) }
              : { kind: 'cancelled' }
          }
        }
        if (event.actionId === 'clear-key') {
          return await handleClearKey(eventContext.source, eventContext.signal)
        }
        if (event.actionId === 'import' || event.actionId === 'export' || event.actionId === 'destroy' || isDirectAction(event.actionId)) {
          return await handleRuntimeAction(event.actionId, eventContext.signal)
        }
        return { kind: 'completed' }
      },
      onClosed: () => {
        if (this.configPanel?.operation === operation) {
          this.configPanel = undefined
        }
        operation.dispose()
      },
    })

    if (mounted.closed) {
      operation.dispose()
      return
    }
    this.configPanel = {
      operation,
      panel: mounted,
      refreshStatus: () => {
        void refresh()
      },
    }
    operation.onDispose(() => {
      if (this.configPanel?.operation === operation) {
        this.configPanel = undefined
      }
      mounted?.close()
    })
    operation.onDispose(onRemoteSettingsDocumentUpdated(client, nsChanged => {
      if (nsChanged === 'mayfly') void refresh()
    }))
    if (typeof client.remote.$on === 'function') {
      operation.onDispose(client.remote.$on('credentials/reference-updated', ref => {
        if (ref === E2B_API_KEY_REF) {
          credentialRevision += 1
          void refresh()
        }
      }))
    }
  }

  private async runStatus(
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
  ): Promise<void> {
    const capable = await hasMayflyHostFeature(current.client, 'sandbox', operation.signal)
    if (!operation.valid()) return
    if (!capable) {
      this.options.notice.set(unavailableCapability('sandbox'), 'error')
      return
    }
    const status = await remoteValue(
      current.client.remote.mayflyHost.sandboxStatus(
        { sessionId: current.ref.sessionId },
        operation.signal,
      ),
    )
    if (!operation.valid()) return
    this.poller.accept(current.ref, status)
    this.options.notice.set(formatSandboxStatusSummary(status, this.t), 'info')
  }

  private async executeImport(
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
    transfer?: SandboxTransferArgs,
  ): Promise<{ readonly status: MayflySandboxStatus, readonly message: string }> {
    const transferFields = buildTransferActionFields(transfer)
    const previewResult = await remoteValue(
      current.client.remote.mayflyHost.sandboxAction(
        {
          sessionId: current.ref.sessionId,
          action: 'import-preview',
          ...transferFields,
        },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox import cancelled')
    this.poller.accept(current.ref, previewResult.status)
    const preview = previewResult.importPreview
    let overwriteConflicts = false
    if (preview !== undefined) {
      if (preview.fileCount === 0) {
        const message = preview.unchangedCount > 0
          ? this.t('No local workspace changes to import ({count} unchanged)', { count: preview.unchangedCount })
          : this.t('No local workspace changes to import')
        return { status: previewResult.status, message }
      }
      const hasImportConflicts = preview.conflictCount > 0
        || preview.conflicts.length > 0
        || preview.files.some(file => file.disposition === 'conflict')
      if (hasImportConflicts) {
        const confirmed = await this.confirmSessionOverlay(
          'import',
          SANDBOX_IMPORT_OVERLAY_ID,
          current,
          operation,
          () => sandboxImportConfirmNode(preview, this.t),
        )
        if (!operation.valid()) throw new Error('Sandbox import cancelled')
        if (!confirmed) {
          return { status: previewResult.status, message: this.t('Sandbox import cancelled') }
        }
        overwriteConflicts = true
      }
    }
    operation.assertWritable()
    const imported = await remoteValue(
      current.client.remote.mayflyHost.sandboxAction(
        {
          sessionId: current.ref.sessionId,
          action: 'import',
          ...(overwriteConflicts ? { onConflict: 'overwrite' } : {}),
          ...transferFields,
        },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox import cancelled')
    this.poller.accept(current.ref, imported.status)
    return { status: imported.status, message: imported.message }
  }

  private async executeExport(
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
    transfer?: SandboxTransferArgs,
  ): Promise<{ readonly status: MayflySandboxStatus, readonly message: string }> {
    const transferFields = buildTransferActionFields(transfer)
    const previewResult = await remoteValue(
      current.client.remote.mayflyHost.sandboxAction(
        {
          sessionId: current.ref.sessionId,
          action: 'export-preview',
          includeDiff: true,
          ...transferFields,
        },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox export cancelled')
    this.poller.accept(current.ref, previewResult.status)
    const preview = previewResult.exportPreview
    if (preview === undefined || preview.files.length === 0) {
      const unchangedCount = preview?.unchangedCount ?? 0
      const message = unchangedCount > 0
        ? this.t('No sandbox file changes to export ({count} unchanged)', { count: unchangedCount })
        : this.t('No sandbox file changes to export')
      return { status: previewResult.status, message }
    }
    const confirmed = await this.confirmSessionOverlay(
      'export',
      SANDBOX_EXPORT_OVERLAY_ID,
      current,
      operation,
      () => sandboxExportConfirmNode(preview, this.t),
    )
    if (!operation.valid()) throw new Error('Sandbox export cancelled')
    if (!confirmed) {
      return { status: previewResult.status, message: this.t('Sandbox export cancelled') }
    }
    operation.assertWritable()
    const hasExportConflicts = (preview.conflictCount ?? 0) > 0
      || (preview.conflicts?.length ?? 0) > 0
      || preview.files.some(file => file.disposition === 'conflict')
    const allowDirty = preview.localDirty && preview.mode !== 'paths'
    const applied = await remoteValue(
      current.client.remote.mayflyHost.sandboxAction(
        {
          sessionId: current.ref.sessionId,
          action: 'export-apply',
          confirm: true,
          ...(hasExportConflicts ? { onConflict: 'overwrite' } : {}),
          ...(allowDirty ? { allowDirty: true } : {}),
          ...transferFields,
        },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox export cancelled')
    this.poller.accept(current.ref, applied.status)
    return { status: applied.status, message: applied.message }
  }

  private async executeDestroy(
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
  ): Promise<{ readonly status: MayflySandboxStatus, readonly message: string }> {
    const status = await remoteValue(
      current.client.remote.mayflyHost.sandboxStatus(
        { sessionId: current.ref.sessionId },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox destroy cancelled')
    this.poller.accept(current.ref, status)
    const confirmed = await this.confirmSessionOverlay(
      'destroy',
      SANDBOX_DESTROY_OVERLAY_ID,
      current,
      operation,
      () => sandboxDestroyConfirmNode(status, this.t),
    )
    if (!operation.valid()) throw new Error('Sandbox destroy cancelled')
    if (!confirmed) {
      return { status, message: this.t('Sandbox destroy cancelled') }
    }
    operation.assertWritable()
    const destroyed = await remoteValue(
      current.client.remote.mayflyHost.sandboxAction(
        { sessionId: current.ref.sessionId, action: 'destroy', confirm: true },
        operation.signal,
      ),
    )
    if (!operation.valid()) throw new Error('Sandbox destroy cancelled')
    this.poller.accept(current.ref, destroyed.status)
    return { status: destroyed.status, message: destroyed.message }
  }

  private closeConfirmPanels(): void {
    for (const panel of this.confirmPanels.values()) panel.close()
    this.confirmPanels.clear()
  }

  private confirmSessionOverlay(
    kind: SandboxConfirmOverlayKind,
    overlayId: string,
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
    buildView: () => MayflyUiNode,
  ): Promise<boolean> {
    this.confirmPanels.get(kind)?.close()
    return new Promise(resolveConfirm => {
      let settled = false
      let panelRef: RemoteBrowserPanel | undefined
      const finish = (confirmed: boolean): void => {
        if (settled) return
        settled = true
        if (panelRef !== undefined && this.confirmPanels.get(kind) === panelRef) {
          this.confirmPanels.delete(kind)
        }
        resolveConfirm(confirmed)
      }
      const panel = openRemoteBrowser(this.options, {
        id: overlayId,
        scope: { kind: 'session', sessionId: current.ref.sessionId },
        signal: operation.signal,
        isCurrent: () => operation.valid(),
        view: buildView,
        action: event => {
          if (
            event.kind === 'activate'
            && (event.actionId === DECISION_YES || event.actionId === DECISION_NO)
          ) {
            finish(event.actionId === DECISION_YES)
            return { kind: 'completed', dismiss: true }
          }
          return { kind: 'completed' }
        },
        onClosed: () => {
          finish(false)
        },
      })
      panelRef = panel
      if (!settled && !panel.closed) {
        this.confirmPanels.set(kind, panel)
      }
      operation.onDispose(() => {
        panel.close()
        finish(false)
      })
      if (panel.closed) finish(false)
    })
  }

  private clearPresetWatchers(): void {
    for (const dispose of this.presetCleanups) dispose()
    this.presetCleanups.clear()
  }

  private readonly attach = (generation: number): void => {
    this.ticket += 1
    this.clearPresetWatchers()
    this.probeLifetime.abort()
    this.probeLifetime = new AbortController()
    this.closeConfirmPanels()
    this.poller.attach(null)
    if (this.configPanel !== undefined && this.configPanel.operation.valid()) {
      this.configPanel.refreshStatus()
    }
    const current = this.lifecycle.selection(generation)
    if (
      current !== undefined
      && (current.access === undefined || current.access === 'interactive')
      && isRemoteHostConnected(current.client)
    ) {
      void this.startPolling(current, generation)
      this.watchPresetOnboarding(current, generation)
    }
    this.publish()
  }

  private watchPresetOnboarding(current: RemoteFeatureSelection, generation: number): void {
    const presetFace = current.binding.session.projections?.faceOf?.('agentPreset')
    const check = (selectedPreset?: unknown): void => {
      if (!this.lifecycle.owns(generation) || this.stopped) return
      const activePreset = (selectedPreset === null || typeof selectedPreset === 'string'
        ? selectedPreset
        : undefined) ?? remoteAgentPresetSelection(presetFace?.getSnapshot())
      if (activePreset === MAYFLY_CLOUD_PRESET_ID) {
        void this.maybeAutoOpenOnboarding(current, generation)
      }
    }
    if (presetFace !== undefined) {
      this.presetCleanups.add(presetFace.subscribe(() => {
        check()
      }))
    }
    if (typeof current.client.remote.$on === 'function') {
      const remote = current.client.remote as HostClient['remote'] & {
        $on(event: 'agent-preset/selected', listener: (sessionId: unknown, presetId?: unknown) => void): () => void
      }
      this.presetCleanups.add(remote.$on('agent-preset/selected', (sessionId, presetId) => {
        if (sessionId === current.ref.sessionId) {
          check(presetId)
        }
      }))
    }
    check()
  }

  private async maybeAutoOpenOnboarding(
    current: RemoteFeatureSelection,
    lifecycleGeneration: number,
  ): Promise<void> {
    if (!this.lifecycle.owns(lifecycleGeneration) || this.stopped) return
    const client = current.client
    const hostGeneration = client.state.getSnapshot().generation
    if (this.onboardingAttempted.get(client) === hostGeneration) return
    this.onboardingAttempted.set(client, hostGeneration)

    const signal = this.probeLifetime.signal
    try {
      if (isSandboxOnboardingOverlayOpen(this.options.ctx.mayflyOverlays.list())) return
      const snapshot = await this.readPanelSnapshot(client, signal)
      if (!this.lifecycle.owns(lifecycleGeneration) || signal.aborted || this.stopped) return
      const latestSelection = this.lifecycle.selection(lifecycleGeneration)
      if (!isRemoteFeatureSelection(latestSelection, client, current.ref)) return
      if (isSandboxOnboardingOverlayOpen(this.options.ctx.mayflyOverlays.list())) return
      if (snapshot.settings.setupCompleted || snapshot.status?.sandboxId != null) return
      if (snapshot.credential.configured && hasConfiguredWorkspaceConfig(snapshot.status?.workspaceConfig)) return

      const unconfigured = !snapshot.credential.configured
        || (
          snapshot.baseSettings.apiUrl === ''
          && snapshot.baseSettings.sandboxUrl === ''
          && (snapshot.baseSettings.template === '' || snapshot.baseSettings.template === 'base')
        )
      if (!unconfigured) return

      await this.openConfigPanel(undefined, {
        onboarding: true,
        client,
        prefetched: snapshot,
      })
    } catch {
      // A later Host generation gets its own single readiness attempt.
    }
  }

  private async startPolling(current: RemoteFeatureSelection, generation: number): Promise<void> {
    const ticket = ++this.ticket
    const signal = this.probeLifetime.signal
    try {
      const capable = await hasMayflyHostFeature(current.client, 'sandbox', signal)
      if (!this.lifecycle.owns(generation) || ticket !== this.ticket || !capable) return
      this.poller.attach({ host: current.ref.host, sessionId: current.ref.sessionId })
    } catch {
      // Transient capability probe failure keeps the optional badge hidden until reconnect.
    }
  }

  private readonly publish = (): void => {
    const result = this.poller.snapshot().result
    if (result === undefined || !result.ok) {
      this.status.set(null)
      return
    }
    const nextSwarm = result.value.swarmEnabled === true
    if (nextSwarm !== this.lastSwarmEnabled) {
      this.lastSwarmEnabled = nextSwarm
      this.options.ctx.emit('mayfly/swarm-state-changed')
    }
    this.status.set(buildSandboxStatusNode(result.value))
  }
}

/** Mount passive Host sandbox status polling and the `/sandbox` and `/swarm` commands. */
export function mountSandboxFeature(options: RemoteFeatureContext): () => void {
  const controller = new RemoteSandboxController(options)
  const unregisterSandbox = options.commands.register({
    name: 'sandbox',
    scope: 'sessionless',
    description: 'Configure or control the cloud sandbox (config, status, wake, pause, import/export [path...] [--branch <name>], rebuild, destroy)',
    input: { hint: '[config|status|wake|pause|import [path...] [--branch <name>]|export [path...] [--branch <name>]|rebuild|destroy]' },
    execute: controller.execute,
  })
  const unregisterSwarm = options.commands.register({
    name: 'swarm',
    scope: 'sessionless',
    acceptsAttachments: true,
    description: 'Run a prompt in Swarm mode or enable, disable, or inspect Swarm shared-board mode',
    input: { hint: '[<prompt>|on [title]|off|status]' },
    execute: controller.executeSwarm,
  })
  return () => {
    unregisterSwarm()
    unregisterSandbox()
    controller.dispose()
  }
}
