#!/usr/bin/env node
/** CLI for real split Host/TUI behavioral end-to-end scenarios. @module script/split-e2e */

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defaultSplitConcurrency, runSplitSuite, SPLIT_CORE_SCENARIOS, SPLIT_SCENARIOS } from './scenarios/split-suite.mjs'

let root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
let cols = 80
let rows = 24
let artifacts
let resultsFile
let concurrency
let scenario = 'smoke'

for (let at = 0; at < args.length; at += 1) {
  const arg = args[at]
  if (arg === '--') continue
  if (['--root', '--artifacts', '--results', '--cols', '--rows', '--scenario', '--concurrency'].includes(arg)) {
    const value = args[++at]
    if (value === undefined || value.startsWith('--')) throw new Error(`${arg} requires a value`)
    if (arg === '--root') root = resolve(value)
    else if (arg === '--artifacts') artifacts = resolve(value)
    else if (arg === '--results') resultsFile = resolve(value)
    else if (arg === '--scenario') scenario = value
    else if (arg === '--cols') cols = Number(value)
    else if (arg === '--rows') rows = Number(value)
    else concurrency = Number(value)
  } else {
    throw new Error(`Unknown argument: ${arg}`)
  }
}

if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 20 || rows < 10) {
  throw new Error('Terminal dimensions must be integers with at least 20 columns and 10 rows')
}
if (concurrency !== undefined && (!Number.isInteger(concurrency) || concurrency < 1)) {
  throw new Error('--concurrency requires a positive integer')
}

const scenarios = scenario === 'all'
  ? Object.keys(SPLIT_SCENARIOS)
  : scenario === 'core'
    ? [...SPLIT_CORE_SCENARIOS]
    : scenario.split(',').filter(Boolean)

for (const name of scenarios) {
  if (!Object.hasOwn(SPLIT_SCENARIOS, name)) {
    throw new Error(`--scenario requires core, all, or ${Object.keys(SPLIT_SCENARIOS).join(', ')}`)
  }
}

artifacts ??= resolve(root, '.artifacts/split-e2e', scenario.replaceAll(',', '-'))
const report = await runSplitSuite({
  root,
  dshBin: process.env.MAYFLY_DSH_BIN ?? process.env.DSH_BIN ?? createRequire(resolve(root, 'packages/cli/package.json')).resolve('@deepseek-ai/dsh/lib/bin.js'),
  artifacts,
  resultsFile,
  cols,
  rows,
  scenarios,
  concurrency: concurrency ?? defaultSplitConcurrency(scenarios.length),
})
console.log(`Report: ${resultsFile ?? resolve(artifacts, 'suite.json')}`)
for (const failure of report.failures) console.error(failure)
process.exitCode = report.passed ? 0 : 1
