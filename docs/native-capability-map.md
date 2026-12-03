# Native Harness capability map

This map describes the split Mayfly runtime on DeepSeek Harness
`0.2.3-alpha.3`. The immutable UI reference uses `0.2.1-rc.2`; its native values
and old process-local composition do not define the candidate's wire contract.
The Host reads native services and publishes presentation projections. The
independent TUI reads official Client snapshots and sends native Remote writes.

The authoritative sources are the Harness [reference](https://deepseek-harness.github.io/deepseek-harness/reference/),
`docs/subsystems/*.md`, and each package README. This file records only the
subset Mayfly consumes and the rules that keep it native.

## Rules

1. **Current state is native.** If a domain package publishes a
   `SessionProjectionMap` key, Mayfly reads that key; it does not fold the
   underlying events into a second domain store.
2. **Writes are native.** A Mayfly command or panel calls the owning service,
   command, or controller. It never writes `$DSH_HOME/cordis.patch.yml`, runs a
   package manager to install a plugin, or replays a preset by hand.
3. **Transcript projection belongs to the Host.** `mayflyConversation` folds
   committed session events into terminal transcript rows. Remote consumes its
   whole snapshots and overlays only the current attempt's transient output;
   it never folds a second durable transcript or domain store. Host statistics
   and trace queries also derive presentation facts from native passive reads.
4. **Presentation-only keys are Mayfly's.** `mayflyConversationFacts` holds
   phase, activity, output progress, retries, compaction/approval marks, run
   outcome, and spawn-call presentation facts that no native projection
   exposes. It must not repeat a native domain value.
5. **No private internals.** Do not read loader `FiberState` numbers, plugin
   manifests as configuration, parser prose from a native tool result, or the
   projection cache as a session list. Do not guess MCP state from numeric
   indexes.
6. **No duplicate command names.** A native command owns its name. Mayfly adds
   a different name (for example `/permissions`, `/save`) when it needs a
   terminal panel. In the TUI, `/permissions` aliases `/permission` so `/`
   autocomplete and `/help` expose one unified entry while writes still go
   through native `/permission <preset>`.
7. **Sessions are browsed natively.** `/sessions` reads the official Client
   catalog, projection reads, and Workspace registry. It never opens
   `sessionPersistence` to list sessions, consults no private projection cache,
   and never starts a migration. A `migration-required` read shows cached
   values and a notice; opening the Session is the explicit migration.
8. **Transport gaps belong to Mayfly Host.** Compose public native services
   and focused serializable Remote methods locally. Do not add capabilities
   to dsh upstream or access private native implementation details.

## Native projections

| Key | Package | Mayfly consumer |
|---|---|---|
| `title` | `@deepseek-ai/dsh-session-title` | banner, transcript header, sessions list |
| `goal` | `@deepseek-ai/dsh-goal` | Goal item |
| `todos` | `@deepseek-ai/dsh-tool-todo` | Todo item |
| `plan` | `@deepseek-ai/dsh-plan-mode` | mode status, plan questions |
| `permissions` | `@deepseek-ai/dsh-permission-presets` | mode status, permissions panel |
| `userQuestions` | `@deepseek-ai/dsh-user-questions` | question panel |
| `subagentCatalog` | `@deepseek-ai/dsh-subagent` | native descendant catalog behind Host `subagentTree` |
| `subagent` | `@deepseek-ai/dsh-subagent` | child identity and mode |
| `subagentTiming` | `@deepseek-ai/dsh-subagent` | Agents timing and activity |
| `modelSelection` | `@deepseek-ai/dsh-agent` | model status, banner, sessions list; selection writes use Session Controller |
| `workingDirectory` | `@deepseek-ai/dsh-working-directory` | cwd/git status, file mentions, skills, deliverables |
| `sessionStats` | `@deepseek-ai/dsh-session-stats` | status, `/context`, sessions detail |
| `tokenUsage` | `@deepseek-ai/dsh-token-meter` | context status, sessions list |
| `contextPressure` | `@deepseek-ai/dsh-token-meter` | context status, notices |
| `contextBreakdown` | `@deepseek-ai/dsh-token-meter` | `/context` composition |
| `sessionListMetadata` | `@deepseek-ai/dsh-api-session-controller` | sessions list last-prompt time |
| `agentPreset` | `@deepseek-ai/dsh-agent-preset-registry` | preset display |
| `inbox` | `@deepseek-ai/dsh-agent-loop` | queued prompts and question replies |
| `imageLimits` | `@deepseek-ai/dsh-api-session-controller` | prompt image admission |
| `turnOutline` | `@deepseek-ai/dsh-session-turn-outline` | status and pane surfaces |
| `agentTeam` | `@deepseek-ai/dsh-agent-team` | Team view, `/team` browser, and `/model` root-only team toggle |

Host plugins read with `ctx.sessionProjections.snapshot(session, keys)`,
`stateOf` for host-only state, and `onChanged` for subscriptions. A session
summary from `ctx.sessionController.list()` may carry the same projections as
hints. For cold or remote sessions use
`ctx.sessionController.projections({ sessionId })`; it returns a `sequenced`
read or `migration-required` cached hints, and never starts migration.
Remote reads the corresponding official Client projection faces and catalog
snapshots. A passive `remote.session.projections({ sessionId })` reads complete
child facts without retaining a Session or activating an Agent; a previously
ready Client catalog entry alone does not establish that later child facts
have refreshed.

The `workingDirectory` projection is the directory every current operation
uses. `Session.header.cwd` is the immutable original project identity used by
workspace membership, archive grouping, and permission roots; it is a
fallback only when no working-directory service is composed.

## Native services and controllers

| Capability | Service | Mayfly use |
|---|---|---|
| Session lifecycle | `ctx.sessionController` | create/prompt/cancel/fork/rename/page/follow/projections/selectModel |
| Session registry | `ctx.sessions` | live Session list; `flush` before a durable `/save` read |
| Agents | `ctx.agents` | exact live Agent lookup only |
| Agent presets | `ctx.agentPresets` | `composedPreset()` for `mayfly-cloud` cloud sandbox auto-binding and managed-preset policy (`mayfly-standard`, `mayfly-cloud`) |
| Tools | `ctx.tools` | schemas/get/execute for the exact Agent |
| System prompt | `ctx.systemPrompt` | `section` and `context` contributions for `mayfly-cloud` CoW Swarm/branch guidance and managed-preset tool guidance |
| Commands | `ctx.commands` | register Mayfly-only names; execute native commands |
| Approvals | `approval/request` event | answer through the decision card; no parallel approval store |
| Questions | `ctx.userQuestions` | typed `remote.userQuestions.attachWait` (timed foreground claim stream) and `answer`; read projection |
| Plan | `ctx.planMode` / `/plan` | display projection; write through service/command |
| Goal | `ctx.goals` / `/goal` | display projection; write through service/command; Host `MayflyToolPolicyCoordinator` reads active goal state and disarms an armed goal on Plan mode entry |
| Jobs | `ctx.jobs` | list/get/readAt/kill; durable `job/registered`/`job/settled` |
| Subagents | `ctx.subagents` | `startActivation`, `listChildren`/`listDescendants`, `interruptByUser` (`i` in `/agents` and Agents view), catalog/control |
| Agent Teams | `ctx.agentTeams` | `remote.agentTeams.setEnabled` (root-only toggle in `/model`, `/mode`, `/team on\|off`, `/team`, and headless `--team`), `agentTeam` projection (merged into `mayfly.view.agents`, `/team`), and `ctx.agentTeams.isEnabled` checked in Host `mayflySandbox` for Swarm ↔ Agent Teams mutual exclusion on non-managed presets |
| Schedule | `ctx.schedule` | `catalog`, `list`, `create`, `edit`, `run`, `history`, `deleteInactive`, `deliveryLimits`, `schedule/changed` (`/schedule` `This session`/`All tasks` + `mayfly.view.schedule`) |
| Settings | `ctx.settings` / `ctx.settingsController` | describe/mutate; `session-log-deepseek` consent labels; atomic `subagent-model-selection-settings` (`enabled` + `allowedModels`); never patch YAML |
| Web providers | `ctx.web` | `remote.web.listProviders()` + `web/providers-changed` dynamic choices in `/settings` |
| Models | `ctx.llm` / `ctx.agentDefaultModel` | catalog/defaults; selection through the controller |
| Credentials/account | `ctx.credentials*`, `ctx.authorization`, `ctx.deepseekAccount` | sign-in UI and redacted views |
| Skills | `ctx.skills` | list/snapshot only |
| MCP | `ctx.tools` (Host) / `mcpManager` (Remote) | Session tool visibility and resources via exact Agent's `ctx.tools`; lifecycle, status watch, restart, probe, and `'mcp-manager'` config via native `mcpManager` |
| File & session references | `ctx.fileReferences`, `ctx.sessionReferenceResolver` | parallel `fileReferences.list` and `sessionReferenceResolver.candidates` in `@` completion (canonical `@[label](dsh-session:…)` tokens verbatim) |
| Deliverables | `deliverables/presented` + `ctx.workspaceChanges` | `/files` cards and changed-file summaries |
| Workspace | `ctx.workspaceRegistry` | `WorkspaceId`, create/rename/delete/reorder, archive, pin/unpin, session reorder, grouping |
| Directory picker | `ctx.directoryPicker` | `@deepseek-ai/dsh-host-directory-picker-browse` pinned in `packages/host/cordis.patch.yml` for headless directory browsing |
| Plugins | `ctx.pluginManager` | `listBundles`, `readBundleDetail`, `listPlugins`, `setPluginEnabled`, `listVersionExemptions`, `setVersionExemption`, `installBundle` (`requestId`), `waitForInstall`, `cancelInstall`, `removeBundle`, `setBundleEnabled`, `plugin-manager/{changed,install-state,update-state,install-log}` |
| Plugin market | `ctx.pluginMarket` | `@deepseek-ai/dsh-plugin-market` (`listIndexes`, `setIndexes`, `search`, `readEntryDetail`, `plugin-market/changed`) merged alongside Mayfly's read-only `schemaVersion: 1` market (`mayfly.marketIndexUrl`) |
| Plugin inventory | `ctx.pluginInventory` | `list()` powering the read-only `Loaded` tab in `/plugin` (live Cordis entries and `agentPresets`) |
| Message feedback | `ctx.messageFeedback` | `list`, `put`, `delete` (`ifVersion` CAS) on finalized assistant `messageId` via stream `f` with inline telemetry disclosure |
| Remote access | `ctx.remoteAccess` | `@deepseek-ai/dsh-api-remote-access/remote` mounted in `client/bundle.ts`; slot-free `HostAccessTracker` over `remoteAccess.follow` for read-only peer capability gating |
| Working directory | `ctx.workingDirectory` | service-side changes mirrored by the `workingDirectory` projection |
| Permissions | `ctx.permissionPresets` | catalog/current; TUI `/permissions` aliases `/permission` (no-arg opens picker, arg switches via native `/permission <preset>` or sessionless `permission.defaultPreset`) |
| Session query | `ctx.sessionQuery` | `/trace`, `/stats` history; no second log store |
| Persistence | native Session Query/controller | Host passive presentation queries; no TUI filesystem access or persistence-based session browsing |
| Startup URL | `ctx.webServer` / `ctx.webApp` | `mayfly-host-startup` selects the authenticated `dsh web` URL from the native `webserver/entry-url` event |
| Invocation | `ctx.invocation` | the calling connection behind an authorization request |
| Sandbox and approval | `ctx.shell` / `ctx.approval` | sandbox mode and approval policy shown in catalog details |
| Profile | `ctx.profileContext` | the profile directory the settings document locks |
| Agent files | Agent `ctx.fs` | delivered-file identity for `/files` |
| Application exit | `ctx.appExit` | Host shutdown |

The TUI's own Cordis tree holds only the official Client services
(`connection`, `remote`, `fileUpload`, `sessions`, `workspaces`), Cordis
infrastructure, and Mayfly services.

These services stay in the Host process. Remote uses their existing official
Remote namespaces, Session faces, and native file routes. The focused
`mayflyHost` namespace adds serializable presentation queries and guarded
writes where the stock transport lacks them; see the
[Host package API](../packages/host/README.md) for its exact methods. It is not
an arbitrary service invocation or filesystem facade.

`ctx.pluginManager` owns all profile changes. `/plugin` merges native format-1
market indexes (`ctx.pluginMarket`, mounted in `packages/host/cordis.patch.yml`
when `profileContext` is present) alongside Mayfly's own read-only
`schemaVersion: 1` marketplace index (`mayfly.marketIndexUrl` /
`DEFAULT_MARKET_INDEX_URL`), never passes Mayfly's index URL to
`pluginMarket.setIndexes`, and degrades silently when `pluginMarket` is
unmounted. Mayfly renders the manager's `ChangeResult`, live install logs, and
restart semantics, and never spawns a package-manager process or edits a
profile file.

`tool-schedule` is a preset row, not a Host attachment. The shipped
`mayfly-standard`, `mayfly-cloud`, `standard`, `ptc`, `cordis`, and `mayfly-cordis` presets mount it; `minimal`
does not. The Host `schedule` service stays Host-wide and comes enabled from
the composed `dsh-web-app` row; a profile can disable it. `/schedule` defaults
to `This session` (filtering tasks whose `involvedSessionIds` include the exact
selected Session) and includes an `All tasks` tab for Host-wide management
(`create`, `edit`, `run`, `history`, `delete`, `deleteInactive`, refreshed on
`schedule/changed`), paired with the `mayfly.view.schedule` bottom view for
current-session active reminders. The panel does not require `schedule_create`
in that preset.

## Mayfly-owned keys

| Key | Owner | Contents |
|---|---|---|
| `mayflyConversation` | Host `conversation/projection.ts` | terminal transcript rows: user/assistant/thinking/tool/error/interrupted/goal/compaction/turn history |
| `mayflyConversationFacts` | Host `conversation/facts.ts` | presentation-only facts: phase, activity, output progress, retries, per-step measurements, approvals, compactions, run outcome, spawn calls |
| `mayflyDeliverables` | Host `conversation/deliverables.ts` | latest `deliverables/presented` files; Harness has the event but no projection key |
| `mayflyJobs` | Host `conversation/jobs.ts` | durable settled job presentation, paired with the native resident roster |
| `mayflyWorkflow` | Host `remote/workflow.ts` | whole workflow baseline for native snapshot-stream replacement |
| `mayflyRetraction` | Host `remote/retraction.ts` | guarded turn-retraction presentation state |

`mayflyConversationFacts` no longer carries `todos`, `contextTokens`,
`contextWindow`, `flowUp`, `model`, `provider`, or `reasoningEffort`; those
are native values.

## Command ownership

A native Host command owns its name. The Remote editor discovers the exact
selected Session's native catalog and routes frontend commands locally before
native dispatch. Aliases (`/q`, `/exit`, `/clear`, `/resume`) are frontend
rewrites. Sessionless `/plan` records startup intent; a selected Session's
`/plan` uses native admission and ordered image/file attachments. Sessionless
`/plan <message>` is refused until an ordinary message creates a Session.
`/fork` ignores extra arguments and uses the native current fork boundary;
`/rewind` owns explicit earlier-turn selection.

| Owner | Commands |
|---|---|
| Native Host | `/permission` (target of TUI `/permissions <preset>` writes), `/plan`, `/goal`, `/compact`, `/feedback`, plus that Host's discovered command catalog |
| Mayfly | `/permissions` (aliases `/permission`), `/save`, `/copy`, `/sessions`, `/new`, `/fork`, `/rewind`, `/rename`, `/help`, `/mode`, `/model`, `/effort`, `/provider`, `/plugin`, `/preset`, `/mcp`, `/skills`, `/tools`, `/stats`, `/context`, `/version`, `/changelog`, `/trace`, `/update`, `/init`, `/schedule`, `/jobs`, `/agents`, `/team`, `/btw`, `/quit`, `/theme`, `/settings`, `/files` |

The Remote's `/save` and `/export` write local files from Host-projected
conversation data; `full` explicitly reads passive native audit pages. They do
not invoke the Web download command or read Host paths locally. Permission
presets use Mayfly's `/permissions` command, which aliases `/permission` in the
TUI: without an argument both `/permissions` and `/permission` open the picker
panel, and with `<preset>` they switch directly via native `/permission <preset>`
on a live Session or update `permission.defaultPreset` when sessionless. `/host`,
`/attach`, `/detach`, and `/host-status` are additional frontend-local
connection commands.

## Enforcement

`packages/mayfly/tests/architecture/native-capability.spec.ts` scans the Host
and TUI sources for projection and service names, registered projection keys,
command registrations, direct profile writes, loader internals,
session-browsing persistence reads, header cwd reads, and known prose/flag
guesses. A new key or service must be added here with its native owner; a
Mayfly-owned key must be justified under the rules above.

## Tool display: facts the Harness does not offer

Mayfly's stream shows what these calls report. These stay partial until the Harness offers them:

| Would show | What exists | What Mayfly shows |
| --- | --- | --- |
| A typed count on an MCP result (`12 issues`) | The bridge flattens a result to text; `structuredContent` does not reach the durable result | `N items` for a JSON list, else the size |
| A resource link as a link | The bridge writes `Resource link: name (uri)` into the text | That text |
| Edit `3 replaced` | No replacement count in the result metadata | The diffstat |
| Grep's case flag | `grep` takes `pattern`, `path`, `include` | Those |
| A background command's job id on its line | Only the rendered `started background job <id>`, which is never parsed | `background`; the Jobs view has the job |
| A spawn's foreground or background mode | No such mode; a spawn is answered at once | The Agents view holds the child; the activity row counts a spawn only until its answer |
| Stopping a foreground workflow | No native call | `Esc` ends it with the turn; `x` does nothing on it |

