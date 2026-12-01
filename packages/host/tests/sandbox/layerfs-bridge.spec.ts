/**
 * Unit tests for LayerFsBridge: stdin-JSON RPC protocol, private namespace
 * isolation, `0700` home preparation, secret-field filtering, Conflict and
 * HeadMoved outcomes, and branch/workspace file operations.
 *
 * @module
 */

import { FsVersion } from '@deepseek-ai/dsh-fs'
import { describe, expect, it, vi } from 'vitest'
import type { SandboxExecRequest, SandboxExecResult } from '../../src/sandbox/contracts.ts'
import {
  DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
  DEFAULT_LAYERFS_CACHE_DIR,
  DEFAULT_LAYERFS_HOME,
  DEFAULT_LAYERFS_TIMEOUT_MS,
  DEFAULT_LAYERFS_UV_THREADPOOL_SIZE,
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
      UV_THREADPOOL_SIZE: DEFAULT_LAYERFS_UV_THREADPOOL_SIZE,
    })
    expect(buildLayerFsEnv('/custom/home', '/custom/cache')).toEqual({
      LAYERFS_HOME: '/custom/home',
      XDG_CACHE_HOME: '/custom/cache',
      UV_THREADPOOL_SIZE: '64',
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

  it('supports resident worker sessions, withInstance sharing, binary branch fallback, batch read/hash, atomic ops, and mainHead cursors', async () => {
    const { execFileSync, spawn } = await import('node:child_process')
    const { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const dir = mkdtempSync(join(tmpdir(), 'mayfly-lfs-res-'))
    const wsRoot = join(dir, 'run', 'sbx', 'workspaces')
    mkdirSync(join(dir, 'run', 'sbx', 'tmp'), { recursive: true })
    mkdirSync(wsRoot, { recursive: true })

    const sdkPath = join(dir, 'sdk.mjs')
    const binPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0a, 0x1a, 0x0a])
    writeFileSync(
      sdkPath,
      [
        'import { spawn } from "node:child_process";',
        'import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";',
        'import { dirname, join } from "node:path";',
        `const wsRoot = ${JSON.stringify(wsRoot)};`,
        `const binB64 = ${JSON.stringify(binPayload.toString('base64'))};`,
        'const knownBranches = new Set(["main", "work", "existing-work"]);',
        'const wsBranchMap = new Map();',
        'const branchFiles = new Map([',
        '  ["main:/logo.png", Buffer.from(binB64, "base64")],',
        '  ["main:/readme.txt", Buffer.from("hello\\r\\nworld\\r\\n", "utf8")],',
        '  ["work:/readme.txt", Buffer.from("hello\\r\\nworld\\r\\n", "utf8")],',
        '  ["existing-work:/obsolete.txt", Buffer.from("stale\\n", "utf8")],',
        ']);',
        'export default {',
        '  async close() {},',
        '  store: { async create() {} },',
        '  project: { async init() {} },',
        '  sandbox: { async create() {} },',
        '  branch: {',
        '    async fork(_ref, name, from) {',
        '      if (!/^[a-z0-9][a-z0-9-]*$/u.test(name)) { const e = new Error("`" + name + "` is not a valid name"); e.code = "InvalidInput"; throw e; }',
        '      if (knownBranches.has(name)) { const e = new Error("Branch " + name + " already exists"); e.code = "Exists"; throw e; }',
        '      knownBranches.add(name);',
        '      for (const [k, v] of [...branchFiles.entries()]) {',
        '        if (k.startsWith(from + ":")) branchFiles.set(name + ":" + k.slice(from.length + 1), Buffer.from(v));',
        '      }',
        '      return { name, head: "c-" + name, base: from };',
        '    },',
        '    async list() {',
        '      return { items: [{ name: "main", head: "layer-7", isMain: true }, { name: "mf-ro-leak", head: "x" }, { name: "work", head: "c-work" }], has_more: false };',
        '    },',
        '    async diff(_ref, from, to) {',
        '      const a = new Map(); const b = new Map();',
        '      for (const [k, v] of branchFiles.entries()) {',
        '        if (k.startsWith(from + ":")) a.set(k.slice(from.length + 1), v);',
        '        if (k.startsWith(to + ":")) b.set(k.slice(to.length + 1), v);',
        '      }',
        '      const items = [];',
        '      for (const p of new Set([...a.keys(), ...b.keys()])) {',
        '        const av = a.get(p); const bv = b.get(p);',
        '        if (!av && bv) items.push({ path: p, kind: "added" });',
        '        else if (av && !bv) items.push({ path: p, kind: "removed" });',
        '        else if (av && bv && Buffer.compare(av, bv) !== 0) items.push({ path: p, kind: "modified" });',
        '      }',
        '      return { items, has_more: false };',
        '    },',
        '    async merge(_ref, into, src, tgt) {',
        '      if (knownBranches.has(into)) { const e = new Error("Branch " + into + " already exists"); e.code = "Exists"; throw e; }',
        '      const hasStalePyc = [...branchFiles.keys()].some(k => (k.startsWith(src + ":") || k.startsWith(tgt + ":")) && k.endsWith(".pyc"));',
        '      if (hasStalePyc) {',
        '        const e = new Error("merge conflict"); e.code = "Conflict";',
        '        e.detail = { conflicts: [{ path: "src/pkg/__pycache__/fields.cpython-311.pyc", kind: "binary" }] };',
        '        throw e;',
        '      }',
        '      knownBranches.add(into);',
        '      for (const [k, v] of [...branchFiles.entries()]) {',
        '        if (k.startsWith(tgt + ":")) branchFiles.set(into + ":" + k.slice(tgt.length + 1), Buffer.from(v));',
        '      }',
        '      for (const [k, v] of [...branchFiles.entries()]) {',
        '        if (k.startsWith(src + ":")) branchFiles.set(into + ":" + k.slice(src.length + 1), Buffer.from(v));',
        '      }',
        '      return { branch: into, head: "c-m", summary: "ok" };',
        '    },',
        '    async publish(_ref, br, opts) {',
        '      if (opts?.expected_base === "old") { const e = new Error("stale"); e.code = "HeadMoved"; throw e; }',
        '      return { published_layer: { id: "layer-8", source_commit: "c-" + br } };',
        '    },',
        '  },',
        '  workspace: {',
        '    async mount(sbx, branch, opts) {',
        '      const p = join(wsRoot, opts.name); mkdirSync(p, { recursive: true });',
        '      wsBranchMap.set(`${sbx}:${opts.name}`, branch);',
        '      for (const [k, v] of branchFiles.entries()) {',
        '        if (!k.startsWith(branch + ":")) continue;',
        '        const rel = k.slice(branch.length + 1).replace(/^\\/+/, "");',
        '        const fp = join(p, rel); mkdirSync(dirname(fp), { recursive: true }); writeFileSync(fp, v);',
        '      }',
        '      try { symlinkSync("/etc/passwd", join(p, "escape-link")); } catch {}',
        '      return { ws: `${sbx}:${opts.name}`, path: p };',
        '    },',
        '    async unmount() { return {}; },',
        '    async commit(wsKey) {',
        '      const wsName = wsKey.split(":")[1]; const p = join(wsRoot, wsName);',
        '      const branch = wsBranchMap.get(wsKey);',
        '      if (branch) {',
        '        for (const k of [...branchFiles.keys()]) { if (k.startsWith(branch + ":") && k.endsWith(".pyc")) branchFiles.delete(k); }',
        '      }',
        '      if (existsSync(join(p, "bin-out.dat"))) branchFiles.set("work:/bin-out.dat", readFileSync(join(p, "bin-out.dat")));',
        '      return { commit: { id: "c-binw" } };',
        '    },',
        '    exec(wsKey, cmd) {',
        '      const wsName = wsKey.split(":")[1]; const p = join(wsRoot, wsName); mkdirSync(p, { recursive: true });',
        '      return new Promise((resolve) => {',
        '        const child = spawn("/bin/sh", ["-c", cmd], { cwd: p, stdio: ["ignore", "pipe", "pipe"] });',
        '        let stdout = ""; let stderr = "";',
        '        child.stdout.on("data", c => { stdout += c.toString("utf8"); });',
        '        child.stderr.on("data", c => { stderr += c.toString("utf8"); });',
        '        child.on("close", code => resolve({ exit_code: code ?? 0, stdout, stderr }));',
        '      });',
        '    },',
        '  },',
        '  file: {',
        '    async mkdir() {},',
        '    async stat(_ref, branch, fp) {',
        '      const v = branchFiles.get(branch + ":" + fp);',
        '      if (!v) { const e = new Error("missing"); e.code = "NoSuchPath"; throw e; }',
        '      return { type: "file", size: v.byteLength, dev: 1, ino: 11, mtimeNs: "5", ctimeNs: "5" };',
        '    },',
        '    async read(_ref, branch, fp) {',
        '      const v = branchFiles.get(branch + ":" + fp);',
        '      if (!v) { const e = new Error("missing"); e.code = "NoSuchPath"; throw e; }',
        '      if (v.includes(0)) throw new Error("text contains NUL or invalid UTF-8");',
        '      return { text: v.toString("utf8"), size: v.byteLength };',
        '    },',
        '    async write(_ref, branch, fp, content) {',
        '      branchFiles.set(branch + ":" + fp, Buffer.from(content, "utf8"));',
        '      return { commit: { id: "c-txtw" } };',
        '    },',
        '    async rm(_ref, branch, fp) { branchFiles.delete(branch + ":" + fp); return {}; },',
        '  },',
        '};',
      ].join('\n'),
      'utf8',
    )

    let execFallbackCalls = 0
    const bridge = new LayerFsBridge(
      async req => {
        execFallbackCalls += 1
        const stdout = execFileSync('/bin/sh', ['-c', req.command], { input: req.stdin ?? '', encoding: 'utf8' })
        return { exitCode: 0, stdout, stderr: '', timedOut: false, aborted: false }
      },
      {
        sdkPath,
        home: join(dir, 'home'),
        cacheDir: join(dir, 'cache'),
        startSession: async req => {
          const child = spawn('/bin/bash', ['-c', req.command], {
            env: { ...process.env, ...req.env },
            stdio: ['pipe', 'pipe', 'pipe'],
          })
          let alive = true
          child.stdout.setEncoding('utf8')
          child.stderr.setEncoding('utf8')
          child.stdout.on('data', (c: string) => req.onStdout?.(c))
          child.stderr.on('data', (c: string) => req.onStderr?.(c))
          const closed = new Promise<void>(r => { child.on('close', () => { alive = false; r() }) })
          return {
            pid: child.pid ?? 1,
            get alive() { return alive },
            closed,
            writeStdin: async d => { child.stdin.write(d) },
            closeStdin: async () => { child.stdin.end() },
            kill: async () => { alive = false; child.kill('SIGKILL'); await closed },
          }
        },
      },
    )

    try {
      const inst = { id: 'sbx-live', driver: 'e2b' as const, template: 't', createdAt: 1 }
      const boundBridge = bridge.withInstance(inst)

      // ensureInitialized in resident mode skips PREPARE_HOME_COMMAND (0 execFallbackCalls!)
      const init = await boundBridge.ensureInitialized(join(dir, 'seed'))
      expect(init.initialized).toBe(true)
      expect(execFallbackCalls).toBe(0)
      expect(bridge.hasResidentSession).toBe(true)

      // branchList populates mainHead and filters internal mf-ro-* branches
      const listed = await boundBridge.branchList(false)
      expect(listed.mainHead).toBe('layer-7')
      expect(listed.branches.map(b => b.name)).toEqual(['main', 'work'])

      // branchDelete resolves safely even when LayerFS 2.0 SDK exposes neither branch.delete nor branch.rm
      await expect(boundBridge.branchDelete('work')).resolves.toBeUndefined()

      // branchMerge and branchPublish (published & head_moved) populate mainHead, update existing `into` branches (both unmounted & mounted!), and strip `.pyc` cache conflicts
      await boundBridge.branchFork('sub-schema', 'work')
      await boundBridge.fileWrite({ branch: 'sub-schema' }, '/src/schema.py', 'class Schema:\n  pass\n')
      const merged = await boundBridge.branchMerge('work', 'main', { into: 'm-1' })
      expect(merged).toMatchObject({ status: 'merged', mainHead: 'layer-7' })
      const mergedExistingInto = await boundBridge.branchMerge('sub-schema', 'main', { into: 'existing-work' })
      expect(mergedExistingInto).toMatchObject({ status: 'merged', branch: 'existing-work', commitId: 'c-binw', mainHead: 'layer-7' })

      // In-place merge onto currently mounted `into === target === "work"` updates the live mounted directory directly!
      const liveWorkWs = await boundBridge.workspaceMount('work', 'ws-live-work')
      const mergedMountedWork = await boundBridge.branchMerge('sub-schema', 'work', {
        into: 'work',
        intoWorkspaceKey: liveWorkWs.workspaceKey,
      })
      expect(mergedMountedWork).toMatchObject({ status: 'merged', branch: 'work', commitId: 'c-binw', mainHead: 'layer-7' })
      expect(existsSync(join(liveWorkWs.mountPath, 'src', 'schema.py'))).toBe(true)
      await boundBridge.workspaceUnmount(liveWorkWs.workspaceKey)

      // Stale `.pyc` committed directly to a branch is auto-stripped on Conflict during branchMerge!
      await boundBridge.fileWrite({ branch: 'work' }, '/src/pkg/__pycache__/fields.cpython-311.pyc', 'pyc-bytes')
      const mergedCacheHealed = await boundBridge.branchMerge('work', 'main', { into: 'm-clean' })
      expect(mergedCacheHealed).toMatchObject({ status: 'merged', branch: 'm-clean', mainHead: 'layer-7' })

      // workspaceCommit prunes __pycache__, .pytest_cache, .hypothesis, and standalone *.pyc while preserving real sources and node_modules!
      const cacheWs = await boundBridge.workspaceMount('work', 'ws-cache')
      mkdirSync(join(cacheWs.mountPath, 'src', '__pycache__'), { recursive: true })
      mkdirSync(join(cacheWs.mountPath, '.pytest_cache', 'v'), { recursive: true })
      mkdirSync(join(cacheWs.mountPath, '.hypothesis'), { recursive: true })
      mkdirSync(join(cacheWs.mountPath, 'node_modules', 'dep'), { recursive: true })
      writeFileSync(join(cacheWs.mountPath, 'src', 'fields.py'), 'x = 1\n')
      writeFileSync(join(cacheWs.mountPath, 'src', '__pycache__', 'fields.cpython-311.pyc'), 'pyc')
      writeFileSync(join(cacheWs.mountPath, '.pytest_cache', 'v', 'nodeids'), '[]')
      writeFileSync(join(cacheWs.mountPath, '.hypothesis', 'db'), 'h')
      writeFileSync(join(cacheWs.mountPath, 'stale.pyc'), 'pyc')
      writeFileSync(join(cacheWs.mountPath, 'node_modules', 'dep', 'keep.pyc'), 'keep')
      await boundBridge.workspaceCommit(cacheWs.workspaceKey, 'clean commit')
      expect(existsSync(join(cacheWs.mountPath, 'src', '__pycache__'))).toBe(false)
      expect(existsSync(join(cacheWs.mountPath, '.pytest_cache'))).toBe(false)
      expect(existsSync(join(cacheWs.mountPath, '.hypothesis'))).toBe(false)
      expect(existsSync(join(cacheWs.mountPath, 'stale.pyc'))).toBe(false)
      expect(existsSync(join(cacheWs.mountPath, 'src', 'fields.py'))).toBe(true)
      expect(existsSync(join(cacheWs.mountPath, 'node_modules', 'dep', 'keep.pyc'))).toBe(true)
      await boundBridge.workspaceUnmount(cacheWs.workspaceKey)

      const pubOk = await boundBridge.branchPublish('work')
      expect(pubOk).toMatchObject({ status: 'published', layer: 'layer-8', mainHead: 'layer-8' })
      const pubMoved = await boundBridge.branchPublish('work', 'old')
      expect(pubMoved).toMatchObject({ status: 'head_moved', mainHead: 'layer-7' })

      // Binary branch fileRead recovers from "text contains NUL or invalid UTF-8" via ephemeral CoW mount!
      const binRead = await boundBridge.fileRead({ branch: 'main' }, '/logo.png', { encoding: 'base64' })
      expect(Buffer.from(binRead.content, 'base64')).toEqual(binPayload)

      // Binary branch fileWrite writes base64 bytes cleanly via temp mount
      const binWrite = await boundBridge.fileWrite({ branch: 'work' }, '/bin-out.dat', binPayload.toString('base64'), {
        encoding: 'base64',
      })
      expect(binWrite.commitId).toBe('c-binw')

      // fileReadBatch & fileHashBatch on immutable main (including oversized, allowMissing, symlinks, countSubdir, and empty fast-path)
      expect((await boundBridge.fileReadBatch('main', [])).files.size).toBe(0)
      expect((await boundBridge.fileHashBatch('main', [])).hashes.size).toBe(0)

      const batchRead = await boundBridge.fileReadBatch('main', ['logo.png', 'readme.txt', 'missing.txt', 'escape-link'], {
        allowMissing: true,
        maxFileBytes: 10,
      })
      expect(batchRead.files.get('logo.png')?.content).toEqual(new Uint8Array(binPayload))
      expect(batchRead.oversized.get('readme.txt')).toBe(14)
      expect(batchRead.symlinks).toEqual(['escape-link'])

      const batchHash = await boundBridge.fileHashBatch('main', ['logo.png', 'missing.txt', 'escape-link'], { countSubdir: '' })
      expect(batchHash.hashes.get('logo.png')).toHaveLength(64)
      expect(batchHash.hashes.get('missing.txt')).toBeNull()
      expect(batchHash.symlinks).toEqual(['escape-link'])
      expect(batchHash.rootFileCount).toBe(2)

      // Branch-scope atomic operations (fileWriteAtomic, fileEditAtomic, fileDeleteAtomic)
      const bw1 = await boundBridge.fileWriteAtomic({ branch: 'work' }, '/atomic.txt', 'one\r\ntwo\r\ntwo\r\n', {
        expected: { kind: 'createIfAbsent' },
        sandboxEpoch: 'v1',
        mode: 0o644,
        diffBasisMaxBytes: 1024,
      })
      expect(bw1.existed).toBe(false)
      await expect(boundBridge.fileWriteAtomic({ branch: 'work' }, '/atomic.txt', 'dup', {
        expected: { kind: 'createIfAbsent' },
      })).rejects.toThrow(/FS_NOT_OBSERVED/u)

      const stAtomic = (await boundBridge.fileStat({ branch: 'work' }, '/atomic.txt'))!
      const verAtomic = `v1:${String(stAtomic.dev)}:${String(stAtomic.ino)}:${String(stAtomic.size)}:${stAtomic.mtimeNs}:${stAtomic.ctimeNs}`
      const bwReplace = await boundBridge.fileWriteAtomic({ branch: 'work' }, '/atomic.txt', 'one\r\ntwo\r\ntwo\r\n', {
        expected: { kind: 'replaceIfVersion', version: FsVersion(verAtomic) },
        sandboxEpoch: 'v1',
      })
      expect(bwReplace.existed).toBe(true)
      await expect(boundBridge.fileWriteAtomic({ branch: 'work' }, '/atomic.txt', 'stale', {
        expected: { kind: 'replaceIfVersion', version: FsVersion('v1:0:0:0:0:0') },
      })).rejects.toThrow(/FS_STALE_VERSION/u)

      await expect(boundBridge.fileEditAtomic({ branch: 'work' }, '/missing.txt', { oldString: 'a', newString: 'b' }))
        .rejects.toThrow(/ENOENT/u)
      await expect(boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/missing.txt',
        { oldString: 'a', newString: 'b' },
        { expectedVersion: 'v1:0:0:0:0:0' },
      )).rejects.toThrow(/FS_STALE_VERSION/u)
      await expect(boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/atomic.txt',
        { oldString: 'two', newString: 'TWO' },
        { expectedVersion: 'v1:0:0:0:0:0' },
      )).rejects.toThrow(/FS_STALE_VERSION/u)
      await expect(boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/atomic.txt',
        { oldString: '', newString: 'x' },
      )).rejects.toThrow(/FS_EDIT_NOT_FOUND/u)
      await expect(boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/atomic.txt',
        { oldString: 'absent', newString: 'x' },
      )).rejects.toThrow(/FS_EDIT_NOT_FOUND/u)
      await expect(boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/atomic.txt',
        { oldString: 'two', newString: 'TWO', replaceAll: false },
      )).rejects.toThrow(/FS_AMBIGUOUS_EDIT/u)

      const stAtomic2 = (await boundBridge.fileStat({ branch: 'work' }, '/atomic.txt'))!
      const verAtomic2 = `v1:${String(stAtomic2.dev)}:${String(stAtomic2.ino)}:${String(stAtomic2.size)}:${stAtomic2.mtimeNs}:${stAtomic2.ctimeNs}`
      const be1 = await boundBridge.fileEditAtomic(
        { branch: 'work' },
        '/atomic.txt',
        { oldString: 'two', newString: 'TWO', replaceAll: true },
        { sandboxEpoch: 'v1', expectedVersion: verAtomic2 },
      )
      expect(be1.after).toBe('one\nTWO\nTWO\n')
      await expect(boundBridge.fileEditAtomic(
        { branch: 'main' },
        '/logo.png',
        { oldString: 'a', newString: 'b' },
      )).rejects.toThrow(/FS_NOT_TEXT/u)

      await expect(boundBridge.fileDeleteAtomic({ branch: 'work' }, '/missing.txt')).rejects.toThrow(/ENOENT/u)
      await expect(boundBridge.fileDeleteAtomic({ branch: 'work' }, '/missing.txt', { expectedVersion: 'v1:0:0:0:0:0' }))
        .rejects.toThrow(/FS_STALE_VERSION/u)
      await expect(boundBridge.fileDeleteAtomic({ branch: 'work' }, '/atomic.txt', { expectedVersion: 'v1:0:0:0:0:0' }))
        .rejects.toThrow(/FS_STALE_VERSION/u)
      const bd1 = await boundBridge.fileDeleteAtomic({ branch: 'work' }, '/atomic.txt', { sandboxEpoch: 'v1' })
      expect(Buffer.from(bd1.beforeBytes!).toString('utf8')).toBe('one\r\nTWO\r\nTWO\r\n')

      // Workspace-scope atomic operations + resident workspaceExec (stream, stdin, env, cwd, abort, timeout)
      const mounted = await boundBridge.workspaceMount('work', 'ws-test')
      const wsScope = { workspaceKey: mounted.workspaceKey }
      const ww1 = await boundBridge.fileWriteAtomic(wsScope, join(mounted.mountPath, 'f.txt'), 'a\nb\n', {
        expected: { kind: 'createIfAbsent' },
        mode: 0o644,
        diffBasisMaxBytes: 1024,
      })
      expect(ww1.existed).toBe(false)
      const wwStat = ww1.stat!
      const wwVer = `v1:${String(wwStat.dev)}:${String(wwStat.ino)}:${String(wwStat.size)}:${wwStat.mtimeNs}:${wwStat.ctimeNs}`
      const ww2 = await boundBridge.fileWriteAtomic(wsScope, join(mounted.mountPath, 'f.txt'), 'a\nb\n', {
        expected: { kind: 'replaceIfVersion', version: FsVersion(wwVer) },
      })
      const ww2Stat = ww2.stat!
      const wwVer2 = `v1:${String(ww2Stat.dev)}:${String(ww2Stat.ino)}:${String(ww2Stat.size)}:${ww2Stat.mtimeNs}:${ww2Stat.ctimeNs}`
      const we1 = await boundBridge.fileEditAtomic(
        wsScope,
        join(mounted.mountPath, 'f.txt'),
        { oldString: 'b', newString: 'B' },
        { expectedVersion: wwVer2 },
      )
      expect(we1.after).toBe('a\nB\n')
      const wd1 = await boundBridge.fileDeleteAtomic(wsScope, join(mounted.mountPath, 'f.txt'), { diffBasisMaxBytes: 1024 })
      expect(Buffer.from(wd1.beforeBytes!).toString('utf8')).toBe('a\nB\n')

      const errSeen: string[] = []
      const wsExec = await boundBridge.workspaceExec(
        mounted.workspaceKey,
        'cat; printf "%s" "$EXTRA" >&2',
        {
          cwd: mounted.mountPath,
          env: { EXTRA: 'err-tag' },
          stdin: 'hi-res',
          onStderr: c => errSeen.push(c),
        },
      )
      expect(wsExec.stdout).toBe('hi-res')
      expect(errSeen.join('')).toBe('err-tag')

      const execAbort = new AbortController()
      execAbort.abort()
      const abortedExec = await boundBridge.workspaceExec(mounted.workspaceKey, 'sleep 5', { signal: execAbort.signal })
      expect(abortedExec.aborted).toBe(true)

      const timedOutExec = await boundBridge.workspaceExec(mounted.workspaceKey, 'sleep 5', { timeoutMs: 40 })
      expect(timedOutExec.timedOut).toBe(true)

      await boundBridge.workspaceUnmount(mounted.workspaceKey)

      await expect(boundBridge.branchDelete('')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      await expect(boundBridge.branchDelete('main')).rejects.toMatchObject({ code: 'INVALID_INPUT' })
      await boundBridge.branchDelete('work')

      await bridge.closeResidentSession()
      expect(bridge.hasResidentSession).toBe(false)
    } finally {
      await bridge.closeResidentSession()
      rmSync(dir, { recursive: true, force: true })
    }

    // withRpcScope + SANDBOX_UNSUPPORTED seamless fallback to one-shot exec
    const scopedCalls: string[] = []
    const unsupportedErr = Object.assign(new Error('no session'), { code: 'SANDBOX_UNSUPPORTED' })
    const fallbackBridge = new LayerFsBridge(
      async (req, inst) => {
        scopedCalls.push(`${inst?.id ?? 'none'}:${req.command.slice(0, 12)}`)
        if (req.stdin !== undefined) {
          const parsed = JSON.parse(req.stdin) as { action: string }
          if (parsed.action === 'ensureInitialized') {
            return { exitCode: 0, stdout: '__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({ ok: true, result: { initialized: true } }) + '\n', stderr: '', timedOut: false, aborted: false }
          }
          if (parsed.action === 'workspaceExec') {
            return { exitCode: 0, stdout: '__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({ ok: true, result: { exit_code: 0, stdout: 'fb-ok', stderr: '' } }) + '\n', stderr: '', timedOut: false, aborted: false }
          }
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
      },
      {
        withRpcScope: async (_sig, fn) => fn({ id: 'sbx-scoped', driver: 'e2b', template: 't', createdAt: 1 }),
        startSession: async () => { throw unsupportedErr },
      },
    )
    expect((await fallbackBridge.ensureInitialized('/tmp/seed')).initialized).toBe(true)
    expect(scopedCalls.every(c => c.startsWith('sbx-scoped:'))).toBe(true)

    const fallbackExecBridge = new LayerFsBridge(
      async req => {
        if (req.stdin !== undefined) {
          return { exitCode: 0, stdout: '__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({ ok: true, result: { exit_code: 0, stdout: 'ws-fb', stderr: '' } }) + '\n', stderr: '', timedOut: false, aborted: false }
        }
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }
      },
      {
        startSession: async () => { throw unsupportedErr },
      },
    )
    expect((await fallbackExecBridge.workspaceExec('main:ws-1', 'echo hi')).stdout).toBe('ws-fb')

    // Resident transport timeout, abort, and error envelope mapping
    const mockResidentBridge = new LayerFsBridge(
      async () => { throw new Error('unused') },
      {
        startSession: async req => {
          req.onStdout?.('__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({ ready: true }) + '\n')
          return {
            pid: 55,
            alive: true,
            closed: new Promise(() => {}),
            writeStdin: async data => {
              const p = JSON.parse(String(data)) as { id: number, action?: string }
              if (p.action === 'workspaceExec') {
                req.onStdout?.('__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({
                  id: p.id,
                  ok: false,
                  error: { code: 'ExecFailed', message: 'exec boom' },
                }) + '\n')
              }
              // branchList intentionally never responds so timeout/abort fire
            },
            closeStdin: async () => {},
            kill: async () => {},
          }
        },
        workerStartupTimeoutMs: 500,
        workerCloseGraceMs: 20,
      },
    )
    await expect(mockResidentBridge.workspaceExec('main:ws-1', 'bad')).rejects.toThrow('exec boom')
    const listAc = new AbortController()
    const pendingList = mockResidentBridge.branchList(false, listAc.signal)
    setTimeout(() => listAc.abort(), 20)
    await expect(pendingList).rejects.toMatchObject({ code: 'ABORTED' })

    const timeoutBridge = new LayerFsBridge(
      async () => { throw new Error('unused') },
      {
        defaultTimeoutMs: 30,
        startSession: async req => {
          req.onStdout?.('__MAYFLY_LAYERFS_RESULT__:' + JSON.stringify({ ready: true }) + '\n')
          return {
            pid: 56,
            alive: true,
            closed: new Promise(() => {}),
            writeStdin: async () => {},
            closeStdin: async () => {},
            kill: async () => {},
          }
        },
      },
    )
    await expect(timeoutBridge.branchList(false)).rejects.toMatchObject({ code: 'TIMEOUT' })

    const throwSessionBridge = new LayerFsBridge(
      async () => { throw new Error('unused') },
      {
        startSession: async () => { throw new Error('dial error') },
      },
    )
    await expect(throwSessionBridge.branchList(false)).rejects.toMatchObject({ code: 'EXEC_FAILED' })
  })
})
