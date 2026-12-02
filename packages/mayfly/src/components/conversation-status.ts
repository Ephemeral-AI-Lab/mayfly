/** Shared top-rule identity title and execution-mode badges for the editor chrome. @module components/conversation-status */
import type { MayflyInlineSpan, MayflyTranslate } from '@ephemeral-ai/mayfly-ui'

/** Active execution modes shown at the left of the editor top rule when enabled. */
export interface EditorRuleModes {
  readonly plan?: 'plan' | 'plan…' | undefined
  readonly yolo?: boolean | undefined
}

/** Displayed conversation or Swarm member identity anchored at the right of the editor top rule. */
export interface EditorRuleIdentity {
  readonly label: string
  /** Optional subtle role annotation (e.g. `worker`, `helper`). */
  readonly role?: string | undefined
}

/**
 * Format the right-anchored editor top-rule title (`@coordinator · Auth refactor`, `@auth-impl (worker) · wt:auth-1`,
 * or plain conversation title). Identity leads so `titleCut: 'end'` elides long titles before identity at narrow widths.
 */
export function buildEditorRuleTitle(
  identity: EditorRuleIdentity | undefined,
  title: string | undefined,
): string | undefined {
  const cleanTitle = title?.replace(/\s+/gu, ' ').trim() || undefined
  const label = identity?.label.trim() ?? ''
  if (label === '') return cleanTitle
  const role = identity?.role?.trim() ?? ''
  const head = role === '' ? label : `${label} (${role})`
  const plainLabel = label.startsWith('@') ? label.slice(1) : label
  if (cleanTitle === undefined || cleanTitle === label || cleanTitle === plainLabel) return head
  return `${head} · ${cleanTitle}`
}

/** Build the ordered left-side execution-mode badges for the editor frame (empty in normal mode). */
export function buildEditorRuleBadges(
  modes: EditorRuleModes | undefined,
  t: MayflyTranslate,
): readonly MayflyInlineSpan[] {
  const badges: MayflyInlineSpan[] = []
  if (modes?.plan !== undefined) {
    badges.push({ text: t(modes.plan), tone: 'accent' })
  }
  if (modes?.yolo === true) {
    badges.push({ text: t('yolo'), tone: 'warning' })
  }
  return badges
}
