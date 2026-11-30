---
name: layerfs-branch-workflows
description: Coordinate LayerFS 2.0 multi-branch workflows, parallel subagent CoW forks, structured branch_merge conflicts, CAS branch_publish cursors, and branch_rewind in mayfly-cloud.
---

# LayerFS 2.0 branch workflows

- **Immutable branches & cursors**: `main` (published line) and `host-base` (Host baseline) raise `BRANCH_PERMISSION_DENIED` on direct checkout/mutation. `sandbox_import`, `branch_checkout`, `branch_merge`, `branch_rewind`, and `branch_publish` return `{ branch, head, mainHead }` cursors—reuse them for CAS `branch_publish({ branch, expectedBase: mainHead, expectedHead: head })` over extra `branch_list` calls.
- **Parallel CoW subagents**: inspect first—stay on `work` for `<= 2` coupled files or sequential steps; spawn parallel `subagent` workers (omit `cwd` for isolated `subagent-<slug>` CoW branch/mount with `branch_list`, `branch_diff`, own-branch `branch_rewind` only) for `>= 2` independent features, `>= 3` orthogonal modules (write shared interfaces on `work` first), or `2-3` competing strategies with disjoint scopes and fast checks.
- **Merge & publish**: review via `branch_diff`, merge with `branch_merge({ source: 'subagent-...' })` (auto-advances workspace; conflicts inline `patch` + `resolutionHint`), clean scratch files, verify, and `branch_publish` milestones with CAS cursors.

For `branch_merge` conflict resolution, 3-way `sandbox_import` sync-branch rewind, `branch_rewind` fork handling, and `head_moved` CAS recovery, read `references/conflict-and-rewind-playbooks.md` alongside this `SKILL.md`.
