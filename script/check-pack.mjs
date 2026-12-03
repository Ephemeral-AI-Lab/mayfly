/**
 * Build the publishable tarballs once and verify their consumer-facing
 * contract. The resulting .artifacts/pack/index.json is also the release
 * workflow's immutable publish input.
 *
 * @module script/check-pack
 */

import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { x as extractTar } from 'tar'
import { tuiPackageProblems } from './tui-publication.mjs'
import {
  BUGS_URL,
  HOMEPAGE_URL,
  NODE_RANGE,
  RELEASE_PACKAGE_DIRS,
  ROOT,
  defaultTarget,
  readManifest,
  releaseRepository,
} from './package-contract.mjs'

const outDir = resolve(process.env.MAYFLY_PACK_DIR ?? join(ROOT, '.artifacts', 'pack'))
const unpackDir = join(outDir, 'unpacked')
const problems = []
const records = []
const tarballs = new Map()
let libraryFiles = 0
let libraryBytes = 0

rmSync(outDir, { recursive: true, force: true })
mkdirSync(unpackDir, { recursive: true })

function fail(message) {
  problems.push(message)
}

function parsePackOutput(output, packageName) {
  const start = output.indexOf('{')
  if (start < 0) throw new Error(`${packageName}: pnpm pack returned no JSON`)
  return JSON.parse(output.slice(start))
}

function walk(dir, prefix = '') {
  const files = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    const relative = prefix === '' ? name : `${prefix}/${name}`
    const stat = statSync(full)
    if (stat.isDirectory()) files.push(...walk(full, relative))
    else files.push({ path: relative, size: stat.size })
  }
  return files
}

function validateManifest(name, manifest, root, relativeDir) {
  const expectedRepository = releaseRepository(relativeDir)
  if (!isDeepStrictEqual(manifest.repository, expectedRepository)) {
    fail(`${name}: packed repository must equal ${JSON.stringify(expectedRepository)}`)
  }
  if (manifest.homepage !== HOMEPAGE_URL) fail(`${name}: packed homepage must equal ${HOMEPAGE_URL}`)
  if (!isDeepStrictEqual(manifest.bugs, { url: BUGS_URL })) fail(`${name}: packed bugs URL must equal ${BUGS_URL}`)
  if (!isDeepStrictEqual(manifest.engines, { node: NODE_RANGE })) fail(`${name}: packed Node engine must equal ${NODE_RANGE}`)
  for (const tableName of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
    for (const [dependency, spec] of Object.entries(manifest[tableName] ?? {})) {
      if (typeof spec === 'string' && /^(workspace|link|file):/.test(spec)) fail(`${name}: packed ${tableName}.${dependency} leaked ${spec}`)
      if (dependency.startsWith('@ephemeral-ai/') && spec !== manifest.version) {
        fail(`${name}: packed ${tableName}.${dependency} must equal ${manifest.version}, got ${spec}`)
      }
    }
  }
  for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
    const target = defaultTarget(value)
    if (target !== undefined && !target.includes('*') && !existsSync(join(root, target.replace(/^\.\//, '')))) {
      fail(`${name}: packed export ${subpath} targets missing ${target}`)
    }
    if (value !== null && typeof value === 'object' && typeof value.types === 'string' && !existsSync(join(root, value.types.replace(/^\.\//, '')))) {
      fail(`${name}: packed export ${subpath} types target is missing`)
    }
  }
  const bins = typeof manifest.bin === 'string' ? { [name]: manifest.bin } : manifest.bin ?? {}
  for (const [binName, target] of Object.entries(bins)) {
    const full = join(root, target)
    if (!existsSync(full)) fail(`${name}: bin ${binName} targets missing ${target}`)
    else {
      const text = readFileSync(full, 'utf8')
      if (!text.startsWith('#!/usr/bin/env node\n')) fail(`${name}: bin ${binName} has no Node shebang`)
      if ((statSync(full).mode & 0o111) === 0) fail(`${name}: bin ${binName} is not executable`)
    }
  }
}

/** Check all declarations and report the known diagnostics in this pinned Harness release. */
function verifyExternalTypes(consumerRoot) {
  const result = spawnSync(join(ROOT, 'node_modules', '.bin', 'tsc'), ['-p', '.', '--pretty', 'false'], {
    cwd: consumerRoot,
    encoding: 'utf8',
  })
  if (result.error) throw result.error
  if (result.status === 0) return

  const harness = readManifest('packages/cli').dependencies['@deepseek-ai/dsh']
  const known = new Set([
    "dsh-agent/lib/types/index.d.ts(326,48): error TS2339: Property 'effect' does not exist on type 'Context'.",
    "dsh-api-session-controller/lib/types/client/index.d.ts(37,9): error TS2717: Subsequent property declarations must have the same type.  Property 'sessions' must be of type 'SessionStore', but here has type 'ISessions'.",
    "dsh-client-connection/lib/types/client/index.d.ts(6,35): error TS2307: Cannot find module '@deepseek-ai/dsh-client-config/types' or its corresponding type declarations.",
  ])
  const lines = result.stdout.trim().split(/\r?\n/u)
  const pinnedPath = /^node_modules\/\.pnpm\/@deepseek-ai\+dsh-[^/@]+@0\.2\.3-alpha\.3_[^/]+\/node_modules\/@deepseek-ai\//u
  if (harness !== '0.2.3-alpha.3' || result.status !== 2 || result.stderr.trim() !== '' ||
      !lines.every(line => pinnedPath.test(line) && known.has(line.replace(pinnedPath, '')))) {
    throw new Error(`external TypeScript check failed (status ${result.status}):\n${result.stdout}${result.stderr}`)
  }
  console.warn(`Known Harness ${harness} declaration diagnostics:\n${result.stdout.trim()}`)
}

function verifyExternalConsumers(packageTarballs) {
  const uiTarball = packageTarballs.get('@ephemeral-ai/mayfly-ui')
  const tuiTarball = packageTarballs.get('@ephemeral-ai/mayfly')
  const hostTarball = packageTarballs.get('@ephemeral-ai/mayfly-host')
  if (uiTarball === undefined) {
    fail('external UI kit fixture requires the packed UI tarball')
    return
  }
  if (tuiTarball === undefined) {
    fail('external Client fixture requires the packed TUI tarball')
    return
  }
  if (hostTarball === undefined) {
    fail('external conversation and namespace fixture requires the packed Host types')
    return
  }
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'mayfly-ui-kit-pack-'))
  const kitRoot = join(fixtureRoot, 'kit')
  const consumerRoot = join(fixtureRoot, 'consumer')
  const kitTarballs = join(fixtureRoot, 'tarballs')
  try {
    mkdirSync(join(kitRoot, 'lib', 'types'), { recursive: true })
    mkdirSync(consumerRoot)
    mkdirSync(kitTarballs)
    const version = readManifest('packages/ui').version
    writeFileSync(join(kitRoot, 'package.json'), `${JSON.stringify({
      name: '@mayfly-pack-fixture/user-kit',
      version,
      type: 'module',
      main: 'lib/index.js',
      types: 'lib/types/index.d.ts',
      exports: { '.': { types: './lib/types/index.d.ts', default: './lib/index.js' } },
      files: ['lib/**/*'],
      peerDependencies: { '@ephemeral-ai/mayfly-ui': version },
    }, null, 2)}\n`)
    writeFileSync(join(kitRoot, 'lib', 'index.js'), `
import { defineMayflyComponent, ui } from '@ephemeral-ai/mayfly-ui'
export const metric = defineMayflyComponent({
  id: '@mayfly-pack-fixture/metric',
  render: ({ label, value }) => ui.stack.row([
    ui.text(label),
    ui.progress({ value, max: 100 }),
  ]),
})
`)
    writeFileSync(join(kitRoot, 'lib', 'types', 'index.d.ts'), `
import type { MayflyComponentFactory } from '@ephemeral-ai/mayfly-ui'
export interface MetricProps { readonly label: string, readonly value: number }
export declare const metric: MayflyComponentFactory<MetricProps>
`)
    // npm 10+ keys its JSON report by package name; older versions print an array.
    const packedReport = JSON.parse(execFileSync('npm', ['pack', '--json', '--pack-destination', kitTarballs], { cwd: kitRoot, encoding: 'utf8' }))
    const packedKit = Array.isArray(packedReport) ? packedReport[0] : Object.values(packedReport)[0]
    const kitTarball = join(kitTarballs, packedKit.filename)
    writeFileSync(join(consumerRoot, 'package.json'), `${JSON.stringify({
      private: true,
      type: 'module',
      packageManager: readManifest('.').packageManager,
      dependencies: {
        '@ephemeral-ai/mayfly-ui': `file:${uiTarball}`,
        '@ephemeral-ai/mayfly': `file:${tuiTarball}`,
        '@ephemeral-ai/mayfly-host': `file:${hostTarball}`,
        '@mayfly-pack-fixture/user-kit': `file:${kitTarball}`,
      },
      devDependencies: {
        '@deepseek-ai/dsh-typert-protocol': readManifest('packages/mayfly').dependencies['@deepseek-ai/dsh-typert-protocol'],
        '@types/node': readManifest('.').devDependencies['@types/node'],
        '@types/ws': readManifest('packages/mayfly').devDependencies['@types/ws'],
      },
    }, null, 2)}\n`)
    // Resolve every Mayfly dependency from the candidate's tarballs.
    writeFileSync(join(consumerRoot, 'pnpm-workspace.yaml'), `packages: []\nallowBuilds: {}\noverrides:\n${[...packageTarballs].map(([name, tarball]) => `  ${JSON.stringify(name)}: ${JSON.stringify(`file:${tarball}`)}\n`).join('')}`)
    execFileSync('pnpm', ['install', '--ignore-scripts', '--no-frozen-lockfile'], { cwd: consumerRoot, stdio: 'inherit' })
    writeFileSync(join(consumerRoot, 'verify.mjs'), `
import { metric } from '@mayfly-pack-fixture/user-kit'
import { createHostClient } from '@ephemeral-ai/mayfly/client'
if (typeof createHostClient !== 'function') throw new Error('external Host Client export is unavailable')
const node = metric.render({ label: 'Context', value: 42 })
const text = node.children?.[0]?.node
const progress = node.children?.[1]?.node
if (node.kind !== 'stack' || node.direction !== 'row' || node.children?.length !== 2 ||
    text?.kind !== 'text' || text.content !== 'Context' ||
    progress?.kind !== 'progress' || progress.value !== 42 || progress.max !== 100) {
  throw new Error('external UI kit runtime contract failed')
}

for (const value of [node, node.children, node.children[0], node.children[1], text, progress]) {
  if (!Object.isFrozen(value)) throw new Error('external UI kit result was not deeply frozen')
}
`)
    execFileSync('node', ['verify.mjs'], { cwd: consumerRoot, stdio: 'inherit' })
    writeFileSync(join(consumerRoot, 'verify.ts'), `
import { metric, type MetricProps } from '@mayfly-pack-fixture/user-kit'
import type { MayflyUiNode } from '@ephemeral-ai/mayfly-ui'
import { createHostClient, HostKey, type HostClient } from '@ephemeral-ai/mayfly/client'
import type { MayflyAuthorizationAnswer, MayflyAuthorizationFrame, MayflyWorkflowFrame } from '@ephemeral-ai/mayfly-host/types'
import type { RemoteStreamHandle } from '@deepseek-ai/dsh-typert-protocol'
const props: MetricProps = { label: 'Context', value: 42 }
const node: MayflyUiNode = metric.render(props)
const options: Parameters<typeof createHostClient>[0] = {
  key: HostKey('pack-fixture'),
  startupUrl: 'http://host.invalid/connect',
}
declare const host: HostClient
void [host.remote.session, host.remote.workspace, host.remote.skills, host.remote.commands]
const authorization: RemoteStreamHandle<MayflyAuthorizationFrame, MayflyAuthorizationAnswer> = host.remote.mayflyHost.authorize({ key: 'fixture' as never })
authorization.send({ type: 'decline', operationId: 'one', promptId: 'two' })
// @ts-expect-error The generated stream retains its addressed uplink schema.
authorization.send({ type: 'not-an-authorization-answer' })
const workflow: RemoteStreamHandle<MayflyWorkflowFrame, never> = host.remote.mayflyHost.followWorkflow({ sessionId: 'fixture' as never })
void workflow
void options
void node
`)
    writeFileSync(join(consumerRoot, 'tsconfig.json'), `${JSON.stringify({
      compilerOptions: { module: 'NodeNext', moduleResolution: 'NodeNext', target: 'ES2024', strict: true, noEmit: true, skipLibCheck: false, types: ['node'] },
      include: ['verify.ts'],
    }, null, 2)}\n`)
    verifyExternalTypes(consumerRoot)
    console.log('external UI kit and Host Client: packed install, runtime, and types passed')
  } catch (error) {
    fail(`external consumer fixture failed: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
}

for (const relativeDir of RELEASE_PACKAGE_DIRS) {
  const sourceManifest = readManifest(relativeDir)
  const output = execFileSync('pnpm', ['--filter', sourceManifest.name, 'pack', '--json', '--pack-destination', outDir], { cwd: ROOT, encoding: 'utf8' })
  const packed = parsePackOutput(output, sourceManifest.name)
  const tarball = resolve(packed.filename)
  tarballs.set(sourceManifest.name, tarball)
  const packageRoot = join(unpackDir, sourceManifest.name.replace(/[^a-z0-9]+/gi, '-'))
  mkdirSync(packageRoot, { recursive: true })
  await extractTar({ file: tarball, cwd: packageRoot, strip: 1 })
  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8'))
  validateManifest(sourceManifest.name, manifest, packageRoot, relativeDir)

  const files = walk(packageRoot)
  if (sourceManifest.name === '@ephemeral-ai/mayfly') {
    const artifacts = files.map(file => ({ ...file, ...file.path.endsWith('.js') ? { content: readFileSync(join(packageRoot, file.path), 'utf8') } : {} }))
    for (const problem of tuiPackageProblems(manifest, artifacts)) fail(`${sourceManifest.name}: ${problem}`)
  }
  for (const file of files) {
    // A declaration map is the only source map a package may ship: it points
    // a published .d.ts at the .ts it was emitted from for editor navigation.
    if (/\.(?:map|ts|tsx)$/.test(file.path) && !/\.d\.ts(?:\.map)?$/.test(file.path)) fail(`${sourceManifest.name}: forbidden packed file ${file.path}`)
    if (file.path.startsWith('src/')) fail(`${sourceManifest.name}: source directory leaked into tarball`)
  }
  if (sourceManifest.name === '@ephemeral-ai/mayfly-cli') {
    const runtime = files.filter(file => file.path.startsWith('lib/'))
    if (runtime.length !== 1 || runtime[0]?.path !== 'lib/bin.js') fail(`${sourceManifest.name}: lib must contain only lib/bin.js`)
    if ((runtime[0]?.size ?? Infinity) > 128_000) fail(`${sourceManifest.name}: lib/bin.js exceeds the 128 KB unified CLI budget`)
    const harness = readManifest('packages/host').peerDependencies['@deepseek-ai/dsh-session']
    const expectedDependencies = { '@deepseek-ai/dsh': harness, '@deepseek-ai/dsh-atomic-write': harness, '@ephemeral-ai/mayfly-host': manifest.version, '@ephemeral-ai/mayfly': manifest.version }
    if (!isDeepStrictEqual(manifest.dependencies, expectedDependencies)) {
      fail(`${sourceManifest.name}: dependencies must match the exact Host, TUI and native Harness versions`)
    }
    if (files.some(file => /^runtime-.*\.tgz$/u.test(file.path))) fail(`${sourceManifest.name}: runtime archives are forbidden`)
    const bin = readFileSync(join(packageRoot, 'lib/bin.js'), 'utf8')
    if (!bin.includes('@ephemeral-ai/mayfly/bin')) fail(`${sourceManifest.name}: bin must import the TUI bin`)
  } else {
    libraryFiles += files.filter(file => file.path.startsWith('lib/')).length
    libraryBytes += files.filter(file => file.path.startsWith('lib/')).reduce((sum, file) => sum + file.size, 0)
  }

  execFileSync(join(ROOT, 'node_modules', '.bin', 'publint'), ['run', tarball, '--strict'], { cwd: ROOT, stdio: 'inherit' })
  if (sourceManifest.name !== '@ephemeral-ai/mayfly-cli') {
    const attwArgs = [tarball, '--profile', 'esm-only', '--quiet']
    // A composition patch is a dsh profile data file: the loader reads it as
    // YAML, so it has no module resolution of its own to type-check.
    const patchExport = Object.keys(sourceManifest.exports ?? {}).find(key => key.endsWith('.patch.yml'))
    if (patchExport !== undefined) attwArgs.push('--exclude-entrypoints', patchExport)
    execFileSync('pnpm', ['dlx', '--package', '@arethetypeswrong/cli@0.18.5', 'attw', ...attwArgs], { cwd: ROOT, stdio: 'inherit' })
  }
  records.push({ name: manifest.name, version: manifest.version, filename: basename(tarball), files: files.length, bytes: files.reduce((sum, file) => sum + file.size, 0) })
}

verifyExternalConsumers(tarballs)

// The library budget covers ui, host and the TUI (runtime chunks plus declarations).
// It leaves headroom for planned work while catching accidental entry/chunk growth.
if (libraryFiles > 340) fail(`library lib output has ${libraryFiles} files; budget is 340`)
if (libraryBytes > 5_800_000) fail(`library lib output has ${libraryBytes} bytes; budget is 5800000`)

if (problems.length > 0) {
  console.error(`pack contract failed with ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}

writeFileSync(join(outDir, 'index.json'), `${JSON.stringify({ libraryFiles, libraryBytes, packages: records }, null, 2)}\n`)
console.log(`pack contract: ${records.length} tarballs; library lib ${libraryFiles} files / ${libraryBytes} bytes`)
