/**
 * Agent Team browser (`/team`), `/team [on|off]` command, Web-parity root-only toggle + disable confirmation, and
 * owner subagent navigation reusing the shared side-view slot.
 * @module @ephemeral-ai/mayfly/app/operations/team
 */

import { SessionId } from '@deepseek-ai/dsh-session/types'
import { DECISION_NO, DECISION_YES, decisionStrip, type MayflyTranslate, type MayflyUiActionEvent, type MayflyUiActionReply, type MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import {
  mountTeamLocale,
  readSubagentIdentity,
  readTeamProjection,
  TEAM_LIST_ID,
  TEAM_LIST_NARROW_ID,
  TEAM_OPEN_ACTION,
  TEAM_TOGGLE_ACTION,
  teamDisableConfirmation,
  teamMembers,
  teamModeFacts,
  teamPanelModel,
  teamRowIds,
  teamRowOwner,
  type TeamModeFacts,
} from '../../interaction/team-model.ts'
import type { RemoteFeatureSelection } from '../features.ts'
import { hasMayflyHostFeature } from '../features/capabilities.ts'
import { RemoteFeatureController, type RemoteFeatureOperation, remoteErrorMessage, remoteValue } from '../features/official.ts'
import { remoteAgentPresetSelection } from '../features/presets.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import type { RemoteOperationsContext } from './support.ts'

const COLD_ROLE = 'remote-agents-cold'
const MAYFLY_SWARM_NATIVE_PRESETS = new Set(['mayfly-standard', 'mayfly-cloud'])

class RemoteTeamController extends RemoteFeatureController<RemoteOperationsContext['base']> {
  private readonly t: MayflyTranslate
  private browserOperation: RemoteFeatureOperation | undefined
  private sessionlessClose: (() => void) | undefined
  private confirmPanel: RemoteBrowserPanel | undefined
  private stopped = false

  constructor(private readonly teamContext: RemoteOperationsContext) {
    super(teamContext.base)
    this.t = mountTeamLocale(teamContext.base.ctx)
  }

  override dispose(): void {
    this.stopped = true
    this.sessionlessClose?.()
    this.confirmPanel?.close()
    this.confirmPanel = undefined
    super.dispose()
  }

  private modeOf(current: RemoteFeatureSelection): TeamModeFacts {
    const projections = current.binding.session.projections
    const origin = current.client.sessions?.list?.getSnapshot().byId[current.ref.sessionId]?.origin
    return teamModeFacts({
      kind: current.kind,
      subagent: readSubagentIdentity(projections.faceOf('subagent').getSnapshot()),
      origin,
      team: readTeamProjection(projections.faceOf('agentTeam').getSnapshot()),
      modelSelection: projections.faceOf('modelSelection').getSnapshot(),
    })
  }

  private async enableRefusal(
    current: RemoteFeatureSelection,
    operation: RemoteFeatureOperation,
    signal: AbortSignal = operation.signal,
  ): Promise<string | undefined> {
    const presetId = remoteAgentPresetSelection(current.binding.session.projections.faceOf('agentPreset')?.getSnapshot())
    if (presetId != null && MAYFLY_SWARM_NATIVE_PRESETS.has(presetId)) {
      return this.t('{preset} uses Swarm mode (/swarm) instead of Agent team', { preset: presetId })
    }
    const hasSandbox = await hasMayflyHostFeature(current.client, 'sandbox', signal).catch(() => false)
    if (!operation.valid() || signal.aborted || !hasSandbox || typeof current.client.remote.mayflyHost?.sandboxStatus !== 'function') {
      return undefined
    }
    const status = await remoteValue(
      current.client.remote.mayflyHost.sandboxStatus({ sessionId: current.ref.sessionId }, signal),
    ).catch(() => undefined)
    if (!operation.valid() || signal.aborted) return undefined
    if (status?.swarmEnabled === true) {
      return this.t('Swarm mode is active; run /swarm off first')
    }
    return undefined
  }

  private confirmDisable(current: RemoteFeatureSelection, operation: RemoteFeatureOperation): Promise<boolean> {
    this.confirmPanel?.close()
    return new Promise(resolve => {
      let settled = false
      const finish = (confirmed: boolean): void => {
        if (settled) return
        settled = true
        if (this.confirmPanel === panel) this.confirmPanel = undefined
        resolve(confirmed)
      }
      const panel = openRemoteBrowser(this.teamContext.base, {
        id: 'mayfly.team.confirm',
        scope: { kind: 'session', sessionId: current.ref.sessionId },
        signal: operation.signal,
        isCurrent: () => operation.valid(),
        view: () => {
          const confirmation = teamDisableConfirmation(this.t)
          return decisionStrip({
            title: confirmation.title,
            detail: confirmation.detail,
            yesLabel: confirmation.confirmLabel,
            noLabel: confirmation.cancelLabel,
            actionsId: 'team-confirm-actions',
          })
        },
        action: event => {
          if (event.kind === 'activate' && (event.actionId === DECISION_YES || event.actionId === DECISION_NO)) {
            finish(event.actionId === DECISION_YES)
            return { kind: 'completed', dismiss: true }
          }
          return { kind: 'completed' }
        },
        onClosed: () => { finish(false) },
      })
      this.confirmPanel = panel
      operation.onDispose(() => { panel.close(); finish(false) })
      if (panel.closed) finish(false)
    })
  }

  private async toggleFromCommand(current: RemoteFeatureSelection, desired: boolean, caller: AbortSignal): Promise<void> {
    const operation = this.sessionOperation(current, caller)
    if (operation === undefined) return
    try {
      operation.assertWritable()
      const mode = this.modeOf(current)
      if (!mode.root) {
        this.teamContext.base.notice.set(this.t('Team mode can only be configured on a root session'), 'error')
        return
      }
      if (mode.enabled === desired) {
        this.teamContext.base.notice.set(this.t(desired ? 'Agent teamwork is already on' : 'Agent teamwork is already off'), 'info')
        return
      }
      if (desired) {
        const refusal = await this.enableRefusal(current, operation)
        if (!operation.valid()) return
        if (refusal !== undefined) {
          this.teamContext.base.notice.set(refusal, 'error')
          return
        }
      }
      if (!desired && mode.confirmDisable) {
        const confirmed = await this.confirmDisable(current, operation)
        if (!confirmed || !operation.valid()) return
      }
      operation.assertWritable()
      await remoteValue(current.client.remote.agentTeams.setEnabled(current.ref.sessionId, desired, operation.signal))
      if (!operation.valid()) return
      this.teamContext.base.notice.set(this.t(desired ? 'Agent teamwork enabled' : 'Agent teamwork disabled'), 'success')
    } catch (error) {
      if (operation.valid()) this.teamContext.base.notice.set(remoteErrorMessage(error), 'error')
    } finally {
      operation.dispose()
    }
  }

  private async open(current: RemoteFeatureSelection, caller: AbortSignal): Promise<void> {
    this.sessionlessClose?.()
    this.browserOperation?.dispose()
    const operation = this.sessionOperation(current, caller)
    if (operation === undefined) return
    this.browserOperation = operation
    let browser: RemoteBrowserPanel | undefined
    let focused: string | undefined
    let detailMode = false
    const projections = current.binding.session.projections
    const snapshot = () => {
      const team = readTeamProjection(projections.faceOf('agentTeam').getSnapshot()) ?? { enabled: false, tasks: [] }
      const members = teamMembers(team, projections.faceOf('subagentCatalog').getSnapshot(), current.client.sessions?.list?.getSnapshot().byId)
      return { team, members, mode: this.modeOf(current) }
    }
    const syncFocus = (): void => {
      const ids = teamRowIds(snapshot())
      if (focused === undefined || !ids.includes(focused)) focused = ids[0]
      if (detailMode && focused === undefined) detailMode = false
    }
    const refresh = (): void => {
      if (!operation.valid()) return
      syncFocus()
      browser?.refresh()
    }
    const action = async (event: MayflyUiActionEvent, owner: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
      if (!operation.valid() || owner.signal.aborted) return { kind: 'cancelled' }
      const currentFacts = snapshot()
      if (event.kind === 'selection-accept' && (event.controlId === TEAM_LIST_ID || event.controlId === TEAM_LIST_NARROW_ID)) {
        const selected = event.selectedIds[0]
        if (selected === undefined) return { kind: 'completed' }
        focused = selected
        if (event.controlId === TEAM_LIST_NARROW_ID) {
          detailMode = true
          browser?.refresh()
          return { kind: 'completed' }
        }
        const ownerId = teamRowOwner(currentFacts, selected)
        if (ownerId === undefined) return { kind: 'failed', message: this.t('No owner yet') }
        const opening = this.sessionOperation(current, caller)!
        browser!.close()
        return await this.openOwner(current, ownerId, opening)
      }
      if (event.kind === 'activate' && event.actionId === TEAM_OPEN_ACTION) {
        const rowId = event.inputs?.selections?.find(selection => selection.selectedIds.length > 0)?.selectedIds[0] ?? focused
        const ownerId = rowId === undefined ? undefined : teamRowOwner(currentFacts, rowId)
        if (ownerId === undefined) return { kind: 'failed', message: this.t('No owner yet') }
        const opening = this.sessionOperation(current, caller)!
        browser!.close()
        return await this.openOwner(current, ownerId, opening)
      }
      if (event.kind !== 'activate' || event.actionId !== TEAM_TOGGLE_ACTION) return { kind: 'completed' }
      if (!currentFacts.mode.root) return { kind: 'failed', message: this.t('Team mode can only be configured on a root session') }
      const signal = AbortSignal.any([operation.signal, owner.signal])
      try {
        operation.assertWritable()
        const desired = !currentFacts.mode.enabled
        if (desired) {
          const refusal = await this.enableRefusal(current, operation, signal)
          if (!operation.valid() || owner.signal.aborted) return { kind: 'cancelled' }
          if (refusal !== undefined) return { kind: 'failed', message: refusal }
        }
        await remoteValue(current.client.remote.agentTeams.setEnabled(current.ref.sessionId, desired, signal))
        if (!operation.valid() || owner.signal.aborted) return { kind: 'cancelled' }
        browser?.refresh()
        return { kind: 'completed', feedback: { severity: 'success', message: this.t(desired ? 'Agent teamwork enabled' : 'Agent teamwork disabled') } }
      } catch (error) {
        return operation.valid() && !owner.signal.aborted ? { kind: 'failed', message: remoteErrorMessage(error) } : { kind: 'cancelled' }
      }
    }
    syncFocus()
    operation.onDispose(() => {
      if (this.browserOperation === operation) this.browserOperation = undefined
      if (browser?.closed === false) browser.close()
    })
    browser = openRemoteBrowser(this.teamContext.base, {
      id: 'mayfly.team',
      scope: { kind: 'session', sessionId: current.ref.sessionId },
      signal: operation.signal,
      isCurrent: () => operation.valid(),
      view: () => teamPanelModel(snapshot(), this.t, { focused, detailMode }),
      observe: event => {
        if (!operation.valid() || event.kind !== 'focus-change') return
        if (event.controlId !== TEAM_LIST_ID && event.controlId !== TEAM_LIST_NARROW_ID) return
        if (event.itemId === undefined || event.itemId === focused) return
        focused = event.itemId
        browser?.refresh()
      },
      action,
      back: () => {
        if (!detailMode) return false
        detailMode = false
        browser?.refresh()
        return true
      },
      onClosed: () => { operation.dispose() },
    })
    if (!operation.valid()) return
    for (const key of ['agentTeam', 'subagentCatalog', 'subagent', 'modelSelection'] as const) {
      operation.onDispose(projections.faceOf(key).subscribe(refresh))
    }
    if (current.client.sessions?.list !== undefined) {
      operation.onDispose(current.client.sessions.list.subscribe(refresh))
    }
  }

  private async openOwner(current: RemoteFeatureSelection, ownerId: string, operation: RemoteFeatureOperation): Promise<MayflyUiActionReply> {
    if (ownerId === current.ref.sessionId) {
      this.teamContext.options.showPrimary?.()
      operation.dispose()
      return { kind: 'completed' }
    }
    try {
      const catalog = current.binding.session.projections.faceOf('subagentCatalog').getSnapshot()
      if (Array.isArray(catalog) && catalog.some(entry => typeof entry === 'object' && entry !== null && Reflect.get(entry, 'id') === ownerId && Reflect.get(entry, 'mode') === 'external')) {
        return { kind: 'failed', message: this.t('External subagents have no local conversation') }
      }
      const sessions = current.client.sessions
      if (sessions === undefined) return { kind: 'failed', message: this.t('Owner subagent conversation is unavailable') }
      const targetId = SessionId(ownerId)
      let address = sessions.subagentAddress(targetId)
      if (address === undefined || address.mode === 'unknown') {
        await sessions.refreshProjections(current.ref.sessionId)
        if (!operation.valid()) return { kind: 'cancelled' }
        address = sessions.subagentAddress(targetId)
      }
      if (address === undefined || address.mode === 'unknown') {
        return { kind: 'failed', message: this.t('Owner subagent conversation is unavailable') }
      }
      const live = address.mode === 'continuable'
        ? (await remoteValue(current.client.remote.session.list({}, operation.signal))).items.some(summary => summary.sessionId === address.childSessionId && summary.agentAvailable)
        : false
      if (!operation.valid()) return { kind: 'cancelled' }
      const parent = { host: current.ref.host, sessionId: address.parentSessionId }
      const child = { host: current.ref.host, sessionId: address.childSessionId }
      const lease = this.teamContext.options.btw.retainColdSubagentView(parent, child, COLD_ROLE)
      let presented = false
      await this.teamContext.presentSlot.adopt(child, lease, () => {
        presented = true
        const resolved = sessions.subagentAddress(child.sessionId) ?? address
        const summary = sessions.list.getSnapshot().byId[child.sessionId]
        return {
          kind: 'subagent',
          access: resolved.mode === 'continuable' ? (live ? 'interactive' : 'resumable') : 'readonly',
          address: resolved,
          ...summary?.displayTitle === undefined ? {} : { label: summary.displayTitle },
          ...summary?.cwd === undefined ? {} : { cwd: summary.cwd },
        }
      }, { signal: operation.signal, isCurrent: () => operation.valid() })
      return presented ? { kind: 'completed' } : { kind: 'cancelled' }
    } catch (error) {
      return operation.valid() ? { kind: 'failed', message: remoteErrorMessage(error) } : { kind: 'cancelled' }
    } finally {
      operation.dispose()
    }
  }

  private openSessionless(caller: AbortSignal): void {
    this.browserOperation?.dispose()
    this.sessionlessClose?.()
    if (this.stopped || caller.aborted) return
    const startupTeam = this.teamContext.base.startupTeam
    const lifetime = new AbortController()
    const combined = AbortSignal.any([lifetime.signal, caller])
    const isCurrent = (): boolean => !this.stopped && !combined.aborted && this.context.hosts.current() === undefined
    let browser: RemoteBrowserPanel | undefined
    let closed = false
    let offHosts: (() => void) | undefined
    const cleanup = (): void => {
      if (closed) return
      closed = true
      lifetime.abort()
      offHosts?.()
      offHosts = undefined
      if (this.sessionlessClose === cleanup) this.sessionlessClose = undefined
      if (browser?.closed === false) browser.close()
    }
    this.sessionlessClose = cleanup
    const snapshot = () => {
      const enabled = startupTeam?.pending() ?? false
      return {
        team: { enabled, tasks: [] },
        members: [],
        mode: { root: true, enabled, confirmDisable: false },
        nextSession: true,
      }
    }
    browser = openRemoteBrowser(this.teamContext.base, {
      id: 'mayfly.team',
      scope: { kind: 'app', targetId: 'mayfly.team' },
      signal: combined,
      isCurrent,
      view: () => teamPanelModel(snapshot(), this.t),
      action: event => {
        if (!isCurrent()) return { kind: 'cancelled', dismiss: true }
        if (event.kind !== 'activate' || event.actionId !== TEAM_TOGGLE_ACTION) return { kind: 'completed' }
        if (startupTeam === undefined) return { kind: 'failed', message: this.t('Team mode is unavailable') }
        const desired = !startupTeam.pending()
        startupTeam.set(desired)
        browser?.refresh()
        return {
          kind: 'completed',
          feedback: {
            severity: 'success',
            message: this.t(desired ? 'Agent teamwork on for the next session' : 'Agent teamwork off for the next session'),
          },
        }
      },
      onClosed: cleanup,
    })
    if (closed) return
    offHosts = this.context.hosts.subscribe(() => {
      if (closed) return
      if (!isCurrent()) cleanup()
      else browser?.refresh()
    })
  }

  readonly execute = async (rawInput: string, caller: AbortSignal): Promise<void> => {
    if (caller.aborted || this.stopped) return
    const input = rawInput.trim()
    if (input !== '' && input !== 'on' && input !== 'off') throw new Error('usage: /team [on|off]')
    const current = this.context.hosts.current()
    if (current === undefined) {
      if (input === '') {
        if (this.teamContext.base.ctx.mayflyOverlays?.focus('mayfly.team')) return
        this.openSessionless(caller)
        return
      }
      const startupTeam = this.teamContext.base.startupTeam
      if (startupTeam === undefined) {
        this.teamContext.base.notice.set(this.t('Team mode is unavailable'), 'error')
        return
      }
      const desired = input === 'on'
      startupTeam.set(desired)
      this.teamContext.base.notice.set(this.t(desired ? 'Agent teamwork on for the next session' : 'Agent teamwork off for the next session'), 'info')
      return
    }
    if (input === '') {
      await this.open(current, caller)
      return
    }
    await this.toggleFromCommand(current, input === 'on', caller)
  }
}

/**
 * Mount the `/team [on|off]` command and browser overlay.
 * @param context - shared operations context and side-view lease owner.
 * @returns disposer releasing command registration and active panels.
 */
export function mountRemoteTeamOperations(context: RemoteOperationsContext): () => void {
  const controller = new RemoteTeamController(context)
  const unregister = context.base.commands.register({
    name: 'team',
    scope: 'sessionless',
    description: 'Inspect Agent Team tasks and members or toggle team mode',
    input: { hint: '[on|off]' },
    execute: controller.execute,
  })
  return () => { unregister(); controller.dispose() }
}
