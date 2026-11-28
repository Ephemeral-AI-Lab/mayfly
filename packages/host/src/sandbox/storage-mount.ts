/**
 * Cross-cloud 3-tier self-adaptive storage mount script generator, output
 * parser, fstrim helper, and mandatory LayerFS 2.0 environment builder.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/storage-mount
 */

import type { SandboxStorageTier } from './contracts.ts'

export const DEFAULT_LAYERFS_ROOT = '/var/lib/layerfs'
export const DEFAULT_LAYERFS_CACHE = '/var/lib/layerfs/cache'
export const DEFAULT_LOOP_IMAGE_PATH = '/var/lib/layerfs-backing/layerfs.img'
export const DEFAULT_LOOP_IMAGE_SIZE_GB = 16

const STORAGE_TIER_LINE_RE = /^MAYFLY_STORAGE_TIER=(native-fs|loop-ext4|tmpfs)\s*$/gm

/** Options controlling the cross-cloud LayerFS backing mount script. */
export interface StorageMountOptions {
  readonly root?: string
  readonly imagePath?: string
  readonly imageSizeGb?: number
}

function assertSafeAbsolutePath(value: string, label: string): string {
  if (value.includes('\0')) {
    throw new Error(`${label} must not contain NUL bytes`)
  }
  if (!value.startsWith('/') || value.length < 2) {
    throw new Error(`${label} must be a non-root absolute POSIX path`)
  }
  return value.replace(/\/+$/u, '')
}

function assertSafeString(value: string, label: string): string {
  if (value.length === 0 || value.includes('\0')) {
    throw new Error(`${label} must be a non-empty string without NUL bytes`)
  }
  return value
}

/** Escape one string as a single-quoted POSIX shell literal. */
export function shellQuote(value: string): string {
  if (value.includes('\0')) {
    throw new Error('Shell argument must not contain NUL bytes')
  }
  return `'${value.replaceAll("'", "'\\''")}'`
}

/**
 * Generate an idempotent POSIX shell script that prepares the LayerFS storage
 * root across cloud sandbox providers:
 * 1. Reuses an already-mounted `$root` idempotently.
 * 2. Uses `native-fs` directly when `$root` resides on `ext2/ext3|ext4|xfs|btrfs`.
 * 3. Provisions a sparse `ext4` image mounted with `-o loop,discard,noatime`
 *    (capped at ~75% of backing-filesystem free space and `>= 512 MiB`).
 * 4. Falls back to `tmpfs` when loop mounts are unavailable or space is tight.
 *
 * Preserves any pre-baked `$root/cache` bundle across overlay mounts, enforces
 * `0700` on `$root/home`, creates `$root/cache`, and prints
 * `MAYFLY_STORAGE_TIER=<native-fs|loop-ext4|tmpfs>`.
 */
export function buildStorageMountScript(options?: StorageMountOptions): string {
  const root = assertSafeAbsolutePath(options?.root ?? DEFAULT_LAYERFS_ROOT, 'root')
  const imagePath = assertSafeAbsolutePath(options?.imagePath ?? DEFAULT_LOOP_IMAGE_PATH, 'imagePath')
  const imageSizeGb = options?.imageSizeGb ?? DEFAULT_LOOP_IMAGE_SIZE_GB
  if (!Number.isFinite(imageSizeGb) || imageSizeGb <= 0) {
    throw new RangeError('imageSizeGb must be a positive finite number')
  }
  if (imagePath === root || imagePath.startsWith(`${root}/`)) {
    throw new Error('imagePath must reside outside the storage mount root')
  }

  const requestedMib = Math.max(512, Math.round(imageSizeGb * 1024))
  const quotedRoot = shellQuote(root)
  const quotedImg = shellQuote(imagePath)

  return [
    'set -eu',
    `ROOT=${quotedRoot}`,
    `IMG=${quotedImg}`,
    `REQ_BYTES=$(( ${String(requestedMib)} * 1024 * 1024 ))`,
    'MIN_BYTES=$(( 512 * 1024 * 1024 ))',
    'TIER=""',
    'PRE_CACHE=""',
    'mkdir -p "$ROOT"',
    'if mountpoint -q "$ROOT" 2>/dev/null; then',
    '  FS_TYPE="$(stat -f -c \'%T\' "$ROOT" 2>/dev/null || echo unknown)"',
    '  MNT_SRC="$(findmnt -n -o SOURCE --target "$ROOT" 2>/dev/null || true)"',
    '  case "$FS_TYPE" in',
    '    tmpfs) TIER="tmpfs" ;;',
    '    *)',
    '      case "$MNT_SRC" in',
    '        /dev/loop*) TIER="loop-ext4" ;;',
    '        *) if [ -f "$IMG" ]; then TIER="loop-ext4"; else TIER="native-fs"; fi ;;',
    '      esac',
    '      ;;',
    '  esac',
    'else',
    '  FS_TYPE="$(stat -f -c \'%T\' "$ROOT" 2>/dev/null || echo unknown)"',
    '  case "$FS_TYPE" in',
    '    ext2/ext3|ext4|xfs|btrfs)',
    '      TIER="native-fs"',
    '      ;;',
    '    *)',
    '      if [ -d "$ROOT/cache" ] && [ -n "$(ls -A "$ROOT/cache" 2>/dev/null || true)" ]; then',
    '        PRE_CACHE="${TMPDIR:-/tmp}/mayfly-lfs-cache-$$"',
    '        if mkdir -p "$PRE_CACHE" 2>/dev/null && mount --bind "$ROOT/cache" "$PRE_CACHE" 2>/dev/null; then',
    '          :',
    '        else',
    '          rmdir "$PRE_CACHE" 2>/dev/null || true',
    '          PRE_CACHE=""',
    '        fi',
    '      fi',
    '      IMG_DIR="$(dirname "$IMG")"',
    '      mkdir -p "$IMG_DIR"',
    '      AVAIL_BYTES="$(df -PB1 "$IMG_DIR" 2>/dev/null | awk \'NR==2 {print $4}\' || true)"',
    '      TARGET_BYTES="$REQ_BYTES"',
    '      case "$AVAIL_BYTES" in',
    '        \'\'|*[!0-9]*) TARGET_BYTES=0 ;;',
    '        *)',
    '          CAP_BYTES=$(( (AVAIL_BYTES / 4) * 3 ))',
    '          if [ "$CAP_BYTES" -lt "$TARGET_BYTES" ]; then TARGET_BYTES="$CAP_BYTES"; fi',
    '          ;;',
    '      esac',
    '      CREATED_IMG=0',
    '      if [ -s "$IMG" ] || [ "$TARGET_BYTES" -ge "$MIN_BYTES" ]; then',
    '        if [ ! -s "$IMG" ]; then',
    '          CREATED_IMG=1',
    '          if truncate -s "$TARGET_BYTES" "$IMG" 2>/dev/null && mkfs.ext4 -q -F -m 0 -E lazy_itable_init=1,lazy_journal_init=1,nodiscard "$IMG" >/dev/null 2>&1; then',
    '            :',
    '          else',
    '            rm -f "$IMG" 2>/dev/null || true',
    '          fi',
    '        fi',
    '        if [ -s "$IMG" ] && mount -o loop,discard,noatime "$IMG" "$ROOT" 2>/dev/null; then',
    '          TIER="loop-ext4"',
    '        elif [ "$CREATED_IMG" -eq 1 ]; then',
    '          rm -f "$IMG" 2>/dev/null || true',
    '        fi',
    '      fi',
    '      if [ -z "$TIER" ]; then',
    '        mount -t tmpfs -o size=512M,mode=0755 tmpfs "$ROOT"',
    '        TIER="tmpfs"',
    '      fi',
    '      ;;',
    '  esac',
    'fi',
    'chmod 0755 "$ROOT"',
    'install -d -m 0700 "$ROOT/home"',
    'chmod 0700 "$ROOT/home"',
    'install -d -m 0755 "$ROOT/cache"',
    'if [ -n "$PRE_CACHE" ]; then',
    '  if ! mountpoint -q "$ROOT/cache" 2>/dev/null; then',
    '    mount --bind "$PRE_CACHE" "$ROOT/cache" 2>/dev/null || cp -a "$PRE_CACHE/." "$ROOT/cache/" 2>/dev/null || true',
    '  fi',
    '  umount -l "$PRE_CACHE" 2>/dev/null || true',
    '  rmdir "$PRE_CACHE" 2>/dev/null || true',
    'fi',
    'printf \'MAYFLY_STORAGE_TIER=%s\\n\' "$TIER"',
  ].join('\n')
}

/** Parse the `MAYFLY_STORAGE_TIER=...` sentinel line from mount script stdout. */
export function parseStorageTier(stdout: string): SandboxStorageTier {
  STORAGE_TIER_LINE_RE.lastIndex = 0
  let matched: SandboxStorageTier | null = null
  for (const match of stdout.matchAll(STORAGE_TIER_LINE_RE)) {
    matched = match[1] as SandboxStorageTier
  }
  if (matched === null) {
    throw new Error('Unable to parse MAYFLY_STORAGE_TIER from storage mount output')
  }
  return matched
}

/** Build an idempotent pre-pause `fstrim` shell command for a mounted storage root. */
export function buildFstrimCommand(root: string = DEFAULT_LAYERFS_ROOT): string {
  const safeRoot = assertSafeAbsolutePath(root, 'root')
  const quoted = shellQuote(safeRoot)
  return `if mountpoint -q ${quoted} 2>/dev/null; then fstrim ${quoted} >/dev/null 2>&1 || true; fi`
}

/**
 * Build the mandatory environment map injected into every LayerFS `envd`
 * invocation (`envd` does not inherit container Dockerfile `ENV` directives).
 */
export function buildLayerFsEnv(
  home: string = `${DEFAULT_LAYERFS_ROOT}/home`,
  cacheDir: string = DEFAULT_LAYERFS_CACHE,
): Readonly<Record<string, string>> {
  return Object.freeze({
    LAYERFS_HOME: assertSafeString(home, 'home'),
    XDG_CACHE_HOME: assertSafeString(cacheDir, 'cacheDir'),
  })
}
