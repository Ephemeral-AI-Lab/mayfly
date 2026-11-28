/**
 * Unit tests for LayerFsBridge: stdin-JSON RPC protocol, private namespace
 * isolation, `0700` home preparation, secret-field filtering, Conflict and
 * HeadMoved outcomes, and branch/workspace file operations.
 *
 * @module
 */

import { describe, expect, it, vi } from 'vitest'
import type { SandboxExecRequest, SandboxExecResult } from '../../src/sandbox/contracts.ts'
import {
  DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
  DEFAULT_LAYERFS_CACHE_DIR,
  DEFAULT_LAYERFS_HOME,
  DEFAULT_LAYERFS_TIMEOUT_MS,
  DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS,
  LAYERFS_RESULT_SENTINEL,
  LayerFsBridge,
  LayerFsBridgeError,
  MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
  assertNoSecretFields,
  assertWorkspaceKey,
  buildLayerFsEnv,
  buildWorkspaceShellCommand,
  formatWorkspaceKey,
  hasSecretField,
  parseLayerFsConflict,
} from '../../src/sandbox/layerfs-bridge.ts'

function okExec(payload: unknown, extraStdout = ''): SandboxExecResult {
  return {
    exitCode: 0,
    stdout: `${extraStdout}${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: true, result: payload })}\n`,
    stderr: '',
    timedOut: false,
    aborted: false,
  }
}

function errExec(code: string, message: string, detail?: unknown): SandboxExecResult {
  return {
    exitCode: 0,
    stdout: `${LAYERFS_RESULT_SENTINEL}${JSON.stringify({ ok: false, error: { code, message, detail } })}\n`,
    stderr: '',
    timedOut: false,
    aborted: false,
  }
}

function parseRpcStdin(req: SandboxExecRequest): { sdkPath: string, action: string, params: Record<string, unknown> } {
  expect(req.stdin).toBeDefined()
  return JSON.parse(req.stdin ?? '{}') as { sdkPath: string, action: string, params: Record<string, unknown> }
}

describe('LayerFsBridge helpers', () => {
  it('builds required LayerFS environment variables', () => {
    expect(buildLayerFsEnv()).toEqual({
      LAYERFS_HOME: DEFAULT_LAYERFS_HOME,
      XDG_CACHE_HOME: DEFAULT_LAYERFS_CACHE_DIR,
    })
    expect(buildLayerFsEnv('/custom/home', '/custom/cache')).toEqual({
      LAYERFS_HOME: '/custom/home',
      XDG_CACHE_HOME: '/custom/cache',
    })
  })

  it('validates and formats <sandbox>:<name> workspace keys', () => {
    expect(formatWorkspaceKey('main', 'ws-root')).toBe('main:ws-root')
    expect(assertWorkspaceKey('main:ws-root')).toBe('main:ws-root')
    expect(() => formatWorkspaceKey('', 'ws')).toThrow(LayerFsBridgeError)
    expect(() => formatWorkspaceKey('main', '')).toThrow(LayerFsBridgeError)
    expect(() => formatWorkspaceKey('a:b', 'ws')).toThrow(LayerFsBridgeError)
    expect(() => assertWorkspaceKey('ws-only')).toThrow(LayerFsBridgeError)
    expect(() => assertWorkspaceKey(':ws')).toThrow(LayerFsBridgeError)
    expect(() => assertWorkspaceKey('main:')).toThrow(LayerFsBridgeError)
    expect(() => assertWorkspaceKey('a:b:c')).toThrow(LayerFsBridgeError)
  })

  it('recursively detects and blocks secret-shaped parameter keys', () => {
    expect(hasSecretField(null)).toBeUndefined()
    expect(hasSecretField('plain')).toBeUndefined()
    expect(hasSecretField({ branch: 'main', nested: [{ ok: true }] })).toBeUndefined()
    expect(hasSecretField({ env: { DEEPSEEK_API_KEY: 'sk-123' } })).toBe('env.DEEPSEEK_API_KEY')
    expect(hasSecretField({ items: [{ access_token: 'tok' }] })).toBe('items[0].access_token')
    expect(() => assertNoSecretFields({ nested: { password: '123' } }, 'test')).toThrow(/nested\.password/u)
    expect(() => assertNoSecretFields({ safe: 'ok' })).not.toThrow()
  })

  it('parses structured LayerFS Conflict error details', () => {
    const parsed = parseLayerFsConflict({
      detail: {
        conflicts: [
          null,
          { path: '' },
          {
            path: '/shared.txt',
            kind: 'content',
            hunks: [{ line: 4, ours: ['ours-line', 123], theirs: ['theirs-line'] }],
          },
          {
            path: '/fallback.txt',
            line: 9,
            ours: ['a'],
            theirs: ['b'],
          },
          { path: '/minimal.txt' },
        ],
      },
    })
    expect(parsed).toEqual([
      { path: '/shared.txt', line: 4, ours: ['ours-line'], theirs: ['theirs-line'], detail: 'content' },
      { path: '/fallback.txt', line: 9, ours: ['a'], theirs: ['b'] },
      { path: '/minimal.txt' },
    ])
    expect(parseLayerFsConflict({})).toEqual([])
  })
})

describe('LayerFsBridge', () => {
  it('enforces >= 60s timeout for first sandbox create and enforces 0700 home + native machine + lfs.close()', async () => {
    const requests: SandboxExecRequest[] = []
    const bridge = new LayerFsBridge(
      async req => {
        requests.push(req)
        if (requests.length === 1) {
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        return okExec({ initialized: true }, 'debug noise before sentinel\n')
      },
      { firstSandboxCreateTimeoutMs: 10_000, storeName: 's1', projectName: 'p1', sandboxName: 'sbx1' },
    )

    expect(bridge.projectRef).toBe('s1/p1')
    expect(bridge.firstSandboxCreateTimeoutMs).toBe(MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS)

    const defaultBridge = new LayerFsBridge(async () => okExec({}))
    expect(defaultBridge.firstSandboxCreateTimeoutMs).toBe(DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS)

    const init = await bridge.ensureInitialized('/tmp/seed')
    expect(init).toEqual({
      storeName: 's1',
      projectRef: 's1/p1',
      sandboxName: 'sbx1',
      machine: 'native',
      initialized: true,
    })

    expect(requests).toHaveLength(2)
    expect(requests[0]?.command).toContain('chmod 0700 "$LAYERFS_HOME"')
    expect(requests[0]?.env).toEqual(buildLayerFsEnv())

    const rpcReq = requests[1]!
    expect(rpcReq.timeoutMs).toBe(MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS)
    expect(rpcReq.command).toContain('await lfs.close()')
    expect(rpcReq.command).toContain('"native"')
    expect(rpcReq.command).not.toContain('/tmp/seed')
    const rpcPayload = parseRpcStdin(rpcReq)
    expect(rpcPayload.action).toBe('ensureInitialized')
    expect(rpcPayload.params).toEqual({
      storeName: 's1',
      projectRef: 's1/p1',
      seedDir: '/tmp/seed',
      sandboxName: 'sbx1',
    })

    await expect(bridge.ensureInitialized('  ')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('supports branch fork, list (with/without commits), diff, merge (merged & conflict), publish (published & head_moved), and rewind', async () => {
    const responses: SandboxExecResult[] = [
      okExec({ kind: 'Forked', branch: 'feat-a', head: 'c1', base: 'c0', isMain: false, workspace: null, dirty: false }),
      okExec({ items: [{ name: 'main', head: null, saved_head: { id: 'l0' }, base: null, workspace: 'main:ws-root' }] }),
      okExec({
        branches: [{ name: 'main', head: 'c0', base: null, isMain: true, workspace: null }],
        commits: { main: [{ id: 'c0', message: 'init', created_at: '2026-01-01', via: 'init' }, { commit: { id: 'c1', time: 1795720396103 } }] },
      }),
      okExec({
        kind: 'ok',
        items: [
          { path: 'a.ts', kind: 'Added', type: 'file' },
          { path: 'dir-only', kind: 'Added', type: 'dir' },
          { path: 'b.ts', kind: 'Removed', type: 'file' },
          { path: 'c.ts', kind: 'Modified', type: 'file' },
        ],
        patch: 'diff --git a/a.ts',
      }),
      okExec('raw diff text'),
      okExec({ branch: 'merged-a', head: 'm1', summary: 'clean merge' }),
      errExec('Conflict', 'conflict in 1 file', {
        conflicts: [{ path: '/shared.txt', kind: 'content', hunks: [{ line: 2, ours: ['x'], theirs: ['y'] }] }],
      }),
      okExec({ kind: 'Added', published_layer: { id: 'l2', source_commit: 'p1' }, source: { branch: 'feat-a', commit: 'p1' } }),
      errExec('HeadMoved', 'main moved ahead'),
      okExec({ branch: 'feat-a-rewind-c0', head: 'c0' }),
    ]
    const calls: ReturnType<typeof parseRpcStdin>[] = []
    const bridge = new LayerFsBridge(async req => {
      calls.push(parseRpcStdin(req))
      return responses.shift()!
    })

    const forked = await bridge.branchFork('feat-a', 'main')
    expect(forked).toEqual({ name: 'feat-a', head: 'c1', base: 'c0', isMain: false, workspace: null, dirty: false })
    await expect(bridge.branchFork('')).rejects.toMatchObject({ code: 'INVALID_INPUT' })

    const list1 = await bridge.branchList(false)
    expect(list1.branches[0]?.isMain).toBe(true)
    expect(list1.branches[0]?.head).toBe('l0')
    expect(list1.commits).toBeUndefined()

    const list2 = await bridge.branchList(true)
    expect(list2.commits?.['main']).toEqual([
      { id: 'c0', message: 'init', createdAt: '2026-01-01', via: 'init' },
      { id: 'c1', createdAt: new Date(1795720396103).toISOString() },
    ])

    const diff1 = await bridge.branchDiff('main', 'feat-a', 'a.ts')
    expect(calls[3]?.params).toEqual({
      projectRef: 'mayfly/workspace',
      from: 'main',
      to: 'feat-a',
      path: '/a.ts',
    })
    expect(diff1).toEqual({
      from: 'main',
      to: 'feat-a',
      path: '/a.ts',
      files: [
        { path: 'a.ts', status: 'added' },
        { path: 'b.ts', status: 'deleted' },
        { path: 'c.ts', status: 'modified' },
      ],
      patch: 'diff --git a/a.ts',
    })
    const diff2 = await bridge.branchDiff('main', 'feat-a')
    expect(diff2.patch).toBe('raw diff text')
    expect('path' in diff2).toBe(false)

    const merged = await bridge.branchMerge('feat-a', 'main', { into: 'merged-a' })
    expect(merged).toEqual({ status: 'merged', commitId: 'm1', summary: 'clean merge', branch: 'merged-a' })

    const conflict = await bridge.branchMerge('feat-a', 'feat-b', new AbortController().signal)
    expect(conflict).toEqual({
      status: 'conflict',
      message: 'conflict in 1 file',
      files: [{ path: '/shared.txt', line: 2, ours: ['x'], theirs: ['y'], detail: 'content' }],
    })

    const pub = await bridge.branchPublish('feat-a', 'base0', 'head0')
    expect(pub).toEqual({ status: 'published', layer: 'l2', commitId: 'p1' })

    const moved = await bridge.branchPublish('feat-a', 'stale-base')
    expect(moved).toEqual({ status: 'head_moved', message: 'main moved ahead' })

    const rewound = await bridge.branchRewind('feat-a', 'c0')
    expect(rewound).toEqual({ branch: 'feat-a-rewind-c0', commitId: 'c0' })
    await expect(bridge.branchRewind('', 'c0')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
  })

  it('normalizes branchDiff paths to absolute POSIX paths and rejects parent ("..") segments', async () => {
    const calls: ReturnType<typeof parseRpcStdin>[] = []
    const bridge = new LayerFsBridge(async req => {
      calls.push(parseRpcStdin(req))
      return okExec({ items: [{ path: 'src/parser.mjs', kind: 'Modified', type: 'file' }], patch: 'diff' })
    })

    // Relative, leading ./, duplicate slashes, interior '.', trailing slash, and already-absolute paths
    for (const rawPath of ['src/parser.mjs', './src/parser.mjs', '././src//./parser.mjs/', '/src/parser.mjs']) {
      const res = await bridge.branchDiff('main', 'work', rawPath)
      expect(res.path).toBe('/src/parser.mjs')
      expect(calls.at(-1)?.params).toEqual({
        projectRef: 'mayfly/workspace',
        from: 'main',
        to: 'work',
        path: '/src/parser.mjs',
      })
    }

    // Root, dot-only, and blank paths omit path_prefix entirely
    for (const emptyLike of ['/', '///', '.', './', '././', '', '   ']) {
      const res = await bridge.branchDiff('main', 'work', emptyLike)
      expect('path' in res).toBe(false)
      expect(calls.at(-1)?.params).toEqual({
        projectRef: 'mayfly/workspace',
        from: 'main',
        to: 'work',
      })
    }

    // Parent traversal segments are rejected before dispatching any RPC
    const countBeforeRejects = calls.length
    for (const invalid of ['..', '../secret.txt', 'src/../parser.mjs', '/src/..']) {
      await expect(bridge.branchDiff('main', 'work', invalid)).rejects.toMatchObject({
        name: 'LayerFsBridgeError',
        code: 'INVALID_INPUT',
      })
    }
    expect(calls).toHaveLength(countBeforeRejects)
  })

  it('supports workspace mount, unmount, commit, and exec with <sandbox>:<name> validation and secret guard', async () => {
    const responses: SandboxExecResult[] = [
      okExec({ ws: 'main:ws-root', path: '/var/lib/layerfs/ws/1' }),
      okExec({}),
      okExec({ kind: 'Committed', head: 'c9', commit: { id: 'c9', message: 'checkpoint', time: 1795720396103, via: 'exec' } }),
      okExec(null),
      okExec({ exit_code: 0, stdout: 'hello', stderr: 'warn' }),
      okExec({ exitCode: 1, stdout: '', stderr: 'boom', timedOut: false, aborted: false }),
    ]
    const calls: ReturnType<typeof parseRpcStdin>[] = []
    const timeouts: Array<number | undefined> = []
    const bridge = new LayerFsBridge(async req => {
      calls.push(parseRpcStdin(req))
      timeouts.push(req.timeoutMs)
      return responses.shift()!
    })

    expect(DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS).toBe(600_000)

    const mounted = await bridge.workspaceMount('main', 'ws-root')
    expect(mounted).toEqual({
      workspaceKey: 'main:ws-root',
      sandboxName: 'main',
      workspaceName: 'ws-root',
      branch: 'main',
      mountPath: '/var/lib/layerfs/ws/1',
    })
    expect(timeouts[0]).toBe(DEFAULT_LAYERFS_TIMEOUT_MS)

    await bridge.workspaceUnmount('main:ws-root')
    expect(await bridge.workspaceCommit('main:ws-root', 'checkpoint')).toEqual({
      id: 'c9',
      message: 'checkpoint',
      createdAt: new Date(1795720396103).toISOString(),
      via: 'exec',
    })
    expect(await bridge.workspaceCommit('main:ws-root')).toBeNull()

    const stdoutSpy = vi.fn()
    const stderrSpy = vi.fn()
    const exec1 = await bridge.workspaceExec('main:ws-root', 'echo hello', {
      cwd: '/workspace',
      env: { NODE_ENV: 'test' },
      stdin: 'in',
      onStdout: stdoutSpy,
      onStderr: stderrSpy,
    })
    expect(exec1).toEqual({ exitCode: 0, stdout: 'hello', stderr: 'warn', timedOut: false, aborted: false })
    expect(timeouts[4]).toBe(DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS)
    expect(stdoutSpy).toHaveBeenCalledWith('hello')
    expect(stderrSpy).toHaveBeenCalledWith('warn')
    expect(calls[4]?.params['shellCommand']).toContain("cd '/workspace'")
    expect(calls[4]?.params['shellCommand']).toContain("export NODE_ENV='test'")
    expect(calls[4]?.params['shellCommand']).toContain('base64 -d')

    const exec2 = await bridge.workspaceExec('main:ws-root', ['rg', 'foo'])
    expect(exec2.exitCode).toBe(1)
    expect(timeouts[5]).toBe(DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS)
    expect(calls[5]?.params['shellCommand']).toBe("'rg' 'foo'")

    expect(() => buildWorkspaceShellCommand('ls', { env: { 'BAD-KEY': '1' } })).toThrow(LayerFsBridgeError)
    expect(buildWorkspaceShellCommand('ls', { env: {} })).toBe('ls')

    await expect(bridge.workspaceExec('invalid-key', 'ls')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    await expect(bridge.workspaceExec('main:ws-root', 'ls', { env: { API_KEY: 'secret' } })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    })
  })

  it('supports file operations in both workspace namespace mode and branch direct mode', async () => {
    const statPayload = { type: 'file', size: 5, dev: 1, ino: 2, mtimeNs: '100', ctimeNs: '100', mode: 0o644 }
    const responses: SandboxExecResult[] = [
      // Workspace mode
      okExec({ content: 'hello', encoding: 'utf8', size: 5, stat: statPayload }),
      okExec({ stat: statPayload }),
      okExec({ replacements: 2, stat: statPayload }),
      okExec(statPayload),
      okExec([{ name: 'b.ts', type: 'file', size: 10 }, { name: 'a.ts', type: 'directory' }]),
      okExec({ deleted: true }),
      okExec({ moved: true }),
      // Branch mode (real @layerfs/node 2.0 shapes: text, NoSuchPath, inode, { items } with type: 'dir')
      okExec({ kind: 'ok', text: 'hello world', size: 11 }),
      okExec({ kind: 'ok', text: 'hello world', size: 11 }),
      okExec({ commit: { id: 'c-w' } }),
      okExec({ commit: { id: 'c-e' }, replacements: 1 }),
      errExec('NoSuchPath', 'absent'),
      okExec({ type: 'dir', size: 0, dev: 1, inode: 33, mtime: 200 }),
      okExec({ items: [{ name: 'sub', type: 'dir' }, { name: 'z.ts', type: 'other', version: 'v1' }] }),
      okExec({}),
      okExec({}),
    ]
    const calls: ReturnType<typeof parseRpcStdin>[] = []
    const bridge = new LayerFsBridge(async req => {
      calls.push(parseRpcStdin(req))
      return responses.shift()!
    })

    const wsScope = { workspaceKey: 'main:ws-1' } as const
    const rWs = await bridge.fileRead(wsScope, '/workspace/a.txt', { offset: 0, length: 5, maxBytes: 100 })
    expect(rWs.content).toBe('hello')
    expect(rWs.stat?.ino).toBe(2)
    expect(calls[0]?.action).toBe('workspaceFileOp')

    const wWs = await bridge.fileWrite(wsScope, '/workspace/a.txt', 'hello', { createOnly: true, mode: 0o600 })
    expect(wWs.stat?.size).toBe(5)

    const eWs = await bridge.fileEdit(wsScope, '/workspace/a.txt', 'l', 'L', { replaceAll: true })
    expect(eWs.replacements).toBe(2)

    const sWs = await bridge.fileStat(wsScope, '/workspace/a.txt', { followSymlinks: false })
    expect(sWs?.type).toBe('file')

    const listWs = await bridge.fileList(wsScope, '/workspace')
    expect(listWs.map(e => e.name)).toEqual(['a.ts', 'b.ts'])

    await bridge.fileDelete(wsScope, '/workspace/a.txt')
    await bridge.fileMove(wsScope, '/workspace/a.txt', '/workspace/b.txt')

    const brScope = { branch: 'feat-a' } as const
    const rBr = await bridge.fileRead(brScope, '/a.txt', { offset: 6, length: 5, encoding: 'utf8' })
    expect(rBr).toEqual({ content: 'world', encoding: 'utf8', size: 11 })

    await expect(bridge.fileRead(brScope, '/a.txt', { maxBytes: 4 })).rejects.toMatchObject({ code: 'EXEC_FAILED' })

    expect(await bridge.fileWrite(brScope, '/a.txt', 'hi')).toEqual({ commitId: 'c-w' })
    expect(await bridge.fileEdit(brScope, '/a.txt', 'h', 'H')).toEqual({ replacements: 1, commitId: 'c-e' })
    expect(await bridge.fileStat(brScope, '/missing.txt')).toBeUndefined()
    expect(await bridge.fileStat(brScope, '/dir')).toMatchObject({ type: 'directory', ino: 33 })
    expect(await bridge.fileList(brScope, '/')).toEqual([
      { name: 'sub', type: 'directory' },
      { name: 'z.ts', type: 'other', version: 'v1' },
    ])
    await bridge.fileDelete(brScope, '/a.txt')
    await bridge.fileMove(brScope, '/a.txt', '/b.txt')
  })

  it('maps RPC, transport, timeout, abort, and protocol errors accurately', async () => {
    const abortCtrl = new AbortController()
    abortCtrl.abort(new Error('cancelled'))
    const bridgeAborted = new LayerFsBridge(async () => okExec({}))
    await expect(bridgeAborted.branchList(false, abortCtrl.signal)).rejects.toMatchObject({ code: 'ABORTED' })

    const cases: Array<{ res: SandboxExecResult, expectedCode: string }> = [
      { res: { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true }, expectedCode: 'ABORTED' },
      { res: { exitCode: null, stdout: '', stderr: '', timedOut: true, aborted: false }, expectedCode: 'TIMEOUT' },
      { res: { exitCode: 1, stdout: '', stderr: 'boom', timedOut: false, aborted: false }, expectedCode: 'EXEC_FAILED' },
      { res: { exitCode: 0, stdout: 'no sentinel here', stderr: '', timedOut: false, aborted: false }, expectedCode: 'PROTOCOL_ERROR' },
      { res: { exitCode: 0, stdout: `${LAYERFS_RESULT_SENTINEL}{bad json\n`, stderr: '', timedOut: false, aborted: false }, expectedCode: 'PROTOCOL_ERROR' },
      { res: errExec('NotFound', 'missing'), expectedCode: 'NOT_FOUND' },
      { res: errExec('Unauthorized', '0700 required'), expectedCode: 'UNAUTHORIZED' },
      { res: errExec('InvalidInput', 'bad arg'), expectedCode: 'INVALID_INPUT' },
      { res: errExec('Conflict', 'conflict'), expectedCode: 'CONFLICT' },
      { res: errExec('HeadMoved', 'moved'), expectedCode: 'HEAD_MOVED' },
      { res: errExec('Unknown', 'other'), expectedCode: 'EXEC_FAILED' },
    ]

    for (const { res, expectedCode } of cases) {
      const bridge = new LayerFsBridge(async () => res)
      await expect(bridge.branchList(false)).rejects.toMatchObject({ code: expectedCode })
    }

    // Non-conflict error on branchMerge and non-HeadMoved error on branchPublish still throw
    const failMergeBridge = new LayerFsBridge(async () => errExec('Unauthorized', 'denied'))
    await expect(failMergeBridge.branchMerge('a', 'b')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(failMergeBridge.branchPublish('a')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(failMergeBridge.fileStat({ branch: 'main' }, '/x')).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // Empty stderr fallback, detail/cause constructor, and optional fallbacks
    const errWithDetail = new LayerFsBridgeError('EXEC_FAILED', 'boom', { cause: new Error('root'), detail: { k: 1 } })
    expect(errWithDetail.detail).toEqual({ k: 1 })
    const emptyStderrBridge = new LayerFsBridge(async () => ({ exitCode: 2, stdout: '', stderr: '', timedOut: false, aborted: false }))
    await expect(emptyStderrBridge.branchList()).rejects.toThrow(/exit code 2/u)

    const fallbackResponses: SandboxExecResult[] = [
      { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false },
      okExec({}),
      okExec({}),
      okExec({ branches: [{ name: 'dev' }], commits: { dev: 'bad-not-array' } }),
      okExec({}),
      okExec({}),
      okExec({}),
      okExec({}),
      okExec({ mountPath: '/m2' }),
      okExec({ id: '' }),
      okExec({}),
      okExec({ content: 'abc' }),
      okExec({ content: 'hello' }),
      okExec({}),
      okExec({}),
      okExec({}),
      okExec({}),
      okExec('not-an-array'),
    ]
    const fallbackBridge = new LayerFsBridge(async () => fallbackResponses.shift()!)
    const sig = new AbortController().signal
    expect((await fallbackBridge.ensureInitialized('/seed', sig)).initialized).toBe(true)
    expect((await fallbackBridge.branchFork('dev', undefined, sig)).name).toBe('dev')
    expect((await fallbackBridge.branchList(true, sig)).commits).toEqual({ dev: [] })
    expect((await fallbackBridge.branchDiff('a', 'b')).files).toEqual([])
    expect((await fallbackBridge.branchMerge('a', 'b')).status).toBe('merged')
    expect((await fallbackBridge.branchPublish('a')).status).toBe('published')
    expect((await fallbackBridge.branchRewind('a', 'c1')).commitId).toBe('c1')
    expect(await fallbackBridge.workspaceMount('a', 'ws2')).toMatchObject({ workspaceKey: 'main:ws2', mountPath: '/m2' })
    expect(await fallbackBridge.workspaceCommit('main:ws2')).toBeNull()
    expect((await fallbackBridge.workspaceExec('main:ws2', ['true'], { timeoutMs: 5000 })).exitCode).toBe(0)
    expect((await fallbackBridge.fileRead({ workspaceKey: 'main:ws2' }, '/a')).size).toBe(3)
    expect((await fallbackBridge.fileRead({ branch: 'main' }, '/a')).content).toBe('hello')
    expect(await fallbackBridge.fileWrite({ workspaceKey: 'main:ws2' }, '/a', 'x')).toEqual({})
    expect(await fallbackBridge.fileWrite({ branch: 'main' }, '/a', 'x')).toEqual({ commitId: null })
    expect(await fallbackBridge.fileEdit({ workspaceKey: 'main:ws2' }, '/a', 'x', 'y')).toEqual({ replacements: 1 })
    expect(await fallbackBridge.fileEdit({ branch: 'main' }, '/a', 'x', 'y')).toEqual({ replacements: 1, commitId: null })
    expect(await fallbackBridge.fileList({ branch: 'main' }, '/')).toEqual([])
  })

  it('preserves binary bytes and stat/mode on branch fileRead, forwards followSymlinks: false, and avoids symlink following in list/read script', async () => {
    const binBytes = Buffer.from([0xff, 0x00, 0xfe, 0x80, 0x7f])
    const responses: SandboxExecResult[] = [
      okExec({ content: binBytes.toString('base64'), encoding: 'base64', size: binBytes.byteLength, stat: { type: 'file', size: 5, dev: 1, ino: 9, mtimeNs: '0', ctimeNs: '0', mode: 0o755 } }),
      okExec({ content: binBytes.toString('base64'), encoding: 'base64', size: binBytes.byteLength, mode: 0o755 }),
      okExec({ type: 'Buffer', data: [0xff, 0x00, 0xfe] }),
      okExec({ bytes: [0xde, 0xad, 0xbe, 0xef] }),
      okExec('plain-text'),
    ]
    const rawReqs: SandboxExecRequest[] = []
    const bridge = new LayerFsBridge(async req => {
      rawReqs.push(req)
      return responses.shift()!
    })

    const wsRead = await bridge.fileRead({ workspaceKey: 'main:ws-1' }, '/ws/a.bin', {
      encoding: 'base64',
      followSymlinks: false,
    })
    expect(Buffer.from(wsRead.content, 'base64')).toEqual(binBytes)
    expect(wsRead.stat?.mode).toBe(0o755)
    expect(rawReqs[0]?.command).toContain('e.isSymbolicLink()')
    expect(rawReqs[0]?.command).toContain('statObj(full, false)')
    expect(rawReqs[0]?.command).toContain('ELOOP')
    expect(parseRpcStdin(rawReqs[0]!).params['opPayload']).toMatchObject({ followSymlinks: false })

    const brBase64 = await bridge.fileRead({ branch: 'main' }, '/a.bin', { encoding: 'base64' })
    expect(Buffer.from(brBase64.content, 'base64')).toEqual(binBytes)
    expect(brBase64.stat?.mode).toBe(0o755)

    const brBuf = await bridge.fileRead({ branch: 'main' }, '/b.bin', { encoding: 'base64' })
    expect(Buffer.from(brBuf.content, 'base64')).toEqual(Buffer.from([0xff, 0x00, 0xfe]))

    const brBytes = await bridge.fileRead({ branch: 'main' }, '/c.bin', { encoding: 'base64' })
    expect(Buffer.from(brBytes.content, 'base64')).toEqual(Buffer.from([0xde, 0xad, 0xbe, 0xef]))

    const brStr = await bridge.fileRead({ branch: 'main' }, '/d.txt')
    expect(brStr.content).toBe('plain-text')
  })

  it('paginates branchDiff, branchList (+ commits), and fileList across multiple pages and filters inode-only Modified no-ops', async () => {
    const { execFileSync } = await import('node:child_process')
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const dir = mkdtempSync(join(tmpdir(), 'mayfly-lfs-pag-'))
    const sdkPath = join(dir, 'fake-sdk.mjs')
    writeFileSync(sdkPath, [
      'export default {',
      '  async close() {},',
      '  branch: {',
      '    async list(_ref, opts) {',
      '      if (!opts?.page_pos) return { items: [{ name: "main", head: "l0" }], has_more: true, next_page_pos: 1 }',
      '      return { items: [{ name: "work", head: "c2" }], has_more: false, next_page_pos: null }',
      '    },',
      '    async commits(_ref, branch, opts) {',
      '      if (!opts?.page_pos) return { items: [{ id: branch + "-c2" }], has_more: true, next_page_pos: 1 }',
      '      return { items: [{ id: branch + "-c1" }], has_more: false, next_page_pos: null }',
      '    },',
      '    async diff(_ref, _from, _to, opts) {',
      '      if (!opts?.cursor && !opts?.page_pos) {',
      '        return {',
      '          kind: "ok",',
      '          items: [',
      '            { path: "/.git/HEAD", kind: "Modified", type: "file", before: { type: "file", inode: 1 }, after: { type: "file", inode: 2 }, content: false, metadata: false, identity: true },',
      '            { path: "/src/chmod.sh", kind: "Modified", type: "file", before: { type: "file", inode: 3 }, after: { type: "file", inode: 4 }, content: false, metadata: true, identity: true },',
      '          ],',
      '          has_more: true,',
      '          next_cursor: "/src/chmod.sh",',
      '          next_page_pos: 2,',
      '        }',
      '      }',
      '      if (opts?.cursor === "/src/chmod.sh") {',
      '        return {',
      '          kind: "ok",',
      '          items: [{ path: "/src/type-change", kind: "Modified", type: "file", before: { type: "symlink", inode: 5 }, after: { type: "file", inode: 6 }, content: false, metadata: false, identity: true }],',
      '          has_more: true,',
      '          next_page_pos: 3,',
      '        }',
      '      }',
      '      return {',
      '        kind: "ok",',
      '        items: [{ path: "/src/app.mjs", kind: "Modified", type: "file", before: { type: "file", inode: 7 }, after: { type: "file", inode: 7 }, content: true, metadata: true, identity: false }],',
      '        has_more: false,',
      '        next_cursor: null,',
      '        next_page_pos: null,',
      '      }',
      '    },',
      '  },',
      '  file: {',
      '    async list(_ref, _branch, _path, opts) {',
      '      if (!opts?.page_pos) return { items: [{ name: "b.txt", type: "file" }], has_more: true, next_page_pos: 1 }',
      '      return { items: [{ name: "a.txt", type: "file" }], has_more: false, next_page_pos: null }',
      '    },',
      '  },',
      '}',
    ].join('\n'), 'utf8')

    try {
      const realNodeBridge = new LayerFsBridge(
        async req => {
          const stdout = execFileSync('sh', ['-c', req.command], {
            input: req.stdin ?? '',
            encoding: 'utf8',
          })
          return { exitCode: 0, stdout, stderr: '', timedOut: false, aborted: false }
        },
        { sdkPath },
      )

      const bl = await realNodeBridge.branchList(true)
      expect(bl.branches.map(b => b.name)).toEqual(['main', 'work'])
      expect(bl.commits?.['work']?.map(c => c.id)).toEqual(['work-c2', 'work-c1'])

      const diff = await realNodeBridge.branchDiff('host-base', 'main')
      expect(diff.files).toEqual([
        { path: '/src/chmod.sh', status: 'modified' },
        { path: '/src/type-change', status: 'modified' },
        { path: '/src/app.mjs', status: 'modified' },
      ])

      const fl = await realNodeBridge.fileList({ branch: 'work' }, '/src')
      expect(fl.map(e => e.name)).toEqual(['a.txt', 'b.txt'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
