/** Parallel real split Host/TUI end-to-end scenario orchestration. @module script/scenarios/split-suite */

import { mkdirSync, writeFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { join } from 'node:path'
import { SPLIT_CASES } from './split-cases.mjs'
import { SPLIT_EXTENDED_CASES } from './split-extended.mjs'
import { SPLIT_NATIVE_CASES } from './split-native-cases.mjs'
import { SPLIT_INPUT_CASES } from './split-input-cases.mjs'
import { prepareSplitProfile } from './split-profile.mjs'
import { runSplitScenario, SPLIT_SMOKE_STEPS } from './split-runner.mjs'

export const SPLIT_SCENARIOS = Object.freeze({ smoke: { steps: SPLIT_SMOKE_STEPS }, ...SPLIT_CASES, ...SPLIT_EXTENDED_CASES, ...SPLIT_NATIVE_CASES, ...SPLIT_INPUT_CASES })

/** Behavioral E2E suite excluding the 99-checkpoint theme catalog (reserved for theme checks and releases). */
export const SPLIT_CORE_SCENARIOS = Object.freeze(Object.keys(SPLIT_SCENARIOS).filter(name => name !== 'theme-catalog'))

/** Default worker count for parallel split Host/TUI scenarios. */
export function defaultSplitConcurrency(count) {
  const configured = Number(process.env.MAYFLY_SPLIT_CONCURRENCY)
  if (Number.isInteger(configured) && configured >= 1) return Math.min(count, configured)
  return Math.max(1, Math.min(count, Math.min(4, availableParallelism())))
}

/** Run real split Host/TUI scenarios with one shared profile preparation and per-scenario isolated workspaces. */
export async function runSplitSuite({
  root, dshBin, artifacts, cols = 80, rows = 24, scenarios = ['smoke'],
  resultsFile, concurrency = defaultSplitConcurrency(scenarios.length),
  log = console.log, prepareProfile = prepareSplitProfile, runScenario = runSplitScenario,
}) {
  mkdirSync(artifacts, { recursive: true })
  for (const scenario of scenarios) {
    if (!Object.hasOwn(SPLIT_SCENARIOS, scenario)) throw new Error(`Unknown split scenario: ${scenario}`)
  }
  const workerCount = Math.max(1, Math.min(scenarios.length, concurrency))
  const preparedProfile = scenarios.length > 0 && runScenario === runSplitScenario
    ? prepareProfile({ root, dshBin, artifacts })
    : undefined
  const results = new Array(scenarios.length)
  let nextIndex = 0
  const runOne = async index => {
    const scenario = scenarios[index]
    const descriptor = SPLIT_SCENARIOS[scenario]
    const caseArtifacts = scenarios.length === 1 ? artifacts : join(artifacts, scenario)
    const workspace = descriptor.workspace ?? join(caseArtifacts, 'workspace')
    log(`Running real split E2E scenario: ${scenario}`)
    try {
      const result = await runScenario({ root, dshBin, artifacts: caseArtifacts, cols, rows, ...descriptor, workspace, scenario, preparedProfile })
      results[index] = result
      log(`${scenario}: ${result.status}; ${result.checkpoints.length} checkpoints (${(result.durationMs / 1000).toFixed(1)}s)`)
    } catch (error) {
      const result = { scenario, status: 'failed', checkpoints: [], durationMs: 0, failures: [error instanceof Error ? error.stack ?? error.message : String(error)] }
      results[index] = result
      log(`${scenario}: failed`)
    }
  }
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (nextIndex < scenarios.length) {
      const current = nextIndex
      nextIndex += 1
      await runOne(current)
    }
  }))
  const failures = results.flatMap(result => result.failures)
  const report = { results, failures, passed: results.length > 0 && results.every(result => result.status === 'passed') }
  const target = resultsFile ?? join(artifacts, 'suite.json')
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`)
  return report
}
