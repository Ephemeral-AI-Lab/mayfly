/**
 * Transcript presenters for the four Swarm collaboration tools (`swarm`,
 * `post_message`, `read_board`, `swarm_wait`). Pure data formatting over raw
 * tool arguments and JSON outputs; renderers pass their own translator.
 *
 * @module @ephemeral-ai/mayfly/transcript/tool-calls-swarm
 */

import { sanitizePluginText } from '../core/plugin-view.ts'
import type { MayflyTranslate } from '../frontend/locale.ts'
import type { ProcessActivity } from '../frontend/models.ts'
import { partialStrings } from './partial-json.ts'
import { ellipsize } from './present.ts'

const TARGET_MAX = 80
const PREVIEW_MAX = 64

/** Formatted display fields for one Swarm collaboration tool call. */
export interface SwarmToolPresentation {
  readonly name: string
  readonly target?: string | undefined
  readonly outcome: readonly string[]
}

function parseJsonObject(raw: string | undefined): Record<string, unknown> | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

function readString(obj: Record<string, unknown> | undefined, fields: Readonly<Record<string, string>>, key: string): string | undefined {
  const fromJson = obj?.[key]
  if (typeof fromJson === 'string' && fromJson.trim() !== '') return fromJson.trim()
  const fromPartial = fields[key]
  return fromPartial !== undefined && fromPartial.trim() !== '' ? fromPartial.trim() : undefined
}

function readNumber(obj: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = obj?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function extractMentions(text: string): readonly string[] {
  const found: string[] = []
  const seen = new Set<string>()
  for (const match of text.matchAll(/(?:^|[\s(])@([a-z0-9][a-z0-9_-]*)/giu)) {
    const name = match[1]!.toLowerCase()
    if (!seen.has(name)) {
      seen.add(name)
      found.push(name)
    }
  }
  return found
}

function firstLinePreview(text: string, stripLeadingMentions = false): string | undefined {
  const raw = text.split(/\r?\n/u).map(part => part.trim()).find(part => part.length > 0)
  if (raw === undefined) return undefined
  const trimmed = stripLeadingMentions
    ? raw.replace(/^(?:@[a-z0-9][a-z0-9_-]*[\s,:—-]*)+/iu, '').trim() || raw
    : raw
  return ellipsize(sanitizePluginText(trimmed.replace(/\s+/gu, ' ')), PREVIEW_MAX)
}

function formatSwarmManage(
  args: Record<string, unknown> | undefined,
  fields: Readonly<Record<string, string>>,
  result: Record<string, unknown> | undefined,
): SwarmToolPresentation {
  const action = readString(args, fields, 'action')
  const name = action === undefined ? 'Swarm' : `Swarm ${action}`
  const outcome: string[] = []
  let target: string | undefined
  if (action === 'add') {
    const workerName = readString(args, fields, 'name')
    const tasks = Array.isArray(args?.['tasks']) ? args['tasks'].length : undefined
    const n = readNumber(args, 'n')
    const count = tasks !== undefined && tasks > 1 ? tasks : n !== undefined && n > 1 ? n : undefined
    const workspace = readString(args, fields, 'workspace')
    const base = workerName === undefined ? undefined : count === undefined ? workerName : `${workerName} ×${String(count)}`
    target = base === undefined ? workspace : workspace === undefined ? base : `${base} · ${workspace}`
    const seq = readNumber(result, 'boardSeq')
    if (seq !== undefined) outcome.push(`#${String(seq)}`)
  } else if (action === 'title') {
    target = readString(args, fields, 'title')
  } else if (action === 'kill') {
    target = readString(args, fields, 'name')
  } else if (action === 'model') {
    const member = readString(args, fields, 'name')
    const model = readString(args, fields, 'model')
    target = member !== undefined && model !== undefined ? `${member} → ${model}` : model ?? member
  }
  return {
    name,
    ...(target === undefined ? {} : { target: ellipsize(sanitizePluginText(target), TARGET_MAX) }),
    outcome,
  }
}

function formatPostMessage(
  args: Record<string, unknown> | undefined,
  fields: Readonly<Record<string, string>>,
  result: Record<string, unknown> | undefined,
): SwarmToolPresentation {
  const text = readString(args, fields, 'text') ?? ''
  const resultMentions = Array.isArray(result?.['mentions'])
    ? result['mentions'].filter((item): item is string => typeof item === 'string' && item !== '')
    : []
  const mentions = resultMentions.length > 0 ? resultMentions : extractMentions(text)
  const preview = firstLinePreview(text, mentions.length > 0)
  const target = mentions.length > 0
    ? `→ ${mentions.map(name => `@${name}`).join(' ')}`
    : preview
  const outcome: string[] = []
  const seq = readNumber(result, 'seq')
  if (seq !== undefined) outcome.push(`#${String(seq)}`)
  if (mentions.length > 0 && preview !== undefined) outcome.push(preview)
  return {
    name: 'Board post',
    ...(target === undefined ? {} : { target: ellipsize(sanitizePluginText(target), TARGET_MAX) }),
    outcome,
  }
}

function formatReadBoard(
  args: Record<string, unknown> | undefined,
  result: Record<string, unknown> | undefined,
  t: MayflyTranslate,
): SwarmToolPresentation {
  const since = readNumber(args, 'since')
  const target = since === undefined ? undefined : t('since #{seq}', { seq: since })
  const outcome: string[] = []
  if (Array.isArray(result?.['messages'])) {
    const count = result['messages'].length
    outcome.push(t(count === 1 ? '{count} message' : '{count} messages', { count }))
  }
  return { name: 'Board read', ...(target === undefined ? {} : { target }), outcome }
}

function formatSwarmWait(
  args: Record<string, unknown> | undefined,
  result: Record<string, unknown> | undefined,
  t: MayflyTranslate,
): SwarmToolPresentation {
  const since = readNumber(args, 'since')
  const target = since === undefined ? undefined : t('since #{seq}', { seq: since })
  const outcome: string[] = []
  if (result !== undefined) {
    const woke = typeof result['woke'] === 'string' ? result['woke'] : undefined
    const messages = Array.isArray(result['messages']) ? result['messages'].length : 0
    if (woke === 'quiescent' && messages === 0) {
      outcome.push(t('quiescent'))
    } else if (messages > 0) {
      outcome.push(t('{count} new', { count: messages }))
    }
    const headSeq = readNumber(result, 'headSeq')
    if (headSeq !== undefined) outcome.push(`#${String(headSeq)}`)
  }
  return { name: 'Board wait', ...(target === undefined ? {} : { target }), outcome }
}

/**
 * Format one Swarm collaboration tool call (`swarm`, `post_message`, `read_board`, `swarm_wait`).
 * Returns `undefined` for non-Swarm activities.
 */
export function swarmToolPresentation(
  activity: ProcessActivity,
  rawArgs: string,
  resultText: string | undefined,
  ok: boolean,
  t: MayflyTranslate,
): SwarmToolPresentation | undefined {
  if (activity !== 'swarm' && activity !== 'swarmBoard' && activity !== 'swarmRead' && activity !== 'swarmWait') {
    return undefined
  }
  const args = parseJsonObject(rawArgs)
  const fields = partialStrings(rawArgs).fields
  const result = ok ? parseJsonObject(resultText) : undefined
  switch (activity) {
    case 'swarm': return formatSwarmManage(args, fields, result)
    case 'swarmBoard': return formatPostMessage(args, fields, result)
    case 'swarmRead': return formatReadBoard(args, result, t)
    case 'swarmWait': return formatSwarmWait(args, result, t)
  }
}
