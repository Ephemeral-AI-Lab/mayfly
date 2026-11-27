/**
 * Decision tests for the capability handshake: the stable feature list every
 * composition advertises now that MCP health belongs to native `mcpManager`.
 * @module
 */
import { describe, expect, it } from 'vitest'
import { mayflyHostCapabilities, mayflyHostFeatures } from '../../src/remote/capabilities.ts'
import { createRequire } from 'node:module'

describe('mayflyHostFeatures', () => {
  it('advertises the base features and no retired transport-health key', () => {
    const features = mayflyHostFeatures()
    expect(features).toContain('mayflyConversation')
    expect(features).toContain('mcpCatalog')
    expect(features).toContain('mcpResources')
    expect(features).toContain('btwFork')
    expect(features).toContain('sandbox')
    expect(features).not.toContain('mcpTransportHealth')
  })

  it('keeps the feature order stable across reads', () => {
    // A client diffs capability lists; an unstable order would churn.
    expect([...mayflyHostFeatures()]).toEqual(mayflyHostFeatures())
  })
})

describe('mayflyHostCapabilities', () => {
  it('freezes the value a client caches across a reconnect', () => {
    const capabilities = mayflyHostCapabilities()
    expect(Object.isFrozen(capabilities)).toBe(true)
    expect(Object.isFrozen(capabilities.features)).toBe(true)
  })

  it('reports one protocol version and the Host build', () => {
    const manifest = createRequire(import.meta.url)('../../package.json') as { version: string, peerDependencies: Record<string, string> }
    const capabilities = mayflyHostCapabilities()
    expect(capabilities.protocolVersion).toBe(1)
    expect(capabilities.hostVersion).toBe(manifest.version)
    expect(capabilities.requiredDshVersion).toBe(manifest.peerDependencies['@deepseek-ai/dsh-agent'])
  })
})
