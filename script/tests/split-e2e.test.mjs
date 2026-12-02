/** Real split Host/TUI E2E harness, fixtures, redaction, and parallel orchestration tests. @module script/tests/split-e2e */

import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { splitProbeInstruction } from '../scenarios/split-cases.mjs'
import { awaitProbeAudit, readProbeAudit } from '../scenarios/split-audit.mjs'
import { startSplitNetwork } from '../scenarios/split-network.mjs'
import { serializeGrid } from '../scenarios/grid.mjs'
import { normalizeSplitGrid, redactSplitOutput } from '../scenarios/split-redact.mjs'
import { splitProfileEnvironment } from '../scenarios/split-profile.mjs'
import { seedSplitNativeWorkspace, splitNativeInstruction } from '../scenarios/split-native-fixture.mjs'
import { runSplitSuite, SPLIT_CORE_SCENARIOS, SPLIT_SCENARIOS } from '../scenarios/split-suite.mjs'

const grid = serializeGrid({ cols: 20, lines: ['hello', ''], styles: [[{ from: 0, to: 4, style: 'fg:#112233 b' }], []], cursor: [0, 5] })

function fixtureDir(t) {
  const dir = join(tmpdir(), `mayfly-split-e2e-test-${randomUUID()}`)
  mkdirSync(dir, { recursive: true })
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('core E2E suite covers behavioral scenarios while keeping the 99-checkpoint theme catalog separate', () => {
  assert.ok(SPLIT_CORE_SCENARIOS.includes('smoke'))
  assert.ok(SPLIT_CORE_SCENARIOS.includes('questions'))
  assert.ok(SPLIT_CORE_SCENARIOS.includes('stats'))
  assert.ok(SPLIT_CORE_SCENARIOS.includes('files'))
  assert.ok(SPLIT_CORE_SCENARIOS.includes('network'))
  assert.ok(!SPLIT_CORE_SCENARIOS.includes('theme-catalog'))
  assert.ok(SPLIT_SCENARIOS.questions.steps.some(step => step.text === 'native:question:wizard'))
  const wizardRouteAt = SPLIT_SCENARIOS.questions.steps.findIndex(step => step.name === 'question-wizard-route')
  assert.ok(SPLIT_SCENARIOS.questions.steps.slice(0, wizardRouteAt).some(step => step.step === 'until' && step.text === 'First route'))
  assert.ok(SPLIT_SCENARIOS.stats.steps.some(step => step.text === '/stats'))
  assert.equal(SPLIT_SCENARIOS.files.fixture, 'native-files')
  assert.ok(SPLIT_SCENARIOS.files.steps.some(step => step.text === 'Exact preview'))
  const previewAt = SPLIT_SCENARIOS.files.steps.findIndex(step => step.name === 'files-delivered-preview')
  assert.ok(SPLIT_SCENARIOS.files.steps.slice(0, previewAt).some(step => step.step === 'until-gone' && step.text === 'Description:'))
  const checkpoints = SPLIT_SCENARIOS['theme-catalog'].steps.filter(step => step.step === 'checkpoint')
  assert.equal(checkpoints.length, 99)
  assert.equal(new Set(checkpoints.map(step => step.name)).size, 99)
})

test('runSplitSuite executes scenarios in parallel with isolated workspaces and deterministic result order', async t => {
  const dir = fixtureDir(t)
  let inFlight = 0
  let peak = 0
  const workspaces = new Set()
  const report = await runSplitSuite({
    root: dir,
    dshBin: 'dsh',
    artifacts: dir,
    scenarios: ['smoke', 'tools', 'network', 'changelog'],
    concurrency: 2,
    log() {},
    runScenario: async ({ scenario, workspace }) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      workspaces.add(workspace)
      await sleep(scenario === 'smoke' ? 40 : 15)
      inFlight -= 1
      return { scenario, status: 'passed', checkpoints: ['startup'], durationMs: 20, failures: [] }
    },
  })
  assert.equal(report.passed, true)
  assert.equal(peak, 2)
  assert.equal(workspaces.size, 4)
  assert.deepEqual(report.results.map(result => result.scenario), ['smoke', 'tools', 'network', 'changelog'])
  assert.equal(JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8')).passed, true)
})

test('runSplitSuite records failures without aborting sibling scenarios', async t => {
  const dir = fixtureDir(t)
  const report = await runSplitSuite({
    root: dir,
    dshBin: 'dsh',
    artifacts: dir,
    scenarios: ['smoke', 'tools'],
    concurrency: 2,
    log() {},
    runScenario: async ({ scenario }) => {
      if (scenario === 'smoke') throw new Error('boom')
      return { scenario, status: 'passed', checkpoints: ['tool'], durationMs: 10, failures: [] }
    },
  })
  assert.equal(report.passed, false)
  assert.equal(report.results[0].status, 'failed')
  assert.equal(report.results[1].status, 'passed')
  assert.equal(report.failures.length, 1)
})

test('capture profiles stop real Git discovery at the isolated fixture home', t => {
  const dir = fixtureDir(t)
  execFileSync('git', ['init', '--quiet', dir])
  const homeDir = join(dir, 'candidate-home')
  const workspace = join(homeDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  assert.equal(spawnSync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).status, 0)
  const env = splitProfileEnvironment(homeDir)
  assert.equal(env.GIT_CEILING_DIRECTORIES, homeDir)
  const isolated = spawnSync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], { env, encoding: 'utf8' })
  assert.notEqual(isolated.status, 0)
  assert.match(isolated.stderr, /not a git repository/u)
})

test('only named volatile fields normalize, without removing spacing or style differences', () => {
  assert.equal(normalizeSplitGrid('cmd-0123abcd-1 12345678-1234-1234-1234-123456789abc'), 'cmd-xxxxxxxx-1 xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')
  assert.equal(normalizeSplitGrid(grid), grid)
  assert.equal(normalizeSplitGrid('|  Trace · session-01234567-1234-5678-9a…'), '|  Trace · session-xxxxxxxx-xxxx-xxxx-xx…')
  assert.equal(normalizeSplitGrid('|  Trace · session-01234567-1234-5678-9a…').length, '|  Trace · session-01234567-1234-5678-9a…'.length)
  assert.equal(normalizeSplitGrid('|  ordinary text 01234567-1234-5678-9a…'), '|  ordinary text 01234567-1234-5678-9a…')
  assert.notEqual(normalizeSplitGrid('|  Trace · session-01234567-1234-5678-9a…'), normalizeSplitGrid('| Trace · session-01234567-1234-5678-9a…'))
})

test('diagnostics redact URLs and raw, encoded, form-encoded and unknown startup tokens', () => {
  const url = 'http://127.0.0.1:3080/?token=a%20b%2Bc'
  const redacted = redactSplitOutput(`${url} a b+c a%20b%2Bc a+b%2Bc http://host/?token=other-secret`, url)
  for (const token of [url, 'a b+c', 'a%20b%2Bc', 'a+b%2Bc', 'other-secret']) assert.ok(!redacted.includes(token))
})

test('capture clock stays frozen for frames but releases before Date-based input drain deadlines', t => {
  const dir = fixtureDir(t)
  const release = join(dir, 'release-clock')
  const clock = fileURLToPath(new URL('../scenarios/split-clock.mjs', import.meta.url))
  const output = execFileSync(process.execPath, ['--import', clock, '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { writeFileSync } from 'node:fs'
    import { setTimeout as sleep } from 'node:timers/promises'
    const frozen = Date.now()
    await sleep(30)
    assert.equal(Date.now(), frozen)
    writeFileSync(process.env.MAYFLY_SPLIT_CLOCK_RELEASE, 'release')
    await sleep(40)
    assert.ok(Date.now() > frozen)
    const end = Date.now() + 30
    while (Date.now() < end) await sleep(5)
    console.log('drained')
  `], { encoding: 'utf8', env: { ...process.env, MAYFLY_SPLIT_CLOCK_RELEASE: release }, timeout: 3000 })
  assert.equal(output.trim(), 'drained')
})

test('probe model follows only the latest user instruction and invokes a native tool once', () => {
  assert.equal(splitProbeInstruction({ messages: [] }), undefined)
  const first = { role: 'user', content: [{ type: 'text', text: 'parity:tool:first' }] }
  assert.deepEqual(splitProbeInstruction({ messages: [first] }), { mode: 'tool', label: 'first', completed: false })
  const done = { role: 'assistant', content: [{ type: 'tool_use', name: 'parity_probe' }] }
  assert.deepEqual(splitProbeInstruction({ messages: [first, done] }), { mode: 'tool', label: 'first', completed: true })
  assert.deepEqual(splitProbeInstruction({ messages: [first, done, { role: 'user', content: 'parity:approval:reject-case' }] }), { mode: 'approval', label: 'reject-case', completed: false })
})

test('native question fixture traverses actual builtin calls and resets on the next user prompt', () => {
  assert.equal(splitNativeInstruction({}), undefined)
  const single = { role: 'user', content: 'native:question:one' }
  const one = splitNativeInstruction({ messages: [single] })
  assert.equal(one.name, 'ask_user_question')
  assert.equal(one.input.questions.length, 1)
  const done = { role: 'assistant', content: [{ type: 'tool_use', name: one.name }] }
  assert.deepEqual(splitNativeInstruction({ messages: [single, done, { role: 'tool', content: null }] }), { completed: true, reply: 'Native question finished: one' })
  const wizard = splitNativeInstruction({ messages: [single, done, { role: 'user', content: [{ type: 'text', text: 'native:question:wizard' }] }] })
  assert.equal(wizard.input.questions.length, 3)
  assert.equal(wizard.input.questions[1].multi_select, true)
})

test('native files fixture uses the real read, edit, write and present input DTOs once in order', () => {
  const messages = [{ role: 'user', content: 'native:files:delivered' }]
  const calls = []
  for (const name of ['read', 'edit', 'write', 'present']) {
    const call = splitNativeInstruction({ messages })
    assert.equal(call.name, name)
    assert.equal(call.completed, false)
    calls.push(call)
    messages.push({ role: 'assistant', content: [{ type: 'tool_use', name, input: call.input }] }, { role: 'user', content: [{ type: 'tool_result', content: 'native result' }] })
  }
  assert.deepEqual(calls.map(call => call.input), [
    { file_path: 'parity-change.txt' },
    { file_path: 'parity-change.txt', old_string: 'before parity change', new_string: 'after parity change' },
    { file_path: 'parity-deliverable.txt', content: 'Native delivered file\nExact preview 你好 🪰\n' },
    { files: [{ path: 'parity-deliverable.txt', description: 'Deterministic native delivery' }] },
  ])
  assert.deepEqual(splitNativeInstruction({ messages }), { completed: true, reply: 'Native files finished: delivered' })
})

test('native files workspace seeds and resets deterministically', t => {
  const dir = fixtureDir(t)
  seedSplitNativeWorkspace(dir, undefined)
  assert.equal(existsSync(join(dir, 'parity-change.txt')), false)
  seedSplitNativeWorkspace(dir, 'native-files')
  const git = args => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
  const revision = git(['rev-parse', 'HEAD'])
  assert.equal(readFileSync(join(dir, 'parity-change.txt'), 'utf8'), 'before parity change\nunchanged line\n')
  writeFileSync(join(dir, 'parity-change.txt'), 'after parity change\nunchanged line\n')
  writeFileSync(join(dir, 'parity-deliverable.txt'), 'Native delivered file\n')
  seedSplitNativeWorkspace(dir, 'native-files')
  assert.equal(git(['rev-parse', 'HEAD']), revision)
  assert.equal(readFileSync(join(dir, 'parity-change.txt'), 'utf8'), 'before parity change\nunchanged line\n')
  assert.equal(existsSync(join(dir, 'parity-deliverable.txt')), false)
  assert.equal(git(['diff', '--stat', 'HEAD']), '')
})

test('native audit asserts outcomes and refuses duplicate tool execution independently of UI text', async t => {
  const dir = fixtureDir(t)
  const file = join(dir, 'audit.jsonl')
  assert.deepEqual(readProbeAudit(file), [])
  writeFileSync(file, JSON.stringify({ event: 'tool-start', label: 'test' }) + '\n')
  appendFileSync(file, JSON.stringify({ event: 'approval-decided', label: 'test', outcome: 'rejected' }) + '\n')
  await awaitProbeAudit(file, { event: 'approval-decided', label: 'test', outcome: 'rejected' })
  appendFileSync(file, JSON.stringify({ event: 'tool-start', label: 'test' }) + '\n')
  await assert.rejects(awaitProbeAudit(file, { event: 'tool-start', label: 'test' }), /more than once/u)
})

test('outage fixture forwards real HTTP and WebSocket bytes, drops them and recovers without stopping Host', { timeout: 5000 }, async t => {
  const server = createServer((_req, res) => res.end('Host is alive'))
  server.on('upgrade', (req, socket) => {
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.write(Buffer.from([0x81, 5, ...Buffer.from('probe')]))
    socket.on('error', () => {})
    socket.on('end', () => socket.destroy())
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const target = `http://127.0.0.1:${server.address().port}/?token=fixture`
  const proxy = await startSplitNetwork(target)
  t.after(async () => { await proxy.close(); await new Promise(resolve => server.close(resolve)) })
  assert.equal(await (await fetch(proxy.startupUrl)).text(), 'Host is alive')
  const socket = new WebSocket(proxy.startupUrl.replace('http:', 'ws:'))
  const firstMessage = new Promise((resolve, reject) => { socket.onmessage = event => resolve(event.data); socket.onerror = reject })
  assert.equal(await firstMessage, 'probe')
  const closed = new Promise(resolve => { socket.onclose = resolve })
  proxy.drop()
  await closed
  assert.equal((await fetch(proxy.startupUrl)).status, 503)
  assert.equal(await (await fetch(target)).text(), 'Host is alive')
  proxy.restore()
  assert.equal(await (await fetch(proxy.startupUrl)).text(), 'Host is alive')
  await assert.rejects(startSplitNetwork('https://external.invalid'), /loopback/u)
})
