/**
 * Unit and shell-simulation tests for cross-cloud 3-tier storage mount script
 * generation, tier parsing, fstrim helper, and LayerFS environment injection.
 *
 * @module
 */

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LAYERFS_CACHE,
  DEFAULT_LAYERFS_ROOT,
  DEFAULT_LOOP_IMAGE_PATH,
  DEFAULT_LOOP_IMAGE_SIZE_GB,
  buildFstrimCommand,
  buildLayerFsEnv,
  buildStorageMountScript,
  parseStorageTier,
  shellQuote,
} from '../../src/sandbox/storage-mount.ts'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mayfly-storage-mount-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function writeStubBin(binDir: string, name: string, body: string): void {
  const target = join(binDir, name)
  writeFileSync(target, `#!/usr/bin/env bash\nset -eu\n${body}\n`, 'utf8')
  chmodSync(target, 0o755)
}

describe('storage-mount', () => {
  it('exports the canonical default paths and image size', () => {
    expect(DEFAULT_LAYERFS_ROOT).toBe('/var/lib/layerfs')
    expect(DEFAULT_LAYERFS_CACHE).toBe('/var/lib/layerfs/cache')
    expect(DEFAULT_LOOP_IMAGE_PATH).toBe('/var/lib/layerfs-backing/layerfs.img')
    expect(DEFAULT_LOOP_IMAGE_SIZE_GB).toBe(16)
  })

  it('quotes shell arguments safely and rejects NUL bytes', () => {
    expect(shellQuote('/var/lib/layerfs')).toBe("'/var/lib/layerfs'")
    expect(shellQuote("path/with'quote")).toBe("'path/with'\\''quote'")
    expect(() => shellQuote('bad\0arg')).toThrow(/NUL/u)
  })

  it('validates buildStorageMountScript options strictly', () => {
    expect(() => buildStorageMountScript({ root: 'relative/path' })).toThrow(/absolute POSIX path/u)
    expect(() => buildStorageMountScript({ root: '/' })).toThrow(/absolute POSIX path/u)
    expect(() => buildStorageMountScript({ root: '/bad\0root' })).toThrow(/NUL/u)
    expect(() => buildStorageMountScript({ imagePath: '/var/lib/layerfs/nested.img' })).toThrow(/outside the storage mount root/u)
    expect(() => buildStorageMountScript({ imagePath: '/var/lib/layerfs' })).toThrow(/outside the storage mount root/u)
    expect(() => buildStorageMountScript({ imageSizeGb: 0 })).toThrow(RangeError)
    expect(() => buildStorageMountScript({ imageSizeGb: Number.NaN })).toThrow(RangeError)
  })

  it('simulates idempotent mounted tiers (tmpfs, loop-ext4 via /dev/loop0, loop-ext4 via image file, native-fs)', () => {
    const work = makeTempDir()
    const binDir = join(work, 'bin')
    mkdirSync(binDir, { recursive: true })
    const root = join(work, 'mnt', 'layerfs')
    const img = join(work, 'backing', 'layerfs.img')
    const script = buildStorageMountScript({ root: `${root}/`, imagePath: img, imageSizeGb: 4 })

    const runCase = (fsType: string, mntSrc: string, createImg: boolean) => {
      rmSync(join(work, 'mnt'), { recursive: true, force: true })
      rmSync(join(work, 'backing'), { recursive: true, force: true })
      if (createImg) {
        mkdirSync(join(work, 'backing'), { recursive: true })
        writeFileSync(img, 'x')
      }
      writeStubBin(binDir, 'mountpoint', 'exit 0')
      writeStubBin(binDir, 'stat', `echo '${fsType}'`)
      writeStubBin(binDir, 'findmnt', `echo '${mntSrc}'`)
      return execFileSync('bash', ['-c', script], {
        env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
        encoding: 'utf8',
      })
    }

    expect(parseStorageTier(runCase('tmpfs', 'tmpfs', false))).toBe('tmpfs')
    expect(parseStorageTier(runCase('ext2/ext3', '/dev/loop0', false))).toBe('loop-ext4')
    expect(parseStorageTier(runCase('ext2/ext3', '/dev/vda1', true))).toBe('loop-ext4')
    expect(parseStorageTier(runCase('xfs', '/dev/vda1', false))).toBe('native-fs')
    expect(statSync(join(root, 'home')).mode & 0o777).toBe(0o700)
    expect(existsSync(join(root, 'cache'))).toBe(true)
  })

  it('selects native-fs directly when unmounted root sits on ext4/xfs/btrfs', () => {
    const work = makeTempDir()
    const binDir = join(work, 'bin')
    mkdirSync(binDir, { recursive: true })
    const root = join(work, 'layerfs')
    const img = join(work, 'backing', 'layerfs.img')

    writeStubBin(binDir, 'mountpoint', 'exit 1')
    writeStubBin(binDir, 'stat', 'echo xfs')

    const out = execFileSync('bash', ['-c', buildStorageMountScript({ root, imagePath: img })], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    })
    expect(parseStorageTier(out)).toBe('native-fs')
    expect(statSync(join(root, 'home')).mode & 0o777).toBe(0o700)
  })

  it('provisions sparse loop-ext4 capped at 75% free space on overlayfs and preserves pre-baked cache', () => {
    const work = makeTempDir()
    const binDir = join(work, 'bin')
    mkdirSync(binDir, { recursive: true })
    const root = join(work, 'layerfs')
    const img = join(work, 'backing', 'layerfs.img')
    const logFile = join(work, 'ops.log')

    // Seed pre-baked cache file in root/cache before mounting
    mkdirSync(join(root, 'cache'), { recursive: true })
    writeFileSync(join(root, 'cache', 'bundle.marker'), 'ready', 'utf8')

    writeStubBin(binDir, 'mountpoint', 'exit 1')
    writeStubBin(binDir, 'stat', 'echo overlayfs')
    // 4 GiB available -> 75% cap = 3 GiB (smaller than requested 16 GiB)
    writeStubBin(binDir, 'df', `printf 'Filesystem 1B-blocks Used Available Use%% Mounted\\noverlay 8000000000 100 4294967296 1%% /\\n'`)
    writeStubBin(binDir, 'truncate', `echo "truncate $*" >> '${logFile}'; printf 'sparse' > "$3"`)
    writeStubBin(binDir, 'mkfs.ext4', `echo "mkfs $*" >> '${logFile}'`)
    writeStubBin(binDir, 'mount', [
      `echo "mount $*" >> '${logFile}'`,
      'if [ "${1:-}" = "--bind" ]; then',
      '  cp -a "$2/." "$3/"',
      '  exit 0',
      'fi',
      'exit 0',
    ].join('\n'))
    writeStubBin(binDir, 'umount', 'exit 0')

    const out = execFileSync('bash', ['-c', buildStorageMountScript({ root, imagePath: img, imageSizeGb: 16 })], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    })

    expect(parseStorageTier(out)).toBe('loop-ext4')
    const ops = execFileSync('cat', [logFile], { encoding: 'utf8' })
    expect(ops).toContain('truncate -s 3221225472')
    expect(ops).toContain('mkfs -q -F -m 0 -E lazy_itable_init=1,lazy_journal_init=1,nodiscard')
    expect(ops).toContain('mount -o loop,discard,noatime')
    expect(existsSync(join(root, 'cache', 'bundle.marker'))).toBe(true)
    expect(statSync(join(root, 'home')).mode & 0o777).toBe(0o700)
  })

  it('falls back to tmpfs and removes partial image when loop mount fails or disk space is insufficient', () => {
    const work = makeTempDir()
    const binDir = join(work, 'bin')
    mkdirSync(binDir, { recursive: true })
    const root = join(work, 'layerfs')
    const img = join(work, 'backing', 'layerfs.img')

    writeStubBin(binDir, 'mountpoint', 'exit 1')
    writeStubBin(binDir, 'stat', 'echo overlayfs')
    writeStubBin(binDir, 'df', `printf 'Filesystem 1B-blocks Used Available Use%% Mounted\\noverlay 8000000000 100 4294967296 1%% /\\n'`)
    writeStubBin(binDir, 'truncate', 'printf "sparse" > "$3"')
    writeStubBin(binDir, 'mkfs.ext4', 'exit 0')
    writeStubBin(binDir, 'mount', [
      'if [ "${1:-}" = "-o" ]; then exit 1; fi',
      'if [ "${1:-}" = "-t" ] && [ "${2:-}" = "tmpfs" ]; then exit 0; fi',
      'exit 1',
    ].join('\n'))

    const out = execFileSync('bash', ['-c', buildStorageMountScript({ root, imagePath: img, imageSizeGb: 1 })], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    })
    expect(parseStorageTier(out)).toBe('tmpfs')
    expect(existsSync(img)).toBe(false)

    // Also test non-numeric df output falling back to tmpfs directly
    writeStubBin(binDir, 'df', 'echo broken')
    const out2 = execFileSync('bash', ['-c', buildStorageMountScript({ root: join(work, 'layerfs2'), imagePath: img })], {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ''}` },
      encoding: 'utf8',
    })
    expect(parseStorageTier(out2)).toBe('tmpfs')
  })

  it('parses the last MAYFLY_STORAGE_TIER line and rejects missing or malformed output', () => {
    expect(parseStorageTier('boot log\nMAYFLY_STORAGE_TIER=native-fs\nMAYFLY_STORAGE_TIER=loop-ext4\n')).toBe('loop-ext4')
    expect(parseStorageTier('MAYFLY_STORAGE_TIER=tmpfs')).toBe('tmpfs')
    expect(() => parseStorageTier('no sentinel here')).toThrow(/Unable to parse MAYFLY_STORAGE_TIER/u)
    expect(() => parseStorageTier('MAYFLY_STORAGE_TIER=bogus')).toThrow(/Unable to parse MAYFLY_STORAGE_TIER/u)
  })

  it('builds safe fstrim command and mandatory LayerFS environment variables', () => {
    expect(buildFstrimCommand()).toContain("fstrim '/var/lib/layerfs'")
    expect(buildFstrimCommand('/custom/root/')).toContain("fstrim '/custom/root'")
    expect(() => buildFstrimCommand('relative')).toThrow(/absolute POSIX path/u)

    const defaultEnv = buildLayerFsEnv()
    expect(defaultEnv).toEqual({
      LAYERFS_HOME: '/var/lib/layerfs/home',
      XDG_CACHE_HOME: '/var/lib/layerfs/cache',
    })
    expect(Object.isFrozen(defaultEnv)).toBe(true)

    const customEnv = buildLayerFsEnv('/mnt/lfs/home', '/mnt/lfs/cache')
    expect(customEnv).toEqual({
      LAYERFS_HOME: '/mnt/lfs/home',
      XDG_CACHE_HOME: '/mnt/lfs/cache',
    })
    expect(() => buildLayerFsEnv('', '/cache')).toThrow(/non-empty/u)
    expect(() => buildLayerFsEnv('/home', 'bad\0cache')).toThrow(/NUL/u)
  })
})
