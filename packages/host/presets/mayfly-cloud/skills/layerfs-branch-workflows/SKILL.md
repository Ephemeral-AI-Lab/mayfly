---
name: layerfs-branch-workflows
description: Coordinate LayerFS 2.0 branches, host-base/main immutability, parallel subagent CoW forks, structured branch_merge conflict resolution, CAS optimistic-locked branch_publish, branch_rewind, and Git coexistence in mayfly-cloud.
---

# LayerFS 2.0 branch and subagent workflows

Use LayerFS branches to isolate edits, run parallel subagent checks without file
contention, resolve conflicts cleanly, and publish verified changes to `main`.

## Branch topology and auto-checkpointing

- Two system branches are **immutable and protected**: `main` (the published
  line) and `host-base` (the Host workspace import baseline). Neither can be
  checked out, merged into (`into`), rewound, published, or targeted by
  `sandbox_import`—any attempt raises `BRANCH_PERMISSION_DENIED`.
- `branch_publish` updates `main` independently of `host-base`, so publishing
  never breaks branch export: published `main` (or any working/subagent branch)
  still diffs cleanly against `host-base` via `sandbox_export({ branch: "main" })`
  or `/sandbox export --branch main`.
- A fresh workspace starts on `work` (forked from `main`); a `/new` session or
  Host restart in an existing workspace continues on the active branch recorded
  in `.mayfly/sandbox.state.json`. Check `branch_list` first when resuming work
  in an existing workspace, and create feature branches with
  `branch_checkout({ branch: "feat-...", create: true })`.
- `branch_checkout`, `branch_diff`, `branch_merge`, and `branch_publish`
  automatically commit pending edits on any referenced active workspace before
  executing.
- `branch_diff` accepts either workspace-relative (`src/app.mjs`) or
  leading-slash (`/src/app.mjs`) path filters and rejects `..` segments.

## Parallel subagent CoW playbook

1. Write or commit shared fixtures, source baselines, and test harnesses on the
   parent branch first; the Host auto-commits the parent workspace right before
   forking each subagent branch.
2. Spawn independent workstreams in parallel via `subagent` (for example, an
   ASan/UBSan memory audit alongside a strict `-Wall -Wextra -Werror` and unit
   test audit).
3. Each subagent runs on its own `subagent-<slug>` branch and isolated
   workspace (`workspaces/<N>`). Subagents should write reports and build
   artifacts inside their own workspace (or use `mktemp -d` if touching `/tmp`).
4. Subagents only receive `branch_list`, `branch_diff`, and own-branch
   `branch_rewind`; `branch_checkout`, `branch_merge`, and `branch_publish` are
   Main-Agent-only and hidden from subagents.
5. After subagents complete, the Main Agent inspects results with `branch_list`
   and `branch_diff`, then synthesizes or merges cleanly.

## Structured `branch_merge` conflict resolution

- `branch_merge` is atomic: on conflict it creates no branch and returns
  `{ status: "conflict", files: [{ path, line, ours, theirs }] }`.
- Inspect both `ours` and `theirs` in the structured conflict payload, check out
  or stay on the target branch, write the reconciled resolution, run tests, and
  then re-run `branch_merge` (or publish the resolved branch directly when both
  sides are reconciled).
- A clean merge creates a new merged branch returned in the `branch` field (for
  example `merge-<src>-<tgt>-<ts>`). Check it out with `branch_checkout` and run
  tests on the merged tree before publishing.
- When `sandbox_import` reports `SANDBOX_CONFLICT` against your active working
  branch, either reconcile directly on that branch from the returned unified
  diff, or for a 3-way `branch_merge`: inspect
  `branch_list({ includeCommits: true })`, fork a sync branch and
  `branch_rewind` it back to the pre-edit common ancestor commit (using the
  returned `branch` name if rewinding forks one), switch back to your working
  branch (leaving shared `host-base` untouched), import the conflicting local
  files into that rewound sync branch, and merge via `branch_merge`. Importing
  into a non-rewound fork of your working branch would let `branch_merge`
  fast-forward and clobber your sandbox edits.

## CAS optimistic-locked `branch_publish`

Pass both CAS expectations from a fresh `branch_list` before publishing:

- `expectedBase`: current published `main` **Layer ID** (`32...`, read from
  `main.head` in `branch_list`).
- `expectedHead`: source branch **Commit ID** (`12...`, read from
  `<branch>.head` in `branch_list`).

If `branch_publish` returns `{ status: "head_moved", message }`, re-read
`branch_list`, reconcile against the updated `main`, re-test, and retry rather
than blindly overwriting.

## `branch_rewind` and Git coexistence

- Call `branch_list({ includeCommits: true })` to inspect prior commit IDs
  before calling `branch_rewind({ branch, toCommit })`.
- When the sandbox LayerFS SDK lacks in-place rewind, `branch_rewind` forks a
  clean branch (`<branch>-rewind-<shortCommit>`) at `toCommit`. Always inspect
  the returned `branch` field and call `branch_checkout` if you want to switch
  your active workspace onto the rewound branch.
- Subagents may rewind only their own `subagent-<slug>` branch; cross-branch
  rewind raises `BRANCH_PERMISSION_DENIED`.
- Standard `.git` commands (`git status`, `git diff`, `git commit`) inside a
  workspace work normally for local tracking, but keep `git checkout` orthogonal
  to LayerFS `branch_checkout`.
