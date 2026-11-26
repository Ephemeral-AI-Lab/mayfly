/** Redaction and volatile-field normalization for split Host/TUI E2E diagnostics. @module script/scenarios/split-redact */

/** Redact authenticated URLs and known token encodings from all stored diagnostics. */
export function redactSplitOutput(text, startupUrl) {
  let result = text
  if (startupUrl !== undefined) {
    const parsed = new URL(startupUrl)
    const secrets = [startupUrl, parsed.href, ...parsed.searchParams.getAll('token').flatMap(token => [token, encodeURIComponent(token), new URLSearchParams({ token }).toString().slice(6)])]
    for (const secret of [...new Set(secrets)].filter(Boolean).sort((a, b) => b.length - a.length)) result = result.replaceAll(secret, '<redacted>')
  }
  return result.replace(/([?&]token=)[^\s\u001b"'<>]+/giu, '$1<redacted>')
}

/** Normalize explicit machine-generated identifiers while preserving layout and styles. */
export function normalizeSplitGrid(grid) {
  return grid
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, 'xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx')
    .replace(/^(\| {2}Trace · session-)([0-9a-f-]{8,})…([ ]*)$/gmu, (_match, prefix, id, suffix) => `${prefix}${id.replace(/[0-9a-f]/gu, 'x')}…${suffix}`)
    .replace(/\bcmd-[0-9a-f]{8}-/gu, 'cmd-xxxxxxxx-')
}
