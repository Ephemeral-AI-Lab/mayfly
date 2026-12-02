/**
 * What a call to an MCP tool says, read from what the Harness keeps of it. The Harness has the tool's identity only as its
 * public name, and flattens a result to text (`structuredContent` does not reach the stream), so these read the name for
 * display and the text as JSON when it is. Nothing here decides anything but how a call reads. Pure.
 *
 * @module @ephemeral-ai/mayfly/transcript/tool-calls-mcp
 */

import { partialStrings } from './partial-json.ts'
import { ellipsize } from './present.ts'

/** Scalar arguments a line shows. */
const LINE_ARGUMENTS = 3

/** Characters of the arguments on a line, the separators included; the line's target gives way further when it must. */
const LINE_CHARS = 60

/** Characters of one argument's value on the row under a line. */
const ROW_VALUE_CHARS = 30

/** The hash the Harness appends to a public name it had to change to fit the provider's rules. */
const IDENTITY_HASH = /_[0-9a-f]{12}$/u

/** Built-in MCP resource tools that name their server in arguments rather than in a `mcp__` prefix. */
const MCP_RESOURCE_TOOLS = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])

/** Whether a tool name is one of the built-in MCP resource tools. */
export function isMcpResourceTool(name: string): boolean {
  return MCP_RESOURCE_TOOLS.has(name)
}

/** Strip the leading `MCP server: <name>` header from MCP resource tool output before JSON formatting. */
export function stripMcpResourcePrefix(text: string): string {
  return text.replace(/^MCP server: [^\n]*\r?\n/u, '')
}

/**
 * A public MCP tool name as a person reads it: `mcp__github__get_issue` is `get_issue` on `github`. Built-in MCP
 * resource tools take their server from arguments. A name the Harness had to cut may have lost the separator, and then
 * only the part it kept can be named. Display only: the name is never sent back.
 * @param name - the public name (`mcp__...` or an MCP resource tool).
 * @param serverArg - optional `server` argument for MCP resource tools.
 * @returns the tool, and its server when known.
 */
export function mcpNameOf(name: string, serverArg?: string): { readonly server?: string, readonly tool: string } {
  if (isMcpResourceTool(name)) {
    return serverArg !== undefined && serverArg !== '' ? { server: serverArg, tool: name } : { tool: name }
  }
  const rest = name.slice('mcp__'.length).replace(IDENTITY_HASH, '')
  const separator = rest.indexOf('__')
  return separator <= 0 || separator + 2 === rest.length ? { tool: rest } : { server: rest.slice(0, separator), tool: rest.slice(separator + 2) }
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Pretty-print a JSON object or array string with 2-space indentation, or `undefined` when not structured JSON. */
export function prettyJson(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined
  const value = parsed(trimmed)
  if (!Array.isArray(value) && !isRecord(value)) return undefined
  return JSON.stringify(value, null, 2)
}

const isScalar = (value: unknown): boolean => value === null || ['string', 'number', 'boolean'].includes(typeof value)

const oneLine = (text: string): string => text.replace(/\s+/gu, ' ').trim()

/** A string needs its quotes only when it could not be told from what surrounds it. */
function quoted(text: string): string {
  return /^[^\s,="]+$/u.test(text) ? text : JSON.stringify(text)
}

/** Concise inline placeholder for a nested array or object argument (`[2]`, `[]`, `{…}`, `{}`). */
function nestedHint(value: unknown): string {
  if (Array.isArray(value)) return value.length === 0 ? '[]' : `[${String(value.length)}]`
  return Object.keys(value as Record<string, unknown>).length === 0 ? '{}' : '{…}'
}

/** One value of an argument, within `chars`: a string by its text, anything else as its JSON. */
function valueText(value: unknown, chars: number): string {
  return typeof value === 'string' ? quoted(ellipsize(oneLine(value), chars)) : ellipsize(JSON.stringify(value), chars)
}

/**
 * What a call was given, for its line, compact detail row, and full formatted JSON block. A lone scalar reads as its
 * value; otherwise the line takes up to {@link LINE_ARGUMENTS} items (showing nested values as `key={…}` / `key=[N]`)
 * within {@link LINE_CHARS} and counts any omitted ones. Whenever any argument is omitted, nested, or clipped,
 * `fullArgs` preserves the complete pretty-printed JSON so expanded and approval views lose nothing.
 * @param text - the call's arguments, as JSON.
 * @param omitKeys - optional keys already surfaced elsewhere (e.g. `server` on MCP resource tools).
 * @returns the line's target, compact overflow row, and full formatted JSON when needed.
 */
export function mcpArguments(
  text: string,
  omitKeys?: ReadonlySet<string>,
): { readonly target?: string, readonly args?: string, readonly fullArgs?: string } {
  const whole = parsed(text)
  const record = isRecord(whole) ? whole : partialStrings(text).fields
  const entries = Object.entries(record).filter(([key]) => !omitKeys?.has(key))
  if (entries.length === 0) return {}
  const fullJson = (): string => JSON.stringify(omitKeys === undefined ? whole : Object.fromEntries(entries), null, 2)
  if (entries.length === 1 && isScalar(entries[0]![1])) {
    const value = entries[0]![1]
    const raw = typeof value === 'string' ? oneLine(value) : String(value)
    const clipped = typeof value === 'string' && raw.length > LINE_CHARS
    return {
      target: clipped ? ellipsize(raw, LINE_CHARS) : raw,
      ...(clipped && isRecord(whole) ? { fullArgs: fullJson() } : {}),
    }
  }
  const shown: string[] = []
  const leftDetails: (readonly [string, unknown])[] = []
  let omittedCount = 0
  let needsFull = false
  let used = 0
  for (const [key, value] of entries) {
    const scalar = isScalar(value)
    let pair: string | undefined
    if (shown.length < LINE_ARGUMENTS) {
      if (!scalar) {
        pair = `${key}=${nestedHint(value)}`
      } else {
        const budget = Math.max(1, LINE_CHARS - key.length - 3)
        pair = `${key}=${valueText(value, budget)}`
        if (typeof value === 'string' && oneLine(value).length > budget) needsFull = true
      }
    }
    if (pair === undefined || (shown.length > 0 && used + pair.length + 2 > LINE_CHARS)) {
      omittedCount += 1
      leftDetails.push([key, value])
      needsFull = true
    } else {
      shown.push(pair)
      used += pair.length + 2
      if (!scalar) {
        leftDetails.push([key, value])
        needsFull = true
      }
    }
  }
  const target = [...shown, ...omittedCount === 0 ? [] : [`+${String(omittedCount)}`]].join(', ')
  return {
    target,
    ...leftDetails.length === 0 ? {} : { args: leftDetails.map(([key, value]) => `${key}=${valueText(value, ROW_VALUE_CHARS)}`).join(' · ') },
    ...needsFull && isRecord(whole) ? { fullArgs: fullJson() } : {},
  }
}

/** A value inside a result, on one row: a list of scalars by its items, and anything else that nests as its JSON. */
function fieldText(value: unknown): string {
  if (typeof value === 'string') return oneLine(value)
  if (Array.isArray(value) && value.every(isScalar)) return value.join(', ')
  return JSON.stringify(value)
}

/** A list's item on one row: an object preserves key names (`key: value`) in the server's order. */
function itemText(item: unknown): string {
  if (!isRecord(item)) return fieldText(item)
  const entries = Object.entries(item)
  return entries.length === 0 ? '{}' : entries.map(([key, value]) => `${key}: ${fieldText(value)}`).join(' · ')
}

/**
 * A result that is JSON, as rows to read: a list has a row per item, and an object a row per field. A server's other text
 * stays as it is.
 * @param text - the result's text.
 * @returns the rows, and how many items a list holds; `undefined` when the text is not a JSON list or object.
 */
export function mcpResultRows(text: string): { readonly lines: readonly string[], readonly items?: number } | undefined {
  const value = parsed(text)
  if (Array.isArray(value)) return { lines: value.map(itemText), items: value.length }
  return isRecord(value) ? { lines: Object.entries(value).map(([key, field]) => `${key}: ${fieldText(field)}`) } : undefined
}
