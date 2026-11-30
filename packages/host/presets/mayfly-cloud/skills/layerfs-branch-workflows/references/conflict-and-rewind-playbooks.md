# Merge conflict, sync-branch rewind, and CAS recovery playbooks

## Resolving `branch_merge` conflicts

1. `branch_merge` is atomic: on conflict it creates no branch and returns `{ status: 'conflict', files: [{ path, line, ours, theirs }] }`.
2. Inspect `ours` and `theirs`, check out or stay on the target working branch, write the reconciled file contents, and run the test suite.
3. Re-run `branch_merge` (or publish the resolved branch directly once all changes from both branches are verified) using the returned `head` and `mainHead` cursors.
4. When a clean `branch_merge` merges into your currently checked-out branch without `into`, your active workspace automatically switches onto the resulting `branch` (`checkedOut: true`). Only call `branch_checkout` manually when `checkedOut: false` (for example, when merging into an explicit `into` staging branch), then run tests before `branch_publish`.

## 3-way `sandbox_import` conflict resolution via rewound sync branch

When `sandbox_import` fails with `SANDBOX_CONFLICT` against your active working branch (`work`):
- **Fast path**: reconcile directly on `work` using the unified diff excerpt in the `SANDBOX_CONFLICT` message, then retry `sandbox_import` with `onConflict: 'overwrite'` or `'skip'` if still needed.
- **True 3-way merge path**:
  1. Call `branch_list({ includeCommits: true })` to find the pre-edit common ancestor commit ID on `work`.
  2. Fork a sync branch with `branch_checkout({ branch: 'sync-host', create: true })` and call `branch_rewind({ branch: 'sync-host', toCommit: '<ancestor>' })` (capture the returned `branch` name in case rewind forked `<branch>-rewind-<short>`).
  3. Switch back to `work` with `branch_checkout({ branch: 'work' })` so shared `host-base` stays untouched, then call `sandbox_import({ branch: '<rewound-sync-branch>', onConflict: 'overwrite' })`.
  4. Run `branch_merge({ source: '<rewound-sync-branch>', target: 'work' })`. (Never import into a non-rewound fork of `work`, which would fast-forward and clobber sandbox edits.)

## `branch_rewind`, `head_moved`, and Git coexistence

- **`branch_rewind`**: inspect commit IDs with `branch_list({ includeCommits: true })` first. If the LayerFS runtime lacks in-place rewind, `branch_rewind` forks `<branch>-rewind-<shortCommit>` and returns it in `branch`—call `branch_checkout` to switch onto it. Subagents may only rewind their own `subagent-<slug>` branch.
- **`head_moved` on `branch_publish`**: `{ status: 'head_moved', branch, mainHead, message }` means `main` advanced concurrently. Diff/merge against `main`, re-test, and retry `branch_publish` with the updated `mainHead` as `expectedBase` and new branch `head` as `expectedHead`.
- **Git coexistence**: default full-workspace `sandbox_import` excludes `.git/`. If you initialize Git inside a sandbox workspace, keep `git checkout` orthogonal to LayerFS `branch_checkout`.
