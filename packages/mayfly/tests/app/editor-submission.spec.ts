/** Submission admission, draft recovery, and exact-selection cancellation decisions. @module @ephemeral-ai/mayfly/tests/app/editor-submission */
import { describe, expect, it, vi } from 'vitest'
import type { MessageId } from '@deepseek-ai/dsh-llm/brand'
import { EditorSubmit } from '../../src/app/editor/submit.ts'
import { accepted, denied, deferred, flush, submissionFixture, translate, wire } from './editor-feature-fixture.ts'

describe('editor submission through the real core editor', () => {
  it('supports an editor without optional draft-capture and restoration extensions', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    f.submit.dispose()
    const optionalExtensions = new Set<PropertyKey>(['restoreSubmittedDraft', 'consumeSubmittedDraft', 'captureDraft'])
    // The public editor contract allows these extensions to be absent; all ordinary editor methods remain native.
    const basic = new Proxy(f.editor, { get(target, key) {
      if (optionalExtensions.has(key)) return undefined
      const value: unknown = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    const submit = new EditorSubmit({
      editor: basic, screen: f.screen, session: () => host.selected, commands: f.commands, skills: f.skills,
      attachments: f.attachments, draft: f.draft, notice: { set: text => { f.notices.push(text) } }, t: translate, exit: f.exit,
    })
    try {
      f.draft.stashDraft({ raw: 'saved basic draft', pastes: new Map() })
      submit.restoreEditor()
      expect(f.editor.getText()).toBe('saved basic draft')
      submit.stashDraft()
      expect(f.draft.currentDraft().raw).toBe('saved basic draft')
      f.editor.setText('')
      host.prompt.mockResolvedValueOnce(denied('queue refused'))
      submit.requeue('queued original', 'turn')
      await flush()
      expect(f.editor.getText()).toBe('queued original')
      host.prompt.mockResolvedValueOnce(denied('steer refused'))
      expect(submit.steer()).toBe(true)
      await flush()
      expect(f.editor.getText()).toBe('queued original')
      f.editor.onSubmit = text => { submit.submit(text) }
      host.prompt.mockResolvedValueOnce(denied('prompt refused'))
      f.enter('basic prompt')
      await flush()
      expect(f.editor.getText()).toBe('basic prompt')
      expect(host.prompt).toHaveBeenCalledTimes(3)
    } finally { submit.dispose() }
  })

  it('uses one request identity for the selected Host prompt and preserves native history', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    f.enter('  explain this change  ')
    await flush()
    expect(host.prompt).toHaveBeenCalledOnce()
    expect(host.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'explain this change' }], 'queue', expect.any(AbortSignal), host.handles[0]!.requestId)
    expect(f.editor.getText()).toBe('')
    expect(f.editor.getHistory()).toContain('explain this change')
    expect(host.handles[0]!.abandon).not.toHaveBeenCalled()
  })
  it('rewrites settled skill tokens and uses steer without replaying the normal Enter lane', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    await f.skills.refresh()
    f.editor.setText('  use #review now  ')
    expect(f.submit.steer()).toBe(true)
    await flush()
    expect(host.prompt).toHaveBeenCalledWith([{ type: 'text', text: 'use /review now' }], 'steer', expect.any(AbortSignal), host.handles[0]!.requestId)
    expect(f.editor.getText()).toBe('')
    expect(f.submit.steer()).toBe(false)
    f.enter('   ')
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it('creates the initial Session only when a prompt is submitted and routes the same draft once', async () => {
    const host = wire()
    const ensure = deferred<typeof host.selected>()
    const create = vi.fn(() => ensure.promise)
    const f = submissionFixture(undefined, create)
    f.select(undefined)
    expect(create).not.toHaveBeenCalled()
    f.enter('first prompt')
    expect(create).toHaveBeenCalledOnce()
    expect(host.prompt).not.toHaveBeenCalled()
    f.select(host.selected)
    ensure.resolve(host.selected)
    await flush()
    expect(host.prompt).toHaveBeenCalledOnce()
    expect(host.begin[0]!.text).toBe('first prompt')
  })

  it('preserves the original native draft and removes failed history when no Session can be obtained', async () => {
    const f = submissionFixture()
    f.select(undefined)
    f.enter('  unsent draft  ')
    await flush()
    expect(f.editor.getText()).toBe('  unsent draft  ')
    expect(f.editor.getHistory()).not.toContain('unsent draft')
    expect(f.notices).toContain('Select or create a Session before prompting')
  })

  it('restores unconfirmed text and attachment receipts after a refusal without retrying', async () => {
    const host = wire()
    host.prompt.mockResolvedValueOnce(denied('Host declined the prompt'))
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`explain ${marker}`)
    await flush()
    expect(host.prompt).toHaveBeenCalledOnce()
    expect(host.prompt.mock.calls[0]![0]).toEqual([{ type: 'text', text: 'explain ' }, { type: 'file', receiptId: 'receipt-1' }])
    expect(f.editor.getText()).toBe(`explain ${marker}`)
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'file', receiptId: 'receipt-1' }])
    expect(f.notices).toContain('Host declined the prompt')
  })

  it('keeps admitted drafts consumed after an ambiguous receipt failure', async () => {
    const host = wire()
    host.prompt.mockImplementation(async () => { host.begin[0]!.onAccept?.(); throw new Error('socket lost after admission') })
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`explain ${marker}`)
    await flush()
    expect(host.prompt).toHaveBeenCalledOnce()
    expect(host.handles[0]!.abandon).toHaveBeenCalledOnce()
    expect(f.editor.getText()).toBe('')
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'text', text: marker }])
    expect(f.notices.at(-1)).toBe('Prompt accepted; confirmation ended early: socket lost after admission')
  })

  it('abandons an unaccepted echo and restores the original draft on transport exceptions', async () => {
    const host = wire()
    host.prompt.mockRejectedValueOnce(new Error('network failed'))
    const f = submissionFixture(host.selected)
    f.enter('keep this draft')
    await flush()
    expect(host.handles[0]!.abandon).toHaveBeenCalledOnce()
    expect(f.editor.getText()).toBe('keep this draft')
    expect(f.notices.at(-1)).toContain('no retry was sent: network failed')
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it('does not restore a refused echo that was independently accepted before its response arrived', async () => {
    const host = wire()
    host.prompt.mockImplementation(async () => { host.begin[0]!.onAccept?.(); return denied('late rejection') })
    const f = submissionFixture(host.selected)
    f.enter('already admitted')
    await flush()
    expect(f.editor.getText()).toBe('')
    expect(f.editor.getHistory()).toContain('already admitted')
  })

  it('never overwrites a newly typed draft with a late failure from the same Session', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    f.enter('old pending text')
    f.editor.setText('new draft still being edited')
    response.resolve(denied('offline'))
    await flush()
    expect(f.editor.getText()).toBe('new draft still being edited')
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it.each(['other Host', 'new connection generation', 'new client', 'detached'] as const)('ignores late prompt failures after switching to %s', async transition => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    f.enter('pending on the first selection')
    f.select(transition === 'detached' ? undefined : transition === 'other Host' ? wire('two').selected : transition === 'new client' ? wire('one').selected : { ...host.selected, generation: 2 })
    response.reject(new Error('retired request failed'))
    await flush()
    expect(f.editor.getText()).toBe('')
    expect(f.notices).toEqual([])
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it.each(['selection', 'dispose'] as const)('ignores a late native prompt refusal after %s', async transition => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockReturnValueOnce(response.promise)
    const f = submissionFixture(host.selected)
    f.enter('retired native prompt')
    if (transition === 'selection') f.select(wire('other').selected)
    else f.submit.dispose()
    response.resolve(denied('retired native refusal'))
    await flush()
    expect(f.notices).toEqual([])
    expect(f.editor.getText()).toBe('')
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it('restores only the latest unaccepted submission when multiple requests finish out of order', async () => {
    const host = wire()
    const older = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    const newer = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise)
    const f = submissionFixture(host.selected)
    f.enter('older')
    f.enter('newer')
    older.resolve(denied('older refused'))
    await flush()
    expect(f.editor.getText()).toBe('')
    newer.resolve(denied('newer refused'))
    await flush()
    expect(f.editor.getText()).toBe('newer')
    expect(new Set(host.handles.map(handle => handle.requestId)).size).toBe(2)
  })

  it('disposes a pending write by aborting the carrier and returning attachment ownership once', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`pending ${marker}`)
    const signal = host.prompt.mock.calls[0]![2]!
    f.submit.dispose()
    expect(signal.aborted).toBe(true)
    response.reject(new Error('aborted'))
    await flush()
    expect(f.editor.getText()).toBe('')
    expect(f.notices).toEqual([])
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'file', receiptId: 'receipt-1' }])
  })

  it('does not submit to a Session created after the editor was disposed', async () => {
    const host = wire()
    const ensure = deferred<typeof host.selected>()
    const f = submissionFixture(undefined, () => ensure.promise)
    f.select(undefined)
    f.enter('late create')
    f.submit.dispose()
    ensure.resolve(host.selected)
    await flush()
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
  })

  it('restores a draft after initial Session creation fails without creating it again', async () => {
    const create = vi.fn(async () => { throw new Error('create refused') })
    const f = submissionFixture(undefined, create)
    f.select(undefined)
    f.enter('first prompt')
    await flush()
    expect(create).toHaveBeenCalledOnce()
    expect(f.editor.getText()).toBe('first prompt')
    expect(f.notices.at(-1)).toContain('create refused')
  })

  it('routes canonical local commands before any Session creation and exits only after success', async () => {
    const create = vi.fn(async () => wire().selected)
    const f = submissionFixture(undefined, create)
    f.select(undefined)
    f.local.list = () => [{ name: 'quit', description: 'Exit', aliases: ['q'] }]
    f.local.execute = vi.fn<typeof f.local.execute>(async invocation => {
      expect(invocation.line).toBe('/quit  now')
      return { kind: 'success', exit: true }
    })
    f.enter('/q  now')
    await flush()
    expect(f.exit).toHaveBeenCalledOnce()
    expect(create).not.toHaveBeenCalled()
  })

  it('sends native command file receipts once, removes markers from arguments and consumes the draft', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`/host-only ${marker}`)
    await flush()
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, '/host-only', [{ type: 'file', receiptId: 'receipt-1' }], expect.any(AbortSignal))
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe('')
    expect(f.notices.at(-1)).toBe('Host completed')
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'text', text: marker }])
  })

  it.each(['', ' off'])('keeps /plan%s sessionless mode intent without creating a Session', async suffix => {
    const create = vi.fn(async () => wire().selected)
    const f = submissionFixture(undefined, create)
    f.local.list = () => [{ name: 'plan', description: 'Plan mode' }]
    f.local.execute = vi.fn(() => ({ kind: 'success' as const }))
    f.enter(`/plan${suffix}`)
    await flush()
    expect(create).not.toHaveBeenCalled()
    expect(f.local.execute).toHaveBeenCalledWith(expect.objectContaining({ rawInput: suffix, session: undefined, attachments: [] }))
  })

  it('sends an attachment-only plan request through native admission without fabricating a text prompt', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`/plan ${marker}`)
    await flush()
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, '/plan', [{ type: 'file', receiptId: 'receipt-1' }], expect.any(AbortSignal))
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe('')
  })

  it.each(['', ' off'])('refuses a retired staged-file Session for sessionless /plan%s without creating another Session', async suffix => {
    const host = wire()
    const create = vi.fn(async () => { f.select(host.selected); return host.selected })
    const f = submissionFixture(host.selected, create)
    const marker = f.file()
    f.select(undefined)
    f.enter(`/plan${suffix} ${marker}`)
    await flush()
    expect(create).not.toHaveBeenCalled()
    expect(host.executeCommand).not.toHaveBeenCalled()
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe(`/plan${suffix} ${marker}`)
  })

  it('reports the admitted native /plan off attachment error and consumes its draft', async () => {
    const host = wire()
    host.executeCommand.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'error', text: 'Attachments cannot accompany /plan off.' } } } as never)
    const prepare = vi.fn(async () => {})
    const f = submissionFixture(host.selected, undefined, prepare)
    const marker = f.file()
    const source = `  /plan off ${marker}  `
    f.enter(source)
    await flush()
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, '/plan off', [{ type: 'file', receiptId: 'receipt-1' }], expect.any(AbortSignal))
    expect(host.prompt).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(f.notices.at(-1)).toBe('Attachments cannot accompany /plan off.')
    expect(f.editor.getText()).toBe('')
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'text', text: marker }])
  })

  it.each(['', ' off', ' investigate'])('supersedes unstarted startup intent before an already selected Session admits /plan%s', async suffix => {
    const host = wire()
    const ready = deferred<void>()
    const prepare = vi.fn(() => ready.promise)
    const f = submissionFixture(host.selected, undefined, prepare)
    f.enter(`/plan${suffix}`)
    await flush()
    expect(prepare).toHaveBeenCalledExactlyOnceWith(host.selected, expect.any(AbortSignal), 'plan')
    expect(host.executeCommand).not.toHaveBeenCalled()
    ready.resolve()
    await flush()
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, `/plan${suffix}`, [], expect.any(AbortSignal))
    expect(host.prompt).not.toHaveBeenCalled()
  })

  it.each(['disposed', 'generation'] as const)('never admits a selected plan command after startup preparation becomes %s', async transition => {
    const host = wire()
    const ready = deferred<void>()
    const f = submissionFixture(host.selected, undefined, () => ready.promise)
    f.enter('/plan pending preparation')
    await flush()
    if (transition === 'disposed') f.submit.dispose()
    else f.select({ ...host.selected, generation: 2 })
    ready.resolve()
    await flush()
    expect(host.executeCommand).not.toHaveBeenCalled()
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.notices).toEqual([])
  })

  it.each(['investigate', 'OFF', 'off extra'])('auto-creates a Session for /plan %s and dispatches native /plan after preparePrompt', async input => {
    const host = wire()
    const create = vi.fn(async () => { f.select(host.selected); return host.selected })
    const prepare = vi.fn(async () => {})
    const f = submissionFixture(undefined, create, prepare)
    f.enter(`/plan ${input}`)
    await flush()
    expect(create).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledExactlyOnceWith(host.selected, expect.any(AbortSignal), 'plan')
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, `/plan ${input}`, [], expect.any(AbortSignal))
    expect(f.editor.getText()).toBe('')
  })

  it('auto-creates a Session for /goal <objective> while keeping bare /goal and control subcommands sessionless', async () => {
    const host = wire()
    const create = vi.fn(async () => { f.select(host.selected); return host.selected })
    const prepare = vi.fn(async () => {})
    const f = submissionFixture(undefined, create, prepare)
    for (const bare of ['/goal', '/goal pause', '/goal clear', '/goal resume']) {
      f.enter(bare)
      await flush()
      expect(create).not.toHaveBeenCalled()
      expect(f.notices.at(-1)).toContain('/goal needs a session')
    }
    const pngBytes = new Uint8Array([
      137, 80, 78, 71, 13, 10, 26, 10,
      0, 0, 0, 13, 73, 72, 68, 82,
      0, 0, 0, 1, 0, 0, 0, 1,
      8, 2, 0, 0, 0,
    ])
    const marker = f.attachments.addImage(undefined, pngBytes, 'image/png', 'goal.png')
    f.enter(`/goal Ship release ${marker}`)
    await flush()
    expect(create).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledExactlyOnceWith(host.selected, expect.any(AbortSignal))
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(
      host.selected.ref.sessionId,
      '/goal Ship release',
      [{ type: 'image', mediaType: 'image/png', data: expect.any(String), name: 'goal.png' }],
      expect.any(AbortSignal),
    )
    expect(f.editor.getText()).toBe('')
  })

  it('aborts /goal <objective> or /plan <message> cleanly when ensureSession fails, returns readonly, or supersedes', async () => {
    const host = wire()
    const fMissing = submissionFixture(undefined, async () => undefined as unknown as typeof host.selected)
    fMissing.enter('/goal Ship without session')
    await flush()
    expect(fMissing.notices).toContain('Select or create a Session before prompting')
    expect(fMissing.editor.getText()).toBe('/goal Ship without session')

    const fRo = submissionFixture(undefined, async () => ({ ...host.selected, access: 'readonly' }))
    fRo.enter('/goal Ship readonly')
    await flush()
    expect(fRo.notices).toContain('This conversation is read-only')
    expect(fRo.editor.getText()).toBe('/goal Ship readonly')

    const prepGate = deferred<void>()
    const fPrep = submissionFixture(undefined, async () => { fPrep.select(host.selected); return host.selected }, () => prepGate.promise)
    fPrep.enter('/goal Superseded goal')
    await flush()
    fPrep.select(undefined)
    prepGate.resolve()
    await flush()
    expect(host.executeCommand).not.toHaveBeenCalled()
    expect(fPrep.editor.getText()).toBe('')
  })

  it('keeps bare /plan and /plan off sessionless when no attachments are attached', async () => {
    const create = vi.fn(async () => wire().selected)
    const f = submissionFixture(undefined, create)
    const localPlan = vi.fn(async () => ({ kind: 'success' as const }))
    f.local.list = () => [{ name: 'plan', description: 'plan' }]
    f.local.execute = localPlan
    for (const cmd of ['/plan', '/plan off']) {
      f.enter(cmd)
      await flush()
    }
    expect(create).not.toHaveBeenCalled()
    expect(localPlan).toHaveBeenCalledTimes(2)
  })

  it.each(['refusal', 'unknown', 'transport'] as const)('restores a file-bearing command draft after native %s without prompting or retrying', async failure => {
    const host = wire()
    if (failure === 'refusal') host.executeCommand.mockResolvedValueOnce({ ok: true, value: { result: { kind: 'error', text: 'File command refused' } } } as never)
    if (failure === 'unknown') host.executeCommand.mockResolvedValueOnce({ ok: true, value: undefined } as never)
    if (failure === 'transport') host.executeCommand.mockRejectedValueOnce(new Error('command connection lost'))
    const f = submissionFixture(host.selected)
    const marker = f.file()
    const source = `  /host-only argument ${marker} suffix  `
    f.enter(source)
    await flush()
    expect(host.executeCommand).toHaveBeenCalledExactlyOnceWith(host.selected.ref.sessionId, '/host-only argument  suffix', [{ type: 'file', receiptId: 'receipt-1' }], expect.any(AbortSignal))
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe(failure === 'refusal' ? '' : source)
    if (failure === 'refusal') expect(f.editor.getHistory()).toContain(source.trim())
    else expect(f.editor.getHistory()).not.toContain(source.trim())
    expect(f.attachments.capture(marker).content).toEqual(failure === 'refusal' ? [{ type: 'text', text: marker }] : [{ type: 'file', receiptId: 'receipt-1' }])
  })

  it.each(['refusal', 'success', 'transport'] as const)('fences late file-command %s after Session binding replacement', async outcome => {
    const host = wire()
    const pending = deferred<Awaited<ReturnType<typeof host.executeCommand>>>()
    host.executeCommand.mockReturnValueOnce(pending.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`/host-only ${marker}`)
    f.select({ ...host.selected, session: wire().selected.session })
    f.editor.setText('new binding draft')
    if (outcome === 'transport') pending.reject(new Error('retired command'))
    else pending.resolve({ ok: true, value: { result: { kind: outcome === 'success' ? 'success' : 'error', text: 'retired command' } } } as never)
    await flush()
    expect(host.executeCommand).toHaveBeenCalledOnce()
    expect(host.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe('new binding draft')
    expect(f.notices).toEqual([])
  })

  it('aborts a pending file-command carrier on disposal and returns its reversible receipt once', async () => {
    const host = wire()
    const pending = deferred<Awaited<ReturnType<typeof host.executeCommand>>>()
    host.executeCommand.mockReturnValueOnce(pending.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`/host-only ${marker}`)
    const signal = host.executeCommand.mock.calls[0]![3]
    f.submit.dispose()
    expect(signal.aborted).toBe(true)
    pending.reject(new Error('aborted command'))
    await flush()
    expect(f.notices).toEqual([])
    expect(host.executeCommand).toHaveBeenCalledOnce()
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'file', receiptId: 'receipt-1' }])
  })

  it.each(['command', 'prompt'] as const)('refuses an old file receipt after a Host switch for a %s and restores its draft', async kind => {
    const a = wire('one')
    const b = wire('two')
    const f = submissionFixture(a.selected)
    const marker = f.file()
    f.select(b.selected)
    const source = `${kind === 'command' ? '/host-only' : 'Explain'} ${marker}`
    f.enter(source)
    await flush()
    expect(a.executeCommand).not.toHaveBeenCalled()
    expect(b.executeCommand).not.toHaveBeenCalled()
    expect(b.prompt).not.toHaveBeenCalled()
    expect(f.editor.getText()).toBe(source)
    expect(f.notices.at(-1)).toContain('File attachments belong to a different Host or Session generation')
    const captured = f.attachments.capture(marker)
    expect(captured.content).toEqual([{ type: 'file', receiptId: 'receipt-1' }])
    expect(() => captured.assertFileScope(a.selected)).not.toThrow()
  })

  it('preserves failed command drafts and never prompts them as model text', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    f.local.list = () => [{ name: 'fail', description: 'Refuse' }]
    f.local.execute = () => ({ kind: 'error', text: 'local refusal' })
    f.enter('/fail argument')
    await flush()
    expect(f.editor.getText()).toBe('/fail argument')
    expect(f.notices).toContain('local refusal')
    expect(host.prompt).not.toHaveBeenCalled()
  })

  it('clears to native history, restores removed queue text without sending, then requeues with fresh identities', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    expect(f.submit.clearDraft()).toBe(false)
    f.editor.setText('recover with Up')
    expect(f.submit.clearDraft()).toBe(true)
    expect(f.editor.getText()).toBe('')
    expect(f.draft.currentHistory()).toContain('recover with Up')
    f.submit.restoreQueued('')
    f.submit.restoreQueued('removed queue draft')
    expect(f.editor.getText()).toBe('removed queue draft')
    expect(f.screen.setFocus).toHaveBeenCalledWith(f.editor)
    expect(host.prompt).not.toHaveBeenCalled()
    f.submit.requeue('  ', 'turn')
    f.submit.requeue('first queue', 'turn')
    f.submit.requeue('second queue', 'step')
    await flush()
    expect(host.prompt.mock.calls.map(call => call[1])).toEqual(['queue', 'steer'])
    expect(host.handles[0]!.requestId).not.toBe(host.handles[1]!.requestId)
  })

  it('restores a stashed multiline draft and history into another real editor without replaying submissions', () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    f.draft.stashDraft({ raw: 'line one\nline two', pastes: new Map() })
    f.draft.stashHistory(['newest', 'oldest'], [undefined, undefined])
    f.submit.restoreEditor()
    expect(f.editor.getText()).toBe('line one\nline two')
    expect(f.editor.getHistory()).toEqual(['newest', 'oldest'])
    expect(host.prompt).not.toHaveBeenCalled()
  })

  it('forwards pending-queue mutations and cancellation exactly once and presents explicit failures', async () => {
    const host = wire()
    const f = submissionFixture(host.selected)
    const item = 'message-1' as MessageId
    expect(await f.submit.updateQueue(item, { kind: 'remove' })).toBe(true)
    expect(host.updateQueue).toHaveBeenCalledWith(item, { kind: 'remove' })
    host.updateQueue.mockResolvedValueOnce(denied('queue item already claimed'))
    expect(await f.submit.updateQueue(item, { kind: 'steer' })).toBe(false)
    host.updateQueue.mockRejectedValueOnce('transport failed')
    expect(await f.submit.updateQueue(item, { kind: 'remove' })).toBe(false)
    expect(await f.submit.cancel()).toBe(true)
    host.cancel.mockResolvedValueOnce(denied('nothing running'))
    expect(await f.submit.cancel()).toBe(false)
    host.cancel.mockRejectedValueOnce(new Error('cancel offline'))
    expect(await f.submit.cancel()).toBe(false)
    expect(f.notices).toContain('interrupt requested')
    expect(f.notices).toContain('queue item already claimed')
    expect(f.notices).toContain('transport failed')
    expect(f.notices).toContain('nothing running')
    expect(f.notices).toContain('cancel offline')
    f.select(undefined)
    expect(await f.submit.cancel()).toBe(false)
    expect(await f.submit.updateQueue(item, { kind: 'remove' })).toBe(false)
    expect(f.notices.at(-1)).toBe('no active session')
  })

  it('retires an observed pending echo before dispose so admitted file receipts remain consumed', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`admitted ${marker}`)
    host.begin[0]!.onAccept?.()
    host.begin[0]!.onRetire?.({ reason: 'observed', attachments: [] })
    f.submit.dispose()
    response.resolve(accepted)
    await flush()
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'text', text: marker }])
    expect(host.prompt).toHaveBeenCalledOnce()
  })

  it('keeps a failed native echo recoverable until the refused submission returns its receipt', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockReturnValueOnce(response.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`unsent ${marker}`)
    host.begin[0]!.onRetire?.({ reason: 'failed' })
    response.resolve(denied('native prompt refused'))
    await flush()
    expect(f.editor.getText()).toBe(`unsent ${marker}`)
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'file', receiptId: 'receipt-1' }])
  })

  it.each(['cancel', 'queue'] as const)('suppresses a late %s refusal or transport failure after disposal', async kind => {
    for (const fails of [false, true]) {
      const host = wire()
      const response = deferred<Awaited<ReturnType<typeof host.cancel>>>()
      const f = submissionFixture(host.selected)
      let pending: Promise<boolean>
      if (kind === 'cancel') { host.cancel.mockReturnValueOnce(response.promise); pending = f.submit.cancel() }
      else { host.updateQueue.mockReturnValueOnce(response.promise); pending = f.submit.updateQueue('item' as MessageId, { kind: 'remove' }) }
      f.submit.dispose()
      if (fails) response.reject(new Error('retired transport failure'))
      else response.resolve(denied('retired native refusal'))
      expect(await pending).toBe(false)
      expect(f.notices).toEqual([])
    }
  })

  it.each(['other Host', 'new client', 'reconnect', 'detach'] as const)('never leaks a late cancellation notice after %s', async transition => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.cancel>>>()
    host.cancel.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const cancelled = f.submit.cancel()
    f.select(transition === 'detach' ? undefined : transition === 'reconnect' ? { ...host.selected, generation: 2 } : wire(transition === 'new client' ? 'one' : 'two').selected)
    response.resolve(accepted)
    expect(await cancelled).toBe(true)
    expect(f.notices).toEqual([])
  })

  it('does not return file receipt ownership after acceptance when a pending response is disposed', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.prompt>>>()
    host.prompt.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const marker = f.file()
    f.enter(`admitted ${marker}`)
    host.begin[0]!.onAccept?.()
    f.submit.dispose()
    response.reject(new Error('detached'))
    await flush()
    expect(f.attachments.capture(marker).content).toEqual([{ type: 'text', text: marker }])
  })

  it('does not publish a stale queue error into a new connection generation', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.updateQueue>>>()
    host.updateQueue.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const changed = f.submit.updateQueue('message-1' as MessageId, { kind: 'remove' })
    f.select({ ...host.selected, generation: 2 })
    response.resolve(denied('old connection failed'))
    expect(await changed).toBe(false)
    expect(f.notices).toEqual([])
  })

  it('returns no restoration permission for a queue mutation completed after its Client was replaced', async () => {
    const host = wire()
    const response = deferred<Awaited<ReturnType<typeof host.updateQueue>>>()
    host.updateQueue.mockImplementationOnce(() => response.promise)
    const f = submissionFixture(host.selected)
    const changed = f.submit.updateQueue('message-1' as MessageId, { kind: 'remove' })
    f.select(wire('one').selected)
    response.resolve(accepted)
    expect(await changed).toBe(false)
    expect(host.updateQueue).toHaveBeenCalledOnce()
    expect(f.notices).toEqual([])
  })

  it('auto-creates a Session for /swarm <prompt> with swarm preparation while keeping /swarm [on|off|status] sessionless', async () => {
    const host = wire()
    const create = vi.fn(async () => { f.select(host.selected); return host.selected })
    const prepare = vi.fn(async () => {})
    const f = submissionFixture(undefined, create, prepare)
    f.local.list = () => [{ name: 'swarm', description: 'Swarm mode', scope: 'sessionless' }]
    f.local.execute = vi.fn(() => ({ kind: 'success' as const }))

    for (const suffix of ['', ' on', ' on Alpha', ' off', ' status']) {
      f.enter(`/swarm${suffix}`)
      await flush()
    }
    expect(create).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()

    f.enter('/swarm refactor auth and billing in parallel')
    await flush()
    expect(create).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledExactlyOnceWith(host.selected, expect.any(AbortSignal), 'swarm')
    expect(f.local.execute).toHaveBeenLastCalledWith(expect.objectContaining({
      name: 'swarm',
      rawInput: ' refactor auth and billing in parallel',
      session: host.selected,
    }))
  })
})
