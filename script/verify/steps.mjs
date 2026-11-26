/**
 * The steps a verification tier runs for a plan:
 * - `round`: fast inner loop (incremental build, parallel lint/typecheck/workflow tests, selected specs with
 *   non-blocking changed-file coverage feedback, no PTY).
 * - `pr`: local pre-PR & PR CI check (round + claimed fast static checks + enforced changed-file coverage + fast
 *   real Host/TUI smoke; packaging/examples run in CI's parallel packaging job and release preflight).
 * - `full`: main CI, release, and architecture acceptance (full build, parallel static/workflow checks, full Vitest
 *   suite with relaxed per-file coverage floor, and parallel core split Host/TUI E2E scenarios).
 *
 * Steps sharing a consecutive `phase` run in parallel inside `script/check.mjs`. @module script/verify/steps
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {object} Step
 * @property {string} name - what the report calls it.
 * @property {string} command - the executable.
 * @property {string[]} args - its arguments.
 * @property {'build' | 'static' | 'test' | 'e2e'} [phase] - consecutive steps with the same phase run concurrently.
 * @property {boolean} [blocking] - stop later phases when this step fails.
 * @property {'specs' | 'coverage' | 'split'} [kind] - a run whose results the report reads: vitest's JSON or split E2E.
 */

export const TIERS = ['round', 'pr', 'full']

/** Per-file coverage floors enforced on changed sources (`pr`) and the whole workspace (`full`). */
export const COVERAGE_THRESHOLDS = Object.freeze({ statements: 95, branches: 90, functions: 95, lines: 95 })

/** Where a tier writes its report, logs, and the results the report reads. */
export const OUTPUT = '.artifacts/verify'
export const VITEST_RESULTS = `${OUTPUT}/vitest.json`
export const SPLIT_RESULTS = `${OUTPUT}/split.json`

const split = scenario => ({
  name: scenario === 'smoke' ? 'split Host/TUI smoke' : `split Host/TUI E2E (${scenario})`,
  phase: 'e2e',
  kind: 'split',
  command: 'node',
  args: ['script/split-e2e.mjs', '--scenario', scenario, '--results', SPLIT_RESULTS],
})

const pnpm = (name, phase, ...args) => ({ name, phase, command: 'pnpm', args })
const vitest = (name, kind, args) => ({
  name,
  phase: 'test',
  kind,
  command: 'pnpm',
  args: ['exec', 'vitest', 'run', ...args, '--reporter=dot', '--reporter=json', `--outputFile.json=${VITEST_RESULTS}`, '--silent=passed-only'],
})

function targetedCoverageArgs(sources, enforce) {
  const thresholds = enforce
    ? COVERAGE_THRESHOLDS
    : { statements: 0, branches: 0, functions: 0, lines: 0 }
  return [
    '--coverage',
    '--coverage.reporter=text-summary',
    '--coverage.reporter=json',
    `--coverage.thresholds.statements=${String(thresholds.statements)}`,
    `--coverage.thresholds.branches=${String(thresholds.branches)}`,
    `--coverage.thresholds.functions=${String(thresholds.functions)}`,
    `--coverage.thresholds.lines=${String(thresholds.lines)}`,
    ...sources.flatMap(file => ['--coverage.include', file]),
  ]
}

/**
 * The ordered steps of a tier.
 * @param {ReturnType<typeof import('./select.mjs').classifyChanges>} plan - the plan; a full plan runs the full tier.
 * @param {'round' | 'pr' | 'full'} tier
 * @param {{ root?: string, noCoverage?: boolean }} [options]
 * @returns {Step[]}
 */
export function stepsFor(plan, tier, { root = process.cwd(), noCoverage = false } = {}) {
  if (tier === 'full' || plan.mode === 'full') {
    return [
      { ...pnpm('build', 'build', 'run', 'build'), blocking: true },
      { ...pnpm('typecheck', 'static', 'run', 'typecheck'), blocking: true },
      pnpm('lint', 'static', 'run', 'lint'),
      pnpm('diagrams', 'static', 'run', 'diagrams:check'),
      pnpm('lib exports', 'static', 'run', 'check:lib'),
      pnpm('agent docs', 'static', 'run', 'check:agent-docs'),
      pnpm('workflow tests', 'static', 'run', 'test:repo-workflow'),
      vitest('suites and coverage', 'coverage', ['--coverage']),
      split('core'),
    ]
  }
  if (plan.mode === 'none') return []
  const steps = []
  if (plan.checks.build) {
    steps.push({ ...pnpm('build', 'build', 'run', 'build:changed', '--', '--files-json', JSON.stringify(plan.files)), blocking: true })
  }
  const lintFiles = plan.files.filter(file => /^(?:packages|examples)\/.+\.(?:[cm]?ts|tsx)$/u.test(file) && existsSync(join(root, file)))
  if (lintFiles.length > 0) steps.push({ name: 'lint', phase: 'static', command: 'pnpm', args: ['exec', 'oxlint', ...lintFiles] })
  if (plan.checks.typecheck) steps.push({ ...pnpm('typecheck', 'static', 'run', 'typecheck'), blocking: true })
  if (tier === 'pr') {
    if (plan.checks.agentDocs) steps.push(pnpm('agent docs', 'static', 'run', 'check:agent-docs'))
    if (plan.checks.diagrams) steps.push(pnpm('diagrams', 'static', 'run', 'diagrams:check'))
    if (plan.checks.checkLib) steps.push(pnpm('lib exports', 'static', 'run', 'check:lib'))
  }
  if (plan.tests.nodeTests.length > 0) {
    steps.push({ name: `workflow tests (${String(plan.tests.nodeTests.length)})`, phase: 'static', command: 'node', args: ['--test', ...plan.tests.nodeTests] })
  }
  const sources = plan.files.filter(file => /^(?:packages|examples)\/[^/]+\/src\/(?!types\.ts$).+\.ts$/u.test(file) && existsSync(join(root, file)))
  if (plan.tests.specs.length > 0) {
    const coverage = !noCoverage && sources.length > 0
      ? targetedCoverageArgs(sources, tier === 'pr')
      : []
    steps.push(vitest(`specs (${String(plan.tests.specs.length)})`, coverage.length > 0 ? 'coverage' : 'specs', [...plan.tests.specs, ...coverage]))
  }
  if (tier === 'pr' && plan.checks.smoke) steps.push(split('smoke'))
  return steps
}
