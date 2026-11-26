/** Live local/feature discovery without retaining Host Session objects. @module @ephemeral-ai/mayfly/app/command-catalog */
import type { RemoteFeatureCommandDefinition } from './features/commands.ts'

/** Renderer-neutral command discovery data; execution stays with its owning router. */
export interface RemoteCommandDescriptor {
  readonly name: string
  readonly description: string
  readonly aliases?: readonly string[]
  readonly input?: { readonly hint: string }
  readonly group?: 'remote'
}

/** Built-in commands implemented by this Remote composition. */
export const FRONTEND_COMMANDS: readonly (RemoteCommandDescriptor & Pick<RemoteFeatureCommandDefinition, 'scope' | 'hidden'>)[] = [
  { name: 'quit', description: 'Exit Mayfly', aliases: ['q', 'exit'], scope: 'sessionless' },
  { name: 'new', description: 'Start a new session', aliases: ['clear'], input: { hint: '[preset]' }, scope: 'sessionless' },
  { name: 'sessions', description: 'List persisted sessions and switch to one (an id resumes directly)', aliases: ['resume'], input: { hint: '[<session-id>]' }, scope: 'sessionless' },
  { name: 'rename', description: 'Rename the current session (no name opens an editor)', input: { hint: '[<name>]' } },
  { name: 'fork', description: 'Fork the current session into a new one' },
  { name: 'rewind', description: 'Create a branch from an earlier user turn' },
  { name: 'host', description: 'List attached Hosts', scope: 'sessionless', group: 'remote' },
  { name: 'attach', description: 'Attach a Host URL', scope: 'sessionless', group: 'remote', input: { hint: '<host-url>' } },
  { name: 'detach', description: 'Detach the current Host without stopping it', scope: 'sessionless', group: 'remote' },
  { name: 'skills', description: 'List available skills (the # prompt invokes one)' },
  { name: 'paste', description: 'Paste a clipboard image into the prompt', scope: 'sessionless' },
  { name: 'back', description: 'Return to the previous conversation', scope: 'sessionless' },
  { name: 'close', description: 'Close the displayed side conversation', scope: 'sessionless' },
  { name: 'help', description: 'Show available commands and key bindings', scope: 'sessionless' },
  { name: 'host-status', description: 'Show current Host and Session diagnostics', scope: 'sessionless', group: 'remote' },
  { name: 'context', description: 'Show token usage and the context window' },
  { name: 'version', description: 'Show the Mayfly and harness versions', scope: 'sessionless' },
  { name: 'changelog', description: "Show the release changelog (what's new)", scope: 'sessionless' },
  { name: 'init', description: 'Analyze the codebase and write AGENTS.md', scope: 'sessionless' },
]

/** A mounted local command keeps precedence over feature and native duplicates. */
export function remoteCommandCatalog(
  hasWritableSession: boolean,
  features: readonly RemoteFeatureCommandDefinition[],
  native: readonly RemoteCommandDescriptor[] = [],
): readonly RemoteCommandDescriptor[] {
  const seen = new Set<string>()
  const commands: RemoteCommandDescriptor[] = []
  for (const command of [...FRONTEND_COMMANDS, ...features]) {
    if (!hasWritableSession && command.scope !== 'sessionless') continue
    // The start-surface plan intent is local; a selected Session advertises
    // its actual native plan command, including its message input contract.
    if (hasWritableSession && command.name === 'plan') continue
    append(command)
  }
  if (hasWritableSession) for (const command of native) append(command)
  return commands.toSorted((left, right) => left.name.localeCompare(right.name))

  function append(command: RemoteCommandDescriptor & Pick<RemoteFeatureCommandDefinition, 'hidden'>): void {
    if (seen.has(command.name)) return
    seen.add(command.name)
    const aliases = command.aliases?.filter(alias => !seen.has(alias)) ?? []
    for (const alias of aliases) seen.add(alias)
    // A hidden local route still owns admission; a lower-priority native
    // descriptor must not make it visible again under its name or aliases.
    if (command.hidden === true) return
    commands.push({
      name: command.name,
      description: command.description,
      ...aliases.length === 0 ? {} : { aliases },
      ...command.input === undefined ? {} : { input: command.input },
      ...command.group === undefined ? {} : { group: command.group },
    })
  }
}
