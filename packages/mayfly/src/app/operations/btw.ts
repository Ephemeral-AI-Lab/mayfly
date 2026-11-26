/**
 * `/btw` side-question command over the shared RemoteBtwService and presented view.
 * @module @ephemeral-ai/mayfly/app/operations/btw
 */

import { memoizedLocaleTranslator } from '../../frontend/locale.ts'
import type { MayflyTranslate } from '@ephemeral-ai/mayfly-ui'
import { RemoteFeatureOperation } from '../features/official.ts'
import { RemoteFeatureLifecycle } from '../features/lifecycle.ts'
import { registerRemoteOperationsLocale, type RemoteOperationsContext } from './support.ts'

const zh: Readonly<Record<string, string>> = {
  'no active session for a side question': '当前没有用于侧问题的会话',
  'no side question is open': '当前没有打开的侧问题',
  'dismissed the side question': '已关闭侧问题',
  'asked the side question': '已提出侧问题',
}

/** The reference view label is one line, capped at sixty characters. */
function labelFor(question: string): string {
  const line = question.replace(/[\r\n]+/gu, ' ').trim()
  return line.length <= 60 ? line : `${line.slice(0, 57)}...`
}

class RemoteBtwCommand {
  private readonly t: MayflyTranslate
  private readonly lifecycle: RemoteFeatureLifecycle
  private readonly disposeController = new AbortController()
  private lifetime = new AbortController()
  private disposed = false

  constructor(private readonly operations: RemoteOperationsContext) {
    const { base } = operations
    this.t = memoizedLocaleTranslator(base.ctx, 'remote-operations-btw').translate
    registerRemoteOperationsLocale(base, 'remote-operations-btw', zh)
    this.lifecycle = new RemoteFeatureLifecycle(base, () => { this.lifetime.abort(); this.lifetime = new AbortController() })
    this.lifecycle.start()
  }

  readonly dispose = (): void => {
    this.disposed = true
    this.lifecycle.dispose()
    this.disposeController.abort()
    this.lifetime.abort()
  }

  readonly execute = async (rawInput: string, signal: AbortSignal): Promise<void> => {
    if (this.disposed || signal.aborted) return
    const input = rawInput.trim()
    const { base, options } = this.operations
    if (input === '') {
      const open = options.btw.close()
      this.operations.presentSlot.closeBtw()
      if (!open) throw new Error(this.t('no side question is open'))
      base.notice.set(this.t('dismissed the side question'), 'info')
      return
    }
    let current = base.hosts.current()
    if (current === undefined) {
      if (base.ensureSession === undefined) throw new Error(this.t('no active session for a side question'))
      const creationSignal = AbortSignal.any([signal, this.disposeController.signal])
      const created = await base.ensureSession(creationSignal)
      const live = base.hosts.current()
      if (this.disposed || creationSignal.aborted
        || live?.client !== created.client || live.binding !== created.binding
        || live.ref.host !== created.ref.host || live.ref.sessionId !== created.ref.sessionId) return
      await base.preparePrompt?.(live, creationSignal)
      const prepared = base.hosts.current()
      if (this.disposed || creationSignal.aborted
        || prepared?.client !== created.client || prepared.binding !== created.binding
        || prepared.ref.host !== created.ref.host || prepared.ref.sessionId !== created.ref.sessionId) return
      current = prepared
    }
    const operation = new RemoteFeatureOperation(base, current.client, current, AbortSignal.any([signal, this.lifetime.signal]))
    try {
      if (!operation.valid()) return
      const result = await options.btw.ask(current.ref, input, { signal: operation.signal })
      if (!result.ok) {
        if (operation.valid()) throw result.error
        return
      }
      const session = result.value
      const binding = await session.view.ready
      if (!operation.valid()) {
        const active = options.btw.current()?.child
        if (active?.host === session.child.host && active.sessionId === session.child.sessionId) options.btw.close()
        return
      }
      this.operations.presentSlot.present(session.child, binding, {
        kind: 'btw', access: 'interactive', label: labelFor(input), cwd: session.selection.cwd,
        ...session.selection.historyFloorSeq === undefined ? {} : { historyFloorSeq: session.selection.historyFloorSeq },
      })
      base.notice.set(this.t('asked the side question'), 'info')
    } catch (error) {
      if (operation.valid()) throw error
    } finally { operation.dispose() }
  }
}

/** Mount the `/btw` side-question command. */
export function mountRemoteBtwOperations(context: RemoteOperationsContext): () => void {
  const command = new RemoteBtwCommand(context)
  const unregister = context.base.commands.register({
    name: 'btw',
    scope: 'sessionless',
    description: 'Ask a side question in a temporary Agent session',
    input: { hint: '<question>' },
    execute: command.execute,
  })
  return () => { unregister(); command.dispose() }
}
