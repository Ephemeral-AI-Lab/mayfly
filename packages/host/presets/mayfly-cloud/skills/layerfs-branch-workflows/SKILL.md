---
name: layerfs-branch-workflows
description: Coordinate LayerFS 2.0 multi-branch workflows, parallel subagent CoW forks, structured branch_merge conflicts, CAS branch_publish cursors, and branch_rewind in mayfly-cloud.
---

# LayerFS 2.0 branch workflows

- **Immutable branches & cursors**: `main` (published line) and `host-base` (Host import baseline) raise `BRANCH_PERMISSION_DENIED` on direct checkout/mutation. `sandbox_import`, `branch_checkout`, `branch_merge`, `branch_rewind`, and `branch_publish` return `{ branch, head, mainHead }` cursors—reuse them directly for CAS `branch_publish({ branch, expectedBase: mainHead, expectedHead: head })` instead of calling `branch_list` again.
- **Parallel subagents**: write shared baselines on the parent branch first, then spawn `subagent` workers in parallel. Each gets an isolated `subagent-<slug>` branch and workspace (`branch_list`, `branch_diff`, and own-branch `branch_rewind` only); review via `branch_diff` (returns changed files + unified `patch`, excluding build/VCS trees by default) and merge on Main Agent.
- **Merge & publish**: `branch_merge({ source: 'subagent-...' })` (omitting `target` or passing `currentBranch` without `into`) is atomic and auto-advances your workspace onto the merged `branch` (`checkedOut: true`), so sequential merges chain; run tests, then `branch_publish` with CAS cursors.

For `branch_merge` conflict resolution, 3-way `sandbox_import` sync-branch rewind, `branch_rewind` fork handling, and `head_moved` CAS recovery, read `references/conflict-and-rewind-playbooks.md` alongside this `SKILL.md`.
