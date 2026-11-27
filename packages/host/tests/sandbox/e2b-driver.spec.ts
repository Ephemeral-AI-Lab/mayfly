/**
 * Protocol, streaming, security-redaction, cancellation, and real `node:http`
 * transport tests for `E2bCompatibleDriver`.
 *
 * @module
 */

import { Buffer } from 'node:buffer'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_E2B_DOMAIN,
  DEFAULT_E2B_REQUEST_TIMEOUT_MS,
  DEFAULT_E2B_TIMEOUT_SEC,
  ENVD_PORT,
  E2bCompatibleDriver,
  SandboxDriverError,
  encodeConnectJsonFrame,
  nodeHttpTransport,
  redactSecrets,
  type E2bHttpTransport,
  type E2bRawHttpRequest,
} from '../../src/sandbox/e2b-driver.ts'

function jsonBytes(value: unknown): Uint8Array {
  const buf = Buffer.from(JSON.stringify(value), 'utf8')
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
}

function connectEndFrame(payload: Record<string, unknown> = {}): Uint8Array {
  const data = Buffer.from(JSON.stringify(payload), 'utf8')
  const frame = Buffer.allocUnsafe(5 + data.length)
  frame[0] = 0x02
  frame.writeUInt32BE(data.length, 1)
  data.copy(frame, 5)
  return new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const combined = Buffer.concat(parts.map(p => Buffer.from(p.buffer, p.byteOffset, p.byteLength)))
  return new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength)
}

const activeServers: http.Server[] = []

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop()!
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
})

describe('SandboxDriverError and redactSecrets', () => {
  it('redacts explicit credentials and auth header tokens without exposing secrets', () => {
    const fakeSecret = 'test-credential-value-alpha'
    const fakeToken = 'test-envd-access-beta'
    const raw = `Request failed with X-API-Key: ${fakeSecret}, Authorization=Bearer ${fakeToken}, raw=${fakeSecret}`
    const redacted = redactSecrets(raw, [fakeSecret, fakeToken, undefined, ''])
    expect(redacted).not.toContain(fakeSecret)
    expect(redacted).not.toContain(fakeToken)
    expect(redacted).toContain('[REDACTED]')

    const err = new SandboxDriverError('SANDBOX_AUTH_FAILED', `401 with ${fakeSecret}`, {
      statusCode: 401,
      secrets: [fakeSecret],
      cause: new Error('inner'),
    })
    expect(err.name).toBe('SandboxDriverError')
    expect(err.code).toBe('SANDBOX_AUTH_FAILED')
    expect(err.statusCode).toBe(401)
    expect(err.message).toBe('401 with [REDACTED]')
    expect(err.cause).toBeInstanceOf(Error)
  })
})

describe('E2bCompatibleDriver', () => {
  it('exports protocol defaults and validates required constructor config', () => {
    expect(DEFAULT_E2B_DOMAIN).toBe('e2b.app')
    expect(DEFAULT_E2B_TIMEOUT_SEC).toBe(300)
    expect(DEFAULT_E2B_REQUEST_TIMEOUT_MS).toBe(60_000)
    expect(ENVD_PORT).toBe(49983)

    expect(() => new E2bCompatibleDriver({ apiKey: '   ', template: 'tpl-1' })).toThrow(/apiKey/u)
    expect(() => new E2bCompatibleDriver({ apiKey: 'valid-placeholder', template: '  ' })).toThrow(/template/u)

    const custom = new E2bCompatibleDriver(
      { apiKey: 'valid-placeholder', template: 'tpl-1', preservesFuseAcrossPause: false },
      { env: { E2B_DOMAIN: 'custom.cloud/' } },
    )
    expect(custom.kind).toBe('e2b')
    expect(custom.capabilities).toEqual({
      pauseResume: true,
      preservesMemoryAcrossPause: true,
      preservesFuseAcrossPause: false,
      supportsFileTransfer: true,
    })
  })

  it('executes create, connect, pause (with 409 idempotence), and kill (with 404 idempotence)', async () => {
    const calls: E2bRawHttpRequest[] = []
    const transport: E2bHttpTransport = async req => {
      calls.push(req)
      if (req.url === 'http://127.0.0.1:30030/v2/sandboxes') {
        return {
          statusCode: 201,
          headers: {},
          body: jsonBytes({
            sandboxID: 'sbx-100',
            templateID: 'tpl-custom',
            envdAccessToken: 'envd-tok-1',
            domain: 'cube.local',
          }),
        }
      }
      if (req.url === 'http://127.0.0.1:30030/v2/sandboxes/sbx-100/connect') {
        return {
          statusCode: 200,
          headers: {},
          body: jsonBytes({ sandboxId: 'sbx-100' }),
        }
      }
      if (req.url.endsWith('/pause')) {
        return { statusCode: 409, headers: {}, body: new Uint8Array(0) }
      }
      if (req.method === 'DELETE') {
        return { statusCode: 404, headers: {}, body: new Uint8Array(0) }
      }
      throw new Error(`Unexpected URL: ${req.url}`)
    }

    const driver = new E2bCompatibleDriver(
      { apiKey: 'placeholder-id', template: 'tpl-default', defaultTimeoutSec: 600 },
      {
        env: { E2B_API_URL: 'http://127.0.0.1:30030/', E2B_SANDBOX_URL: 'http://127.0.0.1:30080/' },
        transport,
        now: () => 1_700_000_000_000,
      },
    )

    const created = await driver.create({ metadata: { session: 's1' } })
    expect(created).toEqual({
      id: 'sbx-100',
      driver: 'e2b',
      template: 'tpl-custom',
      domain: 'cube.local',
      envdAccessToken: 'envd-tok-1',
      createdAt: 1_700_000_000_000,
    })
    expect(JSON.parse(Buffer.from(calls[0]!.body!).toString('utf8'))).toEqual({
      templateID: 'tpl-default',
      timeout: 600,
      autoPause: false,
      metadata: { session: 's1' },
    })

    const connected = await driver.connect('sbx-100', { timeoutSec: 900 })
    expect(connected.id).toBe('sbx-100')
    expect(connected.template).toBe('tpl-default')

    await driver.pause('sbx-100')
    await driver.kill('sbx-100')
    expect(calls).toHaveLength(4)

    await expect(driver.connect('   ')).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' })
  })

  it('maps control-plane HTTP errors, malformed responses, and transport errors cleanly without secret leaks', async () => {
    const statuses: Array<[number, unknown, string]> = [
      [401, { message: 'bad auth placeholder-id' }, 'SANDBOX_AUTH_FAILED'],
      [404, { error: { message: 'missing template' } }, 'SANDBOX_NOT_FOUND'],
      [409, 'conflict text', 'SANDBOX_CONFLICT'],
      [429, { message: 'slow down' }, 'SANDBOX_RATE_LIMITED'],
      [502, { message: 'bad gateway' }, 'SANDBOX_UNAVAILABLE'],
      [504, '', 'SANDBOX_TIMEOUT'],
      [500, { message: 'boom' }, 'SANDBOX_API_ERROR'],
    ]

    for (const [statusCode, payload, expectedCode] of statuses) {
      const driver = new E2bCompatibleDriver(
        { apiKey: 'placeholder-id', template: 'tpl-1' },
        {
          transport: async () => ({
            statusCode,
            headers: {},
            body: typeof payload === 'string' ? Buffer.from(payload, 'utf8') : jsonBytes(payload),
          }),
        },
      )
      await expect(driver.create()).rejects.toSatisfy((err: unknown) => {
        expect(err).toBeInstanceOf(SandboxDriverError)
        const dErr = err as SandboxDriverError
        expect(dErr.code).toBe(expectedCode)
        expect(dErr.message).not.toContain('placeholder-id')
        return true
      })
    }

    for (const badBody of [Buffer.from('{not-json'), jsonBytes(['array']), jsonBytes({ templateID: 't' })]) {
      const driver = new E2bCompatibleDriver(
        { apiKey: 'placeholder-id', template: 'tpl-1' },
        { transport: async () => ({ statusCode: 201, headers: {}, body: badBody }) },
      )
      await expect(driver.create()).rejects.toMatchObject({ code: 'SANDBOX_PROTOCOL_ERROR' })
    }

    const netDriver = new E2bCompatibleDriver(
      { apiKey: 'placeholder-id', template: 'tpl-1' },
      { transport: async () => { throw new Error('ECONNREFUSED placeholder-id') } },
    )
    await expect(netDriver.create()).rejects.toSatisfy((err: unknown) => {
      const dErr = err as SandboxDriverError
      expect(dErr.code).toBe('SANDBOX_UNAVAILABLE')
      expect(dErr.message).not.toContain('placeholder-id')
      return true
    })
  })

  it('computes port URLs across standard domains, plaintext proxies, and URL templates', () => {
    const instance = { id: 'sbx-42', driver: 'e2b' as const, template: 'tpl', createdAt: 1 }

    const standard = new E2bCompatibleDriver({ apiKey: 'k', template: 't', domain: 'e2b.app' }, { env: {} })
    expect(standard.getPortUrl(instance, 3000)).toBe('https://3000-sbx-42.e2b.app')
    expect(() => standard.getPortUrl(instance, 0)).toThrow(/Invalid sandbox port/u)
    expect(() => standard.getPortUrl(instance, 70000)).toThrow(/Invalid sandbox port/u)

    const cubeHttp = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: 'http://127.0.0.1:30080' },
      { env: {} },
    )
    expect(cubeHttp.getPortUrl({ ...instance, domain: 'cube.internal' }, 8080)).toBe('http://8080-sbx-42.cube.internal')

    const cubeHttps = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: 'https://proxy.example.com' },
      { env: {} },
    )
    expect(cubeHttps.getPortUrl(instance, 8080)).toBe('https://8080-sbx-42.e2b.app')

    const templated = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: 'https://gw.{domain}/p/{port}/s/{sandboxId}' },
      { env: {} },
    )
    expect(templated.getPortUrl(instance, 5173)).toBe('https://gw.e2b.app/p/5173/s/sbx-42')
  })

  it('streams ConnectRPC stdout/stderr (including split UTF-8), delivers chunked stdin, and sets CubeProxy Host headers', async () => {
    const seenRequests: E2bRawHttpRequest[] = []
    const rocketBytes = Buffer.from('hello 🚀\n', 'utf8')
    const part1 = rocketBytes.subarray(0, 8) // splits 4-byte emoji mid-sequence!
    const part2 = rocketBytes.subarray(8)

    const streamBytes = concatBytes(
      encodeConnectJsonFrame({ event: { start: { pid: 777 } } }),
      encodeConnectJsonFrame({ event: { keepalive: {} } }),
      encodeConnectJsonFrame({ event: { data: { stdout: part1.toString('base64') } } }),
      encodeConnectJsonFrame({ event: { data: { stdout: part2.toString('base64'), stderr: Buffer.from('warn\n').toString('base64') } } }),
      encodeConnectJsonFrame({ event: { end: { exit_code: 0, exited: true } } }),
      connectEndFrame({}),
    )

    const transport: E2bHttpTransport = async req => {
      seenRequests.push(req)
      if (req.url.endsWith('/process.Process/Start')) {
        // Feed byte-by-byte / small slices to exercise ConnectFrameParser buffering!
        req.onChunk!(streamBytes.subarray(0, 3))
        req.onChunk!(streamBytes.subarray(3, 45))
        req.onChunk!(streamBytes.subarray(45))
        return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
      }
      return { statusCode: 200, headers: {}, body: jsonBytes({}) }
    }

    const driver = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: 'http://127.0.0.1:30080' },
      { env: {}, transport },
    )
    const instance = {
      id: 'sbx-cube',
      driver: 'e2b' as const,
      template: 't',
      domain: 'cube.local',
      envdAccessToken: 'tok-xyz',
      createdAt: 1,
    }

    const outLog: string[] = []
    const errLog: string[] = []
    const largeStdin = 'A'.repeat(70_000)
    const res = await driver.exec(instance, {
      command: 'cat',
      cwd: '/workspace',
      user: 'root',
      env: { FOO: 'bar' },
      stdin: largeStdin,
      timeoutMs: 15_000,
      onStdout: chunk => outLog.push(chunk),
      onStderr: chunk => errLog.push(chunk),
    })

    expect(res).toEqual({
      exitCode: 0,
      stdout: 'hello 🚀\n',
      stderr: 'warn\n',
      timedOut: false,
      aborted: false,
    })
    expect(outLog.join('')).toBe('hello 🚀\n')
    expect(errLog).toEqual(['warn\n'])

    const startReq = seenRequests[0]!
    expect(startReq.url).toBe('http://127.0.0.1:30080/process.Process/Start')
    expect(startReq.headers.Host).toBe('49983-sbx-cube.cube.local')
    expect(startReq.headers['E2b-Sandbox-Id']).toBe('sbx-cube')
    expect(startReq.headers['E2b-Sandbox-Port']).toBe('49983')
    expect(startReq.headers['X-Access-Token']).toBe('tok-xyz')
    expect(startReq.headers['Connect-Timeout-Ms']).toBe('15000')
    expect(startReq.headers.Authorization).toBe(`Basic ${Buffer.from('root:').toString('base64')}`)

    // 70KB stdin -> 2 SendInput chunks (64KB + remainder) + 1 CloseStdin
    expect(seenRequests.filter(r => r.url.endsWith('/SendInput'))).toHaveLength(2)
    expect(seenRequests.filter(r => r.url.endsWith('/CloseStdin'))).toHaveLength(1)
  })

  it('handles exec abort, deadline_exceeded, protocol errors, and stdin delivery failures', async () => {
    const instance = { id: 'sbx-1', driver: 'e2b' as const, template: 't', createdAt: 1 }

    // 1. Pre-aborted signal returns immediately without transport call
    const preAborted = new AbortController()
    preAborted.abort()
    const d1 = new E2bCompatibleDriver({ apiKey: 'k', template: 't' }, {
      env: {},
      transport: async () => { throw new Error('must not be called') },
    })
    expect(await d1.exec(instance, { command: 'echo 1', signal: preAborted.signal })).toEqual({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
    })

    // 2. ConnectRPC deadline_exceeded stream error -> timedOut: true + SendSignal kill
    const signalsSent: string[] = []
    const d2 = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: 'https://gw.test/{port}/{sandboxId}' },
      {
        env: {},
        transport: async req => {
          if (req.url.endsWith('/SendSignal')) {
            signalsSent.push(req.url)
            return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
          }
          req.onChunk!(concatBytes(
            encodeConnectJsonFrame({ event: { start: { pid: 99 } } }),
            connectEndFrame({ error: { code: 'deadline_exceeded', message: 'timed out' } }),
          ))
          return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
        },
      },
    )
    const timedOutRes = await d2.exec(instance, { command: 'sleep 10' })
    expect(timedOutRes).toEqual({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      aborted: false,
    })
    expect(signalsSent).toEqual(['https://gw.test/49983/sbx-1/process.Process/SendSignal'])

    // 3. ConnectRPC error mapping (unauthenticated, not_found, already_exists, resource_exhausted, unavailable, internal)
    const connectCases: Array<[string, string]> = [
      ['unauthenticated', 'SANDBOX_AUTH_FAILED'],
      ['not_found', 'SANDBOX_NOT_FOUND'],
      ['already_exists', 'SANDBOX_CONFLICT'],
      ['resource_exhausted', 'SANDBOX_RATE_LIMITED'],
      ['unavailable', 'SANDBOX_UNAVAILABLE'],
      ['internal', 'SANDBOX_API_ERROR'],
    ]
    for (const [code, expected] of connectCases) {
      const drv = new E2bCompatibleDriver({ apiKey: 'k', template: 't' }, {
        env: {},
        transport: async req => {
          req.onChunk!(connectEndFrame({ error: { code, message: 'rpc fail' } }))
          return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
        },
      })
      await expect(drv.exec(instance, { command: 'true' })).rejects.toMatchObject({ code: expected })
    }

    // 4. Compressed frame, malformed JSON frame, non-object JSON frame, missing end event, HTTP 502
    const compressed = Buffer.from([0x01, 0, 0, 0, 2, 0x7b, 0x7d])
    const badJsonFrame = Buffer.from([0x00, 0, 0, 0, 2, 0x7b, 0x21])
    const arrayJsonFrame = Buffer.from([0x00, 0, 0, 0, 2, 0x5b, 0x5d])
    const noEndStream = encodeConnectJsonFrame({ event: { start: { pid: 1 } } })

    for (const badChunk of [compressed, badJsonFrame, arrayJsonFrame, noEndStream]) {
      const drv = new E2bCompatibleDriver({ apiKey: 'k', template: 't' }, {
        env: {},
        transport: async req => {
          req.onChunk!(badChunk)
          return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
        },
      })
      await expect(drv.exec(instance, { command: 'true' })).rejects.toMatchObject({ code: 'SANDBOX_PROTOCOL_ERROR' })
    }

    const http502Drv = new E2bCompatibleDriver({ apiKey: 'k', template: 't' }, {
      env: {},
      transport: async () => ({ statusCode: 502, headers: {}, body: jsonBytes({ message: 'envd down' }) }),
    })
    await expect(http502Drv.exec(instance, { command: 'true' })).rejects.toMatchObject({ code: 'SANDBOX_UNAVAILABLE' })

    // 5. Stdin SendInput and CloseStdin failures
    for (const failRoute of ['/SendInput', '/CloseStdin']) {
      const stdinFailDrv = new E2bCompatibleDriver({ apiKey: 'k', template: 't' }, {
        env: {},
        transport: async req => {
          if (req.url.endsWith('/Start')) {
            req.onChunk!(concatBytes(
              encodeConnectJsonFrame({ event: { start: { pid: 12 } } }),
              encodeConnectJsonFrame({ event: { end: {} } }),
              connectEndFrame({}),
            ))
            return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
          }
          if (req.url.endsWith(failRoute)) {
            return { statusCode: 500, headers: {}, body: jsonBytes({ message: 'stdin broken' }) }
          }
          return { statusCode: 200, headers: {}, body: new Uint8Array(0) }
        },
      })
      await expect(stdinFailDrv.exec(instance, { command: 'cat', stdin: 'hi' })).rejects.toMatchObject({
        code: 'SANDBOX_API_ERROR',
      })
    }
  })

  it('uploads and downloads bytes via /files and exercises real nodeHttpTransport end-to-end', async () => {
    const uploadedFiles = new Map<string, Buffer>()
    let observedHostHeader = ''

    const server = http.createServer((req, res) => {
      observedHostHeader = req.headers.host ?? ''
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')

      if (url.pathname.startsWith('/hang')) {
        // Leave open to test timeout and AbortSignal cancellation
        return
      }
      if (url.pathname === '/stream-exec/process.Process/Start') {
        res.writeHead(200, {
          'Content-Type': 'application/connect+json',
          'Set-Cookie': ['a=1', 'b=2'],
        })
        const payload = concatBytes(
          encodeConnectJsonFrame({ event: { start: { pid: 55 } } }),
          encodeConnectJsonFrame({ event: { data: { stdout: Buffer.from('live-ok').toString('base64') } } }),
          encodeConnectJsonFrame({ event: { end: { exitCode: 0 } } }),
          connectEndFrame({}),
        )
        res.end(Buffer.from(payload))
        return
      }
      if (url.pathname === '/process.Process/SendSignal') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{}')
        return
      }
      if (url.pathname === '/files' && req.method === 'POST') {
        const pathParam = url.searchParams.get('path') ?? ''
        if (pathParam === '/fail') {
          res.writeHead(507, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ message: 'disk full' }))
          return
        }
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => {
          const raw = Buffer.concat(chunks)
          const marker = Buffer.from('\r\n\r\n')
          const start = raw.indexOf(marker) + marker.length
          const end = raw.lastIndexOf(Buffer.from('\r\n--'))
          uploadedFiles.set(pathParam, raw.subarray(start, end))
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify([{ name: 'f', path: pathParam, type: 'file' }]))
        })
        return
      }
      if (url.pathname === '/files' && req.method === 'GET') {
        const pathParam = url.searchParams.get('path') ?? ''
        const found = uploadedFiles.get(pathParam)
        if (!found) {
          res.writeHead(404, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ message: 'not found' }))
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
        res.end(found)
        return
      }
      res.writeHead(404)
      res.end()
    })

    await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', () => resolve()) })
    activeServers.push(server)
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${String(port)}`

    const driver = new E2bCompatibleDriver(
      {
        apiKey: 'k',
        template: 't',
        apiUrl: baseUrl,
        sandboxUrl: baseUrl,
        requestTimeoutMs: 120,
      },
      { env: {} },
    )
    const instance = { id: 'sbx-live', driver: 'e2b' as const, template: 't', domain: 'cube.dev', createdAt: 1 }

    const sample = new Uint8Array([0, 1, 2, 255, 42])
    await driver.uploadBytes(instance, '/tmp/bin.dat', sample)
    expect(observedHostHeader).toBe('49983-sbx-live.cube.dev')

    const downloaded = await driver.downloadBytes(instance, '/tmp/bin.dat')
    expect(downloaded).toEqual(sample)

    await expect(driver.uploadBytes(instance, '', sample)).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' })
    await expect(driver.downloadBytes(instance, 'bad\0path')).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' })
    await expect(driver.uploadBytes(instance, '/fail', sample)).rejects.toMatchObject({ code: 'SANDBOX_API_ERROR' })
    await expect(driver.downloadBytes(instance, '/missing')).rejects.toMatchObject({ code: 'SANDBOX_NOT_FOUND' })

    // Direct nodeHttpTransport edge cases: streaming chunk callback, onChunk error, timeout, abort, invalid URL
    const streamRes = await nodeHttpTransport({
      method: 'POST',
      url: `${baseUrl}/stream-exec/process.Process/Start`,
      headers: { Host: '49983-sbx-live.cube.dev' },
      body: encodeConnectJsonFrame({}),
    })
    expect(streamRes.statusCode).toBe(200)
    expect(streamRes.headers['set-cookie']).toBe('a=1, b=2')

    await expect(nodeHttpTransport({
      method: 'POST',
      url: `${baseUrl}/stream-exec/process.Process/Start`,
      headers: {},
      onChunk: () => { throw new Error('consumer Boom') },
    })).rejects.toThrow('consumer Boom')

    await expect(nodeHttpTransport({
      method: 'GET',
      url: '://bad-url',
      headers: {},
    })).rejects.toMatchObject({ code: 'SANDBOX_CONFIG_INVALID' })

    const preAbort = new AbortController()
    preAbort.abort()
    await expect(nodeHttpTransport({
      method: 'GET',
      url: `${baseUrl}/hang`,
      headers: {},
      signal: preAbort.signal,
    })).rejects.toThrow(/aborted/iu)

    // Mid-flight exec timeout and mid-flight exec abort over real HTTP socket
    const hangDriver = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: `${baseUrl}/hang` },
      { env: {} },
    )
    const execTimedOut = await hangDriver.exec(instance, { command: 'sleep 5', timeoutMs: 60 })
    expect(execTimedOut).toEqual({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      aborted: false,
    })

    const midAbort = new AbortController()
    setTimeout(() => midAbort.abort(), 40)
    const execAborted = await hangDriver.exec(instance, { command: 'sleep 5', signal: midAbort.signal })
    expect(execAborted).toEqual({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
    })

    // Control-plane timeout & abort mapping
    const ctrlTimeoutDriver = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', apiUrl: `${baseUrl}/hang`, requestTimeoutMs: 50 },
      { env: {} },
    )
    await expect(ctrlTimeoutDriver.pause('sbx-live')).rejects.toMatchObject({ code: 'SANDBOX_TIMEOUT' })

    const ctrlAbort = new AbortController()
    setTimeout(() => ctrlAbort.abort(), 30)
    const ctrlAbortDriver = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', apiUrl: `${baseUrl}/hang`, requestTimeoutMs: 5_000 },
      { env: {} },
    )
    await expect(ctrlAbortDriver.pause('sbx-live', ctrlAbort.signal)).rejects.toMatchObject({ code: 'SANDBOX_ABORTED' })

    // Exec raw transport failure & ECONNREFUSED on closed port
    const closedServer = http.createServer()
    await new Promise<void>(resolve => { closedServer.listen(0, '127.0.0.1', () => resolve()) })
    const closedPort = (closedServer.address() as AddressInfo).port
    await new Promise<void>(resolve => { closedServer.close(() => resolve()) })

    const deadDriver = new E2bCompatibleDriver(
      { apiKey: 'k', template: 't', sandboxUrl: `http://127.0.0.1:${String(closedPort)}` },
      { env: {} },
    )
    await expect(deadDriver.exec(instance, { command: 'echo 1' })).rejects.toMatchObject({
      code: 'SANDBOX_UNAVAILABLE',
    })
  })
})
