/**
 * Renderer-neutral Agent Team model, locale catalog, confirmation, bottom pane builder, and width-scan specs.
 * @module @ephemeral-ai/mayfly/tests/interaction/team-model
 */

import { Context } from '@deepseek-ai/cordis'
import type { TeamProjection, TeamTaskId, TeamTaskView } from '@deepseek-ai/dsh-agent-team/types'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import { describe, expect, it } from 'vitest'
import * as frontend from '../../src/frontend/index.ts'
import { interpolateLocaleMessage as t } from '../../src/frontend/locale.ts'
import { compileMayflyUiNode } from '../../src/core/ui-compiler.ts'
import {
  TEAM_LOCALE,
  TEAM_LOCALE_NAMESPACE,
  TEAM_OPEN_ACTION,
  TEAM_TOGGLE_ACTION,
  mountTeamLocale,
  readSubagentIdentity,
  readTeamProjection,
  registerTeamLocale,
  teamDisableConfirmation,
  teamMemberMark,
  teamMemberStatus,
  teamMemberSummary,
  teamMembers,
  teamModeFacts,
  teamPanelModel,
  teamRowIds,
  teamRowOwner,
  teamTaskBadges,
  teamTaskMark,
  teamTaskOwner,
  teamVisible,
} from '../../src/interaction/team-model.ts'
import {
  TEAM_VIEW_OPEN_ACTION,
  teamPanel,
  teamSummary,
} from '../../src/app/panels/team.ts'
import { fakeMayflyComponents, plain, plainColors } from '../app/render-fixture.ts'
import { ADVERSARIAL, SCAN_WIDTHS, expectLinesFit } from '../core/width-scan.ts'
import { createRealSurface, probeComponents } from '../design/probe.ts'

const tid = (id: string): TeamTaskId => id as TeamTaskId
const sid = (id: string): SessionId => SessionId(id)

function task(overrides: Partial<TeamTaskView> = {}): TeamTaskView {
  return {
    id: tid('t1'),
    revision: 1,
    subject: 'Implement parser',
    description: 'Parse structured input safely.',
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
    ...overrides,
  }
}

describe('Agent Team locale and wire projections', () => {
  it('registers and releases the self-contained locale catalog and skips stub contexts without locale service', async () => {
    expect(registerTeamLocale({} as Context)).toBeUndefined()
    const bare = new Context()
    expect(registerTeamLocale(bare)).toBeUndefined()
    const deferredTr = mountTeamLocale(bare)
    const bareFront = await bare.plugin(frontend)
    bare.mayflyLocale.setPreference('zh')
    expect(deferredTr('Agent team')).toBe('智能体团队')
    await bareFront.dispose()
    await bare.fiber.dispose()
    const ctx = new Context()
    const front = await ctx.plugin(frontend)
    try {
      expect(registerTeamLocale(ctx)).toBeTypeOf('function')
      ctx.mayflyLocale.setPreference('zh')
      const tr = mountTeamLocale(ctx)
      expect(tr('Agent team')).toBe('智能体团队')
      expect(tr('Disable agent teamwork?')).toBe('确认停用智能体团队协作？')
      const confirmation = teamDisableConfirmation(tr)
      expect(confirmation).toEqual({
        title: '确认停用智能体团队协作？',
        detail: '对话过程中停用智能体团队协作，将停止共享任务工具和团队协调指令。停用后可能影响缓存复用、增加后续 token 用量与开销，并影响当前任务的协作效果。',
        confirmLabel: '确认停用',
        cancelLabel: '取消',
      })
      ctx.mayflyLocale.setPreference('en')
      expect(teamDisableConfirmation(tr)).toEqual({
        title: 'Disable agent teamwork?',
        detail: 'Disabling agent teamwork during a conversation stops the use of shared task tools and team coordination instructions. Disabling it may affect cache reuse, increase subsequent token usage and costs, and affect collaboration on the current task.',
        confirmLabel: 'Disable',
        cancelLabel: 'Cancel',
      })
      expect(TEAM_LOCALE_NAMESPACE).toBe('mayfly.team')
      expect(TEAM_LOCALE.en['Team state failed to load: {failure}']).toBe('Team state failed to load: {failure}')
      let childTr!: ReturnType<typeof mountTeamLocale>
      const plugin = await ctx.plugin({ name: 'team-locale-child', apply: child => { childTr = mountTeamLocale(child) } })
      expect(childTr('Agent team')).toBe('Agent team')
      ctx.mayflyLocale.setPreference('zh')
      expect(childTr('Agent team')).toBe('智能体团队')
      await plugin.dispose()
      // Unloading the child Fiber leaves the locale service intact while releasing the child's registration count.
      expect(ctx.mayflyLocale.snapshot.locale).toBe('zh')
    } finally {
      await front.dispose()
      await ctx.fiber.dispose()
    }
  })

  it('reads agentTeam and subagent projections defensively at wire boundaries and filters deleted tasks', () => {
    expect(readTeamProjection(null)).toBeUndefined()
    expect(readTeamProjection({ enabled: 'yes', tasks: [] })).toBeUndefined()
    expect(readTeamProjection({ enabled: true, tasks: 'bad' })).toBeUndefined()
    const parsed = readTeamProjection({
      enabled: true,
      failure: 'corrupt checkpoint',
      tasks: [
        null,
        { id: 'bad', subject: 1, status: 'pending' },
        { id: 'unknown-status', subject: 'x', status: 'bogus' },
        { id: 'del', subject: 'Deleted', status: 'deleted' },
        {
          id: 't1',
          subject: 'Build',
          status: 'in_progress',
          blockedBy: ['t0', 42],
          writeScopes: ['src/a.ts', 99],
          ownerId: 'agent-a',
          ownerName: 'alpha',
          ready: false,
          writeScopeWarnings: ['overlaps t2'],
        },
        { id: 't2', revision: 3, subject: 'Verify', description: 'Run suite', status: 'completed', ready: true },
      ],
    })
    expect(parsed).toEqual({
      enabled: true,
      failure: 'corrupt checkpoint',
      tasks: [
        {
          id: tid('t1'),
          revision: 0,
          subject: 'Build',
          description: '',
          status: 'in_progress',
          blockedBy: [tid('t0')],
          writeScopes: ['src/a.ts'],
          ownerId: sid('agent-a'),
          ownerName: 'alpha',
          ready: false,
          writeScopeWarnings: ['overlaps t2'],
        },
        {
          id: tid('t2'),
          revision: 3,
          subject: 'Verify',
          description: 'Run suite',
          status: 'completed',
          blockedBy: [],
          writeScopes: [],
          ready: true,
          writeScopeWarnings: [],
        },
      ],
    })
    expect(readSubagentIdentity(null)).toBeNull()
    expect(readSubagentIdentity({ next: { provider: 'deepseek', model: 'chat' } })).toBeNull()
    expect(readSubagentIdentity({ mode: 'continuable', label: 'alpha', seq: 2 })).toEqual({ mode: 'continuable', label: 'alpha', seq: 2 })
    expect(readSubagentIdentity({ mode: 'one-shot', seq: 4 })).toEqual({ mode: 'one-shot', seq: 4 })
  })

  it('enforces Web-parity root-only gate and disable confirmation conditions', () => {
    const enabledTeam: TeamProjection = { enabled: true, tasks: [] }
    const disabledTeam: TeamProjection = { enabled: false, tasks: [] }
    const member = { id: 'w1', name: 'alpha', running: false, active: 0, completed: 0, total: 0 }
    expect(teamVisible(undefined)).toBe(false)
    expect(teamVisible(disabledTeam)).toBe(false)
    expect(teamVisible(disabledTeam, [member])).toBe(false)
    expect(teamVisible(enabledTeam)).toBe(false)
    expect(teamVisible(enabledTeam, [member])).toBe(true)
    expect(teamVisible({ enabled: false, tasks: [task()] })).toBe(true)
    expect(teamVisible({ enabled: false, tasks: [], failure: 'bad' })).toBe(true)

    expect(teamModeFacts({ kind: 'primary', subagent: null, origin: undefined, team: enabledTeam, modelSelection: { lastUsed: null } }))
      .toEqual({ root: true, enabled: true, confirmDisable: false })
    expect(teamModeFacts({ kind: 'primary', subagent: null, origin: undefined, team: enabledTeam, modelSelection: { lastUsed: { provider: 'deepseek', model: 'chat' } } }))
      .toEqual({ root: true, enabled: true, confirmDisable: true })
    expect(teamModeFacts({ kind: 'primary', subagent: null, origin: undefined, team: disabledTeam, modelSelection: { lastUsed: { provider: 'deepseek', model: 'chat' } } }))
      .toEqual({ root: true, enabled: false, confirmDisable: false })

    expect(teamModeFacts({ kind: 'subagent', subagent: null, origin: undefined, team: enabledTeam, modelSelection: undefined }).root).toBe(false)
    expect(teamModeFacts({ kind: 'btw', subagent: null, origin: undefined, team: enabledTeam, modelSelection: undefined }).root).toBe(false)
    expect(teamModeFacts({ kind: 'primary', subagent: { mode: 'continuable' }, origin: undefined, team: enabledTeam, modelSelection: undefined }).root).toBe(false)
    expect(teamModeFacts({ kind: 'primary', subagent: null, origin: 'subagent', team: enabledTeam, modelSelection: undefined }).root).toBe(false)
  })
})

describe('Agent Team members, badges, and browser presentation', () => {
  it('joins continuable subagents from subagentCatalog with historical task owners, role labels, and live running state', () => {
    const team: TeamProjection = {
      enabled: true,
      tasks: [
        task({ id: tid('1'), subject: 'Scan boundaries', status: 'in_progress', ownerId: sid('w1'), ownerName: 'alpha' }),
        task({ id: tid('2'), subject: 'Write report', status: 'completed', ownerId: sid('w1'), ownerName: 'alpha' }),
        task({ id: tid('3'), subject: 'Audit legacy', status: 'pending', ownerId: sid('legacy'), ownerName: 'historical' }),
        task({ id: tid('4'), subject: 'Check exports', status: 'pending', ownerId: sid('anon') }),
      ],
    }
    const members = teamMembers(team, [
      null,
      { id: 'one', mode: 'one-shot', label: 'Ignored' },
      { id: 'w1', mode: 'continuable', name: 'alpha', label: 'Alpha Worker' },
      { id: 'w2', mode: 'continuable', label: 'Beta Worker' },
      { id: 'w3', mode: 'continuable', name: '  ' },
    ], {
      w1: { running: false, displayTitle: 'Fallback ignored' },
      w2: { running: true, displayTitle: 'Beta Worker' },
      w3: { running: false, displayTitle: 'Session Title Role' },
    })
    expect(members).toEqual([
      { id: 'w1', name: 'alpha', label: 'Alpha Worker', running: false, active: 1, completed: 1, total: 2 },
      { id: 'w2', name: 'Beta Worker', running: true, active: 0, completed: 0, total: 0 },
      { id: 'w3', name: 'w3', label: 'Session Title Role', running: false, active: 0, completed: 0, total: 0 },
      { id: 'legacy', name: 'historical', running: false, active: 0, completed: 0, total: 1 },
      { id: 'anon', name: 'anon', running: false, active: 0, completed: 0, total: 1 },
    ])
    expect(teamMembers({ enabled: true, tasks: [] }, 'invalid')).toEqual([])
    expect(teamMemberMark(members[0]!)).toEqual({ text: '●', tone: 'accent' })
    expect(teamMemberMark(members[1]!)).toEqual({ text: '●', tone: 'accent' })
    expect(teamMemberMark(members[2]!)).toEqual({ text: '○', tone: 'muted' })
    expect(teamMemberSummary(members[0]!, team.tasks)).toBe('Alpha Worker')
    expect(teamMemberSummary(members[1]!, team.tasks)).toBeUndefined()
    expect(teamMemberSummary(members[3]!, team.tasks)).toBe('Audit legacy')
    expect(teamMemberSummary({ id: 'w1', name: 'alpha', running: false, active: 1, completed: 1, total: 2 }, team.tasks)).toBe('Scan boundaries')
    expect(teamMemberStatus(members[0]!, t)).toBe('running · 1/2')
    expect(teamMemberStatus(members[1]!, t)).toBe('running')
    expect(teamMemberStatus(members[2]!, t)).toBe('idle')
    expect(teamMemberStatus(members[3]!, t)).toBe('idle · 0/1')
  })

  it('derives task marks, owners, badges, row ids, and browser details across wide and narrow states', () => {
    const blockedTask = task({
      id: tid('t2'),
      subject: 'Wire UI',
      description: 'Connect browser',
      status: 'pending',
      blockedBy: [tid('t1'), tid('missing')],
      writeScopes: ['src/ui.ts'],
      ready: false,
      writeScopeWarnings: ['overlaps t1'],
    })
    const activeTask = task({
      id: tid('t1'),
      subject: 'Core model',
      description: '',
      status: 'in_progress',
      ownerId: sid('w1'),
      ownerName: 'alpha',
      ready: true,
    })
    const doneTask = task({
      id: tid('t3'),
      subject: 'Ship',
      status: 'completed',
      blockedBy: [tid('t1')],
      ownerId: sid('w1'),
      ready: true,
    })
    expect(teamTaskMark(doneTask)).toEqual({ text: '✓', tone: 'success' })
    expect(teamTaskMark(activeTask)).toEqual({ text: '●', tone: 'accent' })
    expect(teamTaskMark(blockedTask)).toEqual({ text: '◌', tone: 'muted' })
    expect(teamTaskMark(task())).toEqual({ text: '○', tone: 'muted' })
    expect(teamTaskOwner(activeTask)).toBe('alpha')
    expect(teamTaskOwner(doneTask)).toBe('w1')
    expect(teamTaskOwner(blockedTask)).toBeUndefined()
    expect(teamTaskBadges(blockedTask, t)).toEqual(['[blocked]', '[scope conflict]'])
    expect(teamTaskBadges(doneTask, t)).toEqual([])

    const team: TeamProjection = { enabled: true, failure: 'minor drift', tasks: [activeTask, blockedTask, doneTask] }
    const members = teamMembers(team, [{ id: 'w1', mode: 'continuable', name: 'alpha' }])
    expect(teamRowIds({ team, members })).toEqual(['task:t1', 'task:t2', 'task:t3', 'member:w1'])
    expect(teamRowOwner({ team }, 'task:t1')).toBe('w1')
    expect(teamRowOwner({ team }, 'task:t2')).toBeUndefined()
    expect(teamRowOwner({ team }, 'member:w1')).toBe('w1')
    expect(teamRowOwner({ team }, 'other')).toBeUndefined()

    const rootFacts = { team, members, mode: { root: true, enabled: true, confirmDisable: true } }
    const taskView = JSON.stringify(teamPanelModel(rootFacts, t, { focused: 'task:t2', detailMode: true }))
    expect(taskView).toContain('"escapeLabel":"back"')
    expect(taskView).toContain('Core model (t1), missing')
    expect(taskView).toContain('src/ui.ts')
    expect(taskView).toContain('⚠ overlaps t1')
    expect(taskView).toContain('Connect browser')
    expect(taskView).toContain('Disable agent teamwork?')
    expect(taskView).toContain(TEAM_TOGGLE_ACTION)
    expect(taskView).toContain(TEAM_OPEN_ACTION)

    const memberView = JSON.stringify(teamPanelModel(rootFacts, t, { focused: 'member:w1' }))
    expect(memberView).toContain('Active tasks')
    expect(memberView).toContain('Role')
    expect(memberView).toContain('running')
    expect(memberView).toContain('1/2')

    const idleMemberView = JSON.stringify(teamPanelModel({
      team: { enabled: true, tasks: [] },
      members: [{ id: 'w2', name: 'beta', running: false, active: 0, completed: 0, total: 0 }],
      mode: { root: true, enabled: true, confirmDisable: false },
    }, t, { focused: 'member:w2' }))
    expect(idleMemberView).toContain('idle')
    expect(idleMemberView).not.toContain('"label":"Role"')

    const nonRootView = JSON.stringify(teamPanelModel({
      team: { enabled: false, tasks: [] },
      members: [],
      mode: { root: false, enabled: false, confirmDisable: false },
    }, t))
    expect(nonRootView).toContain('Team mode can only be configured on a root session')
    expect(nonRootView).toContain('No team tasks yet')
    expect(nonRootView).not.toContain(TEAM_TOGGLE_ACTION)
  })

  it('builds the bottom Team view summary and panel across empty, member-only, active, warning, completed, and idle states', () => {
    expect(teamSummary(undefined, [], t)).toBeNull()
    expect(teamPanel(undefined, [], t)).toBeNull()
    expect(teamSummary({ enabled: false, tasks: [] }, [], t)).toBeNull()
    expect(teamPanel({ enabled: false, tasks: [] }, [], t)).toBeNull()
    expect(teamSummary({ enabled: true, tasks: [] }, [], t)).toBeNull()
    expect(teamPanel({ enabled: true, tasks: [] }, [], t)).toBeNull()

    const membersOnlySummary = teamSummary(
      { enabled: true, tasks: [] },
      [{ id: 'w1', name: 'alpha', running: true, active: 0, completed: 0, total: 0 }],
      t,
    )
    expect(JSON.stringify(membersOnlySummary)).toContain('●')
    expect(JSON.stringify(membersOnlySummary)).toContain('team')
    expect(JSON.stringify(membersOnlySummary)).not.toContain('0/0')

    const failureOnlySummary = teamSummary({ enabled: true, tasks: [], failure: 'corrupt' }, [], t)
    expect(JSON.stringify(failureOnlySummary)).toContain('⚠')
    const failureOnlyPanel = teamPanel({ enabled: true, tasks: [], failure: 'corrupt' }, [], t)!
    expect(JSON.stringify(failureOnlyPanel)).toContain('Team state failed to load: corrupt')
    expect(JSON.stringify(failureOnlyPanel)).toContain(TEAM_VIEW_OPEN_ACTION)

    const idle = teamSummary({ enabled: true, tasks: [task({ status: 'pending' })] }, [], t)
    expect(JSON.stringify(idle)).toContain('○')
    expect(JSON.stringify(idle)).toContain('0/1')

    const completed = teamSummary({ enabled: true, tasks: [task({ status: 'completed' })] }, [], t)
    expect(JSON.stringify(completed)).toContain('✓')
    expect(JSON.stringify(completed)).toContain('1/1')

    const active = teamSummary({ enabled: true, tasks: [task({ status: 'in_progress' })] }, [], t)
    expect(JSON.stringify(active)).toContain('●')
    expect(JSON.stringify(active)).toContain('0/1')

    const liveMember = teamSummary(
      { enabled: true, tasks: [task({ status: 'pending' })] },
      [{ id: 'w1', name: 'alpha', running: true, active: 0, completed: 0, total: 0 }],
      t,
    )
    expect(JSON.stringify(liveMember)).toContain('●')

    const warned = teamSummary({ enabled: true, failure: 'oops', tasks: [task({ writeScopeWarnings: ['conflict'] })] }, [], t)
    expect(JSON.stringify(warned)).toContain('⚠')
    const panelNode = teamPanel({
      enabled: true,
      failure: 'oops',
      tasks: [
        task({ id: tid('t1'), status: 'completed', ownerId: sid('w1'), ownerName: 'alpha' }),
        task({ id: tid('t2'), status: 'pending', blockedBy: [tid('t1')], writeScopeWarnings: ['overlap'] }),
      ],
    }, [
      { id: 'w1', name: 'alpha', label: 'Boundary scanner', running: false, active: 0, completed: 1, total: 1 },
      { id: 'w2', name: 'beta', running: true, active: 0, completed: 0, total: 0 },
    ], t)!
    for (const width of [50, 120]) {
      const compiled = compileMayflyUiNode(panelNode, {
        components: fakeMayflyComponents(),
        colors: plainColors(),
        getViewport: () => ({ columns: width, rows: 24 }),
        screenMode: 'alternate',
        emit: () => {},
      })
      if (!compiled.ok) throw new Error(compiled.message)
      const rendered = plain(compiled.value.component.render(width)).join('\n')
      expect(rendered).toContain('Team state failed to load: oops')
      expect(rendered).toContain('Tasks')
      expect(rendered).toContain('Members')
      expect(rendered).toContain('Implement parser')
      expect(rendered).toContain('@alpha')
      expect(rendered).toContain('unassigned')
      expect(rendered).toContain('alpha')
      expect(rendered).toContain('beta')
      expect(rendered).toContain('idle · 1/1')
      expect(rendered).toContain('running')
      expect(rendered).not.toContain('0/0')
      expect(rendered).not.toContain('more')
      if (width === 120) {
        expect(rendered).toContain('[blocked]')
        expect(rendered).toContain('[scope conflict]')
        expect(rendered).toContain('Boundary scanner')
      }
    }
  })

  for (const { name, text } of ADVERSARIAL) {
    it(`survives ${name} at all scan widths in list, detail, and confirm states`, () => {
      const t1 = task({
        id: tid('t1'),
        subject: text,
        description: text,
        status: 'in_progress',
        blockedBy: [tid('t2')],
        writeScopes: [text],
        ownerId: sid('w1'),
        ownerName: text,
        writeScopeWarnings: [text],
      })
      const t2 = task({ id: tid('t2'), subject: text, status: 'pending' })
      const team: TeamProjection = { enabled: true, failure: text, tasks: [t1, t2] }
      const members = teamMembers(team, [{ id: 'w1', mode: 'continuable', name: text, label: `${text} role` }], { w1: { running: true } })
      for (const width of SCAN_WIDTHS) {
        const viewSurface = createRealSurface(teamPanel(team, members, t)!, width, { components: probeComponents() })
        try {
          expectLinesFit(`team-view/${name}`, viewSurface.render(), width)
        } finally {
          viewSurface.dispose()
        }
      }
      for (const detailMode of [false, true]) {
        for (const width of SCAN_WIDTHS) {
          const surface = createRealSurface(
            teamPanelModel({ team, members, mode: { root: true, enabled: true, confirmDisable: true } }, t, { focused: 'task:t1', detailMode }),
            width,
            { components: probeComponents() },
          )
          try {
            expectLinesFit(`team-${detailMode ? 'detail' : 'list'}/${name}`, surface.render(), width)
            if (!detailMode) {
              expectLinesFit(`team-confirm/${name}`, surface.press('t'), width)
            }
          } finally {
            surface.dispose()
          }
        }
      }
    })
  }
})
