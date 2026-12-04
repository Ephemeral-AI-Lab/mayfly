/**
 * Release information embedded in the `/changelog` panel.
 *
 * Mayfly starts a new release history at the repository migration boundary,
 * so this module intentionally carries no legacy release notes.
 *
 * @module @ephemeral-ai/mayfly/interaction/changelog-content
 */

/** One release's panel content. */
export interface ChangelogEntry {
  /** The release version. */
  readonly version: string
  /** The release summary. */
  readonly summary: string
  /** The most important changes. */
  readonly highlights: readonly string[]
  /** Known limitations in this release. */
  readonly knownIssues: readonly string[]
}

/** Mayfly releases, newest first. */
export const CHANGELOG_ENTRIES: readonly ChangelogEntry[] = [
  {
    version: '0.1.7-rc.2',
    summary: 'Read full Swarm Board messages, switch conversations with new shortcuts, and keep panels sized to their content.',
    highlights: [
      'Open a Swarm Board message with o to read and scroll through its full content.',
      'Switch conversations with Shift+Left or Shift+Right, and close a side conversation with Ctrl+].',
      'The footer fits on one row. Plan and YOLO appear beside the model, and the focused view appears on the notification row.',
      'Tabs, wizards, and plugin panels fit their visible content and scroll when it exceeds the available height.',
    ],
    knownIssues: [
      'Use Node 24.22.3 or later in the Node 24 line, or Node 26.13.1 or later.',
      'Stop and back up a managed Host before upgrading its original profile with mayfly server upgrade.',
    ],
  },
  {
    version: '0.1.7-rc.1',
    summary: 'Mayfly Standard brings Swarm to the default local preset, with a dedicated Swarm view, richer tool output, and Harness 0.2.3-alpha.3.',
    highlights: [
      'Swarm is on by default in mayfly-standard and mayfly-cloud. Follow workers and the shared board in the Swarm view, with Git worktrees locally and LayerFS copy-on-write workspaces in the cloud. The optional Agent Team preset remains available through its plugin.',
      'Cloud workspaces: branch and merge LayerFS workspaces, review conflicts, and transfer files between the Host and sandbox. Teammates can pause and resume without blocking workspace checkpoints.',
      'Terminal interaction: expand tool output, follow live token throughput, scroll views with the mouse, and press Ctrl+X to select conversation content. Use /mode to switch modes and tool modules from the launch screen.',
      'Native tools and settings: manage MCP servers and plugin sources from the TUI, pin and reorder sessions, browse workspaces, and rate assistant messages.',
      'Runtime: all four Mayfly packages ship together on Harness 0.2.3-alpha.3. Linux, macOS, and Windows installations use the same version set.',
    ],
    knownIssues: [
      'This release uses the rc channel. Install 0.1.7-rc.1 explicitly and use Node 24.22.3 or later in the Node 24 line, or Node 26.13.1 or later.',
      'The managed Host requires an explicit server upgrade on the original stopped profile. Back up MAYFLY_HOME before upgrading.',
    ],
  },
  {
    version: '0.1.6-rc.1',
    summary: 'Prepare the four-package Host and independent TUI release, with explicit source composition, bounded live rendering and complete release coverage on Harness 0.2.2-rc.1.',
    highlights: [
      'Four-package release - publish mayfly-ui, mayfly-host, mayfly and mayfly-cli together. The former mayfly-remote package is removed; the TUI exposes only the root, ./client and ./bin entries.',
      'TUI extensions - compose ordinary Cordis plugins through run(argv, { plugins }); Host plugins use native Harness services and focused serializable Remote methods across the official Client transport.',
      'Interaction and tools - retain per-view disclosure, row editing, wizard navigation and responsive tool summaries through the shared UI controls.',
      'Live rendering - reuse list windows between control walking and painting, preserve durable transcript entries during live updates, and gate transient conversion separately without relaxing existing work budgets.',
      'Release checks - restore editor lifecycle and conversation mapping tests at the current frontend boundary, cover cancellation and stale callbacks, and make statistics snapshots portable across timezones.',
    ],
    knownIssues: [
      'This version is published to the rc channel. The stable latest channel remains 0.1.5; install 0.1.6-rc.1 explicitly when testing this candidate.',
      'The immutable 0.1.4-rc.2 reference has a file-preview dependency defect; release verification retains that evidence and runs the complete candidate file workflow.',
    ],
  },
  {
    version: '0.1.5',
    summary: 'Run Mayfly as a native background Host and an independent terminal frontend, with one command for startup and service management, aligned with Harness 0.2.2-rc.1.',
    highlights: [
      'Split runtime - the Host owns Agents, Sessions and durable projections; the independent TUI uses official HTTP and WebSocket Client transport and can detach without stopping remote work.',
      'Unified command - mayfly opens the TUI and starts its local Host when needed; mayfly server starts in the background and supports start, stop, restart, status, logs, enable, disable and explicit profile upgrade.',
      'Native supervision - Linux uses systemd user services, macOS uses LaunchAgents, and Windows uses the Mayfly hidden supervisor with authenticated local control and bounded crash recovery. Login startup is opt-in.',
      'Harness 0.2.2-rc.1 - update the complete Host and Client dependency line and consume the native task catalog with exact involved-Session filtering.',
      'Release verification - build clean split artifacts before typechecking, invoke pnpm without platform shell shims, keep all five package dependencies exact, and exercise background lifecycle with native PTY and ConPTY.',
    ],
    knownIssues: [
      'The default data root is ~/.mayfly. Existing ~/.dsh data is not imported automatically; follow the upgrade and migration guide before changing installations.',
      'CLI-managed linked Host profiles require the external installer followed by mayfly server upgrade on the stopped original profile; /update cannot replace this installation. Ordinary startup refuses mixed release versions.',
      'The native Harness does not expose a Remote TUI hot-load API. Host and browser Cordis plugins cannot inject frontend UI services across the process boundary.',
    ],
  },
  {
    version: '0.1.4-rc.2',
    summary: 'A fix-only follow-up to 0.1.4-rc.1: /btw stays open and keeps the primary queue out, session browsing survives service proxies, start-time preset and plan selection work before the first session, and conversation disclosure stays per view.',
    highlights: [
      '/btw - the side conversation owns its Agent for its whole life, so it stays open after the answer and accepts follow-ups; the inherited inbox is cleared before the question, keeping the primary\'s queued and steering messages in the primary.',
      'Conversation disclosure - fold state follows each conversation view, and a turn folded under Ctrl+O no longer opens by itself.',
      'Session browsing - retain the native session catalog across Cordis traceable service proxies, so /sessions and /stats keep their rows.',
      'Startup - /preset and plan mode now run before the first session is created, and the pre-refactor error formatters are restored after the port.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.4-rc.1',
    summary: 'Align with Harness 0.2.1-rc.2, add the compose layer and the themed launch surfaces, and finish the Phase 7 performance pass with live-stream and transcript fixes.',
    highlights: [
      'Harness 0.2.1-rc.2 - consume native current-state projections, session browsing, subagent and job activations, settings, MCP, permission surfaces, the plugin manager, and file references through the pinned native services.',
      'Compose layer - introduce the shared compose layer and unify panels so every overlay and pane uses one layout, focus, and key model.',
      'Component-library rounds - the status area and views, the editor and command palette, first-run onboarding and account sign-in, /stats, the plugin marketplace, the launch screen, and the theme picker.',
      'Themes and banner - 32 named palettes grouped by terminal, the fly-in banner, and a blank row above it.',
      'Live stream and transcript - paint the cursor band, bound live publishes, wake parked queues, keep the last rows of a long Markdown answer, show a sent prompt while its turn runs, and add the new-messages rule with two-stage Ctrl+Down.',
      'Phase 7 performance - incremental transcript conversion, tail-anchored stream facts, virtual flow lists, fan-out cuts, alternate-screen output optimization, and the W28-W35 work budgets.',
      'Launcher and packaging - ship the pinned Harness runtime as plain files for Windows, keep the CLI dependency-free, and verify the packed tarballs with provenance.',
    ],
    knownIssues: [
      'This RC precedes the final visual acceptance of the component-library rounds: a few scenario goldens and the /settings key latency are still in review.',
      'Windows account sign-in - the system browser opener can drop authorize URL query parameters; use Copy link or the paste-back fallback.',
    ],
  },
  {
    version: '0.1.3-rc.2',
    summary: 'Sign in to a DeepSeek account from the terminal with a guided first run, on Harness 0.2.0-rc.2, and close out the render-path hot spots.',
    highlights: [
      'Harness 0.2.0-rc.2 - align the pinned line: late question answers render in the transcript, web search can ride a signed-in DeepSeek account without a separate API key, and the otel telemetry channel joins the base composition.',
      'DeepSeek Account panel - /provider on the account route now signs in from the terminal: a loopback webserver hosts the OAuth callback, Sign in opens the authorize link in the browser while the panel follows the attempt to completion, and Sign out removes the shared grant.',
      'First-run guide - a fresh install with no key and no login now opens a connection guide offering account sign-in or pasting a DeepSeek API key; a stored account grant counts as connected and skips the guide.',
      'Paste-back sign-in - while a browser sign-in waits, the panel shows the attempt expiry and accepts the callback URL pasted from the browser address bar, replaying it against the loopback callback server.',
      'Sign-in recovery - a cancelled, expired or failed attempt offers Sign in again and names its reason (expired link, network, storage); closing the account step before it connects returns to the guide, so choosing sign-in never strands a first-run user.',
      'Sign-in shortcuts - while a sign-in waits the panel shows no buttons: Ctrl+Y copies the link, Ctrl+R issues a new one, and Enter in the always-visible, optional paste box delivers the callback address (a browser on the same machine finishes by itself). Actions can now be declared hidden: no button or focus stop, still bound to their key.',
      'Welcome - a first run opens a Welcome step to pick the language and theme before the connection guide; the choice applies immediately and is stored as the shared locale preference and mayfly.theme.',
      'Model after connecting - saving an API key or finishing an account sign-in in the first-run guide now ends on the model list of that provider only, so the first message never starts on another route\'s default (which failed with MISSING_CREDENTIAL).',
      'Hot paths - walk the control tree once per reconcile round and memoize its visible, all, and accelerator sets, reuse @-mention fallback scans between keystrokes, batch overflow telemetry off the render path, and refresh status badges only on the facts they read.',
      'Windows launcher - pack the bundled runtime as plain files: the earlier store-deduped archives exceeded NTFS\'s per-file hardlink cap, so the bundled host could not extract on Windows.',
      'Transcript - humanize the goal footer, hide completed goals, and render a failed git status probe as unknown instead of clean.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.2-rc.1',
    summary: 'Hold many conversations in one transcript pane, browse sessions by workspace, and share locale catalogs across surfaces.',
    highlights: [
      'Conversations - keep the primary plus side conversations in one registry and render every displayed conversation through the single transcript pane.',
      'Session browsing - group /sessions by exact workspace with visible loading progress, revision-keyed titles, and bounded cold reads.',
      'Localization - share locale catalogs across surfaces, complete the zh coverage, and enforce used-key completeness, dead-key liveness, placeholder parity, and glossary terms in tests.',
      'Plugin lifecycle - make /plugin Update and repair perform real upgrades and expose live info actions.',
      'Queue - fold long queued rows and withdraw pending messages with Up.',
      'Provider setup - keep discovered routes in the user-level home patch so profiles share provider configuration.',
      'Rendering and performance - harden display fidelity and layout budgets, unify overflow signalling, and cut subagent, dock, and scroll cost.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.1-rc.2',
    summary: 'Align with Harness 0.1.7-rc.2 and reshape /context usage as a folded proportional bar.',
    highlights: [
      'Harness 0.1.7-rc.2 - adopt the Host-wide schedule service, the shared model-selection commit path, and localized approval reasons from the new Harness line.',
      'Context usage - render the /context composition as a folded proportional bar with a swatched legend and the latest-step cache hit rate.',
      'Transcript - adopt native session naming with a border title, paint diff added/removed backgrounds, show the selected thinking effort, and draw a durable /compact boundary row.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.1-rc.1',
    summary: 'The status line shows the latest-step cache hit rate, and live progress emits each fact once.',
    highlights: [
      'Cache hit rate - show the latest-step cache hit rate beside context occupancy in the status line.',
      'Live progress - eliminate redundant live-progress facts across UI surfaces so each progress update publishes once.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.9',
    summary: 'The transcript mirrors Harness work details and repairs the conversation flow.',
    highlights: [
      'Work details - regroup commands, reads, searches, thinking, and background processes into per-family rows that mirror the official Harness work-details presentation.',
      'Conversation flow - repair live-stream accumulation and transcript ordering so the projected conversation stays continuous.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.8',
    summary: 'The alpha.7 feature set on a much leaner CLI runtime.',
    highlights: [
      'Lean runtime - the bundled Harness runtime no longer ships LibreOffice and sherpa-onnx native payloads, cutting the CLI package from ~710 MB to ~125 MB; the TUI never mounted those optional Office/PDF and voice-input capabilities.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.7',
    summary: 'Native Agent Team workflows, a unified interaction model, and richer overlay surfaces on dsh 0.1.7-rc.1.',
    highlights: [
      'Agent Teams - mount the native agentTeams service and tools in the default bundle, with a readonly team panel over addressed subagents.',
      'Unified interaction - align forms, choices, tabs, pickers, and overlays to the shared interaction model across built-in and external surfaces.',
      'Conversation overlays - mount plan reviews and wide choice questions inside the conversation flow.',
      'Detail tiers - fold tool and thinking transcript rows into per-family detail tiers.',
      'Session flow - swap editor Esc/Ctrl-C for a running session flow, commit /model from one picker with inline effort, and add a preset-scoped /schedule with a preset-aware /new.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.5',
    summary: 'Faster rendering under concurrent subagent activity, and fixes for large pickers and shell output.',
    highlights: [
      'Responsive swarms - coalesce and memoize the publish, projection, and render path so concurrent subagent updates hold steady-state frame costs near zero.',
      'Stable scroll frames - scroll-only frames diff the viewport instead of rescanning stable transcript content.',
      'Large pickers - validate each list item under its own text quota, so populated pickers like /sessions open instead of tripping the shared tree budget.',
      'Shell echo - anchor ! output at the transcript tail so newer entries push it up instead of leaving it pinned above the editor.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.4',
    summary: 'One interaction model for built-in and external Mayfly surfaces.',
    highlights: [
      'Stable drafts - keep forms, choices, tabs, document anchors, confirmations, operations, and feedback across renderer reloads.',
      'Structured events - separate observation facts from action effects and publish admitted acknowledgements through registration-bound endpoints.',
      'Shared controls - use the same Form, Choice, Tree, Wizard, Document, validation, and keyboard behavior across Provider, Settings, requests, browsers, jobs, and updates.',
      'Native ownership - preserve exact-Agent and native dsh service authority while fencing replacement, abort, unload, and late results.',
      'External parity - demonstrate the final protocol with a two-page settings overlay that uses native revisions and path operations.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.3',
    summary: 'OAuth provider onboarding, independent plan and permission controls, and clearer streaming progress.',
    highlights: [
      'OAuth providers - discover available sign-in flows in /provider and create the provider profile after authorization succeeds.',
      'Plan and permissions - Shift+Tab toggles plan independently from /permission, and the status line can display plan and yolo together.',
      'Explicit confirmations - use Yes/No actions with No initially focused; cancelling provider deletion preserves the edit draft.',
      'Output progress - finish the thinking animation when the answer starts and show output counts and estimated token rates for the active phase, with narrow-width fallbacks.',
      'Streaming responsiveness - defer transcript conversion until the next snapshot read and keep shared session views responsive during output bursts.',
      'Updater compatibility - accept npm 12 JSON result arrays when checking for updates.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.2',
    summary: 'Complete transcript output, cancellable UI providers, and more reliable agent and plugin workflows.',
    highlights: [
      'Complete content - retain transcript history, expanded tool output, and chart data; browse large background-job logs through bounded output pages.',
      'Async UI snapshots - cancel pane and overlay loads, page pane content, contain startup failures, and preserve newer explicit snapshots.',
      'Stable rendering - preserve scroll anchors when content changes and refresh cached layouts after viewport or session changes.',
      'Agent views - reuse the session layout for auxiliary agents, hide inherited BTW history, and scope interruption to the selected agent and its running descendants.',
      'Plugin marketplace - browse and install plugins in Mayfly and discover available packages on the website.',
      'Platform reliability - improve editor input, clipboard helpers, exact-host commands, and concurrent CLI runtime cache repair across Linux, macOS, and Windows.',
    ],
    knownIssues: [],
  },
  {
    version: '0.1.0-alpha.1',
    summary: 'Mayfly begins with a consolidated three-package terminal UI for DeepSeek Harness.',
    highlights: [
      'Three-package distribution — @ephemeral-ai/mayfly contains the complete runtime and composition, @ephemeral-ai/mayfly-ui contains renderer-neutral contracts and four direct UI services, and @ephemeral-ai/mayfly-cli launches the pinned Harness host.',
      'Direct Harness integration — plugins consume native dsh services directly and use Mayfly APIs only for panes, status, overlays, and editor extensions.',
      'Flat Cordis composition — runtime entries are public Mayfly subpaths in one package, with ordinary Fiber ownership and no compatibility packages, capability host, catalog layer, or private runtime realm.',
      'Clean migration boundary — package names, CLI, profiles, settings, events, storage, documentation, and examples use the Mayfly brand without legacy compatibility aliases.',
    ],
    knownIssues: [],
  },
]
