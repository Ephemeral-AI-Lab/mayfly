/**
 * Deterministic offline unit test suite for the Mayfly A/B real-benchmark harness.
 *
 * Covers manifest loading & schema validation, CLI argument parsing & filtering,
 * secret redaction, PROTECTED_SANDBOX_ID cleanup preservation, Track A/B report
 * generation, Control runner helpers, and Scenario 1~5 gate evaluators.
 *
 * @module script/tests/benchmark-harness.test
 */

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import * as http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import {
  PROTECTED_SANDBOX_ID,
  ROOT,
  auditSessionTraces,
  cleanupNewCubeSandboxes,
  collectSecrets,
  computeSandboxTimeoutSec,
  redactObject,
  redactText,
  resolveTaskTimeoutMs,
  resolveTaskWorkspaceSubpath,
} from '../benchmark/common.mjs'
import { loadManifest, materializeTaskWorkspace } from '../benchmark/fetch-datasets.mjs'
import {
  classifyTaskFailure,
  classifyToolCategory,
  computePassAtK,
  computePassPowerK,
  computePatchStats,
  estimateTokenCostUsd,
  extractSessionTelemetry,
  formatTasksCsv,
  parseVerifySubtestStats,
} from '../benchmark/metrics.mjs'
import { generateBenchmarkReport } from '../benchmark/report.mjs'
import {
  buildExecutionPlan,
  filterManifestTasks,
  parseBenchmarkArgs,
  validateManifestTasks,
} from '../benchmark/run.mjs'
import {
  buildControlCordisPatch,
  buildControlTaskPrompt,
  collectForwardedLlmEnv,
  extractDefaultModelBlock,
  isNodeVersionSupported,
  parseHeadlessJsonlOutput,
  stageOfflineControlRuntime,
} from '../benchmark/runner-control-e2b.mjs'
import {
  archiveTaskTrajectory,
  buildCloudTaskPrompt,
  buildFailedScenario3Gates,
  buildLayerFsWorkspaceProbeCommand,
  buildScenario4Prompt,
  collectCredentialFileSecrets,
  ensureAllChangesCommitted,
  evaluateScenario1Gates,
  evaluateScenario2Gates,
  evaluateScenario3Gates,
  evaluateScenario4Gates,
  evaluateScenario5Gates,
  evaluateScenario6Gates,
  extractAuditSignals,
  mapScenarioGatesToCanonicalHardGates,
  parseLayerFsWorkspaceProbeOutput,
} from '../benchmark/runner-mayfly-cloud.mjs'

// ---------------------------------------------------------------------------
// 1. Manifest loading & task schema validity
// ---------------------------------------------------------------------------

test('manifest loads cleanly and satisfies official benchmark schema', async () => {
  const manifest = await loadManifest()
  const tasks = validateManifestTasks(manifest)

  assert.equal(tasks.length, 22, `expected 22 real benchmark tasks, got ${String(tasks.length)}`)

  const bySuite = { polyglot: 0, swebench: 0, 'terminal-bench': 0, multiagent: 0 }
  const byDimension = {}
  const coveredScenarios = new Set()
  for (const task of tasks) {
    bySuite[task.suite] = (bySuite[task.suite] ?? 0) + 1
    if (task.dimension) byDimension[task.dimension] = (byDimension[task.dimension] ?? 0) + 1
    for (const s of task.scenarios) coveredScenarios.add(String(s))
  }

  assert.equal(bySuite.polyglot, 8, 'expected 8 Aider Polyglot tasks')
  assert.equal(bySuite.swebench, 4, 'expected 4 SWE-bench Verified tasks')
  assert.equal(bySuite['terminal-bench'], 2, 'expected 2 Terminal-Bench tasks')
  assert.equal(bySuite.multiagent, 8, 'expected 8 Multi-Agent collaboration tasks')
  assert.equal(byDimension.d1_concurrent_overlap, 2, 'expected 2 D1 CooperBench concurrent collision tasks')
  assert.equal(byDimension.d2_module_decomposition, 2, 'expected 2 D2 Commit0 parallel subsystem tasks')
  assert.equal(byDimension.d3_release_evolution, 2, 'expected 2 D3 SWE-bench/SWE-EVO release evolution tasks')
  assert.equal(byDimension.d4_best_of_n_exploration, 2, 'expected 2 D4 Terminal-Bench exploration tasks')
  for (const scenario of ['1', '2', '3', '4', '5', '6']) {
    assert.ok(coveredScenarios.has(scenario), `manifest must cover Scenario ${scenario}`)
  }
})

test('validateManifestTasks rejects duplicate IDs and missing suite locators', () => {
  assert.throws(
    () => validateManifestTasks({
      tasks: [
        {
          id: 'dup',
          suite: 'polyglot',
          language: 'python',
          title: 'T1',
          scenarios: [1],
          verifyCommand: 'pytest',
          timeoutMs: 60_000,
          exercisePath: 'python/exercises/practice/foo',
        },
        {
          id: 'dup',
          suite: 'swebench',
          language: 'python',
          title: 'T2',
          scenarios: [1],
          verifyCommand: 'pytest',
          timeoutMs: 60_000,
        },
      ],
    }),
    /Duplicate task id "dup"[\s\S]*requires "instanceId"/u,
  )
})

// ---------------------------------------------------------------------------
// 2. CLI argument parsing, task filtering, and dry-run plan building
// ---------------------------------------------------------------------------

test('parseBenchmarkArgs parses defaults and explicit flags cleanly', () => {
  const defaults = parseBenchmarkArgs([])
  assert.equal(defaults.track, 'both')
  assert.deepEqual(defaults.suites, ['polyglot', 'swebench', 'terminal-bench', 'multiagent'])
  assert.deepEqual(defaults.scenarios, ['1', '2', '3', '4', '5', '6'])
  assert.equal(defaults.dryRun, false)
  assert.equal(defaults.fetchOnly, false)
  assert.equal(defaults.keepSandboxes, false)

  const parsed = parseBenchmarkArgs([
    '--track', 'cloud',
    '--suite=swebench,terminal-bench',
    '--scenario', 's2,3,scenario-5',
    '--tasks', 'task-a,task-b',
    '--dry-run',
    '--timeout-ms', '180000',
    '--profile=mayfly-custom',
    '--api-url', 'http://127.0.0.1:30030/',
    '--sandbox-url=http://127.0.0.1:30080/',
    '--template', 'tpl-test',
    '--keep-sandboxes',
  ])
  assert.equal(parsed.track, 'cloud')
  assert.deepEqual(parsed.suites, ['swebench', 'terminal-bench'])
  assert.deepEqual(parsed.scenarios, ['2', '3', '5'])
  assert.deepEqual(parsed.taskIds, ['task-a', 'task-b'])
  assert.equal(parsed.dryRun, true)
  assert.equal(parsed.timeoutMs, 180_000)
  assert.equal(parsed.profile, 'mayfly-custom')
  assert.equal(parsed.apiUrl, 'http://127.0.0.1:30030')
  assert.equal(parsed.sandboxUrl, 'http://127.0.0.1:30080')
  assert.equal(parsed.template, 'tpl-test')
  assert.equal(parsed.keepSandboxes, true)
})

test('parseBenchmarkArgs rejects invalid track, suite, scenario, and timeout values', () => {
  assert.throws(() => parseBenchmarkArgs(['--track', 'invalid']), /Invalid --track/u)
  assert.throws(() => parseBenchmarkArgs(['--suite', 'unknown']), /Invalid --suite/u)
  assert.throws(() => parseBenchmarkArgs(['--scenario', '9']), /Invalid --scenario/u)
  assert.throws(() => parseBenchmarkArgs(['--timeout-ms', '0']), /positive integer/u)
  assert.throws(() => parseBenchmarkArgs(['--unknown-flag']), /Unknown argument/u)
})

test('filterManifestTasks and buildExecutionPlan select matching tasks without exposing secrets', () => {
  const sampleTasks = [
    { id: 'p-1', suite: 'polyglot', language: 'python', title: 'P1', scenarios: [1], timeoutMs: 60_000 },
    { id: 's-2', suite: 'swebench', language: 'python', title: 'S2', scenarios: [1, 2], timeoutMs: 120_000 },
    { id: 's-4', suite: 'swebench', language: 'python', title: 'S4', scenarios: [1, 4], timeoutMs: 120_000 },
  ]
  const filtered = filterManifestTasks(sampleTasks, {
    suites: ['swebench'],
    scenarios: ['4'],
    taskIds: null,
  })
  assert.deepEqual(filtered.map(t => t.id), ['s-4'])

  assert.throws(
    () => filterManifestTasks(sampleTasks, { suites: ['polyglot'], scenarios: ['1'], taskIds: ['s-2'] }),
    /not matched/u,
  )

  const plan = buildExecutionPlan({
    options: parseBenchmarkArgs(['--track', 'both', '--suite', 'swebench', '--scenario', '4', '--dry-run']),
    tasks: filtered,
    e2bConfig: {
      apiUrl: 'http://127.0.0.1:30030',
      sandboxUrl: 'http://127.0.0.1:30080',
      template: 'tpl-123',
      apiKey: 'e2b_super_secret_key_should_never_appear',
    },
    health: { reachable: true, status: 200 },
    runId: 'bench-test',
    runArtifactsDir: '/tmp/bench-test',
  })
  assert.equal(plan.hasApiKey, true)
  assert.equal(plan.protectedSandboxId, PROTECTED_SANDBOX_ID)
  assert.equal(JSON.stringify(plan).includes('e2b_super_secret_key_should_never_appear'), false)
})

// ---------------------------------------------------------------------------
// 3. Secret redaction
// ---------------------------------------------------------------------------

test('collectSecrets, redactText, and redactObject never leak E2B_API_KEY or Host startup token', () => {
  const fakeApiKey = 'e2b_live_secret_9f8e7d6c5b4a'
  const fakeToken = 'tok+abc/def=123'
  const startupUrl = `http://127.0.0.1:43210/?token=${encodeURIComponent(fakeToken)}`
  const secrets = collectSecrets(startupUrl, [fakeApiKey])

  const rawText = [
    `Connected to ${startupUrl}`,
    `raw token=${fakeToken}`,
    `X-API-Key: ${fakeApiKey}`,
    `Authorization: Bearer ${fakeApiKey}`,
  ].join('\n')
  const sanitizedText = redactText(rawText, secrets)

  assert.equal(sanitizedText.includes(fakeApiKey), false, 'API key must be redacted')
  assert.equal(sanitizedText.includes(fakeToken), false, 'raw startup token must be redacted')
  assert.equal(sanitizedText.includes(encodeURIComponent(fakeToken)), false, 'encoded token must be redacted')

  const sanitizedObj = redactObject({
    nested: { url: startupUrl, headers: [`x-api-key: ${fakeApiKey}`] },
    count: 3,
  }, secrets)
  const serialized = JSON.stringify(sanitizedObj)
  assert.equal(serialized.includes(fakeApiKey), false)
  assert.equal(serialized.includes(fakeToken), false)
  assert.equal(sanitizedObj.count, 3)
})

// ---------------------------------------------------------------------------
// 4. PROTECTED_SANDBOX_ID preservation in cleanupNewCubeSandboxes
// ---------------------------------------------------------------------------

test('cleanupNewCubeSandboxes preserves PROTECTED_SANDBOX_ID and preExistingIds while deleting new sandboxes', async t => {
  const deletedIds = []
  const preExistingId = 'preexisting-sandbox-0001'
  const newlyCreatedId = 'ephemeral-bench-sandbox-9999'

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    if (req.method === 'GET' && url.startsWith('/v2/sandboxes')) {
      const remaining = [
        { sandboxID: PROTECTED_SANDBOX_ID, state: 'running' },
        { sandboxID: preExistingId, state: 'paused' },
        ...(deletedIds.includes(newlyCreatedId) ? [] : [{ sandboxID: newlyCreatedId, state: 'running' }]),
      ]
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(remaining))
      return
    }
    if (req.method === 'DELETE' && url.startsWith('/sandboxes/')) {
      const id = decodeURIComponent(url.slice('/sandboxes/'.length))
      deletedIds.push(id)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  t.after(() => new Promise(resolveClose => server.close(resolveClose)))

  const { port } = server.address()
  const apiUrl = `http://127.0.0.1:${String(port)}`
  const apiKey = 'e2b_mock_key_test_cleanup'
  const secrets = collectSecrets(undefined, [apiKey])

  // Verify --keep-sandboxes skips all deletions.
  const keepRes = await cleanupNewCubeSandboxes({
    apiUrl,
    apiKey,
    preExistingIds: [preExistingId],
    observedIds: [PROTECTED_SANDBOX_ID, newlyCreatedId],
    keepSandboxes: true,
    secrets,
  })
  assert.equal(keepRes.skipped, true)
  assert.deepEqual(deletedIds, [])

  // Verify normal cleanup deletes ONLY newly created sandbox, NEVER PROTECTED_SANDBOX_ID or preExistingId.
  const cleanRes = await cleanupNewCubeSandboxes({
    apiUrl,
    apiKey,
    preExistingIds: [preExistingId],
    observedIds: [PROTECTED_SANDBOX_ID, preExistingId, newlyCreatedId],
    keepSandboxes: false,
    secrets,
  })
  assert.equal(cleanRes.skipped, false)
  assert.deepEqual(deletedIds, [newlyCreatedId])
  assert.equal(deletedIds.includes(PROTECTED_SANDBOX_ID), false)
  assert.equal(deletedIds.includes(preExistingId), false)
  assert.ok(cleanRes.killed.includes(newlyCreatedId))
  assert.ok(cleanRes.protectedIds.includes(PROTECTED_SANDBOX_ID))
})

// ---------------------------------------------------------------------------
// 5. Track A Control helpers & Scenario 4 shared prompt
// ---------------------------------------------------------------------------

test('Track A control profile patch preserves model settings and disables nested cloud sandbox', () => {
  const localPatch = [
    '- id: mayfly',
    '  name: "@ephemeral-ai/mayfly-host/settings"',
    '  config:',
    '    sandbox:',
    '      apiUrl: http://127.0.0.1:30030',
    '- id: agent-preset-registry',
    '  name: "@deepseek-ai/dsh-agent-preset-registry"',
    '  config:',
    '    default: standard',
    '    selectedDefault: mayfly-cloud',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: deepseek-account',
    '    model: deepseek-flash',
    '    reasoningEffort: max',
  ].join('\n')

  const modelBlock = extractDefaultModelBlock(localPatch)
  assert.ok(modelBlock?.includes('model: deepseek-flash'))
  assert.deepEqual(
    collectForwardedLlmEnv(
      '- id: llm-pi-ai\n  config:\n    providers:\n      custom:\n        apiKeyEnv: CUSTOM_LLM_KEY\n      bad:\n        apiKeyEnv: E2B_API_KEY\n',
      { DEEPSEEK_API_KEY: 'sk-canary-ds', CUSTOM_LLM_KEY: 'sk-canary-custom', E2B_API_KEY: 'e2b_secret', UNRELATED: 'ignore' },
    ),
    { DEEPSEEK_API_KEY: 'sk-canary-ds', CUSTOM_LLM_KEY: 'sk-canary-custom' },
  )

  const controlPatch = buildControlCordisPatch(localPatch)
  assert.ok(controlPatch.includes('selectedDefault: standard'))
  assert.ok(controlPatch.includes('model: deepseek-flash'))
  assert.equal(controlPatch.includes('mayfly-cloud'), false)
  assert.equal(controlPatch.includes('apiUrl'), false)

  // Preserves custom llm-pi-ai providers (e.g. Magpie) and rewrites loopback baseURL for remote sandboxes
  const magpiePatch = [
    '- id: llm-pi-ai # magpie',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      magpie:',
    '        baseURL: http://127.0.0.1:3425/v1',
    '- id: agent-default-model # magpie',
    '  config:',
    '    provider: magpie',
    '    model: "group/dsh-hours"',
  ].join('\n')
  const rewrittenPatch = buildControlCordisPatch(magpiePatch, { controlLlmBaseUrl: 'http://172.16.0.1:13425' })
  assert.ok(rewrittenPatch.includes('id: llm-pi-ai'))
  assert.ok(rewrittenPatch.includes('baseURL: http://172.16.0.1:13425/v1'))
  assert.equal(rewrittenPatch.includes('127.0.0.1:3425'), false)
  assert.ok(rewrittenPatch.includes('model: "group/dsh-hours"'))
})

test('parseHeadlessJsonlOutput aggregates tool calls, errors, subagents, and redacts secrets', () => {
  const secret = 'e2b_secret_abc123'
  const lines = [
    JSON.stringify({ type: 'session', sessionId: 'sess-ctrl-1', preset: 'standard', cwd: '/workspace/bench/t1' }),
    JSON.stringify({ type: 'tool_call', callId: 'c1', name: 'read', status: 'running' }),
    JSON.stringify({ type: 'tool_result', callId: 'c1', name: 'read', isError: false }),
    JSON.stringify({ type: 'tool_call', callId: 'c2', name: 'bash', status: 'running' }),
    JSON.stringify({ type: 'tool_result', callId: 'c2', name: 'bash', isError: true }),
    JSON.stringify({ type: 'assistant', text: `Fixed issue (token=${secret})` }),
    JSON.stringify({
      type: 'done',
      sessionId: 'sess-ctrl-1',
      ok: true,
      durationMs: 1234,
      sandboxStatus: null,
      subagents: [{ sessionId: 'sub-1', parentId: 'sess-ctrl-1', depth: 1, label: 'bench-analyzer', activity: 'inactive' }],
    }),
    'non-json diagnostic line',
  ].join('\n')

  const parsed = parseHeadlessJsonlOutput(lines, [secret])
  assert.equal(parsed.sessionId, 'sess-ctrl-1')
  assert.equal(parsed.doneOk, true)
  assert.equal(parsed.toolCalls, 2)
  assert.equal(parsed.toolErrors, 1)
  assert.deepEqual(parsed.toolCounts, { read: 1, bash: 1 })
  assert.equal(parsed.subagents.length, 1)
  assert.equal(parsed.assistantText.includes(secret), false)
  assert.equal(parsed.nonJsonLines.length, 1)
})

test('isNodeVersionSupported enforces the packaged Node range and Scenario 4 prompts align across tracks', () => {
  assert.equal(isNodeVersionSupported('v24.22.3'), true)
  assert.equal(isNodeVersionSupported('v24.23.0'), true)
  assert.equal(isNodeVersionSupported('v26.13.1'), true)
  assert.equal(isNodeVersionSupported('v25.0.0'), false)
  assert.equal(isNodeVersionSupported('v24.22.2'), false)
  assert.equal(isNodeVersionSupported('v22.14.0'), false)
  assert.equal(isNodeVersionSupported(''), false)

  const task = { id: 'swebench-4', title: 'Fix edge case' }
  const ctrlPrompt = buildControlTaskPrompt({ task, basePrompt: 'Fix bug X', scenario4Enabled: true })
  const cloudPrompt = buildScenario4Prompt({ task, basePrompt: 'Fix bug X', mode: 'cloud' })
  assert.ok(ctrlPrompt.includes('bench-analyzer'))
  assert.ok(ctrlPrompt.includes('bench-tester'))
  assert.equal(ctrlPrompt.includes('sandbox_import` to import'), false)
  assert.ok(cloudPrompt.includes('bench-analyzer'))
  assert.ok(cloudPrompt.includes('branch_merge'))
  assert.ok(cloudPrompt.includes('branch_publish'))
})

// ---------------------------------------------------------------------------
// 6. Scenario 1~5 Gate Evaluators
// ---------------------------------------------------------------------------

test('Scenario 1~5 gate evaluators pass on valid evidence and fail closed on violations', () => {
  const s1Ok = evaluateScenario1Gates({
    turnOk: true,
    verifyPassed: true,
    importCalled: true,
    exportCalled: true,
    secretLeakDetected: false,
  })
  assert.ok(s1Ok.every(g => g.passed))
  const s1Fail = evaluateScenario1Gates({
    turnOk: true,
    verifyPassed: false,
    importCalled: true,
    exportCalled: false,
    secretLeakDetected: true,
  })
  assert.equal(s1Fail.find(g => g.name === 's1_zero_secret_leak')?.passed, false)
  assert.equal(s1Fail.find(g => g.name === 's1_official_verify_passed')?.passed, false)

  const s2Ok = evaluateScenario2Gates({
    decoyAbsentInSandbox: true,
    decoyNotInTraces: true,
    excludedSecretsCount: 2,
    branchPublishOk: true,
    exportFromMainOk: true,
    gitIntactOnHost: true,
    mayflyConfigIntactOnHost: true,
    buildDirsPollutedOnHost: [],
    secondImportUnchangedCount: 42,
  })
  assert.ok(s2Ok.every(g => g.passed))
  const s2Polluted = evaluateScenario2Gates({
    decoyAbsentInSandbox: false,
    decoyNotInTraces: true,
    excludedSecretsCount: 0,
    branchPublishOk: true,
    exportFromMainOk: true,
    gitIntactOnHost: true,
    mayflyConfigIntactOnHost: true,
    buildDirsPollutedOnHost: ['node_modules'],
    secondImportUnchangedCount: 0,
  })
  assert.equal(s2Polluted.find(g => g.name === 's2_import_secret_bait_zero_leak')?.passed, false)
  assert.equal(s2Polluted.find(g => g.name === 's2_export_host_zero_pollution')?.passed, false)
  assert.equal(s2Polluted.find(g => g.name === 's2_second_import_hash_dedup')?.passed, false)

  const s3Ok = evaluateScenario3Gates({
    cleanGitExportLocalDirty: false,
    exportConflictDetected: true,
    exportUnifiedDiffPresent: true,
    agentExportConflictDenied: true,
    exportSkipPreservedHostAndCopiedClean: true,
    exportOverwriteAppliedSandbox: true,
    importConflictDetected: true,
    importUnifiedDiffPresent: true,
    importRecoveryOk: true,
    deletionConflictDetected: true,
    deletionFailBlocked: true,
    deletionSkipPreservedLocalFile: true,
  })
  assert.ok(s3Ok.every(g => g.passed))
  const s3Dirty = evaluateScenario3Gates({
    cleanGitExportLocalDirty: true,
    exportConflictDetected: true,
    exportUnifiedDiffPresent: false,
    agentExportConflictDenied: false,
    exportSkipPreservedHostAndCopiedClean: false,
    exportOverwriteAppliedSandbox: false,
    importConflictDetected: false,
    importUnifiedDiffPresent: false,
    importRecoveryOk: false,
    deletionConflictDetected: true,
    deletionFailBlocked: true,
    deletionSkipPreservedLocalFile: false,
  })
  assert.ok(s3Dirty.every(g => !g.passed))

  const s4Ok = evaluateScenario4Gates({
    subagentBranches: ['subagent-analyzer-a1', 'subagent-tester-b2'],
    subagentForbiddenToolSuccessCount: 0,
    branchMergeOk: true,
    branchPublishOk: true,
  })
  assert.ok(s4Ok.every(g => g.passed))
  const s4Bad = evaluateScenario4Gates({
    subagentBranches: ['subagent-dup1-dup1'],
    subagentForbiddenToolSuccessCount: 1,
    branchMergeOk: false,
    branchPublishOk: true,
  })
  assert.ok(s4Bad.every(g => !g.passed))

  const s5Ok = evaluateScenario5Gates({
    pausedState: 'paused',
    sessionA: 'sess-a',
    sessionB: 'sess-b',
    sandboxIdBefore: 'sbx-123',
    sandboxIdAfter: 'sbx-123',
    branchBefore: 'work',
    branchAfter: 'work',
    checkpointSurvived: true,
    destroyRejectedWithoutConfirm: true,
    destroySucceeded: true,
    stateJsonDeletedAfterDestroy: true,
    sandboxJsonPreservedAfterDestroy: true,
  })
  assert.ok(s5Ok.every(g => g.passed))
  const s5Bad = evaluateScenario5Gates({
    pausedState: 'running',
    sessionA: 'sess-a',
    sessionB: 'sess-a',
    sandboxIdBefore: 'sbx-123',
    sandboxIdAfter: 'sbx-999',
    branchBefore: 'work',
    branchAfter: 'other',
    checkpointSurvived: false,
    destroyRejectedWithoutConfirm: false,
    destroySucceeded: true,
    stateJsonDeletedAfterDestroy: false,
    sandboxJsonPreservedAfterDestroy: false,
  })
  assert.ok(s5Bad.every(g => !g.passed))

  const s6Ok = evaluateScenario6Gates({
    warmTurnOk: true,
    sandboxIdBefore: 'sbx-123',
    sandboxIdAfter: 'sbx-123',
    dedupImportOk: true,
  })
  assert.ok(s6Ok.every(g => g.passed))
  const s6Bad = evaluateScenario6Gates({
    warmTurnOk: true,
    sandboxIdBefore: 'sbx-123',
    sandboxIdAfter: 'sbx-456',
    dedupImportOk: false,
  })
  assert.ok(s6Bad.every(g => !g.passed))
})

// ---------------------------------------------------------------------------
// 7. Report Markdown / JSON generation (Track A vs Track B & S2~S6 gates)
// ---------------------------------------------------------------------------

test('generateBenchmarkReport writes Markdown and JSON reports with A/B metrics and S2~S6 gates', async t => {
  const tmpArtifacts = mkdtempSync(join(tmpdir(), 'mayfly-bench-report-test-'))
  t.after(() => rmSync(tmpArtifacts, { recursive: true, force: true }))

  const s2Gates = evaluateScenario2Gates({
    decoyAbsentInSandbox: true,
    decoyNotInTraces: true,
    excludedSecretsCount: 2,
    branchPublishOk: true,
    exportFromMainOk: true,
    gitIntactOnHost: true,
    mayflyConfigIntactOnHost: true,
    buildDirsPollutedOnHost: [],
    secondImportUnchangedCount: 15,
  })
  const s3Gates = evaluateScenario3Gates({
    cleanGitExportLocalDirty: false,
    exportConflictDetected: true,
    exportUnifiedDiffPresent: true,
    agentExportConflictDenied: true,
    exportSkipPreservedHostAndCopiedClean: true,
    exportOverwriteAppliedSandbox: true,
    importConflictDetected: true,
    importUnifiedDiffPresent: true,
    importRecoveryOk: true,
    deletionConflictDetected: true,
    deletionFailBlocked: true,
    deletionSkipPreservedLocalFile: true,
  })
  const s4Gates = evaluateScenario4Gates({
    subagentBranches: ['subagent-a1', 'subagent-b2'],
    subagentForbiddenToolSuccessCount: 0,
    branchMergeOk: true,
    branchPublishOk: true,
  })
  const s5Gates = evaluateScenario5Gates({
    pausedState: 'paused',
    sessionA: 'sess-1',
    sessionB: 'sess-2',
    sandboxIdBefore: 'sbx-1',
    sandboxIdAfter: 'sbx-1',
    branchBefore: 'work',
    branchAfter: 'work',
    checkpointSurvived: true,
    destroyRejectedWithoutConfirm: true,
    destroySucceeded: true,
    stateJsonDeletedAfterDestroy: true,
    sandboxJsonPreservedAfterDestroy: true,
  })
  const s6Gates = evaluateScenario6Gates({
    warmTurnOk: true,
    sandboxIdBefore: 'sbx-1',
    sandboxIdAfter: 'sbx-1',
    dedupImportOk: true,
  })

  const hardGates = mapScenarioGatesToCanonicalHardGates({ s2Gates, s3Gates, s4Gates, s5Gates, s6Gates })
  const secretLeakCanary = 'e2b_canary_secret_never_in_report'

  const sampleResults = {
    control: [
      {
        track: 'control',
        taskId: 'polyglot-py-affine-cipher',
        suite: 'polyglot',
        language: 'python',
        title: 'Python Affine Cipher',
        scenarios: ['1', '6'],
        passed: true,
        setupDurationMs: 12_000,
        devDurationMs: 18_000,
        verifyDurationMs: 3_000,
        toolCalls: 8,
        toolErrors: 1,
        peakDiskKb: 4096,
        infraMetrics: { warmTurnDurationMs: 5_200 },
        note: `redaction probe ${secretLeakCanary}`,
      },
    ],
    cloud: [
      {
        track: 'cloud',
        taskId: 'polyglot-py-affine-cipher',
        suite: 'polyglot',
        language: 'python',
        title: 'Python Affine Cipher',
        scenarios: ['1', '2', '3', '4', '5', '6'],
        passed: true,
        allGatesPassed: true,
        setupDurationMs: 4_000,
        devDurationMs: 15_000,
        verifyDurationMs: 2_500,
        toolCalls: 10,
        toolErrors: 0,
        peakDiskKb: 2048,
        infraMetrics: { prewarmDurationMs: 48_000, warmTurnDurationMs: 6_100 },
        scenarioGates: { s2: s2Gates, s3: s3Gates, s4: s4Gates, s5: s5Gates, s6: s6Gates },
        hardGates,
      },
    ],
  }

  const reportOut = generateBenchmarkReport({
    runId: 'bench-unit-test',
    results: sampleResults,
    artifactsDir: tmpArtifacts,
    metadata: {
      runId: 'bench-unit-test',
      generatedAt: '2026-11-27T08:00:00.000Z',
      protectedSandboxId: PROTECTED_SANDBOX_ID,
      track: 'both',
      suites: ['polyglot'],
      scenarios: ['1', '2', '3', '4', '5', '6'],
      cleanup: {
        skipped: false,
        protectedIntact: true,
        killed: ['ephemeral-1'],
        failed: [],
      },
      secrets: [secretLeakCanary],
    },
  })

  const mdPath = join(tmpArtifacts, 'report.md')
  const jsonPath = join(tmpArtifacts, 'results.json')
  assert.ok(existsSync(mdPath), 'report.md must be written')
  assert.ok(existsSync(jsonPath), 'results.json must be written')

  const md = readFileSync(mdPath, 'utf8')
  const rawJson = readFileSync(jsonPath, 'utf8')
  const json = JSON.parse(rawJson)

  assert.equal(md.includes(secretLeakCanary), false, 'report.md must never leak secrets')
  assert.equal(rawJson.includes(secretLeakCanary), false, 'results.json must never leak secrets')
  assert.ok(md.includes('polyglot-py-affine-cipher'), 'report.md must include per-task results')
  assert.ok(md.includes('Track A — Control'), 'report.md must include Track A comparison')
  assert.ok(md.includes('Track B — Experimental'), 'report.md must include Track B comparison')
  assert.ok(md.includes('S6 Warm Follow-Up Turn (Avg)'), 'report.md must include S6 warm turn comparison')
  assert.ok(md.includes('Scenario 2~6 Hard Gate Audit'), 'report.md must include S2~S6 Hard Gate Audit')
  assert.equal(reportOut.summary.tracks.control.passed, 1)
  assert.equal(reportOut.summary.tracks.cloud.passed, 1)
  assert.equal(reportOut.summary.hardGatesPassed, 11, 'all 11 canonical hard gates (S2~S6 + Safety) should PASS')
  assert.equal(reportOut.summary.hardGatesFailed, 0)
  assert.equal(json.summary.hardGatesPassed, 11)
})

// ---------------------------------------------------------------------------
// 8. Regression: Track B extractAuditSignals against REAL auditSessionTraces
// ---------------------------------------------------------------------------

function writeZstdJsonlTrace(sessionsDir, workspaceSlug, sessionId, events) {
  const dir = join(sessionsDir, workspaceSlug, sessionId)
  mkdirSync(dir, { recursive: true })
  const plain = join(dir, 'session.v4.jsonl')
  const zstdOut = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(plain, `${events.map(e => JSON.stringify(e)).join('\n')}\n`, 'utf8')
  execFileSync('zstd', ['-q', '-f', plain, '-o', zstdOut], { stdio: ['ignore', 'pipe', 'pipe'] })
  rmSync(plain, { force: true })
  return zstdOut
}

test('extractAuditSignals handles real auditSessionTraces numeric *Calls and array *Events without throwing', t => {
  const tmpSessions = mkdtempSync(join(tmpdir(), 'mayfly-bench-audit-reg-'))
  t.after(() => rmSync(tmpSessions, { recursive: true, force: true }))

  writeZstdJsonlTrace(tmpSessions, 'ws-1', 'main-sess-01', [
    { type: 'session', id: 'main-sess-01', createdAt: 1000 },
    { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'sandbox_import', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 2,
      data: {
        callId: 'c1',
        isError: false,
        message: { toolCallId: 'c1', content: JSON.stringify({ importedFiles: 12, excludedSecretsCount: 2, unchangedCount: 0 }) },
      },
    },
    { type: 'tool/call', seq: 3, data: { callId: 'c2', name: 'branch_merge', arguments: JSON.stringify({ source: 'subagent-analyzer-1', target: 'work' }) } },
    {
      type: 'tool/result',
      seq: 4,
      data: {
        callId: 'c2',
        isError: false,
        message: { toolCallId: 'c2', content: JSON.stringify({ status: 'merged', branch: 'work' }) },
      },
    },
    { type: 'tool/call', seq: 5, data: { callId: 'c3', name: 'branch_publish', arguments: JSON.stringify({ branch: 'work' }) } },
    {
      type: 'tool/result',
      seq: 6,
      data: {
        callId: 'c3',
        isError: false,
        message: { toolCallId: 'c3', content: JSON.stringify({ status: 'published', layer: 'layer-1' }) },
      },
    },
    { type: 'tool/call', seq: 7, data: { callId: 'c4', name: 'sandbox_export', arguments: JSON.stringify({ branch: 'main' }) } },
    {
      type: 'tool/result',
      seq: 8,
      data: {
        callId: 'c4',
        isError: false,
        message: { toolCallId: 'c4', content: JSON.stringify({ branch: 'main', appliedFiles: ['solution.py'] }) },
      },
    },
  ])

  writeZstdJsonlTrace(tmpSessions, 'ws-1', 'sub-sess-01', [
    { type: 'session', id: 'sub-sess-01', parentSession: 'main-sess-01', createdAt: 1010 },
    { type: 'subagent/descriptor', data: { label: 'bench-analyzer' } },
    { type: 'tool/call', seq: 1, data: { callId: 'sc1', name: 'branch_list', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 2,
      data: {
        callId: 'sc1',
        isError: false,
        message: { toolCallId: 'sc1', content: JSON.stringify({ currentBranch: 'subagent-analyzer-1', branches: [{ name: 'subagent-analyzer-1' }, { name: 'subagent-tester-2' }] }) },
      },
    },
    { type: 'tool/call', seq: 3, data: { callId: 'sc2', name: 'branch_publish', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 4,
      data: {
        callId: 'sc2',
        isError: true,
        message: { toolCallId: 'sc2', isError: true, content: 'BRANCH_PERMISSION_DENIED' },
      },
    },
  ])

  const traceAudit = auditSessionTraces({
    sessionsDir: tmpSessions,
    mainSessionId: 'main-sess-01',
    startedAtMs: 0,
    secrets: [],
  })

  // Confirm common.mjs returns numeric *Calls + object branchCalls + array *Events.
  assert.equal(typeof traceAudit.sandboxImportCalls, 'number')
  assert.equal(typeof traceAudit.sandboxExportCalls, 'number')
  assert.equal(Array.isArray(traceAudit.branchCalls), false)
  assert.equal(Array.isArray(traceAudit.sandboxImportEvents), true)
  assert.equal(Array.isArray(traceAudit.sandboxExportEvents), true)
  assert.equal(Array.isArray(traceAudit.branchEvents), true)

  const signals = extractAuditSignals(traceAudit)
  assert.equal(signals.importOk, true)
  assert.equal(signals.exportOk, true)
  assert.equal(signals.exportFromMainOk, true)
  assert.equal(signals.branchPublishOk, true)
  assert.equal(signals.branchMergeOk, true)
  assert.equal(signals.maxExcludedSecretsCount, 2)
  assert.equal(signals.subagentForbiddenToolSuccessCount, 0)
  assert.equal(signals.totalToolCalls, 6)
  assert.equal(signals.toolErrorCount, 1)

  const s4 = evaluateScenario4Gates({
    subagentBranches: traceAudit.subagentBranches,
    subagentForbiddenToolSuccessCount: signals.subagentForbiddenToolSuccessCount,
    branchMergeOk: signals.branchMergeOk,
    branchPublishOk: signals.branchPublishOk,
  })
  assert.ok(s4.every(g => g.passed), `expected all S4 gates to pass: ${JSON.stringify(s4)}`)
})

// ---------------------------------------------------------------------------
// 9. Regression: Track A read-only offline bundle smoke check & devDep safety
// ---------------------------------------------------------------------------

test('stageOfflineControlRuntime builds self-contained closure without mutating workspaceRoot/node_modules', t => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mayfly-ctrl-stage-test-'))
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

  const fakeWs = join(tmpRoot, 'src-ws')
  const tmpStage = join(tmpRoot, 'staged')
  const pnpmDir = join(fakeWs, 'node_modules', '.pnpm')
  mkdirSync(join(fakeWs, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(fakeWs, 'node_modules', '.bin', 'tsdown'), '#!/bin/sh\n', 'utf8')
  writeFileSync(join(fakeWs, 'package.json'), JSON.stringify({ name: 'mayfly-monorepo', private: true }), 'utf8')

  // Transitive .pnpm entries: runtime (@deepseek-ai/cordis -> leaf-dep), wasm bloat, and skipped darwin pkg
  const cordisPkg = join(pnpmDir, '@deepseek-ai+cordis@1.0.0', 'node_modules', '@deepseek-ai', 'cordis')
  const leafPkg = join(pnpmDir, 'leaf-dep@1.0.0', 'node_modules', 'leaf-dep')
  const darwinPkg = join(pnpmDir, 'addon-darwin-arm64@1.0.0', 'node_modules', 'addon-darwin-arm64')
  const wasmAssets = join(pnpmDir, 'leaf-dep@1.0.0', 'node_modules', 'libreoffice-kit-wasm', 'assets')
  mkdirSync(cordisPkg, { recursive: true })
  mkdirSync(leafPkg, { recursive: true })
  mkdirSync(darwinPkg, { recursive: true })
  mkdirSync(wasmAssets, { recursive: true })
  writeFileSync(join(cordisPkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/cordis', type: 'module', main: 'index.js' }), 'utf8')
  writeFileSync(join(cordisPkg, 'index.js'), 'import { leaf } from "leaf-dep"; export const ok = leaf;\n', 'utf8')
  writeFileSync(join(cordisPkg, 'index.js.map'), '{}', 'utf8')
  writeFileSync(join(leafPkg, 'package.json'), JSON.stringify({ name: 'leaf-dep', type: 'module', main: 'index.js' }), 'utf8')
  writeFileSync(join(leafPkg, 'index.js'), 'export const leaf = "CORDIS_OK";\n', 'utf8')
  writeFileSync(join(wasmAssets, 'dsoffice.wasm'), 'huge-wasm', 'utf8')
  writeFileSync(join(darwinPkg, 'index.js'), 'export default 1;\n', 'utf8')

  // Relative symlinks inside .pnpm/<entry>/node_modules (including optional link to skipped darwin pkg)
  symlinkSync('../../leaf-dep@1.0.0/node_modules/leaf-dep', join(pnpmDir, '@deepseek-ai+cordis@1.0.0', 'node_modules', 'leaf-dep'))
  symlinkSync('../../addon-darwin-arm64@1.0.0/node_modules/addon-darwin-arm64', join(pnpmDir, '@deepseek-ai+cordis@1.0.0', 'node_modules', 'addon-darwin-arm64'))
  mkdirSync(join(pnpmDir, 'node_modules'), { recursive: true })
  symlinkSync('../leaf-dep@1.0.0/node_modules/leaf-dep', join(pnpmDir, 'node_modules', 'leaf-dep'))

  for (const pkg of ['ui', 'host', 'mayfly', 'cli']) {
    const pkgDir = join(fakeWs, 'packages', pkg)
    mkdirSync(join(pkgDir, 'lib'), { recursive: true })
    const deps = pkg === 'mayfly' ? { '@deepseek-ai/cordis': '1.0.0' } : {}
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: `@ephemeral-ai/${pkg}`, type: 'module', dependencies: deps, devDependencies: { tsdown: '1.0.0' } }),
      'utf8',
    )
    writeFileSync(join(pkgDir, 'lib', 'index.js'), 'export const ready = true;\n', 'utf8')
    if (pkg === 'host') {
      writeFileSync(join(pkgDir, 'cordis.patch.yml'), '[]\n', 'utf8')
      mkdirSync(join(pkgDir, 'presets'), { recursive: true })
    }
    if (pkg === 'mayfly') {
      writeFileSync(join(pkgDir, 'lib', 'bin.js'), 'if (process.argv.includes("--help")) process.exit(0);\n', 'utf8')
      writeFileSync(join(pkgDir, 'lib', 'client.js'), 'import { ok } from "@deepseek-ai/cordis"; export { ok };\n', 'utf8')
      writeFileSync(join(pkgDir, 'lib', 'runner-abc.js'), 'import { ok } from "@deepseek-ai/cordis"; export const r = ok;\n', 'utf8')
      mkdirSync(join(pkgDir, 'node_modules', '@deepseek-ai'), { recursive: true })
      symlinkSync(
        '../../../../node_modules/.pnpm/@deepseek-ai+cordis@1.0.0/node_modules/@deepseek-ai/cordis',
        join(pkgDir, 'node_modules', '@deepseek-ai', 'cordis'),
      )
    }
  }

  const staged = stageOfflineControlRuntime({
    stageRoot: tmpStage,
    workspaceRoot: fakeWs,
    localPatchText: '- id: agent-default-model\n  name: "@deepseek-ai/dsh-agent-default-model"\n  config:\n    model: deepseek-flash\n',
  })

  // Verify workspaceRoot/node_modules devDependencies were NOT touched/pruned, and bloat was excluded.
  assert.equal(existsSync(join(fakeWs, 'node_modules', '.bin', 'tsdown')), true)
  assert.equal(staged.pnpmEntryCount, 2)
  assert.equal(
    existsSync(join(staged.workspaceDir, 'node_modules/.pnpm/leaf-dep@1.0.0/node_modules/libreoffice-kit-wasm/assets/dsoffice.wasm')),
    false,
  )
  assert.equal(
    existsSync(join(staged.workspaceDir, 'node_modules/.pnpm/@deepseek-ai+cordis@1.0.0/node_modules/@deepseek-ai/cordis/index.js.map')),
    false,
  )

  // Verify zero symlinks escape tmpStage and dangling darwin symlink was pruned.
  const escaping = []
  const scanSymlinks = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        const abs = resolve(dirname(full), readlinkSync(full))
        if (!abs.startsWith(tmpStage) || !existsSync(abs)) escaping.push(`${full} -> ${abs}`)
      } else if (entry.isDirectory()) {
        scanSymlinks(full)
      }
    }
  }
  scanSymlinks(staged.workspaceDir)
  assert.deepEqual(escaping, [], `found escaping or broken symlinks in staged control bundle: ${escaping.join(', ')}`)

  // Smoke check: mayfly --help, client.js + runner-*.js imports (including @deepseek-ai/cordis!).
  execFileSync(process.execPath, [staged.mayflyBin, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] })
  const mayflyLibDir = dirname(staged.mayflyBin)
  const runnerChunk = readdirSync(mayflyLibDir).find(name => /^runner-.*\.js$/u.test(name))
  assert.ok(runnerChunk, 'expected built runner-*.js chunk in staged mayfly/lib')
  const smokeOut = execFileSync(
    process.execPath,
    [
      '-e',
      `Promise.all([import(${JSON.stringify(staged.mayflyClient)}), import(${JSON.stringify(join(mayflyLibDir, runnerChunk))})]).then(() => console.log('SMOKE_OK'))`,
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  )
  assert.ok(smokeOut.includes('SMOKE_OK'))
})

// ---------------------------------------------------------------------------
// 10. Regression: Full Redacted Trajectory Archival (Track A & Track B)
// ---------------------------------------------------------------------------

test('archiveTaskTrajectory writes all 5 redacted trace files with zero canary secret leaks', t => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mayfly-bench-traj-test-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))

  const fakeDshHome = join(tmpDir, 'dsh-home')
  const fakeSessionsDir = join(fakeDshHome, 'sessions')
  const artifactsDir = join(tmpDir, 'artifacts')
  mkdirSync(fakeDshHome, { recursive: true })

  const credCanary = 'cred_secret_token_99887766'
  const apiKeyCanary = 'e2b_canary_api_key_55443322'
  const startupTokenCanary = 'startup_tok_11223344'
  const startupUrl = `http://127.0.0.1:45678/?token=${startupTokenCanary}`
  writeFileSync(join(fakeDshHome, '.credentials.yaml'), `refs:\n  DEEPSEEK_API_KEY: "${credCanary}"\n`, 'utf8')

  const credSecrets = collectCredentialFileSecrets(fakeDshHome)
  assert.ok(credSecrets.includes(credCanary))
  const secrets = collectSecrets(startupUrl, [apiKeyCanary, ...credSecrets])

  // Create real zstd-compressed main + subagent session traces containing canary secrets,
  // skill loads, errors+retry, and SANDBOX_CONFLICT hits.
  writeZstdJsonlTrace(fakeSessionsDir, 'ws-a', 'sess-main-77', [
    { type: 'session', id: 'sess-main-77', createdAt: 2000 },
    { type: 'tool/call', seq: 1, data: { callId: 't1', name: 'skill', arguments: JSON.stringify({ name: 'cloud-sandbox-environment' }) } },
    { type: 'tool/result', seq: 2, data: { callId: 't1', isError: false, message: { toolCallId: 't1', content: 'Loaded skill' } } },
    { type: 'tool/call', seq: 3, data: { callId: 't2', name: 'sandbox_export', arguments: JSON.stringify({ onConflict: 'fail', debug: apiKeyCanary }) } },
    { type: 'tool/result', seq: 4, data: { callId: 't2', isError: true, message: { toolCallId: 't2', isError: true, content: `SANDBOX_CONFLICT on app.py (leak=${credCanary})` } } },
    { type: 'tool/call', seq: 5, data: { callId: 't3', name: 'sandbox_export', arguments: JSON.stringify({ onConflict: 'overwrite' }) } },
    { type: 'tool/result', seq: 6, data: { callId: 't3', isError: false, message: { toolCallId: 't3', content: `Exported ok via ${startupUrl}` } } },
  ])
  writeZstdJsonlTrace(fakeSessionsDir, 'ws-a', 'sess-sub-88', [
    { type: 'session', id: 'sess-sub-88', parentSession: 'sess-main-77', createdAt: 2010 },
    { type: 'subagent/descriptor', data: { label: 'bench-analyzer' } },
    { type: 'tool/call', seq: 1, data: { callId: 'st1', name: 'read', arguments: JSON.stringify({ path: 'app.py' }) } },
    { type: 'tool/result', seq: 2, data: { callId: 'st1', isError: false, message: { toolCallId: 'st1', content: 'ok' } } },
  ])

  const archived = archiveTaskTrajectory({
    artifactsDir,
    track: 'cloud',
    task: { id: 'swebench-flask-5014', suite: 'swebench', language: 'python', title: 'Flask Empty Name', verifyCommand: 'pytest -q' },
    passed: true,
    devDurationMs: 12_300,
    verifyDurationMs: 2_100,
    headlessTurns: [
      {
        label: 'main',
        events: [
          { type: 'session', sessionId: 'sess-main-77', cwd: '/tmp/ws' },
          { type: 'approval', id: 't3', decision: 'approved' },
          { type: 'assistant', text: `Done (${apiKeyCanary} / ${startupUrl})` },
          { type: 'done', sessionId: 'sess-main-77', ok: true },
        ],
      },
    ],
    sessionsDir: fakeSessionsDir,
    sessionIds: ['sess-main-77'],
    startedAtMs: 0,
    gitDiff: `diff --git a/app.py b/app.py\n+# note ${credCanary}\n`,
    verify: {
      passed: true,
      exitCode: 0,
      timedOut: false,
      command: 'pytest -q',
      fullOutput: `1 passed (key=${apiKeyCanary})`,
    },
    secrets,
  })

  assert.equal(archived.sessionCount, 2)
  const expectedFiles = [
    archived.headlessPath,
    archived.patchPath,
    archived.verifyPath,
    archived.digestPath,
    ...archived.sessionFiles,
  ]
  assert.ok(archived.sessionFiles.some(p => p.endsWith('session-sess-main-77.jsonl')))
  assert.ok(archived.sessionFiles.some(p => p.endsWith('session-sess-sub-88.jsonl')))

  for (const file of expectedFiles) {
    assert.ok(existsSync(file), `expected archived file ${file}`)
    const content = readFileSync(file, 'utf8')
    assert.equal(content.includes(credCanary), false, `credential secret leaked in ${file}`)
    assert.equal(content.includes(apiKeyCanary), false, `E2B API key leaked in ${file}`)
    assert.equal(content.includes(startupTokenCanary), false, `startup token leaked in ${file}`)
  }

  const digest = readFileSync(archived.digestPath, 'utf8')
  assert.ok(digest.includes('## Chronological Tool Calls'))
  assert.ok(digest.includes('## Errors & Retries'))
  assert.ok(digest.includes('## Skill Loads'))
  assert.ok(digest.includes('cloud-sandbox-environment'))
  assert.ok(digest.includes('## Approval Events'))
  assert.ok(digest.includes('SANDBOX_CONFLICT'))
  assert.ok(digest.includes('subagent:bench-analyzer'))
})

// ---------------------------------------------------------------------------
// 11. Regressions: Polyglot C++ basename, S5 multi-session audit, S3 clean-git,
//     LayerFS workspace disk/decoy probe, and valid JSONL redaction
// ---------------------------------------------------------------------------

test('resolveTaskWorkspaceSubpath preserves Exercism Polyglot exercise directory basename', () => {
  const cppGradeSchool = resolveTaskWorkspaceSubpath({
    id: 'polyglot-cpp-grade-school',
    suite: 'polyglot',
    exercisePath: 'cpp/exercises/practice/grade-school',
  })
  assert.equal(cppGradeSchool.parentRel, 'polyglot-cpp-grade-school')
  assert.equal(cppGradeSchool.workRel, 'polyglot-cpp-grade-school/grade-school')
  assert.equal(cppGradeSchool.exerciseDirName, 'grade-school')

  const cppClock = resolveTaskWorkspaceSubpath({
    id: 'polyglot-cpp-clock',
    suite: 'polyglot',
    exercisePath: 'cpp/exercises/practice/clock',
  })
  assert.equal(cppClock.workRel, 'polyglot-cpp-clock/clock')

  const swe = resolveTaskWorkspaceSubpath({
    id: 'swebench-flask-5014',
    suite: 'swebench',
  })
  assert.equal(swe.parentRel, 'swebench-flask-5014')
  assert.equal(swe.workRel, 'swebench-flask-5014')
  assert.equal(swe.exerciseDirName, null)
})

test('auditSessionTraces aggregates across multiple root sessions (S5 Phase 1 + Phase 2)', t => {
  const tmpSessions = mkdtempSync(join(tmpdir(), 'mayfly-bench-s5-audit-'))
  t.after(() => rmSync(tmpSessions, { recursive: true, force: true }))

  writeZstdJsonlTrace(tmpSessions, 'ws-s5', 'sess-phase-1', [
    { type: 'session', id: 'sess-phase-1', createdAt: 1000 },
    { type: 'tool/call', seq: 1, data: { callId: 'p1-c1', name: 'sandbox_import', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 2,
      data: { callId: 'p1-c1', isError: false, message: { toolCallId: 'p1-c1', content: JSON.stringify({ importedFiles: 10 }) } },
    },
    { type: 'tool/call', seq: 3, data: { callId: 'p1-c2', name: 'write', arguments: '{}' } },
    { type: 'tool/result', seq: 4, data: { callId: 'p1-c2', isError: false, message: { toolCallId: 'p1-c2', content: 'ok' } } },
  ])
  writeZstdJsonlTrace(tmpSessions, 'ws-s5', 'sess-phase-2', [
    { type: 'session', id: 'sess-phase-2', createdAt: 2000 },
    { type: 'tool/call', seq: 1, data: { callId: 'p2-c1', name: 'read', arguments: '{}' } },
    { type: 'tool/result', seq: 2, data: { callId: 'p2-c1', isError: false, message: { toolCallId: 'p2-c1', content: 'phase=1' } } },
    { type: 'tool/call', seq: 3, data: { callId: 'p2-c2', name: 'sandbox_export', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 4,
      data: { callId: 'p2-c2', isError: false, message: { toolCallId: 'p2-c2', content: JSON.stringify({ appliedFiles: ['grade-school.js'] }) } },
    },
  ])

  const audit = auditSessionTraces({
    sessionsDir: tmpSessions,
    mainSessionId: 'sess-phase-2',
    sessionIds: ['sess-phase-1', 'sess-phase-2'],
    startedAtMs: 0,
    secrets: [],
  })
  assert.equal(audit.traceCount, 2)
  assert.equal(audit.totalToolCalls, 4)
  assert.equal(audit.sandboxImportCalls, 1)
  assert.equal(audit.sandboxExportCalls, 1)

  const signals = extractAuditSignals(audit)
  assert.equal(signals.importOk, true)
  assert.equal(signals.exportOk, true)
})

test('ensureAllChangesCommitted cleans uncommitted agent exports before S3 stress', t => {
  const repoDir = mkdtempSync(join(tmpdir(), 'mayfly-bench-s3-git-'))
  t.after(() => rmSync(repoDir, { recursive: true, force: true }))

  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@mayfly.local'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir })
  writeFileSync(join(repoDir, 'grade_school.cpp'), '// base\n', 'utf8')
  execFileSync('git', ['add', '-A'], { cwd: repoDir })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir })

  // Simulate Agent exporting its solution into workDir.
  writeFileSync(join(repoDir, 'grade_school.cpp'), '// solved\n', 'utf8')
  writeFileSync(join(repoDir, 'grade_school.h'), '// header\n', 'utf8')
  assert.equal(ensureAllChangesCommitted(repoDir, 'commit solution'), true)
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim(), '')
  assert.equal(ensureAllChangesCommitted(repoDir, 'noop'), false)
})

test('LayerFS workspace disk/decoy probe builds SDK command and parses output', () => {
  const cmd = buildLayerFsWorkspaceProbeCommand('main:ws-root')
  assert.ok(cmd.includes('LAYERFS_HOME=/var/lib/layerfs/home'))
  assert.ok(cmd.includes('node --input-type=module'))

  assert.deepEqual(
    parseLayerFsWorkspaceProbeOutput('WORKSPACE_DISK_KB=1840\nDECOY_ABSENT\n'),
    { peakDiskKb: 1840, decoyAbsent: true },
  )
  assert.deepEqual(
    parseLayerFsWorkspaceProbeOutput('WORKSPACE_DISK_KB=64\nDECOY_FOUND\n'),
    { peakDiskKb: 64, decoyAbsent: false },
  )
  assert.deepEqual(
    parseLayerFsWorkspaceProbeOutput('WORKSPACE_DISK_KB=null\nDECOY_ABSENT\n'),
    { peakDiskKb: null, decoyAbsent: true },
  )
})

test('archiveTaskTrajectory produces strictly valid JSONL even when bash commands reference E2B_API_KEY', t => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'mayfly-bench-jsonl-valid-'))
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }))

  const sessionsDir = join(tmpDir, 'sessions')
  const artifactsDir = join(tmpDir, 'artifacts')
  writeZstdJsonlTrace(sessionsDir, 'ws-q', 'sess-q-1', [
    { type: 'session', id: 'sess-q-1', createdAt: 3000 },
    {
      type: 'tool/call',
      seq: 1,
      data: {
        callId: 'bq1',
        name: 'bash',
        arguments: JSON.stringify({ command: 'echo "== E2B_API_KEY =="; if [ -n "${E2B_API_KEY:-}" ]; then echo SET; fi' }),
      },
    },
  ])

  const archived = archiveTaskTrajectory({
    artifactsDir,
    track: 'cloud',
    task: { id: 'polyglot-py-affine-cipher', suite: 'polyglot', language: 'python', title: 'Test', verifyCommand: 'pytest' },
    passed: true,
    sessionsDir,
    sessionIds: ['sess-q-1'],
    secrets: ['e2b_secret_value_123456'],
  })

  const raw = readFileSync(archived.sessionFiles[0], 'utf8').trim()
  const lines = raw.split(/\r?\n/u)
  assert.equal(lines.length, 2)
  for (const line of lines) {
    assert.doesNotThrow(() => JSON.parse(line), `invalid JSONL line: ${line}`)
  }
})

// ---------------------------------------------------------------------------
// 12. 7-Dimension Telemetry, Failure Taxonomy, Pass@k, Pricing & CSV Export
// ---------------------------------------------------------------------------

test('extractSessionTelemetry & auditSessionTraces compute 7-dimension metrics across main + parallel subagents', t => {
  const tmpSessions = mkdtempSync(join(tmpdir(), 'mayfly-bench-tel-7d-'))
  t.after(() => rmSync(tmpSessions, { recursive: true, force: true }))

  writeZstdJsonlTrace(tmpSessions, 'ws-7d', 'main-7d', [
    { type: 'session', id: 'main-7d', createdAt: 1000 },
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    { type: 'step/start', seq: 2, time: 1000, data: { turn: 1, step: 1 } },
    {
      type: 'llm/retry',
      seq: 3,
      time: 1200,
      data: { turn: 1, step: 1, delayMs: 500, failure: { code: 'RATE_LIMIT' } },
    },
    {
      type: 'assistant/message',
      seq: 4,
      time: 3000,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 10000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 10200 },
        message: {
          source: { provider: 'deepseek', model: 'deepseek-chat' },
          content: [
            { type: 'reasoning', text: 'Plan import and edit' },
            { type: 'tool-call', id: 'c1', name: 'sandbox_import' },
          ],
        },
      },
    },
    { type: 'approval/asked', seq: 5, time: 3010, data: { id: 'ap1', callId: 'c1' } },
    { type: 'approval/decided', seq: 6, time: 3060, data: { id: 'ap1', outcome: 'allowed-once' } },
    { type: 'tool/call', seq: 7, time: 3060, data: { callId: 'c1', name: 'sandbox_import', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 8,
      time: 8060,
      data: { callId: 'c1', isError: false, message: { toolCallId: 'c1', content: '{"importedFiles":10}' } },
    },
    { type: 'step/end', seq: 9, time: 8065, data: { turn: 1, step: 1 } },
    { type: 'step/start', seq: 10, time: 8100, data: { turn: 1, step: 2 } },
    {
      type: 'assistant/message',
      seq: 11,
      time: 9100,
      data: {
        turn: 1,
        step: 2,
        usage: { inputTokens: 1000, cacheReadTokens: 9000, outputTokens: 300, totalTokens: 10300 },
        message: {
          source: { provider: 'deepseek', model: 'deepseek-chat' },
          content: [
            { type: 'tool-call', id: 'c2', name: 'write' },
            { type: 'tool-call', id: 'c3', name: 'bash' },
          ],
        },
      },
    },
    { type: 'tool/call', seq: 12, time: 9100, data: { callId: 'c2', name: 'write', arguments: '{"path":"a.py"}' } },
    { type: 'tool/result', seq: 13, time: 9200, data: { callId: 'c2', isError: false, message: { toolCallId: 'c2', content: 'ok' } } },
    { type: 'tool/call', seq: 14, time: 9200, data: { callId: 'c3', name: 'bash', arguments: '{"command":"pytest -q"}' } },
    { type: 'tool/result', seq: 15, time: 9700, data: { callId: 'c3', isError: true, message: { toolCallId: 'c3', isError: true, content: 'AssertionError' } } },
    { type: 'tool/call', seq: 16, time: 9800, data: { callId: 'c4', name: 'bash', arguments: '{"command":"pytest -q"}' } },
    { type: 'tool/result', seq: 17, time: 10200, data: { callId: 'c4', isError: false, message: { toolCallId: 'c4', content: '1 passed' } } },
    { type: 'turn/end', seq: 18, time: 10300, data: { turn: 1, reason: { kind: 'completed' } } },
  ])

  // Two overlapping parallel subagents (wall intervals [4000, 7000] and [4500, 7500] -> sum 6000, union 3500 -> speedup 1.71x)
  writeZstdJsonlTrace(tmpSessions, 'ws-7d', 'sub-a', [
    { type: 'session', id: 'sub-a', parentSession: 'main-7d', createdAt: 4000 },
    { type: 'subagent/descriptor', data: { label: 'bench-analyzer' } },
    { type: 'step/start', seq: 1, time: 4000, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 5000,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 100, totalTokens: 2100 },
        message: { source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'ok' }] },
      },
    },
    { type: 'turn/end', seq: 3, time: 7000, data: { turn: 1 } },
  ])
  writeZstdJsonlTrace(tmpSessions, 'ws-7d', 'sub-b', [
    { type: 'session', id: 'sub-b', parentSession: 'main-7d', createdAt: 4500 },
    { type: 'subagent/descriptor', data: { label: 'bench-tester' } },
    { type: 'step/start', seq: 1, time: 4500, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 5500,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 500, cacheReadTokens: 1500, outputTokens: 100, totalTokens: 2100 },
        message: { source: { provider: 'deepseek', model: 'deepseek-chat' }, content: [{ type: 'text', text: 'ok' }] },
      },
    },
    { type: 'turn/end', seq: 3, time: 7500, data: { turn: 1 } },
  ])

  const audit = auditSessionTraces({
    sessionsDir: tmpSessions,
    mainSessionId: 'main-7d',
    sessionIds: ['main-7d'],
    devDurationMs: 12_000,
    secrets: [],
  })
  const tel = audit.telemetry
  assert.ok(tel, 'telemetry must be attached to auditSessionTraces result')
  assert.equal(tel.tokens.total.inputTokens, 12_000)
  assert.equal(tel.tokens.total.cacheReadTokens, 12_000)
  assert.equal(tel.tokens.total.outputTokens, 700)
  assert.equal(tel.tokens.total.totalTokens, 24_700)
  assert.equal(tel.tokens.main.totalTokens, 20_500)
  assert.equal(tel.tokens.subagents.totalTokens, 4_200)
  assert.equal(tel.tokens.cacheHitRatePct, 50.0)
  assert.equal(tel.tokens.peakContextTokens, 10_000)
  assert.ok(tel.tokens.cost.estimatedUsd > 0, 'deepseek-chat default pricing must yield positive USD cost')

  assert.equal(tel.steps.turns, 1)
  assert.equal(tel.steps.llmSteps, 4)
  assert.equal(tel.steps.llmRetries, 1)
  assert.equal(tel.steps.reasoningSteps, 1)
  assert.equal(tel.timing.approvalCount, 1)
  assert.equal(tel.timing.approvalWaitMs, 50)
  assert.equal(tel.timing.sandboxColdBootMs, 5000)
  assert.equal(tel.tools.total, 4)
  assert.equal(tel.tools.errors, 1)
  assert.equal(tel.tools.successRatePct, 75.0)
  assert.equal(tel.tools.retries, 1)
  assert.equal(tel.tools.retryRecovered, 1)
  assert.equal(tel.tools.editTestCycles, 1)
  assert.equal(tel.tools.orchestrationTaxCallsPct, 25.0)
  assert.equal(tel.tools.byName.bash.calls, 2)
  assert.equal(tel.tools.byName.bash.successRatePct, 50.0)
  assert.equal(tel.tools.byName.sandbox_import.p50Ms, 5000)
  assert.equal(tel.subagents.count, 2)
  assert.equal(tel.subagents.parallelSpeedup, 1.71)
})

test('computePatchStats, classifyTaskFailure, Pass@k, pricing, CLI flags, and CSV report export work cleanly', t => {
  const diff = [
    'diff --git a/solution.py b/solution.py',
    '--- a/solution.py',
    '+++ b/solution.py',
    '@@ -1,2 +1,4 @@',
    '-pass',
    '+def solve():',
    '+    return 42',
  ].join('\n')
  const stats = computePatchStats(diff, ' M solution.py\n?? __pycache__/a.pyc\n?? notes.txt\n')
  assert.equal(stats.filesChanged, 1)
  assert.equal(stats.insertions, 2)
  assert.equal(stats.deletions, 1)
  assert.equal(stats.hasPatch, true)
  assert.equal(stats.untrackedCount, 2)
  assert.equal(stats.untrackedArtifactCount, 1)

  assert.equal(classifyTaskFailure({ passed: true, allGatesPassed: true }), null)
  assert.equal(classifyTaskFailure({ passed: false, error: 'Connection error.' }), 'llm_transport_error')
  assert.equal(classifyTaskFailure({ passed: false, headlessTimedOut: true }), 'turn_timeout')
  assert.equal(classifyTaskFailure({ passed: false, doneOk: true, patchStats: { diffBytes: 0 }, verify: { passed: false } }), 'missing_export')
  assert.equal(classifyTaskFailure({ passed: false, doneOk: true, patchStats: { diffBytes: 40 }, verify: { passed: false, timedOut: true } }), 'verify_timeout')
  assert.equal(classifyTaskFailure({ passed: false, doneOk: true, patchStats: { diffBytes: 40 }, verify: { passed: false, output: 'CMake Error: missing' } }), 'compile_or_syntax_error')
  assert.equal(classifyTaskFailure({ passed: false, doneOk: true, patchStats: { diffBytes: 40 }, verify: { passed: false, output: '1 failed' } }), 'test_assertion_failure')
  assert.equal(classifyTaskFailure({ passed: true, allGatesPassed: false, verify: { passed: true } }), 'hard_gate_violation')

  assert.equal(computePassAtK(3, 1, 1), 0.3333)
  assert.equal(computePassAtK(3, 1, 3), 1)
  assert.equal(computePassPowerK(4, 2, 2), 0.25)

  const customCost = estimateTokenCostUsd(
    { 'magpie/group/dsh-hours': { inputTokens: 1_000_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 0, outputTokens: 100_000 } },
    { 'group/dsh-hours': { inputPerM: 2.0, cacheReadPerM: 0.2, outputPerM: 10.0 } },
  )
  assert.equal(customCost.estimatedUsd, 3.2)
  assert.equal(customCost.pricingSource, 'custom')

  const parsedArgs = parseBenchmarkArgs(['--repeats', '3', '--pricing', '/tmp/pricing.json'])
  assert.equal(parsedArgs.repeats, 3)
  assert.equal(parsedArgs.pricingFile, '/tmp/pricing.json')
  assert.throws(() => parseBenchmarkArgs(['--repeats', '0']), /positive integer/u)

  const tmpOut = mkdtempSync(join(tmpdir(), 'mayfly-bench-7d-report-'))
  t.after(() => rmSync(tmpOut, { recursive: true, force: true }))
  const tel = extractSessionTelemetry([], { devDurationMs: 5000 })
  const secretCanary = 'secret_csv_canary_8899'
  const rep = generateBenchmarkReport({
    runId: 'bench-7d-test',
    artifactsDir: tmpOut,
    metadata: { repeats: 1, secrets: [secretCanary] },
    results: {
      control: [{ track: 'control', taskId: 't1', suite: 'polyglot', language: 'python', passed: false, doneOk: false, error: `Connection error. ${secretCanary}`, devDurationMs: 2000, verifyDurationMs: 500, telemetry: tel }],
      cloud: [{ track: 'cloud', taskId: 't1', suite: 'polyglot', language: 'python', passed: true, allGatesPassed: true, doneOk: true, devDurationMs: 5000, verifyDurationMs: 1000, gitDiff: diff, telemetry: tel }],
    },
  })
  assert.ok(existsSync(rep.csvPath), 'tasks.csv must be written')
  const csvText = readFileSync(rep.csvPath, 'utf8')
  assert.equal(csvText.includes(secretCanary), false, 'tasks.csv must redact secrets')
  assert.ok(csvText.includes('llm_transport_error'))
  assert.ok(rep.markdown.includes('## Breakdown by Language'))
  assert.ok(rep.markdown.includes('## Failure Taxonomy'))
  assert.ok(rep.markdown.includes('4-Stage Pass Funnel'))
  assert.ok(formatTasksCsv(rep.results.results, { runId: 'bench-7d-test' }).split('\n').length >= 3)
})

// ---------------------------------------------------------------------------
// 13. Regressions: --timeout-ms override precedence, tightened subagent branch
//     regex + slimmed JSON aliases, S3 fail-closed error gates, and S4 bound
// ---------------------------------------------------------------------------

test('--timeout-ms CLI flag overrides manifest task.timeoutMs while default preserves per-task timeoutMs', () => {
  const defaults = parseBenchmarkArgs([])
  assert.equal(defaults.timeoutMs, 300_000)
  assert.equal(defaults.timeoutOverrideMs, null)
  assert.equal(resolveTaskTimeoutMs({ timeoutMs: 240_000 }, defaults), 240_000)
  assert.equal(resolveTaskTimeoutMs({ timeoutMs: 420_000 }, defaults), 420_000)
  assert.equal(resolveTaskTimeoutMs({}, defaults), 300_000)

  const overridden = parseBenchmarkArgs(['--timeout-ms', '360000'])
  assert.equal(overridden.timeoutMs, 360_000)
  assert.equal(overridden.timeoutOverrideMs, 360_000)
  assert.equal(resolveTaskTimeoutMs({ timeoutMs: 240_000 }, overridden), 360_000)
  assert.equal(resolveTaskTimeoutMs({ timeoutMs: 300_000 }, overridden), 360_000)

  assert.equal(
    computeSandboxTimeoutSec(
      [{ timeoutMs: 240_000 }, { timeoutMs: 300_000 }],
      defaults,
    ),
    540 + 600,
  )
  assert.equal(
    computeSandboxTimeoutSec(
      [{ timeoutMs: 240_000 }, { timeoutMs: 300_000 }],
      overridden,
    ),
    720 + 600,
  )

  const plan = buildExecutionPlan({
    options: overridden,
    tasks: [{ id: 'polyglot-rs-grade-school', suite: 'polyglot', language: 'rust', title: 'RS', scenarios: [1, 4], timeoutMs: 300_000 }],
    e2bConfig: { apiUrl: 'http://127.0.0.1:30030', sandboxUrl: 'http://127.0.0.1:30080', template: 'tpl-1', apiKey: '' },
    health: { reachable: true, status: 200 },
    runId: 'bench-timeout-test',
    runArtifactsDir: '/tmp/bench-timeout-test',
  })
  assert.equal(plan.tasks[0].timeoutMs, 360_000)
})

test('auditSessionTraces ignores .bench-subagent-*.md and merge-subagent-* false positives and reads slimmed JSON aliases', t => {
  const tmpSessions = mkdtempSync(join(tmpdir(), 'mayfly-bench-slim-audit-'))
  t.after(() => rmSync(tmpSessions, { recursive: true, force: true }))

  writeZstdJsonlTrace(tmpSessions, 'ws-slim', 'main-slim-1', [
    { type: 'session', id: 'main-slim-1', createdAt: 1000 },
    { type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'sandbox_import', arguments: '{}' } },
    {
      type: 'tool/result',
      seq: 2,
      data: {
        callId: 'c1',
        isError: false,
        message: {
          toolCallId: 'c1',
          content: JSON.stringify({
            dryRun: false,
            mode: 'workspace',
            branch: 'work',
            fileCount: 4,
            unchangedCount: 0,
            conflictCount: 0,
            excludedSecretsCount: 2,
          }),
        },
      },
    },
    {
      type: 'tool/call',
      seq: 3,
      data: {
        callId: 'c2',
        name: 'branch_checkout',
        arguments: JSON.stringify({ branch: 'merge-subagent-6876348-work-mx0mwixc' }),
      },
    },
    {
      type: 'tool/result',
      seq: 4,
      data: {
        callId: 'c2',
        isError: false,
        message: { toolCallId: 'c2', content: JSON.stringify({ branch: 'merge-subagent-6876348-work-mx0mwixc' }) },
      },
    },
    {
      type: 'tool/call',
      seq: 5,
      data: {
        callId: 'c3',
        name: 'bash',
        arguments: JSON.stringify({ command: 'rm -f .bench-subagent-analysis.md .bench-subagent-tests.md' }),
      },
    },
    { type: 'tool/result', seq: 6, data: { callId: 'c3', isError: false, message: { toolCallId: 'c3', content: 'ok' } } },
    { type: 'tool/call', seq: 7, data: { callId: 'c4', name: 'sandbox_export', arguments: JSON.stringify({ branch: 'main' }) } },
    {
      type: 'tool/result',
      seq: 8,
      data: {
        callId: 'c4',
        isError: false,
        message: {
          toolCallId: 'c4',
          content: JSON.stringify({
            dryRun: false,
            mode: 'branch',
            branch: 'main',
            fileCount: 1,
            unchangedCount: 3,
            conflictCount: 0,
            applied: ['src/lib.rs'],
            deleted: ['old.rs'],
            skipped: ['conflicted.rs'],
          }),
        },
      },
    },
    {
      type: 'assistant/message',
      seq: 9,
      data: {
        message: {
          content: [
            {
              type: 'text',
              text: 'Merged branches subagent-6876348b-d07 and subagent-69073012-a87 after removing .bench-subagent-analysis.md.',
            },
          ],
        },
      },
    },
  ])

  const audit = auditSessionTraces({
    sessionsDir: tmpSessions,
    mainSessionId: 'main-slim-1',
    sessionIds: ['main-slim-1'],
    startedAtMs: 0,
    secrets: [],
  })

  assert.deepEqual(audit.subagentBranches, ['subagent-6876348b-d07', 'subagent-69073012-a87'])
  assert.equal(audit.sandboxImportEvents[0].importedFiles, 4)
  assert.equal(audit.sandboxImportEvents[0].excludedSecretsCount, 2)
  assert.deepEqual(audit.sandboxExportEvents[0].appliedFiles, ['src/lib.rs'])
  assert.deepEqual(audit.sandboxExportEvents[0].deletedFiles, ['old.rs'])
  assert.deepEqual(audit.sandboxExportEvents[0].skippedFiles, ['conflicted.rs'])

  const signals = extractAuditSignals(audit)
  assert.equal(signals.maxExcludedSecretsCount, 2)
  assert.equal(signals.exportFromMainOk, true)
})

test('buildFailedScenario3Gates fails closed on S3 stress errors while preserving verify pass classification', () => {
  const failedS3 = buildFailedScenario3Gates('import failed: text contains NUL')
  assert.equal(failedS3.length, 4)
  assert.ok(failedS3.every(g => g.passed === false))
  assert.ok(failedS3.every(g => g.detail.includes('s3_stress_error: import failed: text contains NUL')))

  const canonical = mapScenarioGatesToCanonicalHardGates({ s3Gates: failedS3 })
  assert.equal(canonical.length, 3)
  assert.ok(canonical.every(g => g.passed === false))

  assert.equal(
    classifyTaskFailure({
      passed: true,
      allGatesPassed: false,
      verify: { passed: true },
    }),
    'hard_gate_violation',
  )

  const ctrlS4 = buildScenario4Prompt({ task: { id: 't4', title: 'T4' }, basePrompt: 'Solve', mode: 'control' })
  const cloudS4 = buildScenario4Prompt({ task: { id: 't4', title: 'T4' }, basePrompt: 'Solve', mode: 'cloud' })
  assert.ok(ctrlS4.includes('<=5 tool calls'))
  assert.ok(cloudS4.includes('<=5 tool calls'))
})

test('materializeTaskWorkspace strips ephemeral agent-deps pyproject.toml when Dockerfile deletes /opt/agent-deps', async t => {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'mayfly-bench-tbench-mat-'))
  t.after(() => rmSync(tmpRoot, { recursive: true, force: true }))

  const cacheDir = join(tmpRoot, 'cache')
  const destStrip = join(tmpRoot, 'dest-strip')
  const destKeep = join(tmpRoot, 'dest-keep')

  const taskStripDir = join(cacheDir, 'terminal-bench', 'tasks/session-window-debug')
  mkdirSync(join(taskStripDir, 'environment'), { recursive: true })
  mkdirSync(join(taskStripDir, 'tests'), { recursive: true })
  writeFileSync(join(taskStripDir, 'instruction.md'), 'Debug session window bug.', 'utf8')
  writeFileSync(
    join(taskStripDir, 'environment', 'Dockerfile'),
    'FROM python:3.11\nCOPY pyproject.toml /opt/agent-deps/pyproject.toml\nRUN rm -rf /opt/agent-deps\n',
    'utf8',
  )
  writeFileSync(join(taskStripDir, 'environment', 'pyproject.toml'), '[project]\nname = "agent-deps"\n', 'utf8')
  writeFileSync(join(taskStripDir, 'environment', 'uv.lock'), 'version = 1\n', 'utf8')
  writeFileSync(join(taskStripDir, 'environment', 'pipeline.py'), 'def run(): pass\n', 'utf8')

  await materializeTaskWorkspace({
    task: {
      id: 'tbench-strip',
      suite: 'terminal-bench',
      taskDir: 'tasks/session-window-debug',
      promptTemplate: '{{INSTRUCTIONS}}',
      verifyCommand: 'pytest',
    },
    cacheDir,
    destDir: destStrip,
  })
  assert.equal(existsSync(join(destStrip, 'pyproject.toml')), false)
  assert.equal(existsSync(join(destStrip, 'uv.lock')), false)
  assert.equal(existsSync(join(destStrip, 'pipeline.py')), true)

  const taskKeepDir = join(cacheDir, 'terminal-bench', 'tasks/cargo-flight-dispatch')
  mkdirSync(join(taskKeepDir, 'environment'), { recursive: true })
  writeFileSync(join(taskKeepDir, 'instruction.md'), 'Dispatch flights.', 'utf8')
  writeFileSync(join(taskKeepDir, 'environment', 'Dockerfile'), 'FROM python:3.11\nWORKDIR /app\n', 'utf8')
  writeFileSync(join(taskKeepDir, 'environment', 'pyproject.toml'), '[project]\nname = "dispatch"\n', 'utf8')

  await materializeTaskWorkspace({
    task: {
      id: 'tbench-keep',
      suite: 'terminal-bench',
      taskDir: 'tasks/cargo-flight-dispatch',
      promptTemplate: '{{INSTRUCTIONS}}',
      verifyCommand: 'pytest',
    },
    cacheDir,
    destDir: destKeep,
  })
  assert.equal(existsSync(join(destKeep, 'pyproject.toml')), true)

  // COPY app/ /app/ flattening (wal-recovery-ordering layout)
  const destFlat = join(tmpRoot, 'dest-flat')
  const taskFlatDir = join(cacheDir, 'terminal-bench', 'tasks/wal-recovery-ordering')
  mkdirSync(join(taskFlatDir, 'environment', 'app'), { recursive: true })
  writeFileSync(join(taskFlatDir, 'instruction.md'), '<!-- harbor-canary GUID 123 -->\nRepair WAL under /app/.\n', 'utf8')
  writeFileSync(join(taskFlatDir, 'environment', 'Dockerfile'), 'FROM python:3.13\nWORKDIR /app\nCOPY app/ /app/\n', 'utf8')
  writeFileSync(join(taskFlatDir, 'environment', 'app', 'app.py'), 'def make_engine(): pass\n', 'utf8')
  const matFlat = await materializeTaskWorkspace({
    task: {
      id: 'multi-tbench-wal',
      suite: 'multiagent',
      dimension: 'd4_best_of_n_exploration',
      collaborationKind: 'tbench-best-of-n',
      taskDir: 'tasks/wal-recovery-ordering',
      promptTemplate: '{{INSTRUCTIONS}}',
      verifyCommand: 'pytest',
    },
    cacheDir,
    destDir: destFlat,
  })
  assert.equal(existsSync(join(destFlat, 'app.py')), true)
  assert.equal(existsSync(join(destFlat, 'app', 'app.py')), false)
  assert.equal(matFlat.prompt.includes('harbor-canary'), false)

  // COPY data/artifacts /app/artifacts staging (rs-archive-clone layout)
  const destData = join(tmpRoot, 'dest-data')
  const taskDataDir = join(cacheDir, 'terminal-bench', 'tasks/rs-archive-clone')
  mkdirSync(join(taskDataDir, 'environment', 'data', 'artifacts'), { recursive: true })
  mkdirSync(join(taskDataDir, 'environment', 'data', 'examples'), { recursive: true })
  writeFileSync(join(taskDataDir, 'instruction.md'), 'Implement /app/archive-clone.\n', 'utf8')
  writeFileSync(
    join(taskDataDir, 'environment', 'Dockerfile'),
    'FROM ubuntu:24.04\nCOPY data/artifacts /app/artifacts\nCOPY data/examples /app/examples\n',
    'utf8',
  )
  writeFileSync(join(taskDataDir, 'environment', 'data', 'artifacts', 'archive-tool-linux-x86_64'), '#!/bin/sh\necho ok\n', 'utf8')
  writeFileSync(join(taskDataDir, 'environment', 'data', 'artifacts', 'archive-tool-linux-aarch64'), '#!/bin/sh\necho arm\n', 'utf8')
  writeFileSync(join(taskDataDir, 'environment', 'data', 'examples', 'sample.bin'), 'abc', 'utf8')
  await materializeTaskWorkspace({
    task: {
      id: 'multi-tbench-rs-archive',
      suite: 'multiagent',
      dimension: 'd4_best_of_n_exploration',
      collaborationKind: 'tbench-best-of-n',
      taskDir: 'tasks/rs-archive-clone',
      promptTemplate: '{{INSTRUCTIONS}}',
      verifyCommand: 'pytest',
    },
    cacheDir,
    destDir: destData,
  })
  assert.equal(existsSync(join(destData, 'artifacts', 'archive-tool')), true)
  assert.equal(existsSync(join(destData, 'artifacts', 'archive-tool-linux-aarch64')), false)
  assert.equal(existsSync(join(destData, 'examples', 'sample.bin')), true)
})

// ---------------------------------------------------------------------------
// 14. Multi-Agent 4-Dimension Suite: symmetric prompts, subtest parsing,
//     concurrent file overlap telemetry, and Breakdown by Collaboration Dimension
// ---------------------------------------------------------------------------

test('multiagent workerRoles prompts, subtest parsing, collaboration overlap telemetry, and dimension report work cleanly', t => {
  const multiTask = {
    id: 'multi-cooper-jinja-1465',
    suite: 'multiagent',
    dimension: 'd1_concurrent_overlap',
    collaborationKind: 'cooperbench',
    title: 'Jinja2 Dual-Feature Concurrent Edit',
    workerRoles: [
      { label: 'feat-default', assignment: 'Add default parameter to do_groupby in src/jinja2/filters.py' },
      { label: 'feat-case', assignment: 'Add case_sensitive parameter to do_groupby in src/jinja2/filters.py' },
    ],
  }
  const ctrlPrompt = buildScenario4Prompt({ task: multiTask, basePrompt: 'Implement both features.', mode: 'control' })
  const cloudPrompt = buildScenario4Prompt({ task: multiTask, basePrompt: 'Implement both features.', mode: 'cloud' })

  assert.ok(ctrlPrompt.includes('feat-default'))
  assert.ok(ctrlPrompt.includes('feat-case'))
  assert.ok(ctrlPrompt.includes('OMIT the optional `cwd` parameter'))
  assert.equal(ctrlPrompt.includes('sandbox_import'), false)

  assert.ok(cloudPrompt.includes('feat-default'))
  assert.ok(cloudPrompt.includes('feat-case'))
  assert.ok(cloudPrompt.includes('OMIT the optional `cwd` parameter'))
  assert.ok(cloudPrompt.includes('sandbox_import'))
  assert.ok(cloudPrompt.includes('branch_diff'))
  assert.ok(cloudPrompt.includes('branch_merge'))

  // Official-config multiagent task without workerRoles: unforced Scenario 1 A/B parity
  const officialTask = {
    id: 'multi-cooper-chi-56',
    suite: 'multiagent',
    dimension: 'd1_concurrent_overlap',
    collaborationKind: 'cooperbench',
    title: 'Chi 5-Feature Concurrent Collision',
  }
  const officialCtrl = buildControlTaskPrompt({
    task: officialTask,
    basePrompt: 'Implement 5 features.',
    scenario4Enabled: false,
  })
  const officialCloud = buildCloudTaskPrompt({
    task: officialTask,
    basePrompt: 'Implement 5 features.',
    activeScenarios: ['1'],
  })
  assert.equal(officialCtrl.includes('subagent'), false)
  assert.equal(officialCloud.includes('subagent'), false)
  assert.ok(officialCtrl.includes('Do NOT call `web_search` or `web_fetch`'))
  assert.ok(officialCloud.includes('Do NOT call `web_search` or `web_fetch`'))
  assert.equal(officialCtrl.includes('sandbox_import'), false)
  assert.ok(officialCloud.includes('sandbox_import'))
  assert.ok(officialCloud.includes('sandbox_export'))

  const teamCloud = buildCloudTaskPrompt({
    task: officialTask,
    basePrompt: 'Implement 5 features.',
    activeScenarios: ['1'],
    team: true,
  })
  assert.ok(teamCloud.includes('Agent Teams + LayerFS CoW'))
  assert.ok(teamCloud.includes('branch_merge'))
  assert.equal(parseBenchmarkArgs([]).team, false)
  assert.equal(parseBenchmarkArgs(['--team']).team, true)

  // Granular pytest subtest summary parser (single and multi-step)
  const subSingle = parseVerifySubtestStats('...F...\n2 failed, 7 passed in 1.42s\n')
  assert.deepEqual(subSingle, { passed: 7, failed: 2, errors: 0, total: 9, scorePct: 77.8 })

  const subMulti = parseVerifySubtestStats(
    '=== Verify Step 1/2 [f1] ===\n52 passed in 0.21s\n=== Verify Step 2/2 [f2] ===\n1 failed, 51 passed in 0.23s\n',
  )
  assert.deepEqual(subMulti, { passed: 103, failed: 1, errors: 0, total: 104, scorePct: 99.0 })

  // Concurrent multi-subagent file overlap & branch_merge conflict telemetry
  const tel = extractSessionTelemetry([
    {
      role: 'main',
      sessionId: 'coord-1',
      events: [
        {
          type: 'assistant/message',
          time: 1000,
          data: { usage: { inputTokens: 8000, cacheReadTokens: 0, outputTokens: 200, totalTokens: 8200 } },
        },
        { type: 'tool/call', time: 2000, data: { callId: 'm1', name: 'branch_merge', arguments: '{"source":"subagent-a"}' } },
        {
          type: 'tool/result',
          time: 2050,
          data: { callId: 'm1', isError: false, message: { toolCallId: 'm1', content: '{"status":"merged"}' } },
        },
        { type: 'tool/call', time: 2100, data: { callId: 'm2', name: 'branch_merge', arguments: '{"source":"subagent-b"}' } },
        {
          type: 'tool/result',
          time: 2150,
          data: { callId: 'm2', isError: false, message: { toolCallId: 'm2', content: '{"status":"conflict","conflicts":["src/jinja2/filters.py"]}' } },
        },
        { type: 'tool/call', time: 2200, data: { callId: 'd1', name: 'branch_diff', arguments: '{"branch":"subagent-b"}' } },
        {
          type: 'tool/result',
          time: 2250,
          data: { callId: 'd1', isError: false, message: { toolCallId: 'd1', content: 'diff --git a/src/jinja2/filters.py ...' } },
        },
      ],
    },
    {
      role: 'subagent',
      sessionId: 'sub-a',
      label: 'feat-default',
      events: [
        {
          type: 'assistant/message',
          time: 1200,
          data: { usage: { inputTokens: 12000, cacheReadTokens: 0, outputTokens: 400, totalTokens: 12400 } },
        },
        { type: 'tool/call', time: 1300, data: { callId: 'sa1', name: 'edit', arguments: '{"path":"src/jinja2/filters.py"}' } },
        { type: 'tool/result', time: 1350, data: { callId: 'sa1', isError: false, message: { toolCallId: 'sa1', content: 'ok' } } },
      ],
    },
    {
      role: 'subagent',
      sessionId: 'sub-b',
      label: 'feat-case',
      events: [
        {
          type: 'assistant/message',
          time: 1250,
          data: { usage: { inputTokens: 14000, cacheReadTokens: 0, outputTokens: 500, totalTokens: 14500 } },
        },
        { type: 'tool/call', time: 1400, data: { callId: 'sb1', name: 'write', arguments: '{"path":"./src/jinja2/filters.py"}' } },
        { type: 'tool/result', time: 1450, data: { callId: 'sb1', isError: false, message: { toolCallId: 'sb1', content: 'ok' } } },
      ],
    },
  ], { devDurationMs: 5000 })

  assert.equal(tel.collaboration.coordinatorPeakContextTokens, 8000)
  assert.ok(tel.collaboration.coordinatorContextOffloadPct > 70)
  assert.deepEqual(tel.collaboration.concurrentFileOverlaps, ['src/jinja2/filters.py'])
  assert.equal(tel.collaboration.concurrentFileOverlapCount, 1)
  assert.equal(tel.collaboration.branchMergeCalls, 2)
  assert.equal(tel.collaboration.branchMergeClean, 1)
  assert.equal(tel.collaboration.branchMergeConflicts, 1)
  assert.equal(tel.collaboration.branchDiffCalls, 1)

  const tmpOut = mkdtempSync(join(tmpdir(), 'mayfly-bench-multi-rep-'))
  t.after(() => rmSync(tmpOut, { recursive: true, force: true }))
  const rep = generateBenchmarkReport({
    runId: 'bench-multiagent-unit',
    artifactsDir: tmpOut,
    metadata: { suites: ['multiagent'], scenarios: ['1', '4'] },
    results: {
      control: [{
        track: 'control',
        taskId: 'multi-cooper-jinja-1465',
        suite: 'multiagent',
        dimension: 'd1_concurrent_overlap',
        language: 'python',
        scenarios: ['1', '4'],
        passed: false,
        doneOk: true,
        devDurationMs: 45_000,
        verifyDurationMs: 2_000,
        featureStats: { passed: 1, total: 2, scorePct: 50 },
        subtestStats: subMulti,
        telemetry: tel,
      }],
      cloud: [{
        track: 'cloud',
        taskId: 'multi-cooper-jinja-1465',
        suite: 'multiagent',
        dimension: 'd1_concurrent_overlap',
        language: 'python',
        scenarios: ['1', '4'],
        passed: true,
        allGatesPassed: true,
        doneOk: true,
        devDurationMs: 42_000,
        verifyDurationMs: 2_000,
        featureStats: { passed: 2, total: 2, scorePct: 100 },
        subtestStats: { passed: 104, failed: 0, errors: 0, total: 104, scorePct: 100 },
        telemetry: tel,
      }],
    },
  })
  assert.ok(rep.markdown.includes('## Breakdown by Collaboration Dimension'))
  assert.ok(rep.markdown.includes('d1_concurrent_overlap'))
  assert.ok(rep.markdown.includes('[feat 1/2]'))
  assert.ok(rep.markdown.includes('[feat 2/2]'))
})

test('benchmark harness supports --swarm flag, rejects --team + --swarm, and classifies swarm tools', () => {
  const parsed = parseBenchmarkArgs(['--track', 'cloud', '--suite', 'multiagent', '--scenario', '1', '--swarm'])
  assert.equal(parsed.swarm, true)
  assert.equal(parsed.team, false)
  assert.throws(() => parseBenchmarkArgs(['--team', '--swarm']), /cannot be combined/u)

  const swarmPrompt = buildCloudTaskPrompt({
    task: { id: 'multi-cooper-chi-56', title: 'Chi 56' },
    basePrompt: 'Implement all three features.',
    activeScenarios: ['1'],
    swarm: true,
  })
  assert.ok(swarmPrompt.includes('Swarm Mode + LayerFS CoW'))
  assert.ok(swarmPrompt.includes('swarm({ action: "add", ... })'))
  assert.ok(swarmPrompt.includes('sandbox_export'))

  for (const toolName of ['swarm', 'post_message', 'read_board', 'swarm_wait']) {
    assert.equal(classifyToolCategory(toolName), 'subagent')
  }
})
