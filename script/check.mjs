#!/usr/bin/env node
/**
 * Verify a change at a tier and report it:
 *
 *   pnpm run check [-- --tier round|pr|full] [--base <ref>] [--files-json <json>] [--plan] [--why] [--verbose] [--no-coverage]
 *
 * The change set is `<base>...HEAD` plus staged, unstaged, and untracked files (default base `origin/main`, else
 * `main`). `round` is the fast inner loop (no PTY), `pr` (the default) adds claimed static checks, enforced changed-file
 * coverage, and fast Host/TUI smoke, and `full` runs the full suite plus parallel core E2E scenarios. Consecutive steps
 * in the same phase execute in parallel. Each step logs to `.artifacts/verify/steps/`; `.artifacts/verify/report.json`
 * and `summary.md` record the verdict, timings, failures, and rerun commands. @module script/check
 */

import { execFileSync, spawn } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collectChangedFiles, defaultBase } from './change-files.mjs'
import { changedLines, uncoveredChangedLines } from './verify/coverage-diff.mjs'
import { vitestFailures, writeReport } from './verify/report.mjs'
import { classifyChanges, promoteToFull, repositoryGraph } from './verify/select.mjs'
import { OUTPUT, SPLIT_RESULTS, TIERS, VITEST_RESULTS, stepsFor } from './verify/steps.mjs'

/**
 * Parse the command line.
 * @param {string[]} argv - arguments after the script name.
 * @returns {{ options: { tier: string, base?: string, files?: string[], plan: boolean, why: boolean, verbose: boolean, noCoverage: boolean } } | { error: string }}
 */
export function parseCheckArgs(argv) {
  const options = { tier: 'pr', plan: false, why: false, verbose: false, noCoverage: false }
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--') continue
    if (value === '--tier') options.tier = argv[++index]
    else if (value === '--base') options.base = argv[++index]
    else if (value === '--files-json') options.files = JSON.parse(argv[++index] ?? '[]')
    else if (value === '--plan') options.plan = true
    else if (value === '--why') options.why = true
    else if (value === '--verbose') options.verbose = true
    else if (value === '--no-coverage') options.noCoverage = true
    else return { error: `unknown argument ${value}` }
  }
  if (!TIERS.includes(options.tier)) return { error: `--tier needs one of ${TIERS.join(', ')}` }
  return { options }
}

/** Group consecutive steps sharing a `phase` into parallel waves while preserving order. */
export function groupStepWaves(steps) {
  const waves = []
  for (const [index, step] of steps.entries()) {
    const previous = waves.at(-1)
    if (previous !== undefined && step.phase !== undefined && previous.phase === step.phase) {
      previous.items.push({ index, step })
    } else {
      waves.push({ phase: step.phase, items: [{ index, step }] })
    }
  }
  return waves
}

const shell = step => [step.command, ...step.args].map(part => /^[\w@%+=:,./-]+$/u.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`).join(' ')
const slug = name => name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '')
const seconds = ms => `${(ms / 1000).toFixed(1)} s`

/** Run one step, its output to a log file (and the terminal when verbose); resolves with the exit code. */
function runStep(step, { root, log, verbose }) {
  return new Promise((resolve) => {
    const out = createWriteStream(log)
    const child = spawn(step.command, step.args, { cwd: root, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    const forward = data => { out.write(data); if (verbose) process.stdout.write(data) }
    child.stdout.on('data', forward)
    child.stderr.on('data', forward)
    child.on('error', error => { out.write(`${String(error)}\n`) })
    child.on('close', code => out.end(() => resolve(code ?? 1)))
  })
}

/** Failures from real split Host/TUI E2E scenarios. */
export function splitFailures(results) {
  return (results.results ?? []).flatMap(result => (result.failures ?? []).map(message => ({
    kind: 'split',
    file: `split ${result.scenario}`,
    test: result.scenario === 'network' ? 'real network recovery' : 'split Host/TUI E2E',
    message,
  })))
}

const tail = (file, lines = 30) => readFileSync(file, 'utf8').replace(/\x1b\[[0-9;?]*[A-Za-z]/gu, '').split('\n').slice(-lines).join('\n').trim()

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const parsed = parseCheckArgs(process.argv.slice(2))
  if ('error' in parsed) { console.error(parsed.error); process.exit(2) }
  const { options } = parsed
  const started = performance.now()
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim()
  const base = options.base ?? defaultBase()
  const comparable = ['HEAD', base].every(ref => { try { execFileSync('git', ['rev-parse', '--verify', ref], { cwd: root, stdio: 'ignore' }); return true } catch { return false } })
  // A full tier before the first commit checks everything; otherwise an unusable base fails instead of guessing.
  const files = options.files ?? (options.tier === 'full' && !comparable && options.base === undefined ? [] : collectChangedFiles(base))
  let plan = classifyChanges(files, { graph: repositoryGraph(root) })
  if (options.tier === 'full' && plan.mode !== 'full') plan = promoteToFull(plan, 'the full tier was asked for')
  const tier = plan.mode === 'full' ? 'full' : options.tier
  const steps = stepsFor(plan, tier, { root, noCoverage: options.noCoverage })

  if (options.plan) {
    const why = options.why ? Object.fromEntries(Object.entries(plan.tests.why).map(([test, chain]) => [test, chain.join(' → ')])) : `${String(Object.keys(plan.tests.why).length)} chains (--why prints them)`
    process.stdout.write(`${JSON.stringify({ base, tier, ...plan, tests: { ...plan.tests, why }, steps: steps.map(step => `${step.name}: ${shell(step)}`) }, null, 2)}\n`)
  } else {
    const output = join(root, OUTPUT)
    rmSync(join(output, 'steps'), { recursive: true, force: true })
    mkdirSync(join(output, 'steps'), { recursive: true })
    process.stdout.write(`check: ${tier} tier, ${String(plan.files.length)} changed files against ${base}${plan.reasons.length > 0 ? ` (${plan.reasons[0]})` : ''}\n`)
    const results = new Array(steps.length)
    const failures = []
    let stopped = false
    const vitestResults = join(root, VITEST_RESULTS)
    const splitResults = join(root, SPLIT_RESULTS)

    for (const wave of groupStepWaves(steps)) {
      if (stopped) {
        for (const { index, step } of wave.items) {
          results[index] = { name: step.name, status: 'skip', durationMs: 0, command: shell(step) }
        }
        continue
      }
      const waveOutcomes = await Promise.all(wave.items.map(async ({ index, step }) => {
        const log = join(output, 'steps', `${String(index + 1).padStart(2, '0')}-${slug(step.name)}.log`)
        const stepResults = { specs: vitestResults, coverage: vitestResults, split: splitResults }[step.kind]
        if (stepResults !== undefined) rmSync(stepResults, { force: true })
        const begin = performance.now()
        const code = await runStep(step, { root, log, verbose: options.verbose && wave.items.length === 1 })
        const durationMs = Math.round(performance.now() - begin)
        const status = code === 0 ? 'pass' : 'fail'
        if (options.verbose && wave.items.length > 1) process.stdout.write(readFileSync(log, 'utf8'))
        process.stdout.write(`${status === 'pass' ? '✓' : '✗'} ${step.name} (${seconds(durationMs)})${status === 'fail' ? ` — ${relative(root, log)}` : ''}\n`)
        return { index, step, log, durationMs, status }
      }))
      for (const { index, step, log, durationMs, status } of waveOutcomes) {
        results[index] = { name: step.name, status, durationMs, command: shell(step), log: relative(root, log) }
        if (status === 'pass') continue
        const specFailures = step.kind === 'split'
          ? existsSync(splitResults) ? splitFailures(JSON.parse(readFileSync(splitResults, 'utf8'))) : []
          : step.kind !== undefined && existsSync(vitestResults) ? vitestFailures(JSON.parse(readFileSync(vitestResults, 'utf8')), root).map(failure => ({ kind: 'spec', ...failure })) : []
        if (specFailures.length > 0) failures.push(...specFailures.map(failure => ({ step: step.name, ...failure })))
        else failures.push({ step: step.name, message: tail(log), log: relative(root, log) })
        if (step.blocking === true) stopped = true
      }
    }

    const coverageFile = join(root, '.artifacts/coverage/coverage-final.json')
    const trackUncovered = tier !== 'full' && !options.noCoverage && steps.some(step => step.kind === 'coverage') && existsSync(coverageFile)
    const uncovered = trackUncovered
      ? uncoveredChangedLines(JSON.parse(readFileSync(coverageFile, 'utf8')), changedLines(root, base, plan.files.filter(file => existsSync(join(root, file)))), root)
      : []
    const failedSpecs = [...new Set(failures.flatMap(failure => failure.kind === 'spec' ? [failure.file] : []))]
    const failedSplit = [...new Set(failures.flatMap(failure => failure.kind === 'split' ? [failure.file.slice('split '.length)] : []))]
    const rerun = [
      ...failedSplit.map(scenario => `node script/split-e2e.mjs --scenario ${scenario}`),
      ...failedSpecs.length > 0 ? [`pnpm exec vitest run ${failedSpecs.join(' ')}`] : [],
      ...results.filter(result => result.status === 'fail' && !failures.some(failure => failure.step === result.name && failure.file !== undefined)).map(result => result.command),
    ]
    const verdict = results.some(result => result.status === 'fail') ? 'fail' : 'pass'
    writeReport(output, {
      tier, base, verdict, durationMs: Math.round(performance.now() - started), files: plan.files, reasons: plan.reasons,
      manualAcceptance: plan.manualAcceptance, steps: results, tests: plan.tests, failures, uncovered, rerun,
    })
    for (const failure of failures.filter(entry => entry.file !== undefined).slice(0, 10)) process.stdout.write(`  ✗ ${failure.file} › ${failure.test}\n`)
    process.stdout.write(`check: ${verdict === 'pass' ? 'PASS' : 'FAIL'} (${tier}, ${seconds(performance.now() - started)}) — ${relative(root, join(output, 'summary.md'))}\n`)
    process.exitCode = verdict === 'pass' ? 0 : 1
  }
}
