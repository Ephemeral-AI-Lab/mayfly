/** Contribute sandbox tools to the native registry for eligible Agent scopes. @module */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolRegistry } from '@deepseek-ai/dsh-tools'

export function includeSandboxTools(
  ctx: Context,
  entries: readonly (readonly [ToolDefinition, (agent: Agent) => boolean])[],
): () => void {
  const visible = (scope: object | undefined): ToolDefinition[] => {
    if (scope === undefined || !('id' in scope)) return []
    return entries.filter(([, admits]) => admits(scope as Agent)).map(([tool]) => tool)
  }
  const registry: Pick<ToolRegistry, 'get' | 'getAll'> = {
    get: (name, scope) => visible(scope).find(tool => tool.name === name),
    getAll: visible,
  }
  return ctx.tools.include(registry)
}
