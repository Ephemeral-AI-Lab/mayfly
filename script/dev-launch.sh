#!/usr/bin/env bash
# dev-launch.sh — one-command local split Mayfly launcher:
# builds incrementally, ensures the dedicated Host profile exists, starts the
# Host in the background, captures its readiness URL in memory, and attaches
# the independent TUI in the foreground. Exiting the TUI stops the temporary
# Host unless MAYFLY_KEEP_HOST=1 is set.
#
# Environment overrides:
#   DSH_BIN              dsh executable (default: workspace CLI's pinned dsh, else `dsh` on PATH)
#   PROFILE              dedicated Host profile name (default: mayfly-dev)
#   DSH_HOME             dsh home directory (default: ~/.dsh)
#   MAYFLY_SKIP_BUILD=1  skip incremental build before launching
#   MAYFLY_KEEP_HOST=1   keep the background Host running after the TUI exits
#
# Usage:
#   pnpm run dev [-- <tui args...>]
#   PROFILE=mayfly-feature script/dev-launch.sh [--resume <id>]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROFILE="${PROFILE:-mayfly-dev}"
PROFILE_DIR="${DSH_HOME:-$HOME/.dsh}/profiles/$PROFILE"
TUI_BIN="$REPO_ROOT/packages/mayfly/lib/bin.js"

case "$PROFILE" in
  mayfly-*) ;;
  *) printf 'error: use a dedicated mayfly-<tag> profile\n' >&2; exit 1 ;;
esac

if [ -z "${DSH_BIN:-}" ]; then
  DSH_BIN="$(node -e "
    const { createRequire } = require('node:module')
    try {
      const req = createRequire('$REPO_ROOT/packages/cli/package.json')
      process.stdout.write(req.resolve('@deepseek-ai/dsh/lib/bin.js'))
    } catch {}
  " 2>/dev/null || true)"
  DSH_BIN="${DSH_BIN:-dsh}"
fi

if [ "${MAYFLY_SKIP_BUILD:-}" != "1" ]; then
  pnpm --dir "$REPO_ROOT" run build:changed
  [ -f "$TUI_BIN" ] || pnpm --dir "$REPO_ROOT" run build
fi

if [ ! -f "$PROFILE_DIR/package.json" ] || ! grep -q '@ephemeral-ai/mayfly-host' "$PROFILE_DIR/package.json" 2>/dev/null; then
  MAYFLY_SKIP_BUILD=1 DSH_BIN="$DSH_BIN" PROFILE="$PROFILE" bash "$REPO_ROOT/script/install-dev.sh"
fi

HOST_LOG="$(mktemp "${TMPDIR:-/tmp}/mayfly-dev-host-XXXXXX.log")"
HOST_PID=""
cleanup() {
  if [ -n "$HOST_PID" ] && [ "${MAYFLY_KEEP_HOST:-}" != "1" ]; then
    kill "$HOST_PID" 2>/dev/null || true
    wait "$HOST_PID" 2>/dev/null || true
  fi
  rm -f "$HOST_LOG"
}
trap cleanup EXIT INT TERM

"$DSH_BIN" --profile "$PROFILE" --host 127.0.0.1 --port 0 --no-open >"$HOST_LOG" 2>&1 &
HOST_PID="$!"

STARTUP_URL=""
for _ in $(seq 1 300); do
  if ! kill -0 "$HOST_PID" 2>/dev/null; then
    printf 'error: Host exited before becoming ready:\n' >&2
    sed -E 's/([?&]token=)[^[:space:]]+/\1<redacted>/g' "$HOST_LOG" >&2
    exit 1
  fi
  STARTUP_URL="$(node -e "
    const fs = require('node:fs')
    const text = fs.readFileSync(process.argv[1], 'utf8')
    const match = /mayfly host: (https?:\/\/[^\s\x1b]+)/u.exec(text)
    if (match) process.stdout.write(match[1])
  " "$HOST_LOG" 2>/dev/null || true)"
  if [ -n "$STARTUP_URL" ]; then
    break
  fi
  sleep 0.1
done

if [ -z "$STARTUP_URL" ]; then
  printf 'error: timed out waiting for Host readiness:\n' >&2
  sed -E 's/([?&]token=)[^[:space:]]+/\1<redacted>/g' "$HOST_LOG" >&2
  exit 1
fi

if [ "${1:-}" = "--" ]; then
  shift
fi

MAYFLY_DSH_STARTUP_URL="$STARTUP_URL" node "$TUI_BIN" "$@"
