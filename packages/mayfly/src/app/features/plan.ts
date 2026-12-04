/**
 * Native plan projection and command behavior, next-Session pending selection,
 * and compact `/mode` quick-switcher panel (Plan + Agent Team + Permissions).
 * @module @ephemeral-ai/mayfly/app/features/plan
 */

import { memoizedLocaleTranslator } from '../../frontend/locale.ts'
import type { SettingsDescribeValue } from '@deepseek-ai/dsh-api-remotes/client'
import type { MayflyStatusNode, MayflyStatusRegistration, MayflyTranslate, MayflyUiActionReply } from '@ephemeral-ai/mayfly-ui'
import { MODE_LIST_ID, modePanelModel, type ModePanelFacts, type ModeToolModulesFacts } from '../../interaction/mode-model.ts'
import { mountTeamLocale, readSubagentIdentity, readTeamProjection, teamModeFacts } from '../../interaction/team-model.ts'
import type { HostClient } from '../../client/types.ts'
import type { RemoteFeatureContext, RemoteFeatureSelection } from '../features.ts'
import { hasMayflyHostFeature } from './capabilities.ts'
import { isRemoteFeatureSelection } from './contracts.ts'
import { isRemoteHostConnected, RemoteFeatureLifecycle } from './lifecycle.ts'
import {
  assertRemoteSessionWritable,
  onRemoteSettingsDocumentUpdated,
  remoteErrorMessage,
  remoteStringProjection,
  remoteValue,
} from './official.ts'
import { RemoteConfigurationHost } from './configuration-host.ts'
import type { RemotePermissionCatalog } from './permissions.ts'
import { remoteAgentPresetSelection } from './presets.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'

interface PlanProjection {
  readonly active: boolean
  readonly pending: boolean
}

type ToolModuleKey = 'todo' | 'schedule' | 'web' | 'goal'

interface MayflyToolsSettingsSnapshot {
  readonly facts: ModeToolModulesFacts
  readonly revision: number | undefined
}

const MAYFLY_SWARM_NATIVE_PRESETS = new Set(['mayfly-standard', 'mayfly-cloud'])

function parseMayflyToolsSettings(described: SettingsDescribeValue | undefined): MayflyToolsSettingsSnapshot | undefined {
  if (described === undefined) return undefined
  const mayflyNs = described.namespaces.find(entry => String(entry.ns) === 'mayfly')
  if (mayflyNs === undefined) return undefined
  const rawValue = mayflyNs.value
  const rawTools = rawValue !== null && typeof rawValue === 'object' && !Array.isArray(rawValue)
    ? (rawValue as Record<string, unknown>)['tools']
    : undefined
  const tools = rawTools !== null && typeof rawTools === 'object' && !Array.isArray(rawTools)
    ? rawTools as Record<string, unknown>
    : {}
  return {
    facts: {
      writable: described.writable === true,
      todo: typeof tools['todo'] === 'boolean' ? tools['todo'] : true,
      schedule: typeof tools['schedule'] === 'boolean' ? tools['schedule'] : true,
      web: typeof tools['web'] === 'boolean' ? tools['web'] : true,
      goal: typeof tools['goal'] === 'boolean' ? tools['goal'] : true,
    },
    revision: mayflyNs.revision,
  }
}

const zh = {
  'plan': '计划',
  'plan…': '计划…',
  'yolo': 'yolo',
  'plan mode is unavailable': '计划模式不可用',
  'Plan mode on for the next session': '下一个会话将进入计划模式',
  'Plan mode off for the next session': '下一个会话将退出计划模式',
  'Send a message first: /plan with a message needs a session': '请先发送消息：带内容的 /plan 需要会话',
  'Toggle plan mode': '切换计划模式',
  'Switch plan mode, swarm mode, tool modules, or permissions': '切换计划模式、Swarm 模式、工具模块或权限',
  'mode command is unavailable: /plan': '模式命令不可用：/plan',
  'Mode': '模式',
  'Session modes': '当前会话模式',
  'Next session modes': '下个会话模式',
  'Plan mode': '计划模式',
  'Swarm mode': 'Swarm 模式',
  'Swarm mode is unavailable': 'Swarm 模式不可用',
  'Swarm mode can only be configured on a root session': '只能在根会话中配置 Swarm 模式',
  'Swarm mode on for the next session': '下一个会话将启用 Swarm 模式',
  'Swarm mode off for the next session': '下一个会话将关闭 Swarm 模式',
  'Swarm mode enabled': '已开启 Swarm 模式',
  'Swarm mode disabled': '已关闭 Swarm 模式',
  'Todo tool': 'Todo 工具',
  'Schedule tools': '定时任务工具',
  'Web tools': '联网工具',
  'Goal tools (/goal)': '目标工具（/goal）',
  'Settings are read-only': '设置为只读',
  'Settings unavailable': '设置不可用',
  '{label} enabled': '已开启 {label}',
  '{label} disabled': '已关闭 {label}',
  'Permissions': '权限',
  'on': '开启',
  'off': '关闭',
  'pending': '待生效',
  'unavailable': '不可用',
  'This conversation is read-only': '此对话为只读',
  'Permissions picker is unavailable': '权限选择器不可用',
  'Plan mode enabled': '已开启计划模式',
  'Plan mode disabled': '已关闭计划模式',
} as const

class RemotePlanController {
  private readonly options: RemoteFeatureContext
  private readonly t: MayflyTranslate
  private readonly teamT: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly status: MayflyStatusRegistration
  private readonly unregisterKey: () => void
  private readonly stopLocale: () => void
  private plan: PlanProjection | undefined
  private yolo = false
  private publishedSignature = ''
  private permissionTicket = 0
  private readonly permissions: RemoteConfigurationHost
  private stopProjection: (() => void) | undefined
  private commandLifetime = new AbortController()
  private readonly disposeLifetime = new AbortController()
  private modeClose: (() => void) | undefined
  private disposed = false

  constructor(options: RemoteFeatureContext) {
    this.options = options
    this.permissions = new RemoteConfigurationHost(options.hosts)
    this.t = memoizedLocaleTranslator(options.ctx, 'remote-plan').translate
    this.teamT = mountTeamLocale(options.ctx)
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.status = options.ctx.mayflyStatus.register({ id: 'mayfly.status.mode', priority: 1 }, null)
    this.unregisterKey = options.ctx.mayflyKeymap.register([{
      id: 'mayfly.interaction.cycle-mode',
      keys: ['shift+tab'],
      scope: 'editor',
      description: this.t('Toggle plan mode'),
      handler: () => { void this.cycle() },
    }])
    options.ctx.effect(() => options.ctx.mayflyLocale.register('remote-plan', {
      en: Object.freeze(Object.fromEntries(Object.keys(zh).map(key => [key, key]))),
      zh,
    }))
    this.stopLocale = options.subscribeLocale(() => { if (!this.disposed) this.publish() })
    this.lifecycle.start()
  }

  readonly dispose = (): void => {
    this.disposed = true
    this.disposeLifetime.abort()
    this.modeClose?.()
    this.lifecycle.dispose()
    this.commandLifetime.abort()
    this.stopProjection?.()
    this.stopProjection = undefined
    this.stopLocale()
    this.unregisterKey()
    this.status.dispose()
  }

  private readonly attach = (generation: number): void => {
    this.commandLifetime.abort()
    this.commandLifetime = new AbortController()
    this.stopProjection?.()
    this.stopProjection = undefined
    this.plan = undefined
    this.yolo = false
    const stops: (() => void)[] = []
    this.stopProjection = () => { for (const stop of stops) stop() }
    const current = this.lifecycle.selection(generation)
    const client = current?.client ?? this.options.hosts.active?.() ?? this.options.hosts.list()[0]
    const signal = this.commandLifetime.signal
    const refreshPermissions = (): void => {
      if (!this.lifecycle.owns(generation) || client === undefined || !isRemoteHostConnected(client)) return
      const ticket = ++this.permissionTicket
      void this.permissions.resolve(client, current?.ref, signal).then(details => {
        if (!this.lifecycle.owns(generation) || signal.aborted || ticket !== this.permissionTicket) return
        this.yolo = details?.yolo === true
        this.publish()
      })
    }
    if (current !== undefined) {
      const projection = current.binding.session.projections.faceOf('plan')
      const update = (): void => {
        if (!this.lifecycle.owns(generation)) return
        this.plan = projection.getSnapshot() as PlanProjection | undefined
        this.publish()
      }
      stops.push(projection.subscribe(update))
      stops.push(current.binding.session.projections.faceOf('permissions').subscribe(refreshPermissions))
      update()
    }
    if (client !== undefined) {
      stops.push(client.remote.$on('permission-presets/catalog-changed', refreshPermissions))
      stops.push(onRemoteSettingsDocumentUpdated(client, ns => { if (ns === 'permission' || ns === 'shell' || ns === 'approval') refreshPermissions() }))
      refreshPermissions()
    }
    this.publish()
  }

  private publish(): void {
    const nextPlan = this.options.hosts.current() === undefined ? this.options.startupPlan?.pending() : undefined
    const target = this.plan !== undefined ? this.plan.active !== this.plan.pending : nextPlan === true
    const pending = this.plan !== undefined ? this.plan.pending : nextPlan === true
    const planText = target ? this.t(pending ? 'plan…' : 'plan') : ''
    const yoloText = this.yolo ? this.t('yolo') : ''
    const signature = `${planText}|${yoloText}`
    if (signature === this.publishedSignature) return
    this.publishedSignature = signature
    const plan: MayflyStatusNode | null = planText === '' ? null : { kind: 'text', content: planText, tone: 'accent' }
    const yolo: MayflyStatusNode | null = yoloText === '' ? null : { kind: 'text', content: yoloText, tone: 'warning' }
    this.status.set(plan === null ? yolo : yolo === null ? plan : { kind: 'stack', direction: 'row', gap: 1, children: [{ node: plan }, { node: yolo }] })
  }

  private async cycle(parent?: AbortSignal): Promise<void> {
    if (this.disposed || parent?.aborted === true) return
    const current = this.options.hosts.current()
    if (current === undefined) {
      this.setNextPlan(!(this.options.startupPlan?.pending() ?? false), 'success')
      return
    }
    if (this.plan === undefined) {
      this.options.notice.set(this.t('plan mode is unavailable'), 'error')
      return
    }
    await this.executeNative(current, this.plan.active !== this.plan.pending ? '/plan off' : '/plan', this.lifecycle.currentGeneration(), parent, true)
  }

  private setNextPlan(active: boolean, severity: 'info' | 'success' = 'info'): void {
    if (this.options.startupPlan === undefined) { this.options.notice.set(this.t('plan mode is unavailable'), 'error'); return }
    this.options.startupPlan.set(active)
    this.plan = undefined
    this.publish()
    this.options.notice.set(this.t(active ? 'Plan mode on for the next session' : 'Plan mode off for the next session'), severity)
  }

  private async executeNative(current: RemoteFeatureSelection, line: string, generation: number, parent?: AbortSignal, cycle = false): Promise<void> {
    const signal = parent === undefined ? this.commandLifetime.signal : AbortSignal.any([this.commandLifetime.signal, parent])
    try {
      assertRemoteSessionWritable(current)
      const result = await current.client.remote.commands.execute(current.ref.sessionId, line, [], signal)
      if (!this.lifecycle.owns(generation) || signal.aborted) return
      if (!result.ok) this.options.notice.set(result.error.message, 'error')
      else if (result.value === undefined) this.options.notice.set(this.t(cycle ? 'mode command is unavailable: /plan' : 'plan mode is unavailable'), 'error')
      else if (result.value.result.text !== undefined) this.options.notice.set(result.value.result.text, result.value.result.kind === 'error' ? 'error' : cycle ? 'success' : 'info')
    } catch (error) {
      if (this.lifecycle.owns(generation) && !signal.aborted) this.options.notice.set(error instanceof Error ? error.message : String(error), 'error')
    }
  }

  readonly execute = async (rawInput: string, signal?: AbortSignal): Promise<void> => {
    if (this.disposed || signal?.aborted === true) return
    let current = this.options.hosts.current()
    const input = rawInput.trim()
    if (current === undefined) {
      if (input !== '' && input !== 'off') {
        if (this.options.ensureSession === undefined) {
          throw new Error(this.t('Send a message first: /plan with a message needs a session'))
        }
        const createSignal = signal === undefined ? this.disposeLifetime.signal : AbortSignal.any([this.disposeLifetime.signal, signal])
        const sameSelection = (target: RemoteFeatureSelection): RemoteFeatureSelection | undefined => {
          if (this.disposed || createSignal.aborted) return undefined
          const live = this.options.hosts.current()
          return live?.client === target.client && live.binding === target.binding
            && live.ref.host === target.ref.host && live.ref.sessionId === target.ref.sessionId ? live : undefined
        }
        const created = await this.options.ensureSession(createSignal)
        const live = sameSelection(created)
        if (live === undefined) return
        await this.options.preparePrompt?.(live, createSignal, 'plan')
        const prepared = sameSelection(created)
        if (prepared === undefined) return
        current = prepared
      } else {
        this.setNextPlan(input !== 'off')
        return
      }
    }
    await this.executeNative(current, input === '' ? '/plan' : `/plan ${input}`, this.lifecycle.currentGeneration(), signal)
  }

  readonly executeMode = async (_rawInput: string, signal?: AbortSignal): Promise<void> => {
    if (this.disposed || signal?.aborted === true) return
    if (this.options.ctx.mayflyOverlays?.focus('mayfly.mode')) return
    this.openMode(signal)
  }

  private openMode(parent?: AbortSignal): void {
    this.modeClose?.()
    if (this.disposed || parent?.aborted === true) return
    const current = this.options.hosts.current()
    const client = current?.client ?? this.options.hosts.active?.() ?? this.options.hosts.list()[0]
    const connection = client?.state.getSnapshot().generation
    const lifetime = new AbortController()
    const combined = parent === undefined
      ? AbortSignal.any([this.disposeLifetime.signal, lifetime.signal])
      : AbortSignal.any([this.disposeLifetime.signal, lifetime.signal, parent])
    let catalog: RemotePermissionCatalog | undefined
    let yolo = this.yolo
    let permTicket = 0
    let modeMetaTicket = 0
    let sandboxCapable = false
    let swarmEnabled = false
    let defaultPresetId: string | undefined
    let toolsSnapshot: MayflyToolsSettingsSnapshot | undefined
    let closed = false
    let panel: RemoteBrowserPanel | undefined
    const offs: Array<() => void> = []

    const isCurrentScope = (): boolean => {
      if (this.disposed || closed || combined.aborted) return false
      const next = this.options.hosts.current()
      if (current === undefined) {
        if (next !== undefined) return false
        const active = this.options.hosts.active?.() ?? this.options.hosts.list()[0]
        return active === client && client?.state.getSnapshot().generation === connection
      }
      return isRemoteFeatureSelection(next, current.client, current.ref)
        && next.binding === current.binding
        && next.access === current.access
        && current.client.state.getSnapshot().generation === connection
    }

    const cleanup = (): void => {
      if (closed) return
      closed = true
      lifetime.abort()
      for (const off of offs.splice(0).reverse()) off()
      if (this.modeClose === cleanup) this.modeClose = undefined
      if (panel?.closed === false) panel.close()
    }
    this.modeClose = cleanup

    const activePresetId = (): string | undefined => {
      if (current === undefined) return defaultPresetId
      return remoteAgentPresetSelection(current.binding.session.projections.faceOf('agentPreset')?.getSnapshot()) ?? defaultPresetId
    }

    const teamFacts = (): ModePanelFacts['team'] => {
      const preset = activePresetId()
      const hidden = preset !== undefined && MAYFLY_SWARM_NATIVE_PRESETS.has(preset)
      if (current === undefined) {
        return this.options.startupTeam === undefined
          ? { root: false, enabled: false, confirmDisable: false, hidden }
          : { root: true, enabled: this.options.startupTeam.pending(), confirmDisable: false, hidden }
      }
      const projections = current.binding.session.projections
      const origin = current.client.sessions?.list?.getSnapshot().byId[current.ref.sessionId]?.origin
      return {
        ...teamModeFacts({
          kind: current.kind,
          subagent: readSubagentIdentity(projections.faceOf('subagent').getSnapshot()),
          origin,
          team: readTeamProjection(projections.faceOf('agentTeam').getSnapshot()),
          modelSelection: projections.faceOf('modelSelection').getSnapshot(),
        }),
        hidden,
      }
    }

    const swarmFacts = (): ModePanelFacts['swarm'] => {
      if (current === undefined) {
        if (this.options.startupSwarm === undefined) return undefined
        const pending = this.options.startupSwarm.pending()
        return {
          root: true,
          enabled: pending,
          pending,
          available: true,
        }
      }
      const isRoot = teamFacts().root
      if (!sandboxCapable) return undefined
      return {
        root: isRoot,
        enabled: swarmEnabled,
        available: true,
        ...isRoot ? {} : { disabledReason: this.t('Swarm mode can only be configured on a root session') },
      }
    }

    const planFacts = (): ModePanelFacts['plan'] => {
      if (current === undefined) {
        if (this.options.startupPlan === undefined) return 'unavailable'
        return this.options.startupPlan.pending() === true ? 'pending' : 'off'
      }
      const snap = current.binding.session.projections.faceOf('plan').getSnapshot() as PlanProjection | undefined
      if (snap === undefined) return 'unavailable'
      return snap.pending ? 'pending' : snap.active ? 'on' : 'off'
    }

    const presetLabel = (): string | undefined => {
      const value = current === undefined
        ? catalog?.defaultPreset
        : (remoteStringProjection(current.binding.session.projections.faceOf('permissions').getSnapshot(), 'currentValue') ?? catalog?.defaultPreset)
      if (value === undefined) return undefined
      if (value === 'custom') return 'Custom'
      const list = current === undefined ? catalog?.defaultOptions : catalog?.options
      return list?.find(option => option.value === value)?.name ?? value
    }

    const facts = (): ModePanelFacts => {
      const swarm = swarmFacts()
      return {
        hasSession: current !== undefined,
        readonly: current?.access === 'readonly',
        plan: planFacts(),
        ...swarm === undefined ? {} : { swarm },
        team: teamFacts(),
        ...toolsSnapshot === undefined ? {} : { tools: toolsSnapshot.facts },
        permissions: {
          preset: presetLabel(),
          yolo,
          canOpen: client !== undefined && this.options.openPermissions !== undefined && current?.access !== 'readonly',
        },
      }
    }

    const refresh = (): void => {
      if (!isCurrentScope()) cleanup()
      else panel?.refresh()
    }

    const refreshModeMeta = (): void => {
      if (!isCurrentScope() || client === undefined || !isRemoteHostConnected(client)) return
      const ticket = ++modeMetaTicket
      const settingsApi = (client.remote as { readonly settings?: { readonly describe?: () => ReturnType<HostClient['remote']['settings']['describe']> } }).settings
      const presetsApi = (client.remote as { readonly agentPresets?: { readonly list?: () => ReturnType<HostClient['remote']['agentPresets']['list']> } }).agentPresets
      void Promise.all([
        typeof settingsApi?.describe === 'function' ? remoteValue(settingsApi.describe()).catch(() => undefined) : Promise.resolve(undefined),
        typeof presetsApi?.list === 'function' ? remoteValue(presetsApi.list()).catch(() => undefined) : Promise.resolve(undefined),
        current !== undefined ? hasMayflyHostFeature(client, 'sandbox', combined).catch(() => false) : Promise.resolve(false),
      ]).then(async ([described, presetList, hasSandbox]) => {
        if (!isCurrentScope() || ticket !== modeMetaTicket) return
        toolsSnapshot = parseMayflyToolsSettings(described)
        if (presetList !== undefined) {
          defaultPresetId = presetList.presets.find(p => p.isDefault)?.id
        }
        sandboxCapable = hasSandbox
        if (current !== undefined && hasSandbox && typeof client.remote.mayflyHost?.sandboxStatus === 'function') {
          const status = await remoteValue(client.remote.mayflyHost.sandboxStatus({ sessionId: current.ref.sessionId }, combined)).catch(() => undefined)
          if (!isCurrentScope() || ticket !== modeMetaTicket) return
          if (status !== undefined) swarmEnabled = status.swarmEnabled === true
        }
        panel?.refresh()
      })
    }

    const refreshPermissions = (): void => {
      if (!isCurrentScope() || client === undefined || !isRemoteHostConnected(client)) return
      const ticket = ++permTicket
      const presets = (client.remote as { readonly permissionPresets?: { readonly catalog?: () => ReturnType<HostClient['remote']['permissionPresets']['catalog']> } }).permissionPresets
      void Promise.all([
        typeof presets?.catalog === 'function' ? remoteValue(presets.catalog()).catch(() => undefined) : Promise.resolve(undefined),
        this.permissions.resolve(client, current?.ref, combined),
      ]).then(([nextCatalog, details]) => {
        if (!isCurrentScope() || ticket !== permTicket) return
        if (nextCatalog !== undefined) catalog = nextCatalog
        if (details !== undefined) yolo = details.yolo
        panel?.refresh()
      })
    }

    panel = openRemoteBrowser(this.options, {
      id: 'mayfly.mode',
      scope: current === undefined ? { kind: 'app', targetId: 'mayfly.mode' } : { kind: 'session', sessionId: current.ref.sessionId },
      signal: combined,
      isCurrent: isCurrentScope,
      view: () => modePanelModel(facts(), this.t, this.teamT),
      action: async (event, context): Promise<MayflyUiActionReply> => {
        if (!isCurrentScope() || context.signal.aborted) return { kind: 'cancelled', dismiss: true }
        if (event.kind !== 'selection-accept' || event.controlId !== MODE_LIST_ID) return { kind: 'completed' }
        const chosen = event.selectedIds[0]
        if (chosen === undefined) return { kind: 'completed' }
        if (current?.access === 'readonly') return { kind: 'failed', message: this.t('This conversation is read-only') }

        if (chosen === 'plan') {
          if (current === undefined) {
            if (this.options.startupPlan === undefined) return { kind: 'failed', message: this.t('plan mode is unavailable') }
            const next = !(this.options.startupPlan.pending() ?? false)
            this.options.startupPlan.set(next)
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: this.t(next ? 'Plan mode on for the next session' : 'Plan mode off for the next session') } }
          }
          const snap = current.binding.session.projections.faceOf('plan').getSnapshot() as PlanProjection | undefined
          if (snap === undefined) return { kind: 'failed', message: this.t('plan mode is unavailable') }
          const line = snap.active !== snap.pending ? '/plan off' : '/plan'
          const opSignal = AbortSignal.any([combined, context.signal])
          try {
            const result = await current.client.remote.commands.execute(current.ref.sessionId, line, [], opSignal)
            if (!isCurrentScope() || context.signal.aborted) return { kind: 'cancelled', dismiss: true }
            if (!result.ok) return { kind: 'failed', message: result.error.message }
            if (result.value === undefined) return { kind: 'failed', message: this.t('mode command is unavailable: /plan') }
            if (result.value.result.kind === 'error') return { kind: 'failed', message: result.value.result.text ?? this.t('plan mode is unavailable') }
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: result.value.result.text ?? this.t(line === '/plan' ? 'Plan mode enabled' : 'Plan mode disabled') } }
          } catch (error) {
            return isCurrentScope() && !context.signal.aborted
              ? { kind: 'failed', message: remoteErrorMessage(error) }
              : { kind: 'cancelled', dismiss: true }
          }
        }

        if (chosen === 'swarm') {
          if (current === undefined) {
            if (this.options.startupSwarm === undefined) return { kind: 'failed', message: this.t('Swarm mode is unavailable') }
            const next = !this.options.startupSwarm.pending()
            this.options.startupSwarm.set(next)
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: this.t(next ? 'Swarm mode on for the next session' : 'Swarm mode off for the next session') } }
          }
          if (!teamFacts().root) return { kind: 'failed', message: this.t('Swarm mode can only be configured on a root session') }
          const desired = !swarmEnabled
          const opSignal = AbortSignal.any([combined, context.signal])
          try {
            const res = await remoteValue(
              current.client.remote.mayflyHost.sandboxAction(
                { sessionId: current.ref.sessionId, action: 'configure-swarm', swarmEnabled: desired },
                opSignal,
              ),
            )
            if (!isCurrentScope() || context.signal.aborted) return { kind: 'cancelled', dismiss: true }
            swarmEnabled = res.status.swarmEnabled === true
            this.options.ctx.emit('mayfly/swarm-state-changed')
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: this.t(swarmEnabled ? 'Swarm mode enabled' : 'Swarm mode disabled') } }
          } catch (error) {
            return isCurrentScope() && !context.signal.aborted
              ? { kind: 'failed', message: remoteErrorMessage(error) }
              : { kind: 'cancelled', dismiss: true }
          }
        }

        if (chosen === 'team') {
          if (current === undefined) {
            if (this.options.startupTeam === undefined) return { kind: 'failed', message: this.teamT('Team mode is unavailable') }
            const next = !this.options.startupTeam.pending()
            this.options.startupTeam.set(next)
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: this.teamT(next ? 'Agent teamwork on for the next session' : 'Agent teamwork off for the next session') } }
          }
          const mode = teamFacts()
          if (!mode.root) return { kind: 'failed', message: this.teamT('Team mode can only be configured on a root session') }
          const desired = !mode.enabled
          if (desired && swarmEnabled) return { kind: 'failed', message: this.teamT('Swarm mode is active; run /swarm off first') }
          const opSignal = AbortSignal.any([combined, context.signal])
          try {
            await remoteValue(current.client.remote.agentTeams.setEnabled(current.ref.sessionId, desired, opSignal))
            if (!isCurrentScope() || context.signal.aborted) return { kind: 'cancelled', dismiss: true }
            panel?.refresh()
            return { kind: 'completed', feedback: { severity: 'success', message: this.teamT(desired ? 'Agent teamwork enabled' : 'Agent teamwork disabled') } }
          } catch (error) {
            return isCurrentScope() && !context.signal.aborted
              ? { kind: 'failed', message: remoteErrorMessage(error) }
              : { kind: 'cancelled', dismiss: true }
          }
        }

        if (chosen.startsWith('tool:')) {
          const key = chosen.slice(5) as ToolModuleKey
          if (client === undefined || toolsSnapshot === undefined || typeof client.remote.settings?.mutate !== 'function') {
            return { kind: 'failed', message: this.t('Settings unavailable') }
          }
          if (!toolsSnapshot.facts.writable) {
            return { kind: 'failed', message: this.t('Settings are read-only') }
          }
          const nextValue = !toolsSnapshot.facts[key]
          const labels: Readonly<Record<ToolModuleKey, string>> = {
            todo: this.t('Todo tool'),
            schedule: this.t('Schedule tools'),
            web: this.t('Web tools'),
            goal: this.t('Goal tools (/goal)'),
          }
          try {
            const saved = await remoteValue(
              client.remote.settings.mutate(
                'mayfly',
                [{ op: 'set', path: ['tools', key], value: nextValue }],
                toolsSnapshot.revision,
              ),
            )
            if (!isCurrentScope() || context.signal.aborted) return { kind: 'cancelled', dismiss: true }
            toolsSnapshot = {
              facts: { ...toolsSnapshot.facts, [key]: nextValue },
              revision: saved.revision,
            }
            panel?.refresh()
            return {
              kind: 'completed',
              feedback: {
                severity: 'success',
                message: this.t(nextValue ? '{label} enabled' : '{label} disabled', { label: labels[key] }),
              },
            }
          } catch (error) {
            return isCurrentScope() && !context.signal.aborted
              ? { kind: 'failed', message: remoteErrorMessage(error) }
              : { kind: 'cancelled', dismiss: true }
          }
        }

        if (chosen === 'permissions') {
          if (client === undefined || this.options.openPermissions === undefined) {
            return { kind: 'failed', message: this.t('Permissions picker is unavailable') }
          }
          const openSignal = parent === undefined ? this.disposeLifetime.signal : AbortSignal.any([this.disposeLifetime.signal, parent])
          cleanup()
          try {
            await this.options.openPermissions(openSignal)
          } catch (error) {
            if (!this.disposed && !openSignal.aborted) this.options.notice.set(remoteErrorMessage(error), 'error')
          }
          return { kind: 'completed' }
        }

        return { kind: 'completed' }
      },
      onClosed: cleanup,
    })
    if (closed) return

    offs.push(this.options.hosts.subscribe(refresh))
    offs.push(this.options.subscribeLocale(() => { if (isCurrentScope()) panel?.refresh() }))
    const offSwarmEvent = (this.options.ctx as unknown as { on?: (name: string, fn: () => void) => () => void }).on?.('mayfly/swarm-state-changed', refreshModeMeta)
    if (offSwarmEvent !== undefined) offs.push(offSwarmEvent)
    if (client !== undefined) {
      offs.push(client.state.subscribe(() => {
        if (!isCurrentScope()) cleanup()
        else { refreshPermissions(); refreshModeMeta(); panel?.refresh() }
      }))
      offs.push(client.remote.$on('permission-presets/catalog-changed', refreshPermissions))
      offs.push(onRemoteSettingsDocumentUpdated(client, ns => {
        if (ns === 'permission' || ns === 'shell' || ns === 'approval') refreshPermissions()
        if (ns === 'mayfly') refreshModeMeta()
      }))
      refreshPermissions()
      refreshModeMeta()
    }
    if (current !== undefined) {
      const projections = current.binding.session.projections
      for (const key of ['plan', 'agentTeam', 'subagent', 'modelSelection', 'agentPreset'] as const) {
        const face = projections.faceOf(key)
        if (face !== undefined) offs.push(face.subscribe(() => { if (isCurrentScope()) panel?.refresh() }))
      }
      offs.push(projections.faceOf('permissions').subscribe(refreshPermissions))
      if (current.client.sessions?.list !== undefined) {
        offs.push(current.client.sessions.list.subscribe(() => { if (isCurrentScope()) panel?.refresh() }))
      }
    }
  }
}

/** Mount native plan behavior, pending next-Session application, and its badge/key/mode action. */
export function mountPlanFeature(options: RemoteFeatureContext): () => void {
  const controller = new RemotePlanController(options)
  const unregister = [
    options.commands.register({
      name: 'plan',
      scope: 'sessionless',
      description: 'Enter or leave plan mode for the next session',
      input: { hint: '[off|message]' },
      execute: controller.execute,
    }),
    options.commands.register({
      name: 'mode',
      scope: 'sessionless',
      description: 'Switch plan mode, swarm mode, tool modules, or permissions',
      execute: controller.executeMode,
    }),
  ]
  let disposed = false
  return () => {
    // A second teardown must not re-run the registrations' disposers.
    if (disposed) return
    disposed = true
    for (const dispose of unregister) dispose()
    controller.dispose()
  }
}
