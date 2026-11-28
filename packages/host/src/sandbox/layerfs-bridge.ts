/**
 * LayerFS 2.0 sandbox bridge using short Node ESM RPC scripts over stdin JSON.
 * Enforces private Mount Namespace isolation, `machine = 'native'`, `0700`
 * `LAYERFS_HOME`, explicit `XDG_CACHE_HOME`, `<sandbox>:<name>` workspace keys,
 * and mandatory `await lfs.close()` cleanup.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/layerfs-bridge
 */

import type {
  LayerFsBranchSummary,
  LayerFsCommitSummary,
  LayerFsConflictFile,
  LayerFsMergeOutcome,
  LayerFsPublishOutcome,
  SandboxExecRequest,
  SandboxExecResult,
} from './contracts.ts'

export const DEFAULT_LAYERFS_HOME = '/var/lib/mayfly/storage/layerfs-home'
export const DEFAULT_LAYERFS_CACHE_DIR = '/var/lib/layerfs/cache'
export const DEFAULT_LAYERFS_SDK_PATH = '/opt/layerfs/sdk/node/src/index.js'
export const DEFAULT_LAYERFS_STORE_NAME = 'mayfly'
export const DEFAULT_LAYERFS_PROJECT_NAME = 'workspace'
export const DEFAULT_LAYERFS_SANDBOX_NAME = 'main'
export const MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS = 60_000
export const DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS = 90_000
export const DEFAULT_LAYERFS_TIMEOUT_MS = 30_000
export const DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS = 600_000
export const LAYERFS_RESULT_SENTINEL = '__MAYFLY_LAYERFS_RESULT__:'

const SECRET_KEY_PATTERN = /(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|password|passwd|credential|authorization|private[_-]?key|bearer)/iu

/** Callback used by LayerFsBridge to execute commands inside a cloud sandbox. */
export type LayerFsExecCallback = (req: SandboxExecRequest) => Promise<SandboxExecResult>

/** Configuration for LayerFsBridge. */
export interface LayerFsBridgeConfig {
  readonly home?: string
  readonly cacheDir?: string
  readonly sdkPath?: string
  readonly storeName?: string
  readonly projectName?: string
  readonly sandboxName?: string
  readonly firstSandboxCreateTimeoutMs?: number
  readonly defaultTimeoutMs?: number
}

/** Stable error codes produced by LayerFsBridge. */
export type LayerFsErrorCode =
  | 'INVALID_INPUT'
  | 'CONFLICT'
  | 'HEAD_MOVED'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'EXEC_FAILED'
  | 'PROTOCOL_ERROR'
  | 'ABORTED'
  | 'TIMEOUT'

/** Typed error raised by LayerFsBridge operations. */
export class LayerFsBridgeError extends Error {
  readonly code: LayerFsErrorCode
  readonly detail?: unknown

  constructor(code: LayerFsErrorCode, message: string, options?: { readonly cause?: unknown, readonly detail?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause })
    this.name = 'LayerFsBridgeError'
    this.code = code
    if (options?.detail !== undefined) {
      this.detail = options.detail
    }
  }
}

/** Target scope for file operations: either a LayerFS branch or a mounted workspace. */
export type LayerFsFileScope =
  | { readonly branch: string }
  | { readonly workspaceKey: string }

/** Result of idempotent LayerFS initialization. */
export interface LayerFsInitResult {
  readonly storeName: string
  readonly projectRef: string
  readonly sandboxName: string
  readonly machine: 'native'
  readonly initialized: boolean
}

/** Result of listing branches and optional per-branch commit history. */
export interface LayerFsBranchListResult {
  readonly branches: readonly LayerFsBranchSummary[]
  readonly commits?: Readonly<Record<string, readonly LayerFsCommitSummary[]>>
}

/** Result of diffing two LayerFS branches. */
export interface LayerFsDiffResult {
  readonly from: string
  readonly to: string
  readonly path?: string
  readonly files: readonly { readonly path: string, readonly status: string }[]
  readonly patch: string
}

/** Result of rewinding a branch head to a prior commit. */
export interface LayerFsRewindResult {
  readonly branch: string
  readonly commitId: string
}

/** Metadata returned when mounting a LayerFS workspace inside the sandbox. */
export interface LayerFsWorkspaceMount {
  readonly workspaceKey: string
  readonly sandboxName: string
  readonly workspaceName: string
  readonly branch: string
  readonly mountPath: string
}

/** Options for executing a command inside a LayerFS workspace namespace. */
export interface LayerFsWorkspaceExecOptions {
  readonly cwd?: string
  readonly env?: Readonly<Record<string, string>>
  readonly stdin?: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

/** Metadata for a file or directory inside a LayerFS branch or workspace. */
export interface LayerFsFileStat {
  readonly type: 'file' | 'directory' | 'symlink' | 'other'
  readonly size: number
  readonly dev: number
  readonly ino: number
  readonly mtimeNs: string
  readonly ctimeNs: string
  readonly mode?: number
}

/** Directory listing entry from LayerFS. */
export interface LayerFsDirEntry {
  readonly name: string
  readonly type: 'file' | 'directory' | 'other'
  readonly size?: number
  readonly version?: string
}

/** Options for reading file content through LayerFsBridge. */
export interface LayerFsFileReadOptions {
  readonly encoding?: 'utf8' | 'base64'
  readonly offset?: number
  readonly length?: number
  readonly maxBytes?: number
  readonly followSymlinks?: boolean
  readonly signal?: AbortSignal
}

/** File read response from LayerFsBridge. */
export interface LayerFsFileReadResult {
  readonly content: string
  readonly encoding: 'utf8' | 'base64'
  readonly size: number
  readonly stat?: LayerFsFileStat
}

/** Options for writing file content through LayerFsBridge. */
export interface LayerFsFileWriteOptions {
  readonly encoding?: 'utf8' | 'base64'
  readonly createOnly?: boolean
  readonly mode?: number
  readonly signal?: AbortSignal
}

/** File write response from LayerFsBridge. */
export interface LayerFsFileWriteResult {
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for editing file text through LayerFsBridge. */
export interface LayerFsFileEditOptions {
  readonly replaceAll?: boolean
  readonly signal?: AbortSignal
}

/** File edit response from LayerFsBridge. */
export interface LayerFsFileEditResult {
  readonly replacements: number
  readonly stat?: LayerFsFileStat
  readonly commitId?: string | null
}

/** Options for merging two LayerFS branches. */
export interface LayerFsBranchMergeOptions {
  readonly into?: string
  readonly signal?: AbortSignal
}

/** Build the required LayerFS environment variables for every sandbox command. */
export function buildLayerFsEnv(
  home: string = DEFAULT_LAYERFS_HOME,
  cacheDir: string = DEFAULT_LAYERFS_CACHE_DIR,
): Readonly<Record<string, string>> {
  return {
    LAYERFS_HOME: home,
    XDG_CACHE_HOME: cacheDir,
  }
}

/** Format a canonical `<sandbox>:<name>` workspace key. */
export function formatWorkspaceKey(sandboxName: string, workspaceName: string): string {
  const sbx = sandboxName.trim()
  const ws = workspaceName.trim()
  if (sbx === '' || ws === '' || sbx.includes(':') || ws.includes(':')) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `Invalid LayerFS workspace key parts: sandbox="${sandboxName}", workspace="${workspaceName}"`,
    )
  }
  return `${sbx}:${ws}`
}

/** Validate that a workspace key strictly matches `<sandbox>:<name>`. */
export function assertWorkspaceKey(workspaceKey: string): string {
  const separator = workspaceKey.indexOf(':')
  if (
    separator <= 0
    || separator === workspaceKey.length - 1
    || workspaceKey.indexOf(':', separator + 1) !== -1
  ) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `LayerFS workspace key must be formatted as "<sandbox>:<name>", received "${workspaceKey}"`,
    )
  }
  return workspaceKey
}

/** Recursively detect any credential- or secret-shaped object key. */
export function hasSecretField(value: unknown, path: string = ''): string | undefined {
  if (value === null || value === undefined || typeof value !== 'object') return undefined
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = hasSecretField(value[i], `${path}[${String(i)}]`)
      if (hit !== undefined) return hit
    }
    return undefined
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = path === '' ? key : `${path}.${key}`
    if (SECRET_KEY_PATTERN.test(key)) return nextPath
    const hit = hasSecretField(entry, nextPath)
    if (hit !== undefined) return hit
  }
  return undefined
}

/** Throw INVALID_INPUT if an object tree carries any secret-shaped parameter keys. */
export function assertNoSecretFields(value: unknown, context: string = 'LayerFS RPC payload'): void {
  const hit = hasSecretField(value)
  if (hit !== undefined) {
    throw new LayerFsBridgeError(
      'INVALID_INPUT',
      `Refused to forward sensitive field "${hit}" in ${context}`,
    )
  }
}

/** Parse structured LayerFS `Conflict` error detail into `LayerFsConflictFile[]`. */
export function parseLayerFsConflict(errorPayload: Readonly<Record<string, unknown>>): readonly LayerFsConflictFile[] {
  const detail = errorPayload['detail']
  const rawConflicts = (
    typeof detail === 'object'
    && detail !== null
    && Array.isArray((detail as Record<string, unknown>)['conflicts'])
  )
    ? (detail as Record<string, unknown>)['conflicts'] as unknown[]
    : []

  const files: LayerFsConflictFile[] = []
  for (const item of rawConflicts) {
    if (typeof item !== 'object' || item === null) continue
    const rec = item as Record<string, unknown>
    const path = typeof rec['path'] === 'string' ? rec['path'] : ''
    if (path === '') continue
    const hunks = Array.isArray(rec['hunks']) ? rec['hunks'] : []
    const firstHunk = hunks.length > 0 && typeof hunks[0] === 'object' && hunks[0] !== null
      ? hunks[0] as Record<string, unknown>
      : undefined
    const line = typeof firstHunk?.['line'] === 'number'
      ? firstHunk['line']
      : (typeof rec['line'] === 'number' ? rec['line'] : undefined)
    const ours = Array.isArray(firstHunk?.['ours'])
      ? firstHunk['ours'].filter((v): v is string => typeof v === 'string')
      : (Array.isArray(rec['ours']) ? rec['ours'].filter((v): v is string => typeof v === 'string') : undefined)
    const theirs = Array.isArray(firstHunk?.['theirs'])
      ? firstHunk['theirs'].filter((v): v is string => typeof v === 'string')
      : (Array.isArray(rec['theirs']) ? rec['theirs'].filter((v): v is string => typeof v === 'string') : undefined)
    const kind = typeof rec['kind'] === 'string' ? rec['kind'] : undefined
    files.push({
      path,
      ...(line === undefined ? {} : { line }),
      ...(ours === undefined ? {} : { ours }),
      ...(theirs === undefined ? {} : { theirs }),
      ...(kind === undefined ? {} : { detail: kind }),
    })
  }
  return files
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mapRpcErrorCode(rawCode: unknown): LayerFsErrorCode {
  if (rawCode === 'Conflict') return 'CONFLICT'
  if (rawCode === 'HeadMoved') return 'HEAD_MOVED'
  if (rawCode === 'NotFound' || rawCode === 'NoSuchPath') return 'NOT_FOUND'
  if (rawCode === 'Unauthorized') return 'UNAUTHORIZED'
  if (rawCode === 'InvalidInput') return 'INVALID_INPUT'
  return 'EXEC_FAILED'
}

const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/u

function sanitizeBranchToken(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9-]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 16)
  return cleaned === '' ? 'b' : cleaned
}

/** Build a single POSIX-safe shell command string for `lfs.workspace.exec(ws, command)`. */
export function buildWorkspaceShellCommand(
  command: string | readonly string[],
  options: {
    readonly cwd?: string
    readonly env?: Readonly<Record<string, string>>
    readonly stdin?: string
  } = {},
): string {
  const prefixes: string[] = []
  if (options.cwd !== undefined) {
    prefixes.push(`cd ${posixSingleQuote(options.cwd)}`)
  }
  if (options.env !== undefined) {
    const exports: string[] = []
    for (const [key, val] of Object.entries(options.env)) {
      if (!VALID_ENV_KEY_RE.test(key)) {
        throw new LayerFsBridgeError('INVALID_INPUT', `Invalid environment variable name "${key}"`)
      }
      exports.push(`${key}=${posixSingleQuote(val)}`)
    }
    if (exports.length > 0) {
      prefixes.push(`export ${exports.join(' ')}`)
    }
  }
  const cmdPart = typeof command === 'string'
    ? command
    : command.map(arg => posixSingleQuote(arg)).join(' ')
  const body = prefixes.length > 0 ? `${prefixes.join(' && ')} && ${cmdPart}` : cmdPart
  if (options.stdin === undefined) return body
  const encoded = Buffer.from(options.stdin, 'utf8').toString('base64')
  return `printf '%s' ${posixSingleQuote(encoded)} | base64 -d | ( ${body} )`
}

/**
 * Constant ESM driver script executed inside the sandbox via `node --input-type=module`.
 * Every parameter is passed through stdin JSON to eliminate shell injection, and
 * `await lfs.close()` always runs in `finally` to prevent hung SQLite/daemon handles.
 */
const LAYERFS_RPC_SCRIPT = [
  'import { mkdirSync, readFileSync } from "node:fs";',
  'const SENTINEL = "__MAYFLY_LAYERFS_RESULT__:";',
  'const replacer = (_, v) => typeof v === "bigint" ? Number(v) : v;',
  'const emit = (payload) => process.stdout.write(SENTINEL + JSON.stringify(payload, replacer) + "\\n");',
  'const payload = JSON.parse(readFileSync(0, "utf8"));',
  'const mod = await import(payload.sdkPath);',
  'const lfs = mod.default ?? mod;',
  'const p = payload.params ?? {};',
  'const isAlreadyExists = (err) => Boolean(err && (err.code === "Exists" || err.code === "NameTaken" || err.code === "AlreadyExists" || /already exists/i.test(String(err.message ?? ""))));',
  'const sq = (v) => "\'" + String(v).replace(/\'/g, "\'\\\\\'\'") + "\'";',
  'const ensureParentDirs = async (projectRef, branch, filePath) => {',
  '  const parts = String(filePath).replace(/^\\/+/, "").split("/").slice(0, -1);',
  '  let cur = "";',
  '  for (const seg of parts) {',
  '    if (!seg) continue;',
  '    cur += "/" + seg;',
  '    try { await lfs.file.mkdir(projectRef, branch, cur); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '  }',
  '};',
  'const workspaceNodeScript = `',
  'import fs from "node:fs/promises";',
  'import path from "node:path";',
  'const req = JSON.parse(await new Promise((res, rej) => {',
  '  let buf = ""; process.stdin.setEncoding("utf8");',
  '  process.stdin.on("data", c => { buf += c; });',
  '  process.stdin.on("end", () => res(buf));',
  '  process.stdin.on("error", rej);',
  '}));',
  'const statObj = async (fp, follow) => {',
  '  try {',
  '    const st = follow ? await fs.stat(fp, { bigint: true }) : await fs.lstat(fp, { bigint: true });',
  '    const type = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";',
  '    return { type, size: Number(st.size), dev: Number(st.dev), ino: Number(st.ino), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs), mode: Number(st.mode) };',
  '  } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return null; throw e; }',
  '};',
  'let out = null;',
  'if (req.op === "stat") {',
  '  out = await statObj(req.filePath, req.followSymlinks !== false);',
  '} else if (req.op === "list") {',
  '  const entries = await fs.readdir(req.filePath, { withFileTypes: true });',
  '  out = [];',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) {',
  '      out.push({ name: e.name, type: "other" });',
  '      continue;',
  '    }',
  '    const full = path.join(req.filePath, e.name);',
  '    const st = await statObj(full, false);',
  '    out.push({ name: e.name, type: st ? (st.type === "symlink" ? "other" : st.type) : "other", ...(st ? { size: st.size } : {}) });',
  '  }',
  '  out.sort((a, b) => a.name.localeCompare(b.name));',
  '} else if (req.op === "read") {',
  '  const st = await statObj(req.filePath, req.followSymlinks !== false);',
  '  if (!st) { const e = new Error("ENOENT"); e.code = "ENOENT"; throw e; }',
  '  if (st.type === "symlink") { const e = new Error("ELOOP"); e.code = "ELOOP"; throw e; }',
  '  if (st.type !== "file") { const e = new Error("EISDIR"); e.code = "EISDIR"; throw e; }',
  '  if (req.maxBytes !== undefined && st.size > req.maxBytes) { const e = new Error("FS_TOO_LARGE"); e.code = "FS_TOO_LARGE"; throw e; }',
  '  let buf;',
  '  if (req.offset !== undefined || req.length !== undefined) {',
  '    const fh = await fs.open(req.filePath, "r");',
  '    try {',
  '      const offset = req.offset ?? 0;',
  '      const len = Math.max(0, Math.min(req.length ?? st.size, Math.max(0, st.size - offset)));',
  '      buf = Buffer.alloc(len);',
  '      if (len > 0) { const r = await fh.read(buf, 0, len, offset); buf = buf.subarray(0, r.bytesRead); }',
  '    } finally { await fh.close(); }',
  '  } else { buf = await fs.readFile(req.filePath); }',
  '  const enc = req.encoding === "base64" ? "base64" : "utf8";',
  '  out = { content: buf.toString(enc), encoding: enc, size: st.size, stat: st };',
  '} else if (req.op === "write") {',
  '  await fs.mkdir(path.dirname(req.filePath), { recursive: true });',
  '  const buf = Buffer.from(req.content, req.encoding === "base64" ? "base64" : "utf8");',
  '  if (req.createOnly) {',
  '    const fh = await fs.open(req.filePath, "wx", req.mode ?? 0o644);',
  '    try { await fh.writeFile(buf); } finally { await fh.close(); }',
  '  } else {',
  '    const tmp = req.filePath + ".mayfly-tmp-" + process.pid + "-" + Date.now();',
  '    await fs.writeFile(tmp, buf, req.mode ? { mode: req.mode } : undefined);',
  '    await fs.rename(tmp, req.filePath);',
  '  }',
  '  out = { stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "edit") {',
  '  const raw = await fs.readFile(req.filePath, "utf8");',
  '  const parts = raw.split(req.oldString);',
  '  const count = parts.length - 1;',
  '  if (count === 0) { const e = new Error("FS_EDIT_NOT_FOUND"); e.code = "FS_EDIT_NOT_FOUND"; throw e; }',
  '  if (!req.replaceAll && count > 1) { const e = new Error("FS_AMBIGUOUS_EDIT"); e.code = "FS_AMBIGUOUS_EDIT"; throw e; }',
  '  const next = req.replaceAll ? parts.join(req.newString) : raw.replace(req.oldString, req.newString);',
  '  const tmp = req.filePath + ".mayfly-tmp-" + process.pid + "-" + Date.now();',
  '  await fs.writeFile(tmp, next, "utf8");',
  '  await fs.rename(tmp, req.filePath);',
  '  out = { replacements: req.replaceAll ? count : 1, stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "delete") {',
  '  await fs.unlink(req.filePath);',
  '  out = { deleted: true };',
  '} else if (req.op === "move") {',
  '  await fs.mkdir(path.dirname(req.toPath), { recursive: true });',
  '  await fs.rename(req.fromPath, req.toPath);',
  '  out = { moved: true };',
  '}',
  'process.stdout.write(JSON.stringify(out));',
  '`;',
  'try {',
  '  let result = null;',
  '  switch (payload.action) {',
  '    case "ensureInitialized": {',
  '      mkdirSync(p.seedDir, { recursive: true });',
  '      try { await lfs.store.create(p.storeName); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      try { await lfs.project.init(p.projectRef, p.seedDir); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      try { await lfs.sandbox.create(p.projectRef, p.sandboxName, "native"); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      result = { storeName: p.storeName, projectRef: p.projectRef, sandboxName: p.sandboxName, machine: "native", initialized: true };',
  '      break;',
  '    }',
  '    case "branchFork": result = await lfs.branch.fork(p.projectRef, p.name, p.from ?? "main", p.fromCommit ?? null); break;',
  '    case "branchList": {',
  '      const branches = [];',
  '      let bPos;',
  '      for (let guard = 0; guard < 200; guard += 1) {',
  '        const listed = bPos === undefined ? await lfs.branch.list(p.projectRef) : await lfs.branch.list(p.projectRef, { page_pos: bPos });',
  '        const pageBranches = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed?.branches) ? listed.branches : []));',
  '        branches.push(...pageBranches);',
  '        if (!listed || Array.isArray(listed) || listed.has_more !== true || listed.next_page_pos == null || listed.next_page_pos === bPos) break;',
  '        bPos = listed.next_page_pos;',
  '      }',
  '      const commits = p.includeCommits ? {} : undefined;',
  '      if (p.includeCommits) {',
  '        const listFn = typeof lfs.branch.commits === "function" ? lfs.branch.commits : lfs.commit.list;',
  '        for (const b of branches) {',
  '          const bName = b.name ?? b.branch;',
  '          if (!bName) continue;',
  '          const allCommits = [];',
  '          let cPos;',
  '          let cPage = 1;',
  '          for (let guard = 0; guard < 50; guard += 1) {',
  '            const cOpts = cPos !== undefined ? { page_pos: cPos } : (cPage > 1 ? { page: cPage } : undefined);',
  '            const cl = cOpts === undefined ? await listFn(p.projectRef, bName) : await listFn(p.projectRef, bName, cOpts);',
  '            const cItems = Array.isArray(cl) ? cl : (Array.isArray(cl?.items) ? cl.items : []);',
  '            allCommits.push(...cItems);',
  '            if (!cl || Array.isArray(cl) || cl.has_more !== true) break;',
  '            if (cl.next_page_pos != null && cl.next_page_pos !== cPos) { cPos = cl.next_page_pos; }',
  '            else if (cl.next_page != null && cl.next_page !== cPage) { cPage = cl.next_page; }',
  '            else { break; }',
  '          }',
  '          commits[bName] = allCommits;',
  '        }',
  '      }',
  '      result = { branches, ...(commits ? { commits } : {}) };',
  '      break;',
  '    }',
  '    case "branchDiff": {',
  '      const allItems = [];',
  '      let lastPage = null;',
  '      let cursor;',
  '      let pagePos;',
  '      for (let guard = 0; guard < 2000; guard += 1) {',
  '        const opts = {};',
  '        if (p.path) opts.path_prefix = p.path;',
  '        if (cursor !== undefined) opts.cursor = cursor;',
  '        else if (pagePos !== undefined) opts.page_pos = pagePos;',
  '        const page = Object.keys(opts).length > 0 ? await lfs.branch.diff(p.projectRef, p.from, p.to, opts) : await lfs.branch.diff(p.projectRef, p.from, p.to);',
  '        lastPage = page;',
  '        if (typeof page === "string" || page === null || page === undefined) { result = page; break; }',
  '        const pageItems = Array.isArray(page.items) ? page.items : (Array.isArray(page.files) ? page.files : []);',
  '        allItems.push(...pageItems);',
  '        if (page.has_more !== true) { result = { ...page, items: allItems }; break; }',
  '        const nextCursor = typeof page.next_cursor === "string" && page.next_cursor.length > 0 ? page.next_cursor : undefined;',
  '        const nextPos = page.next_page_pos ?? undefined;',
  '        if (nextCursor !== undefined && nextCursor !== cursor) { cursor = nextCursor; pagePos = undefined; }',
  '        else if (nextPos !== undefined && nextPos !== pagePos) { pagePos = nextPos; cursor = undefined; }',
  '        else { result = { ...page, items: allItems }; break; }',
  '      }',
  '      if (result === null && lastPage !== null && typeof lastPage === "object") { result = { ...lastPage, items: allItems }; }',
  '      break;',
  '    }',
  '    case "branchMerge": result = await lfs.branch.merge(p.projectRef, p.into, p.source, p.target); break;',
  '    case "branchPublish": {',
  '      const opts = {};',
  '      if (p.expectedBase !== undefined) opts.expected_base = p.expectedBase;',
  '      if (p.expectedHead !== undefined) opts.expected_head = p.expectedHead;',
  '      result = await lfs.branch.publish(p.projectRef, p.branch, opts);',
  '      break;',
  '    }',
  '    case "branchRewind": {',
  '      if (typeof lfs.branch.rewind === "function") {',
  '        result = await lfs.branch.rewind(p.projectRef, p.branch, p.toCommit);',
  '      } else {',
  '        result = await lfs.branch.fork(p.projectRef, p.rewoundBranch, p.branch, p.toCommit);',
  '      }',
  '      break;',
  '    }',
  '    case "workspaceMount": result = await lfs.workspace.mount(p.sandboxName, p.branch, { name: p.workspaceName }); break;',
  '    case "workspaceUnmount": result = await lfs.workspace.unmount(p.workspaceKey); break;',
  '    case "workspaceCommit": result = await lfs.workspace.commit(p.workspaceKey, p.message ? { message: p.message } : undefined); break;',
  '    case "workspaceExec": result = await lfs.workspace.exec(p.workspaceKey, p.shellCommand); break;',
  '    case "workspaceFileOp": {',
  '      const b64 = Buffer.from(JSON.stringify(p.opPayload), "utf8").toString("base64");',
  '      const cmd = "printf \'%s\' " + sq(b64) + " | base64 -d | node --input-type=module -e " + sq(workspaceNodeScript);',
  '      const execRes = await lfs.workspace.exec(p.workspaceKey, cmd);',
  '      const exitCode = execRes.exit_code ?? execRes.exitCode ?? 0;',
  '      if (exitCode !== 0) { const err = new Error(execRes.stderr || "workspace file op failed"); err.code = "ExecFailed"; throw err; }',
  '      result = JSON.parse(execRes.stdout || "null");',
  '      break;',
  '    }',
  '    case "fileRead": {',
  '      const raw = await lfs.file.read(p.projectRef, p.branch, p.filePath);',
  '      if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {',
  '        const b = Buffer.from(raw);',
  '        result = { content: b.toString("base64"), encoding: "base64", size: b.byteLength };',
  '      } else if (raw && typeof raw === "object" && (Buffer.isBuffer(raw.bytes) || raw.bytes instanceof Uint8Array || Buffer.isBuffer(raw.data) || raw.data instanceof Uint8Array || Buffer.isBuffer(raw.content) || raw.content instanceof Uint8Array)) {',
  '        const b = Buffer.from(raw.bytes ?? raw.data ?? raw.content);',
  '        result = { ...raw, content: b.toString("base64"), encoding: "base64", size: b.byteLength };',
  '      } else {',
  '        result = raw;',
  '      }',
  '      break;',
  '    }',
  '    case "fileWrite": {',
  '      await ensureParentDirs(p.projectRef, p.branch, p.filePath);',
  '      result = await lfs.file.write(p.projectRef, p.branch, p.filePath, p.content);',
  '      break;',
  '    }',
  '    case "fileEdit": {',
  '      if (p.replaceAll) {',
  '        const cur = await lfs.file.read(p.projectRef, p.branch, p.filePath);',
  '        const text = typeof cur === "string" ? cur : String(cur?.text ?? cur?.content ?? "");',
  '        const parts = text.split(p.oldString);',
  '        if (parts.length <= 1) { const e = new Error("FS_EDIT_NOT_FOUND"); e.code = "FS_EDIT_NOT_FOUND"; throw e; }',
  '        const written = await lfs.file.write(p.projectRef, p.branch, p.filePath, parts.join(p.newString));',
  '        result = { ...written, replacements: parts.length - 1 };',
  '      } else {',
  '        result = await lfs.file.edit(p.projectRef, p.branch, p.filePath, { old: p.oldString, new: p.newString });',
  '      }',
  '      break;',
  '    }',
  '    case "fileStat": result = await lfs.file.stat(p.projectRef, p.branch, p.filePath); break;',
  '    case "fileList": {',
  '      const allItems = [];',
  '      let fPos;',
  '      for (let guard = 0; guard < 2000; guard += 1) {',
  '        const page = fPos === undefined ? await lfs.file.list(p.projectRef, p.branch, p.filePath) : await lfs.file.list(p.projectRef, p.branch, p.filePath, { page_pos: fPos });',
  '        const pageItems = Array.isArray(page) ? page : (Array.isArray(page?.items) ? page.items : []);',
  '        allItems.push(...pageItems);',
  '        if (!page || Array.isArray(page) || page.has_more !== true || page.next_page_pos == null || page.next_page_pos === fPos) break;',
  '        fPos = page.next_page_pos;',
  '      }',
  '      result = { items: allItems };',
  '      break;',
  '    }',
  '    case "fileDelete": result = await lfs.file.rm(p.projectRef, p.branch, p.filePath); break;',
  '    case "fileMove": result = await lfs.file.mv(p.projectRef, p.branch, p.fromPath, p.toPath); break;',
  '    default: { const err = new Error("Unknown action: " + String(payload.action)); err.code = "InvalidInput"; throw err; }',
  '  }',
  '  emit({ ok: true, result });',
  '} catch (err) {',
  '  emit({ ok: false, error: { code: err?.code ?? "ExecFailed", message: err?.message ?? String(err), detail: err?.detail } });',
  '} finally {',
  '  await lfs.close();',
  '}',
].join('\n')

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`
}

const NODE_RPC_COMMAND = `node --input-type=module -e ${posixSingleQuote(LAYERFS_RPC_SCRIPT)}`
const PREPARE_HOME_COMMAND = 'install -d -m 0700 "$LAYERFS_HOME" && chmod 0700 "$LAYERFS_HOME" && install -d -m 0755 "$XDG_CACHE_HOME"'

interface RpcEnvelope {
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: Readonly<Record<string, unknown>>
}

function parseSentinelOutput(stdout: string): RpcEnvelope {
  const lines = stdout.split(/\r?\n/u)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line !== undefined && line.startsWith(LAYERFS_RESULT_SENTINEL)) {
      const jsonText = line.slice(LAYERFS_RESULT_SENTINEL.length)
      try {
        const parsed: unknown = JSON.parse(jsonText)
        if (isRecord(parsed) && typeof parsed['ok'] === 'boolean') {
          return parsed as unknown as RpcEnvelope
        }
      } catch (cause) {
        throw new LayerFsBridgeError('PROTOCOL_ERROR', 'Malformed LayerFS JSON sentinel response', { cause })
      }
    }
  }
  throw new LayerFsBridgeError('PROTOCOL_ERROR', 'Missing LayerFS result sentinel in sandbox stdout')
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

function optionalSignal(signal?: AbortSignal): { readonly signal?: AbortSignal } {
  return signal === undefined ? {} : { signal }
}

function normalizeBranchDiffPath(rawPath: string | undefined): string | undefined {
  if (rawPath === undefined) return undefined
  const trimmed = rawPath.trim()
  if (trimmed === '') return undefined
  const segments: string[] = []
  for (const segment of trimmed.split('/')) {
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      throw new LayerFsBridgeError(
        'INVALID_INPUT',
        `Invalid LayerFS branchDiff path "${rawPath}": parent directory ("..") segments are not allowed`,
      )
    }
    segments.push(segment)
  }
  return segments.length === 0 ? undefined : `/${segments.join('/')}`
}

function normalizeBranchSummary(raw: unknown, fallbackName = ''): LayerFsBranchSummary {
  const rec = isRecord(raw) ? raw : {}
  const name = asString(rec['name'] ?? rec['branch'], fallbackName)
  const isMain = typeof rec['isMain'] === 'boolean' ? rec['isMain'] : name === 'main'
  const dirty = typeof rec['dirty'] === 'boolean' ? rec['dirty'] : undefined
  const savedHead = isRecord(rec['saved_head']) ? rec['saved_head']['id'] : null
  return {
    name,
    head: asNullableString(rec['head'] ?? savedHead),
    base: asNullableString(rec['base']),
    isMain,
    workspace: asNullableString(rec['workspace']),
    ...(dirty === undefined ? {} : { dirty }),
  }
}

function normalizeCommitSummary(raw: unknown): LayerFsCommitSummary {
  const rec = isRecord(raw) ? raw : {}
  const inner = isRecord(rec['commit']) ? rec['commit'] : rec
  const id = asString(inner['id'] ?? rec['head'] ?? rec['commit'])
  const message = asNullableString(inner['message'] ?? rec['message'])
  const rawTime = inner['time']
  const createdAt = typeof rawTime === 'number'
    ? new Date(rawTime).toISOString()
    : asNullableString(inner['createdAt'] ?? inner['created_at'])
  const via = asNullableString(inner['via'])
  return {
    id,
    ...(message === null ? {} : { message }),
    ...(createdAt === null ? {} : { createdAt }),
    ...(via === null ? {} : { via }),
  }
}

function normalizeFileStat(raw: unknown): LayerFsFileStat | undefined {
  if (!isRecord(raw)) return undefined
  const rawType = raw['type']
  const type: LayerFsFileStat['type'] = rawType === 'dir' || rawType === 'directory'
    ? 'directory'
    : (rawType === 'file' || rawType === 'symlink' ? rawType : 'other')
  const mtimeNs = String(raw['mtimeNs'] ?? raw['mtime'] ?? '0')
  const ctimeNs = String(raw['ctimeNs'] ?? mtimeNs)
  const mode = typeof raw['mode'] === 'number' ? raw['mode'] : undefined
  const rawIno = raw['ino'] ?? raw['inode']
  return {
    type,
    size: typeof raw['size'] === 'number' ? raw['size'] : 0,
    dev: typeof raw['dev'] === 'number' ? raw['dev'] : 0,
    ino: typeof rawIno === 'number' ? rawIno : 0,
    mtimeNs,
    ctimeNs,
    ...(mode === undefined ? {} : { mode }),
  }
}

/**
 * High-level LayerFS 2.0 client executing inside an isolated cloud sandbox via
 * an injected `exec` callback.
 */
export class LayerFsBridge {
  readonly home: string
  readonly cacheDir: string
  readonly sdkPath: string
  readonly storeName: string
  readonly projectName: string
  readonly sandboxName: string
  readonly firstSandboxCreateTimeoutMs: number
  readonly defaultTimeoutMs: number
  private readonly exec: LayerFsExecCallback

  constructor(exec: LayerFsExecCallback, config: LayerFsBridgeConfig = {}) {
    this.exec = exec
    this.home = config.home ?? DEFAULT_LAYERFS_HOME
    this.cacheDir = config.cacheDir ?? DEFAULT_LAYERFS_CACHE_DIR
    this.sdkPath = config.sdkPath ?? DEFAULT_LAYERFS_SDK_PATH
    this.storeName = config.storeName ?? DEFAULT_LAYERFS_STORE_NAME
    this.projectName = config.projectName ?? DEFAULT_LAYERFS_PROJECT_NAME
    this.sandboxName = config.sandboxName ?? DEFAULT_LAYERFS_SANDBOX_NAME
    this.firstSandboxCreateTimeoutMs = Math.max(
      MIN_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
      config.firstSandboxCreateTimeoutMs ?? DEFAULT_FIRST_SANDBOX_CREATE_TIMEOUT_MS,
    )
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_LAYERFS_TIMEOUT_MS
  }

  /** Canonical `<store>/<project>` reference used by LayerFS 2.0 SDK calls. */
  get projectRef(): string {
    return `${this.storeName}/${this.projectName}`
  }

  /** Idempotently ensure `LAYERFS_HOME` (`0700`), store, project, and `native` sandbox exist. */
  async ensureInitialized(seedDir: string, signal?: AbortSignal): Promise<LayerFsInitResult> {
    if (seedDir.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'seedDir must be a non-empty sandbox directory path')
    }
    signal?.throwIfAborted()
    const env = buildLayerFsEnv(this.home, this.cacheDir)
    const prep = await this.exec({
      command: PREPARE_HOME_COMMAND,
      env,
      timeoutMs: this.defaultTimeoutMs,
      ...optionalSignal(signal),
    })
    this.assertExecSucceeded(prep, 'prepare LAYERFS_HOME')

    const raw = await this.invokeRpc(
      'ensureInitialized',
      {
        storeName: this.storeName,
        projectRef: this.projectRef,
        seedDir,
        sandboxName: this.sandboxName,
      },
      { timeoutMs: this.firstSandboxCreateTimeoutMs, ...optionalSignal(signal) },
    )
    const rec = isRecord(raw) ? raw : {}
    return {
      storeName: asString(rec['storeName'], this.storeName),
      projectRef: asString(rec['projectRef'], this.projectRef),
      sandboxName: asString(rec['sandboxName'], this.sandboxName),
      machine: 'native',
      initialized: rec['initialized'] !== false,
    }
  }

  /** Fork a LayerFS branch from `main` or an explicit source branch. */
  async branchFork(name: string, from?: string, signal?: AbortSignal): Promise<LayerFsBranchSummary> {
    if (name.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'Branch name must be non-empty')
    }
    const raw = await this.invokeRpc(
      'branchFork',
      {
        projectRef: this.projectRef,
        name,
        ...(from === undefined ? {} : { from }),
      },
      optionalSignal(signal),
    )
    return normalizeBranchSummary(raw, name)
  }

  /** List branches and optionally include each branch's commit history. */
  async branchList(includeCommits: boolean = false, signal?: AbortSignal): Promise<LayerFsBranchListResult> {
    const raw = await this.invokeRpc(
      'branchList',
      { projectRef: this.projectRef, includeCommits },
      optionalSignal(signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const rawBranches = Array.isArray(rec['branches'])
      ? rec['branches']
      : (Array.isArray(rec['items']) ? rec['items'] : (Array.isArray(raw) ? raw : []))
    const branches = rawBranches.map(item => normalizeBranchSummary(item))
    if (!includeCommits) return { branches }

    const rawCommits = isRecord(rec['commits']) ? rec['commits'] : {}
    const commits: Record<string, readonly LayerFsCommitSummary[]> = {}
    for (const [branchName, list] of Object.entries(rawCommits)) {
      commits[branchName] = Array.isArray(list) ? list.map(entry => normalizeCommitSummary(entry)) : []
    }
    return { branches, commits }
  }

  /** Compute a structural diff between two branches, optionally scoped to one path. */
  async branchDiff(from: string, to: string, path?: string, signal?: AbortSignal): Promise<LayerFsDiffResult> {
    const normalizedPath = normalizeBranchDiffPath(path)
    const raw = await this.invokeRpc(
      'branchDiff',
      {
        projectRef: this.projectRef,
        from,
        to,
        ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      },
      optionalSignal(signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const rawFiles = Array.isArray(rec['items'])
      ? rec['items']
      : (Array.isArray(rec['files']) ? rec['files'] : [])
    const files = rawFiles
      .filter((item): item is Record<string, unknown> => {
        if (!isRecord(item) || typeof item['path'] !== 'string' || item['type'] === 'dir') return false
        const rawStatus = asString(item['kind'] ?? item['status'], 'modified').toLowerCase()
        if (
          rawStatus === 'modified'
          && item['content'] === false
          && item['metadata'] === false
          && item['identity'] === true
        ) {
          const beforeType = isRecord(item['before']) ? item['before']['type'] : undefined
          const afterType = isRecord(item['after']) ? item['after']['type'] : undefined
          if (beforeType === afterType) return false
        }
        return true
      })
      .map(item => {
        const rawStatus = asString(item['kind'] ?? item['status'], 'modified').toLowerCase()
        const status = rawStatus === 'added'
          ? 'added'
          : (rawStatus === 'removed' || rawStatus === 'deleted' ? 'deleted' : 'modified')
        return {
          path: item['path'] as string,
          status,
        }
      })
    const patch = asString(rec['patch'] ?? raw)
    return {
      from,
      to,
      ...(normalizedPath === undefined ? {} : { path: normalizedPath }),
      files,
      patch,
    }
  }

  /** Merge `source` and `target`, returning structured conflict details instead of throwing on `Conflict`. */
  async branchMerge(
    source: string,
    target: string,
    optionsOrSignal?: LayerFsBranchMergeOptions | AbortSignal,
  ): Promise<LayerFsMergeOutcome> {
    const isSignal = optionsOrSignal instanceof AbortSignal
    const signal = isSignal ? optionsOrSignal : optionsOrSignal?.signal
    const requestedInto = isSignal ? undefined : optionsOrSignal?.into
    const into = (requestedInto !== undefined && requestedInto !== source && requestedInto !== target)
      ? requestedInto
      : `merge-${sanitizeBranchToken(source)}-${sanitizeBranchToken(target)}-${Date.now().toString(36)}`
    const envelope = await this.invokeRpcRaw(
      'branchMerge',
      { projectRef: this.projectRef, into, source, target },
      optionalSignal(signal),
    )
    if (!envelope.ok) {
      const err = envelope.error ?? {}
      const code = err['code']
      const message = asString(err['message'], 'LayerFS branch merge failed')
      if (code === 'Conflict') {
        return {
          status: 'conflict',
          files: parseLayerFsConflict(err),
          message,
        }
      }
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: err['detail'] })
    }
    const rec = isRecord(envelope.result) ? envelope.result : {}
    const mergedBranch = asString(rec['branch'], into)
    const commitId = asNullableString(rec['head'] ?? rec['commitId'] ?? rec['commit'])
    const summary = asString(rec['summary'], `Merged ${source} + ${target} into ${mergedBranch}`)
    return { status: 'merged', commitId, summary, branch: mergedBranch }
  }

  /** Publish a branch to `main` with optional CAS expectations, returning `head_moved` on `HeadMoved`. */
  async branchPublish(
    branch: string,
    expectedBase?: string,
    expectedHead?: string,
    signal?: AbortSignal,
  ): Promise<LayerFsPublishOutcome> {
    const envelope = await this.invokeRpcRaw(
      'branchPublish',
      {
        projectRef: this.projectRef,
        branch,
        ...(expectedBase === undefined ? {} : { expectedBase }),
        ...(expectedHead === undefined ? {} : { expectedHead }),
      },
      optionalSignal(signal),
    )
    if (!envelope.ok) {
      const err = envelope.error ?? {}
      const code = err['code']
      const message = asString(err['message'], 'LayerFS branch publish failed')
      if (code === 'HeadMoved') {
        return { status: 'head_moved', message }
      }
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: err['detail'] })
    }
    const rec = isRecord(envelope.result) ? envelope.result : {}
    const pubLayer = isRecord(rec['published_layer']) ? rec['published_layer'] : undefined
    const pubSource = isRecord(rec['source']) ? rec['source'] : undefined
    return {
      status: 'published',
      layer: asNullableString(pubLayer?.['id'] ?? rec['layer']),
      commitId: asNullableString(pubSource?.['commit'] ?? pubLayer?.['source_commit'] ?? rec['commitId'] ?? rec['commit']),
    }
  }

  /** Rewind a branch head to an earlier commit id (forks a clean rewound branch on SDKs without `branch.rewind`). */
  async branchRewind(branch: string, toCommit: string, signal?: AbortSignal): Promise<LayerFsRewindResult> {
    if (branch.trim() === '' || toCommit.trim() === '') {
      throw new LayerFsBridgeError('INVALID_INPUT', 'branch and toCommit must be non-empty')
    }
    const rewoundBranch = `${sanitizeBranchToken(branch)}-rewind-${sanitizeBranchToken(toCommit.slice(0, 8))}`
    const raw = await this.invokeRpc(
      'branchRewind',
      { projectRef: this.projectRef, branch, toCommit, rewoundBranch },
      optionalSignal(signal),
    )
    const rec = isRecord(raw) ? raw : {}
    return {
      branch: asString(rec['branch'], branch),
      commitId: asString(rec['head'] ?? rec['commitId'] ?? rec['commit'], toCommit),
    }
  }

  /** Mount a branch into a named workspace inside the sandbox's private mount namespace. */
  async workspaceMount(branch: string, workspaceName: string, signal?: AbortSignal): Promise<LayerFsWorkspaceMount> {
    const expectedKey = formatWorkspaceKey(this.sandboxName, workspaceName)
    const raw = await this.invokeRpc(
      'workspaceMount',
      { sandboxName: this.sandboxName, branch, workspaceName },
      optionalSignal(signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const rawWs = asString(rec['ws'])
    const workspaceKey = rawWs.includes(':') ? rawWs : expectedKey
    const mountPath = asString(rec['path'] ?? rec['mountPath'])
    return {
      workspaceKey,
      sandboxName: this.sandboxName,
      workspaceName,
      branch,
      mountPath,
    }
  }

  /** Unmount a mounted `<sandbox>:<name>` workspace. */
  async workspaceUnmount(workspaceKey: string, signal?: AbortSignal): Promise<void> {
    assertWorkspaceKey(workspaceKey)
    await this.invokeRpc('workspaceUnmount', { workspaceKey }, optionalSignal(signal))
  }

  /** Commit workspace changes in `<sandbox>:<name>` to its LayerFS branch. */
  async workspaceCommit(
    workspaceKey: string,
    message?: string,
    signal?: AbortSignal,
  ): Promise<LayerFsCommitSummary | null> {
    assertWorkspaceKey(workspaceKey)
    const raw = await this.invokeRpc(
      'workspaceCommit',
      { workspaceKey, ...(message === undefined ? {} : { message }) },
      optionalSignal(signal),
    )
    if (raw === null || raw === undefined) return null
    const summary = normalizeCommitSummary(raw)
    return summary.id === '' ? null : summary
  }

  /** Execute a command inside the private mount/pid namespace of `<sandbox>:<name>`. */
  async workspaceExec(
    workspaceKey: string,
    command: string | readonly string[],
    options: LayerFsWorkspaceExecOptions = {},
  ): Promise<SandboxExecResult> {
    assertWorkspaceKey(workspaceKey)
    if (options.env !== undefined) {
      assertNoSecretFields(options.env, 'workspaceExec env')
    }
    const shellCommand = buildWorkspaceShellCommand(command, {
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    })
    const raw = await this.invokeRpc(
      'workspaceExec',
      {
        workspaceKey,
        shellCommand,
      },
      {
        timeoutMs: options.timeoutMs ?? DEFAULT_WORKSPACE_EXEC_TIMEOUT_MS,
        ...optionalSignal(options.signal),
      },
    )
    const rec = isRecord(raw) ? raw : {}
    const rawExit = rec['exit_code'] ?? rec['exitCode']
    const exitCode = typeof rawExit === 'number' ? rawExit : 0
    const stdout = asString(rec['stdout'])
    const stderr = asString(rec['stderr'])
    if (stdout !== '') options.onStdout?.(stdout)
    if (stderr !== '') options.onStderr?.(stderr)
    return {
      exitCode,
      stdout,
      stderr,
      timedOut: rec['timedOut'] === true,
      aborted: rec['aborted'] === true,
    }
  }

  /** Read a file from a LayerFS branch (`lfs.file.read`) or mounted workspace namespace. */
  async fileRead(
    scope: LayerFsFileScope,
    filePath: string,
    options: LayerFsFileReadOptions = {},
  ): Promise<LayerFsFileReadResult> {
    const encoding = options.encoding ?? 'utf8'
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'read',
            filePath,
            encoding,
            ...(options.offset === undefined ? {} : { offset: options.offset }),
            ...(options.length === undefined ? {} : { length: options.length }),
            ...(options.maxBytes === undefined ? {} : { maxBytes: options.maxBytes }),
            ...(options.followSymlinks === undefined ? {} : { followSymlinks: options.followSymlinks }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = isRecord(raw) ? raw : {}
      const content = asString(rec['content'])
      const stat = normalizeFileStat(rec['stat'])
      const size = typeof rec['size'] === 'number' ? rec['size'] : Buffer.byteLength(content, encoding)
      return { content, encoding, size, ...(stat === undefined ? {} : { stat }) }
    }

    const raw = await this.invokeRpc(
      'fileRead',
      { projectRef: this.projectRef, branch: scope.branch, filePath },
      optionalSignal(options.signal),
    )
    let rawBuf: Buffer
    let stat: LayerFsFileStat | undefined
    if (isRecord(raw)) {
      stat = normalizeFileStat(raw['stat']) ?? (typeof raw['mode'] === 'number'
        ? normalizeFileStat({ type: 'file', size: raw['size'], mode: raw['mode'] })
        : undefined)
      if (raw['encoding'] === 'base64' && typeof (raw['content'] ?? raw['data']) === 'string') {
        rawBuf = Buffer.from(asString(raw['content'] ?? raw['data']), 'base64')
      } else if (raw['type'] === 'Buffer' && Array.isArray(raw['data'])) {
        rawBuf = Buffer.from(raw['data'] as number[])
      } else if (Array.isArray(raw['bytes'])) {
        rawBuf = Buffer.from(raw['bytes'] as number[])
      } else {
        rawBuf = Buffer.from(asString(raw['text'] ?? raw['content']), 'utf8')
      }
    } else {
      rawBuf = Buffer.from(asString(raw), 'utf8')
    }
    if (options.maxBytes !== undefined && rawBuf.byteLength > options.maxBytes) {
      throw new LayerFsBridgeError('EXEC_FAILED', `FS_TOO_LARGE: ${filePath} exceeds ${String(options.maxBytes)} bytes`)
    }
    const start = options.offset ?? 0
    const end = options.length === undefined ? undefined : start + options.length
    const slice = rawBuf.subarray(start, end)
    return {
      content: slice.toString(encoding),
      encoding,
      size: rawBuf.byteLength,
      ...(stat === undefined ? {} : { stat }),
    }
  }

  /** Atomically write a file in a LayerFS branch (`lfs.file.write`) or workspace namespace. */
  async fileWrite(
    scope: LayerFsFileScope,
    filePath: string,
    content: string,
    options: LayerFsFileWriteOptions = {},
  ): Promise<LayerFsFileWriteResult> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'write',
            filePath,
            content,
            encoding: options.encoding ?? 'utf8',
            ...(options.createOnly === undefined ? {} : { createOnly: options.createOnly }),
            ...(options.mode === undefined ? {} : { mode: options.mode }),
          },
        },
        optionalSignal(options.signal),
      )
      const rec = isRecord(raw) ? raw : {}
      const stat = normalizeFileStat(rec['stat'])
      return stat === undefined ? {} : { stat }
    }

    const raw = await this.invokeRpc(
      'fileWrite',
      { projectRef: this.projectRef, branch: scope.branch, filePath, content },
      optionalSignal(options.signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const innerCommit = isRecord(rec['commit']) ? rec['commit']['id'] : rec['commit']
    return { commitId: asNullableString(innerCommit ?? rec['head'] ?? rec['commitId']) }
  }

  /** Perform a literal search/replace edit in a LayerFS branch or workspace namespace. */
  async fileEdit(
    scope: LayerFsFileScope,
    filePath: string,
    oldString: string,
    newString: string,
    options: LayerFsFileEditOptions = {},
  ): Promise<LayerFsFileEditResult> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'edit',
            filePath,
            oldString,
            newString,
            replaceAll: options.replaceAll === true,
          },
        },
        optionalSignal(options.signal),
      )
      const rec = isRecord(raw) ? raw : {}
      const stat = normalizeFileStat(rec['stat'])
      return {
        replacements: typeof rec['replacements'] === 'number' ? rec['replacements'] : 1,
        ...(stat === undefined ? {} : { stat }),
      }
    }

    const raw = await this.invokeRpc(
      'fileEdit',
      {
        projectRef: this.projectRef,
        branch: scope.branch,
        filePath,
        oldString,
        newString,
        replaceAll: options.replaceAll === true,
      },
      optionalSignal(options.signal),
    )
    const rec = isRecord(raw) ? raw : {}
    const innerCommit = isRecord(rec['commit']) ? rec['commit']['id'] : rec['commit']
    return {
      replacements: typeof rec['replacements'] === 'number' ? rec['replacements'] : 1,
      commitId: asNullableString(innerCommit ?? rec['head'] ?? rec['commitId']),
    }
  }

  /** Inspect metadata for a file or directory, returning `undefined` when absent. */
  async fileStat(
    scope: LayerFsFileScope,
    filePath: string,
    options: { readonly followSymlinks?: boolean, readonly signal?: AbortSignal } = {},
  ): Promise<LayerFsFileStat | undefined> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      const raw = await this.invokeRpc(
        'workspaceFileOp',
        {
          workspaceKey: scope.workspaceKey,
          opPayload: {
            op: 'stat',
            filePath,
            followSymlinks: options.followSymlinks !== false,
          },
        },
        optionalSignal(options.signal),
      )
      return normalizeFileStat(raw)
    }

    const envelope = await this.invokeRpcRaw(
      'fileStat',
      { projectRef: this.projectRef, branch: scope.branch, filePath },
      optionalSignal(options.signal),
    )
    if (!envelope.ok) {
      const code = envelope.error?.['code']
      if (code === 'NotFound' || code === 'NoSuchPath') return undefined
      const message = asString(envelope.error?.['message'], 'LayerFS fileStat failed')
      throw new LayerFsBridgeError(mapRpcErrorCode(code), message, { detail: envelope.error?.['detail'] })
    }
    return normalizeFileStat(envelope.result)
  }

  /** List direct directory entries in deterministic name order. */
  async fileList(
    scope: LayerFsFileScope,
    dirPath: string,
    signal?: AbortSignal,
  ): Promise<readonly LayerFsDirEntry[]> {
    const raw = 'workspaceKey' in scope
      ? await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: assertWorkspaceKey(scope.workspaceKey), opPayload: { op: 'list', filePath: dirPath } },
        optionalSignal(signal),
      )
      : await this.invokeRpc(
        'fileList',
        { projectRef: this.projectRef, branch: scope.branch, filePath: dirPath },
        optionalSignal(signal),
      )

    const items = Array.isArray(raw)
      ? raw
      : (isRecord(raw) && Array.isArray(raw['items']) ? raw['items'] : [])
    return items
      .filter((item): item is Record<string, unknown> => isRecord(item) && typeof item['name'] === 'string')
      .map(item => {
        const rawType = item['type']
        const type: LayerFsDirEntry['type'] = rawType === 'dir' || rawType === 'directory'
          ? 'directory'
          : (rawType === 'file' ? 'file' : 'other')
        return {
          name: item['name'] as string,
          type,
          ...(typeof item['size'] === 'number' ? { size: item['size'] } : {}),
          ...(typeof item['version'] === 'string' ? { version: item['version'] } : {}),
        }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Delete a file from a LayerFS branch or workspace namespace. */
  async fileDelete(scope: LayerFsFileScope, filePath: string, signal?: AbortSignal): Promise<void> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: scope.workspaceKey, opPayload: { op: 'delete', filePath } },
        optionalSignal(signal),
      )
      return
    }
    await this.invokeRpc(
      'fileDelete',
      { projectRef: this.projectRef, branch: scope.branch, filePath },
      optionalSignal(signal),
    )
  }

  /** Move or rename a file in a LayerFS branch or workspace namespace. */
  async fileMove(
    scope: LayerFsFileScope,
    fromPath: string,
    toPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if ('workspaceKey' in scope) {
      assertWorkspaceKey(scope.workspaceKey)
      await this.invokeRpc(
        'workspaceFileOp',
        { workspaceKey: scope.workspaceKey, opPayload: { op: 'move', fromPath, toPath } },
        optionalSignal(signal),
      )
      return
    }
    await this.invokeRpc(
      'fileMove',
      { projectRef: this.projectRef, branch: scope.branch, fromPath, toPath },
      optionalSignal(signal),
    )
  }

  private async invokeRpc(
    action: string,
    params: Record<string, unknown>,
    options: { readonly timeoutMs?: number, readonly signal?: AbortSignal } = {},
  ): Promise<unknown> {
    const envelope = await this.invokeRpcRaw(action, params, options)
    if (!envelope.ok) {
      const err = envelope.error ?? {}
      const message = asString(err['message'], `LayerFS ${action} failed`)
      throw new LayerFsBridgeError(mapRpcErrorCode(err['code']), message, { detail: err['detail'] })
    }
    return envelope.result
  }

  private async invokeRpcRaw(
    action: string,
    params: Record<string, unknown>,
    options: { readonly timeoutMs?: number, readonly signal?: AbortSignal } = {},
  ): Promise<RpcEnvelope> {
    if (options.signal?.aborted) {
      throw new LayerFsBridgeError('ABORTED', `LayerFS ${action} aborted before dispatch`, { cause: options.signal.reason })
    }
    assertNoSecretFields(params, `LayerFS ${action}`)
    const stdin = JSON.stringify({
      sdkPath: this.sdkPath,
      action,
      params,
    })
    const execResult = await this.exec({
      command: NODE_RPC_COMMAND,
      env: buildLayerFsEnv(this.home, this.cacheDir),
      stdin,
      timeoutMs: options.timeoutMs ?? this.defaultTimeoutMs,
      ...optionalSignal(options.signal),
    })
    this.assertExecSucceeded(execResult, `LayerFS ${action}`)
    return parseSentinelOutput(execResult.stdout)
  }

  private assertExecSucceeded(result: SandboxExecResult, operation: string): void {
    if (result.aborted) {
      throw new LayerFsBridgeError('ABORTED', `${operation} was aborted`)
    }
    if (result.timedOut) {
      throw new LayerFsBridgeError('TIMEOUT', `${operation} timed out`)
    }
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim() || `exit code ${String(result.exitCode)}`
      throw new LayerFsBridgeError('EXEC_FAILED', `${operation} failed: ${detail}`)
    }
  }
}
