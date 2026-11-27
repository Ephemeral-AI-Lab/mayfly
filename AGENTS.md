# Repository guidance

Mayfly is an out-of-tree, ESM-only TypeScript terminal frontend for DeepSeek
Harness, deployed as a native Host and an independent TUI. Use the Node range
and pinned pnpm in `package.json`. Runtime imports resolve built `lib/`; rebuild
before testing installed profiles.

Read the owning package's instructions before editing:

| Area | Ownership |
| --- | --- |
| [packages/ui](packages/ui/AGENTS.md) | Renderer-neutral contracts, builders, UI services |
| [packages/mayfly](packages/mayfly/AGENTS.md) | Independent TUI: renderer core, Client transport, frontend state/writes, source composition |
| [packages/host](packages/host/AGENTS.md) | Native Host composition, projections, DTOs and fold, focused Remote methods |
| [packages/cli](packages/cli/AGENTS.md) | Unified CLI, local services, exact Host/TUI/Harness dependencies |
| [examples](examples/AGENTS.md) | Publish-shaped external consumers and composition |

Current architecture: [docs/README.md](docs/README.md). Consult the
[Harness reference](https://deepseek-harness.github.io/deepseek-harness/reference/)
and [pi-tui docs](https://pi.dev/docs/latest/tui) rather than guessing APIs.
History and release notes do not define current behavior.

## Architecture

- Consume native dsh services directly. Mayfly UI contributions use only
  `mayflyPanes`, `mayflyStatus`, `mayflyOverlays`, and `mayflyEditorExtensions`.
- Harness owns Agent/session/domain state in the Host. The TUI owns HostKey +
  SessionRef selection, startup coordination, and frontend state. Host
  Agent-scoped calls resolve the exact selected Agent. No Agent or Session
  object crosses processes; `mayflyCurrentAgent` is not a public split seam.
- The Host and TUI have separate Cordis trees. Use official Client transport
  and native Remote namespaces; focused Mayfly Host methods carry serializable
  DTOs. The TUI consumes whole durable projections and overlays only transient
  current-attempt content, never a second durable history fold. The TUI package
  publishes no Host plugin, patch, or preset payload; its public surface is the
  root, `./client`, and `./bin`, and a source composition adds TUI plugins
  through `run(argv, { plugins })`.
- Events are facts, projections are readonly current state, actions are
  structured writes. Renderers must not fold session events into a second
  domain store. Wire models contain no Agent/Session, Promise, callback,
  renderer object, focus handle, key binding, ANSI, or terminal width.
- Only `packages/mayfly/src/core/` imports pi-tui or owns raw terminal state,
  ANSI, focus, layout, and visible-width truth.
- Cordis entries export `name`, optional `inject`, and `apply(ctx)`; ordering
  comes from injection. Effects are Fiber-owned. Registrations, listeners,
  timers, and async work need unload and stale-generation handling. No mutable
  product singletons, private realms, capability hosts, adapter facades,
  provider owners, Mayfly manifests, or compatibility exports.
- No compatibility layer. Contracts, builders, seams, and modules may change
  incompatibly; the change updates every caller (Mayfly, examples, the
  gallery, shipped skills, the Website reference) and deletes the code it
  replaces, with no alias, shim, deprecation, or fallback path.

## Verification and testing

Verification is organized into three fast, change-aware tiers powered by
`pnpm run check` (`script/check.mjs`), with parallel step waves and parallel
real Host/TUI E2E scenarios (`script/split-e2e.mjs`):

- **`pnpm run verify:round`** (`--tier round`): fast inner development loop.
  Runs `build:changed`, parallel `lint` / `typecheck` / reached workflow tests,
  and reached Vitest specs with non-blocking changed-file coverage feedback.
  Runs no PTY scenarios and no packaging checks.
- **`pnpm run verify:changed`** (`--tier pr`): pre-PR and PR verification.
  Adds claimed fast static checks (`check:agent-docs`, `diagrams:check`,
  `check:lib`), enforces per-file coverage thresholds on changed source files,
  and runs the fast real Host/TUI `smoke` E2E scenario (`pnpm run e2e:smoke`).
- **`pnpm run verify:full`** (`--tier full`): main CI, release, and final
  architecture gate. Runs a clean `build`, parallel static/workflow checks, the
  full Vitest suite with coverage, and parallel core split Host/TUI E2E
  scenarios (`pnpm run e2e:core`).

Start with `pnpm run verify:changed -- --plan` when scoping a change, iterate
with `pnpm run verify:round`, check before hand-off with
`pnpm run verify:changed`, and run `pnpm run verify:full` for final
architectural acceptance. Pass `--no-coverage` to `pnpm run check` to skip
coverage during a quick mid-edit pass.

Executable package and example source is gated per file in `vitest.config.ts`
(95% statements/functions/lines, 90% branches). Type-only files have no
executable coverage. Packaging, external consumer fixtures, and CLI registry
smoke (`pnpm run verify:pack`: `check:examples`, `check:pack`,
`smoke:cli-registry`) run in CI's parallel `packaging` job and during releases;
run `pnpm run verify:pack` locally when editing package manifests, exports, or
shipped presets.

Tests import source relatively; package imports resolve built `lib/`, so fresh
worktrees need one full build. Width scans must cover every content renderer.
Use tracked temporary-directory fixtures for profiles/sessions. Every listener,
timer, registration, and continuation needs unload and stale-generation tests.

Public entry changes update exports, source entries, types and files together.
`script/package-contract.mjs` owns the release set. Run `check:lib`,
`check:agent-docs`, and `verify:pack` for architecture/composition changes.
Keep English and Chinese READMEs synchronized. Website changes require a strict
build, LAN preview and human acceptance under the user's current instructions.

## Worktree and acceptance

Develop user-visible behavior, public seams, and Website changes in a dedicated
worktree and branch. Never link a checkout into production `mayfly`; use
`mayfly-dev` for the main checkout and `mayfly-<tag>` for worktrees.

1. Implement code and meaningful tests together, iterate with
   `pnpm run verify:round` / `pnpm run verify:changed`, and complete
   `pnpm run verify:full` before final merge when architectural or global
   surfaces change. README, `docs/**`, Website pages/assets, and AGENTS-only
   changes need no runtime profile. Executable config, manifests, scripts,
   preset payload, and shipped skills are not documentation-only.
2. Every `website/**` change requires `pnpm run website:build` and a persistent
   preview: `pnpm --dir website exec vitepress preview . --host 0.0.0.0 --port
   <port>`. Give affected routes at
   `http://<actual-lan-ip>:<port>/`, never localhost, loopback, or the bind
   address, for human visual/content acceptance.
3. For local runtime testing and acceptance, use the one-command launcher
   `PROFILE=mayfly-<tag> pnpm run dev` (`script/dev-launch.sh`), which runs an
   incremental build, initializes the dedicated profile if absent, starts the
   Host in the background, and attaches the TUI in the foreground. For explicit
   two-terminal acceptance (e.g., detach/reconnect), run
   `PROFILE=mayfly-<tag> script/install-dev.sh`, start
   `dsh --profile mayfly-<tag>`, then attach with
   `MAYFLY_DSH_STARTUP_URL='<Host URL>' script/mayfly-tui.sh`. Include the
   primary workflow, expected result, fallback or narrow-width/lifecycle case,
   and nearby regression checks. Reinstall when dependencies change. A mixed
   Website/runtime change requires both acceptance paths.
4. Wait for all applicable human acceptance before merging, stopping previews,
   or removing profiles. Never redirect acceptance to production `mayfly`.
   After acceptance and merge, rebuild main when runtime output changed, stop
   previews, remove worktree profiles, and record exercised routes/scenarios.

## Maintenance

Match surrounding TypeScript: no semicolons, single quotes, two spaces,
`.ts` relative imports, `import type`, and factual module-level `@module` JSDoc.
Empty type imports may activate declaration merges. Oxlint covers packages and
examples; there is no formatter.

Preserve minimum-release-age exclusions and the disabled `koffi` build. Harness
line changes update all pins/exclusions and pass
`packages/mayfly/tests/transcript/version.spec.ts`; avoid broad lockfile refreshes.
Treat `cordis.patch.yml` `!!js` values as code. Do not commit secrets or enable
dependency build scripts without review.

Keep README language variants in sync. AGENTS files contain durable boundaries
and verification triggers, not change history or test-result snapshots. Update
them when ownership, lifecycle, public surfaces, or required checks change.
There is no maintainer `.agents/skills` layer. The shipped skills in
`packages/host/presets/mayfly-cordis/skills/` teach Host extensions, TUI
source composition, and user-owned compositions against the official Harness
APIs, while `packages/host/presets/mayfly-cloud/skills/` teach cloud sandbox
environment hygiene and LayerFS branch workflows for the `mayfly-cloud` preset.
They are not required for ordinary repository development. The TUI package
publishes no presets or skills. Run `check:agent-docs` after editing either
agent guidance or the shipped Host skills.
