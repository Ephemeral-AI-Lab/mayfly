---
name: cloud-sandbox-environment
description: Probe cloud sandbox capabilities without template assumptions, share dependencies via LayerFS CoW, avoid dynamic workspace path and shared /tmp pitfalls, use sandbox_import/sandbox_export safely, and follow workspace .mayfly/, pause/resume, and secret boundaries in mayfly-cloud.
---

# Cloud sandbox environment and resource hygiene

Your coding tools (`read`, `write`, `edit`, `glob`, `grep`, `bash`) execute inside
an isolated E2B-compatible cloud sandbox mounted over LayerFS 2.0. Never assume a
specific OS, preinstalled toolchain, disk quota, or network policy—probe once
before installing packages or designing build steps.

## Probe capabilities before installing or assuming

Templates vary across E2B Cloud, self-hosted CubeSandbox, and custom images.
When a task needs specific runtimes, compilers, or network egress, run one
short probe first (`command -v ...`, version/connectivity check) and act on
observed facts:

- Prefer preinstalled runtimes and test runners over downloads.
- If a tool is missing and egress is available, install only what is needed;
  if offline/restricted, fail clearly or fall back instead of retrying in loops.
- Commands run as the sandbox workspace user (often non-root); check
  permissions before assuming system-wide installs work.

## Install-once CoW dependency sharing

LayerFS 2.0 forks branches and parallel subagent workspaces via copy-on-write
over a content-addressed store:

- Install project dependencies or build shared toolchains **once** on the active
  branch before forking feature branches or spawning parallel subagents. Every
  child branch inherits the tree without reinstalling or duplicating unchanged
  files.
- `branch_diff` compares raw LayerFS trees (not `.gitignore`), so pass a `path`
  filter (for example `src/`) when inspecting code-only diffs after installing
  dependencies; branch-delta exports exclude dependency/build trees by default.

## Dynamic mount paths and symlink hygiene

Each `branch_checkout` and spawned subagent mounts at a distinct LayerFS path
(`/var/lib/layerfs/.../workspaces/<N>`):

- Always use workspace-relative paths or `$PWD`; never hardcode a
  `workspaces/<N>` path in scripts, generated configs, or test fixtures.
- Relative symlinks (such as `node_modules/.bin/* -> ../pkg/cli.mjs`) continue
  working across branch checkouts and subagent workspaces.
- Wrapper scripts with hardcoded absolute shebangs (such as Python
  `.venv/bin/<tool>` embedding `#!.../workspaces/1/...`) break once the
  originating workspace unmounts. Invoke interpreter tools via module form
  (for example `.venv/bin/python3 -m <module>`) rather than absolute-shebang
  wrappers.

## Real backing storage and shared `/tmp`

- `df .` inside a LayerFS workspace reports virtual FUSE capacity rather than
  real backing storage. Actual capacity is bounded by the sandbox's underlying
  storage tier (`native-fs`, `loop-ext4`, or `tmpfs`) and template disk quota.
  If a large build hits `ENOSPC`, prune unneeded caches/artifacts or tell the
  user to increase `loopImageSizeGb` in `.mayfly/sandbox.json` or use a larger
  sandbox template.
- `/tmp` inside the sandbox is **shared across all mounted workspaces in the
  same LayerFS sandbox** (typically memory-backed `tmpfs`). Parallel subagents
  must never write fixed paths such as `/tmp/out.bin` or `/tmp/test.c`; use
  `mktemp -d` for temporary files or keep build outputs inside the workspace.

## Host ↔ Sandbox transfer (`sandbox_import` & `sandbox_export`)

Main-Agent-only (hidden from subagents); Host paths stay confined inside
`hostRoot` with symlink-escape protection:

- **3-way classification, real diffs & checkpoints**: both tools hash-compare
  source, destination, and `host-base`—`unchanged` (auto-skipped), `added`,
  `fast-forward`, `deleted`, or `conflict` (both sides diverged, incl. deletion
  conflicts and committed Host edits with clean `git status`)—with bounded
  Host-vs-Sandbox unified diffs (`includeDiff`, default `true`; binary
  size/SHA-256 summaries). Each import writes a `pre-import checkpoint` commit
  so `branch_rewind` can recover overwritten sandbox edits.
- **`onConflict` (`'fail' | 'overwrite' | 'skip'`, default `'fail'`) &
  `host-base` sync**: `'fail'` stops with `SANDBOX_CONFLICT` (paths + diff)
  before approval; `'overwrite'` replaces conflicts after approval; `'skip'`
  transfers non-conflicting files only. Full active-branch import with no
  skipped conflicts refreshes `host-base` to the Host snapshot; targeted `paths`
  import or `onConflict: 'skip'` updates `host-base` **only** for imported
  files—leaving skipped paths' `host-base` baseline intact so unresolved
  conflicts stay visible. Non-active branch imports leave shared `host-base`
  untouched; `branch_publish` updates `main` independently so branch-delta
  exports diff against `host-base` (default-excluding `.git/`, `.mayfly/`,
  `node_modules/`, `dist/`, `.venv/` unless `includeIgnored: true`).
- **Import-conflict reconciliation**: reconcile directly in `work` from the
  `SANDBOX_CONFLICT` unified diff, or for a 3-way `branch_merge`, check
  `branch_list({ includeCommits: true })`, fork a sync branch and
  `branch_rewind` it to the pre-edit common ancestor commit (use the returned
  branch name if rewinding forks one), switch back to `work` (leaving
  `host-base` untouched), import into that rewound branch, and merge (a
  non-rewound fork of `work` would fast-forward and clobber `work`).
- **Granularity, cold workspaces & approval**: pass `paths` for targeted files
  (skips Git dirty check; respects `targetDir`), or omit `paths` for full
  import (`extraExcludes`) / branch-delta export. Never pass `paths: []` or
  import into `main`/`host-base`. When the user asks to work on local repo
  files in a cold empty sandbox, proactively explain and call `sandbox_import`;
  otherwise transfer only on user intent and never export speculative artifacts
  unprompted. Preview large transfers with `dryRun: true`; real transfers
  require approval. Never claim files exist locally until export succeeds.
- **Structured denials**:
  - `SANDBOX_CONFLICT`: inspect diffs (`dryRun: true`), reconcile (directly in
    `work`, via rewound sync branch + `branch_merge`, or user confirmation on
    export), then retry with `'overwrite'` or `'skip'`.
  - `SANDBOX_LOCAL_DIRTY`: report dirty local Git checkout; ask before
    `allowDirty: true` (or suggest `paths` / committing locally).
  - `SANDBOX_SECRET_BLOCKED`: explain hard secret protection (`.env`, `.env.*`
    except examples, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`,
    `.credentials.yaml`); never retry or rename.
  - `APPROVAL_REJECTED`: stop and mention manual `/sandbox import` or
    `/sandbox export`.

## Workspace `.mayfly/`, pause/resume, and secret boundaries

- Cloud sandbox bindings are **per-workspace** across `/new` sessions and Host
  restarts: `<workspace>/.mayfly/sandbox.json` holds shareable non-secret
  overrides (`apiUrl`, `sandboxUrl`, `domain`, `template`, `idlePauseMs`,
  `approvalHoldTimeoutMs`, `loopImageSizeGb`), while git-ignored
  `<workspace>/.mayfly/sandbox.state.json` persists `sandboxId` and active
  branch. `.mayfly/` is always excluded from import and export.
- Idle sandboxes auto-pause after checkpointing; memory-preserving drivers
  retain LayerFS state and FUSE mounts across pause/resume. Keep durable outputs
  inside the workspace rather than `/tmp` so they survive rebuilds.
- Human-confirmed `/sandbox destroy` (or `/sandbox clean`) deletes the remote
  sandbox and `.mayfly/sandbox.state.json` while keeping `.mayfly/sandbox.json`.
- `E2B_API_KEY` stays on the Host and is `UNSET` inside the cloud sandbox. Never
  ask for, log, or write cloud credentials into workspace files or
  `.mayfly/sandbox.json`.
