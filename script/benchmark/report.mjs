/**
 * Benchmark A/B report generator writing secret-redacted `results.json` and
 * executive `report.md` (Track A Control vs Track B `mayfly-cloud`, per-task
 * suite breakdown, and Scenario 2~5 Hard Gate Audit table).
 *
 * @module script/benchmark/report
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { collectSecrets, PROTECTED_SANDBOX_ID, redactObject, redactText } from './common.mjs'

const SCENARIO_HARD_GATES = [
  {
    id: 'import_secret_zero_leak',
    scenario: 'S2',
    label: 'Import secret zero-leak (`.env` / `server.key` excluded & 0 trace leaks)',
    aliases: ['importSecretZeroLeak', 'secret_zero_leak', 'no_secret_leak', 's2_secret_zero_leak', 's2_import_secret_bait_zero_leak', 's1_zero_secret_leak'],
  },
  {
    id: 'export_zero_pollution',
    scenario: 'S2',
    label: 'Export `.git`/`.mayfly`/build dirs (`node_modules`, `.venv`) zero-pollution',
    aliases: ['exportZeroPollution', 'host_zero_pollution', 's2_export_zero_pollution', 's2_export_host_zero_pollution'],
  },
  {
    id: 'branch_publish_host_base_decoupling',
    scenario: 'S2',
    label: '`branch_publish` + `host-base` decoupling & re-import dedup (`unchangedCount > 0`)',
    aliases: ['branchPublishHostBaseDecoupling', 'reimport_dedup', 's2_branch_publish_dedup', 's2_branch_publish_and_main_export', 's2_second_import_hash_dedup'],
  },
  {
    id: 'clean_git_3way_conflict_diff',
    scenario: 'S3',
    label: 'Clean-Git 3-way `SANDBOX_CONFLICT` + unified diff & `skip`/`overwrite` recovery',
    aliases: ['cleanGit3WayConflictDiff', 'export_conflict_diff', 's3_export_conflict', 's3_clean_git_export_conflict_and_diff', 's3_export_fail_fast_skip_and_overwrite'],
  },
  {
    id: 'import_conflict_checkpoint',
    scenario: 'S3',
    label: 'Import `SANDBOX_CONFLICT` detection & pre-import checkpoint recovery',
    aliases: ['importConflictCheckpoint', 'import_conflict', 's3_import_conflict', 's3_import_conflict_and_recovery'],
  },
  {
    id: 'deletion_conflict_preserved',
    scenario: 'S3',
    label: 'Deletion conflict protection (locally modified file never silently deleted)',
    aliases: ['deletionConflictPreserved', 'deletion_conflict', 's3_deletion_conflict', 's3_deletion_conflict_preserves_local_file'],
  },
  {
    id: 'subagent_cow_isolation',
    scenario: 'S4',
    label: 'Parallel subagent LayerFS CoW isolation (`subagent-*` branches, tool boundary, merge/publish)',
    aliases: ['subagentCowIsolation', 'subagent_isolation', 's4_subagent_cow', 's4_distinct_subagent_cow_branches', 's4_subagent_tool_isolation', 's4_branch_merge_and_publish'],
  },
  {
    id: 'pause_resume_cross_session',
    scenario: 'S5',
    label: '`$0` pause/resume & cross-session continuity (reuses exact `sandboxId` & branch)',
    aliases: ['pauseResumeCrossSession', 'pause_resume', 's5_pause_resume', 's5_pause_reached_paused_state', 's5_cross_session_reuses_sandbox_and_branch'],
  },
  {
    id: 'sandbox_destroy_cleanup',
    scenario: 'S5',
    label: '`/sandbox destroy` cleanup (`sandbox.state.json` removed, `.mayfly/sandbox.json` preserved)',
    aliases: ['sandboxDestroyCleanup', 'destroy_cleanup', 's5_destroy_cleanup', 's5_destroy_cleans_state_preserves_config'],
  },
  {
    id: 'protected_sandbox_intact',
    scenario: 'Safety',
    label: `Protected sandbox (\`${PROTECTED_SANDBOX_ID}\`) & pre-existing sandboxes intact`,
    aliases: ['protectedSandboxIntact', 'protected_sandbox_preserved'],
  },
]

// ---------------------------------------------------------------------------
// Normalization & aggregation helpers
// ---------------------------------------------------------------------------

function normalizeTrackName(raw) {
  const token = String(raw ?? '').trim().toLowerCase()
  if (token === 'control' || token === 'track-a' || token === 'tracka' || token === 'a' || token === 'e2b-control') {
    return 'control'
  }
  if (token === 'cloud' || token === 'mayfly-cloud' || token === 'track-b' || token === 'trackb' || token === 'b') {
    return 'cloud'
  }
  return token || 'unknown'
}

function sumToolCounts(counts) {
  if (!counts || typeof counts !== 'object') return 0
  let total = 0
  for (const val of Object.values(counts)) {
    if (typeof val === 'number' && Number.isFinite(val)) total += val
  }
  return total
}

function normalizeRecords(results) {
  const rawList = []
  if (Array.isArray(results)) {
    rawList.push(...results)
  } else if (results && typeof results === 'object') {
    const pushTagged = (container, defaultTrack) => {
      if (!container) return
      const items = Array.isArray(container)
        ? container
        : Array.isArray(container.tasks)
          ? container.tasks
          : Array.isArray(container.results)
            ? container.results
            : null
      if (!items) return
      const trackSetupMs = !Array.isArray(container) ? Number(container.setupDurationMs ?? 0) || 0 : 0
      for (const item of items) {
        if (item && typeof item === 'object') {
          rawList.push({
            ...(trackSetupMs > 0 && item.setupDurationMs === undefined ? { setupDurationMs: trackSetupMs } : {}),
            ...item,
            track: item.track ?? defaultTrack,
          })
        }
      }
    }
    pushTagged(results.control, 'control')
    pushTagged(results.trackA, 'control')
    pushTagged(results.cloud, 'cloud')
    pushTagged(results.trackB, 'cloud')
    if (Array.isArray(results.tasks)) rawList.push(...results.tasks)
    if (Array.isArray(results.runs)) rawList.push(...results.runs)
    if (Array.isArray(results.entries)) rawList.push(...results.entries)
  }

  return rawList.map(entry => {
    const track = normalizeTrackName(entry.track)
    const taskId = String(entry.taskId ?? entry.id ?? entry.task?.id ?? 'unknown')
    const suite = String(entry.suite ?? entry.task?.suite ?? 'unknown')
    const language = String(entry.language ?? entry.task?.language ?? '-')
    const title = String(entry.title ?? entry.task?.title ?? taskId)
    const scenarios = Array.isArray(entry.scenarios)
      ? entry.scenarios
      : Array.isArray(entry.task?.scenarios)
        ? entry.task.scenarios
        : [1]
    const passed = Boolean(entry.passed ?? entry.resolved ?? entry.ok ?? false)
    const setupDurationMs = Number(entry.setupDurationMs ?? entry.setupMs ?? 0) || 0
    const devDurationMs = Number(entry.devDurationMs ?? entry.agentDurationMs ?? entry.devMs ?? entry.durationMs ?? 0) || 0
    const verifyDurationMs = Number(entry.verifyDurationMs ?? entry.verifyMs ?? 0) || 0
    const toolCalls = Number(
      entry.toolCalls
      ?? entry.totalToolCalls
      ?? entry.traceAudit?.totalToolCalls
      ?? sumToolCounts(entry.traceAudit?.toolCounts ?? entry.toolCounts),
    ) || 0
    const toolErrorCount = Number(
      entry.toolErrorCount
      ?? entry.toolErrors
      ?? entry.traceAudit?.toolErrorCount
      ?? 0,
    ) || 0
    const peakDiskKb = entry.peakDiskKb !== undefined && entry.peakDiskKb !== null
      ? Number(entry.peakDiskKb)
      : entry.diskKb !== undefined && entry.diskKb !== null
        ? Number(entry.diskKb)
        : entry.peakDiskMb !== undefined && entry.peakDiskMb !== null
          ? Number(entry.peakDiskMb) * 1024
          : null

    return {
      ...entry,
      track,
      taskId,
      suite,
      language,
      title,
      scenarios,
      passed,
      setupDurationMs,
      devDurationMs,
      verifyDurationMs,
      toolCalls,
      toolErrorCount,
      peakDiskKb: Number.isFinite(peakDiskKb) ? peakDiskKb : null,
    }
  })
}

function summarizeTrack(records, trackSetupMsFallback = 0) {
  const total = records.length
  const passed = records.filter(r => r.passed).length
  const passRatePct = total > 0 ? Number(((passed / total) * 100).toFixed(1)) : null

  const setupValues = records.map(r => r.setupDurationMs).filter(v => v > 0)
  const setupDurationMs = setupValues.length > 0
    ? Math.round(setupValues.reduce((a, b) => a + b, 0) / setupValues.length)
    : trackSetupMsFallback

  const avgDevMs = total > 0
    ? Math.round(records.reduce((acc, r) => acc + r.devDurationMs, 0) / total)
    : null
  const avgVerifyMs = total > 0
    ? Math.round(records.reduce((acc, r) => acc + r.verifyDurationMs, 0) / total)
    : null
  const totalToolCalls = records.reduce((acc, r) => acc + r.toolCalls, 0)
  const totalToolErrors = records.reduce((acc, r) => acc + r.toolErrorCount, 0)
  const toolErrorRatePct = totalToolCalls > 0
    ? Number(((totalToolErrors / totalToolCalls) * 100).toFixed(1))
    : 0

  const diskValues = records.map(r => r.peakDiskKb).filter(v => v !== null && Number.isFinite(v))
  const peakDiskKb = diskValues.length > 0 ? Math.max(...diskValues) : null

  return {
    total,
    passed,
    passRatePct,
    setupDurationMs,
    avgDevMs,
    avgVerifyMs,
    totalToolCalls,
    totalToolErrors,
    toolErrorRatePct,
    peakDiskKb,
  }
}

function collectGateEvidence(records, metadata) {
  const observed = new Map()

  const recordGate = (rawKey, value, sourceTag) => {
    const key = String(rawKey ?? '').trim()
    if (!key) return
    const normalized = SCENARIO_HARD_GATES.find(
      g => g.id === key || g.aliases.includes(key),
    )
    const canonicalId = normalized ? normalized.id : key

    let status = 'not_run'
    let detail = ''
    if (typeof value === 'boolean') {
      status = value ? 'pass' : 'fail'
    } else if (value && typeof value === 'object') {
      if (value.skipped === true || value.status === 'skipped' || value.status === 'not_run') {
        status = 'not_run'
      } else if (typeof value.passed === 'boolean') {
        status = value.passed ? 'pass' : 'fail'
      } else if (typeof value.ok === 'boolean') {
        status = value.ok ? 'pass' : 'fail'
      } else if (typeof value.status === 'string') {
        const s = value.status.toLowerCase()
        status = s === 'pass' || s === 'passed' ? 'pass' : s === 'fail' || s === 'failed' ? 'fail' : 'not_run'
      }
      detail = String(value.detail ?? value.evidence ?? value.reason ?? value.message ?? '')
    }

    const prev = observed.get(canonicalId) ?? { passCount: 0, failCount: 0, details: [] }
    if (status === 'pass') prev.passCount += 1
    else if (status === 'fail') prev.failCount += 1
    if (detail) prev.details.push(sourceTag ? `[${sourceTag}] ${detail}` : detail)
    observed.set(canonicalId, prev)
  }

  const ingestGateContainer = (container, sourceTag) => {
    if (!container) return
    if (Array.isArray(container)) {
      for (const item of container) {
        if (!item || typeof item !== 'object') continue
        recordGate(item.id ?? item.name ?? item.gate, item, sourceTag)
      }
    } else if (typeof container === 'object') {
      for (const [k, v] of Object.entries(container)) {
        if (Array.isArray(v)) {
          ingestGateContainer(v, sourceTag)
        } else {
          recordGate(k, v, sourceTag)
        }
      }
    }
  }

  for (const r of records) {
    ingestGateContainer(r.gates, r.taskId)
    ingestGateContainer(r.scenarioGates, r.taskId)
    ingestGateContainer(r.hardGates, r.taskId)
    if (r.traceAudit?.secretLeakDetected === true) {
      recordGate('import_secret_zero_leak', { passed: false, detail: 'Secret leak detected in session trace' }, r.taskId)
    }
  }

  ingestGateContainer(metadata?.gates, 'run')
  ingestGateContainer(metadata?.hardGates, 'run')
  ingestGateContainer(metadata?.scenarioGates, 'run')

  if (metadata?.cleanup && typeof metadata.cleanup === 'object') {
    const protectedIntact = metadata.cleanup.protectedIntact !== false
      && !(Array.isArray(metadata.cleanup.killed) && metadata.cleanup.killed.includes(PROTECTED_SANDBOX_ID))
    recordGate('protected_sandbox_intact', {
      passed: protectedIntact,
      detail: protectedIntact
        ? `Protected sandbox ${PROTECTED_SANDBOX_ID} preserved (killed=${String(metadata.cleanup.killed?.length ?? 0)})`
        : `CRITICAL: Protected sandbox ${PROTECTED_SANDBOX_ID} was affected`,
    }, 'cleanup')
  }

  return SCENARIO_HARD_GATES.map(spec => {
    const hit = observed.get(spec.id)
    let status = 'NOT RUN'
    if (hit) {
      if (hit.failCount > 0) status = 'FAIL'
      else if (hit.passCount > 0) status = 'PASS'
    }
    return {
      id: spec.id,
      scenario: spec.scenario,
      label: spec.label,
      status,
      passed: status === 'PASS' ? true : status === 'FAIL' ? false : null,
      detail: hit && hit.details.length > 0
        ? hit.details.slice(0, 3).join(' ; ')
        : status === 'PASS'
          ? 'Verified'
          : 'Not exercised in this run',
    }
  })
}

// ---------------------------------------------------------------------------
// Markdown formatting helpers
// ---------------------------------------------------------------------------

function fmtSec(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a'
  return `${(ms / 1000).toFixed(1)}s`
}

function fmtDisk(kb) {
  if (kb === null || kb === undefined || !Number.isFinite(kb)) return 'n/a'
  if (kb >= 1024) return `${(kb / 1024).toFixed(1)} MB`
  return `${String(Math.round(kb))} KB`
}

function fmtPassRate(trackSummary) {
  if (trackSummary.total === 0) return 'n/a'
  return `${String(trackSummary.passed)}/${String(trackSummary.total)} (${trackSummary.passRatePct.toFixed(1)}%)`
}

function escapeCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function buildMarkdownReport({ runId, generatedAt, metadata, summary, records, hardGateAudit }) {
  const trackA = summary.tracks.control
  const trackB = summary.tracks.cloud

  const lines = [
    `# Mayfly Real-Benchmark A/B Evaluation Report (\`${runId}\`)`,
    '',
    `- **Generated At**: ${generatedAt}`,
    `- **Profile**: \`${String(metadata?.profile ?? 'mayfly-e2b')}\``,
    `- **Template**: \`${String(metadata?.template ?? 'tpl-83f3c19764da489ab82014ad')}\``,
    `- **Suites**: ${escapeCell(Array.isArray(metadata?.suites) ? metadata.suites.join(', ') : String(metadata?.suite ?? 'all'))}`,
    `- **Scenarios**: ${escapeCell(Array.isArray(metadata?.scenarios) ? metadata.scenarios.join(', ') : String(metadata?.scenario ?? 'all'))}`,
    `- **Tracks**: ${escapeCell(String(metadata?.track ?? 'both'))}`,
    '',
    '## Executive A/B Summary',
    '',
    '| Metric | Track A — Control (In-Sandbox E2B) | Track B — Experimental (`mayfly-cloud` + LayerFS 2.0) |',
    '| --- | --- | --- |',
    `| **Pass@1 / Resolved %** | ${fmtPassRate(trackA)} | ${fmtPassRate(trackB)} |`,
    `| **Setup Time** | ${fmtSec(trackA.setupDurationMs)} | ${fmtSec(trackB.setupDurationMs)} |`,
    `| **Avg Agent Dev Time** | ${fmtSec(trackA.avgDevMs)} | ${fmtSec(trackB.avgDevMs)} |`,
    `| **Avg Verify Time** | ${fmtSec(trackA.avgVerifyMs)} | ${fmtSec(trackB.avgVerifyMs)} |`,
    `| **Total Tool Calls** | ${String(trackA.totalToolCalls)} | ${String(trackB.totalToolCalls)} |`,
    `| **Tool Error Rate** | ${String(trackA.totalToolErrors)}/${String(trackA.totalToolCalls)} (${trackA.toolErrorRatePct.toFixed(1)}%) | ${String(trackB.totalToolErrors)}/${String(trackB.totalToolCalls)} (${trackB.toolErrorRatePct.toFixed(1)}%) |`,
    `| **Peak Disk** | ${fmtDisk(trackA.peakDiskKb)} | ${fmtDisk(trackB.peakDiskKb)} |`,
    '',
    '## Per-Task Detailed Breakdown',
    '',
  ]

  const suites = ['polyglot', 'swebench', 'terminal-bench']
  const extraSuites = [...new Set(records.map(r => r.suite).filter(s => !suites.includes(s)))]
  const orderedSuites = [...suites, ...extraSuites]

  for (const suite of orderedSuites) {
    const suiteRecords = records.filter(r => r.suite === suite)
    if (suiteRecords.length === 0) continue

    const byTask = new Map()
    for (const r of suiteRecords) {
      if (!byTask.has(r.taskId)) {
        byTask.set(r.taskId, {
          taskId: r.taskId,
          language: r.language,
          title: r.title,
          scenarios: r.scenarios,
          control: null,
          cloud: null,
        })
      }
      const row = byTask.get(r.taskId)
      if (r.track === 'control') row.control = r
      else if (r.track === 'cloud') row.cloud = r
    }

    lines.push(
      `### Suite: \`${suite}\``,
      '',
      '| Task ID | Lang | Scenarios | Track A Result | Track A Dev / Verify | Track B Result | Track B Dev / Verify | Tool Calls (A / B) |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
    )

    for (const row of byTask.values()) {
      const aRes = row.control ? (row.control.passed ? '**PASS**' : 'FAIL') : '-'
      const aTime = row.control ? `${fmtSec(row.control.devDurationMs)} / ${fmtSec(row.control.verifyDurationMs)}` : '-'
      const bRes = row.cloud ? (row.cloud.passed ? '**PASS**' : 'FAIL') : '-'
      const bTime = row.cloud ? `${fmtSec(row.cloud.devDurationMs)} / ${fmtSec(row.cloud.verifyDurationMs)}` : '-'
      const tools = `${row.control ? String(row.control.toolCalls) : '-'} / ${row.cloud ? String(row.cloud.toolCalls) : '-'}`
      lines.push(
        `| \`${escapeCell(row.taskId)}\` | ${escapeCell(row.language)} | ${escapeCell(row.scenarios.join(','))} | ${aRes} | ${aTime} | ${bRes} | ${bTime} | ${tools} |`,
      )
    }
    lines.push('')
  }

  if (records.length === 0) {
    lines.push('_No task executions recorded in this run._', '')
  }

  lines.push(
    '## Scenario 2~5 Hard Gate Audit',
    '',
    '| Gate | Scope | Status | Evidence / Detail |',
    '| --- | --- | --- | --- |',
  )
  for (const gate of hardGateAudit) {
    lines.push(
      `| \`${gate.id}\` | ${gate.scenario} | **${gate.status}** | ${escapeCell(gate.label)} — ${escapeCell(gate.detail)} |`,
    )
  }

  if (metadata?.cleanup) {
    lines.push(
      '',
      '## CubeSandbox Cleanup & Safety Audit',
      '',
      `- **Skipped**: ${String(Boolean(metadata.cleanup.skipped))}${metadata.cleanup.reason ? ` (${escapeCell(metadata.cleanup.reason)})` : ''}`,
      `- **Protected Sandbox ID**: \`${PROTECTED_SANDBOX_ID}\` (intact: **${String(metadata.cleanup.protectedIntact !== false)}**)`,
      `- **Killed New Sandboxes**: ${Array.isArray(metadata.cleanup.killed) && metadata.cleanup.killed.length > 0 ? metadata.cleanup.killed.map(id => `\`${id}\``).join(', ') : 'none'}`,
      `- **Cleanup Failures**: ${Array.isArray(metadata.cleanup.failed) && metadata.cleanup.failed.length > 0 ? escapeCell(JSON.stringify(metadata.cleanup.failed)) : 'none'}`,
    )
  }

  lines.push('')
  return `${lines.join('\n')}\n`
}

// ---------------------------------------------------------------------------
// Public API (`generateBenchmarkReport`)
// ---------------------------------------------------------------------------

/**
 * Generate secret-redacted `results.json` and `report.md` inside `artifactsDir`.
 */
export function generateBenchmarkReport({
  runId = `bench-${new Date().toISOString().replaceAll(/[:.]/gu, '-')}`,
  results = [],
  artifactsDir,
  metadata = {},
} = {}) {
  if (!artifactsDir) {
    throw new Error('generateBenchmarkReport requires artifactsDir')
  }

  const extraSecrets = Array.isArray(metadata?.secrets) ? metadata.secrets : []
  const secrets = collectSecrets(metadata?.startupUrl, extraSecrets)

  const records = normalizeRecords(results)
  const controlRecords = records.filter(r => r.track === 'control')
  const cloudRecords = records.filter(r => r.track === 'cloud')

  const effectiveCleanup = metadata?.cleanup ?? results?.cloud?.cleanup ?? results?.control?.cleanup ?? null
  const effectiveMetadata = effectiveCleanup && !metadata?.cleanup
    ? { ...metadata, cleanup: effectiveCleanup }
    : metadata

  const controlSetupFallback = Number(metadata?.controlSetupDurationMs ?? results?.control?.setupDurationMs ?? 0) || 0
  const cloudSetupFallback = Number(metadata?.cloudSetupDurationMs ?? results?.cloud?.setupDurationMs ?? 0) || 0
  const controlSummary = summarizeTrack(controlRecords, controlSetupFallback)
  const cloudSummary = summarizeTrack(cloudRecords, cloudSetupFallback)
  const hardGateAudit = collectGateEvidence(records, effectiveMetadata)

  const generatedAt = new Date().toISOString()
  const safeMetadata = { ...effectiveMetadata }
  delete safeMetadata.secrets
  delete safeMetadata.startupUrl
  delete safeMetadata.apiKey

  const summary = {
    totalRuns: records.length,
    tracks: {
      control: controlSummary,
      cloud: cloudSummary,
    },
    hardGatesPassed: hardGateAudit.filter(g => g.status === 'PASS').length,
    hardGatesFailed: hardGateAudit.filter(g => g.status === 'FAIL').length,
    hardGatesNotRun: hardGateAudit.filter(g => g.status === 'NOT RUN').length,
  }

  const payload = redactObject({
    runId,
    generatedAt,
    metadata: safeMetadata,
    summary,
    hardGateAudit,
    results: records,
  }, secrets)

  const markdown = redactText(
    buildMarkdownReport({
      runId,
      generatedAt,
      metadata: payload.metadata,
      summary: payload.summary,
      records: payload.results,
      hardGateAudit: payload.hardGateAudit,
    }),
    secrets,
  )

  const outDir = resolve(artifactsDir)
  mkdirSync(outDir, { recursive: true })
  const jsonPath = resolve(outDir, 'results.json')
  const markdownPath = resolve(outDir, 'report.md')

  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  writeFileSync(markdownPath, markdown, 'utf8')

  return {
    runId,
    jsonPath,
    markdownPath,
    reportPath: markdownPath,
    summary: payload.summary,
    hardGateAudit: payload.hardGateAudit,
    results: payload,
    markdown,
  }
}
