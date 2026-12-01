/**
 * Zero-dependency E2B-compatible cloud sandbox driver speaking the E2B v2 REST
 * control plane and `envd` HTTP / ConnectRPC protocols over Node built-ins.
 *
 * Compatible with E2B Cloud, self-hosted CubeSandbox (`E2B_SANDBOX_URL` +
 * `Host` / `E2b-Sandbox-Id` routing), and third-party E2B gateways.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/e2b-driver
 */

import { Buffer } from 'node:buffer'
import * as http from 'node:http'
import * as https from 'node:https'
import { TextDecoder } from 'node:util'
import type {
  E2bDriverConfig,
  SandboxCreateOptions,
  SandboxDriver,
  SandboxDriverCapabilities,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxInstance,
  SandboxProcessSession,
  SandboxSessionStartRequest,
} from './contracts.ts'

export const DEFAULT_E2B_DOMAIN = 'e2b.app'
export const DEFAULT_E2B_TIMEOUT_SEC = 300
export const DEFAULT_E2B_REQUEST_TIMEOUT_MS = 60_000
export const ENVD_PORT = 49983
export const STDIN_CHUNK_BYTES = 256 * 1024

const HEADER_SECRET_RE = /\b(x-api-key|x-access-token|authorization)\s*[:=]\s*([^\s,;]+)/giu

const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 120_000,
})

const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: 30_000,
  maxSockets: 64,
  maxFreeSockets: 16,
  timeout: 120_000,
})

/** Public client-safe error codes emitted by `E2bCompatibleDriver`. */
export type SandboxDriverErrorCode =
  | 'SANDBOX_CONFIG_INVALID'
  | 'SANDBOX_AUTH_FAILED'
  | 'SANDBOX_NOT_FOUND'
  | 'SANDBOX_CONFLICT'
  | 'SANDBOX_RATE_LIMITED'
  | 'SANDBOX_UNAVAILABLE'
  | 'SANDBOX_TIMEOUT'
  | 'SANDBOX_ABORTED'
  | 'SANDBOX_PROTOCOL_ERROR'
  | 'SANDBOX_API_ERROR'

/** Redact explicit secrets and auth header tokens from diagnostic messages. */
export function redactSecrets(text: string, secrets: readonly (string | undefined)[] = []): string {
  let sanitized = text.replace(HEADER_SECRET_RE, '$1: [REDACTED]')
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      sanitized = sanitized.replaceAll(secret, '[REDACTED]')
    }
  }
  return sanitized
}

/** Client-safe cloud sandbox driver error guaranteed never to expose API keys. */
export class SandboxDriverError extends Error {
  readonly code: SandboxDriverErrorCode
  readonly statusCode: number | undefined

  constructor(
    code: SandboxDriverErrorCode,
    message: string,
    options?: {
      readonly statusCode?: number | undefined
      readonly secrets?: readonly (string | undefined)[] | undefined
      readonly cause?: unknown
    },
  ) {
    super(redactSecrets(message, options?.secrets), options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'SandboxDriverError'
    this.code = code
    this.statusCode = options?.statusCode
  }
}

/** Low-level HTTP request parameters supporting explicit `Host` headers. */
export interface E2bRawHttpRequest {
  readonly method: 'GET' | 'POST' | 'DELETE'
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
  readonly body?: Uint8Array | undefined
  readonly timeoutMs?: number | undefined
  readonly signal?: AbortSignal | undefined
  readonly onChunk?: ((chunk: Uint8Array) => void) | undefined
}

/** Low-level HTTP response returned by `E2bHttpTransport`. */
export interface E2bRawHttpResponse {
  readonly statusCode: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: Uint8Array
}

/** Injectable HTTP transport seam (defaults to `node:http` / `node:https`). */
export type E2bHttpTransport = (request: E2bRawHttpRequest) => Promise<E2bRawHttpResponse>

/** Optional runtime dependencies for `E2bCompatibleDriver`. */
export interface E2bDriverDependencies {
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly transport?: E2bHttpTransport
  readonly now?: () => number
}

class TransportTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Sandbox HTTP request timed out after ${String(timeoutMs)}ms`)
    this.name = 'TransportTimeoutError'
  }
}

class TransportAbortError extends Error {
  constructor() {
    super('Sandbox HTTP request was aborted')
    this.name = 'TransportAbortError'
  }
}

function isConnResetError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  const code = (err as NodeJS.ErrnoException).code
  return code === 'ECONNRESET' || /socket hang up|ECONNRESET/iu.test(err.message)
}

/** Default Node.js HTTP/HTTPS transport supporting pooled Keep-Alive, custom `Host` headers, and streaming chunks. */
export const nodeHttpTransport: E2bHttpTransport = request => {
  const sendOnce = (allowReuseRetry: boolean): Promise<E2bRawHttpResponse> => new Promise<E2bRawHttpResponse>((resolve, reject) => {
    if (request.signal?.aborted) {
      reject(new TransportAbortError())
      return
    }

    let parsedUrl: URL
    try {
      parsedUrl = new URL(request.url)
    } catch (cause) {
      reject(new SandboxDriverError('SANDBOX_CONFIG_INVALID', `Invalid sandbox request URL: ${request.url}`, { cause }))
      return
    }

    const isHttps = parsedUrl.protocol === 'https:'
    const client = isHttps ? https : http
    const agent = isHttps ? sharedHttpsAgent : sharedHttpAgent
    let settled = false
    let receivedResponse = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const cleanup = (onAbort?: () => void) => {
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      if (onAbort !== undefined && request.signal !== undefined) {
        request.signal.removeEventListener('abort', onAbort)
      }
    }

    const req = client.request(
      parsedUrl,
      {
        method: request.method,
        headers: request.headers,
        agent,
      },
      res => {
        receivedResponse = true
        const chunks: Buffer[] = []
        const normalizedHeaders: Record<string, string> = {}
        for (const [key, val] of Object.entries(res.headers)) {
          if (typeof val === 'string') normalizedHeaders[key.toLowerCase()] = val
          else if (Array.isArray(val)) normalizedHeaders[key.toLowerCase()] = val.join(', ')
        }

        res.on('data', (chunk: Buffer) => {
          if (settled) return
          if (request.onChunk !== undefined && (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300) {
            try {
              request.onChunk(chunk)
            } catch (err) {
              settled = true
              cleanup(onAbort)
              req.destroy()
              reject(err)
            }
            return
          }
          chunks.push(chunk)
        })

        res.on('end', () => {
          if (settled) return
          settled = true
          cleanup(onAbort)
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: normalizedHeaders,
            body: chunks.length === 0 ? new Uint8Array(0) : new Uint8Array(Buffer.concat(chunks)),
          })
        })

        res.on('error', err => {
          if (settled) return
          settled = true
          cleanup(onAbort)
          reject(err)
        })
      },
    )

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup(onAbort)
      req.destroy()
      reject(new TransportAbortError())
    }

    if (request.signal !== undefined) {
      request.signal.addEventListener('abort', onAbort, { once: true })
    }

    if (request.timeoutMs !== undefined && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup(onAbort)
        req.destroy()
        reject(new TransportTimeoutError(request.timeoutMs!))
      }, request.timeoutMs)
      timer.unref?.()
    }

    req.on('error', err => {
      if (settled) return
      settled = true
      cleanup(onAbort)
      if (allowReuseRetry && !receivedResponse && req.reusedSocket && isConnResetError(err)) {
        sendOnce(false).then(resolve, reject)
        return
      }
      reject(err)
    })

    if (request.body !== undefined && request.body.byteLength > 0) {
      req.write(Buffer.from(request.body.buffer, request.body.byteOffset, request.body.byteLength))
    }
    req.end()
  })

  return sendOnce(true)
}

/** Encode one JSON object into a 5-byte ConnectRPC envelope (`0x00` + uint32BE length + UTF-8 JSON). */
export function encodeConnectJsonFrame(payload: unknown): Uint8Array {
  const data = Buffer.from(JSON.stringify(payload), 'utf8')
  const frame = Buffer.allocUnsafe(5 + data.length)
  frame[0] = 0x00
  frame.writeUInt32BE(data.length, 1)
  data.copy(frame, 5)
  return new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength)
}

interface ConnectFrame {
  readonly endStream: boolean
  readonly message: Record<string, unknown>
}

class ConnectFrameParser {
  #buffer: Buffer = Buffer.alloc(0)

  push(chunk: Uint8Array, secrets: readonly (string | undefined)[]): ConnectFrame[] {
    const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
    this.#buffer = this.#buffer.length === 0 ? incoming : Buffer.concat([this.#buffer, incoming])
    const frames: ConnectFrame[] = []

    while (this.#buffer.length >= 5) {
      const flags = this.#buffer[0]!
      const length = this.#buffer.readUInt32BE(1)
      if (this.#buffer.length < 5 + length) break

      const raw = this.#buffer.subarray(5, 5 + length)
      this.#buffer = this.#buffer.subarray(5 + length)

      if ((flags & 0b01) !== 0) {
        throw new SandboxDriverError(
          'SANDBOX_PROTOCOL_ERROR',
          'Compressed ConnectRPC frames are not supported by E2bCompatibleDriver',
          { secrets },
        )
      }

      let parsed: unknown
      try {
        parsed = length === 0 ? {} : JSON.parse(raw.toString('utf8'))
      } catch (cause) {
        throw new SandboxDriverError(
          'SANDBOX_PROTOCOL_ERROR',
          'Malformed JSON in ConnectRPC envelope from envd',
          { secrets, cause },
        )
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new SandboxDriverError(
          'SANDBOX_PROTOCOL_ERROR',
          'Expected JSON object in ConnectRPC envelope from envd',
          { secrets },
        )
      }

      frames.push({
        endStream: (flags & 0b10) !== 0,
        message: parsed as Record<string, unknown>,
      })
    }

    return frames
  }

  get hasTrailingBytes(): boolean {
    return this.#buffer.length > 0
  }
}

function trimTrailingSlashes(value: string): string {
  return value.replace(/\/+$/u, '')
}

function extractBodyMessage(body: Uint8Array): string {
  if (body.byteLength === 0) return ''
  const text = Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8').trim()
  if (text.length === 0) return ''
  try {
    const parsed = JSON.parse(text) as unknown
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>
      if (typeof rec.message === 'string' && rec.message.length > 0) return rec.message
      if (rec.error !== null && typeof rec.error === 'object') {
        const errObj = rec.error as Record<string, unknown>
        if (typeof errObj.message === 'string' && errObj.message.length > 0) return errObj.message
      }
    }
  } catch {
    // Plain-text gateway body; return truncated text below.
  }
  return text.slice(0, 300)
}

function mapHttpStatusToCode(statusCode: number): SandboxDriverErrorCode {
  if (statusCode === 401 || statusCode === 403) return 'SANDBOX_AUTH_FAILED'
  if (statusCode === 404) return 'SANDBOX_NOT_FOUND'
  if (statusCode === 409) return 'SANDBOX_CONFLICT'
  if (statusCode === 429) return 'SANDBOX_RATE_LIMITED'
  if (statusCode === 502 || statusCode === 503) return 'SANDBOX_UNAVAILABLE'
  if (statusCode === 504) return 'SANDBOX_TIMEOUT'
  return 'SANDBOX_API_ERROR'
}

function mapConnectCodeToErrorCode(connectCode: string): SandboxDriverErrorCode {
  if (connectCode === 'unauthenticated' || connectCode === 'permission_denied') return 'SANDBOX_AUTH_FAILED'
  if (connectCode === 'not_found') return 'SANDBOX_NOT_FOUND'
  if (connectCode === 'already_exists' || connectCode === 'aborted') return 'SANDBOX_CONFLICT'
  if (connectCode === 'resource_exhausted') return 'SANDBOX_RATE_LIMITED'
  if (connectCode === 'unavailable') return 'SANDBOX_UNAVAILABLE'
  if (connectCode === 'deadline_exceeded') return 'SANDBOX_TIMEOUT'
  return 'SANDBOX_API_ERROR'
}

function buildMultipartSingleFile(remotePath: string, bytes: Uint8Array): {
  readonly contentType: string
  readonly body: Uint8Array
} {
  const boundary = `----MayflyE2bBoundary${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`
  const safeFilename = remotePath.replaceAll('"', '%22').replaceAll('\r', '').replaceAll('\n', '')
  const header = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeFilename}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    'utf8',
  )
  const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const payload = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const combined = Buffer.concat([header, payload, footer])
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: new Uint8Array(combined.buffer, combined.byteOffset, combined.byteLength),
  }
}

/** E2B-compatible cloud sandbox driver implementation. */
export class E2bCompatibleDriver implements SandboxDriver {
  readonly kind = 'e2b' as const
  readonly capabilities: SandboxDriverCapabilities

  readonly #apiKey: string
  readonly #template: string
  readonly #domain: string
  readonly #apiUrl: string
  readonly #sandboxUrl: string | undefined
  readonly #defaultTimeoutSec: number
  readonly #requestTimeoutMs: number
  readonly #transport: E2bHttpTransport
  readonly #now: () => number

  constructor(config: E2bDriverConfig, deps?: E2bDriverDependencies) {
    const env = deps?.env ?? process.env
    const apiKey = config.apiKey.trim()
    if (apiKey.length === 0) {
      throw new SandboxDriverError('SANDBOX_CONFIG_INVALID', 'E2B apiKey must be a non-empty string')
    }
    const template = config.template.trim()
    if (template.length === 0) {
      throw new SandboxDriverError('SANDBOX_CONFIG_INVALID', 'E2B template must be a non-empty string')
    }

    const rawDomain = (config.domain ?? env.E2B_DOMAIN ?? DEFAULT_E2B_DOMAIN).trim()
    const domain = trimTrailingSlashes(rawDomain.length > 0 ? rawDomain : DEFAULT_E2B_DOMAIN)
    const rawApiUrl = (config.apiUrl ?? env.E2B_API_URL ?? `https://api.${domain}`).trim()
    const rawSandboxUrl = (config.sandboxUrl ?? env.E2B_SANDBOX_URL ?? '').trim()

    this.#apiKey = apiKey
    this.#template = template
    this.#domain = domain
    this.#apiUrl = trimTrailingSlashes(rawApiUrl)
    this.#sandboxUrl = rawSandboxUrl.length > 0 ? trimTrailingSlashes(rawSandboxUrl) : undefined
    this.#defaultTimeoutSec = config.defaultTimeoutSec ?? DEFAULT_E2B_TIMEOUT_SEC
    this.#requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_E2B_REQUEST_TIMEOUT_MS
    this.#transport = deps?.transport ?? nodeHttpTransport
    this.#now = deps?.now ?? Date.now

    this.capabilities = Object.freeze({
      pauseResume: true,
      preservesMemoryAcrossPause: true,
      preservesFuseAcrossPause: config.preservesFuseAcrossPause ?? true,
      supportsFileTransfer: true,
    })
  }

  async create(options?: SandboxCreateOptions): Promise<SandboxInstance> {
    const template = (options?.template ?? this.#template).trim()
    const timeout = options?.timeoutSec ?? this.#defaultTimeoutSec
    const body = {
      templateID: template,
      timeout,
      autoPause: false,
      metadata: options?.metadata ?? {},
    }
    const res = await this.#controlRequest('POST', '/v2/sandboxes', body, options?.signal)
    return this.#parseSandboxInstance(res.body, template)
  }

  async connect(
    sandboxId: string,
    options?: { readonly timeoutSec?: number, readonly signal?: AbortSignal },
  ): Promise<SandboxInstance> {
    const id = this.#assertSandboxId(sandboxId)
    const body = {
      timeout: options?.timeoutSec ?? this.#defaultTimeoutSec,
    }
    const res = await this.#controlRequest(
      'POST',
      `/v2/sandboxes/${encodeURIComponent(id)}/connect`,
      body,
      options?.signal,
    )
    return this.#parseSandboxInstance(res.body, this.#template, id)
  }

  async pause(sandboxId: string, signal?: AbortSignal): Promise<void> {
    const id = this.#assertSandboxId(sandboxId)
    await this.#controlRequest(
      'POST',
      `/sandboxes/${encodeURIComponent(id)}/pause`,
      { memory: true },
      signal,
      [409],
    )
  }

  async kill(sandboxId: string, signal?: AbortSignal): Promise<void> {
    const id = this.#assertSandboxId(sandboxId)
    await this.#controlRequest(
      'DELETE',
      `/sandboxes/${encodeURIComponent(id)}`,
      undefined,
      signal,
      [404],
    )
  }

  async exec(instance: SandboxInstance, request: SandboxExecRequest): Promise<SandboxExecResult> {
    const secrets = [this.#apiKey, instance.envdAccessToken]
    if (request.signal?.aborted) {
      return Object.freeze({
        exitCode: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: true,
      })
    }

    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false })
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false })
    const stdoutChunks: string[] = []
    const stderrChunks: string[] = []

    const emitStdout = (text: string) => {
      if (text.length === 0) return
      stdoutChunks.push(text)
      request.onStdout?.(text)
    }
    const emitStderr = (text: string) => {
      if (text.length === 0) return
      stderrChunks.push(text)
      request.onStderr?.(text)
    }
    const flushDecoders = () => {
      emitStdout(stdoutDecoder.decode())
      emitStderr(stderrDecoder.decode())
    }

    const processConfig: Record<string, unknown> = {
      cmd: '/bin/bash',
      args: ['-l', '-c', request.command],
      envs: request.env ?? {},
    }
    if (request.cwd !== undefined) {
      processConfig.cwd = request.cwd
    }

    const hasStdin = request.stdin !== undefined
    const startPayload = encodeConnectJsonFrame({
      process: processConfig,
      stdin: hasStdin,
    })

    const timeoutMs = request.timeoutMs
    const extraHeaders: Record<string, string> = {
      'Content-Type': 'application/connect+json',
      'Connect-Protocol-Version': '1',
      'Connect-Accept-Encoding': 'identity',
      'Keepalive-Ping-Interval': '50',
    }
    if (timeoutMs !== undefined && timeoutMs > 0) {
      extraHeaders['Connect-Timeout-Ms'] = String(Math.max(1, Math.round(timeoutMs)))
    }
    if (request.user !== undefined && request.user.length > 0) {
      const encodedUser = Buffer.from(`${request.user}:`, 'utf8').toString('base64')
      extraHeaders.Authorization = `Basic ${encodedUser}`
    }

    const target = this.#resolveEnvdTarget(instance, '/process.Process/Start', extraHeaders)
    const parser = new ConnectFrameParser()

    let startedPid: number | null = null
    let stdinDispatched = false
    let stdinTask: Promise<void> | null = null
    let processExited = false
    let exitCode: number | null = null
    let connectStreamError: { readonly code: string, readonly message: string } | null = null

    try {
      const res = await this.#transport({
        method: 'POST',
        url: target.url,
        headers: target.headers,
        body: startPayload,
        timeoutMs,
        signal: request.signal,
        onChunk: chunk => {
          for (const frame of parser.push(chunk, secrets)) {
            if (frame.endStream) {
              const err = frame.message.error
              if (err !== null && typeof err === 'object') {
                const errObj = err as Record<string, unknown>
                connectStreamError = {
                  code: typeof errObj.code === 'string' ? errObj.code : 'unknown',
                  message: typeof errObj.message === 'string' ? errObj.message : 'ConnectRPC stream failed',
                }
              }
              continue
            }
            const ev = frame.message.event
            if (ev === null || typeof ev !== 'object') continue
            const eventObj = ev as Record<string, unknown>

            if (eventObj.start !== null && typeof eventObj.start === 'object') {
              const pidVal = (eventObj.start as Record<string, unknown>).pid
              if (typeof pidVal === 'number') {
                startedPid = pidVal
                if (hasStdin && !stdinDispatched) {
                  stdinDispatched = true
                  stdinTask = this.#deliverStdin(instance, pidVal, request.stdin!, request.user, request.signal)
                }
              }
            }

            if (eventObj.data !== null && typeof eventObj.data === 'object') {
              const dataObj = eventObj.data as Record<string, unknown>
              if (typeof dataObj.stdout === 'string' && dataObj.stdout.length > 0) {
                emitStdout(stdoutDecoder.decode(Buffer.from(dataObj.stdout, 'base64'), { stream: true }))
              }
              if (typeof dataObj.stderr === 'string' && dataObj.stderr.length > 0) {
                emitStderr(stderrDecoder.decode(Buffer.from(dataObj.stderr, 'base64'), { stream: true }))
              }
            }

            if (eventObj.end !== null && typeof eventObj.end === 'object') {
              const endObj = eventObj.end as Record<string, unknown>
              flushDecoders()
              const rawCode = endObj.exitCode ?? endObj.exit_code
              exitCode = typeof rawCode === 'number' ? rawCode : 0
              processExited = true
            }
          }
        },
      })

      if (stdinTask !== null) {
        await stdinTask
      }

      if (res.statusCode < 200 || res.statusCode >= 300) {
        flushDecoders()
        const detail = extractBodyMessage(res.body)
        throw new SandboxDriverError(
          mapHttpStatusToCode(res.statusCode),
          `envd exec HTTP ${String(res.statusCode)}${detail ? `: ${detail}` : ''}`,
          { statusCode: res.statusCode, secrets },
        )
      }

      flushDecoders()

      if (connectStreamError !== null) {
        const streamErr = connectStreamError as { readonly code: string, readonly message: string }
        if (streamErr.code === 'deadline_exceeded') {
          if (startedPid !== null) void this.#bestEffortKillPid(instance, startedPid)
          return Object.freeze({
            exitCode: null,
            stdout: stdoutChunks.join(''),
            stderr: stderrChunks.join(''),
            timedOut: true,
            aborted: false,
          })
        }
        throw new SandboxDriverError(
          mapConnectCodeToErrorCode(streamErr.code),
          `envd ConnectRPC ${streamErr.code}: ${streamErr.message}`,
          { secrets },
        )
      }

      if (parser.hasTrailingBytes || !processExited) {
        throw new SandboxDriverError(
          'SANDBOX_PROTOCOL_ERROR',
          'envd command stream ended before emitting a process end event',
          { secrets },
        )
      }

      return Object.freeze({
        exitCode,
        stdout: stdoutChunks.join(''),
        stderr: stderrChunks.join(''),
        timedOut: false,
        aborted: false,
      })
    } catch (err) {
      flushDecoders()
      if (err instanceof TransportAbortError || request.signal?.aborted) {
        if (startedPid !== null) void this.#bestEffortKillPid(instance, startedPid)
        return Object.freeze({
          exitCode: null,
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          timedOut: false,
          aborted: true,
        })
      }
      if (err instanceof TransportTimeoutError) {
        if (startedPid !== null) void this.#bestEffortKillPid(instance, startedPid)
        return Object.freeze({
          exitCode: null,
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          timedOut: true,
          aborted: false,
        })
      }
      if (err instanceof SandboxDriverError) throw err
      const rawMessage = err instanceof Error ? err.message : String(err)
      throw new SandboxDriverError(
        'SANDBOX_UNAVAILABLE',
        `Failed to execute command in sandbox ${instance.id}: ${rawMessage}`,
        { secrets, cause: err },
      )
    }
  }

  async startSession(
    instance: SandboxInstance,
    request: SandboxSessionStartRequest,
  ): Promise<SandboxProcessSession> {
    const secrets = [this.#apiKey, instance.envdAccessToken]
    if (request.signal?.aborted) {
      throw new SandboxDriverError('SANDBOX_ABORTED', 'Sandbox session start was aborted', { secrets })
    }

    const stdoutDecoder = new TextDecoder('utf-8', { fatal: false })
    const stderrDecoder = new TextDecoder('utf-8', { fatal: false })
    const emitStdout = (text: string) => {
      if (text.length > 0) request.onStdout?.(text)
    }
    const emitStderr = (text: string) => {
      if (text.length > 0) request.onStderr?.(text)
    }
    const flushDecoders = () => {
      emitStdout(stdoutDecoder.decode())
      emitStderr(stderrDecoder.decode())
    }

    const processConfig: Record<string, unknown> = {
      cmd: '/bin/bash',
      args: ['-l', '-c', request.command],
      envs: request.env ?? {},
    }
    if (request.cwd !== undefined) {
      processConfig.cwd = request.cwd
    }
    const startPayload = encodeConnectJsonFrame({
      process: processConfig,
      stdin: true,
    })

    const extraHeaders: Record<string, string> = {
      'Content-Type': 'application/connect+json',
      'Connect-Protocol-Version': '1',
      'Connect-Accept-Encoding': 'identity',
      'Keepalive-Ping-Interval': '20',
    }
    if (request.user !== undefined && request.user.length > 0) {
      extraHeaders.Authorization = `Basic ${Buffer.from(`${request.user}:`, 'utf8').toString('base64')}`
    }

    const target = this.#resolveEnvdTarget(instance, '/process.Process/Start', extraHeaders)
    const parser = new ConnectFrameParser()
    const streamController = new AbortController()

    let startedPid: number | null = null
    let isAlive = false
    let startSettled = false
    let resolveStart!: (pid: number) => void
    let rejectStart!: (err: unknown) => void
    const startPromise = new Promise<number>((resolve, reject) => {
      resolveStart = resolve
      rejectStart = reject
    })

    let resolveClosed!: () => void
    const closedPromise = new Promise<void>(resolve => {
      resolveClosed = resolve
    })

    const onStartupAbort = () => {
      if (!startSettled) {
        startSettled = true
        streamController.abort()
        rejectStart(new SandboxDriverError('SANDBOX_ABORTED', 'Sandbox session start was aborted', { secrets }))
      }
    }
    request.signal?.addEventListener('abort', onStartupAbort, { once: true })

    let connectStreamError: { readonly code: string, readonly message: string } | null = null

    void (async () => {
      try {
        const res = await this.#transport({
          method: 'POST',
          url: target.url,
          headers: target.headers,
          body: startPayload,
          signal: streamController.signal,
          onChunk: chunk => {
            for (const frame of parser.push(chunk, secrets)) {
              if (frame.endStream) {
                const err = frame.message.error
                if (err !== null && typeof err === 'object') {
                  const errObj = err as Record<string, unknown>
                  connectStreamError = {
                    code: typeof errObj.code === 'string' ? errObj.code : 'unknown',
                    message: typeof errObj.message === 'string' ? errObj.message : 'ConnectRPC stream failed',
                  }
                }
                continue
              }
              const ev = frame.message.event
              if (ev === null || typeof ev !== 'object') continue
              const eventObj = ev as Record<string, unknown>

              if (eventObj.start !== null && typeof eventObj.start === 'object') {
                const pidVal = (eventObj.start as Record<string, unknown>).pid
                if (typeof pidVal === 'number' && !startSettled) {
                  startedPid = pidVal
                  isAlive = true
                  startSettled = true
                  request.signal?.removeEventListener('abort', onStartupAbort)
                  resolveStart(pidVal)
                }
              }

              if (eventObj.data !== null && typeof eventObj.data === 'object') {
                const dataObj = eventObj.data as Record<string, unknown>
                if (typeof dataObj.stdout === 'string' && dataObj.stdout.length > 0) {
                  emitStdout(stdoutDecoder.decode(Buffer.from(dataObj.stdout, 'base64'), { stream: true }))
                }
                if (typeof dataObj.stderr === 'string' && dataObj.stderr.length > 0) {
                  emitStderr(stderrDecoder.decode(Buffer.from(dataObj.stderr, 'base64'), { stream: true }))
                }
              }

              if (eventObj.end !== null && typeof eventObj.end === 'object') {
                flushDecoders()
                isAlive = false
              }
            }
          },
        })

        flushDecoders()
        isAlive = false
        request.signal?.removeEventListener('abort', onStartupAbort)

        if (!startSettled) {
          startSettled = true
          if (res.statusCode < 200 || res.statusCode >= 300) {
            const detail = extractBodyMessage(res.body)
            rejectStart(new SandboxDriverError(
              mapHttpStatusToCode(res.statusCode),
              `envd session HTTP ${String(res.statusCode)}${detail ? `: ${detail}` : ''}`,
              { statusCode: res.statusCode, secrets },
            ))
          } else if (connectStreamError !== null) {
            const streamErr = connectStreamError as { readonly code: string, readonly message: string }
            rejectStart(new SandboxDriverError(
              mapConnectCodeToErrorCode(streamErr.code),
              `envd ConnectRPC ${streamErr.code}: ${streamErr.message}`,
              { secrets },
            ))
          } else {
            rejectStart(new SandboxDriverError(
              'SANDBOX_PROTOCOL_ERROR',
              'envd session stream ended before emitting a process start event',
              { secrets },
            ))
          }
        }
      } catch (err) {
        flushDecoders()
        isAlive = false
        request.signal?.removeEventListener('abort', onStartupAbort)
        if (!startSettled) {
          startSettled = true
          if (err instanceof SandboxDriverError) {
            rejectStart(err)
          } else if (err instanceof TransportAbortError || request.signal?.aborted) {
            rejectStart(new SandboxDriverError('SANDBOX_ABORTED', 'Sandbox session start was aborted', { secrets, cause: err }))
          } else {
            const rawMessage = err instanceof Error ? err.message : String(err)
            rejectStart(new SandboxDriverError(
              'SANDBOX_UNAVAILABLE',
              `Failed to start session in sandbox ${instance.id}: ${rawMessage}`,
              { secrets, cause: err },
            ))
          }
        }
      } finally {
        isAlive = false
        resolveClosed()
      }
    })()

    const pid = await startPromise
    let writeChain: Promise<void> = Promise.resolve()

    const enqueueWrite = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = writeChain.then(fn, fn)
      writeChain = next.then(() => undefined, () => undefined)
      return next
    }

    return {
      get pid() {
        return pid
      },
      get alive() {
        return isAlive
      },
      get closed() {
        return closedPromise
      },
      writeStdin: (data, signal) => enqueueWrite(async () => {
        if (signal?.aborted) {
          throw new SandboxDriverError('SANDBOX_ABORTED', 'Sandbox stdin write was aborted', { secrets })
        }
        if (!isAlive) {
          throw new SandboxDriverError('SANDBOX_UNAVAILABLE', `Sandbox process session ${String(pid)} is closed`, { secrets })
        }
        const rawBytes = typeof data === 'string'
          ? Buffer.from(data, 'utf8')
          : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
        try {
          await this.#sendStdinChunks(instance, pid, rawBytes, request.user, signal)
        } catch (err) {
          if (err instanceof SandboxDriverError && err.statusCode === 404) {
            isAlive = false
            streamController.abort()
          }
          throw err
        }
      }),
      closeStdin: signal => enqueueWrite(async () => {
        if (!isAlive) return
        await this.#sendCloseStdin(instance, pid, request.user, signal)
      }),
      kill: async () => {
        const wasAlive = isAlive
        isAlive = false
        streamController.abort()
        if (wasAlive || startedPid !== null) {
          await this.#bestEffortKillPid(instance, pid)
        }
      },
    }
  }

  async uploadBytes(
    instance: SandboxInstance,
    remotePath: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void> {
    this.#assertRemotePath(remotePath)
    const secrets = [this.#apiKey, instance.envdAccessToken]
    const multipart = buildMultipartSingleFile(remotePath, bytes)
    const target = this.#resolveEnvdTarget(
      instance,
      `/files?path=${encodeURIComponent(remotePath)}`,
      {
        'Content-Type': multipart.contentType,
        'Content-Length': String(multipart.body.byteLength),
      },
    )
    const res = await this.#runTransport(
      {
        method: 'POST',
        url: target.url,
        headers: target.headers,
        body: multipart.body,
        timeoutMs: this.#requestTimeoutMs,
        signal,
      },
      secrets,
    )
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const detail = extractBodyMessage(res.body)
      throw new SandboxDriverError(
        mapHttpStatusToCode(res.statusCode),
        `Sandbox file upload failed (${String(res.statusCode)})${detail ? `: ${detail}` : ''}`,
        { statusCode: res.statusCode, secrets },
      )
    }
  }

  async downloadBytes(
    instance: SandboxInstance,
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array> {
    this.#assertRemotePath(remotePath)
    const secrets = [this.#apiKey, instance.envdAccessToken]
    const target = this.#resolveEnvdTarget(
      instance,
      `/files?path=${encodeURIComponent(remotePath)}`,
      {},
    )
    const res = await this.#runTransport(
      {
        method: 'GET',
        url: target.url,
        headers: target.headers,
        timeoutMs: this.#requestTimeoutMs,
        signal,
      },
      secrets,
    )
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const detail = extractBodyMessage(res.body)
      throw new SandboxDriverError(
        mapHttpStatusToCode(res.statusCode),
        `Sandbox file download failed (${String(res.statusCode)})${detail ? `: ${detail}` : ''}`,
        { statusCode: res.statusCode, secrets },
      )
    }
    return res.body
  }

  getPortUrl(instance: SandboxInstance, port: number): string {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new SandboxDriverError('SANDBOX_CONFIG_INVALID', `Invalid sandbox port: ${String(port)}`)
    }
    const effectiveDomain = instance.domain ?? this.#domain
    if (this.#sandboxUrl !== undefined) {
      if (this.#sandboxUrl.includes('{port}') || this.#sandboxUrl.includes('{sandboxId}')) {
        return this.#sandboxUrl
          .replaceAll('{port}', String(port))
          .replaceAll('{sandboxId}', instance.id)
          .replaceAll('{domain}', effectiveDomain)
      }
      const scheme = this.#sandboxUrl.startsWith('http://') ? 'http' : 'https'
      return `${scheme}://${String(port)}-${instance.id}.${effectiveDomain}`
    }
    return `https://${String(port)}-${instance.id}.${effectiveDomain}`
  }

  #assertSandboxId(sandboxId: string): string {
    const trimmed = sandboxId.trim()
    if (trimmed.length === 0) {
      throw new SandboxDriverError('SANDBOX_CONFIG_INVALID', 'sandboxId must be a non-empty string')
    }
    return trimmed
  }

  #assertRemotePath(remotePath: string): void {
    if (remotePath.length === 0 || remotePath.includes('\0')) {
      throw new SandboxDriverError('SANDBOX_CONFIG_INVALID', 'remotePath must be a non-empty path without NUL bytes')
    }
  }

  #resolveEnvdTarget(
    instance: SandboxInstance,
    pathAndQuery: string,
    extraHeaders: Readonly<Record<string, string>>,
  ): { readonly url: string, readonly headers: Readonly<Record<string, string>> } {
    const effectiveDomain = instance.domain ?? this.#domain
    const vhost = `${String(ENVD_PORT)}-${instance.id}.${effectiveDomain}`
    const headers: Record<string, string> = {
      'E2b-Sandbox-Id': instance.id,
      'E2b-Sandbox-Port': String(ENVD_PORT),
      ...extraHeaders,
    }
    if (instance.envdAccessToken !== undefined && instance.envdAccessToken.length > 0) {
      headers['X-Access-Token'] = instance.envdAccessToken
    }

    if (this.#sandboxUrl !== undefined) {
      if (this.#sandboxUrl.includes('{port}') || this.#sandboxUrl.includes('{sandboxId}')) {
        const expanded = trimTrailingSlashes(
          this.#sandboxUrl
            .replaceAll('{port}', String(ENVD_PORT))
            .replaceAll('{sandboxId}', instance.id)
            .replaceAll('{domain}', effectiveDomain),
        )
        return { url: `${expanded}${pathAndQuery}`, headers }
      }
      headers.Host = vhost
      return { url: `${this.#sandboxUrl}${pathAndQuery}`, headers }
    }

    return {
      url: `https://${vhost}${pathAndQuery}`,
      headers,
    }
  }

  async #deliverStdin(
    instance: SandboxInstance,
    pid: number,
    stdin: string,
    user: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    await this.#sendStdinChunks(instance, pid, Buffer.from(stdin, 'utf8'), user, signal)
    await this.#sendCloseStdin(instance, pid, user, signal)
  }

  #buildStdinHeaders(user: string | undefined): Record<string, string> {
    const authHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
    }
    if (user !== undefined && user.length > 0) {
      authHeaders.Authorization = `Basic ${Buffer.from(`${user}:`, 'utf8').toString('base64')}`
    }
    return authHeaders
  }

  async #sendStdinChunks(
    instance: SandboxInstance,
    pid: number,
    rawBytes: Buffer,
    user: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (rawBytes.length === 0) return
    const secrets = [this.#apiKey, instance.envdAccessToken]
    const authHeaders = this.#buildStdinHeaders(user)

    for (let offset = 0; offset < rawBytes.length; offset += STDIN_CHUNK_BYTES) {
      const slice = rawBytes.subarray(offset, Math.min(rawBytes.length, offset + STDIN_CHUNK_BYTES))
      const sendTarget = this.#resolveEnvdTarget(instance, '/process.Process/SendInput', authHeaders)
      const bodyBytes = Buffer.from(
        JSON.stringify({
          process: { pid },
          input: { stdin: slice.toString('base64') },
        }),
        'utf8',
      )
      const sendRes = await this.#runTransport(
        {
          method: 'POST',
          url: sendTarget.url,
          headers: sendTarget.headers,
          body: new Uint8Array(bodyBytes.buffer, bodyBytes.byteOffset, bodyBytes.byteLength),
          timeoutMs: this.#requestTimeoutMs,
          signal,
        },
        secrets,
      )
      if (sendRes.statusCode < 200 || sendRes.statusCode >= 300) {
        const detail = extractBodyMessage(sendRes.body)
        throw new SandboxDriverError(
          mapHttpStatusToCode(sendRes.statusCode),
          `Failed to write stdin to pid ${String(pid)} (${String(sendRes.statusCode)})${detail ? `: ${detail}` : ''}`,
          { statusCode: sendRes.statusCode, secrets },
        )
      }
    }
  }

  async #sendCloseStdin(
    instance: SandboxInstance,
    pid: number,
    user: string | undefined,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const secrets = [this.#apiKey, instance.envdAccessToken]
    const authHeaders = this.#buildStdinHeaders(user)
    const closeTarget = this.#resolveEnvdTarget(instance, '/process.Process/CloseStdin', authHeaders)
    const closeBody = Buffer.from(JSON.stringify({ process: { pid } }), 'utf8')
    const closeRes = await this.#runTransport(
      {
        method: 'POST',
        url: closeTarget.url,
        headers: closeTarget.headers,
        body: new Uint8Array(closeBody.buffer, closeBody.byteOffset, closeBody.byteLength),
        timeoutMs: this.#requestTimeoutMs,
        signal,
      },
      secrets,
    )
    if (closeRes.statusCode < 200 || closeRes.statusCode >= 300) {
      const detail = extractBodyMessage(closeRes.body)
      throw new SandboxDriverError(
        mapHttpStatusToCode(closeRes.statusCode),
        `Failed to close stdin for pid ${String(pid)} (${String(closeRes.statusCode)})${detail ? `: ${detail}` : ''}`,
        { statusCode: closeRes.statusCode, secrets },
      )
    }
  }

  async #bestEffortKillPid(instance: SandboxInstance, pid: number): Promise<void> {
    const target = this.#resolveEnvdTarget(
      instance,
      '/process.Process/SendSignal',
      {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
      },
    )
    const body = Buffer.from(
      JSON.stringify({
        process: { pid },
        signal: 'SIGNAL_SIGKILL',
      }),
      'utf8',
    )
    try {
      await this.#transport({
        method: 'POST',
        url: target.url,
        headers: target.headers,
        body: new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        timeoutMs: 5_000,
      })
    } catch {
      // Best-effort remote process cleanup on local abort or timeout.
    }
  }

  async #controlRequest(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    jsonBody?: Record<string, unknown>,
    signal?: AbortSignal,
    tolerateStatuses: readonly number[] = [],
  ): Promise<E2bRawHttpResponse> {
    const secrets = [this.#apiKey]
    const headers: Record<string, string> = {
      'X-API-Key': this.#apiKey,
      Accept: 'application/json',
    }
    let encodedBody: Uint8Array | undefined
    if (jsonBody !== undefined) {
      const buf = Buffer.from(JSON.stringify(jsonBody), 'utf8')
      encodedBody = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
      headers['Content-Type'] = 'application/json'
      headers['Content-Length'] = String(encodedBody.byteLength)
    }

    const res = await this.#runTransport(
      {
        method,
        url: `${this.#apiUrl}${path}`,
        headers,
        body: encodedBody,
        timeoutMs: this.#requestTimeoutMs,
        signal,
      },
      secrets,
    )

    if ((res.statusCode >= 200 && res.statusCode < 300) || tolerateStatuses.includes(res.statusCode)) {
      return res
    }

    const detail = extractBodyMessage(res.body)
    throw new SandboxDriverError(
      mapHttpStatusToCode(res.statusCode),
      `E2B API ${method} ${path} failed (${String(res.statusCode)})${detail ? `: ${detail}` : ''}`,
      { statusCode: res.statusCode, secrets },
    )
  }

  async #runTransport(
    request: E2bRawHttpRequest,
    secrets: readonly (string | undefined)[],
  ): Promise<E2bRawHttpResponse> {
    try {
      return await this.#transport(request)
    } catch (err) {
      if (err instanceof SandboxDriverError) throw err
      if (err instanceof TransportAbortError || request.signal?.aborted) {
        throw new SandboxDriverError('SANDBOX_ABORTED', 'Sandbox operation was aborted', { secrets, cause: err })
      }
      if (err instanceof TransportTimeoutError) {
        throw new SandboxDriverError('SANDBOX_TIMEOUT', err.message, { secrets, cause: err })
      }
      const message = err instanceof Error ? err.message : String(err)
      throw new SandboxDriverError(
        'SANDBOX_UNAVAILABLE',
        `Sandbox transport request failed: ${message}`,
        { secrets, cause: err },
      )
    }
  }

  #parseSandboxInstance(
    body: Uint8Array,
    fallbackTemplate: string,
    fallbackId?: string,
  ): SandboxInstance {
    const secrets = [this.#apiKey]
    let parsed: unknown
    try {
      parsed = JSON.parse(Buffer.from(body.buffer, body.byteOffset, body.byteLength).toString('utf8'))
    } catch (cause) {
      throw new SandboxDriverError(
        'SANDBOX_PROTOCOL_ERROR',
        'Invalid JSON in E2B control-plane sandbox response',
        { secrets, cause },
      )
    }

    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SandboxDriverError(
        'SANDBOX_PROTOCOL_ERROR',
        'Expected JSON object in E2B control-plane sandbox response',
        { secrets },
      )
    }

    const rec = parsed as Record<string, unknown>
    const rawId = typeof rec.sandboxID === 'string'
      ? rec.sandboxID
      : typeof rec.sandboxId === 'string'
        ? rec.sandboxId
        : fallbackId
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      throw new SandboxDriverError(
        'SANDBOX_PROTOCOL_ERROR',
        'E2B control-plane response missing sandboxID',
        { secrets },
      )
    }

    const template = typeof rec.templateID === 'string' && rec.templateID.length > 0
      ? rec.templateID
      : fallbackTemplate
    const domain = typeof rec.domain === 'string' && rec.domain.length > 0
      ? rec.domain
      : undefined
    const envdAccessToken = typeof rec.envdAccessToken === 'string' && rec.envdAccessToken.length > 0
      ? rec.envdAccessToken
      : undefined

    return Object.freeze({
      id: rawId,
      driver: 'e2b',
      template,
      ...(domain !== undefined ? { domain } : {}),
      ...(envdAccessToken !== undefined ? { envdAccessToken } : {}),
      createdAt: this.#now(),
    })
  }
}
