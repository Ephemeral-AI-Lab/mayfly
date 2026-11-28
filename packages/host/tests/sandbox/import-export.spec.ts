/**
 * Unit tests for explicit one-way workspace Import/Export: hard secret
 * exclusions, default import/export exclusions, dual-granularity import selection,
 * pure-Node USTAR/PAX/GNU tar.gz packing and extraction, Git dirty previewing,
 * overwrite counting, atomic host writes with mode preservation, and
 * path-traversal / symlink-escape security rejection.
 *
 * @module
 */

import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_EXPORT_EXCLUDES,
  DEFAULT_IMPORT_EXCLUDES,
  HARD_SECRET_EXCLUDES,
  MAX_DIFF_INPUT_BYTES,
  SandboxImportExportError,
  applyExportToHost,
  assertSafeRelativePath,
  classifyTransferFile,
  collectImportFiles,
  collectImportSelection,
  computeUnifiedDiff,
  createImportTarGz,
  defaultCheckLocalGitDirty,
  extractTarGzEntries,
  filterUnifiedPatchExcludingPaths,
  formatCombinedPatch,
  importWorkspaceToSandbox,
  isBinaryBytes,
  isHardSecretPath,
  isWorkspaceMetadataPath,
  normalizeConflictPolicy,
  normalizeTargetDir,
  previewExportFromSandbox,
  readHostFileBytesSafe,
  readHostFileForDiffSafe,
  resolveTransferDiffMode,
  sha256FileSafe,
  sha256Hex,
  shouldComputeTransferDiff,
  shouldExcludeExportPath,
  shouldExcludeImportPath,
} from '../../src/sandbox/import-export.ts'

const execFileAsync = promisify(execFile)
const gunzipAsync = promisify(gunzip)
const gzipAsync = promisify(gzip)

const tempDirs: string[] = []

async function makeTempDir(prefix = 'mayfly-io-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function buildRawTarHeader(
  name: string,
  size: number,
  mode: number,
  typeFlag: string,
  prefix = '',
): Uint8Array {
  const header = new Uint8Array(512)
  header.set(Buffer.from(name, 'utf8').subarray(0, 100), 0)
  const writeOct = (off: number, len: number, val: number) => {
    const s = Math.max(0, val).toString(8).padStart(len - 1, '0').slice(-(len - 1))
    for (let i = 0; i < s.length; i += 1) header[off + i] = s.charCodeAt(i)
    header[off + len - 1] = 0
  }
  writeOct(100, 8, mode)
  writeOct(108, 8, 0)
  writeOct(116, 8, 0)
  writeOct(124, 12, size)
  writeOct(136, 12, 0)
  for (let i = 148; i < 156; i += 1) header[i] = 0x20
  header[156] = typeFlag === '\0' ? 0 : typeFlag.charCodeAt(0)
  header.set(Buffer.from('ustar\0', 'ascii'), 257)
  header[263] = 0x30
  header[264] = 0x30
  if (prefix !== '') {
    header.set(Buffer.from(prefix, 'utf8').subarray(0, 155), 345)
  }
  let sum = 0
  for (let i = 0; i < 512; i += 1) sum += header[i] ?? 0
  const chk = sum.toString(8).padStart(6, '0')
  for (let i = 0; i < 6; i += 1) header[148 + i] = chk.charCodeAt(i)
  header[154] = 0
  header[155] = 0x20
  return header
}

function padTarBlock(data: Uint8Array): Uint8Array {
  const rem = data.byteLength % 512
  if (rem === 0) return data
  const out = new Uint8Array(data.byteLength + (512 - rem))
  out.set(data)
  return out
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('Import and Export secret/artifact exclusions and targetDir', () => {
  it('enforces HARD_SECRET_EXCLUDES while allowing .env.example and .env.sample', () => {
    expect(HARD_SECRET_EXCLUDES.length).toBeGreaterThanOrEqual(6)
    expect(DEFAULT_IMPORT_EXCLUDES).toContain('node_modules/')
    expect(DEFAULT_EXPORT_EXCLUDES).toEqual([
      '.mayfly/',
      '.git/',
      'node_modules/',
      'dist/',
      'build/',
      'target/',
      '.venv/',
      'venv/',
      '__pycache__/',
      '.pytest_cache/',
      '.mypy_cache/',
      '.ruff_cache/',
      'coverage/',
    ])

    expect(isHardSecretPath('.env')).toBe(true)
    expect(isHardSecretPath('.ENV')).toBe(true)
    expect(isHardSecretPath('nested/.env.local')).toBe(true)
    expect(isHardSecretPath('nested/.Env.Local')).toBe(true)
    expect(isHardSecretPath('.env.production')).toBe(true)
    expect(isHardSecretPath('.env.example')).toBe(false)
    expect(isHardSecretPath('.ENV.EXAMPLE')).toBe(false)
    expect(isHardSecretPath('config/.env.sample')).toBe(false)
    expect(isHardSecretPath('config/.ENV.SAMPLE')).toBe(false)
    expect(isHardSecretPath('certs/server.pem')).toBe(true)
    expect(isHardSecretPath('certs/SERVER.PEM')).toBe(true)
    expect(isHardSecretPath('private.key')).toBe(true)
    expect(isHardSecretPath('PRIVATE.KEY')).toBe(true)
    expect(isHardSecretPath('ssh/id_rsa')).toBe(true)
    expect(isHardSecretPath('ssh/ID_RSA')).toBe(true)
    expect(isHardSecretPath('ssh/id_ed25519.pub')).toBe(true)
    expect(isHardSecretPath('ssh/ID_ED25519.PUB')).toBe(true)
    expect(isHardSecretPath('.credentials.yaml')).toBe(true)
    expect(isHardSecretPath('.Credentials.YAML')).toBe(true)
    expect(isHardSecretPath('')).toBe(false)
    expect(isHardSecretPath('src/index.ts')).toBe(false)
  })

  it('applies default/extra import excludes and export includeIgnored rules', () => {
    expect(DEFAULT_IMPORT_EXCLUDES).toContain('.mayfly/')
    expect(DEFAULT_IMPORT_EXCLUDES).toContain('.git/')
    expect(DEFAULT_IMPORT_EXCLUDES).not.toContain('.git/objects/pack/*.tmp')
    expect(shouldExcludeImportPath('.mayfly/sandbox.json')).toBe(true)
    expect(shouldExcludeImportPath('.MAYFLY/sandbox.json')).toBe(true)
    expect(shouldExcludeImportPath('.mayfly/sandbox.state.json')).toBe(true)
    expect(shouldExcludeImportPath('nested/.mayfly/.gitignore')).toBe(true)
    expect(shouldExcludeImportPath('nested/.Mayfly/state.json')).toBe(true)
    expect(isWorkspaceMetadataPath('.mayfly')).toBe(true)
    expect(isWorkspaceMetadataPath('.MAYFLY')).toBe(true)
    expect(isWorkspaceMetadataPath('.mayfly/sandbox.json')).toBe(true)
    expect(isWorkspaceMetadataPath('.MAYFLY/sandbox.json')).toBe(true)
    expect(isWorkspaceMetadataPath('sub/.mayfly/sandbox.state.json')).toBe(true)
    expect(isWorkspaceMetadataPath('sub/.Mayfly/sandbox.state.json')).toBe(true)
    expect(isWorkspaceMetadataPath('.mayfly-notes/readme.md')).toBe(false)
    expect(isWorkspaceMetadataPath('')).toBe(false)
    expect(shouldExcludeImportPath('node_modules/pkg/index.js')).toBe(true)
    expect(shouldExcludeImportPath('packages/a/dist/out.js')).toBe(true)
    expect(shouldExcludeImportPath('.git/HEAD')).toBe(true)
    expect(shouldExcludeImportPath('.git/index')).toBe(true)
    expect(shouldExcludeImportPath('.git/objects/pack/pack-1.tmp')).toBe(true)
    expect(shouldExcludeImportPath('sub/.git/config')).toBe(true)
    expect(shouldExcludeImportPath('coverage/lcov.info')).toBe(true)
    expect(shouldExcludeImportPath('__pycache__/mod.pyc')).toBe(true)
    expect(shouldExcludeImportPath('.pytest_cache/v/cache/nodeids')).toBe(true)
    expect(shouldExcludeImportPath('venv/bin/python')).toBe(true)
    expect(shouldExcludeImportPath('.mypy_cache/3.11/mod.json')).toBe(true)
    expect(shouldExcludeImportPath('.ruff_cache/0.1/cache')).toBe(true)
    expect(shouldExcludeImportPath('src/index.ts')).toBe(false)
    expect(shouldExcludeImportPath('src/debug.log', ['*.log', ' '])).toBe(true)
    expect(shouldExcludeImportPath('docs/gen/a.md', ['docs/**/*.md'])).toBe(true)
    expect(shouldExcludeImportPath('custom/sub/x.txt', ['custom/'])).toBe(true)
    expect(shouldExcludeImportPath('.env', [])).toBe(true)

    expect(shouldExcludeExportPath('.mayfly/sandbox.json')).toBe(true)
    expect(shouldExcludeExportPath('.mayfly/sandbox.json', true)).toBe(true)
    expect(shouldExcludeExportPath('.git/HEAD')).toBe(true)
    expect(shouldExcludeExportPath('.git/HEAD', true)).toBe(false)
    expect(shouldExcludeExportPath('node_modules/dep/index.js')).toBe(true)
    expect(shouldExcludeExportPath('node_modules/dep/index.js', true)).toBe(false)
    expect(shouldExcludeExportPath('dist/bundle.js', false)).toBe(true)
    expect(shouldExcludeExportPath('build/app.o', false)).toBe(true)
    expect(shouldExcludeExportPath('target/release/app', false)).toBe(true)
    expect(shouldExcludeExportPath('.venv/bin/python', false)).toBe(true)
    expect(shouldExcludeExportPath('venv/bin/python', false)).toBe(true)
    expect(shouldExcludeExportPath('__pycache__/a.pyc', false)).toBe(true)
    expect(shouldExcludeExportPath('.pytest_cache/v/cache/nodeids', false)).toBe(true)
    expect(shouldExcludeExportPath('.pytest_cache/v/cache/nodeids', true)).toBe(false)
    expect(shouldExcludeExportPath('.mypy_cache/3.11/mod.json', false)).toBe(true)
    expect(shouldExcludeExportPath('.ruff_cache/0.1/cache', false)).toBe(true)
    expect(shouldExcludeExportPath('coverage/index.html', false)).toBe(true)
    expect(shouldExcludeExportPath('src/app.ts', false)).toBe(false)
  })

  it('validates safe relative paths and targetDir, rejecting traversal, NUL, and .mayfly', () => {
    expect(assertSafeRelativePath('./src/a.ts')).toBe('src/a.ts')
    expect(assertSafeRelativePath('a\\b\\c.ts')).toBe('a/b/c.ts')
    expect(() => assertSafeRelativePath('')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('.')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('a\0b')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('/etc/passwd')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('C:\\Windows\\win.ini')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('../escape.txt')).toThrow(SandboxImportExportError)
    expect(() => assertSafeRelativePath('a/../../escape.txt')).toThrow(SandboxImportExportError)

    expect(normalizeTargetDir(undefined)).toBeUndefined()
    expect(normalizeTargetDir('')).toBeUndefined()
    expect(normalizeTargetDir('   ')).toBeUndefined()
    expect(normalizeTargetDir('.')).toBeUndefined()
    expect(normalizeTargetDir('./')).toBeUndefined()
    expect(normalizeTargetDir('./.')).toBeUndefined()
    expect(normalizeTargetDir('...')).toBe('...')
    expect(normalizeTargetDir('vendor/lib/')).toBe('vendor/lib')
    expect(() => normalizeTargetDir('..')).toThrow(expect.objectContaining({ code: 'PATH_TRAVERSAL' }))
    expect(() => normalizeTargetDir('../')).toThrow(expect.objectContaining({ code: 'PATH_TRAVERSAL' }))
    expect(() => normalizeTargetDir('../..')).toThrow(expect.objectContaining({ code: 'PATH_TRAVERSAL' }))
    expect(() => normalizeTargetDir('.mayfly')).toThrow(SandboxImportExportError)
    expect(() => normalizeTargetDir('.MAYFLY')).toThrow(SandboxImportExportError)
    expect(() => normalizeTargetDir('sub/.mayfly/x')).toThrow(SandboxImportExportError)
    expect(() => normalizeTargetDir('../outside')).toThrow(SandboxImportExportError)
  })
})

describe('collectImportSelection, collectImportFiles, createImportTarGz, and extractTarGzEntries', () => {
  it('collects workspace files with secret counts, packs USTAR/PAX tar.gz, and extracts with modes', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir('mayfly-outside-')
    await writeFile(path.join(outside, 'secret.txt'), 'outside')

    await mkdir(path.join(root, 'src'), { recursive: true })
    await mkdir(path.join(root, 'assets'), { recursive: true })
    await mkdir(path.join(root, '.git', 'objects', 'pack'), { recursive: true })
    await mkdir(path.join(root, '.mayfly'), { recursive: true })
    await mkdir(path.join(root, '.MAYFLY'), { recursive: true })
    await mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true })
    await mkdir(path.join(root, 'dist'), { recursive: true })
    const longDir = path.join(root, 'deep', 'a'.repeat(40), 'b'.repeat(40), 'c'.repeat(30))
    await mkdir(longDir, { recursive: true })

    const binaryPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0xff])
    await writeFile(path.join(root, 'assets', 'icon.png'), binaryPng)
    await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeFile(path.join(root, '.git', 'objects', 'pack', 'pack-1.idx'), Buffer.from([0xff, 0x74, 0x4f, 0x63, 0x00, 0x00, 0x00, 0x02]))
    await writeFile(path.join(root, '.mayfly', 'sandbox.json'), '{"template":"base"}\n')
    await writeFile(path.join(root, '.MAYFLY', 'sandbox.json'), '{"template":"upper"}\n')
    await writeFile(path.join(root, '.mayfly', 'sandbox.state.json'), '{"sandboxId":"sbx-1"}\n')
    await writeFile(path.join(root, 'src', 'app.ts'), 'export const x = 1\n')
    await writeFile(path.join(root, 'run.sh'), '#!/bin/sh\necho ok\n')
    await chmod(path.join(root, 'run.sh'), 0o755)
    await writeFile(path.join(root, 'exact512.txt'), 'x'.repeat(512))
    await writeFile(path.join(root, 'empty.txt'), '')
    await writeFile(path.join(root, '.env'), 'SECRET=1\n')
    await writeFile(path.join(root, 'src', '.env.local'), 'SECRET=2\n')
    await writeFile(path.join(root, '.env.example'), 'SECRET=\n')
    await writeFile(path.join(root, 'key.pem'), 'PRIVATE KEY')
    await writeFile(path.join(root, 'node_modules', 'dep', 'index.js'), 'ignored')
    await writeFile(path.join(root, 'dist', 'bundle.js'), 'ignored')
    await writeFile(path.join(root, 'ignored.tmp'), 'ignored by extraExcludes')
    await writeFile(path.join(longDir, 'long-file-name.txt'), 'pax-ok')
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'escape-link.txt'))

    const selection = await collectImportSelection(root, { extraExcludes: ['ignored.tmp', '.env'] })
    expect(selection.excludedSecretsCount).toBe(3)
    const files = selection.files
    expect(files).toContain('.env.example')
    expect(files).toContain('assets/icon.png')
    expect(files).toContain('empty.txt')
    expect(files).toContain('run.sh')
    expect(files).toContain('src/app.ts')
    expect(files.some(f => f.endsWith('long-file-name.txt'))).toBe(true)
    expect(files).not.toContain('.env')
    expect(files).not.toContain('key.pem')
    expect(files).not.toContain('ignored.tmp')
    expect(files).not.toContain('escape-link.txt')
    expect(files.some(f => f.startsWith('.git/'))).toBe(false)
    expect(files.some(f => f.startsWith('node_modules/'))).toBe(false)
    expect(files.some(f => f.startsWith('dist/'))).toBe(false)
    expect(files.some(f => f.startsWith('.mayfly/'))).toBe(false)
    expect(files.some(f => f.startsWith('.MAYFLY/'))).toBe(false)

    expect(await collectImportFiles(root, ['ignored.tmp'])).toEqual(files)

    const archive = await createImportTarGz(root, files)
    expect(archive[0]).toBe(0x1f)
    expect(archive[1]).toBe(0x8b)

    // Verify our pure-Node tar.gz reader extracts all entries (including NUL-bearing binary files) and preserves +x mode bits and PAX long names
    const parsedEntries = await extractTarGzEntries(archive)
    expect(parsedEntries.map(e => e.path)).toEqual(files)
    const iconEntry = parsedEntries.find(e => e.path === 'assets/icon.png')
    expect(Buffer.from(iconEntry!.content)).toEqual(binaryPng)
    const runEntry = parsedEntries.find(e => e.path === 'run.sh')
    expect(runEntry?.mode).toBe(0o755)
    expect(Buffer.from(runEntry!.content).toString('utf8')).toBe('#!/bin/sh\necho ok\n')
    const longRel = files.find(f => f.endsWith('long-file-name.txt'))!
    const longEntry = parsedEntries.find(e => e.path === longRel)
    expect(Buffer.from(longEntry!.content).toString('utf8')).toBe('pax-ok')

    // Verify archive extracts cleanly using system tar
    const extractDir = await makeTempDir('mayfly-extract-')
    const archiveFile = path.join(extractDir, 'seed.tar.gz')
    await writeFile(archiveFile, archive)
    const outDir = path.join(extractDir, 'out')
    await mkdir(outDir)
    await execFileAsync('tar', ['-xzf', archiveFile, '-C', outDir])
    expect(await readFile(path.join(outDir, 'src', 'app.ts'), 'utf8')).toBe('export const x = 1\n')
    expect(await readFile(path.join(outDir, 'empty.txt'), 'utf8')).toBe('')
    expect(await readFile(path.join(outDir, longRel), 'utf8')).toBe('pax-ok')

    // Also verify gunzip returns valid 512-byte-aligned tar payload
    const rawTar = await gunzipAsync(archive)
    expect(rawTar.byteLength % 512).toBe(0)

    // Refuses explicitly passed secret, workspace metadata, leaf symlink, or parent-dir symlink
    await symlink(outside, path.join(root, 'escape-dir-link'))
    await expect(createImportTarGz(root, ['.env'])).rejects.toMatchObject({ code: 'SECRET_BLOCKED' })
    await expect(createImportTarGz(root, ['.ENV'])).rejects.toMatchObject({ code: 'SECRET_BLOCKED' })
    await expect(createImportTarGz(root, ['.mayfly/sandbox.json'])).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(createImportTarGz(root, ['.MAYFLY/sandbox.json'])).rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(createImportTarGz(root, ['escape-link.txt'])).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
    await expect(createImportTarGz(root, ['escape-dir-link/secret.txt'])).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
  })

  it('supports targeted paths mode without applying DEFAULT_IMPORT_EXCLUDES and enforces strict security checks', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir('mayfly-outside-paths-')
    await writeFile(path.join(outside, 'secret.txt'), 'outside')

    await mkdir(path.join(root, 'src'), { recursive: true })
    await mkdir(path.join(root, 'dist'), { recursive: true })
    await mkdir(path.join(root, 'sub', '.mayfly'), { recursive: true })
    await mkdir(path.join(root, 'secret-dir'), { recursive: true })
    await writeFile(path.join(root, 'src', 'a.ts'), 'a\n')
    await writeFile(path.join(root, 'src', 'b.ts'), 'b\n')
    await writeFile(path.join(root, 'dist', 'bundle.js'), 'bundle\n')
    await writeFile(path.join(root, 'sub', 'ok.txt'), 'ok\n')
    await writeFile(path.join(root, 'sub', '.mayfly', 'sandbox.json'), '{}')
    await writeFile(path.join(root, '.env'), 'SECRET=1')
    await writeFile(path.join(root, 'secret-dir', 'private.key'), 'KEY')
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'link.txt'))
    await symlink(outside, path.join(root, 'link-dir'))
    await symlink(path.join(outside, 'secret.txt'), path.join(root, 'sub', 'inner-link.txt'))

    // Explicitly targeted dist/ and overlapping src + src/a.ts pass through, deduplicated, skipping .mayfly and inner symlinks
    const res = await collectImportSelection(root, { paths: ['dist', 'src', 'src/a.ts', 'sub'] })
    expect(res).toEqual({
      files: ['dist/bundle.js', 'src/a.ts', 'src/b.ts', 'sub/ok.txt'],
      excludedSecretsCount: 0,
    })

    // Security rejections (including empty paths: [] never escalating to full workspace)
    await expect(collectImportSelection(root, { paths: [] }))
      .rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(collectImportSelection(root, { paths: ['../escape'] }))
      .rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })
    await expect(collectImportSelection(root, { paths: ['.mayfly/sandbox.json'] }))
      .rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(collectImportSelection(root, { paths: ['.MAYFLY/sandbox.json'] }))
      .rejects.toMatchObject({ code: 'INVALID_PATH' })
    await expect(collectImportSelection(root, { paths: ['link.txt'] }))
      .rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
    await expect(collectImportSelection(root, { paths: ['link-dir/secret.txt'] }))
      .rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
    await expect(collectImportSelection(root, { paths: ['.env'] }))
      .rejects.toMatchObject({ code: 'SECRET_BLOCKED' })
    await expect(collectImportSelection(root, { paths: ['.ENV'] }))
      .rejects.toMatchObject({ code: 'SECRET_BLOCKED' })
    await expect(collectImportSelection(root, { paths: ['secret-dir'] }))
      .rejects.toMatchObject({ code: 'SECRET_BLOCKED' })
    await expect(collectImportSelection(root, { paths: ['missing/file.ts'] }))
      .rejects.toMatchObject({ code: 'PATH_NOT_FOUND' })
    await expect(collectImportSelection(root, { paths: ['src/a.ts/not-a-dir'] }))
      .rejects.toMatchObject({ code: 'PATH_NOT_FOUND' })
  })

  it('extractTarGzEntries supports system tar, PAX/GNU long names, USTAR prefix, and rejects unsafe entries', async () => {
    const dir = await makeTempDir('mayfly-tar-read-')
    const archiveOutDir = await makeTempDir('mayfly-tar-out-')
    await mkdir(path.join(dir, 'sub'), { recursive: true })
    await writeFile(path.join(dir, 'sub', 'tool.sh'), '#!/bin/sh\n')
    await chmod(path.join(dir, 'sub', 'tool.sh'), 0o755)
    const tgzPath = path.join(archiveOutDir, 'sys.tar.gz')
    await execFileAsync('tar', ['-czf', tgzPath, '-C', dir, '.'])
    const sysEntries = await extractTarGzEntries(await readFile(tgzPath))
    expect(sysEntries).toHaveLength(1)
    expect(sysEntries[0]?.path).toBe('sub/tool.sh')
    expect((sysEntries[0]?.mode ?? 0) & 0o777).toBe(0o755)

    // Craft archive with global PAX size (must NOT corrupt metadata headers 'x'/'L'), USTAR prefix, GNU longname ('L'), setuid mode masking, base-256 size, old '\0' regular file, and dir ('5')
    const paxGlobal = Buffer.from('12 foo=bar\n12 size=999\n', 'utf8')
    const paxSizeRecord = Buffer.from('10 size=5\n', 'utf8')
    const longPathBytes = Buffer.from('deep/' + 'x'.repeat(110) + '.txt\0', 'utf8')
    const filePayload = Buffer.from('hello', 'utf8')
    const base256Header = buildRawTarHeader('b256.txt', 0, 0o4755, '0')
    for (let i = 124; i < 136; i += 1) base256Header[i] = 0
    base256Header[124] = 0x80
    base256Header[135] = 5
    let bSum = 0
    for (let i = 0; i < 512; i += 1) bSum += i >= 148 && i < 156 ? 0x20 : (base256Header[i] ?? 0)
    const bChk = bSum.toString(8).padStart(6, '0')
    for (let i = 0; i < 6; i += 1) base256Header[148 + i] = bChk.charCodeAt(i)
    base256Header[154] = 0
    base256Header[155] = 0x20
    const paxOverrideSize = Buffer.from('10 size=5\n', 'utf8')
    const tarChunks = [
      buildRawTarHeader('PaxGlobal', paxGlobal.byteLength, 0o644, 'g'),
      padTarBlock(paxGlobal),
      buildRawTarHeader('sub/', 0, 0o755, '5'),
      buildRawTarHeader('PaxSize', paxSizeRecord.byteLength, 0o644, 'x'),
      padTarBlock(paxSizeRecord),
      buildRawTarHeader('old.txt', 0, 0o644, '\0'),
      padTarBlock(filePayload),
      buildRawTarHeader('PaxB256', paxOverrideSize.byteLength, 0o644, 'x'),
      padTarBlock(paxOverrideSize),
      base256Header,
      padTarBlock(filePayload),
      buildRawTarHeader('PaxLeaf', paxOverrideSize.byteLength, 0o644, 'x'),
      padTarBlock(paxOverrideSize),
      buildRawTarHeader('leaf.txt', filePayload.byteLength, 0o2755, '0', 'ustar-prefix'),
      padTarBlock(filePayload),
      buildRawTarHeader('PaxLong', paxOverrideSize.byteLength, 0o644, 'x'),
      padTarBlock(paxOverrideSize),
      buildRawTarHeader('././@LongLink', longPathBytes.byteLength, 0o644, 'L'),
      padTarBlock(longPathBytes),
      buildRawTarHeader('ignored-short', filePayload.byteLength, 0o644, '0'),
      padTarBlock(filePayload),
      new Uint8Array(1024),
    ]
    const validArchive = await gzipAsync(Buffer.concat(tarChunks))
    const extracted = await extractTarGzEntries(validArchive)
    expect(extracted.map(e => e.path)).toEqual([
      'old.txt',
      'b256.txt',
      'ustar-prefix/leaf.txt',
      `deep/${'x'.repeat(110)}.txt`,
    ])
    // Setuid/setgid special mode bits (0o4755 / 0o2755) are masked to 0o755
    expect(extracted[1]?.mode).toBe(0o755)
    expect(extracted[2]?.mode).toBe(0o755)

    // Rejects symlink ('2'), hardlink ('1'), device ('3'), traversal ('../evil'), dir traversal, bad checksum, truncated
    const rejectCases: Array<{ chunks: Uint8Array[], code: string }> = [
      {
        chunks: [buildRawTarHeader('bad-link', 0, 0o777, '2'), new Uint8Array(1024)],
        code: 'SYMLINK_ESCAPE',
      },
      {
        chunks: [buildRawTarHeader('bad-hard', 0, 0o644, '1'), new Uint8Array(1024)],
        code: 'SYMLINK_ESCAPE',
      },
      {
        chunks: [buildRawTarHeader('bad-dev', 0, 0o600, '3'), new Uint8Array(1024)],
        code: 'INVALID_PATH',
      },
      {
        chunks: [buildRawTarHeader('../evil.txt', 0, 0o644, '0'), new Uint8Array(1024)],
        code: 'PATH_TRAVERSAL',
      },
      {
        chunks: [buildRawTarHeader('../evil-dir/', 0, 0o755, '5'), new Uint8Array(1024)],
        code: 'PATH_TRAVERSAL',
      },
      {
        chunks: [(() => { const h = buildRawTarHeader('a.txt', 0, 0o644, '0'); h[148] = 0x39; return h })()],
        code: 'IMPORT_FAILED',
      },
      {
        chunks: [buildRawTarHeader('trunc.txt', 100, 0o644, '0')],
        code: 'IMPORT_FAILED',
      },
      {
        chunks: [(() => {
          const h = buildRawTarHeader('bad-oct.txt', 0, 0o644, '0')
          h[100] = 0x5a // 'Z' invalid octal
          let sum = 0
          for (let i = 0; i < 512; i += 1) sum += i >= 148 && i < 156 ? 0x20 : (h[i] ?? 0)
          const chk = sum.toString(8).padStart(6, '0')
          for (let i = 0; i < 6; i += 1) h[148 + i] = chk.charCodeAt(i)
          h[154] = 0
          h[155] = 0x20
          return h
        })()],
        code: 'IMPORT_FAILED',
      },
    ]
    for (const tc of rejectCases) {
      const gz = await gzipAsync(Buffer.concat(tc.chunks))
      await expect(extractTarGzEntries(gz)).rejects.toMatchObject({ code: tc.code })
    }
  })

  it('uploads and extracts workspace archive to sandbox seedDir, supports dryRun, and handles failures', async () => {
    const root = await makeTempDir()
    await writeFile(path.join(root, 'hello.txt'), 'hi')
    await writeFile(path.join(root, '.env'), 'SECRET=1')

    const uploadBytes = vi.fn(async () => undefined)
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, aborted: false }))

    const dry = await importWorkspaceToSandbox(root, {
      uploadBytes,
      exec,
      seedDir: '/var/lib/seed',
      targetDir: 'sub',
      dryRun: true,
    })
    expect(dry).toMatchObject({
      fileCount: 1,
      seedDir: '/var/lib/seed',
      files: ['hello.txt'],
      excludedSecretsCount: 1,
      mode: 'workspace',
      targetDir: 'sub',
    })
    expect(uploadBytes).not.toHaveBeenCalled()
    expect(exec).not.toHaveBeenCalled()

    const res = await importWorkspaceToSandbox(root, {
      uploadBytes,
      exec,
      seedDir: '/var/lib/seed',
      paths: ['hello.txt'],
    })
    expect(res).toMatchObject({
      fileCount: 1,
      seedDir: '/var/lib/seed',
      files: ['hello.txt'],
      excludedSecretsCount: 0,
      mode: 'paths',
      targetDir: null,
    })
    expect(res.archiveBytes).toBeGreaterThan(0)
    expect(uploadBytes).toHaveBeenCalledTimes(1)
    expect(exec).toHaveBeenCalledWith(expect.objectContaining({
      env: { MAYFLY_SEED_DIR: '/var/lib/seed', MAYFLY_ARCHIVE_PATH: '/tmp/mayfly-workspace-seed.tar.gz' },
    }))

    await expect(importWorkspaceToSandbox(root, {
      uploadBytes,
      exec: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false, aborted: true }),
      seedDir: '/var/lib/seed',
    })).rejects.toMatchObject({ code: 'ABORTED' })

    await expect(importWorkspaceToSandbox(root, {
      uploadBytes,
      exec: async () => ({ exitCode: 2, stdout: '', stderr: 'tar failed', timedOut: false, aborted: false }),
      seedDir: '/var/lib/seed',
      remoteArchivePath: '/tmp/custom.tgz',
      signal: new AbortController().signal,
    })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })

    await expect(importWorkspaceToSandbox(root, {
      uploadBytes,
      exec: async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true, aborted: false }),
      seedDir: '/var/lib/seed',
    })).rejects.toMatchObject({ code: 'IMPORT_FAILED' })
  })
})

describe('previewExportFromSandbox & applyExportToHost', () => {
  it('checks local git dirty status, filters branch vs paths mode, and computes overwriteCount', async () => {
    const nonGit = await makeTempDir()
    expect(await defaultCheckLocalGitDirty(nonGit)).toBe(false)

    const repo = await makeTempDir('mayfly-git-')
    await execFileAsync('git', ['init'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    await writeFile(path.join(repo, 'a.txt'), 'v1\n')
    await execFileAsync('git', ['add', 'a.txt'], { cwd: repo })
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: repo })
    expect(await defaultCheckLocalGitDirty(repo)).toBe(false)

    await writeFile(path.join(repo, 'a.txt'), 'v2\n')
    expect(await defaultCheckLocalGitDirty(repo)).toBe(true)

    const preview = await previewExportFromSandbox(
      repo,
      [{ path: 'a.txt', status: 'modified', sizeBytes: 3 }],
      'diff --git a/a.txt',
    )
    expect(preview).toEqual({
      hostRoot: repo,
      localDirty: true,
      files: [{ path: 'a.txt', status: 'modified', sizeBytes: 3 }],
      patch: 'diff --git a/a.txt',
      mode: 'branch',
      targetDir: null,
      overwriteCount: 1,
    })

    // Branch mode excludes DEFAULT_EXPORT_EXCLUDES unless includeIgnored is true
    const branchFiltered = await previewExportFromSandbox(
      repo,
      [
        { path: 'a.txt', status: 'modified' },
        { path: 'new.txt', status: 'added' },
        { path: 'gone.txt', status: 'deleted' },
        { path: '.git/HEAD', status: 'modified' },
        { path: 'dist/out.js', status: 'added' },
        { path: '.mayfly/sandbox.json', status: 'modified' },
        { path: 'sub/.mayfly/sandbox.state.json', status: 'deleted' },
      ],
      '',
      { branch: 'work', gitStatusRunner: async () => false, signal: new AbortController().signal },
    )
    expect(branchFiltered).toMatchObject({
      localDirty: false,
      mode: 'branch',
      branch: 'work',
      targetDir: null,
      overwriteCount: 1,
    })
    expect(branchFiltered.files.map(f => f.path)).toEqual(['a.txt', 'new.txt', 'gone.txt'])

    // includeIgnored includes .git/ and dist/, still hard-excludes .mayfly/
    const branchIgnored = await previewExportFromSandbox(
      repo,
      [
        { path: '.git/HEAD', status: 'modified' },
        { path: 'dist/out.js', status: 'added' },
        { path: '.mayfly/sandbox.json', status: 'modified' },
      ],
      '',
      { includeIgnored: true, gitStatusRunner: async () => false },
    )
    expect(branchIgnored.files.map(f => f.path)).toEqual(['.git/HEAD', 'dist/out.js'])

    // paths mode allows dist/ and .git/, still hard-excludes .mayfly/, and resolves overwriteCount under targetDir
    await mkdir(path.join(repo, 'out', 'dist'), { recursive: true })
    await writeFile(path.join(repo, 'out', 'dist', 'out.js'), 'existing')
    const pathsPreview = await previewExportFromSandbox(
      repo,
      [
        { path: 'dist/out.js', status: 'modified' },
        { path: '.mayfly/sandbox.json', status: 'modified' },
      ],
      '',
      { mode: 'paths', branch: 'feat-1', targetDir: 'out', gitStatusRunner: async () => true },
    )
    expect(pathsPreview).toMatchObject({
      mode: 'paths',
      branch: 'feat-1',
      targetDir: 'out',
      overwriteCount: 1,
    })
    expect(pathsPreview.files.map(f => f.path)).toEqual(['dist/out.js'])

    // Rejects symlinked targetDir during preview
    const outside = await makeTempDir('mayfly-outside-preview-')
    await symlink(outside, path.join(repo, 'sym-out'))
    await expect(previewExportFromSandbox(
      repo,
      [{ path: 'x.txt', status: 'added' }],
      '',
      { targetDir: 'sym-out' },
    )).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })

    // Non-ENOENT delete failure (deleting a directory) propagates
    const dirTarget = path.join(repo, 'sub-dir')
    await mkdir(dirTarget)
    await expect(applyExportToHost(repo, [{ path: 'sub-dir', status: 'deleted' }], { allowDirty: true }))
      .rejects.toThrow()

    const ac = new AbortController()
    ac.abort()
    await expect(defaultCheckLocalGitDirty(repo, ac.signal)).rejects.toThrow()
  })

  it('supports targetDir, skipDirtyCheck, +x mode preservation, dryRun, atomic writes/deletes, and traversal/symlink guards', async () => {
    const root = await makeTempDir()
    const outside = await makeTempDir('mayfly-outside-')
    await writeFile(path.join(outside, 'victim.txt'), 'keep')
    await writeFile(path.join(root, 'remove-me.txt'), 'bye')

    // Dirty guard
    await expect(applyExportToHost(root, [{ path: 'a.txt', status: 'added', content: 'hi' }], {
      gitStatusRunner: async () => true,
    })).rejects.toMatchObject({ code: 'LOCAL_DIRTY' })

    // skipDirtyCheck bypasses dirty check (used by paths mode)
    const skipDirtyRes = await applyExportToHost(root, [
      { path: 'script.sh', status: 'added', content: '#!/bin/sh\necho ok\n', mode: 0o100755 },
    ], {
      skipDirtyCheck: true,
      targetDir: 'exported',
      gitStatusRunner: async () => true,
    })
    expect(skipDirtyRes).toEqual({
      applied: ['exported/script.sh'],
      deleted: [],
      skipped: [],
    })
    expect((await stat(path.join(root, 'exported', 'script.sh'))).mode & 0o777).toBe(0o755)

    // Dry run
    const dry = await applyExportToHost(root, [
      { path: 'new/file.txt', status: 'added', content: 'hello' },
      { path: 'remove-me.txt', status: 'deleted' },
    ], { dryRun: true, gitStatusRunner: async () => false })
    expect(dry).toEqual({ applied: ['new/file.txt'], deleted: ['remove-me.txt'], skipped: [] })
    expect(await readFile(path.join(root, 'remove-me.txt'), 'utf8')).toBe('bye')

    // Real atomic apply + delete + skip absent delete
    const applied = await applyExportToHost(root, [
      { path: 'new/file.txt', status: 'added', content: 'hello', mode: 0o644 },
      { path: 'bin.dat', status: 'modified', content: new Uint8Array([1, 2, 3]) },
      { path: 'remove-me.txt', status: 'deleted' },
      { path: 'already-gone.txt', status: 'deleted' },
    ], { allowDirty: true })
    expect(applied).toEqual({
      applied: ['new/file.txt', 'bin.dat'],
      deleted: ['remove-me.txt'],
      skipped: ['already-gone.txt'],
    })
    expect(await readFile(path.join(root, 'new', 'file.txt'), 'utf8')).toBe('hello')
    expect(await readFile(path.join(root, 'bin.dat'))).toEqual(Buffer.from([1, 2, 3]))

    // Traversal attack rejected before writing anything
    await expect(applyExportToHost(root, [
      { path: 'good.txt', status: 'added', content: 'should-not-write' },
      { path: '../outside.txt', status: 'added', content: 'evil' },
    ], { allowDirty: true })).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    // Rejects invalid targetDir (.mayfly / traversal)
    await expect(applyExportToHost(root, [{ path: 'a.txt', status: 'added', content: 'x' }], {
      allowDirty: true,
      targetDir: '.mayfly',
    })).rejects.toMatchObject({ code: 'INVALID_PATH' })

    // Symlink file target rejected
    await symlink(path.join(outside, 'victim.txt'), path.join(root, 'sym-file.txt'))
    await expect(applyExportToHost(root, [
      { path: 'sym-file.txt', status: 'modified', content: 'evil' },
    ], { allowDirty: true })).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
    expect(await readFile(path.join(outside, 'victim.txt'), 'utf8')).toBe('keep')

    // Symlink parent directory escape rejected
    await symlink(outside, path.join(root, 'sym-dir'))
    await expect(applyExportToHost(root, [
      { path: 'sym-dir/pwned.txt', status: 'added', content: 'evil' },
    ], { allowDirty: true })).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })

    // .mayfly metadata files are never overwritten or deleted during export
    await mkdir(path.join(root, '.mayfly'), { recursive: true })
    await writeFile(path.join(root, '.mayfly', 'sandbox.json'), '{"template":"keep"}\n')
    const drySkipped = await applyExportToHost(root, [
      { path: '.mayfly/sandbox.json', status: 'modified', content: '{"template":"evil"}' },
      { path: '.mayfly/sandbox.state.json', status: 'deleted' },
      { path: 'src/ok.ts', status: 'added', content: 'ok' },
    ], { dryRun: true, allowDirty: true })
    expect(drySkipped).toEqual({
      applied: ['src/ok.ts'],
      deleted: [],
      skipped: ['.mayfly/sandbox.json', '.mayfly/sandbox.state.json'],
    })
    const realSkipped = await applyExportToHost(root, [
      { path: '.mayfly/sandbox.json', status: 'deleted' },
      { path: 'nested/.mayfly/new.txt', status: 'added', content: 'skip' },
      { path: 'src/ok.ts', status: 'added', content: 'ok' },
    ], { allowDirty: true })
    expect(realSkipped).toEqual({
      applied: ['src/ok.ts'],
      deleted: [],
      skipped: ['.mayfly/sandbox.json', 'nested/.mayfly/new.txt'],
    })
    expect(await readFile(path.join(root, '.mayfly', 'sandbox.json'), 'utf8')).toBe('{"template":"keep"}\n')

    // Atomic write failure (e.g. target is an existing directory) cleans up sibling temp file
    await mkdir(path.join(root, 'existing-dir'), { recursive: true })
    await expect(applyExportToHost(root, [
      { path: 'existing-dir', status: 'added', content: 'conflict' },
    ], { allowDirty: true })).rejects.toThrow()
  })

  it('computes sha256Hex, detects binary bytes, classifies all 3-way transfer states, and formats combined patches', async () => {
    expect(sha256Hex(new Uint8Array())).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex(Buffer.from('hello\n', 'utf8'))).toBe('5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03')

    // isBinaryBytes (including multi-byte UTF-8 boundary at exact 8192-byte cut)
    expect(isBinaryBytes(new Uint8Array())).toBe(false)
    expect(isBinaryBytes(Buffer.from('hello 世界 🚀\n', 'utf8'))).toBe(false)
    expect(isBinaryBytes(Buffer.from('a'.repeat(9000), 'utf8'))).toBe(false)
    // 3-byte CJK char ('中') straddling byte 8191..8193 and 4-byte emoji ('🚀') straddling byte 8190..8193
    expect(isBinaryBytes(Buffer.from(`${'a'.repeat(8191)}中tail`, 'utf8'))).toBe(false)
    expect(isBinaryBytes(Buffer.from(`${'a'.repeat(8190)}🚀tail`, 'utf8'))).toBe(false)
    expect(isBinaryBytes(new Uint8Array([0x61, 0x00, 0x62]))).toBe(true)
    expect(isBinaryBytes(new Uint8Array([0xff, 0xfe, 0x80]))).toBe(true)

    // normalizeConflictPolicy fails closed on any unknown value
    expect(normalizeConflictPolicy(undefined)).toBe('fail')
    expect(normalizeConflictPolicy('fail')).toBe('fail')
    expect(normalizeConflictPolicy('overwrite')).toBe('overwrite')
    expect(normalizeConflictPolicy('skip')).toBe('skip')
    expect(() => normalizeConflictPolicy('force')).toThrow(expect.objectContaining({ code: 'INVALID_PATH' }))
    expect(() => normalizeConflictPolicy('FAIL')).toThrow(expect.objectContaining({ code: 'INVALID_PATH' }))
    expect(() => normalizeConflictPolicy('')).toThrow(expect.objectContaining({ code: 'INVALID_PATH' }))
    expect(() => normalizeConflictPolicy(123)).toThrow(expect.objectContaining({ code: 'INVALID_PATH' }))

    // classifyTransferFile: all 7 combinations
    expect(classifyTransferFile({ sourceHash: 'h1', destHash: 'h1', baseHash: 'h0' })).toBe('unchanged')
    expect(classifyTransferFile({ sourceHash: null, destHash: null, baseHash: 'h0' })).toBe('unchanged')
    expect(classifyTransferFile({ sourceHash: null, destHash: 'h0', baseHash: 'h0' })).toBe('deleted')
    expect(classifyTransferFile({ sourceHash: null, destHash: 'h2', baseHash: 'h0' })).toBe('conflict')
    expect(classifyTransferFile({ sourceHash: null, destHash: 'h2', baseHash: null })).toBe('conflict')
    expect(classifyTransferFile({ sourceHash: 'h1', destHash: null, baseHash: null })).toBe('added')
    expect(classifyTransferFile({ sourceHash: 'h1', destHash: 'h0', baseHash: 'h0' })).toBe('fast-forward')
    expect(classifyTransferFile({ sourceHash: 'h1', destHash: 'h2', baseHash: 'h0' })).toBe('conflict')
    expect(classifyTransferFile({ sourceHash: 'h1', destHash: 'h2', baseHash: null })).toBe('conflict')

    // computeUnifiedDiff: null/null, identical text, identical binary, added empty, added/deleted text
    expect(computeUnifiedDiff('empty.txt', null, null)).toEqual({ binary: false, diff: '' })
    const sameText = Buffer.from('a\nb\n', 'utf8')
    expect(computeUnifiedDiff('same.txt', sameText, sameText)).toEqual({ binary: false, diff: '' })
    const sameBin = new Uint8Array([0, 1, 2, 3])
    expect(computeUnifiedDiff('same.bin', sameBin, sameBin)).toEqual({ binary: true, diff: '' })
    expect(computeUnifiedDiff('zero.txt', null, new Uint8Array())).toEqual({
      binary: false,
      diff: '--- /dev/null\n+++ b/zero.txt\n@@ -0,0 +0,0 @@',
    })

    const added = computeUnifiedDiff('new.ts', null, Buffer.from('one\ntwo\n', 'utf8'))
    expect(added.binary).toBe(false)
    expect(added.diff).toBe('--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,2 @@\n+one\n+two')

    const deleted = computeUnifiedDiff('old.ts', Buffer.from('one\ntwo\n', 'utf8'), null)
    expect(deleted.binary).toBe(false)
    expect(deleted.diff).toBe('--- a/old.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two')

    // Multi-hunk text diff with contextLines and custom labels (exercises equal, delete, insert, merging & splitting hunks)
    const oldMulti = Array.from({ length: 16 }, (_, i) => `line-${String(i + 1)}`).join('\n') + '\n'
    const newLinesArr = Array.from({ length: 16 }, (_, i) => `line-${String(i + 1)}`)
    newLinesArr[1] = 'line-2-edited'
    newLinesArr.splice(3, 0, 'inserted-after-3')
    newLinesArr[14] = 'line-14-edited'
    const modDiff = computeUnifiedDiff(
      'multi.ts',
      Buffer.from(oldMulti, 'utf8'),
      Buffer.from(`${newLinesArr.join('\n')}\n`, 'utf8'),
      { oldLabel: 'host/multi.ts', newLabel: 'sandbox/multi.ts', contextLines: 1 },
    )
    expect(modDiff.binary).toBe(false)
    expect(modDiff.diff).toContain('--- host/multi.ts\n+++ sandbox/multi.ts')
    expect(modDiff.diff).toContain('-line-2')
    expect(modDiff.diff).toContain('+line-2-edited')
    expect(modDiff.diff).toContain('+inserted-after-3')
    expect(modDiff.diff).toContain('-line-14')
    expect(modDiff.diff).toContain('+line-14-edited')
    expect(modDiff.diff.match(/@@ /gu)?.length).toBe(2)

    // Zero-context deletion/insertion hunk headers + trailing-newline-only difference
    const ctx0 = computeUnifiedDiff('z.ts', Buffer.from('a\nb\nc\n'), Buffer.from('a\nc\nd\n'), { contextLines: 0 })
    expect(ctx0.diff).toContain('@@ -2,1 +1,0 @@\n-b')
    expect(ctx0.diff).toContain('@@ -3,0 +3,1 @@\n+d')

    const eolDiff = computeUnifiedDiff('eol.ts', Buffer.from('a\r\nb'), Buffer.from('a\nb\n'))
    expect(eolDiff.binary).toBe(false)
    expect(eolDiff.diff).toContain('Line endings or trailing newline differ')

    // Binary summary (added, modified, deleted) never emits raw binary bytes
    const binA = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])
    const binB = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02, 0x03])
    const binMod = computeUnifiedDiff('img.png', binA, binB)
    expect(binMod.binary).toBe(true)
    expect(binMod.diff).toBe(`Binary files differ (6 bytes, sha256:${sha256Hex(binA).slice(0, 8)} -> 7 bytes, sha256:${sha256Hex(binB).slice(0, 8)})`)
    expect(binMod.diff.includes('\0')).toBe(false)
    expect(computeUnifiedDiff('img.png', null, binB).diff).toContain('absent -> 7 bytes')
    expect(computeUnifiedDiff('img.png', binA, null).diff).toContain('6 bytes, sha256:')
    expect(computeUnifiedDiff('img.png', binA, null).diff).toContain('-> absent')

    // Truncation (normal, tiny, and zero maxChars)
    const longText = Array.from({ length: 100 }, (_, i) => `added-line-${String(i)}-${'x'.repeat(40)}`).join('\n')
    const truncated = computeUnifiedDiff('long.txt', null, Buffer.from(longText, 'utf8'), { maxChars: 120 })
    expect(truncated.diff.length).toBeLessThanOrEqual(120)
    expect(truncated.diff.endsWith('\n... [diff truncated]')).toBe(true)
    expect(computeUnifiedDiff('long.txt', null, Buffer.from(longText, 'utf8'), { maxChars: 10 }).diff.length).toBe(10)
    expect(computeUnifiedDiff('long.txt', null, Buffer.from(longText, 'utf8'), { maxChars: 0 }).diff).toBe('')

    // Large-file fallback: > 2500 total lines (both >15 changed lines and <=15 changed lines) & DP budget > 250_000
    const hugeOld = Array.from({ length: 1300 }, (_, i) => `old-${String(i)}`).join('\n')
    const hugeNew = Array.from({ length: 1300 }, (_, i) => `new-${String(i)}`).join('\n')
    const hugeDiff = computeUnifiedDiff('huge.txt', Buffer.from(hugeOld), Buffer.from(hugeNew))
    expect(hugeDiff.diff).toContain('large diff summary: 1300 -> 1300 lines')
    expect(hugeDiff.diff).toContain('line(s) omitted')

    const hugeSmallEditOld = Array.from({ length: 1300 }, (_, i) => `same-${String(i)}`)
    const hugeSmallEditNew = [...hugeSmallEditOld]
    hugeSmallEditNew[650] = 'edited-650'
    const hugeSmallDiff = computeUnifiedDiff('huge2.txt', Buffer.from(hugeSmallEditOld.join('\n')), Buffer.from(hugeSmallEditNew.join('\n')))
    expect(hugeSmallDiff.diff).toContain('large diff summary: 1300 -> 1300 lines')
    expect(hugeSmallDiff.diff).toContain('-same-650')
    expect(hugeSmallDiff.diff).toContain('+edited-650')

    const dpOld = Array.from({ length: 550 }, (_, i) => `dp-old-${String(i)}`).join('\n')
    const dpNew = Array.from({ length: 550 }, (_, i) => `dp-new-${String(i)}`).join('\n')
    const dpDiff = computeUnifiedDiff('dp.txt', Buffer.from(dpOld), Buffer.from(dpNew))
    expect(dpDiff.diff).toContain('large diff summary: 550 -> 550 lines')

    const hugeAdd = computeUnifiedDiff('huge-add.txt', null, Buffer.from(Array.from({ length: 2600 }, (_, i) => `l-${String(i)}`).join('\n')))
    expect(hugeAdd.diff).toContain('large diff summary: 0 -> 2600 lines')
    const hugeDel = computeUnifiedDiff('huge-del.txt', Buffer.from(Array.from({ length: 2600 }, (_, i) => `l-${String(i)}`).join('\n')), null)
    expect(hugeDel.diff).toContain('large diff summary: 2600 -> 0 lines')

    // Over MAX_DIFF_INPUT_BYTES (256 KiB) skips full UTF-8 decode and returns bounded summary
    const oversizedText = Buffer.from('x'.repeat(MAX_DIFF_INPUT_BYTES + 1024), 'utf8')
    const overDiff = computeUnifiedDiff('bundle.min.js', null, oversizedText)
    expect(overDiff.binary).toBe(false)
    expect(overDiff.diff).toContain('large text diff omitted')
    expect(overDiff.diff).toContain(`${String(oversizedText.byteLength)} bytes`)

    // Single-line minified text > 512 chars clips individual lines cleanly
    const minifiedOld = Buffer.from(`const a = "${'x'.repeat(700)}";\n`, 'utf8')
    const minifiedNew = Buffer.from(`const a = "${'y'.repeat(700)}";\n`, 'utf8')
    const minDiff = computeUnifiedDiff('min.js', minifiedOld, minifiedNew)
    expect(minDiff.diff).toContain('... [line truncated]')

    // formatCombinedPatch
    expect(formatCombinedPatch([{ path: 'a.txt' }, { path: 'b.txt', diff: '' }])).toBe('')
    expect(formatCombinedPatch([{ path: 'a.txt', diff: added.diff }], 0)).toBe('')
    const combined = formatCombinedPatch([
      { path: 'new.ts', diff: added.diff },
      { path: 'img.png', diff: binMod.diff },
    ])
    expect(combined).toContain('--- /dev/null\n+++ b/new.ts')
    expect(combined).toContain('--- a/img.png\n+++ b/img.png\nBinary files differ')
    const cappedCombined = formatCombinedPatch([
      { path: 'a.ts', diff: added.diff },
      { path: 'b.ts', diff: deleted.diff },
    ], 55)
    expect(cappedCombined.length).toBeLessThanOrEqual(55)
    expect(cappedCombined.endsWith('\n... [diff truncated]')).toBe(true)

    // resolveTransferDiffMode & shouldComputeTransferDiff
    expect(resolveTransferDiffMode(true)).toBe('all')
    expect(resolveTransferDiffMode(false)).toBe('none')
    expect(resolveTransferDiffMode(undefined)).toBe('conflicts')
    expect(shouldComputeTransferDiff('none', 'conflict')).toBe(false)
    expect(shouldComputeTransferDiff('all', 'fast-forward')).toBe(true)
    expect(shouldComputeTransferDiff('conflicts', 'conflict')).toBe(true)
    expect(shouldComputeTransferDiff('conflicts', 'added')).toBe(false)
    expect(shouldComputeTransferDiff('conflicts', 'fast-forward')).toBe(false)
    expect(shouldComputeTransferDiff('conflicts', 'deleted')).toBe(false)

    // filterUnifiedPatchExcludingPaths
    expect(filterUnifiedPatchExcludingPaths('', new Set(['a.ts']))).toBe('')
    expect(filterUnifiedPatchExcludingPaths(combined, new Set())).toBe(combined)
    const multiBlockPatch = [
      'preamble summary line',
      '--- host/packages/sub/src/conflict.ts\t2026-01-01',
      '+++ sandbox:work/packages/sub/src/conflict.ts\t2026-01-01',
      '@@ -1,1 +1,1 @@',
      '---sql-comment-deleted',
      '+++sql-comment-added',
      '--- /dev/null',
      '+++ sandbox:work/packages/sub/src/clean.ts',
      '@@ -0,0 +1,1 @@',
      '+export const clean = 1',
      '--- a/img.png',
      '+++ b/img.png',
      'Binary files differ (6 bytes -> 7 bytes)',
      '--- host/',
      '+++ /dev/null',
      '@@ -0,0 +0,0 @@',
    ].join('\n')
    const filteredPatch = filterUnifiedPatchExcludingPaths(
      multiBlockPatch,
      new Set(['src/conflict.ts', 'img.png']),
      'packages/sub',
    )
    expect(filteredPatch).toContain('preamble summary line')
    expect(filteredPatch).not.toContain('conflict.ts')
    expect(filteredPatch).not.toContain('img.png')
    expect(filteredPatch).toContain('+++ sandbox:work/packages/sub/src/clean.ts')
    expect(filterUnifiedPatchExcludingPaths(
      '--- a/only.ts\n+++ b/only.ts\n@@ -1,1 +1,1 @@\n-a\n+b',
      new Set(['only.ts']),
      null,
    )).toBe('')

    // readHostFileBytesSafe, sha256FileSafe, and readHostFileForDiffSafe
    const safeRoot = await makeTempDir('mayfly-safe-read-')
    const outside = await makeTempDir('mayfly-safe-out-')
    await mkdir(path.join(safeRoot, 'dir'), { recursive: true })
    await writeFile(path.join(safeRoot, 'dir', 'ok.txt'), 'safe')
    await writeFile(path.join(safeRoot, 'big-text.txt'), 't'.repeat(200))
    await writeFile(path.join(safeRoot, 'big-bin.dat'), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.alloc(200, 0x41)]))
    await writeFile(path.join(outside, 'secret.txt'), 'no')
    await symlink(path.join(outside, 'secret.txt'), path.join(safeRoot, 'sym.txt'))
    expect(Buffer.from((await readHostFileBytesSafe(safeRoot, 'dir/ok.txt'))!).toString('utf8')).toBe('safe')
    expect(await readHostFileBytesSafe(safeRoot, 'missing.txt')).toBeNull()
    expect(await readHostFileBytesSafe(safeRoot, 'dir')).toBeNull()
    await expect(readHostFileBytesSafe(safeRoot, 'sym.txt')).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
    await expect(readHostFileBytesSafe(safeRoot, '../escape')).rejects.toMatchObject({ code: 'PATH_TRAVERSAL' })

    expect(await sha256FileSafe(safeRoot, 'dir/ok.txt')).toEqual({
      hash: sha256Hex(Buffer.from('safe', 'utf8')),
      size: 4,
    })
    expect(await sha256FileSafe(safeRoot, 'missing.txt')).toBeNull()
    expect(await sha256FileSafe(safeRoot, 'dir')).toBeNull()
    await expect(sha256FileSafe(safeRoot, 'sym.txt')).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })

    expect(await readHostFileForDiffSafe(safeRoot, 'dir/ok.txt')).toMatchObject({ size: 4, binary: false, tooLarge: false })
    expect(await readHostFileForDiffSafe(safeRoot, 'big-text.txt', undefined, 100)).toEqual({
      bytes: null,
      size: 200,
      binary: false,
      tooLarge: true,
    })
    expect(await readHostFileForDiffSafe(safeRoot, 'big-bin.dat', undefined, 100)).toEqual({
      bytes: null,
      size: 203,
      binary: true,
      tooLarge: true,
    })
    expect(await readHostFileForDiffSafe(safeRoot, 'missing.txt')).toBeNull()
    expect(await readHostFileForDiffSafe(safeRoot, 'dir')).toBeNull()
    await expect(readHostFileForDiffSafe(safeRoot, 'sym.txt')).rejects.toMatchObject({ code: 'SYMLINK_ESCAPE' })
  })

  it('handles 3-way conflict policies in previewExportFromSandbox and applyExportToHost', async () => {
    const root = await makeTempDir('mayfly-conflict-io-')
    await writeFile(path.join(root, 'a.txt'), 'local-a')
    await writeFile(path.join(root, 'b.txt'), 'local-b')

    const preview = await previewExportFromSandbox(
      root,
      [
        { path: 'a.txt', status: 'modified', disposition: 'conflict', sizeBytes: 7, binary: false },
        { path: 'b.txt', status: 'modified', disposition: 'fast-forward', binary: true },
      ],
      'patch',
      { unchangedCount: 3, gitStatusRunner: async () => false },
    )
    expect(preview).toMatchObject({
      unchangedCount: 3,
      conflictCount: 1,
      conflicts: ['a.txt'],
      overwriteCount: 2,
    })

    // Invalid onConflict value fails closed with INVALID_PATH before mutating disk
    await expect(applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
    ], { allowDirty: true, onConflict: 'force' as never })).rejects.toMatchObject({ code: 'INVALID_PATH' })
    expect(await readFile(path.join(root, 'a.txt'), 'utf8')).toBe('local-a')

    // TRANSFER_CONFLICT takes precedence over LOCAL_DIRTY, and 0-effective-files skip bypasses LOCAL_DIRTY
    await expect(applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
    ], { gitStatusRunner: async () => true })).rejects.toMatchObject({ code: 'TRANSFER_CONFLICT' })
    expect(await applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
    ], { onConflict: 'skip', gitStatusRunner: async () => true })).toEqual({
      applied: [],
      deleted: [],
      skipped: ['a.txt'],
    })

    // onConflict: 'fail' (default) throws TRANSFER_CONFLICT before writing anything (also tests >12 conflicts truncation)
    await expect(applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
      { path: 'b.txt', status: 'modified', disposition: 'fast-forward', content: 'sandbox-b' },
    ], { allowDirty: true })).rejects.toMatchObject({ code: 'TRANSFER_CONFLICT' })
    expect(await readFile(path.join(root, 'b.txt'), 'utf8')).toBe('local-b')

    const manyConflicts = Array.from({ length: 14 }, (_, i) => ({
      path: `c-${String(i)}.txt`,
      status: 'modified' as const,
      disposition: 'conflict' as const,
      content: 'x',
    }))
    await expect(applyExportToHost(root, manyConflicts, { allowDirty: true }))
      .rejects.toThrow(/\(\+2 more\)/u)

    // onConflict: 'skip' skips conflicts and writes non-conflicting files
    const skipRes = await applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
      { path: 'b.txt', status: 'modified', disposition: 'fast-forward', content: 'sandbox-b' },
    ], { allowDirty: true, onConflict: 'skip' })
    expect(skipRes).toEqual({ applied: ['b.txt'], deleted: [], skipped: ['a.txt'] })
    expect(await readFile(path.join(root, 'a.txt'), 'utf8')).toBe('local-a')
    expect(await readFile(path.join(root, 'b.txt'), 'utf8')).toBe('sandbox-b')

    // onConflict: 'overwrite' overwrites conflicts
    const overwriteRes = await applyExportToHost(root, [
      { path: 'a.txt', status: 'modified', disposition: 'conflict', content: 'sandbox-a' },
    ], { allowDirty: true, onConflict: 'overwrite' })
    expect(overwriteRes).toEqual({ applied: ['a.txt'], deleted: [], skipped: [] })
    expect(await readFile(path.join(root, 'a.txt'), 'utf8')).toBe('sandbox-a')
  })
})
