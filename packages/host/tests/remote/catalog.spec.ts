/**
 * Decision tests for the MCP and tool catalogs: the join of registered and
 * exact-Agent visible schemas, visibility status derivation, and the absence of
 * every connection detail the AGENTS contract names.
 * @module
 */
import { describe, expect, it } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { collectMcpCatalog, collectToolCatalog, mcpCatalog, toolCatalog } from '../../src/remote/catalog.ts'

/** One tool schema with the fields the catalog reads. */
function schema(name: string, overrides: Partial<ToolSchema> = {}): ToolSchema {
  return { name, description: `${name} description`, parameters: { type: 'object', properties: {} }, ...overrides } as ToolSchema
}

/** A context answering global and exact-Agent visible tool schemas. */
function ctx(overrides: Partial<{
  readonly global: readonly ToolSchema[]
  readonly visible: readonly ToolSchema[]
}> = {}): { readonly ctx: Context, readonly agent: Agent } {
  const agent = { id: 'session-1' } as Agent
  const context = {
    get: (): unknown => undefined,
    tools: {
      schemas: (forAgent?: Agent): readonly ToolSchema[] => forAgent === undefined
        ? overrides.global ?? []
        : overrides.visible ?? overrides.global ?? [],
    },
  } as unknown as Context
  return { ctx: context, agent }
}

describe('collectMcpCatalog', () => {
  it('preserves a genuinely absent native parameter declaration in both catalog shapes', () => {
    const { parameters: _parameters, ...withoutParameters } = schema('mcp__docs__status')
    const source = ctx({ global: [withoutParameters as ToolSchema] })
    const tools = collectToolCatalog(source.ctx, source.agent).tools
    const mcp = collectMcpCatalog(source.ctx, source.agent).servers[0]!.toolsVisible
    expect(tools[0]).toEqual({ name: 'mcp__docs__status', description: 'mcp__docs__status description' })
    expect(mcp[0]).toEqual(tools[0])
    expect(tools[0]).not.toHaveProperty('parameters')
    expect(Object.isFrozen(tools[0])).toBe(true)
  })

  it('ignores ordinary tools and counts malformed MCP names as orphans', () => {
    const { ctx: context, agent } = ctx({ global: [schema('bash'), schema('mcp__broken!')], visible: [schema('bash'), schema('mcp__broken!')] })
    expect(collectMcpCatalog(context, agent)).toEqual({ servers: [], orphanCount: 1 })
  })

  it('derives synced and restricted visibility from the exact Agent view', () => {
    const { ctx: context, agent } = ctx({
      global: [schema('mcp__docs__read'), schema('mcp__docs__write'), schema('mcp__hidden__run')],
      visible: [schema('mcp__docs__read')],
    })
    const servers = collectMcpCatalog(context, agent).servers
    expect(servers).toEqual([
      { entryId: 'docs', serverName: 'docs', status: 'synced', registeredCount: 2, toolsVisible: [expect.objectContaining({ name: 'mcp__docs__read' })] },
      { entryId: 'hidden', serverName: 'hidden', status: 'restricted', registeredCount: 1, toolsVisible: [] },
    ])
    // Visibility carries schemas only: no transport, endpoint, or connection detail crosses the DTO.
    for (const server of servers) expect(Object.keys(server).toSorted()).toEqual(['entryId', 'registeredCount', 'serverName', 'status', 'toolsVisible'])
  })

  it('rejects non-JSON tool schemas', () => {
    const invalid = ctx({ visible: [schema('broken', { parameters: { callback: () => undefined } } as never)] })
    expect(() => collectToolCatalog(invalid.ctx, invalid.agent)).toThrow('parameters are not lossless JSON')
  })

  it('sorts servers and visible tools by name and freezes the catalog', () => {
    const { ctx: context, agent } = ctx({
      global: [schema('mcp__zeta__run'), schema('mcp__alpha__run'), schema('mcp__alpha__list')],
      visible: [schema('mcp__zeta__run'), schema('mcp__alpha__run'), schema('mcp__alpha__list')],
    })
    const catalog = collectMcpCatalog(context, agent)
    expect(catalog.servers.map(server => server.serverName)).toEqual(['alpha', 'zeta'])
    expect(catalog.servers[0]?.toolsVisible.map(tool => tool.name)).toEqual(['mcp__alpha__list', 'mcp__alpha__run'])
    expect(Object.isFrozen(catalog)).toBe(true)
  })
})

describe('collectToolCatalog', () => {
  it('lists the exact Agent\'s visible tools in name order', () => {
    const { ctx: context, agent } = ctx({ visible: [schema('bash'), schema('edit')] })
    const catalog = collectToolCatalog(context, agent)
    expect(catalog.tools.map(tool => tool.name)).toEqual(['bash', 'edit'])
    expect(Object.isFrozen(catalog.tools[0])).toBe(true)
  })

  it('keeps deferLoading only where the schema declares it', () => {
    const { ctx: context, agent } = ctx({ visible: [schema('lazy', { deferLoading: true }), schema('eager')] })
    const catalog = collectToolCatalog(context, agent)
    // Name order puts 'eager' first; find by name instead of by index.
    expect(catalog.tools.find(tool => tool.name === 'lazy')).toHaveProperty('deferLoading', true)
    expect(catalog.tools.find(tool => tool.name === 'eager')).not.toHaveProperty('deferLoading')
  })
})

describe('exact scoped catalog reads', () => {
  function fixture(stale = false): Context {
    const session = { id: 's', header: { origin: 'user' } }
    const agent = { id: 's', session }
    let registered: unknown = agent
    return {
      agents: { get: () => registered }, sessions: { get: () => session }, get: () => undefined,
      tools: { schemas: () => {
        if (stale) registered = { ...agent }
        return [schema('mcp__docs__read')]
      } },
    } as unknown as Context
  }

  it('returns the exact live Agent catalogs', async () => {
    const context = fixture()
    const signal = new AbortController().signal
    await expect(mcpCatalog(context, 's' as never, signal)).resolves.toEqual({ orphanCount: 0, servers: [expect.objectContaining({ serverName: 'docs', status: 'synced' })] })
    await expect(toolCatalog(context, 's' as never, signal)).resolves.toMatchObject({ tools: [{ name: 'mcp__docs__read' }] })
  })

  it('discards synchronous native catalogs that replaced the exact Agent', async () => {
    const signal = new AbortController().signal
    await expect(mcpCatalog(fixture(true), 's' as never, signal)).rejects.toMatchObject({ code: 'mayflyHost/session-stale' })
    await expect(toolCatalog(fixture(true), 's' as never, signal)).rejects.toMatchObject({ code: 'mayflyHost/session-stale' })
  })
})
