/**
 * Unit tests for WorkspacePathMapper, SandboxFileSystem (optimistic locking,
 * 16 FsError codes, sandboxPolicy fencing, streamText, patchText via dsh-fs-patch),
 * SandboxSubprocessRuntime (rgPath rewriting, non-consuming output reader,
 * disposal), and transparent Host routing proxies.
 *
 * @module
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { FileSystem, FsError, FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import { parsePatch } from '@deepseek-ai/dsh-fs-patch'
import { SubprocessError, SubprocessExecutableNotFoundError, SubprocessRuntime, type SubprocessTerminalHandle } from '@deepseek-ai/dsh-subprocess'
import { describe, expect, it, vi } from 'vitest'
import type { SandboxAgentBinding, SandboxExecResult } from '../../src/sandbox/contracts.ts'
import {
  DEFAULT_STREAM_CHUNK_BYTES,
  SandboxFileSystem,
  SandboxRoutingFileSystem,
  SandboxRoutingSubprocessRuntime,
  SandboxSubprocessRuntime,
  WorkspacePathMapper,
  mapToFsError,
  rewriteSandboxExecutable,
  type SandboxFileSystemBridge,
  type SandboxSessionRuntime,
  type SandboxSubprocessBridge,
} from '../../src/sandbox/fs-runtime.ts'
import { LayerFsBridgeError, type LayerFsFileStat } from '../../src/sandbox/layerfs-bridge.ts'

interface MemNode {
  type: 'file' | 'directory' | 'symlink'
  bytes: Buffer
  ino: number
  rev: number
}

function createFakeFsBridge(): {
  bridge: SandboxFileSystemBridge
  nodes: Map<string, MemNode>
  failNextDelete: { error: Error | null }
  omitNextWriteStat: { value: boolean }
} {
  let nextIno = 10
  const nodes = new Map<string, MemNode>([
    ['/workspace', { type: 'directory', bytes: Buffer.alloc(0), ino: 1, rev: 1 }],
    ['/tmp', { type: 'directory', bytes: Buffer.alloc(0), ino: 2, rev: 1 }],
  ])
  const failNextDelete: { error: Error | null } = { error: null }
  const omitNextWriteStat = { value: false }

  const toStat = (node: MemNode): LayerFsFileStat => ({
    type: node.type,
    size: node.bytes.byteLength,
    dev: 1,
    ino: node.ino,
    mtimeNs: String(node.rev * 1000),
    ctimeNs: String(node.rev * 1000),
    mode: node.type === 'directory' ? 0o755 : 0o644,
  })

  const ensureParentDirs = (filePath: string): void => {
    let cur = path.posix.dirname(filePath)
    while (cur !== '/' && cur !== '.') {
      if (!nodes.has(cur)) {
        nodes.set(cur, { type: 'directory', bytes: Buffer.alloc(0), ino: nextIno++, rev: 1 })
      }
      cur = path.posix.dirname(cur)
    }
  }

  const bridge: SandboxFileSystemBridge = {
    async fileStat(_scope, filePath) {
      const node = nodes.get(filePath)
      return node === undefined ? undefined : toStat(node)
    },
    async fileRead(_scope, filePath, options = {}) {
      const node = nodes.get(filePath)
      if (node === undefined) throw new LayerFsBridgeError('NOT_FOUND', 'ENOENT')
      if (node.type !== 'file') throw new LayerFsBridgeError('EXEC_FAILED', 'EISDIR')
      if (options.maxBytes !== undefined && node.bytes.byteLength > options.maxBytes) {
        throw new LayerFsBridgeError('EXEC_FAILED', 'FS_TOO_LARGE')
      }
      const start = options.offset ?? 0
      const end = options.length === undefined ? node.bytes.byteLength : start + options.length
      const slice = node.bytes.subarray(start, end)
      const encoding = options.encoding ?? 'utf8'
      return {
        content: slice.toString(encoding),
        encoding,
        size: node.bytes.byteLength,
        stat: toStat(node),
      }
    },
    async fileWrite(_scope, filePath, content, options = {}) {
      ensureParentDirs(filePath)
      const buf = Buffer.from(content, options.encoding ?? 'utf8')
      const existing = nodes.get(filePath)
      const node: MemNode = existing === undefined
        ? { type: 'file', bytes: buf, ino: nextIno++, rev: 1 }
        : { ...existing, type: 'file', bytes: buf, rev: existing.rev + 1 }
      nodes.set(filePath, node)
      if (omitNextWriteStat.value) {
        omitNextWriteStat.value = false
        return { commitId: 'c-fallback' }
      }
      return { stat: toStat(node) }
    },
    async fileEdit() {
      return { replacements: 1 }
    },
    async fileList(_scope, dirPath) {
      const node = nodes.get(dirPath)
      if (node === undefined) throw new LayerFsBridgeError('NOT_FOUND', 'ENOENT')
      if (node.type !== 'directory') throw new LayerFsBridgeError('EXEC_FAILED', 'ENOTDIR')
      const prefix = dirPath === '/' ? '/' : `${dirPath}/`
      const out: Array<{ name: string, type: 'file' | 'directory' | 'other', size?: number, version?: string }> = []
      for (const [k, v] of nodes.entries()) {
        if (!k.startsWith(prefix)) continue
        const rest = k.slice(prefix.length)
        if (rest === '' || rest.includes('/')) continue
        out.push({
          name: rest,
          type: v.type === 'symlink' ? 'other' : v.type,
          ...(v.type === 'file' ? { size: v.bytes.byteLength } : {}),
          version: `v:${String(v.rev)}`,
        })
      }
      return out.sort((a, b) => a.name.localeCompare(b.name))
    },
    async fileDelete(_scope, filePath) {
      if (failNextDelete.error !== null) {
        const err = failNextDelete.error
        failNextDelete.error = null
        throw err
      }
      if (!nodes.has(filePath)) throw new LayerFsBridgeError('NOT_FOUND', 'ENOENT')
      nodes.delete(filePath)
    },
    async fileMove(_scope, fromPath, toPath) {
      const node = nodes.get(fromPath)
      if (node === undefined) throw new LayerFsBridgeError('NOT_FOUND', 'ENOENT')
      nodes.set(toPath, node)
      nodes.delete(fromPath)
    },
  }

  return { bridge, nodes, failNextDelete, omitNextWriteStat }
}

describe('WorkspacePathMapper', () => {
  it('maps paths bidirectionally between hostRoot and sandboxRoot', () => {
    const mapper = new WorkspacePathMapper('/home/user/repo/', '/workspace/')
    expect(mapper.hostRoot).toBe('/home/user/repo')
    expect(mapper.sandboxRoot).toBe('/workspace')

    expect(mapper.isInsideHostRoot('/home/user/repo')).toBe(true)
    expect(mapper.isInsideHostRoot('/home/user/repo/src/a.ts')).toBe(true)
    expect(mapper.isInsideHostRoot('/home/user/repo-other/a.ts')).toBe(false)

    expect(mapper.processPathFromHostPath('/home/user/repo')).toBe('/workspace')
    expect(mapper.processPathFromHostPath('/home/user/repo/src/a.ts')).toBe('/workspace/src/a.ts')
    expect(mapper.processPathFromHostPath('/etc/passwd')).toBeUndefined()

    expect(mapper.toDisplayPath('/workspace')).toBe('/home/user/repo')
    expect(mapper.toDisplayPath('/workspace/src/a.ts')).toBe('/home/user/repo/src/a.ts')
    expect(mapper.toDisplayPath('/tmp/out.log')).toBe('/tmp/out.log')

    expect(mapper.resolveToSandbox('src/a.ts')).toEqual({
      sandboxPath: '/workspace/src/a.ts',
      displayPath: '/home/user/repo/src/a.ts',
    })
    expect(mapper.resolveToSandbox('/home/user/repo/README.md')).toEqual({
      sandboxPath: '/workspace/README.md',
      displayPath: '/home/user/repo/README.md',
    })
    expect(mapper.resolveToSandbox('/tmp/build.log')).toEqual({
      sandboxPath: '/tmp/build.log',
      displayPath: '/tmp/build.log',
    })
    expect(mapper.resolveToSandbox('../outside.txt', '/home/user/repo')).toEqual({
      sandboxPath: '/outside.txt',
      displayPath: '/outside.txt',
    })
    expect(mapper.resolveToSandbox('sub/file.txt', '/tmp')).toEqual({
      sandboxPath: '/tmp/sub/file.txt',
      displayPath: '/tmp/sub/file.txt',
    })

    const rootMapper = new WorkspacePathMapper('/', '/workspace')
    expect(rootMapper.isInsideHostRoot('/anything')).toBe(true)

    mapper.setSandboxRoot('/var/lib/layerfs/sbx/workspaces/1/')
    expect(mapper.sandboxRoot).toBe('/var/lib/layerfs/sbx/workspaces/1')
    expect(mapper.processPathFromHostPath('/home/user/repo/src/a.ts')).toBe('/var/lib/layerfs/sbx/workspaces/1/src/a.ts')
    expect(mapper.toDisplayPath('/var/lib/layerfs/sbx/workspaces/1/src/a.ts')).toBe('/home/user/repo/src/a.ts')
    expect(mapper.resolveToSandbox('src/a.ts')).toEqual({
      sandboxPath: '/var/lib/layerfs/sbx/workspaces/1/src/a.ts',
      displayPath: '/home/user/repo/src/a.ts',
    })
  })
})

describe('mapToFsError', () => {
  it('maps all 16 FsError codes, aborts, bridge errors, errno codes, and generic errors', () => {
    const existing = new FsError('already', 'FS_NOT_FOUND')
    expect(mapToFsError('read', '/a', existing)).toBe(existing)

    const domAbort = new DOMException('stopped', 'AbortError')
    expect(mapToFsError('read', '/a', domAbort).code).toBe('FS_ABORTED')

    const errAbort = new Error('stopped')
    errAbort.name = 'AbortError'
    expect(mapToFsError('read', '/a', errAbort).code).toBe('FS_ABORTED')

    expect(mapToFsError('read', '/a', new LayerFsBridgeError('ABORTED', 'x')).code).toBe('FS_ABORTED')
    expect(mapToFsError('read', '/a', new LayerFsBridgeError('NOT_FOUND', 'x')).code).toBe('FS_NOT_FOUND')
    expect(mapToFsError('read', '/a', new LayerFsBridgeError('UNAUTHORIZED', 'x')).code).toBe('FS_PERMISSION_DENIED')

    const patterns: Array<[string, string]> = [
      ['FS_TOO_LARGE', 'FS_TOO_LARGE'],
      ['FS_NOT_TEXT', 'FS_NOT_TEXT'],
      ['ENOTDIR', 'FS_NOT_DIRECTORY'],
      ['EISDIR', 'FS_NOT_REGULAR_FILE'],
      ['EACCES', 'FS_PERMISSION_DENIED'],
      ['FS_SANDBOX_DENIED', 'FS_SANDBOX_DENIED'],
      ['FS_STALE_VERSION', 'FS_STALE_VERSION'],
      ['FS_NOT_OBSERVED', 'FS_NOT_OBSERVED'],
      ['FS_AMBIGUOUS_EDIT', 'FS_AMBIGUOUS_EDIT'],
      ['FS_EDIT_NOT_FOUND', 'FS_EDIT_NOT_FOUND'],
      ['FS_PATCH_MISMATCH', 'FS_PATCH_MISMATCH'],
      ['FS_SAME_TARGET', 'FS_SAME_TARGET'],
      ['EEXIST', 'FS_ALREADY_EXISTS'],
      ['ENOENT', 'FS_NOT_FOUND'],
      ['something else', 'FS_IO_ERROR'],
    ]
    for (const [msg, expected] of patterns) {
      expect(mapToFsError('op', '/a', new LayerFsBridgeError('EXEC_FAILED', msg)).code).toBe(expected)
    }

    const errnoErr = Object.assign(new Error('nope'), { code: 'EPERM' })
    expect(mapToFsError('write', '/a', errnoErr).code).toBe('FS_PERMISSION_DENIED')
    expect(mapToFsError('write', '/a', 'raw string').code).toBe('FS_IO_ERROR')
  })
})

describe('SandboxFileSystem', () => {
  it('supports resolve, metadata, reads, streaming, listing, optimistic writes, edits, patches, deletes, moves, locks, and sandboxPolicy', async () => {
    const ctx = new Context()
    const { bridge, nodes, failNextDelete, omitNextWriteStat } = createFakeFsBridge()
    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const fs = new SandboxFileSystem(ctx, {
      bridge,
      mapper,
      scope: { workspaceKey: 'main:ws-1' },
      defaultSandboxMode: 'workspace-write',
      diffBasisMaxBytes: 1024,
      streamChunkBytes: 4,
    })

    expect(fs.sandboxMode).toBe('workspace-write')
    const target = await fs.resolve('src/hello.txt')
    expect(target.displayPath).toBe('/host/app/src/hello.txt')
    expect(fs.processPath(target)).toBe('/workspace/src/hello.txt')
    expect(fs.processPathFromHostPath('/host/app/src/hello.txt')).toBe('/workspace/src/hello.txt')
    expect(fs.fileUrl(target)).toBe('file:///workspace/src/hello.txt')

    const dirTarget = await fs.resolve('/host/app/src')
    expect(fs.contains(dirTarget, target)).toBe(true)
    expect(fs.contains(target, dirTarget)).toBe(false)

    // Write with createIfAbsent
    const w1 = await fs.writeText(target, 'line1\r\nline2\r\nline3\r\n', { kind: 'createIfAbsent' })
    expect(w1.operation).toBe('create')
    expect(w1.before).toBeNull()
    expect(w1.after).toBe('line1\nline2\nline3\n')

    // createIfAbsent fails when present -> FS_NOT_OBSERVED
    await expect(fs.writeText(target, 'dup', { kind: 'createIfAbsent' })).rejects.toMatchObject({ code: 'FS_NOT_OBSERVED' })

    // stat & lstat
    const st = await fs.stat(target)
    expect(st?.version).toBe(w1.version)
    expect(st?.type).toBe('file')
    nodes.set('/workspace/link', { type: 'symlink', bytes: Buffer.alloc(0), ino: 99, rev: 1 })
    expect((await fs.lstat('link'))?.type).toBe('symlink')
    expect(await fs.lstat('missing')).toBeUndefined()

    // readBytes & readByteRange
    const rawBytes = await fs.readBytes(target, undefined, 100)
    expect(rawBytes.byteLength).toBeGreaterThan(0)
    await expect(fs.readBytes(target, undefined, 2)).rejects.toMatchObject({ code: 'FS_TOO_LARGE' })
    expect((await fs.readByteRange(target, { offset: 0, length: 5 })).toString()).toBe('108,105,110,101,49')
    expect((await fs.readByteRange(target, { offset: 0, length: 0 })).byteLength).toBe(0)
    await expect(fs.readByteRange(target, { offset: -1, length: 5 })).rejects.toMatchObject({ code: 'FS_IO_ERROR' })

    // streamText multi-chunk UTF-8
    const utf8Target = await fs.resolve('utf8.txt')
    await fs.writeText(utf8Target, '你好世界🎉ok')
    const chunks: string[] = []
    for await (const chunk of await fs.streamText(utf8Target)) {
      chunks.push(chunk)
    }
    expect(chunks.join('')).toBe('你好世界🎉ok')

    // Binary / invalid UTF-8 detection in readText and streamText
    const binTarget = await fs.resolve('bin.dat')
    nodes.set('/workspace/bin.dat', { type: 'file', bytes: Buffer.from([0x61, 0x00, 0x62]), ino: 55, rev: 1 })
    await expect(fs.readText(binTarget)).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
    const badStream = await fs.streamText(binTarget)
    await expect((async () => { for await (const _ of badStream) { /* consume */ } })()).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })

    const invalidUtf8 = await fs.resolve('bad-utf8.dat')
    nodes.set('/workspace/bad-utf8.dat', { type: 'file', bytes: Buffer.from([0xff, 0xfe]), ino: 56, rev: 1 })
    await expect(fs.readText(invalidUtf8)).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })
    const invalidStream = await fs.streamText(invalidUtf8)
    await expect((async () => { for await (const _ of invalidStream) { /* consume */ } })()).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })

    // listDir
    const listed = await fs.listDir(dirTarget)
    expect(listed.map(e => e.name)).toEqual(['hello.txt'])
    await expect(fs.listDir(target)).rejects.toMatchObject({ code: 'FS_NOT_DIRECTORY' })
    await expect(fs.listDir(await fs.resolve('no-such-dir'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })

    // editText: preserves CRLF, catches ambiguous/not-found/stale
    const edited = await fs.editText(target, { oldString: 'line2', newString: 'LINE2', replaceAll: false }, { version: w1.version })
    expect(edited.after).toBe('line1\nLINE2\nline3\n')
    expect(await fs.readText(target)).toBe('line1\r\nLINE2\r\nline3\r\n')

    await expect(fs.editText(target, { oldString: 'LINE2', newString: 'x', replaceAll: false }, { version: w1.version })).rejects.toMatchObject({
      code: 'FS_STALE_VERSION',
    })
    await expect(fs.editText(target, { oldString: 'missing', newString: 'x', replaceAll: false })).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
    })
    await expect(fs.editText(target, { oldString: '', newString: 'x', replaceAll: false })).rejects.toMatchObject({
      code: 'FS_EDIT_NOT_FOUND',
    })
    await expect(fs.editText(target, { oldString: 'line', newString: 'L', replaceAll: false })).rejects.toMatchObject({
      code: 'FS_AMBIGUOUS_EDIT',
    })
    const editedAll = await fs.editText(target, { oldString: 'line', newString: 'L', replaceAll: true })
    expect(editedAll.after).toBe('L1\nLINE2\nL3\n')

    // patchText reusing @deepseek-ai/dsh-fs-patch
    const parsedOps = parsePatch([
      '*** Begin Patch',
      '*** Update File: src/hello.txt',
      '@@',
      ' L1',
      '-LINE2',
      '+PATCHED2',
      ' L3',
      '*** End Patch',
    ].join('\n'))
    const updateOp = parsedOps[0]
    expect(updateOp?.kind).toBe('update')
    const patched = await fs.patchText(target, updateOp?.kind === 'update' ? updateOp.hunks : [], { version: editedAll.version })
    expect(patched.after).toBe('L1\nPATCHED2\nL3\n')
    expect(await fs.readText(target)).toBe('L1\r\nPATCHED2\r\nL3\r\n')

    // patch mismatch
    await expect(fs.patchText(target, updateOp?.kind === 'update' ? updateOp.hunks : [])).rejects.toMatchObject({
      code: 'FS_PATCH_MISMATCH',
    })

    // sandboxPolicy fencing
    const outsideTarget = await fs.resolve('/etc/hosts')
    await expect(fs.writeText(outsideTarget, 'x', undefined, undefined, {
      mode: 'workspace-write',
      workspaceRoot: '/host/app',
    })).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.writeText(target, 'x', undefined, undefined, {
      mode: 'read-only',
      workspaceRoot: '/host/app',
    })).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    await expect(fs.writeText(outsideTarget, 'ok', undefined, undefined, {
      mode: 'workspace-write',
      workspaceRoot: '/host/app',
      additionalWritableRoots: ['/etc'],
    })).resolves.toMatchObject({ operation: 'create' })
    await expect(fs.writeText(outsideTarget, 'ok2', undefined, undefined, {
      mode: 'danger-full-access',
      workspaceRoot: '/host/app',
    })).resolves.toMatchObject({ operation: 'update' })

    // Fallback version when write omits stat + replaceIfVersion
    omitNextWriteStat.value = true
    const wFallback = await fs.writeText(target, 'updated', { kind: 'replaceIfVersion', version: patched.version })
    expect(wFallback.operation).toBe('update')
    await expect(fs.writeText(dirTarget, 'x')).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })

    // moveFile: same target, patched move, partial source delete failure
    const destTarget = await fs.resolve('src/moved.txt')
    await expect(fs.moveFile(target, target, {})).rejects.toMatchObject({ code: 'FS_SAME_TARGET' })
    const moveRes = await fs.moveFile(target, destTarget, { expectedSource: { version: wFallback.version } })
    expect(moveRes.sourceDeleted).toBe(true)
    expect(await fs.stat(target)).toBeUndefined()

    const dest2 = await fs.resolve('src/moved2.txt')
    failNextDelete.error = new LayerFsBridgeError('UNAUTHORIZED', 'cannot unlink')
    const partialMove = await fs.moveFile(destTarget, dest2, {})
    expect(partialMove.sourceDeleted).toBe(false)
    if (!partialMove.sourceDeleted) {
      expect(partialMove.sourceFailure.code).toBe('FS_PERMISSION_DENIED')
    }

    // deleteFile: stale, missing, dir, and success
    await expect(fs.deleteFile(dirTarget)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    await expect(fs.deleteFile(await fs.resolve('absent.txt'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(fs.deleteFile(await fs.resolve('absent.txt'), { version: FsVersion('v0') })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(fs.deleteFile(dest2, { version: FsVersion('wrong-version') })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    const delRes = await fs.deleteFile(dest2)
    expect(delRes.before).toBe('updated')

    // editText missing/dir guards + moveFile with hunks (pass & mismatch) + oversized basis
    await expect(fs.editText(await fs.resolve('nope-edit.txt'), { oldString: 'a', newString: 'b', replaceAll: false })).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(fs.editText(await fs.resolve('nope-edit.txt'), { oldString: 'a', newString: 'b', replaceAll: false }, { version: FsVersion('v0') })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(fs.editText(dirTarget, { oldString: 'a', newString: 'b', replaceAll: false })).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })

    const bigTarget = await fs.resolve('big.txt')
    await fs.writeText(bigTarget, 'x'.repeat(1200))
    const bigOverwrite = await fs.writeText(bigTarget, 'y'.repeat(1200))
    expect(bigOverwrite.before).toBeNull()
    const bigOverwriteSmall = await fs.writeText(bigTarget, 'small')
    expect(bigOverwriteSmall.before).toBeNull()

    const moveSrc = await fs.resolve('src/patch-move.txt')
    const moveDst = await fs.resolve('src/patch-moved.txt')
    await fs.writeText(moveSrc, 'a\nb\nc\n')
    const movePatch = parsePatch([
      '*** Begin Patch',
      '*** Update File: src/patch-move.txt',
      '@@',
      ' a',
      '-b',
      '+B',
      ' c',
      '*** End Patch',
    ].join('\n'))
    const moveHunks = movePatch[0]?.kind === 'update' ? movePatch[0].hunks : []
    const patchedMove = await fs.moveFile(moveSrc, moveDst, { hunks: moveHunks })
    expect(patchedMove.sourceDeleted).toBe(true)
    expect(patchedMove.destination.after).toBe('a\nB\nc\n')
    await expect(fs.moveFile(moveDst, moveSrc, { hunks: moveHunks })).rejects.toMatchObject({ code: 'FS_PATCH_MISMATCH' })

    // Trailing incomplete UTF-8 sequence in streamText -> FS_NOT_TEXT
    const truncatedUtf8 = await fs.resolve('trunc-utf8.dat')
    nodes.set('/workspace/trunc-utf8.dat', { type: 'file', bytes: Buffer.from([0x61, 0xe2, 0x82]), ino: 57, rev: 1 })
    const truncStream = await fs.streamText(truncatedUtf8)
    await expect((async () => { for await (const _ of truncStream) { /* consume */ } })()).rejects.toMatchObject({ code: 'FS_NOT_TEXT' })

    // Overwriting a binary file yields before: null in readBoundedBasis
    const binOverwrite = await fs.writeText(binTarget, 'now-text')
    expect(binOverwrite.before).toBeNull()

    // Abort handling
    const ac = new AbortController()
    ac.abort(new Error('cancel'))
    await expect(fs.resolve('a.txt', { signal: ac.signal })).rejects.toMatchObject({ code: 'FS_ABORTED' })
    await expect(fs.readText(dirTarget)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
    await expect(fs.readText(await fs.resolve('nope.txt'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(fs.streamText(await fs.resolve('nope.txt'))).rejects.toMatchObject({ code: 'FS_NOT_FOUND' })
    await expect(fs.streamText(dirTarget)).rejects.toMatchObject({ code: 'FS_NOT_REGULAR_FILE' })
  })

  it('maps underlying bridge failures across stat, lstat, read, list, write, and delete', async () => {
    const ctx = new Context()
    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const failErr = new LayerFsBridgeError('EXEC_FAILED', 'EIO disk fault')
    const statOnceFile = { type: 'file' as const, size: 4, dev: 1, ino: 1, mtimeNs: '1', ctimeNs: '1' }
    const statOnceDir = { type: 'directory' as const, size: 0, dev: 1, ino: 2, mtimeNs: '1', ctimeNs: '1' }
    let statResult: LayerFsFileStat | undefined | 'throw' = 'throw'

    const failingBridge: SandboxFileSystemBridge = {
      async fileStat() {
        if (statResult === 'throw') throw failErr
        return statResult
      },
      async fileRead() { throw failErr },
      async fileWrite() { throw failErr },
      async fileEdit() { throw failErr },
      async fileList() { throw failErr },
      async fileDelete() { throw failErr },
      async fileMove() { throw failErr },
    }
    const fs = new SandboxFileSystem(ctx, { bridge: failingBridge, mapper, scope: { branch: 'main' } })
    const t = await fs.resolve('a.txt')
    await expect(fs.stat(t)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.lstat('a.txt')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.readBytes(t, undefined, 10)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.readByteRange(t, { offset: 0, length: 4 })).rejects.toMatchObject({ code: 'FS_IO_ERROR' })

    statResult = statOnceFile
    await expect(fs.readText(t)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.deleteFile(t)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })
    await expect(fs.writeText(t, 'hi')).rejects.toMatchObject({ code: 'FS_IO_ERROR' })

    statResult = statOnceDir
    await expect(fs.listDir(t)).rejects.toMatchObject({ code: 'FS_IO_ERROR' })

    // commitWrite fallback when write omits stat and follow-up stat returns undefined
    const noStatFs = new SandboxFileSystem(new Context(), {
      bridge: {
        ...failingBridge,
        async fileStat() { return undefined },
        async fileWrite() { return { commitId: 'c-123' } },
      },
      mapper,
      scope: { branch: 'main' },
    })
    const w = await noStatFs.writeText(t, 'hello')
    expect(String(w.version)).toContain('c-123')
  })

  it('serializes concurrent mutations on the same targetKey via per-target locks', async () => {
    const ctx = new Context()
    const { bridge } = createFakeFsBridge()
    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const fs = new SandboxFileSystem(ctx, { bridge, mapper, scope: { workspaceKey: 'main:ws-1' } })
    const target = await fs.resolve('counter.txt')
    await fs.writeText(target, '0')

    await Promise.all([
      fs.writeText(target, '1'),
      fs.writeText(target, '2'),
    ])
    expect(['1', '2']).toContain(await fs.readText(target))
  })

  it('awaits ensureSandboxRoot in resolve and lstat before mapping paths, and maps wake failures', async () => {
    const ctx = new Context()
    const { bridge, nodes } = createFakeFsBridge()
    const realRoot = '/var/lib/layerfs/sbx/workspaces/1'
    nodes.set(realRoot, { type: 'directory', bytes: Buffer.alloc(0), ino: 200, rev: 1 })
    nodes.set(`${realRoot}/cold.txt`, { type: 'file', bytes: Buffer.from('cold-data'), ino: 201, rev: 1 })

    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const seenSignals: Array<AbortSignal | undefined> = []
    let failEnsure: Error | null = null
    const fs = new SandboxFileSystem(ctx, {
      bridge,
      mapper,
      scope: { workspaceKey: 'main:ws-1' },
      ensureSandboxRoot: async sig => {
        seenSignals.push(sig)
        if (failEnsure !== null) throw failEnsure
        mapper.setSandboxRoot(realRoot)
      },
    })

    const sig1 = new AbortController().signal
    const coldTarget = await fs.resolve('cold.txt', { signal: sig1 })
    expect(String(coldTarget.targetKey)).toBe(`${realRoot}/cold.txt`)
    expect(coldTarget.displayPath).toBe('/host/app/cold.txt')
    expect(await fs.readText(coldTarget)).toBe('cold-data')

    // Reset mapper to /workspace to verify lstat also awaits ensureSandboxRoot first
    mapper.setSandboxRoot('/workspace')
    const sig2 = new AbortController().signal
    const lstatInfo = await fs.lstat('cold.txt', undefined, sig2)
    expect(lstatInfo?.type).toBe('file')
    expect(seenSignals).toEqual([sig1, sig2])

    failEnsure = new LayerFsBridgeError('UNAUTHORIZED', 'wake denied')
    await expect(fs.resolve('cold.txt')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
    await expect(fs.lstat('cold.txt')).rejects.toMatchObject({ code: 'FS_PERMISSION_DENIED' })
  })
})

describe('SandboxSubprocessRuntime', () => {
  it('rewrites host @vscode/ripgrep paths (including platform suffixes) to sandbox rg', () => {
    expect(rewriteSandboxExecutable('/Users/dev/app/node_modules/@vscode/ripgrep/bin/rg')).toBe('rg')
    expect(rewriteSandboxExecutable('/home/debian/.local/share/dsh/node_modules/@vscode/ripgrep-linux-x64/bin/rg')).toBe('rg')
    expect(rewriteSandboxExecutable('@vscode/ripgrep-darwin-arm64/bin/rg')).toBe('rg')
    expect(rewriteSandboxExecutable('C:\\app\\node_modules\\@vscode\\ripgrep-win32-x64\\bin\\rg.exe', '/usr/bin/rg')).toBe('/usr/bin/rg')
    expect(rewriteSandboxExecutable('/usr/bin/git')).toBe('/usr/bin/git')
  })

  it('resolves executables, exposes terminalEnvironment, spawns with collect/pipe/abort/dispose, and rejects PTY', async () => {
    const ctx = new Context()
    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const execCalls: Array<{ ws: string, cmd: string | readonly string[], cwd?: string, env?: Readonly<Record<string, string>>, stdin?: string }> = []
    let releaseLong!: () => void
    const longRunning = new Promise<void>(resolve => { releaseLong = resolve })

    const bridge: SandboxSubprocessBridge = {
      async workspaceExec(ws, cmd, opts = {}): Promise<SandboxExecResult> {
        execCalls.push({
          ws,
          cmd,
          ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
          ...(opts.env === undefined ? {} : { env: opts.env }),
          ...(opts.stdin === undefined ? {} : { stdin: opts.stdin }),
        })
        if (Array.isArray(cmd) && cmd[0] === 'sh' && cmd[4] === 'rg') {
          return { exitCode: 0, stdout: '/usr/bin/rg\n', stderr: '', timedOut: false, aborted: false }
        }
        if (Array.isArray(cmd) && cmd[0] === 'sh' && cmd[4] === 'missing-bin') {
          return { exitCode: 1, stdout: '', stderr: '', timedOut: false, aborted: false }
        }
        if (Array.isArray(cmd) && cmd[0] === 'rg') {
          opts.onStdout?.('abcdef')
          opts.onStdout?.('ghijkl')
          opts.onStderr?.('warn')
          return { exitCode: 0, stdout: 'abcdefghijkl', stderr: 'warn', timedOut: false, aborted: false }
        }
        if (Array.isArray(cmd) && cmd[0] === 'echo-stdin') {
          return { exitCode: 0, stdout: `got:${opts.stdin ?? ''}`, stderr: '', timedOut: false, aborted: false }
        }
        if (Array.isArray(cmd) && cmd[0] === 'sleep') {
          await new Promise<void>(resolve => {
            if (opts.signal?.aborted) { resolve(); return }
            opts.signal?.addEventListener('abort', () => resolve(), { once: true })
            void longRunning.then(resolve)
          })
          return { exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: Boolean(opts.signal?.aborted) }
        }
        if (Array.isArray(cmd) && cmd[0] === 'explode') {
          throw new Error('transport down')
        }
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false, aborted: false }
      },
    }

    const runtime = new SandboxSubprocessRuntime(ctx, {
      bridge,
      mapper,
      workspaceKey: 'main:ws-1',
    })

    // resolveExecutable
    expect(await runtime.resolveExecutable('/host/node_modules/@vscode/ripgrep/bin/rg', { PATH: '/usr/bin' }, new AbortController().signal)).toBe('/usr/bin/rg')
    await expect(runtime.resolveExecutable('missing-bin')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
    await expect(runtime.resolveExecutable('./relative/bin')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)
    await expect(runtime.resolveExecutable('  ')).rejects.toBeInstanceOf(SubprocessExecutableNotFoundError)

    // waitForExit resolves true when a live process exits while a non-aborted signal is passed
    const hQuick = runtime.spawn({
      argv: ['echo-stdin'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: { maxBytes: 32 }, stderr: { maxBytes: 32 } },
      graceMs: 1000,
    })
    expect(await hQuick.waitForExit(new AbortController().signal)).toBe(true)
    expect(hQuick.collected.stdout!.readFrom(0).text).toBe('got:')

    // terminalEnvironment
    expect(await runtime.terminalEnvironment()).toEqual({ platform: 'posix', defaultShell: '/bin/bash' })

    // Validation errors
    expect(() => runtime.spawn({
      argv: [],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
    })).toThrow(SubprocessError)
    expect(() => runtime.spawn({
      argv: ['echo'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 0,
    })).toThrow(SubprocessError)
    const preAborted = new AbortController()
    preAborted.abort()
    expect(() => runtime.spawn({
      argv: ['echo'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
      signal: preAborted.signal,
    })).toThrow(SubprocessError)

    // Collect mode with non-consuming offset reader + rg rewrite + host-path arg rewrite + env scrub (secrets + Host DSH_*)
    const h1 = runtime.spawn({
      argv: ['/opt/@vscode/ripgrep-linux-x64/bin/rg', 'pattern', '/host/app/src'],
      cwd: '/host/app/src',
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8 }, stderr: { maxBytes: 0 } },
      graceMs: 1000,
      env: {
        SAFE_VAR: '1',
        DSH_LOG_LEVEL: 'info',
        DEEPSEEK_API_KEY: 'secret-must-strip',
        DSH_HOME: '/home/debian/.dsh',
        DSH_INSTALL_DIR: '/home/debian/.local/share/dsh',
        DSH_NODE_EXECUTABLE: '/home/debian/.nvm/node',
        DSH_PROFILE_DIR: '/home/debian/.dsh/profiles/mayfly-dev',
        DSH_BIN: '/home/debian/.local/bin/dsh',
        REMOVED: undefined,
      },
    })
    expect(await h1.done).toEqual({ exitCode: 0, signal: null })
    expect(await h1.waitForExit()).toBe(true)

    const reader1 = h1.collected.stdout!
    const fullRead = reader1.readFrom(0)
    expect(fullRead).toEqual({ text: 'efghijkl', nextOffset: 12, lossy: true })
    expect(reader1.readFrom(8)).toEqual({ text: 'ijkl', nextOffset: 12, lossy: false })
    expect(reader1.readFrom(12)).toEqual({ text: '', nextOffset: 12, lossy: false })
    expect(h1.collected.stderr!.readFrom(0)).toEqual({ text: '', nextOffset: 4, lossy: true })

    const rgCall = execCalls.find(c => Array.isArray(c.cmd) && c.cmd[0] === 'rg')
    expect(rgCall?.cmd).toEqual(['rg', 'pattern', '/workspace/src'])
    expect(rgCall?.cwd).toBe('/workspace/src')
    expect(rgCall?.env).toEqual({ SAFE_VAR: '1', DSH_LOG_LEVEL: 'info' })

    // Pipe mode stdin/stdout
    const hPipe = runtime.spawn({
      argv: ['echo-stdin'],
      cwd: '/host/app',
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      graceMs: 1000,
    })
    hPipe.stdin!.end('hello-pipe')
    const outChunks: string[] = []
    hPipe.stdout!.on('data', d => outChunks.push(String(d)))
    expect(await hPipe.done).toEqual({ exitCode: 0, signal: null })
    expect(outChunks.join('')).toBe('got:hello-pipe')

    // { data } stdin mode
    const hBatch = runtime.spawn({
      argv: ['echo-stdin'],
      cwd: '/host/app',
      stdio: { stdin: { data: 'batch-in' }, stdout: { maxBytes: 64 }, stderr: 'ignore' as never },
      graceMs: 1000,
    })
    await hBatch.done
    expect(hBatch.collected.stdout!.readFrom(0).text).toBe('got:batch-in')

    // terminate + waitForExit abort signal
    const hSleep = runtime.spawn({
      argv: ['sleep', '10'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
    })
    const waitAc = new AbortController()
    const waitPromise = hSleep.waitForExit(waitAc.signal)
    waitAc.abort()
    expect(await waitPromise).toBe(false)
    expect(await hSleep.waitForExit(waitAc.signal)).toBe(false)
    hSleep.terminate()
    hSleep.terminate() // idempotent
    expect(await hSleep.done).toEqual({ exitCode: null, signal: 'SIGTERM' })
    expect(await hSleep.waitForExit(new AbortController().signal)).toBe(true)

    // External signal cancellation
    const extAc = new AbortController()
    const hExt = runtime.spawn({
      argv: ['sleep', '10'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
      signal: extAc.signal,
    })
    extAc.abort(new Error('user stop'))
    expect(await hExt.done).toEqual({ exitCode: null, signal: 'SIGTERM' })

    // Provider error rejection
    const hErr = runtime.spawn({
      argv: ['explode'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
    })
    await expect(hErr.done).rejects.toMatchObject({ code: 'SUBPROCESS_SPAWN_FAILED' })

    // spawnTerminal rejects with SUBPROCESS_PTY_UNAVAILABLE
    await expect(runtime.spawnTerminal({
      argv: ['/bin/bash'],
      cwd: '/workspace',
      rows: 24,
      cols: 80,
      terminalType: 'xterm-256color',
      graceMs: 1000,
    })).rejects.toMatchObject({ code: 'SUBPROCESS_PTY_UNAVAILABLE' })

    // Dispose terminates surviving active handles
    const hSurviving = runtime.spawn({
      argv: ['sleep', '10'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
    })
    await ctx.fiber.dispose()
    expect(await hSurviving.done).toEqual({ exitCode: null, signal: 'SIGTERM' })
    releaseLong()
  })

  it('awaits ensureSandboxRoot inside spawn before computing sandboxCwd and rewrittenArgv', async () => {
    const ctx = new Context()
    const mapper = new WorkspacePathMapper('/host/app', '/workspace')
    const captured: Array<{ cmd: string | readonly string[], cwd?: string, env?: Readonly<Record<string, string>> }> = []
    const bridge: SandboxSubprocessBridge = {
      async workspaceExec(_ws, cmd, opts = {}) {
        captured.push({
          cmd,
          ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
          ...(opts.env === undefined ? {} : { env: opts.env }),
        })
        return { exitCode: 0, stdout: 'ready', stderr: '', timedOut: false, aborted: false }
      },
    }

    let failWake: Error | null = null
    const runtime = new SandboxSubprocessRuntime(ctx, {
      bridge,
      mapper,
      workspaceKey: 'main:ws-1',
      ensureSandboxRoot: async () => {
        if (failWake !== null) throw failWake
        mapper.setSandboxRoot('/var/lib/layerfs/sbx/workspaces/1')
      },
    })

    const hCold = runtime.spawn({
      argv: ['/home/debian/node_modules/@vscode/ripgrep-linux-x64/bin/rg', 'todo', '/host/app/packages/host', '--hidden'],
      cwd: '/host/app/packages/host',
      stdio: { stdin: 'ignore', stdout: { maxBytes: 64 }, stderr: { maxBytes: 64 } },
      graceMs: 1000,
      env: { DSH_HOME: '/home/debian/.dsh' },
    })
    expect(await hCold.done).toEqual({ exitCode: 0, signal: null })
    expect(captured[0]).toEqual({
      cmd: ['rg', 'todo', '/var/lib/layerfs/sbx/workspaces/1/packages/host', '--hidden'],
      cwd: '/var/lib/layerfs/sbx/workspaces/1/packages/host',
    })

    failWake = new Error('wake boom')
    const hFail = runtime.spawn({
      argv: ['git', 'status'],
      cwd: '/host/app',
      stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' },
      graceMs: 1000,
    })
    await expect(hFail.done).rejects.toMatchObject({ code: 'SUBPROCESS_SPAWN_FAILED' })
    await ctx.fiber.dispose()
  })
})

describe('SandboxRoutingFileSystem & SandboxRoutingSubprocessRuntime', () => {
  it('passes through locally when unbound and routes to cloud sandbox when bound', async () => {
    const localCtx = new Context()
    const remoteCtx = new Context()
    const routingCtx = new Context()

    const makeMockFs = (label: string, ctx: Context): FileSystem => {
      class MockFs extends FileSystem {
        override get sandboxMode() { return label === 'local' ? undefined : 'workspace-write' as const }
        override async watch() { return async () => undefined }
        override async resolve(p: string) { return { targetKey: FsTargetKey(`${label}:${p}`), displayPath: `${label}:${p}` } }
        override processPath(t: { targetKey: FsTargetKey }) { return String(t.targetKey) }
        override processPathFromHostPath(p: string) { return `${label}:${p}` }
        override fileUrl(t: { targetKey: FsTargetKey }) { return `file:///${String(t.targetKey)}` }
        override contains() { return label === 'remote' }
        override async stat() { return { version: FsVersion(`${label}:1`), type: 'file' as const, size: 1 } }
        override async lstat() { return { version: FsVersion(`${label}:1`), type: 'file' as const, size: 1 } }
        override async readText() { return label }
        override async streamText() {
          async function* gen() { yield label }
          return gen()
        }
        override async readBytes() { return new Uint8Array([label === 'local' ? 1 : 2]) }
        override async readByteRange() { return new Uint8Array([label === 'local' ? 3 : 4]) }
        override async listDir() { return [] }
        override async writeText() { return { operation: 'create' as const, version: FsVersion(`${label}:2`), before: null, after: label } }
        override async editText() { return { version: FsVersion(`${label}:3`), before: '', after: label } }
        override async patchText() { return { version: FsVersion(`${label}:4`), before: '', after: label } }
        override async deleteFile() { return { before: label } }
        override async moveFile() {
          return {
            sourceBefore: label,
            destination: { operation: 'create' as const, version: FsVersion(`${label}:5`), before: null, after: label },
            sourceDeleted: true as const,
          }
        }
      }
      return new MockFs(ctx)
    }

    const makeMockSub = (label: string, ctx: Context): SubprocessRuntime => {
      class MockSub extends SubprocessRuntime {
        override async resolveExecutable(cmd: string) { return `${label}/${cmd}` }
        override async terminalEnvironment() { return { platform: 'posix' as const, defaultShell: `/${label}/sh` } }
        override spawn() {
          return {
            stdin: undefined,
            stdout: undefined,
            stderr: undefined,
            control: undefined,
            collected: {},
            done: Promise.resolve({ exitCode: label === 'local' ? 0 : 7, signal: null }),
            terminate: vi.fn(),
            waitForExit: async () => true,
          }
        }
        override async spawnTerminal(): Promise<SubprocessTerminalHandle> {
          throw new SubprocessError(label, 'SUBPROCESS_PTY_UNAVAILABLE')
        }
      }
      return new MockSub(ctx)
    }

    const localFs = makeMockFs('local', localCtx)
    const remoteFs = makeMockFs('remote', remoteCtx)
    const localSub = makeMockSub('local', localCtx)
    const remoteSub = makeMockSub('remote', remoteCtx)

    let activeRuntime: SandboxSessionRuntime | undefined
    const routingFs = new SandboxRoutingFileSystem(routingCtx, localFs, () => activeRuntime)
    const routingSub = new SandboxRoutingSubprocessRuntime(routingCtx, localSub, () => activeRuntime)

    const probeTarget = { targetKey: FsTargetKey('k'), displayPath: 'd' }
    const ac = new AbortController()

    // Unbound -> local passthrough
    expect(routingFs.sandboxMode).toBeUndefined()
    expect(await routingFs.readText(probeTarget)).toBe('local')
    expect((await routingFs.resolve('a')).displayPath).toBe('local:a')
    expect(routingFs.processPath(probeTarget)).toBe('k')
    expect(routingFs.processPathFromHostPath('/a')).toBe('local:/a')
    expect(routingFs.fileUrl(probeTarget)).toBe('file:///k')
    expect(routingFs.contains(probeTarget, probeTarget)).toBe(false)
    expect((await routingFs.stat(probeTarget))?.version).toBe('local:1')
    expect((await routingFs.lstat('a'))?.version).toBe('local:1')
    expect(await routingFs.readBytes(probeTarget, undefined, 10)).toEqual(new Uint8Array([1]))
    expect(await routingFs.readByteRange(probeTarget, { offset: 0, length: 1 })).toEqual(new Uint8Array([3]))
    expect(await routingFs.listDir(probeTarget)).toEqual([])
    expect((await routingFs.writeText(probeTarget, 'x')).after).toBe('local')
    expect((await routingFs.editText(probeTarget, { oldString: 'a', newString: 'b', replaceAll: false })).after).toBe('local')
    expect((await routingFs.patchText(probeTarget, [])).after).toBe('local')
    expect((await routingFs.deleteFile(probeTarget)).before).toBe('local')
    expect((await routingFs.moveFile(probeTarget, probeTarget, {})).sourceBefore).toBe('local')
    const stopLocalWatch = await routingFs.watch(probeTarget, () => undefined, ac.signal)
    await stopLocalWatch()
    for await (const chunk of await routingFs.streamText(probeTarget)) expect(chunk).toBe('local')

    expect(await routingSub.resolveExecutable('git')).toBe('local/git')
    expect((await routingSub.terminalEnvironment()).defaultShell).toBe('/local/sh')
    expect((await routingSub.spawn({ argv: ['x'], cwd: '/', stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 100 }).done).exitCode).toBe(0)
    await expect(routingSub.spawnTerminal({ argv: ['x'], cwd: '/', rows: 24, cols: 80, terminalType: 'xterm', graceMs: 100 })).rejects.toThrow('local')

    // Bound -> remote routing
    activeRuntime = {
      binding: {} as SandboxAgentBinding,
      fileSystem: remoteFs,
      subprocess: remoteSub,
    }
    expect(routingFs.sandboxMode).toBe('workspace-write')
    expect(await routingFs.readText(probeTarget)).toBe('remote')
    expect((await routingFs.resolve('a')).displayPath).toBe('remote:a')
    expect((await routingFs.lstat('a'))?.version).toBe('remote:1')
    expect(routingFs.processPathFromHostPath('/a')).toBe('remote:/a')
    expect(routingFs.contains(probeTarget, probeTarget)).toBe(true)
    expect(await routingSub.resolveExecutable('git')).toBe('remote/git')
    expect((await routingSub.terminalEnvironment()).defaultShell).toBe('/remote/sh')
    expect((await routingSub.spawn({ argv: ['x'], cwd: '/', stdio: { stdin: 'ignore', stdout: 'inherit', stderr: 'inherit' }, graceMs: 100 }).done).exitCode).toBe(7)
    await expect(routingSub.spawnTerminal({ argv: ['x'], cwd: '/', rows: 24, cols: 80, terminalType: 'xterm', graceMs: 100 })).rejects.toThrow('remote')
  })

  it('executes 1-RPC compound atomic writes/edits/deletes and 2-RPC patches when bridge provides atomic methods', async () => {
    expect(DEFAULT_STREAM_CHUNK_BYTES).toBe(1024 * 1024)
    expect(mapToFsError('read', '/link', new LayerFsBridgeError('EXEC_FAILED', 'ELOOP')).code).toBe('FS_NOT_REGULAR_FILE')

    const base = createFakeFsBridge()
    let rpcCount = 0
    const atomicBridge: SandboxFileSystemBridge = {
      ...base.bridge,
      async fileStat(s, p, o) { rpcCount += 1; return base.bridge.fileStat(s, p, o) },
      async fileRead(s, p, o) { rpcCount += 1; return base.bridge.fileRead(s, p, o) },
      async fileList(s, p, sig) { rpcCount += 1; return base.bridge.fileList(s, p, sig) },
      async fileWriteAtomic(scope, filePath, content, opts = {}) {
        rpcCount += 1
        const beforeSt = await base.bridge.fileStat(scope, filePath)
        const beforeBytes = beforeSt?.type === 'file' ? Buffer.from((await base.bridge.fileRead(scope, filePath, { encoding: 'base64' })).content, 'base64') : null
        const w = await base.bridge.fileWrite(scope, filePath, content, { encoding: opts.encoding ?? 'utf8' })
        return { existed: beforeSt !== undefined, beforeBytes, ...(w.stat === undefined ? {} : { stat: w.stat }) }
      },
      async fileEditAtomic(scope, filePath, edit) {
        rpcCount += 1
        const r = await base.bridge.fileRead(scope, filePath, { encoding: 'utf8' })
        const before = r.content.replace(/\r\n/gu, '\n')
        const after = edit.replaceAll ? before.split(edit.oldString).join(edit.newString) : before.replace(edit.oldString, edit.newString)
        const w = await base.bridge.fileWrite(scope, filePath, after, { encoding: 'utf8' })
        return { replacements: 1, before, after, ...(w.stat === undefined ? {} : { stat: w.stat }) }
      },
      async fileDeleteAtomic(scope, filePath) {
        rpcCount += 1
        const r = await base.bridge.fileRead(scope, filePath, { encoding: 'base64' })
        await base.bridge.fileDelete(scope, filePath)
        return { beforeBytes: Buffer.from(r.content, 'base64') }
      },
    }

    const fs = new SandboxFileSystem(new Context(), {
      bridge: atomicBridge,
      mapper: new WorkspacePathMapper('/host/app', '/workspace'),
      scope: { workspaceKey: 'main:ws-1' },
    })
    const target = await fs.resolve('src/fast.txt')

    rpcCount = 0
    const created = await fs.writeText(target, 'one\ntwo\n', { kind: 'createIfAbsent' })
    expect(created.operation).toBe('create')
    expect(rpcCount).toBe(1)

    rpcCount = 0
    expect(await fs.readText(target)).toBe('one\ntwo\n')
    expect(rpcCount).toBe(1)

    rpcCount = 0
    const edited = await fs.editText(target, { oldString: 'two', newString: 'TWO', replaceAll: false }, { version: created.version })
    expect(edited.after).toBe('one\nTWO\n')
    expect(rpcCount).toBe(1)

    const patchOps = parsePatch(['*** Begin Patch', '*** Update File: src/fast.txt', '@@', ' one', '-TWO', '+THREE', '*** End Patch'].join('\n'))
    const hunks = patchOps[0]?.kind === 'update' ? patchOps[0].hunks : []
    rpcCount = 0
    const patched = await fs.patchText(target, hunks, { version: edited.version })
    expect(patched.after).toBe('one\nTHREE\n')
    expect(rpcCount).toBe(2)

    rpcCount = 0
    expect((await fs.listDir(await fs.resolve('src'))).map(e => e.name)).toEqual(['fast.txt'])
    expect(rpcCount).toBe(1)

    rpcCount = 0
    const deleted = await fs.deleteFile(target, { version: patched.version })
    expect(deleted.before).toBe('one\nTHREE\n')
    expect(rpcCount).toBe(1)

    // Binary basis in writeTextAtomic yields before: null without failing
    base.nodes.set('/workspace/src/bin.dat', { type: 'file', bytes: Buffer.from([0x00, 0xff]), ino: 77, rev: 1 })
    const binOverwrite = await fs.writeText(await fs.resolve('src/bin.dat'), 'clean-text')
    expect(binOverwrite.before).toBeNull()

    // Error mapping across atomic edit/patch/delete
    const failingAtomic: SandboxFileSystemBridge = {
      ...atomicBridge,
      async fileEditAtomic() { throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION') },
      async fileWriteAtomic() { throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION') },
      async fileDeleteAtomic() { throw new LayerFsBridgeError('EXEC_FAILED', 'FS_STALE_VERSION') },
    }
    const failFs = new SandboxFileSystem(new Context(), {
      bridge: failingAtomic,
      mapper: new WorkspacePathMapper('/host/app', '/workspace'),
      scope: { workspaceKey: 'main:ws-1' },
    })
    const binTarget = await failFs.resolve('src/bin.dat')
    await expect(failFs.editText(binTarget, { oldString: 'clean', newString: 'X', replaceAll: false })).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    const failPatchOps = parsePatch(['*** Begin Patch', '*** Update File: src/bin.dat', '@@', '-clean-text', '+Y', '*** End Patch'].join('\n'))
    const failHunks = failPatchOps[0]?.kind === 'update' ? failPatchOps[0].hunks : []
    await expect(failFs.patchText(binTarget, failHunks)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
    await expect(failFs.deleteFile(binTarget)).rejects.toMatchObject({ code: 'FS_STALE_VERSION' })
  })

  it('routes readonlyHostDirs to localFs with zero sandbox wake, blocks writes with FS_SANDBOX_DENIED, and rejects symlink escapes', async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), 'mayfly-ro-host-'))
    try {
      const skillsDir = path.join(tmp, 'skills')
      const refsDir = path.join(skillsDir, 'cloud', 'references')
      const outsideDir = path.join(tmp, 'outside')
      mkdirSync(refsDir, { recursive: true })
      mkdirSync(outsideDir, { recursive: true })

      const guidePath = path.join(refsDir, 'guide.md')
      const secretPath = path.join(outsideDir, 'secret.txt')
      writeFileSync(guidePath, '# Guide\n', 'utf8')
      writeFileSync(secretPath, 'top-secret', 'utf8')
      symlinkSync(guidePath, path.join(refsDir, 'valid-link.md'))
      symlinkSync(secretPath, path.join(refsDir, 'escape-link.md'))

      let remoteCalls = 0
      class RealishLocalFs extends FileSystem {
        override get sandboxMode() { return undefined }
        override async watch() { return async () => undefined }
        override async resolve(p: string, opts?: { cwd?: string }) {
          const abs = p.startsWith('/') ? p : path.resolve(opts?.cwd ?? '/', p)
          return { targetKey: FsTargetKey(abs), displayPath: abs }
        }
        override processPath(t: { targetKey: FsTargetKey }) { return String(t.targetKey) }
        override processPathFromHostPath(p: string) { return p }
        override fileUrl(t: { targetKey: FsTargetKey }) { return `file://${String(t.targetKey)}` }
        override contains(a: { targetKey: FsTargetKey }, b: { targetKey: FsTargetKey }) {
          return String(b.targetKey).startsWith(String(a.targetKey))
        }
        override async stat() { return { version: FsVersion('local:1'), type: 'file' as const, size: 8 } }
        override async lstat() { return { version: FsVersion('local:1'), type: 'file' as const, size: 8 } }
        override async readText() { return '# Guide\n' }
        override async streamText() { async function* g() { yield '# Guide\n' }; return g() }
        override async readBytes() { return Buffer.from('# Guide\n') }
        override async readByteRange() { return Buffer.from('#') }
        override async listDir() { return [] }
        override async writeText(): Promise<never> { throw new Error('unexpected') }
        override async editText(): Promise<never> { throw new Error('unexpected') }
        override async patchText(): Promise<never> { throw new Error('unexpected') }
        override async deleteFile(): Promise<never> { throw new Error('unexpected') }
        override async moveFile(): Promise<never> { throw new Error('unexpected') }
      }

      class CountingRemoteFs extends RealishLocalFs {
        override async resolve(p: string) { remoteCalls += 1; return { targetKey: FsTargetKey(`/ws/${p}`), displayPath: p } }
        override async readText() { remoteCalls += 1; return 'remote' }
      }

      const localFs = new RealishLocalFs(new Context())
      const remoteFs = new CountingRemoteFs(new Context())
      const dummySub = {} as SubprocessRuntime
      const routing = new SandboxRoutingFileSystem(
        new Context(),
        localFs,
        () => ({ binding: {} as SandboxAgentBinding, fileSystem: remoteFs, subprocess: dummySub }),
        { readonlyHostDirs: [skillsDir, path.join(tmp, 'nonexistent-yet')] },
      )

      // Read-only methods inside skillsDir hit localFs with ZERO remoteCalls!
      const guideTarget = await routing.resolve(guidePath)
      expect(await routing.readText(guideTarget)).toBe('# Guide\n')
      expect((await routing.stat(guideTarget))?.version).toBe('local:1')
      expect((await routing.lstat('guide.md', { cwd: refsDir }))?.version).toBe('local:1')
      expect((await routing.readBytes(guideTarget, undefined, 64)).byteLength).toBe(8)
      expect((await routing.readByteRange(guideTarget, { offset: 0, length: 1 })).byteLength).toBe(1)
      expect(await routing.listDir(await routing.resolve(refsDir))).toEqual([])
      expect(routing.processPath(guideTarget)).toBe(guidePath)
      expect(routing.processPathFromHostPath(guidePath)).toBe(guidePath)
      expect(routing.fileUrl(guideTarget)).toContain(guidePath)
      expect(routing.contains(await routing.resolve(skillsDir), guideTarget)).toBe(true)
      const stopWatch = await routing.watch(guideTarget, () => undefined, new AbortController().signal)
      await stopWatch()
      for await (const c of await routing.streamText(guideTarget)) expect(c).toBe('# Guide\n')

      // Internal symlink & missing leaf inside skillsDir are permitted
      const validLinkTarget = await routing.resolve(path.join(refsDir, 'valid-link.md'))
      expect(await routing.readText(validLinkTarget)).toBe('# Guide\n')
      const missingLeaf = await routing.resolve(path.join(refsDir, 'future', 'doc.md'))
      expect(missingLeaf.displayPath).toContain('doc.md')
      expect(remoteCalls).toBe(0)

      // Symlink escaping outside skillsDir is rejected with FS_SANDBOX_DENIED!
      const escapePath = path.join(refsDir, 'escape-link.md')
      await expect(routing.resolve(escapePath)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.lstat(escapePath)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.readText({ targetKey: FsTargetKey(escapePath), displayPath: escapePath }))
        .rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })

      // Mutations inside skillsDir are rejected with FS_SANDBOX_DENIED!
      await expect(routing.writeText(guideTarget, 'hack')).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.editText(guideTarget, { oldString: 'a', newString: 'b', replaceAll: false })).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.patchText(guideTarget, [])).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.deleteFile(guideTarget)).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      const wsTarget = await routing.resolve('src/app.ts')
      expect(remoteCalls).toBe(1)
      await expect(routing.moveFile(guideTarget, wsTarget, {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
      await expect(routing.moveFile(wsTarget, guideTarget, {})).rejects.toMatchObject({ code: 'FS_SANDBOX_DENIED' })
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
