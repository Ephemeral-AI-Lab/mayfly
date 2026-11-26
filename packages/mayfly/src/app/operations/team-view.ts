/**
 * The Team view's lifecycle: reads `agentTeam` and `subagentCatalog` projections for the current session without polling,
 * shows the `mayfly.view.team` pane only when enabled or when tasks exist, and delegates Enter / `o` to `/team` or the
 * owner's subagent conversation.
 * @module @ephemeral-ai/mayfly/app/operations/team-view
 */

import type { TeamProjection } from '@deepseek-ai/dsh-agent-team/types'
import type { MayflyPaneRegistration, MayflyTranslate, MayflyUiActionEvent, MayflyUiActionReply, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import {
  mountTeamLocale,
  readTeamProjection,
  TEAM_MEMBER_PREFIX,
  TEAM_TASK_PREFIX,
  teamMembers,
  type TeamMember,
} from '../../interaction/team-model.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { RemoteFeatureLifecycle } from '../features/lifecycle.ts'
import { TEAM_VIEW_LIST_ID, TEAM_VIEW_OPEN_ACTION, TEAM_VIEW_OPEN_ROW_ID, teamPanel, teamSummary } from '../panels/team.ts'

const VIEW_ID = 'mayfly.view.team'

/** Actions shared between the bottom Team view pane and `/team`. */
export interface TeamViewSeam {
  openOwner(id: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  openBrowser(signal: AbortSignal): Promise<void>
}

class RemoteTeamViewController {
  private readonly t: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly pane: MayflyPaneRegistration
  private readonly offLocale: () => void
  private offProjections: readonly (() => void)[] = []
  private team: TeamProjection | undefined
  private catalog: unknown
  private members: readonly TeamMember[] = []
  private disposed = false

  constructor(private readonly options: RemoteFeatureContext, private readonly seam: TeamViewSeam) {
    this.t = mountTeamLocale(options.ctx)
    this.lifecycle = new RemoteFeatureLifecycle(options, this.attach)
    this.pane = options.ctx.mayflyPanes.register({ id: VIEW_ID, placement: 'views', priority: 26, onEvent: { action: this.act } }, null)
    this.offLocale = options.subscribeLocale(this.publish)
    this.lifecycle.start()
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.lifecycle.dispose()
    this.releaseProjections()
    this.offLocale()
    this.pane.dispose()
  }

  private releaseProjections(): void {
    for (const off of this.offProjections) off()
    this.offProjections = []
  }

  private readonly attach = (generation: number): void => {
    this.releaseProjections()
    this.team = undefined
    this.catalog = undefined
    this.members = []
    const current = this.lifecycle.selection(generation)
    if (current !== undefined) {
      const projections = current.binding.session.projections
      const teamFace = projections.faceOf('agentTeam')
      const catalogFace = projections.faceOf('subagentCatalog')
      const sessionList = current.client.sessions?.list
      const update = (): void => {
        if (!this.lifecycle.owns(generation)) return
        this.team = readTeamProjection(teamFace.getSnapshot())
        this.catalog = catalogFace.getSnapshot()
        this.members = this.team === undefined ? [] : teamMembers(this.team, this.catalog, sessionList?.getSnapshot().byId)
        this.publish()
      }
      this.offProjections = [
        teamFace.subscribe(update),
        catalogFace.subscribe(update),
        ...sessionList === undefined ? [] : [sessionList.subscribe(update)],
      ]
      update()
      return
    }
    this.publish()
  }

  private readonly publish = (): void => {
    if (this.disposed) return
    this.pane.setSummary(teamSummary(this.team, this.members, this.t))
    this.pane.set(teamPanel(this.team, this.members, this.t))
  }

  private readonly act = async (event: MayflyUiActionEvent, context: MayflyUiEventContext): Promise<MayflyUiActionReply> => {
    if (this.disposed || context.signal.aborted) return { kind: 'cancelled' }
    if (event.kind === 'activate' && event.actionId === TEAM_VIEW_OPEN_ACTION) {
      await this.seam.openBrowser(context.signal)
      this.options.screen?.leaveViews?.()
      return { kind: 'completed' }
    }
    if (event.kind !== 'selection-accept' || event.controlId !== TEAM_VIEW_LIST_ID) return { kind: 'completed' }
    const id = event.selectedIds[0]
    if (id === undefined || id === TEAM_VIEW_OPEN_ROW_ID) {
      await this.seam.openBrowser(context.signal)
      this.options.screen?.leaveViews?.()
      return { kind: 'completed' }
    }
    if (id.startsWith(TEAM_MEMBER_PREFIX)) {
      const reply = await this.seam.openOwner(id.slice(TEAM_MEMBER_PREFIX.length), context.signal)
      if (reply.kind === 'completed') this.options.screen?.leaveViews?.()
      return reply
    }
    if (id.startsWith(TEAM_TASK_PREFIX)) {
      const taskId = id.slice(TEAM_TASK_PREFIX.length)
      const task = this.team?.tasks.find(candidate => candidate.id === taskId)
      if (task?.ownerId !== undefined) {
        const reply = await this.seam.openOwner(task.ownerId, context.signal)
        if (reply.kind === 'completed') this.options.screen?.leaveViews?.()
        return reply
      }
      await this.seam.openBrowser(context.signal)
      this.options.screen?.leaveViews?.()
    }
    return { kind: 'completed' }
  }
}

/**
 * Mount the bottom Team view pane.
 * @param options - the feature context.
 * @param seam - actions shared with `/team`.
 * @returns the disposer releasing its lifecycle listeners and pane registration.
 */
export function mountTeamView(options: RemoteFeatureContext, seam: TeamViewSeam): () => void {
  return new RemoteTeamViewController(options, seam).dispose
}
