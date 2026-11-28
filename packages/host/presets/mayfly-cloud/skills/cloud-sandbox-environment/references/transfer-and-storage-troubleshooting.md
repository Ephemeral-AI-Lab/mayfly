# Transfer conflict, denial, and storage troubleshooting

## 3-way classification and `host-base` baseline sync

- `sandbox_import` and `sandbox_export` hash-compare source, destination, and `host-base`: `unchanged` (auto-skipped), `added`, `fast-forward`, `deleted`, or `conflict` (both sides diverged since `host-base`, including deletion conflicts and committed Host edits with clean `git status`).
- Binary files are hashed and transferred safely via binary archives/reads; when `includeDiff: true` or a binary file conflicts, `patch` reports a safe size + SHA-256 summary rather than raw bytes.
- Each applied `sandbox_import` writes a `pre-import checkpoint` commit on the target branch so `branch_rewind` can recover overwritten sandbox edits.
- **Baseline sync invariants**:
  - Full-workspace import into the active branch with zero skipped conflicts refreshes `host-base` to the latest Host snapshot.
  - Targeted `paths` import or `onConflict: 'skip'` updates `host-base` **only** for imported files—leaving skipped paths' `host-base` baseline intact so unresolved conflicts remain visible on subsequent transfers.
  - Non-active branch imports leave shared `host-base` untouched.
  - `branch_publish` updates `main` independently of `host-base`, so `sandbox_export({ branch: 'main' })` still diffs cleanly against `host-base`.

## Reconciling `SANDBOX_CONFLICT` and structured denials

- **`SANDBOX_CONFLICT`**: inspect the conflict paths and unified diff returned in the error (or inspect full changed diffs with `dryRun: true, includeDiff: true`). Reconcile directly on `work` from the diff, or use a rewound sync branch + `branch_merge` (see `layerfs-branch-workflows/references/conflict-and-rewind-playbooks.md`), or confirm with the user before retrying with `onConflict: 'overwrite'` or `onConflict: 'skip'`.
- **`SANDBOX_LOCAL_DIRTY`**: local Host Git checkout has uncommitted edits during branch-delta export. Report it and ask before passing `allowDirty: true` (or export targeted `paths`).
- **`SANDBOX_SECRET_BLOCKED`**: hard-blocked secret file (`.env`, `.env.*` except `.env.example`/`.env.sample`, `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `.credentials.yaml`). Explain the boundary; never rename or bypass.
- **`APPROVAL_REJECTED`**: stop immediately and mention manual `/sandbox import` or `/sandbox export`.

## Storage tiers, `ENOSPC`, shebangs, and `.mayfly/` state

- `df .` inside LayerFS shows virtual FUSE capacity; real backing storage comes from `native-fs`, `loop-ext4`, or `tmpfs`. On `ENOSPC`, prune build caches or advise increasing `loopImageSizeGb` in `.mayfly/sandbox.json` or using a larger template.
- Hardcoded absolute shebangs in `.venv/bin/<script>` (`#!.../workspaces/1/...`) break if the originating mount unmounts; always invoke `.venv/bin/python3 -m <module>`.
- `<workspace>/.mayfly/sandbox.json` stores shareable non-secret overrides (`apiUrl`, `sandboxUrl`, `domain`, `template`, `idlePauseMs`, `approvalHoldTimeoutMs`, `loopImageSizeGb`); git-ignored `<workspace>/.mayfly/sandbox.state.json` persists `sandboxId` and active branch across `/new` and Host restarts. Human-confirmed `/sandbox destroy` deletes the remote sandbox and `.mayfly/sandbox.state.json` while keeping `.mayfly/sandbox.json`.
