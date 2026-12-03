/**
 * End-to-end and unit coverage for Host `mcpManager.watch` notices, live
 * status & session visibility merge, CRUD actions, `/provider`-styled wizard,
 * `${credential:REF}` helper, probe outcomes, and narrow-width rendering.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { visibleWidth } from '@earendil-works/pi-tui'
import type { SettingsDescribeValue, SettingsNamespaceView, SettingsPathOpView } from '@deepseek-ai/dsh-api-remotes/client'
import type { McpManagedServerView } from '@deepseek-ai/dsh-mcp-manager/types'
import type { MayflyMcpCatalog } from '@ephemeral-ai/mayfly-host/types'
import type { MayflyUiActionEvent, MayflyUiEventContext, MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import type { HostClient } from '../../src/client/types.ts'
import type { RemoteBrowserOptions } from '../../src/app/panels/browser.ts'
import { mountCatalogFeature } from '../../src/app/features/catalog.ts'
import {
  discoverCandidateCredentialRefs,
  draftFromMcpEntry,
  extractCredentialRefs,
  extractServerEntryCredentialRefs,
  MCP_MANAGER_NAMESPACE,
  mountRemoteMcpWizard,
  parseArgsLines,
  parseKeyValueLines,
  readConfiguredMcpServers,
  redactMcpConfigSummary,
  toProbeOutcomeFacts,
  validateMcpTemplateSyntax,
  validateMcpUrl,
  type McpManagedServerSetting,
  type McpProbeResult,
} from '../../src/app/features/mcp-wizard.ts'
import { RemoteFeatureOperation } from '../../src/app/features/official.ts'
import {
  listPanel,
  MCP_LOCALE,
  mcpWizardNode,
  probeOutcomeNode,
  serverConfigNode,
  serverPage,
  type McpCatalogFacts,
  type McpProbeOutcomeFacts,
  type McpServerFacts,
  type McpWizardViewFacts,
} from '../../src/interaction/mcp-model.ts'
import { ADVERSARIAL, SCAN_WIDTHS, expectLinesFit } from '../core/width-scan.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'
import { taskFixture, tick, translate, good, bad } from './task-feature-fixture.ts'

const browserMock = vi.hoisted(() => vi.fn())
vi.mock('../../src/app/panels/browser.ts', () => ({ openRemoteBrowser: browserMock }))

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const stop of cleanups.splice(0).reverse()) await stop()
  vi.restoreAllMocks()
  browserMock.mockReset()
})

function eventContext(): MayflyUiEventContext {
  return {
    surfaceId: 'mcp-test',
    source: [],
    signal: new AbortController().signal,
    revision: 1,
    operationId: 'op-1',
    report: vi.fn(),
  }
}

function makeWatchStream() {
  const queue: McpManagedServerView[][] = []
  const waiters: Array<{
    resolve: (result: IteratorResult<McpManagedServerView[]>) => void
    reject: (error: unknown) => void
  }> = []
  let ended = false
  let failWith: unknown
  const dispose = vi.fn(() => {
    ended = true
    while (waiters.length > 0) waiters.shift()!.resolve({ value: undefined, done: true })
  })
  const push = (views: McpManagedServerView[]) => {
    if (ended) return
    const waiter = waiters.shift()
    if (waiter !== undefined) waiter.resolve({ value: views, done: false })
    else queue.push(views)
  }
  const fail = (error: unknown) => {
    ended = true
    const waiter = waiters.shift()
    if (waiter !== undefined) {
      waiter.reject(error)
      while (waiters.length > 0) waiters.shift()!.resolve({ value: undefined, done: true })
      return
    }
    failWith = error
  }
  const handle = {
    dispose,
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<McpManagedServerView[]>> {
          if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false })
          if (failWith !== undefined) {
            const err = failWith
            failWith = undefined
            return Promise.reject(err)
          }
          if (ended) return Promise.resolve({ value: undefined, done: true })
          return new Promise((resolve, reject) => waiters.push({ resolve, reject }))
        },
      }
    },
  }
  return { handle, push, fail, dispose }
}

interface MountedPanelRecord {
  readonly options: RemoteBrowserOptions
  readonly refresh: ReturnType<typeof vi.fn<() => void>>
  readonly close: ReturnType<typeof vi.fn<() => void>>
}

async function setupMcpFixture(options: {
  readonly selected?: boolean
  readonly writable?: boolean
  readonly includeSettingsNamespace?: boolean
  readonly includeMcpManager?: boolean
  readonly useGatewayStream?: boolean
  readonly withUiInteraction?: boolean
  readonly servers?: Record<string, McpManagedServerSetting>
  readonly extraNamespaces?: readonly SettingsNamespaceView[]
  readonly credentials?: Record<string, { configured: boolean, writable: boolean, source?: string, masked?: string }>
  readonly mcpCatalog?: MayflyMcpCatalog
} = {}) {
  const f = await taskFixture(options.selected ?? true)
  const panels: MountedPanelRecord[] = []
  browserMock.mockImplementation((_base, browserOptions: RemoteBrowserOptions) => {
    let closed = false
    const record: MountedPanelRecord = {
      options: browserOptions,
      refresh: vi.fn(),
      close: vi.fn(() => {
        if (closed) return
        closed = true
        browserOptions.signal?.removeEventListener('abort', record.close)
        browserOptions.onClosed?.()
      }),
    }
    browserOptions.signal?.addEventListener('abort', record.close, { once: true })
    panels.push(record)
    return {
      get closed() { return closed },
      refresh: record.refresh,
      close: record.close,
    }
  })

  let revision = 3
  let writable = options.writable ?? true
  const servers: Record<string, McpManagedServerSetting> = { ...(options.servers ?? {}) }
  const creds: Record<string, { configured: boolean, writable: boolean, source?: string, masked?: string }> = { ...(options.credentials ?? {}) }
  const settingsDescribe = vi.fn(async (): Promise<{ ok: true, value: SettingsDescribeValue }> => {
    const namespaces: SettingsNamespaceView[] = [
      ...(options.includeSettingsNamespace ?? true
        ? [{
            ns: MCP_MANAGER_NAMESPACE,
            revision,
            schema: { kind: 'object' } as unknown as SettingsNamespaceView['schema'],
            value: { servers: { ...servers } },
          } as unknown as SettingsNamespaceView]
        : []),
      ...(options.extraNamespaces ?? []),
    ]
    return good({ writable, hasDocument: true, namespaces })
  })
  const settingsMutate = vi.fn(async (_ns: string, ops: readonly SettingsPathOpView[], expectedRevision: number) => {
    if (expectedRevision !== revision) {
      return { ok: false as const, error: { code: 'settings/conflict', message: 'revision conflict' } }
    }
    for (const op of ops) {
      const serverKey = op.path[1]
      if (op.path[0] === 'servers' && serverKey !== undefined) {
        if (op.op === 'set') servers[serverKey] = op.value as unknown as McpManagedServerSetting
        else delete servers[serverKey]
      }
    }
    revision += 1
    return good({
      ns: MCP_MANAGER_NAMESPACE,
      revision,
      schema: { kind: 'object' } as unknown as SettingsNamespaceView['schema'],
      value: { servers: { ...servers } },
    } as unknown as SettingsNamespaceView)
  })
  const credDescribe = vi.fn(async (refs: string[]) => {
    const out: Record<string, { configured: boolean, writable: boolean, source?: string, masked?: string }> = {}
    for (const ref of refs) {
      out[ref] = creds[ref] ?? { configured: false, writable: true }
    }
    return good(out)
  })
  const credSet = vi.fn(async (ref: string, value: string) => {
    creds[ref] = { configured: true, writable: true, source: 'vault', masked: `${value.slice(0, 2)}***` }
    return good(undefined)
  })

  const watches: Array<ReturnType<typeof makeWatchStream>> = []
  const watchFn = vi.fn((signal?: AbortSignal) => {
    const stream = makeWatchStream()
    signal?.addEventListener('abort', () => stream.dispose(), { once: true })
    watches.push(stream)
    return stream.handle
  })
  const restartFn = vi.fn(async () => good(undefined))
  const probeResult: McpProbeResult = {
    ok: true,
    serverInfo: { name: 'probe-srv', version: '1.0.0' },
    toolNames: ['search', 'fetch'],
    truncated: false,
    durationMs: 42,
    closeConfirmed: true,
  }
  const probeFn = vi.fn(async () => good(probeResult))
  const capabilities = vi.fn(async () => good({
    protocolVersion: 1,
    hostVersion: '0.2.0',
    requiredDshVersion: '0.2.0',
    features: ['mcpCatalog', 'toolCatalog', 'mcpResources'],
  }))
  const mcpCatalogFn = vi.fn(async () => good(options.mcpCatalog ?? { servers: [], orphanCount: 0 }))
  const toolCatalogFn = vi.fn(async () => good({ tools: [] }))

  if (options.withUiInteraction === false) {
    vi.spyOn(f.ctx, 'get').mockImplementation((service: unknown) => (service === 'mayflyUiInteraction' ? undefined : Reflect.get(f.ctx, String(service))))
  }

  Object.assign(f.client.remote, {
    mayflyHost: { capabilities, mcpCatalog: mcpCatalogFn, toolCatalog: toolCatalogFn },
    settings: { describe: settingsDescribe, mutate: settingsMutate },
    credentials: { describe: credDescribe, set: credSet },
    ...(options.includeMcpManager ?? true
      ? { mcpManager: { watch: watchFn, restart: restartFn, probe: probeFn } }
      : {}),
    ...(options.useGatewayStream
      ? {
          $stream: (streamOptions: { open: (signal: AbortSignal) => AsyncIterable<McpManagedServerView[]> & { dispose?: () => void } }) => {
            const abort = new AbortController()
            const source = streamOptions.open(abort.signal)
            return {
              dispose: vi.fn(async () => {
                abort.abort()
                source.dispose?.()
              }),
              async *[Symbol.asyncIterator]() {
                for await (const frame of source) {
                  yield { value: frame, accept: vi.fn() }
                }
              },
            }
          },
        }
      : {}),
  })

  // Provide `hosts.active()` for sessionless `/mcp` tests.
  const mutableHosts = f.options.hosts as unknown as { active?: () => HostClient | undefined }
  mutableHosts.active = () => (f.options.hosts.list()[0])

  const stop = mountCatalogFeature(f.options)
  cleanups.push(async () => {
    stop()
    await f.dispose()
  })
  await tick()

  const latestPanel = () => panels.at(-1)!
  const act = async (event: MayflyUiActionEvent, panel = latestPanel()) =>
    await panel.options.action!(event, eventContext())
  const openMcp = async () => {
    await f.run('mcp', '')
    await tick()
    return latestPanel()
  }

  return {
    ...f,
    panels,
    watches,
    watchFn,
    restartFn,
    probeFn,
    settingsDescribe,
    settingsMutate,
    credDescribe,
    credSet,
    servers,
    setRevision: (next: number) => { revision = next },
    setWritable: (next: boolean) => { writable = next },
    latestPanel,
    act,
    openMcp,
    stop,
  }
}

function nodesOf(node: unknown, found: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(node)) {
    for (const child of node) nodesOf(child, found)
    return found
  }
  if (node === null || typeof node !== 'object') return found
  const record = node as Record<string, unknown>
  if (typeof record.kind === 'string') found.push(record)
  for (const value of Object.values(record)) nodesOf(value, found)
  return found
}

describe('MCP template, redaction, URL, and credential helpers', () => {
  it('validates ${credential:REF} templates, args, key-value lines, URLs, redaction, and candidate discovery', () => {
    expect(validateMcpTemplateSyntax('Bearer ${credential:API_TOKEN}')).toBeUndefined()
    expect(validateMcpTemplateSyntax('${bad-token}')).toBe('${bad-token}')
    expect(extractCredentialRefs('a=${credential:FIRST}&b=${credential:FIRST}&c=${credential:_SECOND_2}')).toEqual(['FIRST', '_SECOND_2'])

    expect(extractServerEntryCredentialRefs({
      transport: 'stdio',
      command: '${credential:CMD_BIN}',
      args: ['--key=${credential:ARG_KEY}'],
      cwd: '${credential:CWD_REF}',
      env: { TOKEN: '${credential:ENV_TOKEN}' },
    })).toEqual(['CMD_BIN', 'ARG_KEY', 'CWD_REF', 'ENV_TOKEN'])

    expect(extractServerEntryCredentialRefs({
      transport: 'streamable-http',
      url: 'https://example.com/${credential:PATH_REF}',
      headers: { Authorization: 'Bearer ${credential:HTTP_TOKEN}' },
    })).toEqual(['PATH_REF', 'HTTP_TOKEN'])

    expect(parseArgsLines('  -y \n\n  @mcp/server\n')).toEqual(['-y', '@mcp/server'])
    expect(parseKeyValueLines('FOO=bar=baz\n\nBAR=qux', '=')).toEqual({ ok: true, record: { FOO: 'bar=baz', BAR: 'qux' } })
    expect(parseKeyValueLines('NO_EQUALS', '=')).toEqual({ ok: false })
    expect(parseKeyValueLines('BAD KEY=1', '=')).toEqual({ ok: false })
    expect(parseKeyValueLines('Authorization: Bearer ${credential:K}\nX-Custom: v', ':')).toEqual({
      ok: true,
      record: { Authorization: 'Bearer ${credential:K}', 'X-Custom': 'v' },
    })

    expect(validateMcpUrl('https://mcp.example.com/sse?key=${credential:API_KEY}')).toBe(true)
    expect(validateMcpUrl('https://${credential:HOST}.example.com/mcp')).toBe(true)
    expect(validateMcpUrl('ftp://example.com/mcp')).toBe(false)
    expect(validateMcpUrl('not-a-url')).toBe(false)
    expect(validateMcpUrl('https://example.com/${bad}')).toBe(false)

    // Raw literal secrets MUST NEVER appear in redacted summary or rendered JSON.
    const summary = redactMcpConfigSummary({
      transport: 'stdio',
      enabled: false,
      command: 'npx',
      args: ['-y', 'server'],
      cwd: '/tmp/work',
      env: {
        RAW_SECRET: 'super-secret-plain-value',
        TOKEN: '${credential:MCP_TOKEN}',
      },
      startupTimeoutMs: 5000,
      toolCallTimeoutMs: 12000,
      closeTimeoutMs: 3000,
      reconnect: { enabled: false },
    })
    expect(JSON.stringify(summary)).not.toContain('super-secret-plain-value')
    expect(summary.envEntries).toEqual([
      { key: 'RAW_SECRET', templateRefs: [] },
      { key: 'TOKEN', templateRefs: ['MCP_TOKEN'] },
    ])

    const httpSummary = redactMcpConfigSummary({
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer raw-secret-header', 'X-Ref': '${credential:HEADER_REF}' },
    })
    expect(JSON.stringify(httpSummary)).not.toContain('raw-secret-header')
    expect(httpSummary.headerEntries).toEqual([
      { key: 'Authorization', templateRefs: [] },
      { key: 'X-Ref', templateRefs: ['HEADER_REF'] },
    ])

    expect(toProbeOutcomeFacts({
      ok: false,
      stage: 'connect',
      message: 'ECONNREFUSED',
      durationMs: 15,
      closeConfirmed: false,
      cleanupError: 'kill timed out',
    })).toEqual({
      ok: false,
      stage: 'connect',
      error: 'ECONNREFUSED',
      durationMs: 15,
      closeConfirmed: false,
      cleanupError: 'kill timed out',
    })

    const draft = draftFromMcpEntry('http', {
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer ${credential:HTTP_KEY}' },
      enabled: true,
    })
    expect(draft.transport).toBe('streamable-http')
    expect(draft.headers).toContain('Authorization: Bearer ${credential:HTTP_KEY}')
    expect(readConfiguredMcpServers({ servers: { good: { transport: 'stdio', command: 'node' }, bad: { transport: 'other' } } })).toEqual({
      good: { transport: 'stdio', command: 'node' },
    })

    const discovered = discoverCandidateCredentialRefs(
      {
        writable: true,
        hasDocument: true,
        namespaces: [
          { ns: 'mcp-manager', revision: 1, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { servers: { a: { transport: 'stdio', command: 'npx', env: { A: '${credential:FROM_MCP}' } } } } },
          { ns: 'llm', revision: 1, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { providers: [{ apiKeyEnv: 'FROM_LLM', extra: '${credential:OBJ_PROP}', count: 2, nested: ['${credential:NESTED_LLM}'] }] } },
        ],
      },
      ['EXTRA_REF', 'not valid!'],
    )
    expect(discovered).toEqual(['EXTRA_REF', 'FROM_LLM', 'FROM_MCP', 'NESTED_LLM', 'OBJ_PROP'])
    expect(discoverCandidateCredentialRefs(undefined, [])).toEqual([])
    expect(readConfiguredMcpServers(null)).toEqual({})
    expect(readConfiguredMcpServers({ servers: [] })).toEqual({})

    // Cover optional/empty field branches in `extractServerEntryCredentialRefs`, `redactMcpConfigSummary`, and `draftFromMcpEntry`.
    expect(extractServerEntryCredentialRefs({ transport: 'stdio', command: 'node' })).toEqual([])
    expect(extractServerEntryCredentialRefs({ transport: 'streamable-http', url: 'https://a.test' })).toEqual([])
    expect(redactMcpConfigSummary({ transport: 'stdio' })).toMatchObject({ transport: 'stdio', command: '', envEntries: [], enabled: true })
    expect(redactMcpConfigSummary({ transport: 'streamable-http' })).toMatchObject({ transport: 'streamable-http', url: '', headerEntries: [] })
    expect(draftFromMcpEntry('empty-stdio', { transport: 'stdio' })).toMatchObject({ name: 'empty-stdio', command: '', args: '', cwd: '', env: '' })
    expect(draftFromMcpEntry('empty-http', { transport: 'streamable-http' })).toMatchObject({ name: 'empty-http', url: '', headers: '' })
    expect(toProbeOutcomeFacts({ ok: true, toolNames: [], truncated: false, durationMs: 1, closeConfirmed: true })).toEqual({
      ok: true,
      toolNames: [],
      truncated: false,
      durationMs: 1,
      closeConfirmed: true,
    })
  })
})

describe('mcpManager.watch live notices, recovery, and lifecycle fencing', () => {
  it('emits non-blocking notices via mayflyUiInteraction on load/disconnect/credentials/cleanup failures and clears on recovery', async () => {
    const f = await setupMcpFixture({
      servers: {
        alpha: { transport: 'stdio', command: 'npx' },
        beta: { transport: 'streamable-http', url: 'https://example.com/mcp' },
      },
    })
    const stream = f.watches[0]!
    expect(f.watchFn).toHaveBeenCalledOnce()

    // Baseline load failure + waiting-credentials.
    stream.push([
      { name: 'alpha', configured: true, status: { state: 'failed', reason: 'load', lastError: 'ENOENT npx' } },
      { name: 'beta', configured: true, status: { state: 'waiting-credentials', lastError: 'Missing API_KEY' } },
    ])
    await tick()
    let records = f.ctx.mayflyUiInteraction.notificationSnapshot()
    expect(records.map(r => r.message)).toEqual([
      'MCP server "alpha" failed to load: ENOENT npx',
      'MCP server "beta" is waiting for credentials: Missing API_KEY',
    ])

    // Transition to reconnecting, gave-up, and cleanup failure; duplicate status does not duplicate records.
    stream.push([
      { name: 'alpha', configured: true, status: { state: 'reconnecting', attempt: 1, maxAttempts: 3, nextRetryAtMs: 500, lastError: 'socket reset' } },
      { name: 'beta', configured: false, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: 'hung process' } } },
    ])
    await tick()
    records = f.ctx.mayflyUiInteraction.notificationSnapshot()
    expect(records.map(r => r.message)).toEqual([
      'MCP server "alpha" disconnected: socket reset',
      'MCP server "beta" cleanup failed: hung process',
    ])

    // Transition to terminal failed ('gave-up'), then recover & remove.
    stream.push([
      { name: 'alpha', configured: true, status: { state: 'failed', reason: 'gave-up', lastError: 'max retries' } },
    ])
    await tick()
    records = f.ctx.mayflyUiInteraction.notificationSnapshot()
    expect(records.map(r => r.message)).toEqual(['MCP server "alpha" disconnected: max retries'])

    stream.push([
      { name: 'alpha', configured: true, status: { state: 'connected', toolCount: 4, connectedAt: Date.now() } },
    ])
    await tick()
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toEqual([])

    // Cleanup on detach stops watch and clears pending notices.
    stream.push([
      { name: 'alpha', configured: true, status: { state: 'failed', reason: 'reconnect-disabled', lastError: 'closed unexpectedly' } },
    ])
    await tick()
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toHaveLength(1)
    f.detach()
    await tick()
    expect(stream.dispose).toHaveBeenCalled()
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toEqual([])
  })

  it('falls back to options.notice.set when mayflyUiInteraction is absent and clears on unload/recovery', async () => {
    const f = await setupMcpFixture({
      withUiInteraction: false,
      useGatewayStream: true,
      servers: { alpha: { transport: 'stdio', command: 'npx' } },
    })
    const stream = f.watches[0]!
    stream.push([{ name: 'alpha', configured: true, status: { state: 'failed', reason: 'load', lastError: 'bad binary' } }])
    await tick()
    expect(f.options.notice.set).toHaveBeenCalledWith('MCP server "alpha" failed to load: bad binary', 'error', 'bad binary')

    stream.push([{ name: 'alpha', configured: true, status: { state: 'disabled' } }])
    await tick()
    expect(f.options.notice.set).toHaveBeenLastCalledWith('')
  })

  it('degrades gracefully when external Host rejects mcpManager.watch as unmounted', async () => {
    const f = await setupMcpFixture({
      servers: { alpha: { transport: 'stdio', command: 'npx' } },
    })
    f.watches[0]!.fail(Object.assign(new Error('Remote namespace mcpManager not found'), { code: 'not_found' }))
    await tick()
    const panel = await f.openMcp()
    const rendered = JSON.stringify(panel.options.view())
    expect(rendered).toContain('Host does not expose mcpManager; showing session tool visibility only')
  })

  it('stops and ignores late watch frames after disconnect and restarts on reconnect', async () => {
    const f = await setupMcpFixture({ servers: { alpha: { transport: 'stdio', command: 'npx' } } })
    const firstStream = f.watches[0]!
    f.setConnection('disconnected', true)
    await tick()
    expect(firstStream.dispose).toHaveBeenCalled()
    firstStream.push([{ name: 'alpha', configured: true, status: { state: 'failed', reason: 'load', lastError: 'stale' } }])
    await tick()
    expect(f.ctx.mayflyUiInteraction.notificationSnapshot()).toEqual([])

    f.reconnect()
    await tick()
    expect(f.watches).toHaveLength(2)
  })
})

describe('/mcp catalog merge, actions, and sessionless support', () => {
  it('merges settings, live mcpManager status, and session tool visibility with read-only plugin unavailableActions', async () => {
    const f = await setupMcpFixture({
      selected: false,
      servers: {
        alpha: { transport: 'stdio', command: 'npx', env: { SECRET: 'raw-env-secret', REF: '${credential:API_KEY}' } },
      },
      mcpCatalog: {
        servers: [
          { entryId: 'mcp-alpha', serverName: 'alpha', status: 'restricted', registeredCount: 3, toolsVisible: [] },
        ],
        orphanCount: 0,
      },
    })
    f.watches[0]!.push([
      { name: 'alpha', configured: true, status: { state: 'connected', toolCount: 3, connectedAt: 10 } },
      { name: 'pluginSrv', configured: true, status: { state: 'connecting', attempt: 1 } },
      { name: 'staleCleaned', configured: false, status: { state: 'failed', reason: 'cleanup', result: { closeConfirmed: false, cleanupError: 'timeout' } } },
    ])
    await tick()

    // Sessionless open works and renders merged servers without exposing raw env secrets.
    const panel = await f.openMcp()
    const view = panel.options.view()
    const serialized = JSON.stringify(view)
    expect(serialized).not.toContain('raw-env-secret')
    expect(serialized).toContain('alpha')
    expect(serialized).toContain('pluginSrv')
    expect(serialized).toContain('staleCleaned')

    const list = nodesOf(view).find(node => node.kind === 'list' && node.id === 'servers')!
    const items = list.items as Array<{ id: string, unavailableActions?: Record<string, string> }>
    const pluginRow = items.find(item => item.id === 'pluginSrv')!
    expect(pluginRow.unavailableActions).toMatchObject({
      edit: 'Managed by a plugin (read-only)',
      toggle: 'Managed by a plugin (read-only)',
      delete: 'Managed by a plugin (read-only)',
    })
    const staleRow = items.find(item => item.id === 'staleCleaned')!
    expect(staleRow.unavailableActions?.restart).toBe('Server is awaiting cleanup; restart Host')
    expect(staleRow.unavailableActions?.probe).toBe('Server is awaiting cleanup; restart Host')

    f.watches[0]!.push([
      { name: 'alpha', configured: true, status: { state: 'waiting-authorization', reason: 'missing', lastError: 'Sign in to continue' } },
    ])
    await tick()
    expect(JSON.stringify(panel.options.view())).toContain('waiting-authorization')

    // Sessionless Resources tab displays prompt cleanly instead of reading resources.
    await f.act({ kind: 'selection-accept', controlId: 'servers', selectedIds: ['alpha'], pagePath: [] })
    panel.options.observe!({ kind: 'tab-change', controlId: 'server-pages', tabId: 'resources', pagePath: [] })
    expect(JSON.stringify(panel.options.view())).toContain('Select or start a session to browse MCP resources')
  })

  it('runs toggle, restart, probe, delete, and conflict guards cleanly from /mcp', async () => {
    const f = await setupMcpFixture({
      servers: { alpha: { transport: 'stdio', command: 'npx', enabled: true } },
    })
    f.watches[0]!.push([{ name: 'alpha', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 10 } }])
    await tick()
    await f.openMcp()

    // Toggle disabled -> enabled.
    const toggle1 = await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'toggle', itemId: 'alpha', pagePath: [] })
    expect(toggle1).toMatchObject({ kind: 'completed', feedback: { severity: 'success', message: 'MCP server "alpha" disabled' } })
    expect(f.servers.alpha?.enabled).toBe(false)

    // Conflict during toggle returns friendly notice.
    f.setRevision(999)
    const conflictToggle = await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'toggle', itemId: 'alpha', pagePath: [] })
    expect(conflictToggle).toEqual({ kind: 'failed', message: 'MCP settings changed elsewhere; review before saving' })

    // Restart server (both success and error).
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'restart', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Restarted MCP server "alpha"' },
    })
    expect(f.restartFn).toHaveBeenCalledWith('alpha')

    f.restartFn.mockResolvedValueOnce(bad('restart refused') as never)
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'restart', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'restart refused',
    })

    // Probe server (success then failure outcome).
    const probeReply = await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'probe', itemId: 'alpha', pagePath: [] })
    expect(probeReply).toMatchObject({
      kind: 'completed',
      feedback: { severity: 'success', message: 'Probe of "alpha" succeeded (2 tools, 42 ms)' },
    })
    // Enter server Configuration tab to verify probeOutcomeNode rendered inside config.
    await f.act({ kind: 'selection-accept', controlId: 'servers', selectedIds: ['alpha'], pagePath: [] })
    f.latestPanel().options.observe!({ kind: 'tab-change', controlId: 'server-pages', tabId: 'config', pagePath: [] })
    expect(JSON.stringify(f.latestPanel().options.view())).toContain('Probe succeeded')

    f.probeFn.mockResolvedValueOnce(good({
      ok: false,
      stage: 'list',
      message: 'timeout listing tools',
      durationMs: 100,
      closeConfirmed: false,
    }) as never)
    const probeFailReply = await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'probe', itemId: 'alpha', pagePath: [] })
    expect(probeFailReply).toMatchObject({
      kind: 'completed',
      feedback: { severity: 'error', message: 'Probe of "alpha" failed at list: timeout listing tools' },
    })

    // Delete server returns to list view.
    const deleteReply = await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'delete', itemId: 'alpha', pagePath: [] })
    expect(deleteReply).toMatchObject({
      kind: 'completed',
      feedback: { severity: 'success', message: 'MCP server "alpha" deleted' },
    })
    expect(f.servers.alpha).toBeUndefined()
  })

  it('covers background watch $stream failures, all connection states, selection inputs, read-only/unavailable guards, and host events', async () => {
    const f = await setupMcpFixture({
      useGatewayStream: true,
      servers: {
        alpha: { transport: 'stdio', command: 'npx', enabled: true },
        disabledSrv: { transport: 'stdio', command: 'npx', enabled: false },
      },
    })
    f.watches[0]!.push([
      { name: 'alpha', configured: true, status: { state: 'connected', toolCount: 2, connectedAt: 1 } },
      { name: 'disabledSrv', configured: true, status: { state: 'disabled' } },
      { name: 'reconnSrv', configured: true, status: { state: 'reconnecting', attempt: 1, maxAttempts: 4, nextRetryAtMs: 200, lastError: '' } },
      { name: 'waitCreds', configured: false, status: { state: 'waiting-credentials', lastError: 'ignored when unconfigured' } },
      { name: 'failedUnconf', configured: false, status: { state: 'failed', reason: 'unclosed-generation' } },
      { name: 'closedSrv', configured: false, status: { state: 'closed', result: { closeConfirmed: true } } },
    ])
    await tick()
    const panel = await f.openMcp()
    const listRendered = JSON.stringify(panel.options.view())
    expect(listRendered).toContain('reconnSrv')
    expect(listRendered).toContain('closedSrv')

    // Action using real UI `inputs.selections` rather than top-level `itemId`.
    expect(await f.act({
      kind: 'activate',
      controlId: 'mcp-actions',
      actionId: 'toggle',
      pagePath: [],
      inputs: {
        actionId: 'toggle',
        draftRevision: 0,
        source: [],
        forms: [],
        selections: [{ pagePath: [], controlId: 'servers', selectedIds: ['alpha'] }],
      },
    })).toMatchObject({ kind: 'completed', feedback: { severity: 'success', message: 'MCP server "alpha" disabled' } })

    // Server not configured (`closedSrv`) blocks restart and probe cleanly.
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'restart', itemId: 'closedSrv', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Server is not active in MCP manager',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'probe', itemId: 'closedSrv', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Server is not active in MCP manager',
    })

    // Probe & mutate generic rejection error handling.
    f.probeFn.mockRejectedValueOnce(new Error('probe boom') as never)
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'probe', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'probe boom',
    })
    f.settingsMutate.mockRejectedValueOnce(new Error('disk full') as never)
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'toggle', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'disk full',
    })

    // Read-only settings refuse add/edit/toggle/delete cleanly and annotate `unavailableActions`.
    f.setWritable(false)
    await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'refresh', pagePath: [] })
    expect(JSON.stringify(panel.options.view())).toContain('Settings are read-only')
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'add', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Settings are read-only',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'edit', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Settings are read-only',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'toggle', itemId: 'alpha', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Settings are read-only',
    })

    f.setWritable(true)
    await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'refresh', pagePath: [] })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'edit', itemId: 'reconnSrv', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'Managed by a plugin (read-only)',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'edit', itemId: 'missingSrv', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'The MCP server is no longer available',
    })
    await f.act({ kind: 'selection-accept', controlId: 'servers', selectedIds: ['alpha'], pagePath: [] })
    expect(await f.act({ kind: 'activate', controlId: 'server-actions', actionId: 'delete', pagePath: [] })).toMatchObject({
      kind: 'completed',
      feedback: { severity: 'success', message: 'MCP server "alpha" deleted' },
    })
    expect(JSON.stringify(panel.options.view())).toContain('No MCP servers are declared')

    // $stream non-unavailable failure ignores error without flipping mcpManagerAvailable off; unavailable failure flips it off.
    const f2 = await setupMcpFixture({ includeMcpManager: false, servers: { a: { transport: 'stdio', command: 'npx' } } })
    await f2.openMcp()
    expect(await f2.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'restart', itemId: 'a', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'MCP manager is unavailable on this Host',
    })
    expect(await f2.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'probe', itemId: 'a', pagePath: [] })).toMatchObject({
      kind: 'failed',
      message: 'MCP manager is unavailable on this Host',
    })

    // $stream RPC unavailable failure tears down gracefully on first fixture.
    f.watches[0]!.fail(new Error('unknown namespace mcpManager'))
    await tick()
    expect(JSON.stringify(panel.options.view())).toContain('Host does not expose mcpManager')
  })

  it('covers stdio & http validation edges, timeouts, insert targets, credential guards, probe failures, conflicts, and background refresh', async () => {
    const f = await setupMcpFixture({
      servers: { existing: { transport: 'stdio', command: 'npx' } },
      credentials: { READONLY_KEY: { configured: true, writable: false }, FREE_KEY: { configured: false, writable: true } },
    })
    await f.openMcp()
    await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'add', pagePath: [] })
    const wizard = f.latestPanel()

    // Trigger `isCurrent()`, background `settings/document-updated` (same/lower rev & failure), and `credentials/reference-updated`.
    expect(wizard.options.isCurrent()).toBe(true)
    f.event('settings/document-updated', MCP_MANAGER_NAMESPACE)
    f.event('credentials/reference-updated', 'FREE_KEY')
    f.settingsDescribe.mockRejectedValueOnce(new Error('bg fail') as never)
    f.event('settings/document-updated', MCP_MANAGER_NAMESPACE)
    await tick()

    // Non-submit non-matching action returns completed cleanly.
    expect(await f.act({ kind: 'dismiss', pagePath: [] }, wizard)).toEqual({ kind: 'completed' })

    // Sync string, boolean, and number fields via value-change events.
    for (const [formId, controlId, value] of [
      ['mcp-connection-1', 'name', 'draft_srv'],
      ['mcp-connection-1', 'enabled', false],
      ['mcp-connection-1', 'command', 'uvx'],
      ['mcp-connection-1', 'args', '--help'],
      ['mcp-connection-1', 'cwd', '/work'],
      ['mcp-connection-1', 'env', 'A=1'],
      ['mcp-connection-1', 'headers', 'X-A: 1'],
      ['timeouts', 'startupTimeoutMs', 5000],
      ['timeouts', 'toolCallTimeoutMs', 6000],
      ['timeouts', 'closeTimeoutMs', 2000],
      ['timeouts', 'reconnectEnabled', false],
    ] as const) {
      wizard.options.observe!({
        kind: 'value-change',
        pagePath: [],
        formId,
        controlId,
        value,
        draftRevision: 1,
      })
    }

    // Malformed templates in stdio fields and invalid env lines.
    const badStdio = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'set', value: 'existing' },
            { id: 'command', change: 'set', value: '${badcmd}' },
            { id: 'args', change: 'set', value: '${badarg}' },
            { id: 'cwd', change: 'set', value: '${badcwd}' },
            { id: 'env', change: 'set', value: '${badenv}' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(badStdio.kind).toBe('invalid')

    // Malformed templates in streamable-http fields and invalid timeout fields.
    const badHttpTemplates = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'set', value: 'http_bad' },
            { id: 'transport', change: 'set', value: 'streamable-http' },
            { id: 'url', change: 'set', value: 'https://example.com/${badurl}' },
            { id: 'headers', change: 'set', value: 'Authorization: ${badhdr}' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(badHttpTemplates.kind).toBe('invalid')

    const badOtherTimeouts = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
            formId: 'mcp-connection-1',
            draftRevision: 1,
            fields: [
              { id: 'name', change: 'set', value: 'http_timeout' },
              { id: 'transport', change: 'set', value: 'streamable-http' },
              { id: 'url', change: 'set', value: 'https://example.com/mcp' },
              { id: 'headers', change: 'set', value: '' },
            ],
          },
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'timeouts' }],
            formId: 'timeouts',
            draftRevision: 1,
            fields: [
              { id: 'startupTimeoutMs', change: 'set', value: 1000 },
              { id: 'toolCallTimeoutMs', change: 'set', value: -1 },
              { id: 'closeTimeoutMs', change: 'set', value: 2_147_483_648 },
            ],
          },
        ],
        selections: [],
      },
    }, wizard)
    expect(badOtherTimeouts.kind).toBe('invalid')

    // Bad env syntax and duplicate name errors.
    const dupAndEnv = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'set', value: 'dup_ok' },
            { id: 'transport', change: 'set', value: 'stdio' },
            { id: 'command', change: 'set', value: 'npx' },
            { id: 'args', change: 'set', value: '' },
            { id: 'cwd', change: 'set', value: '' },
            { id: 'env', change: 'set', value: 'NOT_KV' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(dupAndEnv.kind).toBe('invalid')

    const duplicateReply = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
            formId: 'mcp-connection-1',
            draftRevision: 1,
            fields: [
              { id: 'name', change: 'set', value: 'existing' },
              { id: 'command', change: 'set', value: 'npx' },
              { id: 'env', change: 'set', value: '' },
            ],
          },
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'timeouts' }],
            formId: 'timeouts',
            draftRevision: 1,
            fields: [
              { id: 'toolCallTimeoutMs', change: 'set', value: null },
              { id: 'closeTimeoutMs', change: 'set', value: null },
            ],
          },
        ],
        selections: [],
      },
    }, wizard)
    expect(duplicateReply).toMatchObject({
      kind: 'invalid',
      errors: [{ fieldId: 'name', message: 'A server named "existing" already exists' }],
    })

    // Credential insert targets (args, command, cwd, url, unknown, missing selection) and creation validation errors.
    expect(await f.act({
      kind: 'submit',
      controlId: 'credential-insert-actions',
      pagePath: [],
      submission: { actionId: 'insert-ref', draftRevision: 1, source: [], forms: [], selections: [] },
    }, wizard)).toEqual({ kind: 'failed', message: 'Select a credential key first' })

    for (const target of ['args', 'command', 'cwd', 'url', 'url', 'env', 'env', 'headers', ''] as const) {
      expect(await f.act({
        kind: 'submit',
        controlId: 'credential-insert-actions',
        pagePath: [],
        submission: {
          actionId: 'insert-ref',
          draftRevision: 1,
          source: [],
          forms: [{
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
            formId: 'insert-credential',
            draftRevision: 1,
            fields: [
              { id: 'insertTarget', change: 'set', value: target },
              { id: 'insertEntryKey', change: 'set', value: target === 'env' ? 'MY_ENV' : target === 'headers' ? 'X-Api' : '' },
              { id: 'insertPrefix', change: 'set', value: '' },
            ],
          }],
          selections: [{ pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }], controlId: 'known-credentials', selectedIds: ['FREE_KEY'] }],
        },
      }, wizard)).toMatchObject({ kind: 'accepted' })
    }

    for (const [newKey, newSecret, expectedKind] of [
      ['', 's', 'invalid'],
      ['1bad', 's', 'invalid'],
      ['VALID_KEY', '', 'invalid'],
      ['READONLY_KEY', 'secret', 'failed'],
    ] as const) {
      const reply = await f.act({
        kind: 'submit',
        controlId: 'credential-create-actions',
        pagePath: [],
        submission: {
          actionId: 'create-credential',
          draftRevision: 1,
          source: [],
          forms: [{
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
            formId: 'new-credential-1',
            draftRevision: 1,
            fields: [
              { id: 'newKey', change: 'set', value: newKey },
              { id: 'newSecret', change: 'set', value: newSecret },
            ],
          }],
          selections: [],
        },
      }, wizard)
      expect(reply.kind).toBe(expectedKind)
    }

    // Settings read error, conflict during mutate, generic mutate error, unchanged save-probe, and probe rejection.
    const editOp = new RemoteFeatureOperation(f.options, f.client)
    mountRemoteMcpWizard(f.options, {
      operation: editOp,
      descriptor: { ns: MCP_MANAGER_NAMESPACE, revision: 3, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { servers: { existing: f.servers.existing } } } as never,
      writable: true,
      mcpManagerAvailable: true,
      mode: 'edit',
      serverName: 'existing',
      initialEntry: f.servers.existing!,
    })
    const editWizard = f.latestPanel()
    const validSaveProbe = {
      kind: 'submit' as const,
      controlId: 'mcp-wizard-actions',
      pagePath: [] as const,
      submission: {
        actionId: 'save-probe',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'unchanged' as const, value: 'existing' },
            { id: 'transport', change: 'unchanged' as const, value: 'stdio' },
            { id: 'command', change: 'unchanged' as const, value: 'npx' },
          ],
        }],
        selections: [],
      },
    }

    // Settings describe fails -> failed reply.
    f.settingsDescribe.mockRejectedValueOnce(new Error('describe fail') as never)
    expect(await f.act(validSaveProbe, editWizard)).toMatchObject({ kind: 'failed', message: 'describe fail' })

    // Missing mcp-manager namespace on save -> failed reply.
    f.settingsDescribe.mockResolvedValueOnce(good({ writable: true, hasDocument: true, namespaces: [] }) as never)
    expect(await f.act(validSaveProbe, editWizard)).toMatchObject({ kind: 'failed', message: 'MCP settings are unavailable' })

    // Mutate returns settings/conflict or generic error.
    f.settingsMutate.mockResolvedValueOnce({ ok: false as const, error: { code: 'settings/conflict', message: 'stale' } } as never)
    expect(await f.act({
      ...validSaveProbe,
      submission: {
        ...validSaveProbe.submission,
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'unchanged', value: 'existing' },
            { id: 'command', change: 'set', value: 'uvx' },
          ],
        }],
      },
    }, editWizard)).toMatchObject({ kind: 'conflict', message: 'MCP settings changed elsewhere; review before saving' })

    f.settingsMutate.mockRejectedValueOnce(new Error('save exploded') as never)
    expect(await f.act({
      ...validSaveProbe,
      submission: {
        ...validSaveProbe.submission,
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'unchanged', value: 'existing' },
            { id: 'command', change: 'set', value: 'uvx' },
          ],
        }],
      },
    }, editWizard)).toMatchObject({ kind: 'failed', message: 'save exploded' })

    // First save-probe persists default `enabled: true`; second unchanged save-probe skips settings.mutate cleanly.
    f.probeFn.mockResolvedValueOnce(good({ ok: false, stage: 'connect', message: 'refused', durationMs: 5, closeConfirmed: true }) as never)
    expect(await f.act(validSaveProbe, editWizard)).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'error', message: 'Probe of "existing" failed at connect: refused' },
    })

    f.settingsMutate.mockClear()
    f.probeFn.mockResolvedValueOnce(good({ ok: false, stage: 'connect', message: 'refused-again', durationMs: 6, closeConfirmed: true }) as never)
    expect(await f.act({
      ...validSaveProbe,
      submission: {
        ...validSaveProbe.submission,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 4 }],
      },
    }, editWizard)).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'error', message: 'Probe of "existing" failed at connect: refused-again' },
    })
    expect(f.settingsMutate).not.toHaveBeenCalled()

    f.probeFn.mockRejectedValueOnce(new Error('probe crashed') as never)
    expect(await f.act({
      ...validSaveProbe,
      submission: {
        ...validSaveProbe.submission,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 4 }],
      },
    }, editWizard)).toMatchObject({ kind: 'failed', message: 'probe crashed' })
    editOp.dispose()

    // Read-only / missing-mcpManager probe-saved error + fresh insert into empty fields + cancellation fences.
    const freshOp = new RemoteFeatureOperation(f.options, f.client)
    mountRemoteMcpWizard(f.options, {
      operation: freshOp,
      descriptor: { ns: MCP_MANAGER_NAMESPACE, revision: 3, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { servers: {} } } as never,
      writable: true,
      mcpManagerAvailable: true,
      mode: 'add',
    })
    const freshWizard = f.latestPanel()
    freshWizard.options.observe!({ kind: 'value-change', pagePath: [], controlId: 'unknown', formId: 'ignored', value: 'x', draftRevision: 1 })
    freshWizard.options.observe!({ kind: 'value-change', pagePath: [], controlId: 'transport', formId: 'mcp-connection-1', value: 'streamable-http', draftRevision: 1 })
    freshWizard.options.observe!({ kind: 'value-change', pagePath: [], controlId: 'startupTimeoutMs', formId: 'timeouts', value: null, draftRevision: 1 })
    for (const target of ['command', 'cwd', 'url', 'headers', 'other'] as const) {
      await f.act({
        kind: 'submit',
        controlId: 'credential-insert-actions',
        pagePath: [],
        submission: {
          actionId: 'insert-ref',
          draftRevision: 1,
          source: [],
          forms: [{
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
            formId: 'insert-credential',
            draftRevision: 1,
            fields: [{ id: 'insertTarget', change: 'set', value: target }],
          }],
          selections: [{ pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }], controlId: 'known-credentials', selectedIds: ['FREE_KEY'] }],
        },
      }, freshWizard)
    }
    freshOp.dispose()

    f.setWritable(false)
    const noMgrOp = new RemoteFeatureOperation(f.options, f.client)
    mountRemoteMcpWizard(f.options, {
      operation: noMgrOp,
      descriptor: { ns: MCP_MANAGER_NAMESPACE, revision: 3, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { servers: { existing: f.servers.existing } } } as never,
      writable: false,
      mcpManagerAvailable: false,
      mode: 'edit',
      serverName: 'existing',
      initialEntry: f.servers.existing!,
    })
    const noMgrWizard = f.latestPanel()
    expect(await f.act({ kind: 'activate', controlId: 'mcp-wizard-actions', actionId: 'probe-saved', pagePath: [] }, noMgrWizard)).toMatchObject({
      kind: 'failed',
      message: 'MCP manager is unavailable on this Host',
    })
    expect(await f.act({
      kind: 'submit',
      controlId: 'credential-insert-actions',
      pagePath: [],
      submission: { actionId: 'insert-ref', draftRevision: 1, source: [], forms: [], selections: [] },
    }, noMgrWizard)).toEqual({ kind: 'failed', message: 'Settings are read-only' })
    expect(await f.act({
      kind: 'submit',
      controlId: 'credential-create-actions',
      pagePath: [],
      submission: { actionId: 'create-credential', draftRevision: 1, source: [], forms: [], selections: [] },
    }, noMgrWizard)).toEqual({ kind: 'failed', message: 'Settings are read-only' })
    noMgrOp.dispose()
    expect(noMgrWizard.options.isCurrent()).toBe(false)
    noMgrWizard.options.observe!({ kind: 'value-change', pagePath: [], controlId: 'name', formId: 'mcp-connection-1', value: 'x', draftRevision: 1 })
    expect(await noMgrWizard.options.action!({ kind: 'dismiss', pagePath: [] }, eventContext())).toEqual({ kind: 'cancelled' })
    f.setWritable(true)

    // Async cancellation while settings/probe/credential promises are in flight returns `{ kind: 'cancelled' }`.
    const cancelOp = new RemoteFeatureOperation(f.options, f.client)
    mountRemoteMcpWizard(f.options, {
      operation: cancelOp,
      descriptor: { ns: MCP_MANAGER_NAMESPACE, revision: 4, schema: {} as never, autoGenerate: false, applies: 'live', secrets: [], value: { servers: { existing: f.servers.existing } } } as never,
      writable: true,
      mcpManagerAvailable: true,
      mode: 'edit',
      serverName: 'existing',
      initialEntry: f.servers.existing!,
    })
    const cancelWizard = f.latestPanel()
    const abortCtrl = new AbortController()
    const gateDescribe = Promise.withResolvers<unknown>()
    f.settingsDescribe.mockReturnValueOnce(gateDescribe.promise as never)
    const pendingSave = cancelWizard.options.action!(validSaveProbe, { ...eventContext(), signal: abortCtrl.signal })
    abortCtrl.abort()
    gateDescribe.resolve(good({ writable: true, hasDocument: true, namespaces: [] }))
    expect(await pendingSave).toEqual({ kind: 'cancelled' })

    const abortCred = new AbortController()
    const gateCred = Promise.withResolvers<unknown>()
    f.credDescribe.mockReturnValueOnce(gateCred.promise as never)
    const pendingCred = cancelWizard.options.action!({
      kind: 'submit',
      controlId: 'credential-create-actions',
      pagePath: [],
      submission: {
        actionId: 'create-credential',
        draftRevision: 1,
        source: [],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
          formId: 'new-credential-1',
          draftRevision: 1,
          fields: [
            { id: 'newKey', change: 'set', value: 'CANCEL_KEY' },
            { id: 'newSecret', change: 'set', value: 'sec' },
          ],
        }],
        selections: [],
      },
    }, { ...eventContext(), signal: abortCred.signal })
    abortCred.abort()
    gateCred.resolve(good({ CANCEL_KEY: { configured: false, writable: true } }))
    expect(await pendingCred).toEqual({ kind: 'cancelled' })
    cancelOp.dispose()
  })

  it('guards action invocations when server is missing, read-only, or settings namespace is absent', async () => {
    const f = await setupMcpFixture({
      includeSettingsNamespace: false,
      mcpCatalog: { servers: [{ entryId: 's1', serverName: 'external', status: 'synced', registeredCount: 1, toolsVisible: [] }], orphanCount: 0 },
    })
    await f.openMcp()
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'add', pagePath: [] })).toEqual({
      kind: 'failed',
      message: 'Host does not expose mcp-manager settings',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'toggle', itemId: 'missing', pagePath: [] })).toEqual({
      kind: 'failed',
      message: 'The MCP server is no longer available',
    })
    expect(await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'edit', itemId: 'external', pagePath: [] })).toEqual({
      kind: 'failed',
      message: 'Host does not expose mcp-manager settings',
    })
  })
})

describe('/provider-styled MCP wizard CRUD, credentials helper, and live probe', () => {
  it('validates fields, switches transport, writes credentials without leaking secrets, saves, and probes live', async () => {
    const f = await setupMcpFixture({
      extraNamespaces: [{
        ns: 'llm',
        revision: 1,
        schema: { kind: 'object' } as never,
        autoGenerate: false,
        applies: 'live',
        secrets: [],
        value: { providers: [{ apiKeyEnv: 'EXISTING_KEY' }] },
      }],
      credentials: { EXISTING_KEY: { configured: true, writable: true, source: 'keychain', masked: 'sk***' } },
    })
    await f.openMcp()
    // Open Add wizard via `a` action.
    await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'add', pagePath: [] }, f.latestPanel())
    expect(f.panels).toHaveLength(2)
    const wizard = f.latestPanel()

    // Invalid name + missing command returns invalid errors.
    const invalidReply = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'set', value: 'bad name!' },
            { id: 'transport', change: 'unchanged', value: 'stdio' },
            { id: 'command', change: 'set', value: '' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(invalidReply.kind).toBe('invalid')

    // Switch transport to streamable-http via observation; dynamic fields flip to URL + Headers.
    wizard.options.observe!({
      kind: 'value-change',
      pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
      controlId: 'transport',
      formId: 'mcp-connection-1',
      value: 'streamable-http',
      draftRevision: 1,
    })
    expect(JSON.stringify(wizard.options.view())).toContain('Endpoint URL')

    // Bad URL & bad header format rejected.
    const badHttp = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 1,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-1',
          draftRevision: 1,
          fields: [
            { id: 'name', change: 'set', value: 'remote_docs' },
            { id: 'transport', change: 'set', value: 'streamable-http' },
            { id: 'url', change: 'set', value: 'not-valid' },
            { id: 'headers', change: 'set', value: 'MalformedHeader' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(badHttp.kind).toBe('invalid')

    // Create a new secret credential via `create-credential` and verify secret stays out of error if set fails, then succeeds.
    f.credSet.mockRejectedValueOnce(new Error('Cannot store raw-super-secret in vault') as never)
    const credFail = await f.act({
      kind: 'submit',
      controlId: 'credential-create-actions',
      pagePath: [],
      submission: {
        actionId: 'create-credential',
        draftRevision: 1,
        source: [],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
          formId: 'new-credential-1',
          draftRevision: 1,
          fields: [
            { id: 'newKey', change: 'set', value: 'DOCS_TOKEN' },
            { id: 'newSecret', change: 'set', value: 'raw-super-secret' },
            { id: 'newTarget', change: 'set', value: 'headers' },
            { id: 'newEntryKey', change: 'set', value: 'Authorization' },
            { id: 'newPrefix', change: 'set', value: 'Bearer ' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(credFail).toMatchObject({ kind: 'failed' })
    expect((credFail as { message: string }).message).toContain('[redacted]')
    expect((credFail as { message: string }).message).not.toContain('raw-super-secret')

    const credCreated = await f.act({
      kind: 'submit',
      controlId: 'credential-create-actions',
      pagePath: [],
      submission: {
        actionId: 'create-credential',
        draftRevision: 2,
        source: [],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
          formId: 'new-credential-1',
          draftRevision: 2,
          fields: [
            { id: 'newKey', change: 'set', value: 'DOCS_TOKEN' },
            { id: 'newSecret', change: 'set', value: 'real-secret-value' },
            { id: 'newTarget', change: 'set', value: 'headers' },
            { id: 'newEntryKey', change: 'set', value: 'Authorization' },
            { id: 'newPrefix', change: 'set', value: 'Bearer ' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(credCreated).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'success', message: 'Saved secret and inserted ${credential:DOCS_TOKEN}' },
    })
    expect(f.credSet).toHaveBeenLastCalledWith('DOCS_TOKEN', 'real-secret-value')
    // Header line inserted into draft -> form version bumped to mcp-connection-2 with placeholder only!
    expect(JSON.stringify(wizard.options.view())).toContain('Authorization: Bearer ${credential:DOCS_TOKEN}')
    expect(JSON.stringify(wizard.options.view())).not.toContain('real-secret-value')

    // Invalid timeout rejected on Timeouts tab.
    const badTimeout = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save-probe',
        draftRevision: 3,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
            formId: 'mcp-connection-2',
            draftRevision: 3,
            fields: [
              { id: 'name', change: 'set', value: 'remote_docs' },
              { id: 'transport', change: 'set', value: 'streamable-http' },
              { id: 'url', change: 'set', value: 'https://docs.example.com/mcp' },
              { id: 'headers', change: 'set', value: 'Authorization: Bearer ${credential:DOCS_TOKEN}' },
            ],
          },
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'timeouts' }],
            formId: 'timeouts',
            draftRevision: 3,
            fields: [
              { id: 'startupTimeoutMs', change: 'set', value: 0 },
            ],
          },
        ],
        selections: [],
      },
    }, wizard)
    expect(badTimeout.kind).toBe('invalid')

    // Save & Probe writes config cleanly (with ${credential:DOCS_TOKEN}, never secret) and displays probe outcome.
    const saveProbeReply = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save-probe',
        draftRevision: 4,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
            formId: 'mcp-connection-2',
            draftRevision: 4,
            fields: [
              { id: 'name', change: 'set', value: 'remote_docs' },
              { id: 'transport', change: 'set', value: 'streamable-http' },
              { id: 'enabled', change: 'set', value: true },
              { id: 'url', change: 'set', value: 'https://docs.example.com/mcp' },
              { id: 'headers', change: 'set', value: 'Authorization: Bearer ${credential:DOCS_TOKEN}' },
            ],
          },
          {
            pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'timeouts' }],
            formId: 'timeouts',
            draftRevision: 4,
            fields: [
              { id: 'startupTimeoutMs', change: 'set', value: 15000 },
              { id: 'reconnectEnabled', change: 'set', value: false },
            ],
          },
        ],
        selections: [],
      },
    }, wizard)
    expect(saveProbeReply).toMatchObject({
      kind: 'accepted',
      feedback: { severity: 'success', message: 'Probe of "remote_docs" succeeded (2 tools, 42 ms)' },
    })
    expect(f.servers.remote_docs).toEqual({
      transport: 'streamable-http',
      url: 'https://docs.example.com/mcp',
      headers: { Authorization: 'Bearer ${credential:DOCS_TOKEN}' },
      enabled: true,
      startupTimeoutMs: 15000,
      reconnect: { enabled: false },
    })
    expect(f.probeFn).toHaveBeenCalledWith('remote_docs', expect.any(AbortSignal))
  })

  it('supports editing, renaming, optimistic concurrency conflict, insert-ref, and read-only probe', async () => {
    const f = await setupMcpFixture({
      servers: {
        existing: { transport: 'stdio', command: 'npx', args: ['-y', 'srv'], reconnect: { enabled: true, maxAttempts: 5 } },
      },
      credentials: { MY_KEY: { configured: true, writable: true, masked: 'mk***' } },
    })
    await f.openMcp()
    f.watches[0]!.push([{ name: 'existing', configured: true, status: { state: 'connected', toolCount: 1, connectedAt: 1 } }])
    await tick()

    await f.act({ kind: 'activate', controlId: 'mcp-actions', actionId: 'edit', itemId: 'existing', pagePath: [] })
    const wizard = f.latestPanel()

    // Insert existing credential ref into `env`.
    const inserted = await f.act({
      kind: 'submit',
      controlId: 'credential-insert-actions',
      pagePath: [],
      submission: {
        actionId: 'insert-ref',
        draftRevision: 1,
        source: [],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }],
          formId: 'insert-credential',
          draftRevision: 1,
          fields: [
            { id: 'insertTarget', change: 'set', value: 'env' },
            { id: 'insertEntryKey', change: 'set', value: '' },
            { id: 'insertPrefix', change: 'set', value: '' },
          ],
        }],
        selections: [{ pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'credentials' }], controlId: 'known-credentials', selectedIds: ['MY_KEY'] }],
      },
    }, wizard)
    expect(inserted).toMatchObject({ kind: 'accepted', feedback: { severity: 'success', message: 'Inserted ${credential:MY_KEY}' } })

    // Stale source stamp returns conflict reply without saving.
    const conflictReply = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 2,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 1 }],
        forms: [],
        selections: [],
      },
    }, wizard)
    expect(conflictReply).toMatchObject({ kind: 'conflict', message: 'MCP settings changed elsewhere; review before saving' })

    // Rename `existing` -> `renamed_srv` issues unset + set and dismisses.
    const saveRename = await f.act({
      kind: 'submit',
      controlId: 'mcp-wizard-actions',
      pagePath: [],
      submission: {
        actionId: 'save',
        draftRevision: 3,
        source: [{ resourceId: MCP_MANAGER_NAMESPACE, revision: 3 }],
        forms: [{
          pagePath: [{ controlId: 'mcp-wizard-tabs', itemId: 'connection' }],
          formId: 'mcp-connection-2',
          draftRevision: 3,
          fields: [
            { id: 'name', change: 'set', value: 'renamed_srv' },
            { id: 'transport', change: 'unchanged', value: 'stdio' },
            { id: 'command', change: 'unchanged', value: 'npx' },
            { id: 'env', change: 'set', value: 'MY_KEY=${credential:MY_KEY}' },
          ],
        }],
        selections: [],
      },
    }, wizard)
    expect(saveRename).toMatchObject({
      kind: 'accepted',
      dismiss: true,
      feedback: { severity: 'success', message: 'MCP server "renamed_srv" saved' },
    })
    expect(f.servers.existing).toBeUndefined()
    expect(f.servers.renamed_srv).toMatchObject({
      transport: 'stdio',
      command: 'npx',
      env: { MY_KEY: '${credential:MY_KEY}' },
      reconnect: { enabled: true, maxAttempts: 5 },
    })

    // Read-only wizard supports probe-saved action.
    const roOp = new RemoteFeatureOperation(f.options, f.client)
    const roPanel = mountRemoteMcpWizard(f.options, {
      operation: roOp,
      descriptor: { ns: MCP_MANAGER_NAMESPACE, revision: 4, schema: {} as never, value: { servers: { renamed_srv: f.servers.renamed_srv } } } as never,
      writable: false,
      mcpManagerAvailable: true,
      mode: 'edit',
      serverName: 'renamed_srv',
      initialEntry: f.servers.renamed_srv!,
    })
    const roProbeReply = await f.act({ kind: 'activate', controlId: 'mcp-wizard-actions', actionId: 'probe-saved', pagePath: [] }, f.latestPanel())
    expect(roProbeReply).toMatchObject({ kind: 'accepted' })
    roPanel.close()
    roOp.dispose()
  })
})

describe('MCP UI width-scan and memo verification', () => {
  it('keeps listPanel, serverPage, serverConfigNode, probeOutcomeNode, and mcpWizardNode within width in EN and ZH', () => {
    const tEn = (key: string, values?: Readonly<Record<string, string | number>>) => translate(key, values)
    const tZh = (key: string, values?: Readonly<Record<string, string | number>>) => {
      const template = MCP_LOCALE.zh[key] ?? key
      return translate(template, values)
    }
    const probeOk: McpProbeOutcomeFacts = {
      ok: true,
      durationMs: 37,
      serverInfo: { name: 'filesystem', version: '2.1.0' },
      toolNames: ['read_file', 'write_file', 'list_directory'],
      truncated: true,
      closeConfirmed: true,
    }
    const probeFail: McpProbeOutcomeFacts = {
      ok: false,
      durationMs: 500,
      stage: 'connect',
      error: 'spawn npx ENOENT',
      closeConfirmed: false,
      cleanupError: 'SIGTERM unconfirmed',
    }
    const servers: McpServerFacts[] = [
      {
        entryId: 'alpha',
        serverName: 'alpha',
        origin: 'configured',
        managed: true,
        configured: true,
        connection: { phase: 'reconnecting', attempt: 2, maxAttempts: 5, error: 'connection reset' },
        visibility: 'restricted',
        registeredCount: 3,
        toolsVisible: [{ name: 'mcp__alpha__read', description: 'Reads file. Extra.' }],
        config: {
          transport: 'stdio',
          enabled: true,
          command: 'npx',
          argsCount: 1,
          argsPreview: '@mcp/fs',
          cwd: '/tmp/workspace',
          envEntries: [{ key: 'TOKEN', templateRefs: ['MCP_TOKEN'] }],
          headerEntries: [],
          startupTimeoutMs: 10_000,
          reconnectEnabled: true,
        },
        probe: probeOk,
      },
      {
        entryId: 'plugin-beta',
        serverName: 'plugin-beta',
        origin: 'plugin',
        managed: false,
        configured: true,
        connection: { phase: 'failed', reason: 'load', error: 'missing dependency' },
        visibility: 'synced',
        registeredCount: 1,
        toolsVisible: [{ name: 'mcp__plugin-beta__ping', description: '' }],
        config: {
          transport: 'streamable-http',
          enabled: false,
          url: 'https://example.com/mcp',
          envEntries: [],
          headerEntries: [{ key: 'Authorization', templateRefs: [] }],
          toolCallTimeoutMs: 5_000,
          closeTimeoutMs: 2_000,
          reconnectEnabled: false,
        },
        probe: { ok: true, durationMs: 12, toolNames: [], closeConfirmed: true },
        unavailableActions: { edit: 'Managed by a plugin (read-only)' },
      },
      {
        entryId: 'http-empty',
        serverName: 'http-empty',
        origin: 'configured',
        managed: true,
        configured: false,
        connection: { phase: 'closed', closeConfirmed: false, cleanupError: 'hung' },
        registeredCount: 0,
        toolsVisible: [],
        config: {
          transport: 'streamable-http',
          enabled: true,
          url: '',
          envEntries: [],
          headerEntries: [],
        },
        probe: probeFail,
      },
    ]
    const catalog: McpCatalogFacts = {
      servers,
      orphanCount: 1,
      mcpManagerAvailable: true,
      writable: true,
      sessionActive: true,
      sessionCatalogAvailable: true,
    }
    const wizardFacts: McpWizardViewFacts = {
      mode: 'add',
      titleName: '',
      writable: true,
      mcpManagerAvailable: true,
      connectionFormId: 'mcp-connection-1',
      createCredentialFormId: 'new-credential-1',
      draft: draftFromMcpEntry('', undefined),
      credentials: [{ ref: 'GITHUB_TOKEN', configured: true, writable: true, source: 'vault', masked: 'gh***' }],
      probing: false,
      probeResult: probeOk,
    }

    const previousMemo = process.env.MAYFLY_UI_VERIFY_MEMO
    process.env.MAYFLY_UI_VERIFY_MEMO = '1'
    try {
      for (const t of [tEn, tZh]) {
        const nodes: MayflyUiNode[] = [
          listPanel(catalog, true, t, { lastProbe: { serverName: 'alpha', result: probeOk }, probingName: 'alpha' }),
          listPanel({ ...catalog, mcpManagerAvailable: false, writable: false, sessionCatalogError: 'boom' }, false, t, { lastProbe: { serverName: 'alpha', result: probeFail } }),
          serverPage(servers[0]!, 'tools', undefined, t, { writable: false, mcpManagerAvailable: false }),
          serverPage(servers[1]!, 'config', undefined, t, { probing: true }),
          serverPage(servers[2]!, 'resources', undefined, t, { sessionActive: false }),
          serverConfigNode(servers[1]!, t),
          serverConfigNode(servers[2]!, t),
          probeOutcomeNode(probeFail, t),
          probeOutcomeNode({ ok: false, durationMs: 10, error: 'direct failure', closeConfirmed: true }, t),
          mcpWizardNode(wizardFacts, t),
          mcpWizardNode({
            ...wizardFacts,
            mode: 'edit',
            titleName: 'remote',
            savedName: 'remote',
            writable: false,
            mcpManagerAvailable: false,
            probing: true,
            draft: draftFromMcpEntry('remote', { transport: 'streamable-http', url: 'https://example.com/mcp' }),
          }, t),
        ]
        for (const node of nodes) {
          for (const width of SCAN_WIDTHS) {
            const surface = createRealSurface(node, width, { components: probeComponents() })
            try {
              expectLinesFit('mcp-surfaces', surface.render(), width)
            } finally {
              surface.dispose()
            }
          }
        }
      }
      for (const { text } of ADVERSARIAL) {
        const node = mcpWizardNode({
          ...wizardFacts,
          titleName: text,
          draft: { ...wizardFacts.draft, name: text, command: text },
        }, tEn)
        for (const width of [20, 40, 80]) {
          const surface = createRealSurface(node, width, { components: probeComponents() })
          try {
            expect(surface.render().every(row => visibleWidth(row) <= width)).toBe(true)
          } finally {
            surface.dispose()
          }
        }
      }
    } finally {
      if (previousMemo === undefined) delete process.env.MAYFLY_UI_VERIFY_MEMO
      else process.env.MAYFLY_UI_VERIFY_MEMO = previousMemo
    }
  })
})
