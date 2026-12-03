/**
 * Feature-mount contracts and the single registration manifest for independent Remote UI lanes.
 * @module @ephemeral-ai/mayfly/app/features
 */

import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionBinding } from '@deepseek-ai/dsh-api-session-controller/client'
import type { MayflyComponents, MayflySemanticColors } from '../core/types.ts'
import type { MayflyScreenService } from '../core/screen.ts'
import type { MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import type { HostClient, SessionRef } from '../client/types.ts'
import type { RemoteLiveActivity } from '../conversation/live.ts'
import type { TranscriptModel } from '../frontend/models.ts'
import { mountApprovalInteractions } from './interactions/approval.ts'
import { mountRemoteInteractionLocale } from './interactions/locale.ts'
import type { RemoteNotice } from './notifications.ts'
import type { RemoteOverlayHost } from './panels.ts'
import { mountQuestionInteractions } from './interactions/questions.ts'
import { RemoteFeatureCommandRegistry, type RemoteFeatureCommandSource } from './features/commands.ts'
import { mountActivityFeature } from './features/activity.ts'
import { mountCatalogFeature } from './features/catalog.ts'
import { mountGitFeature } from './features/git.ts'
import { mountGoalFeature } from './features/goal.ts'
import { mountJobsFeature } from './features/jobs.ts'
import { mountPlanFeature } from './features/plan.ts'
import { mountSandboxFeature } from './features/sandbox.ts'
import { mountScheduleFeature } from './features/schedule.ts'
import { mountTodoFeature } from './features/todo.ts'
import { mountRemoteProductivityLocales } from './features/locales.ts'

/** Exact selected Client generation and borrowed binding, valid only while the accessor still returns it. */
export interface RemoteFeatureSelection {
  readonly ref: SessionRef
  readonly client: HostClient
  readonly binding: SessionBinding
  /** Native side-view access; omitted primary selections are interactive. */
  readonly access?: 'interactive' | 'resumable' | 'readonly'
  /** Only the primary selection announces resumed history. */
  readonly kind?: 'primary' | 'btw' | 'subagent'
}

/** Read-only topology and selection seam; HostRegistry remains the sole owner. */
interface RemoteFeatureHosts {
  /** Selected Host even while the start view has no Session. */
  active?(): HostClient | undefined
  /** Committed Host Clients, used to mount and retire per-Host event listeners. */
  list(): readonly HostClient[]
  /** Current exact selection and binding, absent during detach or incomplete selection. */
  current(): RemoteFeatureSelection | undefined
  /** Observe Host attach/detach and Session selection commits. */
  subscribe(listener: () => void): () => void
}

/** App-owned next-Session intent, applied before the first prompt is admitted. */
interface RemoteStartupPlan {
  pending(): boolean | undefined
  set(active: boolean): void
}

/** App-owned next-Session Team intent, applied before the first prompt is admitted. */
interface RemoteStartupTeam {
  pending(): boolean
  set(enabled: boolean): void
}

/** App-owned next-Session Swarm Mode intent, applied before the first prompt is admitted. */
interface RemoteStartupSwarm {
  pending(): boolean
  set(enabled: boolean): void
}

/** Readonly displayed conversation transcript and live-attempt activity seam (primary or active side view). */
export interface RemoteDisplayedActivitySource {
  /** Current displayed `TranscriptModel` (durable + live entries), for semantic tool summaries. */
  readonly model: () => TranscriptModel | undefined
  /** Current active unsettled attempt's live activity snapshot, if any. */
  readonly liveActivity: () => RemoteLiveActivity | undefined
  /** Working directory of the displayed Session, for relative path summaries. */
  readonly cwd: () => string | undefined
  /**
   * Subscribe to structural live-activity transitions (phase, attempt/turn/step, preparing set, or active tool
   * semantic summaries) without per-chunk notifications.
   */
  readonly subscribe: (listener: () => void) => () => void
}

/** Shared composition available to every focused Remote feature module. */
export interface RemoteFeatureMountContext {
  readonly ctx: Context
  readonly screen: MayflyScreenService
  readonly components: MayflyComponents
  readonly colors: MayflySemanticColors
  readonly overlays: RemoteOverlayHost
  readonly hosts: RemoteFeatureHosts
  /** Displayed conversation live activity and transcript model seam, owned by runtime composition. */
  readonly activity?: RemoteDisplayedActivitySource
  /** Replace the local prompt only while the exact status action still owns it. */
  readonly editPrompt?: (text: string, current: () => boolean) => boolean
  /** Select another session cleanly (e.g. jumping from a delivery history record). */
  readonly selectSession?: (sessionId: SessionId, signal?: AbortSignal) => Promise<void>
  readonly startupPlan?: RemoteStartupPlan
  readonly startupTeam?: RemoteStartupTeam
  readonly startupSwarm?: RemoteStartupSwarm
  /** Create and select a session for task-starting sessionless commands. */
  readonly ensureSession?: (signal?: AbortSignal) => Promise<RemoteFeatureSelection>
  /** Finish pending startup mode writes before admitting a first prompt/command. */
  readonly preparePrompt?: (selection: RemoteFeatureSelection, signal?: AbortSignal, intent?: 'plan' | 'swarm') => Promise<void>
  /** Open the existing `/permissions` picker from the `/mode` quick-switcher. */
  readonly openPermissions?: (signal?: AbortSignal) => Promise<void>
  readonly notice: RemoteNotice
}

/** Feature context after the manifest installs its shared locale catalog and command registry. */
export interface RemoteFeatureContext extends RemoteFeatureMountContext {
  readonly t: MayflyTranslate
  readonly subscribeLocale: (listener: () => void) => () => void
  readonly commands: RemoteFeatureCommandRegistry
}

/** One focused feature mount; its disposer owns every listener, stream, and pending panel. */
type RemoteFeatureMount = (context: RemoteFeatureContext) => void | (() => void)

/** Mounted feature teardown plus its instance-owned local command source and shared context. */
export interface RemoteFeatureHandle {
  readonly commands: RemoteFeatureCommandSource
  /** The exact context every productive mount received, for lane compositions to join. */
  readonly context: RemoteFeatureContext
  dispose(): void
}

const MOUNTS: readonly RemoteFeatureMount[] = [
  mountApprovalInteractions,
  mountQuestionInteractions,
  mountActivityFeature,
  mountGoalFeature,
  mountTodoFeature,
  mountPlanFeature,
  mountScheduleFeature,
  mountJobsFeature,
  mountGitFeature,
  mountSandboxFeature,
  mountCatalogFeature,
]

/** Mount the registered feature lanes without exposing their controllers to runtime composition. */
export function mountRemoteFeatures(base: RemoteFeatureMountContext): RemoteFeatureHandle {
  const commands = new RemoteFeatureCommandRegistry()
  mountRemoteProductivityLocales(base.ctx)
  const context: RemoteFeatureContext = {
    ...base,
    t: mountRemoteInteractionLocale(base.ctx),
    subscribeLocale: listener => base.ctx.mayflyLocale.subscribe(() => listener()),
    commands,
  }
  const disposers: Array<() => void> = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const disposer of disposers.splice(0).reverse()) disposer()
    commands.clear()
  }
  try {
    for (const mount of MOUNTS) {
      const disposer = mount(context)
      if (disposer !== undefined) disposers.push(disposer)
    }
  } catch (error) {
    dispose()
    throw error
  }
  return { commands, context, dispose }
}
