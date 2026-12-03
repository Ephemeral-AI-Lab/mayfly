/** Verify the published native Host preset against its pinned upstream composition. @module */
import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import dshManifest from '@deepseek-ai/dsh/package.json' with { type: 'json' }

const root = fileURLToPath(new URL('../', import.meta.url))
const require = createRequire(import.meta.url)
const upstream = dirname(require.resolve('@deepseek-ai/dsh-web-app/package.json'))
const upstreamRequire = createRequire(join(upstream, 'package.json'))
const skillRequire = createRequire(upstreamRequire.resolve('@deepseek-ai/dsh-skill-filesystem/package.json'))
const { parse } = skillRequire('yaml') as { parse(source: string, options?: unknown): unknown }
const options = { customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string): string => value }] }

interface Row {
  readonly id?: string
  readonly name?: string
  readonly disabled?: boolean
  readonly insert?: readonly Row[]
  readonly group?: boolean
  readonly isolate?: Readonly<Record<string, boolean>>
  readonly config?: {
    readonly id?: string
    readonly name?: string
    readonly description?: string
    readonly order?: number
    readonly plugins?: readonly Row[]
    readonly prefix?: string
    readonly section?: string
    readonly customSkillDirs?: readonly string[]
    readonly surfaceContext?: boolean
  }
}

function readRows(file: string): readonly Row[] {
  return parse(readFileSync(file, 'utf8'), options) as readonly Row[]
}

describe('Host creative preset composition', () => {
  const declaration = readRows(join(root, 'presets/mayfly-cordis.patch.yml'))[0]!.insert![0]!
  const native = readRows(join(upstream, 'presets/cordis.patch.yml'))[0]!.insert![0]!

  it('registers one native Mayfly preset and preserves upstream tools and isolate groups', () => {
    expect(declaration).toMatchObject({
      id: 'preset-mayfly-cordis', name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'mayfly-cordis', name: 'Mayfly Cordis', order: 5 },
    })
    const ordinary = (rows: readonly Row[]): readonly Row[] => rows.filter(row => row.id !== 'persona' && row.id !== 'skill-filesystem')
    expect(ordinary(declaration.config!.plugins!)).toEqual(ordinary(native.config!.plugins!))
    expect(declaration.config!.plugins!.map(row => row.id)).toEqual(native.config!.plugins!.map(row => row.id))
    const persona = declaration.config!.plugins!.find(row => row.id === 'persona')!.config!.prefix!
    // The roster truncates long descriptions: expose the current API gap first.
    expect(declaration.config!.description).toMatch(/^TUI 热挂载 API 暂缺；/u)
    expect(declaration.config!.description).toContain('前端扩展需源码集成并重启')
    expect(persona).toContain('independent @ephemeral-ai/mayfly terminal frontend')
    expect(persona).toContain('no TUI hot-load or external frontend plugin installer')
    expect(persona).toContain('run(argv, { plugins }) from @ephemeral-ai/mayfly/bin')
    expect(persona).toContain('Current Harness model tools cannot create or run dynamic definitions')
    expect(persona).toContain('Do not load either plugin-development skill')
  })

  it('publishes all Host-owned skills and directs the native filesystem provider to that payload', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      files: string[], dsh: { bundle: { patch: string[] } }, dependencies: Record<string, string>
    }
    expect(manifest.dsh.bundle.patch).toEqual([
      './cordis.patch.yml',
      './presets/mayfly-standard.patch.yml',
      './presets/mayfly-cordis.patch.yml',
      './presets/mayfly-cloud.patch.yml',
    ])
    const standardDeclaration = readRows(join(root, 'presets/mayfly-standard.patch.yml'))[0]!.insert![0]!
    expect(standardDeclaration).toMatchObject({
      id: 'preset-mayfly-standard', name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'mayfly-standard', name: 'Mayfly Standard', order: 0 },
    })
    const standardPlugins = standardDeclaration.config!.plugins!
    const standardIds = standardPlugins.map(row => row.id)
    expect(standardIds).toEqual([
      'persona',
      'agent-instructions',
      'time-context',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'tool-jobs',
      'tool-schedule',
      'skill-filesystem',
      'tool-skill',
      'command-goal',
      'tool-goal',
      'planning',
      'compaction',
      'tool-ask-user',
      'tool-todo',
      'tool-web',
      'present',
    ])
    for (const omitted of ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow', 'workflow-ptc', 'tool-office', 'tool-plugin-manager', 'tool-plugin-market']) {
      expect(standardIds).not.toContain(omitted)
    }
    const standardPersona = standardPlugins.find(row => row.id === 'persona')!.config!.prefix!
    expect(standardPersona).toContain('mayfly-standard')
    expect(standardPersona).toContain('Rely strictly on the tools currently declared')
    expect(standardPersona).toContain('/plan')
    expect(standardPersona).toContain('/goal <prompt>')
    expect(standardPersona).toContain('/swarm')
    expect(standardPersona).toContain('/mode')
    expect(standardPersona).not.toContain('enter_swarm')
    expect(standardPersona).not.toContain('subagent_fork')
    expect(standardPersona).not.toContain('team_task_create')
    expect(standardPersona).not.toContain('create_goal')
    const standardPlanning = standardPlugins.find(row => row.id === 'planning')!
    const standardPlanMode = (standardPlanning.config as unknown as readonly Row[]).find(row => row.id === 'plan-mode')!
    expect(standardPlanMode.config?.section).toContain('exit_plan_mode')
    expect(standardPlanMode.config?.section).not.toContain('todo_write')
    for (const match of readFileSync(join(root, 'presets/mayfly-standard.patch.yml'), 'utf8').matchAll(/name: '(@deepseek-ai\/[^']+)'/gu)) {
      const packageName = match[1]!.split('/').slice(0, 2).join('/')
      expect(manifest.dependencies[packageName], packageName).toBe(dshManifest.version)
    }
    const cloudDeclaration = readRows(join(root, 'presets/mayfly-cloud.patch.yml'))[0]!.insert![0]!
    expect(cloudDeclaration).toMatchObject({
      id: 'preset-mayfly-cloud', name: '@deepseek-ai/dsh-agent-preset',
      config: { id: 'mayfly-cloud', name: 'Mayfly Cloud Sandbox', order: 6 },
    })
    const cloudPlugins = cloudDeclaration.config!.plugins!
    const cloudIds = cloudPlugins.map(row => row.id)
    expect(cloudIds).toContain('tool-schedule')
    expect(cloudIds).toContain('command-goal')
    expect(cloudIds).toContain('tool-goal')
    for (const omitted of ['delegation', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-workflow', 'workflow-ptc']) {
      expect(cloudIds).not.toContain(omitted)
    }
    const cloudPersona = cloudPlugins.find(row => row.id === 'persona')!.config!.prefix!
    expect(cloudPersona.length).toBeLessThan(2600)
    expect(cloudPersona).toContain('mayfly-cloud')
    expect(cloudPersona).toContain('Rely strictly on the tools currently declared')
    expect(cloudPersona).toContain('/goal <prompt>')
    expect(cloudPersona).toContain('branch_list')
    expect(cloudPersona).toContain('branch_publish')
    expect(cloudPersona).toContain('mainHead')
    expect(cloudPersona).toContain('host-base')
    expect(cloudPersona).toContain('sandbox_import')
    expect(cloudPersona).toContain('sandbox_export')
    expect(cloudPersona).toContain('dryRun: true')
    expect(cloudPersona).toContain('includeDiff')
    expect(cloudPersona).toContain('onConflict')
    expect(cloudPersona).toContain('SANDBOX_CONFLICT')
    expect(cloudPersona).toContain('skipped paths keep their `host-base` baseline')
    expect(cloudPersona).toContain('branch_rewind')
    expect(cloudPersona).toContain('cloud-sandbox-environment')
    expect(cloudPersona).toContain('layerfs-branch-workflows')
    expect(cloudPersona).toContain('swarm({ action: "add", ... })')
    expect(cloudPersona).toContain('fan out parallel Swarm workers')
    expect(cloudPersona).toContain('swarm_wait')
    expect(cloudPersona).toContain('verified milestones')
    expect(cloudPersona).toContain('Do not load either cloud-sandbox skill')
    expect(cloudPersona).not.toContain('omit `cwd`')
    expect(cloudPersona).not.toContain('subagent_fork')
    const sandboxRuntime = cloudPlugins.find(row => row.id === 'sandbox-runtime')!
    expect(sandboxRuntime).toMatchObject({
      group: true,
      isolate: { fs: true, subprocess: true, shell: true },
    })
    const runtimeChildren = sandboxRuntime.config as unknown as readonly Row[]
    expect(runtimeChildren.map(row => row.id)).toEqual([
      'mayfly-sandbox-runtime',
      'bash-local',
      'tool-bash',
      'tool-pwsh',
      'tool-fs',
      'tool-fs-search',
      'present',
    ])
    expect(runtimeChildren[0]?.name).toBe('@ephemeral-ai/mayfly-host/sandbox-preset')
    const planning = cloudPlugins.find(row => row.id === 'planning')!
    const planMode = (planning.config as unknown as readonly Row[]).find(row => row.id === 'plan-mode')!
    expect(planMode.config?.section).toContain('exit_plan_mode')
    expect(planMode.config?.section).not.toContain('todo_write')
    const webIdx = cloudPlugins.findIndex(row => row.id === 'tool-web')
    expect(webIdx).toBeGreaterThanOrEqual(0)
    expect(cloudPlugins.slice(webIdx, webIdx + 3).map(row => row.id)).toEqual([
      'tool-web',
      'skill-filesystem',
      'tool-skill',
    ])
    const cloudFilesystem = cloudPlugins.find(row => row.id === 'skill-filesystem')!
    expect(cloudFilesystem.config!.customSkillDirs).toHaveLength(1)
    expect(cloudFilesystem.config!.customSkillDirs![0]).toContain("resolve('@ephemeral-ai/mayfly-host/package.json')")
    expect(cloudFilesystem.config!.customSkillDirs![0]).toContain('presets/mayfly-cloud/skills')
    const cloudSkillRoot = join(root, 'presets/mayfly-cloud/skills')
    const cloudSkillNames = readdirSync(cloudSkillRoot).sort()
    expect(cloudSkillNames).toEqual(['cloud-sandbox-environment', 'layerfs-branch-workflows'])
    const cloudSkills = new Map<string, string>()
    for (const name of cloudSkillNames) {
      const content = readFileSync(join(cloudSkillRoot, name, 'SKILL.md'), 'utf8')
      const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(content)!
      expect(parse(frontmatter[1]!)).toMatchObject({ name, description: expect.any(String) })
      expect(content.length).toBeLessThanOrEqual(1600)
      cloudSkills.set(name, content)
    }
    const envSkill = cloudSkills.get('cloud-sandbox-environment')!
    const envRef = readFileSync(
      join(cloudSkillRoot, 'cloud-sandbox-environment', 'references', 'transfer-and-storage-troubleshooting.md'),
      'utf8',
    )
    expect(envSkill).toContain('sandbox_import')
    expect(envSkill).toContain('sandbox_export')
    expect(envSkill).toContain('dryRun: true')
    expect(envSkill).toContain('includeDiff')
    expect(envSkill).toContain('SANDBOX_CONFLICT')
    expect(envSkill).toContain('references/transfer-and-storage-troubleshooting.md')
    expect(envSkill).not.toContain('branch_diff("main"')
    expect(envSkill).not.toContain('establish a clean `main` baseline')
    expect(envRef).toContain('host-base')
    expect(envRef).toContain('pre-import checkpoint')
    expect(envRef).toContain("onConflict: 'skip'")
    expect(envRef).toMatch(/leaving skipped paths' `host-base` baseline intact/u)
    expect(envRef).toContain('SANDBOX_LOCAL_DIRTY')
    expect(envRef).toContain('SANDBOX_SECRET_BLOCKED')
    expect(envRef).toContain('APPROVAL_REJECTED')
    expect(envRef).toContain('loopImageSizeGb')

    const branchSkill = cloudSkills.get('layerfs-branch-workflows')!
    const branchRef = readFileSync(
      join(cloudSkillRoot, 'layerfs-branch-workflows', 'references', 'conflict-and-rewind-playbooks.md'),
      'utf8',
    )
    expect(branchSkill).toContain('host-base')
    expect(branchSkill).toContain('mainHead')
    expect(branchSkill).toContain('sandbox_import')
    expect(branchSkill).toContain('branch_publish')
    expect(branchSkill).toContain('swarm({ action: "add"')
    expect(branchSkill).toContain('swarm_wait')
    expect(branchSkill).toContain('references/conflict-and-rewind-playbooks.md')
    expect(branchSkill).not.toContain('omit `cwd`')
    expect(branchSkill).not.toContain('branch_diff("main"')
    expect(branchRef).toContain('SANDBOX_CONFLICT')
    expect(branchRef).toMatch(/pre-edit\s+common ancestor/u)
    expect(branchRef).toMatch(/shared `host-base` stays untouched/u)
    expect(branchRef).toContain('head_moved')
    for (const match of readFileSync(join(root, 'presets/mayfly-cloud.patch.yml'), 'utf8').matchAll(/name: '(@deepseek-ai\/[^']+)'/gu)) {
      const packageName = match[1]!.split('/').slice(0, 2).join('/')
      expect(manifest.dependencies[packageName], packageName).toBe('0.2.3-alpha.3')
    }
    expect(manifest.files).toContain('presets/**/*')
    const filesystem = declaration.config!.plugins!.find(row => row.id === 'skill-filesystem')!
    expect(filesystem.config!.customSkillDirs).toHaveLength(1)
    expect(filesystem.config!.customSkillDirs![0]).toContain("resolve('@ephemeral-ai/mayfly-host/package.json')")
    const skillRoot = join(root, 'presets/mayfly-cordis/skills')
    const names = readdirSync(skillRoot).sort()
    expect(names).toEqual(['cordis-plugin-development', 'editing-cordis-compositions', 'mayfly-plugin-development'])
    for (const name of names) {
      const content = readFileSync(join(skillRoot, name, 'SKILL.md'), 'utf8')
      const frontmatter = /^---\n([\s\S]*?)\n---\n/u.exec(content)!
      expect(parse(frontmatter[1]!)).toMatchObject({ name, description: expect.any(String) })
      expect(content.length).toBeLessThan(8192)
      expect(content).toContain('Host')
      expect(content).toContain('Remote')
    }
    expect(manifest.dependencies['@deepseek-ai/dsh-skill-filesystem']).toBe('0.2.3-alpha.3')
    for (const match of readFileSync(join(root, 'presets/mayfly-cordis.patch.yml'), 'utf8').matchAll(/name: '(@deepseek-ai\/[^']+)'/gu)) {
      const packageName = match[1]!.split('/').slice(0, 2).join('/')
      expect(manifest.dependencies[packageName], packageName).toBe('0.2.3-alpha.3')
    }
  })

  it('keeps the Web Host composition while disabling browser-only model and shell context', () => {
    const rows = readRows(join(root, 'cordis.patch.yml'))
    expect(rows.find(row => row.id === 'web-runtime')!.config).toMatchObject({
      openBrowser: false, printUrl: false, surfaceContext: false,
    })
    expect(rows.find(row => row.id === 'harness-dev-context')).toEqual({ id: 'harness-dev-context', disabled: true })
    expect(rows.find(row => row.id === 'agent-preset-registry')).toEqual({
      id: 'agent-preset-registry',
      config: { default: 'mayfly-standard' },
    })
    expect(rows.find(row => row.id === 'directory-picker')).toEqual({
      id: 'directory-picker', name: '@deepseek-ai/dsh-host-directory-picker-browse',
    })
    const inserted = rows.flatMap(row => row.insert ?? [])
    expect(inserted.map(row => row.id)).toEqual(['plugin-market', 'mayfly-host', 'mayfly-host-startup', 'mayfly'])
    expect(inserted[0]).toMatchObject({ name: '@deepseek-ai/dsh-plugin-market' })
    expect(String(inserted[0]!.disabled)).toContain("!ctx.get('profileContext')")
  })
})
