---
name: layerfs-branch-workflows
description: Coordinate LayerFS 2.0 multi-branch workflows, parallel subagent CoW forks, structured branch_merge conflicts, CAS branch_publish cursors, and branch_rewind in mayfly-cloud.
---

# LayerFS 2.0 branch workflows

- **Immutable branches & cursors**: `main` (published line) and `host-base` (Host baseline) raise `BRANCH_PERMISSION_DENIED` on direct checkout/mutation. `sandbox_import`, `branch_checkout`, `branch_merge`, `branch_rewind`, and `branch_publish` return `{ branch, head, mainHead }` cursors—reuse them for CAS `branch_publish({ branch, expectedBase: mainHead, expectedHead: head })` over extra `branch_list` calls.
- **Parallel subagents**: keep small or sequential tasks single-agent. When parallelizing, write shared baselines/interfaces on `work` first, then spawn `subagent` workers (omit `cwd` so each inherits an isolated `subagent-<slug>` CoW branch/mount with `branch_list`, `branch_diff`, own-branch `branch_rewind` only) by independent feature, orthogonal module, or scoped probe with clear boundaries and fast local checks.
- **Merge & publish**: review via `branch_diff` (files + unified `patch`), merge with atomic `branch_merge({ source: 'subagent-...' })` (auto-advances workspace onto merged `branch`, `checkedOut: true`), run full tests, then `branch_publish` with CAS cursors.

For `branch_merge` conflict resolution, 3-way `sandbox_import` sync-branch rewind, `branch_rewind` fork handling, and `head_moved` CAS recovery, read `references/conflict-and-rewind-playbooks.md` alongside this `SKILL.md`.
