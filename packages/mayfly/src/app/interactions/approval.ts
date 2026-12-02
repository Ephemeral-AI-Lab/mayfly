/**
 * Exact-selection Remote approval waterfalls, allowances, and rejection steering.
 * @module @ephemeral-ai/mayfly/app/interactions/approval
 */

import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { decisionArmMs, type MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import type { MayflyUiActionReply } from '@ephemeral-ai/mayfly-ui'
import type { HostClient, SessionRef } from '../../client/types.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { editLocalText, resolveExternalEditorCommand } from '../local/external-editor.ts'
import { DECISION, DecisionCard } from '../../components/decision-card.ts'
import { readDecision } from './decision-actions.ts'
import { onApprovalRequest, type ApprovalOutcome, type ApprovalRequest } from './official.ts'
import { requestOverlay, type RemoteRequestOverlay } from './request-overlay.ts'
import { isRemoteFeatureSelection } from './selection.ts'

const DELEGATE = Symbol('remote approval delegates')

interface ApprovalAnswer {
  readonly outcome: ApprovalOutcome
  readonly session?: boolean
  readonly reason?: string
}

interface ApprovalEntry {
  readonly client: HostClient
  readonly ref: SessionRef
  readonly request: ApprovalRequest
  readonly next: () => Promise<ApprovalOutcome>
  readonly requestKey?: string
  readonly resolve: (outcome: ApprovalOutcome | Promise<ApprovalOutcome>) => void
  readonly reject: (error: unknown) => void
  readonly binding: SessionBinding
  readonly generation: number
  overlay?: RemoteRequestOverlay<ApprovalAnswer | typeof DELEGATE>
  readonly onAbort: () => void
  settled: boolean
}

const FILE_CHANGES = /^(?:edit|write|multi_?edit|apply_patch|notebook_?edit|str_replace_editor)$/u
const CODE_TOOLS = /^run_code$/u
const SHELL_TOOLS = /^(?:bash|sh|shell|terminal|exec|execute|run_command|command)$/u

function externalOpenLabels(toolName: string, t: MayflyTranslate): { readonly label: string; readonly hintLabel: string } {
  if (FILE_CHANGES.test(toolName)) return { label: t('Open diff'), hintLabel: t('open diff') }
  if (CODE_TOOLS.test(toolName)) return { label: t('Open code'), hintLabel: t('open code') }
  if (SHELL_TOOLS.test(toolName)) return { label: t('Open command'), hintLabel: t('open command') }
  return { label: t('Open details'), hintLabel: t('open details') }
}

function card(request: ApprovalRequest, queue: string | undefined, t: MayflyTranslate) {
  const open = externalOpenLabels(request.toolName, t)
  return DecisionCard({
    title: t('Decide'),
    ...queue === undefined ? {} : { queue },
    options: [
      { id: 'allow-once', label: t('Allow once') },
      { id: 'allow-session', label: t('Allow {tool} for this session', { tool: request.toolName }) },
      { id: 'reject', label: t('Reject') },
    ],
    note: { label: t('Feedback'), placeholder: t('type to explain…') },
    keys: [{ id: 'open', semantic: 'external', label: open.label, hintLabel: open.hintLabel }],
  })
}

function callDocumentBody(raw: string, toolName: string): string {
  let args: unknown
  try { args = JSON.parse(raw) as unknown } catch { return raw }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return raw
  const values = args as Readonly<Record<string, unknown>>
  const text = (key: string): string | undefined => typeof values[key] === 'string' ? values[key] : undefined
  const path = text('file_path') ?? text('path')
  if (toolName === 'apply_patch' && text('input') !== undefined) return text('input')!
  if (text('old_string') !== undefined || text('new_string') !== undefined) return `${path ?? ''}\n\n--- old\n${text('old_string') ?? ''}\n\n+++ new\n${text('new_string') ?? ''}\n`
  if (text('old_str') !== undefined || text('new_str') !== undefined) return `${path ?? ''}\n\n--- old\n${text('old_str') ?? ''}\n\n+++ new\n${text('new_str') ?? ''}\n`
  if (text('file_text') !== undefined) return `${path ?? ''}\n\n${text('file_text')}\n`
  if (text('content') !== undefined) return `${path ?? ''}\n\n${text('content')}\n`
  if (text('code') !== undefined) return text('code')!
  return text('command') ?? JSON.stringify(args, null, 2)
}

/** Read the exact native call's command, code, patch, or file change without retaining another event history. */
function documentOf(entry: ApprovalEntry): string {
  const call = entry.request.callId === undefined ? undefined : entry.binding.eventSource.getSnapshot().entries.findLast(item => item.type === 'event' && item.event.type === 'tool/call' && item.event.data.callId === entry.request.callId)
  const raw = call?.type === 'event' && call.event.type === 'tool/call' ? call.event.data.arguments : undefined
  if (raw === undefined) return entry.request.reason ?? entry.request.toolName
  const body = callDocumentBody(raw, entry.request.toolName)
  const reason = entry.request.reason?.trim()
  return reason !== undefined && reason.includes('\n') ? `${reason}\n\n---\n\n${body}` : body
}

function answer(event: Parameters<typeof readDecision>[0]): ApprovalAnswer | undefined {
  const read = readDecision(event)
  if (read === undefined) return undefined
  if (read.action === 'send') return read.note === '' ? undefined : { outcome: 'rejected', reason: read.note }
  if (read.choice === 'allow-once') return { outcome: 'allowed-once' }
  if (read.choice === 'allow-session') return { outcome: 'allowed-once', session: true }
  return { outcome: 'rejected', ...read.note === '' ? {} : { reason: read.note } }
}

class RemoteApprovalController {
  private readonly listeners = new Map<HostClient, () => void>()
  private readonly allowances = new WeakMap<HostClient, Map<string, Set<string>>>()
  private readonly requestKeys = new WeakMap<HostClient, Set<string>>()
  private readonly entries: ApprovalEntry[] = []
  private active: ApprovalEntry | undefined
  private readonly offTopology: () => void
  private readonly offLocale: () => void
  private sequence = 0
  private disposed = false

  constructor(private readonly options: RemoteFeatureContext) {
    this.reconcile()
    this.offTopology = this.options.hosts.subscribe(this.reconcile)
    this.offLocale = this.options.subscribeLocale(() => this.publish())
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.offTopology()
    this.offLocale()
    for (const dispose of this.listeners.values()) dispose()
    this.listeners.clear()
    for (const entry of this.entries.slice()) this.settle(entry, DELEGATE)
  }

  private readonly reconcile = (): void => {
    if (this.disposed) return
    const attached = new Set(this.options.hosts.list())
    for (const [client, dispose] of this.listeners) {
      if (attached.has(client)) continue
      dispose()
      this.listeners.delete(client)
      this.allowances.delete(client)
      this.requestKeys.delete(client)
    }
    for (const entry of this.entries.slice()) {
      if (!attached.has(entry.client) || !this.isCurrent(entry)) this.settle(entry, DELEGATE)
    }
    for (const client of attached) {
      if (this.listeners.has(client)) continue
      const receive = this.receive.bind(this)
      const offRequest = onApprovalRequest(client, function (this: Context, request: ApprovalRequest, next: () => Promise<ApprovalOutcome>) {
        const sessionId = client.sessions.scopeOf(this)
        return receive(client, sessionId, request, next)
      })
      const offState = client.state.subscribe(() => {
        for (const entry of this.entries.slice()) if (entry.client === client && !this.isCurrent(entry)) this.settle(entry, DELEGATE)
      })
      this.listeners.set(client, () => { offRequest(); offState() })
    }
    this.startNext()
  }

  private receive(
    client: HostClient,
    sessionId: SessionId | undefined,
    request: ApprovalRequest,
    next: () => Promise<ApprovalOutcome>,
  ): Promise<ApprovalOutcome> {
    if (this.disposed || sessionId === undefined || request.toolName.trim() === '') return next()
    const ref: SessionRef = { host: client.key, sessionId }
    const current = this.options.hosts.current()
    if (!isRemoteFeatureSelection(current, client, ref)) return next()
    if (request.signal?.aborted) return Promise.resolve<ApprovalOutcome>('cancelled')
    if (this.allowed(client, sessionId, request.toolName)) return Promise.resolve<ApprovalOutcome>('allowed-once')
    const requestKey = request.callId === undefined ? undefined : `${String(sessionId)}:${String(request.callId)}`
    const keys = this.requestKeys.get(client) ?? new Set<string>()
    if (requestKey !== undefined) {
      if (keys.has(requestKey)) return next()
      keys.add(requestKey)
      this.requestKeys.set(client, keys)
    }
    return new Promise<ApprovalOutcome>((resolve, reject) => {
      const entry: ApprovalEntry = {
        client, ref, request, next, binding: current.binding, generation: client.state.getSnapshot().generation,
        ...requestKey === undefined ? {} : { requestKey }, resolve, reject, settled: false,
        onAbort: () => this.settle(entry, 'cancelled'),
      }
      this.entries.push(entry)
      request.signal?.addEventListener('abort', entry.onAbort, { once: true })
      this.publish()
      this.startNext()
    })
  }

  private startNext(): void {
    if (this.disposed || this.active !== undefined) return
    const entry = this.entries[0]
    if (entry === undefined) return
    if (!this.isCurrent(entry)) {
      this.settle(entry, DELEGATE)
      return
    }
    if (this.allowed(entry.client, entry.ref.sessionId, entry.request.toolName)) {
      this.settle(entry, 'allowed-once')
      return
    }
    this.active = entry
    this.options.ctx.emit('mayfly/decision-wait-changed', { kind: 'approval' })
    const id = `remote.approval.${String(++this.sequence)}`
    entry.overlay = requestOverlay<ApprovalAnswer | typeof DELEGATE>(this.options.ctx, {
      id,
      title: this.options.t('Approve {tool}?', { tool: entry.request.toolName }),
      scope: { kind: 'session', sessionId: entry.ref.sessionId },
      isCurrent: () => this.isCurrent(entry),
      subscribeLocale: this.options.subscribeLocale,
      dismissal: 'discard',
      bare: true,
      contentScroll: true,
      armMs: decisionArmMs,
      view: () => card(entry.request, this.entries.length > 1 ? this.options.t('{index} of {total} waiting', { index: 1, total: this.entries.length }) : undefined, this.options.t),
      answer,
      onAction: (event, context) => {
        if (event.kind === 'activate' && event.actionId === 'open') return this.openDocument(entry, context.signal)
        const read = readDecision(event)
        if (read?.action === 'send' && read.note === '') {
          return { kind: 'invalid', errors: [{ pagePath: [], formId: DECISION.note, fieldId: DECISION.field, message: this.options.t('Write what to change first') }] }
        }
        return undefined
      },
      cancelled: reason => reason === 'dismiss' ? { outcome: 'rejected' as const } : DELEGATE,
    })
    void entry.overlay.result.then(
      result => {
        if (entry.settled) return
        if (result !== DELEGATE) {
          if (result.session === true) this.allow(entry.client, entry.ref.sessionId, entry.request.toolName)
          if (result.reason !== undefined) this.steer(entry, result.reason)
        }
        this.settle(entry, result === DELEGATE ? DELEGATE : result.outcome)
      },
      () => this.settle(entry, 'unavailable'),
    )
  }

  private settle(entry: ApprovalEntry, outcome: ApprovalOutcome | typeof DELEGATE): void {
    if (entry.settled) return
    entry.settled = true
    this.entries.splice(this.entries.indexOf(entry), 1)
    if (this.active === entry) {
      this.active = undefined
      this.options.ctx.emit('mayfly/decision-wait-changed', undefined)
    }
    if (entry.requestKey !== undefined) this.requestKeys.get(entry.client)?.delete(entry.requestKey)
    entry.request.signal?.removeEventListener('abort', entry.onAbort)
    entry.overlay?.cancel()
    this.publish()
    try {
      entry.resolve(outcome === DELEGATE ? entry.next() : outcome)
    } catch (error) {
      entry.reject(error)
    }
    this.startNext()
  }

  private isCurrent(entry: ApprovalEntry): boolean {
    return !this.disposed
      && this.options.hosts.list().includes(entry.client)
      && isRemoteFeatureSelection(this.options.hosts.current(), entry.client, entry.ref)
      && this.options.hosts.current()?.binding === entry.binding
      && entry.client.state.getSnapshot().generation === entry.generation
  }

  /** Publish readonly facts of real native requests; the shared stream presents their pending calls. */
  private publish(): void {
    const locale = this.options.ctx.get('mayflyLocale')?.snapshot.locale
    this.options.ctx.emit('mayfly/decision-requests-changed', 'approval', this.entries.map(({ request }) => {
      const reason = request.displayReason === undefined ? request.reason : request.displayReason[locale ?? ''] ?? request.displayReason.en
      return {
        type: 'approval' as const, toolName: request.toolName,
        ...request.callId === undefined ? {} : { callId: String(request.callId) },
        ...reason === undefined ? {} : { reason },
      }
    }))
    this.active?.overlay?.refresh()
  }

  private async openDocument(entry: ApprovalEntry, signal: AbortSignal): Promise<MayflyUiActionReply> {
    const command = resolveExternalEditorCommand(process.env, this.options.ctx.get('mayflyInteractionState')?.settingsSource().editorCommand ?? '')
    if (command === undefined) return { kind: 'failed', message: this.options.t('no editor configured ($VISUAL/$EDITOR)') }
    const pending = (): boolean => !signal.aborted && !entry.settled && this.isCurrent(entry)
    try {
      await this.options.screen.suspend(async () => {
        if (pending()) await editLocalText(documentOf(entry), command, signal)
      })
      return pending() ? { kind: 'completed' } : { kind: 'cancelled' }
    } catch {
      return pending() ? { kind: 'failed', message: this.options.t('The editor could not be opened') } : { kind: 'cancelled' }
    }
  }

  private allowed(client: HostClient, sessionId: SessionId, tool: string): boolean {
    return this.allowances.get(client)?.get(String(sessionId))?.has(tool) === true
  }

  private allow(client: HostClient, sessionId: SessionId, tool: string): void {
    const sessions = this.allowances.get(client) ?? new Map<string, Set<string>>()
    const tools = sessions.get(String(sessionId)) ?? new Set<string>()
    tools.add(tool)
    sessions.set(String(sessionId), tools)
    this.allowances.set(client, sessions)
  }

  private steer(entry: ApprovalEntry, reason: string): void {
    const binding = entry.binding
    const text = `User rejected ${entry.request.toolName}: ${reason}`
    void binding.session.prompt([{ type: 'text', text }], 'steer').then(result => {
      if (!result.ok && this.isCurrent(entry)) this.options.notice.set(result.error.message)
    }).catch((error: unknown) => {
      if (this.isCurrent(entry)) this.options.notice.set(error instanceof Error ? error.message : String(error))
    })
  }
}

/** Mount per-Host approval listeners and delegate every pending request on teardown. */
export function mountApprovalInteractions(options: RemoteFeatureContext): () => void {
  const controller = new RemoteApprovalController(options)
  return controller.dispose
}
