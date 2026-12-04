/**
 * Lifecycle owner for the Swarm shared-board status view (`mayfly.view.swarm`):
 * tracks unread sequence watermark per root Session, keeps the compact board panel
 * synchronized with `RemoteSwarmSource`, and wires `g` (open author) and `c` (copy).
 * @module @ephemeral-ai/mayfly/app/operations/swarm-view
 */

import type { MayflySwarmBoardMessage, MayflySwarmStatus } from '@ephemeral-ai/mayfly-host/types'
import type { MayflyPaneRegistration, MayflyTranslate, MayflyUiActionEvent, MayflyUiActionReply, MayflyUiEventContext } from '@ephemeral-ai/mayfly-ui'
import { memoizedLocaleTranslator } from '../../frontend/locale.ts'
import type { RemoteFeatureContext } from '../features.ts'
import { remoteErrorMessage } from '../features/official.ts'
import { openRemoteBrowser, type RemoteBrowserPanel } from '../panels/browser.ts'
import {
  SWARM_READER_NEXT_ID,
  SWARM_READER_PREV_ID,
  SWARM_VIEW_COPY_ID,
  SWARM_VIEW_LIST_ID,
  SWARM_VIEW_OPEN_AUTHOR_ID,
  SWARM_VIEW_READ_ID,
  isSwarmActiveInUi,
  swarmMessagePanel,
  swarmPanel,
  swarmSummary,
} from '../panels/swarm.ts'
import type { RemoteSwarmSource } from './swarm-source.ts'
import { registerRemoteOperationsLocale } from './support.ts'

/** Registered pane id of the Swarm shared-board view (adjacent to `mayfly.view.agents` at priority 11). */
export const SWARM_VIEW_ID = 'mayfly.view.swarm'
/** Overlay id of the scrollable Swarm board message reader. */
export const SWARM_READER_OVERLAY_ID = 'mayfly.swarm.message'

const zh: Readonly<Record<string, string>> = {
  'swarm': '协作白板',
  'Swarm': 'Swarm 协作',
  'local': '本地',
  'cloud': '云端',
  '{count} working': '{count} 运行中',
  '{count} waiting': '{count} 待命',
  '{count} worktree': '{count} 个 worktree',
  '{count} worktrees': '{count} 个 worktree',
  '{count} branch': '{count} 个分支',
  '{count} branches': '{count} 个分支',
  'No board messages yet': '白板暂无消息',
  'Author session is unavailable': '作者会话不可用',
  'Read full message': '阅读全文',
  'read': '全文',
  'Board #{seq}': '白板消息 #{seq}',
  '(empty message)': '（空消息）',
  'Message is no longer available': '该消息已不可用',
  'Newer message': '上一条消息',
  'Older message': '下一条消息',
  'prev': '上一条',
  'next': '下一条',
  'Open author': '打开作者会话',
  'open author': '打开作者',
  'Copy message': '复制消息',
  'copy': '复制',
  'Copied board message #{seq}': '已复制白板消息 #{seq}',
  'Clipboard copy is unavailable': '剪贴板复制不可用',
}

/** External operations invoked by the Swarm shared-board view. */
export interface SwarmViewSeam {
  readonly swarm: RemoteSwarmSource
  open(sessionId: string, signal: AbortSignal): Promise<MayflyUiActionReply>
  copy?(text: string): Promise<'native' | 'osc52' | void>
}

class RemoteSwarmViewController {
  private readonly t: MayflyTranslate
  private readonly pane: MayflyPaneRegistration
  private readonly offSwarm: () => void
  private readonly offViews: () => void
  private readonly offLocale: () => void
  private readRootId: string | undefined
  private lastReadSeq = 0
  private entered = false
  private readerPanel: RemoteBrowserPanel | undefined
  private readerSeq: number | undefined
  private readerRootId: string | undefined
  private disposed = false

  constructor(
    private readonly options: RemoteFeatureContext,
    private readonly seam: SwarmViewSeam,
  ) {
    this.t = memoizedLocaleTranslator(options.ctx, 'remote-operations-swarm').translate
    registerRemoteOperationsLocale(options, 'remote-operations-swarm', zh)
    this.pane = options.ctx.mayflyPanes.register(
      { id: SWARM_VIEW_ID, placement: 'views', priority: 11, onEvent: { action: this.act } },
      null,
    )
    this.offSwarm = seam.swarm.subscribe(this.publish)
    this.offViews = options.screen.views.subscribe(this.followViews)
    this.offLocale = options.subscribeLocale(this.publish)
    this.followViews()
    this.publish()
  }

  readonly dispose = (): void => {
    if (this.disposed) return
    this.disposed = true
    this.closeReader()
    this.offSwarm()
    this.offViews()
    this.offLocale()
    this.pane.dispose()
  }

  private closeReader(): void {
    const panel = this.readerPanel
    this.readerPanel = undefined
    this.readerSeq = undefined
    this.readerRootId = undefined
    if (panel?.closed === false) panel.close()
  }

  private openReader(swarm: MayflySwarmStatus, seq: number): void {
    const rootSessionId = swarm.rootSessionId
    if (this.readerPanel?.closed === false && this.readerRootId === rootSessionId) {
      this.readerSeq = seq
      this.readerPanel.refresh()
      this.options.ctx.mayflyOverlays?.focus(SWARM_READER_OVERLAY_ID)
      return
    }
    this.closeReader()
    this.readerRootId = rootSessionId
    this.readerSeq = seq
    const panel = openRemoteBrowser(this.options, {
      id: SWARM_READER_OVERLAY_ID,
      scope: { kind: 'session', sessionId: rootSessionId },
      isCurrent: () => !this.disposed && this.seam.swarm.snapshot()?.rootSessionId === rootSessionId,
      view: () => {
        const latest = this.seam.swarm.snapshot() ?? swarm
        return swarmMessagePanel(latest, this.readerSeq ?? seq, this.t)
      },
      action: (event, context) => this.readerAct(event, context),
      onClosed: () => {
        if (this.readerPanel === panel) {
          this.readerPanel = undefined
          this.readerSeq = undefined
          this.readerRootId = undefined
        }
      },
    })
    if (!panel.closed) this.readerPanel = panel
  }

  private readonly followViews = (): void => {
    const views = this.options.screen.views
    const entered = views.isEntered && views.active === SWARM_VIEW_ID
    if (entered === this.entered) return
    this.entered = entered
    this.publish()
  }

  private readonly publish = (): void => {
    if (this.disposed) return
    const swarm = this.seam.swarm.snapshot()
    if (!isSwarmActiveInUi(swarm)) {
      this.readRootId = undefined
      this.lastReadSeq = 0
      this.closeReader()
      this.pane.setSummary(null)
      this.pane.set(null)
      return
    }
    const activeSwarm = swarm!
    if (activeSwarm.rootSessionId !== this.readRootId) {
      this.readRootId = activeSwarm.rootSessionId
      this.lastReadSeq = 0
    }
    if (this.readerRootId !== undefined && activeSwarm.rootSessionId !== this.readerRootId) {
      this.closeReader()
    }
    if (this.entered && activeSwarm.headSeq > this.lastReadSeq) {
      this.lastReadSeq = activeSwarm.headSeq
    }
    this.pane.setSummary(swarmSummary(activeSwarm, this.lastReadSeq, this.t))
    this.pane.set(swarmPanel(activeSwarm, this.t))
    this.readerPanel?.refresh()
  }

  private async openAuthor(
    swarm: MayflySwarmStatus,
    message: MayflySwarmBoardMessage,
    signal: AbortSignal,
  ): Promise<MayflyUiActionReply> {
    const author = swarm.members.find(member => member.name === message.author)
    if (author === undefined) {
      return { kind: 'failed', message: this.t('Author session is unavailable') }
    }
    const reply = await this.seam.open(author.sessionId, signal)
    if (reply.kind === 'completed') {
      this.closeReader()
      this.options.screen.leaveViews()
    }
    return reply
  }

  private async copyMessage(
    message: MayflySwarmBoardMessage,
    signal: AbortSignal,
  ): Promise<MayflyUiActionReply> {
    if (this.seam.copy === undefined) {
      return { kind: 'failed', message: this.t('Clipboard copy is unavailable') }
    }
    try {
      await this.seam.copy(`[#${String(message.seq)} ${message.author}]\n${message.text}`)
      if (this.disposed || signal.aborted) return { kind: 'cancelled' }
      const notice = this.t('Copied board message #{seq}', { seq: message.seq })
      this.options.notice.set(notice, 'success')
      return { kind: 'completed', feedback: { severity: 'success', message: notice } }
    } catch (error) {
      return this.disposed || signal.aborted
        ? { kind: 'cancelled' }
        : { kind: 'failed', message: remoteErrorMessage(error) }
    }
  }

  private readonly readerAct = async (
    event: MayflyUiActionEvent,
    context: MayflyUiEventContext,
  ): Promise<MayflyUiActionReply> => {
    if (this.disposed || context.signal.aborted) return { kind: 'cancelled' }
    if (event.kind !== 'activate') return { kind: 'completed' }
    const swarm = this.seam.swarm.snapshot()
    if (swarm === undefined || !swarm.enabled || this.readerSeq === undefined) return { kind: 'completed' }
    const ordered = [...swarm.messages].reverse()
    const index = ordered.findIndex(candidate => candidate.seq === this.readerSeq)
    if (index < 0) return { kind: 'completed' }
    if (event.actionId === SWARM_READER_PREV_ID || event.actionId === SWARM_READER_NEXT_ID) {
      const target = ordered[index + (event.actionId === SWARM_READER_PREV_ID ? -1 : 1)]
      if (target !== undefined) {
        this.readerSeq = target.seq
        this.readerPanel?.refresh()
      }
      return { kind: 'completed' }
    }
    const message = ordered[index]!
    if (event.actionId === SWARM_VIEW_OPEN_AUTHOR_ID) return await this.openAuthor(swarm, message, context.signal)
    if (event.actionId === SWARM_VIEW_COPY_ID) return await this.copyMessage(message, context.signal)
    return { kind: 'completed' }
  }

  private readonly act = async (
    event: MayflyUiActionEvent,
    context: MayflyUiEventContext,
  ): Promise<MayflyUiActionReply> => {
    if (this.disposed || context.signal.aborted) return { kind: 'cancelled' }
    if (event.kind !== 'activate') return { kind: 'completed' }
    if (
      event.actionId !== SWARM_VIEW_READ_ID
      && event.actionId !== SWARM_VIEW_OPEN_AUTHOR_ID
      && event.actionId !== SWARM_VIEW_COPY_ID
    ) {
      return { kind: 'completed' }
    }
    const swarm = this.seam.swarm.snapshot()
    if (swarm === undefined || !swarm.enabled) return { kind: 'completed' }
    const selectedId = event.inputs?.selections?.find(selection => selection.controlId === SWARM_VIEW_LIST_ID)?.selectedIds[0]
    if (selectedId === undefined) return { kind: 'completed' }
    const seq = Number(selectedId)
    const message = swarm.messages.find(candidate => candidate.seq === seq)
    if (message === undefined) return { kind: 'completed' }

    if (event.actionId === SWARM_VIEW_READ_ID) {
      this.openReader(swarm, message.seq)
      return { kind: 'completed' }
    }
    if (event.actionId === SWARM_VIEW_OPEN_AUTHOR_ID) return await this.openAuthor(swarm, message, context.signal)
    return await this.copyMessage(message, context.signal)
  }
}

/** Mount the Swarm shared-board status view (`mayfly.view.swarm`). */
export function mountSwarmView(options: RemoteFeatureContext, seam: SwarmViewSeam): () => void {
  return new RemoteSwarmViewController(options, seam).dispose
}
