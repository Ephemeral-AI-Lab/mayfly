/**
 * Benchmark A/B report generator writing secret-redacted `results.json`,
 * executive multi-dimensional `report.md` (7-dimension A/B telemetry, suite &
 * language slices, per-task breakdown, per-tool comparison, subagent/infra
 * metrics, failure taxonomy, and Scenario 2~5 Hard Gate Audit), and `tasks.csv`.
 *
 * @module script/benchmark/report
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { collectSecrets, PROTECTED_SANDBOX_ID, redactObject, redactText } from './common.mjs'
import {
  classifyTaskFailure,
  classifyToolCategory,
  computeDistribution,
  computePassAtK,
  computePassPowerK,
  computePatchStats,
  formatTasksCsv,
  parseVerifySubtestStats,
} from './metrics.mjs'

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
    id: 'warm_workspace_multi_turn',
    scenario: 'S6',
    label: 'Warm-workspace multi-turn reuse (same `sandboxId`, 0ms cold boot, incremental dedup)',
    aliases: ['warmWorkspaceMultiTurn', 's6_warm_workspace_multi_turn'],
  },
  {
    id: 'protected_sandbox_intact',
    scenario: 'Safety',
    label: `Protected sandbox (\`${PROTECTED_SANDBOX_ID}\`) & pre-existing sandboxes intact`,
    aliases: ['protectedSandboxIntact', 'protected_sandbox_preserved'],
  },
]

// ---------------------------------------------------------------------------
// Normalization & 7-dimension aggregation helpers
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

function roundTo(value, decimals = 1) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

function avgOf(values, decimals = 1) {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v))
  if (clean.length === 0) return null
  return roundTo(clean.reduce((a, b) => a + b, 0) / clean.length, decimals)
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
    const repeat = Number.isInteger(entry.repeat) && entry.repeat > 0 ? entry.repeat : 1
    const taskId = String(entry.taskId ?? entry.id ?? entry.task?.id ?? 'unknown')
    const suite = String(entry.suite ?? entry.task?.suite ?? 'unknown')
    const dimension = entry.dimension ?? entry.task?.dimension ?? null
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
    const telemetry = entry.telemetry ?? entry.traceAudit?.telemetry ?? null
    const telToolCalls = typeof telemetry?.tools?.total === 'number' && Number.isFinite(telemetry.tools.total)
      ? telemetry.tools.total
      : null
    const entryToolCalls = Number(
      entry.toolCalls
      ?? entry.totalToolCalls
      ?? entry.traceAudit?.totalToolCalls
      ?? sumToolCounts(entry.traceAudit?.toolCounts ?? entry.toolCounts),
    ) || 0
    const toolCalls = telToolCalls !== null ? Math.max(telToolCalls, entryToolCalls) : entryToolCalls
    const telToolErrors = typeof telemetry?.tools?.errors === 'number' && Number.isFinite(telemetry.tools.errors)
      ? telemetry.tools.errors
      : null
    const entryToolErrors = Number(
      entry.toolErrorCount
      ?? entry.toolErrors
      ?? entry.traceAudit?.toolErrorCount
      ?? 0,
    ) || 0
    const toolErrorCount = telToolErrors !== null ? Math.max(telToolErrors, entryToolErrors) : entryToolErrors
    const peakDiskKb = entry.peakDiskKb !== undefined && entry.peakDiskKb !== null
      ? Number(entry.peakDiskKb)
      : entry.diskKb !== undefined && entry.diskKb !== null
        ? Number(entry.diskKb)
        : entry.peakDiskMb !== undefined && entry.peakDiskMb !== null
          ? Number(entry.peakDiskMb) * 1024
          : null
    const patchStats = entry.patchStats ?? computePatchStats(entry.gitDiff ?? '', entry.gitStatusShort ?? '')
    const subtestStats = entry.subtestStats
      ?? entry.verify?.subtestStats
      ?? parseVerifySubtestStats(entry.verify?.output ?? '')
    const featureStats = entry.featureStats ?? entry.verify?.featureStats ?? null
    const normalized = {
      ...entry,
      track,
      repeat,
      taskId,
      suite,
      dimension,
      language,
      title,
      scenarios,
      passed,
      subtestStats,
      featureStats,
      setupDurationMs,
      devDurationMs,
      verifyDurationMs,
      toolCalls,
      toolErrorCount,
      peakDiskKb: Number.isFinite(peakDiskKb) ? peakDiskKb : null,
      telemetry,
      patchStats,
    }
    normalized.failureCategory = entry.failureCategory !== undefined
      ? entry.failureCategory
      : classifyTaskFailure(normalized)
    return normalized
  })
}

function aggregateToolsByName(records) {
  const agg = {}
  for (const r of records) {
    const byName = r.telemetry?.tools?.byName
    if (byName && typeof byName === 'object') {
      for (const [name, stat] of Object.entries(byName)) {
        if (!agg[name]) {
          agg[name] = {
            category: stat.category ?? 'other',
            calls: 0,
            errors: 0,
            totalMs: 0,
            p50Samples: [],
            p95Samples: [],
            maxMs: 0,
          }
        }
        agg[name].calls += Number(stat.calls ?? 0) || 0
        agg[name].errors += Number(stat.errors ?? 0) || 0
        agg[name].totalMs += Number(stat.totalMs ?? 0) || 0
        if (typeof stat.p50Ms === 'number' && Number.isFinite(stat.p50Ms)) agg[name].p50Samples.push(stat.p50Ms)
        if (typeof stat.p95Ms === 'number' && Number.isFinite(stat.p95Ms)) agg[name].p95Samples.push(stat.p95Ms)
        if (typeof stat.maxMs === 'number' && stat.maxMs > agg[name].maxMs) agg[name].maxMs = stat.maxMs
      }
    } else if (r.toolCounts && typeof r.toolCounts === 'object') {
      for (const [name, count] of Object.entries(r.toolCounts)) {
        const n = Number(count) || 0
        if (n <= 0) continue
        if (!agg[name]) {
          agg[name] = {
            category: classifyToolCategory(name),
            calls: 0,
            errors: 0,
            totalMs: 0,
            p50Samples: [],
            p95Samples: [],
            maxMs: 0,
          }
        }
        agg[name].calls += n
      }
    }
  }
  const out = {}
  for (const [name, raw] of Object.entries(agg)) {
    if (raw.calls === 0 && raw.errors === 0) continue
    out[name] = {
      category: raw.category,
      calls: raw.calls,
      errors: raw.errors,
      successRatePct: raw.calls > 0 ? roundTo(((raw.calls - raw.errors) / raw.calls) * 100, 1) : 100,
      totalMs: Math.round(raw.totalMs),
      p50Ms: raw.p50Samples.length > 0 ? computeDistribution(raw.p50Samples).p50 : null,
      p95Ms: raw.p95Samples.length > 0 ? computeDistribution(raw.p95Samples).p95 : null,
      maxMs: raw.maxMs > 0 ? Math.round(raw.maxMs) : null,
    }
  }
  return out
}

function summarizeSlice(records) {
  const total = records.length
  const passed = records.filter(r => r.passed).length
  const totalTools = records.reduce((s, r) => s + r.toolCalls, 0)
  const totalTok = records.reduce((s, r) => s + (r.telemetry?.tokens?.total?.totalTokens ?? 0), 0)
  const subtestVals = records.map(r => r.subtestStats?.scorePct).filter(v => typeof v === 'number' && Number.isFinite(v))
  const featRecords = records.filter(r => r.featureStats && Number.isFinite(r.featureStats.total))
  const featuresPassed = featRecords.reduce((s, r) => s + (r.featureStats.passed ?? 0), 0)
  const featuresTotal = featRecords.reduce((s, r) => s + (r.featureStats.total ?? 0), 0)
  const speedups = records.map(r => r.telemetry?.subagents?.parallelSpeedup).filter(v => typeof v === 'number' && Number.isFinite(v))
  const coordPeaks = records
    .map(r => r.telemetry?.collaboration?.coordinatorPeakContextTokens)
    .filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0)
  const offloadVals = records
    .map(r => r.telemetry?.collaboration?.coordinatorContextOffloadPct)
    .filter(v => typeof v === 'number' && Number.isFinite(v))
  const totalOverlaps = records.reduce((s, r) => s + (r.telemetry?.collaboration?.concurrentFileOverlapCount ?? 0), 0)
  const mergeClean = records.reduce((s, r) => s + (r.telemetry?.collaboration?.branchMergeClean ?? 0), 0)
  const mergeConflicts = records.reduce((s, r) => s + (r.telemetry?.collaboration?.branchMergeConflicts ?? 0), 0)

  return {
    total,
    passed,
    passRatePct: total > 0 ? roundTo((passed / total) * 100, 1) : null,
    avgSubtestScorePct: avgOf(subtestVals, 1),
    featuresPassed: featuresTotal > 0 ? featuresPassed : null,
    featuresTotal: featuresTotal > 0 ? featuresTotal : null,
    avgDevMs: total > 0 ? Math.round(records.reduce((s, r) => s + r.devDurationMs, 0) / total) : null,
    avgParallelSpeedup: avgOf(speedups, 2),
    avgCoordinatorPeakContextTokens: coordPeaks.length > 0 ? Math.round(coordPeaks.reduce((a, b) => a + b, 0) / coordPeaks.length) : null,
    avgCoordinatorContextOffloadPct: avgOf(offloadVals, 1),
    totalConcurrentFileOverlaps: totalOverlaps,
    branchMergeClean: mergeClean,
    branchMergeConflicts: mergeConflicts,
    totalToolCalls: totalTools,
    totalTokens: totalTok,
  }
}

function summarizeTrack(records, trackSetupMsFallback = 0) {
  const total = records.length
  const passed = records.filter(r => r.passed).length
  const passRatePct = total > 0 ? roundTo((passed / total) * 100, 1) : null

  // 4-Stage Pass Funnel
  const turnCompleted = records.filter(r => r.doneOk === true && !r.headlessTimedOut && !r.error).length
  const patchProduced = records.filter(r => r.patchStats?.hasPatch === true || (r.patchStats?.filesChanged ?? 0) > 0).length
  const verifyPassed = records.filter(r => Boolean(r.verify?.passed ?? r.passed)).length
  const allGatesPassed = records.filter(r => r.passed && r.allGatesPassed !== false).length

  // Multi-repeat Pass@k / Pass^k
  const byTaskRepeats = new Map()
  for (const r of records) {
    const arr = byTaskRepeats.get(r.taskId) ?? []
    arr.push(r.passed)
    byTaskRepeats.set(r.taskId, arr)
  }
  const maxRepeats = [...byTaskRepeats.values()].reduce((m, arr) => Math.max(m, arr.length), 0)
  let passAtK = null
  let passPowerK = null
  if (maxRepeats > 1 && byTaskRepeats.size > 0) {
    const atK = []
    const powK = []
    for (const outcomes of byTaskRepeats.values()) {
      const n = outcomes.length
      const c = outcomes.filter(Boolean).length
      const pk = computePassAtK(n, c, n)
      const ppk = computePassPowerK(n, c, n)
      if (pk !== null) atK.push(pk * 100)
      if (ppk !== null) powK.push(ppk * 100)
    }
    passAtK = avgOf(atK, 1)
    passPowerK = avgOf(powK, 1)
  }

  const setupValues = records.map(r => r.setupDurationMs).filter(v => v > 0)
  const setupDurationMs = setupValues.length > 0
    ? Math.round(setupValues.reduce((a, b) => a + b, 0) / setupValues.length)
    : trackSetupMsFallback

  const devLatencyDist = computeDistribution(records.map(r => r.devDurationMs))
  const verifyLatencyDist = computeDistribution(records.map(r => r.verifyDurationMs))
  const avgDevMs = devLatencyDist.mean
  const avgVerifyMs = verifyLatencyDist.mean

  const totalToolCalls = records.reduce((acc, r) => acc + r.toolCalls, 0)
  const totalToolErrors = records.reduce((acc, r) => acc + r.toolErrorCount, 0)
  const toolErrorRatePct = totalToolCalls > 0 ? roundTo((totalToolErrors / totalToolCalls) * 100, 1) : 0
  const toolSuccessRatePct = totalToolCalls > 0 ? roundTo(((totalToolCalls - totalToolErrors) / totalToolCalls) * 100, 1) : 100

  const diskValues = records.map(r => r.peakDiskKb).filter(v => v !== null && Number.isFinite(v))
  const peakDiskKb = diskValues.length > 0 ? Math.max(...diskValues) : null

  // Token economy across all records with telemetry
  let inputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  let mainTokens = 0
  let subagentTokens = 0
  let peakContextTokens = 0
  let compactions = 0
  let costSum = 0
  let pricedTasks = 0
  let unpricedTasks = 0
  const pricingSources = new Set()

  let totalTurns = 0
  let totalLlmSteps = 0
  let totalLlmRetries = 0
  let totalReasoningSteps = 0
  let totalToolRetries = 0
  let toolRetryRecovered = 0
  let totalEditTestCycles = 0
  const toolsByCategory = { file_ops: 0, shell_exec: 0, cloud_orchestration: 0, subagent: 0, other: 0 }

  const llmInfVals = []
  const llmRetryVals = []
  const coldBootVals = []
  const toolWallVals = []
  const orchTimeVals = []
  const approvalVals = []
  const overheadVals = []
  const fanoutVals = []
  const speedupVals = []
  const dedupVals = []
  const pauseVals = []
  const destroyVals = []
  const prewarmVals = []
  const warmTurnVals = []
  let subagentSessions = 0
  let totalDevMs = 0
  let totalOrchTimeMs = 0

  let totalFilesChanged = 0
  let totalInsertions = 0
  let totalDeletions = 0
  let totalUntrackedArtifacts = 0

  const failureTaxonomy = {}
  const bySuiteRaw = new Map()
  const byLangRaw = new Map()
  const byDimRaw = new Map()
  const subtestVals = []
  const coordPeakVals = []
  const coordOffloadVals = []
  let totalConcurrentFileOverlaps = 0
  let totalBranchMergeClean = 0
  let totalBranchMergeConflicts = 0

  for (const r of records) {
    totalDevMs += r.devDurationMs
    if (r.failureCategory) {
      failureTaxonomy[r.failureCategory] = (failureTaxonomy[r.failureCategory] ?? 0) + 1
    }
    if (!bySuiteRaw.has(r.suite)) bySuiteRaw.set(r.suite, [])
    bySuiteRaw.get(r.suite).push(r)
    if (!byLangRaw.has(r.language)) byLangRaw.set(r.language, [])
    byLangRaw.get(r.language).push(r)
    if (r.dimension) {
      if (!byDimRaw.has(r.dimension)) byDimRaw.set(r.dimension, [])
      byDimRaw.get(r.dimension).push(r)
    }
    if (typeof r.subtestStats?.scorePct === 'number' && Number.isFinite(r.subtestStats.scorePct)) {
      subtestVals.push(r.subtestStats.scorePct)
    }

    if (r.patchStats) {
      totalFilesChanged += r.patchStats.filesChanged ?? 0
      totalInsertions += r.patchStats.insertions ?? 0
      totalDeletions += r.patchStats.deletions ?? 0
      totalUntrackedArtifacts += r.patchStats.untrackedArtifactCount ?? 0
    }

    if (r.infraMetrics) {
      if (typeof r.infraMetrics.importDedupRatioPct === 'number') dedupVals.push(r.infraMetrics.importDedupRatioPct)
      if (typeof r.infraMetrics.pauseDurationMs === 'number') pauseVals.push(r.infraMetrics.pauseDurationMs)
      if (typeof r.infraMetrics.destroyDurationMs === 'number') destroyVals.push(r.infraMetrics.destroyDurationMs)
      if (typeof r.infraMetrics.prewarmDurationMs === 'number') prewarmVals.push(r.infraMetrics.prewarmDurationMs)
      if (typeof r.infraMetrics.warmTurnDurationMs === 'number') warmTurnVals.push(r.infraMetrics.warmTurnDurationMs)
    }

    const tel = r.telemetry
    if (!tel) continue
    const tok = tel.tokens
    if (tok?.total) {
      inputTokens += tok.total.inputTokens ?? 0
      cacheReadTokens += tok.total.cacheReadTokens ?? 0
      cacheWriteTokens += tok.total.cacheWriteTokens ?? 0
      outputTokens += tok.total.outputTokens ?? 0
      totalTokens += tok.total.totalTokens ?? 0
      mainTokens += tok.main?.totalTokens ?? 0
      subagentTokens += tok.subagents?.totalTokens ?? 0
      if ((tok.peakContextTokens ?? 0) > peakContextTokens) peakContextTokens = tok.peakContextTokens
      compactions += tok.compactionCount ?? 0
      if (typeof tok.cost?.estimatedUsd === 'number') {
        costSum += tok.cost.estimatedUsd
        pricedTasks += 1
        if (tok.cost.pricingSource) pricingSources.add(tok.cost.pricingSource)
      } else if ((tok.total.totalTokens ?? 0) > 0) {
        unpricedTasks += 1
      }
    }
    if (tel.steps) {
      totalTurns += tel.steps.turns ?? 0
      totalLlmSteps += tel.steps.llmSteps ?? 0
      totalLlmRetries += tel.steps.llmRetries ?? 0
      totalReasoningSteps += tel.steps.reasoningSteps ?? 0
      if ((tel.steps.llmSteps ?? 0) > 0 && typeof tel.steps.avgToolFanout === 'number') {
        fanoutVals.push(tel.steps.avgToolFanout)
      }
    }
    if (tel.timing) {
      llmInfVals.push(tel.timing.llmInferenceMs ?? 0)
      llmRetryVals.push(tel.timing.llmRetryBackoffMs ?? 0)
      coldBootVals.push(tel.timing.sandboxColdBootMs ?? 0)
      toolWallVals.push(tel.timing.toolWallMs ?? 0)
      const orchMs = tel.timing.toolMsByCategory?.cloud_orchestration ?? 0
      orchTimeVals.push(orchMs)
      totalOrchTimeMs += orchMs
      approvalVals.push(tel.timing.approvalWaitMs ?? 0)
      overheadVals.push(tel.timing.frameworkOverheadMs ?? 0)
    }
    if (tel.tools) {
      totalToolRetries += tel.tools.retries ?? 0
      toolRetryRecovered += tel.tools.retryRecovered ?? 0
      totalEditTestCycles += tel.tools.editTestCycles ?? 0
      if (tel.tools.byCategory) {
        for (const key of Object.keys(toolsByCategory)) {
          toolsByCategory[key] += tel.tools.byCategory[key] ?? 0
        }
      }
    }
    if (tel.subagents) {
      subagentSessions += tel.subagents.count ?? 0
      if (typeof tel.subagents.parallelSpeedup === 'number') speedupVals.push(tel.subagents.parallelSpeedup)
    }
    if (tel.collaboration) {
      if ((tel.collaboration.coordinatorPeakContextTokens ?? 0) > 0) {
        coordPeakVals.push(tel.collaboration.coordinatorPeakContextTokens)
      }
      if (typeof tel.collaboration.coordinatorContextOffloadPct === 'number') {
        coordOffloadVals.push(tel.collaboration.coordinatorContextOffloadPct)
      }
      totalConcurrentFileOverlaps += tel.collaboration.concurrentFileOverlapCount ?? 0
      totalBranchMergeClean += tel.collaboration.branchMergeClean ?? 0
      totalBranchMergeConflicts += tel.collaboration.branchMergeConflicts ?? 0
    }
  }

  const promptDenom = inputTokens + cacheReadTokens + cacheWriteTokens
  const cacheHitRatePct = promptDenom > 0 ? roundTo((cacheReadTokens / promptDenom) * 100, 1) : null
  const tokensPerResolvedTask = passed > 0 && totalTokens > 0 ? Math.round(totalTokens / passed) : null
  const estimatedCostUsd = pricedTasks > 0 ? roundTo(costSum, 6) : null
  const costPerResolvedTaskUsd = estimatedCostUsd !== null && passed > 0 ? roundTo(estimatedCostUsd / passed, 6) : null
  const pricingSource = pricedTasks === 0
    ? 'unpriced'
    : unpricedTasks > 0
      ? 'partial'
      : pricingSources.has('custom')
        ? 'custom'
        : 'default'

  const orchestrationTaxCallsPct = totalToolCalls > 0
    ? roundTo((toolsByCategory.cloud_orchestration / totalToolCalls) * 100, 1)
    : 0
  const orchestrationTaxTimePct = totalDevMs > 0
    ? roundTo((totalOrchTimeMs / totalDevMs) * 100, 1)
    : 0

  const bySuite = {}
  for (const [k, list] of bySuiteRaw.entries()) bySuite[k] = summarizeSlice(list)
  const byLanguage = {}
  for (const [k, list] of byLangRaw.entries()) byLanguage[k] = summarizeSlice(list)
  const byDimension = {}
  for (const [k, list] of byDimRaw.entries()) byDimension[k] = summarizeSlice(list)

  return {
    total,
    passed,
    passRatePct,
    funnel: {
      turnCompleted,
      turnCompletedRatePct: total > 0 ? roundTo((turnCompleted / total) * 100, 1) : null,
      patchProduced,
      patchProducedRatePct: total > 0 ? roundTo((patchProduced / total) * 100, 1) : null,
      verifyPassed,
      verifyPassRatePct: total > 0 ? roundTo((verifyPassed / total) * 100, 1) : null,
      allGatesPassed,
      allGatesPassRatePct: total > 0 ? roundTo((allGatesPassed / total) * 100, 1) : null,
      repeats: maxRepeats || 1,
      passAtK,
      passPowerK,
    },
    setupDurationMs,
    avgDevMs,
    avgVerifyMs,
    devLatencyDist,
    verifyLatencyDist,
    latencyBreakdownAvgMs: {
      llmInferenceMs: avgOf(llmInfVals, 0),
      llmRetryBackoffMs: avgOf(llmRetryVals, 0),
      sandboxColdBootMs: avgOf(coldBootVals, 0),
      toolWallMs: avgOf(toolWallVals, 0),
      orchestrationToolMs: avgOf(orchTimeVals, 0),
      approvalWaitMs: avgOf(approvalVals, 0),
      frameworkOverheadMs: avgOf(overheadVals, 0),
    },
    totalToolCalls,
    totalToolErrors,
    toolErrorRatePct,
    toolSuccessRatePct,
    totalToolRetries,
    toolRetryRecovered,
    toolRetryRecoveryRatePct: totalToolRetries > 0 ? roundTo((toolRetryRecovered / totalToolRetries) * 100, 1) : null,
    totalEditTestCycles,
    orchestrationTaxCallsPct,
    orchestrationTaxTimePct,
    toolsByCategory,
    toolsByName: aggregateToolsByName(records),
    tokens: {
      inputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      outputTokens,
      totalTokens,
      mainTokens,
      subagentTokens,
      cacheHitRatePct,
      peakContextTokens,
      compactions,
      tokensPerResolvedTask,
      estimatedCostUsd,
      costPerResolvedTaskUsd,
      pricingSource,
    },
    steps: {
      totalTurns,
      totalLlmSteps,
      avgLlmSteps: total > 0 ? roundTo(totalLlmSteps / total, 1) : null,
      totalLlmRetries,
      reasoningStepRatioPct: totalLlmSteps > 0 ? roundTo((totalReasoningSteps / totalLlmSteps) * 100, 1) : null,
      avgToolFanout: avgOf(fanoutVals, 2),
    },
    patchHygiene: {
      avgFilesChanged: total > 0 ? roundTo(totalFilesChanged / total, 1) : null,
      totalInsertions,
      totalDeletions,
      totalUntrackedArtifacts,
    },
    subagents: {
      sessions: subagentSessions,
      avgParallelSpeedup: avgOf(speedupVals, 2),
    },
    collaboration: {
      avgSubtestScorePct: avgOf(subtestVals, 1),
      avgCoordinatorPeakContextTokens: coordPeakVals.length > 0
        ? Math.round(coordPeakVals.reduce((a, b) => a + b, 0) / coordPeakVals.length)
        : null,
      avgCoordinatorContextOffloadPct: avgOf(coordOffloadVals, 1),
      totalConcurrentFileOverlaps,
      branchMergeClean: totalBranchMergeClean,
      branchMergeConflicts: totalBranchMergeConflicts,
    },
    infra: {
      avgImportDedupRatioPct: avgOf(dedupVals, 1),
      avgPauseDurationMs: avgOf(pauseVals, 0),
      avgDestroyDurationMs: avgOf(destroyVals, 0),
      avgPrewarmDurationMs: avgOf(prewarmVals, 0),
      avgWarmTurnDurationMs: avgOf(warmTurnVals, 0),
    },
    peakDiskKb,
    failureTaxonomy,
    bySuite,
    byLanguage,
    byDimension,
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

function fmtMs(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return 'n/a'
  if (ms >= 10_000) return `${(ms / 1000).toFixed(1)}s`
  return `${String(Math.round(ms))}ms`
}

function fmtPct(pct) {
  if (pct === null || pct === undefined || !Number.isFinite(pct)) return 'n/a'
  return `${pct.toFixed(1)}%`
}

function fmtTokens(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'n/a'
  if (n === 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`
  return String(Math.round(n))
}

function fmtUsd(usd) {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) return 'n/a'
  if (usd < 0.01) return `$${usd.toFixed(4)}`
  return `$${usd.toFixed(3)}`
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

function fmtFunnel(trackSummary) {
  if (trackSummary.total === 0) return 'n/a'
  const f = trackSummary.funnel
  return `Turn ${String(f.turnCompleted)}/${String(trackSummary.total)} → Patch ${String(f.patchProduced)}/${String(trackSummary.total)} → Verify ${String(f.verifyPassed)}/${String(trackSummary.total)} → All-Gates ${String(f.allGatesPassed)}/${String(trackSummary.total)}`
}

function fmtLatencyDist(dist) {
  if (!dist || dist.count === 0) return 'n/a'
  return `mean ${fmtSec(dist.mean)} (p50 ${fmtSec(dist.p50)}, p95 ${fmtSec(dist.p95)})`
}

function fmtLatencyBreakdown(b) {
  if (!b || (b.llmInferenceMs === null && b.toolWallMs === null)) return 'n/a'
  const parts = [
    `LLM ${fmtSec(b.llmInferenceMs)}`,
    `Tool ${fmtSec(b.toolWallMs)}`,
  ]
  if ((b.sandboxColdBootMs ?? 0) > 0) parts.push(`ColdBoot ${fmtSec(b.sandboxColdBootMs)}`)
  if ((b.llmRetryBackoffMs ?? 0) > 0) parts.push(`Retry ${fmtSec(b.llmRetryBackoffMs)}`)
  if ((b.approvalWaitMs ?? 0) > 0) parts.push(`Appr ${fmtMs(b.approvalWaitMs)}`)
  parts.push(`Ovhd ${fmtSec(b.frameworkOverheadMs)}`)
  return parts.join(' / ')
}

function fmtTokenSummary(t) {
  if (!t || t.totalTokens === 0) return '0'
  return `${fmtTokens(t.totalTokens)} (in ${fmtTokens(t.inputTokens)} / cache ${fmtTokens(t.cacheReadTokens)} / out ${fmtTokens(t.outputTokens)}, hit ${fmtPct(t.cacheHitRatePct)})`
}

function escapeCell(value) {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function buildMarkdownReport({ runId, generatedAt, metadata, summary, records, hardGateAudit }) {
  const trackA = summary.tracks.control
  const trackB = summary.tracks.cloud
  const repeats = Number(metadata?.repeats ?? 1) || 1

  const lines = [
    `# Mayfly Real-Benchmark A/B Evaluation Report (\`${runId}\`)`,
    '',
    `- **Generated At**: ${generatedAt}`,
    `- **Profile**: \`${String(metadata?.profile ?? 'mayfly-e2b')}\``,
    `- **Template**: \`${String(metadata?.template ?? 'tpl-83f3c19764da489ab82014ad')}\``,
    `- **Suites**: ${escapeCell(Array.isArray(metadata?.suites) ? metadata.suites.join(', ') : String(metadata?.suite ?? 'all'))}`,
    `- **Scenarios**: ${escapeCell(Array.isArray(metadata?.scenarios) ? metadata.scenarios.join(', ') : String(metadata?.scenario ?? 'all'))}`,
    `- **Tracks**: ${escapeCell(String(metadata?.track ?? 'both'))}${repeats > 1 ? ` (repeats=${String(repeats)})` : ''}`,
    '',
    '## Executive A/B Summary',
    '',
    '| Metric | Track A — Control (In-Sandbox E2B) | Track B — Experimental (`mayfly-cloud` + LayerFS 2.0) |',
    '| --- | --- | --- |',
    `| **Pass@1 / Resolved %** | ${fmtPassRate(trackA)} | ${fmtPassRate(trackB)} |`,
    ...((trackA.collaboration.avgSubtestScorePct !== null || trackB.collaboration.avgSubtestScorePct !== null) ? [
      `| **Granular Subtest Score % (Avg)** | ${fmtPct(trackA.collaboration.avgSubtestScorePct)} | ${fmtPct(trackB.collaboration.avgSubtestScorePct)} |`,
    ] : []),
    ...(repeats > 1 ? [
      `| **Multi-Repeat Pass@k / Pass^k** | ${fmtPct(trackA.funnel.passAtK)} / ${fmtPct(trackA.funnel.passPowerK)} | ${fmtPct(trackB.funnel.passAtK)} / ${fmtPct(trackB.funnel.passPowerK)} |`,
    ] : []),
    `| **4-Stage Pass Funnel** | ${fmtFunnel(trackA)} | ${fmtFunnel(trackB)} |`,
    `| **Setup Time** | ${fmtSec(trackA.setupDurationMs)} | ${fmtSec(trackB.setupDurationMs)} |`,
    `| **Agent Dev Time (Mean / P50 / P95)** | ${fmtLatencyDist(trackA.devLatencyDist)} | ${fmtLatencyDist(trackB.devLatencyDist)} |`,
    ...((trackA.infra.avgWarmTurnDurationMs !== null || trackB.infra.avgWarmTurnDurationMs !== null) ? [
      `| **S6 Warm Follow-Up Turn (Avg)** | ${fmtSec(trackA.infra.avgWarmTurnDurationMs)} | ${fmtSec(trackB.infra.avgWarmTurnDurationMs)} |`,
    ] : []),
    `| **Verify Time (Mean / P50 / P95)** | ${fmtLatencyDist(trackA.verifyLatencyDist)} | ${fmtLatencyDist(trackB.verifyLatencyDist)} |`,
    `| **Avg Latency Breakdown** | ${fmtLatencyBreakdown(trackA.latencyBreakdownAvgMs)} | ${fmtLatencyBreakdown(trackB.latencyBreakdownAvgMs)} |`,
    `| **LLM Steps / Retries / Fan-out** | ${String(trackA.steps.totalLlmSteps)} steps (${String(trackA.steps.totalLlmRetries)} retries, ${trackA.steps.avgToolFanout ?? 'n/a'} tools/step) | ${String(trackB.steps.totalLlmSteps)} steps (${String(trackB.steps.totalLlmRetries)} retries, ${trackB.steps.avgToolFanout ?? 'n/a'} tools/step) |`,
    `| **Total Tool Calls & Success Rate** | ${String(trackA.totalToolCalls)} (${fmtPct(trackA.toolSuccessRatePct)} ok, ${String(trackA.totalToolErrors)} err) | ${String(trackB.totalToolCalls)} (${fmtPct(trackB.toolSuccessRatePct)} ok, ${String(trackB.totalToolErrors)} err) |`,
    `| **Cloud Orchestration Tax (Calls / Time)** | ${fmtPct(trackA.orchestrationTaxCallsPct)} / ${fmtPct(trackA.orchestrationTaxTimePct)} | ${fmtPct(trackB.orchestrationTaxCallsPct)} / ${fmtPct(trackB.orchestrationTaxTimePct)} |`,
    `| **Token Consumption & Cache Hit%** | ${fmtTokenSummary(trackA.tokens)} | ${fmtTokenSummary(trackB.tokens)} |`,
    `| **Peak Context / Tokens per Resolved** | ${fmtTokens(trackA.tokens.peakContextTokens)} / ${fmtTokens(trackA.tokens.tokensPerResolvedTask)} | ${fmtTokens(trackB.tokens.peakContextTokens)} / ${fmtTokens(trackB.tokens.tokensPerResolvedTask)} |`,
    `| **Estimated USD Cost (Total / per Pass)** | ${fmtUsd(trackA.tokens.estimatedCostUsd)} / ${fmtUsd(trackA.tokens.costPerResolvedTaskUsd)} (${trackA.tokens.pricingSource}) | ${fmtUsd(trackB.tokens.estimatedCostUsd)} / ${fmtUsd(trackB.tokens.costPerResolvedTaskUsd)} (${trackB.tokens.pricingSource}) |`,
    `| **Patch Hygiene (Avg Files / Churn / Leftovers)** | ${trackA.patchHygiene.avgFilesChanged ?? 'n/a'} files (+${String(trackA.patchHygiene.totalInsertions)}/-${String(trackA.patchHygiene.totalDeletions)}, ${String(trackA.patchHygiene.totalUntrackedArtifacts)} leftovers) | ${trackB.patchHygiene.avgFilesChanged ?? 'n/a'} files (+${String(trackB.patchHygiene.totalInsertions)}/-${String(trackB.patchHygiene.totalDeletions)}, ${String(trackB.patchHygiene.totalUntrackedArtifacts)} leftovers) |`,
    `| **Subagents (Sessions / Parallel Speedup)** | ${String(trackA.subagents.sessions)} (${trackA.subagents.avgParallelSpeedup !== null ? `${String(trackA.subagents.avgParallelSpeedup)}x` : 'n/a'}) | ${String(trackB.subagents.sessions)} (${trackB.subagents.avgParallelSpeedup !== null ? `${String(trackB.subagents.avgParallelSpeedup)}x` : 'n/a'}) |`,
    ...((trackA.subagents.sessions > 0 || trackB.subagents.sessions > 0) ? [
      `| **Coordinator Peak Context / Offload %** | ${fmtTokens(trackA.collaboration.avgCoordinatorPeakContextTokens)} (${fmtPct(trackA.collaboration.avgCoordinatorContextOffloadPct)} subagent tok) | ${fmtTokens(trackB.collaboration.avgCoordinatorPeakContextTokens)} (${fmtPct(trackB.collaboration.avgCoordinatorContextOffloadPct)} subagent tok) |`,
      `| **Concurrent Multi-Subagent File Overlaps** | ${String(trackA.collaboration.totalConcurrentFileOverlaps)} overlapping files (shared dir) | ${String(trackB.collaboration.totalConcurrentFileOverlaps)} overlapping files (${String(trackB.collaboration.branchMergeClean)} clean merges / ${String(trackB.collaboration.branchMergeConflicts)} diff-resolved) |`,
    ] : []),
    `| **Peak Disk** | ${fmtDisk(trackA.peakDiskKb)} | ${fmtDisk(trackB.peakDiskKb)} |`,
    '',
  ]

  // Breakdown by Collaboration Dimension (when multiagent tasks are present)
  const dimensionOrder = [
    'd1_concurrent_overlap',
    'd2_module_decomposition',
    'd3_release_evolution',
    'd4_best_of_n_exploration',
  ]
  const presentDims = [
    ...dimensionOrder.filter(d => trackA.byDimension?.[d] || trackB.byDimension?.[d]),
    ...[...new Set(records.map(r => r.dimension).filter(d => d && !dimensionOrder.includes(d)))].sort(),
  ]
  if (presentDims.length > 0) {
    lines.push(
      '## Breakdown by Collaboration Dimension',
      '',
      '| Dimension | Track A (Pass@1 / Subtest% / Avg Dev / Speedup / Coord Ctx / Overlaps) | Track B (Pass@1 / Subtest% / Avg Dev / Speedup / Coord Ctx / Overlaps) |',
      '| --- | --- | --- |',
    )
    const fmtDimSlice = sl => {
      if (!sl || sl.total === 0) return '-'
      const featPart = sl.featuresTotal ? ` [feat ${String(sl.featuresPassed)}/${String(sl.featuresTotal)}]` : ''
      const subPart = sl.avgSubtestScorePct !== null ? `sub ${fmtPct(sl.avgSubtestScorePct)}` : 'sub n/a'
      const spPart = sl.avgParallelSpeedup !== null ? `${String(sl.avgParallelSpeedup)}x` : 'n/a'
      return `${String(sl.passed)}/${String(sl.total)} (${fmtPct(sl.passRatePct)})${featPart} · ${subPart} · ${fmtSec(sl.avgDevMs)} · ${spPart} · ctx ${fmtTokens(sl.avgCoordinatorPeakContextTokens)} · ${String(sl.totalConcurrentFileOverlaps)} ovlp`
    }
    for (const dim of presentDims) {
      lines.push(`| \`${escapeCell(dim)}\` | ${fmtDimSlice(trackA.byDimension?.[dim])} | ${fmtDimSlice(trackB.byDimension?.[dim])} |`)
    }
    lines.push('')
  }

  // Breakdown by Suite & Language
  const allLangs = [...new Set(records.map(r => r.language))].sort()
  if (allLangs.length > 0) {
    lines.push(
      '## Breakdown by Language',
      '',
      '| Language | Track A Pass% (Avg Dev / Tools / Tokens) | Track B Pass% (Avg Dev / Tools / Tokens) |',
      '| --- | --- | --- |',
    )
    const fmtSlice = sl => (sl && sl.total > 0
      ? `${String(sl.passed)}/${String(sl.total)} (${fmtPct(sl.passRatePct)}) — ${fmtSec(sl.avgDevMs)} / ${String(sl.totalToolCalls)} tools / ${fmtTokens(sl.totalTokens)}`
      : '-')
    for (const lang of allLangs) {
      lines.push(`| \`${escapeCell(lang)}\` | ${fmtSlice(trackA.byLanguage[lang])} | ${fmtSlice(trackB.byLanguage[lang])} |`)
    }
    lines.push('')
  }

  lines.push('## Per-Task Detailed Breakdown', '')

  const suites = ['polyglot', 'swebench', 'terminal-bench', 'multiagent']
  const extraSuites = [...new Set(records.map(r => r.suite).filter(s => !suites.includes(s)))]
  const orderedSuites = [...suites, ...extraSuites]

  for (const suite of orderedSuites) {
    const suiteRecords = records.filter(r => r.suite === suite)
    if (suiteRecords.length === 0) continue

    const byKey = new Map()
    for (const r of suiteRecords) {
      const rowKey = repeats > 1 ? `${r.taskId}#r${String(r.repeat)}` : r.taskId
      if (!byKey.has(rowKey)) {
        byKey.set(rowKey, {
          label: repeats > 1 ? `${r.taskId} (r${String(r.repeat)})` : r.taskId,
          language: r.language,
          scenarios: r.scenarios,
          control: null,
          cloud: null,
        })
      }
      const row = byKey.get(rowKey)
      row.scenarios = [...new Set([...row.scenarios, ...r.scenarios])].sort((a, b) => a - b)
      if (r.track === 'control') row.control = r
      else if (r.track === 'cloud') row.cloud = r
    }

    lines.push(
      `### Suite: \`${suite}\``,
      '',
      '| Task ID | Lang | Scen | Track A (Res / Dev+Ver / Tools / Tokens) | Track B (Res / Dev+Ver / Tools / Tokens) | Patch B (+/−) | Failure (A / B) |',
      '| --- | --- | --- | --- | --- | --- | --- |',
    )

    const fmtTaskCell = rec => {
      if (!rec) return '-'
      const res = rec.passed ? '**PASS**' : 'FAIL'
      const featBadge = rec.featureStats
        ? ` [feat ${String(rec.featureStats.passed)}/${String(rec.featureStats.total)}]`
        : ''
      const subBadge = rec.subtestStats
        ? ` [sub ${String(rec.subtestStats.passed)}/${String(rec.subtestStats.total)} ${fmtPct(rec.subtestStats.scorePct)}]`
        : ''
      const tok = rec.telemetry?.tokens?.total?.totalTokens ?? 0
      const hit = rec.telemetry?.tokens?.cacheHitRatePct
      const steps = rec.telemetry?.steps?.llmSteps ?? 0
      const tokStr = tok > 0 ? `${fmtTokens(tok)}${hit !== null && hit !== undefined ? ` (${fmtPct(hit)})` : ''}` : '0'
      const errStr = rec.toolErrorCount > 0 ? `/${String(rec.toolErrorCount)}e` : ''
      return `${res}${featBadge}${subBadge} · ${fmtSec(rec.devDurationMs)}+${fmtSec(rec.verifyDurationMs)} · ${String(steps)}st/${String(rec.toolCalls)}t${errStr} · ${tokStr}`
    }

    for (const row of byKey.values()) {
      const bPatch = row.cloud?.patchStats
        ? `${String(row.cloud.patchStats.filesChanged)}f (+${String(row.cloud.patchStats.insertions)}/-${String(row.cloud.patchStats.deletions)})`
        : '-'
      const failCol = `${row.control?.failureCategory ?? (row.control ? 'ok' : '-')} / ${row.cloud?.failureCategory ?? (row.cloud ? 'ok' : '-')}`
      lines.push(
        `| \`${escapeCell(row.label)}\` | ${escapeCell(row.language)} | ${escapeCell(row.scenarios.join(','))} | ${fmtTaskCell(row.control)} | ${fmtTaskCell(row.cloud)} | ${bPatch} | ${escapeCell(failCol)} |`,
      )
    }
    lines.push('')
  }

  if (records.length === 0) {
    lines.push('_No task executions recorded in this run._', '')
  }

  // Per-Tool Profile Comparison
  const allToolNames = [...new Set([
    ...Object.keys(trackA.toolsByName ?? {}),
    ...Object.keys(trackB.toolsByName ?? {}),
  ])].sort((a, b) => {
    const totB = (trackA.toolsByName?.[b]?.calls ?? 0) + (trackB.toolsByName?.[b]?.calls ?? 0)
    const totA = (trackA.toolsByName?.[a]?.calls ?? 0) + (trackB.toolsByName?.[a]?.calls ?? 0)
    return totB - totA || a.localeCompare(b)
  })
  if (allToolNames.length > 0) {
    lines.push(
      '## Per-Tool Profile Comparison',
      '',
      '| Tool | Category | Track A Calls / Ok% / P50 / P95 | Track B Calls / Ok% / P50 / P95 |',
      '| --- | --- | --- | --- |',
    )
    const fmtToolStat = s => (s
      ? `${String(s.calls)} (${fmtPct(s.successRatePct)}, p50 ${fmtMs(s.p50Ms)}, p95 ${fmtMs(s.p95Ms)})`
      : '-')
    for (const tool of allToolNames) {
      const aStat = trackA.toolsByName?.[tool] ?? null
      const bStat = trackB.toolsByName?.[tool] ?? null
      const cat = bStat?.category ?? aStat?.category ?? 'other'
      lines.push(`| \`${escapeCell(tool)}\` | ${escapeCell(cat)} | ${fmtToolStat(aStat)} | ${fmtToolStat(bStat)} |`)
    }
    lines.push('')
  }

  // Failure Taxonomy Summary
  const allFailCats = [...new Set([
    ...Object.keys(trackA.failureTaxonomy ?? {}),
    ...Object.keys(trackB.failureTaxonomy ?? {}),
  ])].sort()
  if (allFailCats.length > 0) {
    lines.push(
      '## Failure Taxonomy',
      '',
      '| Failure Category | Track A Count | Track B Count |',
      '| --- | --- | --- |',
    )
    for (const cat of allFailCats) {
      lines.push(`| \`${escapeCell(cat)}\` | ${String(trackA.failureTaxonomy?.[cat] ?? 0)} | ${String(trackB.failureTaxonomy?.[cat] ?? 0)} |`)
    }
    lines.push('')
  }

  // Cloud Sandbox / LayerFS 2.0 Infra Telemetry (when Track B ran)
  if (trackB.total > 0) {
    lines.push(
      '## Cloud Sandbox & LayerFS 2.0 Infra Telemetry',
      '',
      `- **Workspace Prewarm Cold-Boot (avg)**: ${fmtSec(trackB.infra.avgPrewarmDurationMs)}`,
      `- **S6 Warm Follow-Up Turn Latency (avg)**: Track A=${fmtSec(trackA.infra.avgWarmTurnDurationMs)}, Track B=${fmtSec(trackB.infra.avgWarmTurnDurationMs)}`,
      `- **S2 Re-Import Hash Dedup Ratio (avg)**: ${fmtPct(trackB.infra.avgImportDedupRatioPct)}`,
      `- **S5 Pause Latency (avg)**: ${fmtSec(trackB.infra.avgPauseDurationMs)}`,
      `- **S5 Destroy Latency (avg)**: ${fmtSec(trackB.infra.avgDestroyDurationMs)}`,
      `- **Main vs Subagent Tokens (Track B)**: main=${fmtTokens(trackB.tokens.mainTokens)}, subagents=${fmtTokens(trackB.tokens.subagentTokens)}`,
      '',
    )
  }

  lines.push(
    '## Scenario 2~6 Hard Gate Audit',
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
 * Generate secret-redacted `results.json`, `report.md`, and `tasks.csv` inside `artifactsDir`.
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

  const csv = redactText(formatTasksCsv(payload.results, { runId }), secrets)

  const outDir = resolve(artifactsDir)
  mkdirSync(outDir, { recursive: true })
  const jsonPath = resolve(outDir, 'results.json')
  const markdownPath = resolve(outDir, 'report.md')
  const csvPath = resolve(outDir, 'tasks.csv')

  writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  writeFileSync(markdownPath, markdown, 'utf8')
  writeFileSync(csvPath, csv, 'utf8')

  return {
    runId,
    jsonPath,
    markdownPath,
    reportPath: markdownPath,
    csvPath,
    summary: payload.summary,
    hardGateAudit: payload.hardGateAudit,
    results: payload,
    markdown,
    csv,
  }
}
