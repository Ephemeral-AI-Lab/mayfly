# Split Host/TUI end-to-end validation

Mayfly's end-to-end suite (`script/split-e2e.mjs`) drives the built dsh Host and
independent TUI over real HTTP/WebSocket transport and a real PTY, using a
deterministic local stub model and isolated temporary profiles.

## Running scenarios

Build the workspace (or changed packages), then run the E2E suite:

```sh
pnpm run build:changed
pnpm run e2e:smoke          # fast single-scenario smoke (~10s)
pnpm run e2e:core           # parallel behavioral E2E suite (all 21 core scenarios)
node script/split-e2e.mjs --scenario smoke,panels,approval
node script/split-e2e.mjs --scenario theme-catalog
node script/split-e2e.mjs --scenario all --concurrency 4
```

Set `DSH_BIN` or `MAYFLY_DSH_BIN` to override the workspace CLI's pinned `dsh`
executable, and `MAYFLY_SPLIT_CONCURRENCY` (or `--concurrency <n>`) to tune the
worker pool.

## What the suite verifies

1. **Isolated profile & real transport**: Prepares a single isolated
   `mayfly-split-test` profile under `.artifacts/split-e2e/`, spawns a real
   `dsh` Host on a random loopback port per scenario with its own isolated
   workspace, and launches `packages/mayfly/lib/bin.js` under `node-pty`.
2. **Credential hygiene & Host survival**: Authenticated URLs travel only via
   `MAYFLY_DSH_STARTUP_URL`, tokens are redacted from all logs, clean TUI exit
   restores terminal cursor/mouse modes, and detaching the TUI leaves the Host
   running.
3. **Behavioral coverage**:
   - `smoke`: startup banner/model readiness, `/help`, Unicode draft, real
     model turn, `/new`, and clean teardown.
   - `core` (21 parallel scenarios): `smoke`, `presentation`, `tools`,
     `approval`, `network` (drop/restore HTTP+WS proxy), `startup`,
     `model-shortcut`, `panels`, `changelog`, `questions`, `stats`, `files`,
     `agents`, `agents-lifecycle`, `agents-settlement`, `transcript-search`,
     `focus-resize`, `editor-feedback`, `local-shell`, `rename`, and
     `text-keys`.
   - `theme-catalog` (99 checkpoints): exercised explicitly when changing
     themes and automatically in the release workflow.

## Gate mapping

- `pnpm run verify:round` (`--tier round`): skips PTY E2E for a fast inner loop.
- `pnpm run verify:changed` (`--tier pr`): runs `e2e:smoke` when runtime source
  changes.
- `pnpm run verify:full` (`--tier full`): runs `e2e:core` in parallel.
- Release workflow: runs `verify:full` plus `theme-catalog`.
