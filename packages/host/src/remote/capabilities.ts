/**
 * Version and feature facts for the Mayfly Host protocol. MCP server
 * configuration, health and lifecycle belong to the native `mcpManager`
 * Remote, so every composition advertises the same feature list.
 *
 * @module @ephemeral-ai/mayfly-host/remote/capabilities
 */

import type { MayflyHostCapabilities, MayflyHostFeature } from '../types.ts'
import { hostVersion, requiredDshVersion } from './version.ts'

/** Features this Host package implements in every composition. */
const MAYFLY_HOST_BASE_FEATURES: readonly MayflyHostFeature[] = [
  'mayflyConversation', 'presentTools', 'followWorkflow', 'gitStatus', 'mcpCatalog', 'toolCatalog',
  'mayflySettings', 'skillCatalog', 'retractTurn', 'modelCatalogDetails', 'defaultModel', 'authorization',
  'permissionCatalogDetails', 'providerBalance', 'settingsDocument', 'subagentTree', 'subagentStop', 'workspaceChanges',
  'workspacePath', 'mcpResources', 'stats', 'trace', 'deliveredFiles', 'btwFork', 'sandbox',
]

/**
 * The feature keys this Host composition implements, in stable order.
 * @returns the base feature keys.
 */
export function mayflyHostFeatures(): readonly MayflyHostFeature[] {
  return MAYFLY_HOST_BASE_FEATURES
}

/**
 * The capabilities this Host composition implements.
 * @returns the immutable capabilities value.
 */
export function mayflyHostCapabilities(): MayflyHostCapabilities {
  return Object.freeze({
    protocolVersion: 1,
    hostVersion,
    requiredDshVersion,
    features: Object.freeze(mayflyHostFeatures()),
  })
}
