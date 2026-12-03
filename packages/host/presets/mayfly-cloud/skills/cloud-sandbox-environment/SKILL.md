---
name: cloud-sandbox-environment
description: Probe cloud sandbox runtimes without template assumptions, share dependencies via LayerFS CoW, avoid mount-path and shared /tmp pitfalls, and use sandbox_import/sandbox_export safely in mayfly-cloud.
---

# Cloud sandbox environment

- **Probe once**: never assume OS, compilers, permissions, or egress. Run one compact probe (`command -v ...`) and prefer preinstalled runtimes.
- **CoW dependency sharing**: install dependencies once on the parent branch before forking branches or spawning Swarm workers so children inherit them via LayerFS CoW.
- **Paths & `/tmp`**: workspace mounts (`/var/lib/layerfs/.../workspaces/<N>`) change across checkouts/subagents—never hardcode `workspaces/<N>`, invoke venv tools via `.venv/bin/python3 -m <mod>`, and use `mktemp -d` in shared `/tmp`.
- **Direct transfers**: call `sandbox_import` / `sandbox_export` directly without routine `dryRun: true` pre-flights (`pre-execute` already previews, fails fast on `SANDBOX_CONFLICT` / `SANDBOX_LOCAL_DIRTY`, and asks approval). `includeDiff` defaults to conflict-only diffs; `.git/`, `.mayfly/`, and hard secrets are excluded (`E2B_API_KEY` stays Host-only).
- **Long jobs**: pass explicit timeouts for >30s runs and await background jobs with `job_output(wait: true, timeout_ms)` rather than `bash` `sleep` polling.

For `SANDBOX_CONFLICT` / `onConflict: 'skip'` `host-base` sync rules, structured denials, `ENOSPC` / `loopImageSizeGb`, and `.mayfly/` lifecycle details, read `references/transfer-and-storage-troubleshooting.md` alongside this `SKILL.md`.
