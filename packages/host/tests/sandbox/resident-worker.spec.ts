/**
 * Integration and lifecycle tests for `LayerFsResidentClient`, `LAYERFS_WORKER_SCRIPT`,
 * and per-workspace Unix-socket `WS_HELPER_SCRIPT` using real local `node` child
 * processes, real UDS `.mf-*.s` sockets, process-group cancellation, pre-unmount
 * helper shutdown (zero `EBUSY`), LRU eviction, and kernel-EOF orphan cleanup.
 *
 * @module
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import type { SandboxInstance, SandboxProcessSession, SandboxSessionStartRequest } from '../../src/sandbox/contracts.ts'
import {
  DEFAULT_WORKER_CLOSE_GRACE_MS,
  DEFAULT_WORKER_STARTUP_TIMEOUT_MS,
  LAYERFS_WORKER_SENTINEL,
  LayerFsResidentClient,
  buildOneshotRpcCommand,
  buildResidentWorkerCommand,
} from '../../src/sandbox/resident-worker.ts'

const tempDirs: string[] = []
const activeSessions: SandboxProcessSession[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mayfly-res-worker-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (activeSessions.length > 0) {
    await activeSessions.pop()!.kill().catch(() => undefined)
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function spawnLocalProcessSession(req: SandboxSessionStartRequest): SandboxProcessSession {
  const child = spawn('/bin/bash', ['-c', req.command], {
    cwd: req.cwd,
    env: { ...process.env, ...req.env },
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let alive = true
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => req.onStdout?.(chunk))
  child.stderr.on('data', (chunk: string) => req.onStderr?.(chunk))

  const closed = new Promise<void>(resolve => {
    child.on('close', () => {
      alive = false
      resolve()
    })
    child.on('error', () => {
      alive = false
      resolve()
    })
  })

  const session: SandboxProcessSession = {
    get pid() {
      return child.pid ?? 0
    },
    get alive() {
      return alive
    },
    closed,
    async writeStdin(data, signal) {
      signal?.throwIfAborted()
      if (!alive || child.stdin.destroyed) {
        throw new Error('stdin closed')
      }
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      await new Promise<void>((resolve, reject) => {
        child.stdin.write(buf, err => (err ? reject(err) : resolve()))
      })
    },
    async closeStdin() {
      if (!child.stdin.destroyed) {
        child.stdin.end()
      }
    },
    async kill() {
      alive = false
      try {
        child.kill('SIGKILL')
      } catch {
        // Already exited.
      }
      await closed
    },
  }
  activeSessions.push(session)
  return session
}

function createFakeLayerFsSdk(rootDir: string): {
  readonly sdkPath: string
  readonly runTmpDir: string
  readonly workspacesRoot: string
} {
  const runDir = join(rootDir, 'run', 'sbx')
  const runTmpDir = join(runDir, 'tmp')
  const workspacesRoot = join(runDir, 'workspaces')
  mkdirSync(runTmpDir, { recursive: true })
  mkdirSync(workspacesRoot, { recursive: true })

  const sdkPath = join(rootDir, 'fake-layerfs-sdk.mjs')
  writeFileSync(
    sdkPath,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      `const workspacesRoot = ${JSON.stringify(workspacesRoot)};`,
      `const stateFile = ${JSON.stringify(join(rootDir, 'sdk-state.json'))};`,
      'const activeExecsPerWs = new Map();',
      'const readState = () => existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : { closes: 0, unmounts: [] };',
      'const writeState = (s) => writeFileSync(stateFile, JSON.stringify(s), "utf8");',
      'export default {',
      '  async close() { const s = readState(); s.closes += 1; writeState(s); },',
      '  store: { async create() {} },',
      '  project: { async init() {} },',
      '  sandbox: { async create() {} },',
      '  branch: {',
      '    async fork(_ref, name, from) { return { name, head: "c1", base: from ?? "main" }; },',
      '    async list() { return { items: [{ name: "main", head: "layer-main", isMain: true }, { name: "work", head: "c1" }], has_more: false }; },',
      '    async diff(_ref, from, to) { return { items: [{ path: "/a.txt", kind: "Added", type: "file" }], patch: `diff ${from}..${to}`, has_more: false }; },',
      '    async merge(_ref, into, source, target) { return { branch: into, head: "c-merged", summary: `${source}+${target}` }; },',
      '    async publish(_ref, _br, opts) {',
      '      if (opts?.expected_base === "stale") { const e = new Error("moved"); e.code = "HeadMoved"; throw e; }',
      '      return { published_layer: { id: "layer-next", source_commit: "c-pub" } };',
      '    },',
      '    async rewind(_ref, branch, toCommit) { return { branch, head: toCommit }; },',
      '    async delete() {},',
      '  },',
      '  workspace: {',
      '    async mount(sbx, branch, opts) {',
      '      const wsPath = join(workspacesRoot, opts.name);',
      '      mkdirSync(wsPath, { recursive: true });',
      '      if (branch === "main") writeFileSync(join(wsPath, "bin.dat"), Buffer.from([0x00, 0xff, 0x42]));',
      '      return { ws: `${sbx}:${opts.name}`, path: wsPath };',
      '    },',
      '    async unmount(wsKey) {',
      '      const active = activeExecsPerWs.get(wsKey) ?? 0;',
      '      if (active > 0) {',
      '        const err = new Error(`EBUSY: workspace ${wsKey} still has ${active} active exec(s)`);',
      '        err.code = "EBUSY";',
      '        throw err;',
      '      }',
      '      const s = readState(); s.unmounts.push(wsKey); writeState(s);',
      '      return {};',
      '    },',
      '    async commit(_wsKey, opts) { return { commit: { id: "c-99", message: opts?.message ?? "" } }; },',
      '    async exec(wsKey, shellCommand) {',
      '      const wsName = wsKey.split(":")[1];',
      '      const wsPath = join(workspacesRoot, wsName);',
      '      mkdirSync(wsPath, { recursive: true });',
      '      activeExecsPerWs.set(wsKey, (activeExecsPerWs.get(wsKey) ?? 0) + 1);',
      '      return await new Promise((resolve) => {',
      '        const child = spawn("/bin/sh", ["-c", shellCommand], { cwd: wsPath, stdio: ["ignore", "pipe", "pipe"] });',
      '        let stdout = ""; let stderr = "";',
      '        child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");',
      '        child.stdout.on("data", c => { stdout += c; });',
      '        child.stderr.on("data", c => { stderr += c; });',
      '        child.on("close", code => {',
      '          activeExecsPerWs.set(wsKey, Math.max(0, (activeExecsPerWs.get(wsKey) ?? 1) - 1));',
      '          resolve({ exit_code: code ?? 0, stdout, stderr });',
      '        });',
      '      });',
      '    },',
      '  },',
      '  file: {',
      '    async mkdir() {},',
      '    async read() { throw new Error("text contains NUL or invalid UTF-8"); },',
      '    async write() { return { commit: { id: "cw" } }; },',
      '    async edit() { return { commit: { id: "ce" }, replacements: 1 }; },',
      '    async stat() { return { type: "file", size: 3, dev: 1, ino: 1, mtimeNs: "1", ctimeNs: "1" }; },',
      '    async list() { return { items: [] }; },',
      '    async rm() { return {}; },',
      '    async mv() { return {}; },',
      '  },',
      '};',
    ].join('\n'),
    'utf8',
  )

  return { sdkPath, runTmpDir, workspacesRoot }
}

describe('LayerFsResidentClient & real UDS ws-helper integration', () => {
  it('exports worker constants and command builders', () => {
    expect(DEFAULT_WORKER_STARTUP_TIMEOUT_MS).toBe(30_000)
    expect(DEFAULT_WORKER_CLOSE_GRACE_MS).toBe(500)
    expect(buildOneshotRpcCommand()).toContain('UV_THREADPOOL_SIZE=64')
    expect(buildOneshotRpcCommand()).toContain('await lfs.close()')
    expect(buildResidentWorkerCommand('/custom/sdk.js')).toContain('UV_THREADPOOL_SIZE=64')
    expect(buildResidentWorkerCommand('/custom/sdk.js')).toContain('MAYFLY_WORKER_MODE=resident')
  })

  it('multiplexes concurrent RPCs, runs UDS ws-helper atomic FS + streaming/cancellable exec, prevents EBUSY on unmount, evicts >8 helpers, and cleans up on SIGKILL', async () => {
    const dir = makeTempDir()
    const homeDir = join(dir, 'lfs-home')
    const cacheDir = join(dir, 'lfs-cache')
    const { sdkPath, runTmpDir, workspacesRoot } = createFakeLayerFsSdk(dir)

    let spawnedSessions: SandboxProcessSession[] = []
    const client = new LayerFsResidentClient({
      startSession: async req => {
        const s = spawnLocalProcessSession(req)
        spawnedSessions.push(s)
        return s
      },
      sdkPath,
      env: { LAYERFS_HOME: homeDir, XDG_CACHE_HOME: cacheDir },
    })

    expect(client.isConnected).toBe(false)

    // Coalesces 3 concurrent initial requests into a single worker spawn and creates 0700 LAYERFS_HOME
    const [initRes, listRes, mountRes] = await Promise.all([
      client.request('ensureInitialized', {
        storeName: 'mayfly',
        projectRef: 'mayfly/workspace',
        seedDir: join(dir, 'seed'),
        sandboxName: 'main',
      }),
      client.request('branchList', { projectRef: 'mayfly/workspace', includeCommits: false }),
      client.request('workspaceMount', { sandboxName: 'main', branch: 'work', workspaceName: 'ws-root' }),
    ])

    expect(spawnedSessions).toHaveLength(1)
    expect(client.isConnected).toBe(true)
    expect(statSync(homeDir).mode & 0o777).toBe(0o700)
    expect(existsSync(cacheDir)).toBe(true)
    expect(initRes.envelope?.ok).toBe(true)
    expect(listRes.envelope?.ok).toBe(true)
    expect(mountRes.envelope?.ok).toBe(true)

    const wsRootPath = join(workspacesRoot, 'ws-root')
    const fileA = join(wsRootPath, 'src', 'hello.txt')

    // Compound writeAtomic (create -> update -> stale) through real 0600 UDS ws-helper
    const w1 = await client.request('workspaceFileOp', {
      workspaceKey: 'main:ws-root',
      opPayload: {
        op: 'writeAtomic',
        filePath: fileA,
        content: 'alpha\r\nbeta\r\n',
        encoding: 'utf8',
        sandboxEpoch: 'v1',
        expectedKind: 'createIfAbsent',
      },
    })
    expect(w1.envelope?.ok).toBe(true)
    const w1Res = w1.envelope?.result as { existed: boolean, stat: { dev: number, ino: number, size: number, mtimeNs: string, ctimeNs: string } }
    expect(w1Res.existed).toBe(false)

    // Verify 0600 socket permissions in shared runDir/tmp and scrubbing of UV_THREADPOOL_SIZE inside child execs
    const sockFiles = readdirSync(runTmpDir).filter(f => f.startsWith('.mf-'))
    expect(sockFiles.length).toBe(1)
    expect(statSync(join(runTmpDir, sockFiles[0]!)).mode & 0o777).toBe(0o600)
    const envCheck = await client.request('workspaceExec', {
      workspaceKey: 'main:ws-root',
      shellCommand: 'unused',
      execSpec: { command: 'printf "%s" "${UV_THREADPOOL_SIZE:-unset}"', cwd: wsRootPath },
    })
    expect((envCheck.envelope?.result as { stdout: string }).stdout).toBe('unset')

    const ver1 = `v1:${w1Res.stat.dev}:${w1Res.stat.ino}:${w1Res.stat.size}:${w1Res.stat.mtimeNs}:${w1Res.stat.ctimeNs}`

    // editAtomic preserves CRLF and returns LF before/after
    const e1 = await client.request('workspaceFileOp', {
      workspaceKey: 'main:ws-root',
      opPayload: {
        op: 'editAtomic',
        filePath: fileA,
        oldString: 'beta',
        newString: 'BETA',
        replaceAll: false,
        sandboxEpoch: 'v1',
        expectedVersion: ver1,
      },
    })
    expect(e1.envelope?.ok).toBe(true)
    expect(e1.envelope?.result).toMatchObject({ before: 'alpha\nbeta\n', after: 'alpha\nBETA\n', replacements: 1 })

    // Stale editAtomic fails with FS_STALE_VERSION
    const staleEdit = await client.request('workspaceFileOp', {
      workspaceKey: 'main:ws-root',
      opPayload: {
        op: 'editAtomic',
        filePath: fileA,
        oldString: 'BETA',
        newString: 'GAMMA',
        sandboxEpoch: 'v1',
        expectedVersion: ver1,
      },
    })
    expect(staleEdit.envelope?.ok).toBe(false)
    expect(staleEdit.envelope?.error?.['code']).toBe('FS_STALE_VERSION')

    // Streaming workspaceExec + concurrent read while a slow exec runs!
    const streamedChunks: string[] = []
    const execRes = await client.request(
      'workspaceExec',
      {
        workspaceKey: 'main:ws-root',
        shellCommand: 'unused',
        execSpec: {
          command: 'printf "chunk1\\n"; sleep 0.05; printf "chunk2\\n"; printf "err1\\n" >&2',
          cwd: wsRootPath,
        },
      },
      {
        onStdout: c => streamedChunks.push(`out:${c}`),
        onStderr: c => streamedChunks.push(`err:${c}`),
      },
    )
    expect(execRes.envelope?.ok).toBe(true)
    expect(streamedChunks.some(c => c.includes('chunk1'))).toBe(true)
    expect(streamedChunks.some(c => c.includes('err1'))).toBe(true)

    // Mid-flight AbortSignal cancels child process group inside ws-helper WITHOUT killing resident worker!
    const abortCtrl = new AbortController()
    const sleepExec = client.request(
      'workspaceExec',
      {
        workspaceKey: 'main:ws-root',
        shellCommand: 'sleep 30',
        execSpec: { argv: ['sh', '-c', 'sleep 30'], cwd: wsRootPath },
      },
      { signal: abortCtrl.signal },
    )
    setTimeout(() => abortCtrl.abort(), 80)
    const cancelledRes = await sleepExec
    expect(cancelledRes.aborted).toBe(true)
    expect(client.isConnected).toBe(true)

    // Per-call client timeoutMs fires WorkerTimeoutError and sends cancel cleanly
    const timedOutRes = await client.request(
      'workspaceExec',
      {
        workspaceKey: 'main:ws-root',
        shellCommand: 'sleep 30',
        execSpec: { command: 'sleep 30', cwd: wsRootPath, timeoutMs: 5000 },
      },
      { timeoutMs: 50 },
    )
    expect(timedOutRes.timedOut).toBe(true)

    // deleteAtomic returns pre-delete basis bytes
    const delRes = await client.request('workspaceFileOp', {
      workspaceKey: 'main:ws-root',
      opPayload: { op: 'deleteAtomic', filePath: fileA, sandboxEpoch: 'v1' },
    })
    expect(delRes.envelope?.ok).toBe(true)
    const delResult = delRes.envelope!.result as { beforeBase64: string }
    const beforeDecoded = Buffer.from(String(delResult.beforeBase64), 'base64').toString('utf8')
    expect(beforeDecoded).toBe('alpha\r\nBETA\r\n')

    // Zero-EBUSY proof: workspaceUnmount stops ws-helper BEFORE fake-sdk checks activeExecsPerWs!
    const unmountRes = await client.request('workspaceUnmount', { workspaceKey: 'main:ws-root' })
    expect(unmountRes.envelope?.ok).toBe(true)

    // LRU cap (>8 helpers evicts oldest idle helper cleanly)
    for (let i = 1; i <= 9; i += 1) {
      const wsName = `ws-lru-${String(i)}`
      await client.request('workspaceMount', { sandboxName: 'main', branch: 'work', workspaceName: wsName })
      await client.request('workspaceFileOp', {
        workspaceKey: `main:${wsName}`,
        opPayload: { op: 'stat', filePath: join(workspacesRoot, wsName) },
      })
    }
    const activeSocks = readdirSync(runTmpDir).filter(f => f.startsWith('.mf-'))
    expect(activeSocks.length).toBeLessThanOrEqual(8)

    // Kernel EOF orphan-cleanup proof: SIGKILLing the Resident Worker causes all ws-helpers to unlink their sockets & exit!
    await spawnedSessions[0]!.kill()
    for (let tick = 0; tick < 40 && readdirSync(runTmpDir).some(f => f.startsWith('.mf-')); tick += 1) {
      await sleep(25)
    }
    expect(readdirSync(runTmpDir).filter(f => f.startsWith('.mf-'))).toEqual([])

    // Next request after worker death transparently respawns worker #2!
    const afterKill = await client.request('branchList', { projectRef: 'mayfly/workspace', includeCommits: false })
    expect(afterKill.envelope?.ok).toBe(true)
    expect(spawnedSessions).toHaveLength(2)

    await client.close()
    expect(client.isConnected).toBe(false)
  })

  it('handles boot failures, timeouts, instance-id switches, pre-delivery/mid-flight disconnects, and closeGraceMs kill fallback', async () => {
    const inst1: SandboxInstance = { id: 'sbx-1', driver: 'e2b', template: 't', createdAt: 1 }
    const inst2: SandboxInstance = { id: 'sbx-2', driver: 'e2b', template: 't', createdAt: 2 }

    // 1. Pre-aborted request & caller abort during boot
    const preAbort = new AbortController()
    preAbort.abort()
    const c1 = new LayerFsResidentClient({
      startSession: async () => { throw new Error('unreachable') },
      sdkPath: '/none',
      env: {},
    })
    expect(await c1.request('branchList', {}, { signal: preAbort.signal })).toEqual({ aborted: true })

    const bootAbort = new AbortController()
    const cBootAbort = new LayerFsResidentClient({
      startSession: async () => new Promise(() => {}),
      sdkPath: '/none',
      env: {},
    })
    const bootReq = cBootAbort.request('branchList', {}, { signal: bootAbort.signal })
    bootAbort.abort(new Error('caller cancelled'))
    expect(await bootReq).toEqual({ aborted: true })

    // Boot with non-aborted signal where startSession rejects directly
    const cStartThrows = new LayerFsResidentClient({
      startSession: async () => { throw new Error('connect refused') },
      sdkPath: '/none',
      env: {},
    })
    await expect(cStartThrows.request('branchList', {}, { signal: new AbortController().signal })).rejects.toThrow('connect refused')

    // 2. Boot ready: false error (both with and without error details)
    let bootAttempt = 0
    const cBootFail = new LayerFsResidentClient({
      startSession: async req => {
        bootAttempt += 1
        const payload = bootAttempt === 1
          ? { ready: false, error: { message: 'missing sdk' } }
          : { ready: false }
        req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify(payload)}\n`)
        return {
          pid: 1,
          alive: false,
          closed: Promise.resolve(),
          writeStdin: async () => {},
          closeStdin: async () => {},
          kill: async () => {},
        }
      },
      sdkPath: '/bad',
      env: {},
    })
    await expect(cBootFail.request('branchList', {})).rejects.toThrow('missing sdk')
    await expect(cBootFail.request('branchList', {})).rejects.toThrow('LayerFS resident worker boot failed')

    // 3. Premature exit during startup with stderr tail
    const cEarlyExit = new LayerFsResidentClient({
      startSession: async req => {
        req.onStderr?.('SyntaxError in sdk\n')
        return {
          pid: 2,
          alive: false,
          closed: Promise.resolve(),
          writeStdin: async () => {},
          closeStdin: async () => {},
          kill: async () => {},
        }
      },
      sdkPath: '/bad',
      env: {},
    })
    await expect(cEarlyExit.request('branchList', {})).rejects.toThrow(/SyntaxError in sdk/u)

    // 4. Startup timeout
    const cStartupTimeout = new LayerFsResidentClient({
      startSession: async () => ({
        pid: 3,
        alive: true,
        closed: new Promise(() => {}),
        writeStdin: async () => {},
        closeStdin: async () => {},
        kill: async () => {},
      }),
      sdkPath: '/hang',
      env: {},
      startupTimeoutMs: 40,
    })
    await expect(cStartupTimeout.request('branchList', {})).rejects.toThrow(/timed out/iu)

    // 5. Instance switch, mid-flight idempotent retry vs mutating non-retry, writeStdin pre-delivery retry, and closeGraceMs kill
    let spawns = 0
    let failFirstWrite = false
    let dropMidFlightOnce = false
    let hangOnClose = false
    let killedCount = 0

    const cResilient = new LayerFsResidentClient({
      startSession: async req => {
        spawns += 1
        let alive = true
        let resolveClosed!: () => void
        const closed = new Promise<void>(r => { resolveClosed = r })
        // Emit noise + malformed JSON + non-record + missing-id + ready
        req.onStdout?.(
          `noise\n${LAYERFS_WORKER_SENTINEL}{bad\n${LAYERFS_WORKER_SENTINEL}[]\n${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ ready: true })}\n${LAYERFS_WORKER_SENTINEL}{"orphan":1}\n`,
        )
        return {
          pid: 100 + spawns,
          get alive() { return alive },
          closed,
          writeStdin: async data => {
            if (failFirstWrite) {
              failFirstWrite = false
              throw new Error('broken pipe pre-delivery')
            }
            const parsed = JSON.parse(String(data)) as { id: number, action?: string, cancel?: boolean }
            if (parsed.cancel) return
            if (dropMidFlightOnce) {
              dropMidFlightOnce = false
              alive = false
              resolveClosed()
              return
            }
            req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ id: parsed.id, ok: true, result: { spawn: spawns } })}\n`)
          },
          closeStdin: async () => {
            if (!hangOnClose) {
              alive = false
              resolveClosed()
            }
          },
          kill: async () => {
            killedCount += 1
            alive = false
            resolveClosed()
          },
        }
      },
      sdkPath: '/ok',
      env: {},
      closeGraceMs: 30,
    })

    const rInst1 = await cResilient.request('branchList', {}, { instance: inst1, signal: new AbortController().signal })
    expect(rInst1.envelope?.result).toEqual({ spawn: 1 })

    // Switching instance.id closes session 1 and spawns session 2
    const rInst2 = await cResilient.request('branchList', {}, { instance: inst2 })
    expect(rInst2.envelope?.result).toEqual({ spawn: 2 })

    // Pre-delivery writeStdin failure retries even for mutating workspaceCommit!
    failFirstWrite = true
    const rPreDelivery = await cResilient.request('workspaceCommit', {}, { instance: inst2 })
    expect(rPreDelivery.envelope?.result).toEqual({ spawn: 3 })

    // Mid-flight stream drop retries once for idempotent branchList
    dropMidFlightOnce = true
    const rIdem = await cResilient.request('branchList', {}, { instance: inst2 })
    expect(rIdem.envelope?.result).toEqual({ spawn: 4 })

    // Mid-flight stream drop does NOT double-execute non-idempotent workspaceCommit!
    dropMidFlightOnce = true
    await expect(cResilient.request('workspaceCommit', {}, { instance: inst2 })).rejects.toThrow(/disconnected/iu)

    // Spawn again, then hang on closeStdin so close() exercises kill() after closeGraceMs
    await cResilient.request('branchList', {}, { instance: inst2 })
    hangOnClose = true
    await cResilient.close()
    expect(killedCount).toBeGreaterThanOrEqual(1)

    // closeStdin throwing triggers catch-block kill() fallback cleanly
    let fallbackKilled = false
    const cCloseThrows = new LayerFsResidentClient({
      startSession: async req => {
        req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ ready: true })}\n`)
        return {
          pid: 999,
          alive: true,
          closed: new Promise(() => {}),
          writeStdin: async data => {
            const p = JSON.parse(String(data)) as { id: number }
            req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ id: p.id, ok: true, result: {} })}\n`)
          },
          closeStdin: async () => { throw new Error('stdin broken') },
          kill: async () => { fallbackKilled = true },
        }
      },
      sdkPath: '/ok',
      env: {},
    })
    await cCloseThrows.request('branchList', {})
    await cCloseThrows.close()
    expect(fallbackKilled).toBe(true)

    // Control-plane WorkerTimeoutError kills wedged worker, respawns once for idempotent actions, and returns timedOut for mutating actions
    let timeoutSpawns = 0
    let hangControlOnce = true
    let hangMutating = false
    const cCtrlTimeout = new LayerFsResidentClient({
      startSession: async req => {
        timeoutSpawns += 1
        let alive = true
        let resolveClosed!: () => void
        const closed = new Promise<void>(r => { resolveClosed = r })
        req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ ready: true })}\n`)
        return {
          pid: 700 + timeoutSpawns,
          get alive() { return alive },
          closed,
          writeStdin: async data => {
            const p = JSON.parse(String(data)) as { id: number, cancel?: boolean }
            if (p.cancel) return
            if (hangControlOnce) {
              hangControlOnce = false
              return
            }
            if (hangMutating) {
              return
            }
            req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ id: p.id, ok: true, result: { worker: timeoutSpawns } })}\n`)
          },
          closeStdin: async () => {
            alive = false
            resolveClosed()
          },
          kill: async () => {
            alive = false
            resolveClosed()
          },
        }
      },
      sdkPath: '/ok',
      env: {},
    })

    const recovered = await cCtrlTimeout.request('branchList', {}, { timeoutMs: 35 })
    expect(recovered.envelope?.result).toEqual({ worker: 2 })
    expect(timeoutSpawns).toBe(2)

    hangMutating = true
    const mutTimedOut = await cCtrlTimeout.request('workspaceCommit', {}, { timeoutMs: 35 })
    expect(mutTimedOut).toEqual({ timedOut: true })
    expect(cCtrlTimeout.isConnected).toBe(false)
    await cCtrlTimeout.close()
  })

  it('prevents staggered stale-session failures from killing respawned session #2, retries read-only workspaceFileOp, and rides over transient 502/504 boot errors', async () => {
    let sessionSeq = 0
    let failGatewayBootOnce = true
    let failGatewayMsgBootOnce = false
    let dropReadMidFlightOnce = false
    let dropMutatingFileOpMidFlightOnce = false
    const killedPids: number[] = []
    let resolveStaleSession1Closed!: () => void

    const client = new LayerFsResidentClient({
      startupRetryDelayMs: 10,
      closeGraceMs: 25,
      sdkPath: '/ok',
      env: {},
      startSession: async req => {
        if (failGatewayBootOnce) {
          failGatewayBootOnce = false
          throw Object.assign(new Error('gateway bad'), { statusCode: 502 })
        }
        if (failGatewayMsgBootOnce) {
          failGatewayMsgBootOnce = false
          throw new Error('envd session HTTP 504: Gateway Time-out')
        }
        sessionSeq += 1
        const mySeq = sessionSeq
        const pid = 2000 + mySeq
        let alive = true
        let resolveClosed!: () => void
        const closed = new Promise<void>(r => { resolveClosed = r })
        if (mySeq === 1) {
          resolveStaleSession1Closed = () => {
            alive = false
            resolveClosed()
          }
        }
        req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ ready: true })}\n`)
        let writeCountOnSession1 = 0
        return {
          pid,
          get alive() { return alive },
          closed,
          writeStdin: async data => {
            const parsed = JSON.parse(String(data)) as { id: number, action?: string, params?: Record<string, unknown>, cancel?: boolean }
            if (parsed.cancel) return
            if (mySeq === 1) {
              writeCountOnSession1 += 1
              if (writeCountOnSession1 === 1) {
                req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ id: parsed.id, ok: true, result: { boot: 1 } })}\n`)
                return
              }
              // Staggered pre-delivery failures on stale session #1: call #2 fails at 5ms, #3 at 25ms, #4 at 45ms!
              await sleep((writeCountOnSession1 - 1) * 15)
              throw new Error('envd session HTTP 404: {"error":"not found"}')
            }
            if (dropReadMidFlightOnce && parsed.action === 'workspaceFileOp') {
              dropReadMidFlightOnce = false
              alive = false
              resolveClosed()
              return
            }
            if (dropMutatingFileOpMidFlightOnce && parsed.action === 'workspaceFileOp') {
              dropMutatingFileOpMidFlightOnce = false
              alive = false
              resolveClosed()
              return
            }
            if (mySeq === 2 && resolveStaleSession1Closed !== undefined) {
              // Trigger late close notification of session #1 WHILE session #2 has in-flight requests!
              const finishOld = resolveStaleSession1Closed
              resolveStaleSession1Closed = undefined as never
              finishOld()
              await sleep(10)
            }
            req.onStdout?.(`${LAYERFS_WORKER_SENTINEL}${JSON.stringify({ id: parsed.id, ok: true, result: { servedBy: mySeq } })}\n`)
          },
          closeStdin: async () => {
            if (mySeq !== 1) {
              alive = false
              resolveClosed()
            }
          },
          kill: async () => {
            killedPids.push(pid)
            alive = false
            resolveClosed()
          },
        }
      },
    })

    // Initial request boots session #1 (riding over transient statusCode=502!)
    const warm = await client.request('branchList', {})
    expect(warm.envelope?.result).toEqual({ boot: 1 })
    expect(sessionSeq).toBe(1)

    // Now fire 3 staggered concurrent calls onto broken session #1 while session #2 also hits one transient HTTP 504 message on respawn!
    failGatewayMsgBootOnce = true
    const [rExec, rRead, rStat] = await Promise.all([
      client.request('workspaceExec', { workspaceKey: 'main:ws-root', shellCommand: 'echo ok' }),
      client.request('workspaceFileOp', { workspaceKey: 'main:ws-root', opPayload: { op: 'read', filePath: '/a' } }),
      client.request('workspaceFileOp', { workspaceKey: 'main:ws-root', opPayload: { op: 'stat', filePath: '/a' } }),
    ])
    expect(rExec.envelope?.result).toEqual({ servedBy: 2 })
    expect(rRead.envelope?.result).toEqual({ servedBy: 2 })
    expect(rStat.envelope?.result).toEqual({ servedBy: 2 })
    // Session #2 (pid 2002) was NEVER killed by late catch handlers from session #1!
    expect(killedPids).not.toContain(2002)

    // Mid-flight stream drop on read-only workspaceFileOp (`read`) transparently respawns session #3 and succeeds!
    dropReadMidFlightOnce = true
    const rReadRetry = await client.request('workspaceFileOp', {
      workspaceKey: 'main:ws-root',
      opPayload: { op: 'read', filePath: '/b' },
    })
    expect(rReadRetry.envelope?.result).toEqual({ servedBy: 3 })

    // Mid-flight stream drop on mutating workspaceFileOp (`writeAtomic`) does NOT double-execute!
    dropMutatingFileOpMidFlightOnce = true
    await expect(
      client.request('workspaceFileOp', {
        workspaceKey: 'main:ws-root',
        opPayload: { op: 'writeAtomic', filePath: '/b', content: 'x' },
      }),
    ).rejects.toThrow(/disconnected/iu)

    await client.close()
  })
})
