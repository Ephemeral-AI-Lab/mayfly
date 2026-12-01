/**
 * Persistent LayerFS 2.0 resident sandbox worker and per-workspace Unix-socket
 * `ws-helper` client/scripts over `envd` ConnectRPC `Start` + `SendInput`.
 *
 * Eliminates per-RPC Node/V8/ESM/`@layerfs/node` cold starts and login-shell
 * roundtrips while keeping zero `SandboxLeaseManager` idle leases, enforcing
 * pre-unmount helper shutdown (zero `EBUSY`), and guaranteeing kernel-EOF
 * helper cleanup on worker exit.
 *
 * @module @ephemeral-ai/mayfly-host/sandbox/resident-worker
 */

import type {
  SandboxInstance,
  SandboxProcessSession,
  SandboxSessionStartRequest,
} from './contracts.ts'

export const LAYERFS_WORKER_SENTINEL = '__MAYFLY_LAYERFS_RESULT__:'
export const DEFAULT_WORKER_STARTUP_TIMEOUT_MS = 30_000
export const DEFAULT_WORKER_CLOSE_GRACE_MS = 500

const IDEMPOTENT_WORKER_ACTIONS = new Set([
  'ensureInitialized',
  'branchList',
  'branchDiff',
  'fileRead',
  'fileStat',
  'fileList',
  'fileReadBatch',
  'fileHashBatch',
])

const IDEMPOTENT_WORKSPACE_FILE_OPS = new Set([
  'stat',
  'read',
  'batchRead',
  'batchHash',
])

const TRANSIENT_GATEWAY_HTTP_RE = /\bHTTP (?:502|503|504)\b/u
const DEFAULT_STARTUP_RETRY_DELAY_MS = 150

function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/gu, "'\\''")}'`
}

/**
 * Per-workspace persistent helper script executed inside `lfs.workspace.exec(wsKey, ...)`
 * private mount namespace. Listens on a `0600` Unix domain socket in `<sharedRunDir>/tmp`,
 * `chdir('/')`s immediately so it never pins `mountPath`, scrubs `LAYERFS_HOME`,
 * and exits immediately on `controlConn` EOF or `shutdown`.
 */
export const WS_HELPER_SCRIPT = [
  'import { spawn } from "node:child_process";',
  'import { createHash } from "node:crypto";',
  'import { createReadStream, unlinkSync } from "node:fs";',
  'import fs from "node:fs/promises";',
  'import net from "node:net";',
  'import path from "node:path";',
  'import { TextDecoder } from "node:util";',
  'const sockPath = process.env.MAYFLY_HELPER_SOCK;',
  'if (!sockPath) process.exit(2);',
  'delete process.env.MAYFLY_HELPER_SOCK;',
  'delete process.env.LAYERFS_HOME;',
  'delete process.env.UV_THREADPOOL_SIZE;',
  'try { process.chdir("/"); } catch {}',
  'const activeProcs = new Map();',
  'let cleaned = false;',
  'const cleanupAndExit = (code) => {',
  '  if (cleaned) return;',
  '  cleaned = true;',
  '  for (const child of activeProcs.values()) {',
  '    try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch {}',
  '  }',
  '  activeProcs.clear();',
  '  try { unlinkSync(sockPath); } catch {}',
  '  process.exit(code);',
  '};',
  'const statObj = async (fp, follow) => {',
  '  try {',
  '    const st = follow ? await fs.stat(fp, { bigint: true }) : await fs.lstat(fp, { bigint: true });',
  '    const type = st.isSymbolicLink() ? "symlink" : st.isDirectory() ? "directory" : st.isFile() ? "file" : "other";',
  '    return { type, size: Number(st.size), dev: Number(st.dev), ino: Number(st.ino), mtimeNs: String(st.mtimeNs), ctimeNs: String(st.ctimeNs), mode: Number(st.mode) };',
  '  } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return null; throw e; }',
  '};',
  'const fmtVer = (epoch, st) => `${epoch}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;',
  'const codeErr = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };',
  'const decodeStrict = (buf) => {',
  '  if (buf.includes(0)) throw codeErr("FS_NOT_TEXT", "FS_NOT_TEXT");',
  '  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { throw codeErr("FS_NOT_TEXT", "FS_NOT_TEXT"); }',
  '};',
  'const atomicWriteBuf = async (fp, buf, mode) => {',
  '  await fs.mkdir(path.dirname(fp), { recursive: true });',
  '  const tmp = `${fp}.mayfly-tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;',
  '  await fs.writeFile(tmp, buf, mode !== undefined ? { mode } : undefined);',
  '  await fs.rename(tmp, fp);',
  '};',
  'const hashFile = (fp) => new Promise((res, rej) => {',
  '  const h = createHash("sha256");',
  '  const s = createReadStream(fp);',
  '  s.on("data", c => h.update(c));',
  '  s.on("end", () => res(h.digest("hex")));',
  '  s.on("error", rej);',
  '});',
  'const countFiles = async (dir) => {',
  '  let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }',
  '  let n = 0;',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) continue;',
  '    const full = path.join(dir, e.name);',
  '    if (e.isDirectory()) n += await countFiles(full);',
  '    else if (e.isFile()) n += 1;',
  '  }',
  '  return n;',
  '};',
  'const PRUNE_CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis"]);',
  'const SKIP_WALK_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build"]);',
  'const pruneCaches = async (dir) => {',
  '  let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }',
  '  let removed = 0;',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) continue;',
  '    const full = path.join(dir, e.name);',
  '    if (e.isDirectory()) {',
  '      if (PRUNE_CACHE_DIRS.has(e.name)) { try { await fs.rm(full, { recursive: true, force: true }); removed += 1; } catch {} }',
  '      else if (!SKIP_WALK_DIRS.has(e.name)) { removed += await pruneCaches(full); }',
  '    } else if (e.isFile() && (e.name.endsWith(".pyc") || e.name.endsWith(".pyo"))) {',
  '      try { await fs.unlink(full); removed += 1; } catch {}',
  '    }',
  '  }',
  '  return removed;',
  '};',
  'const handleOp = async (req, send) => {',
  '  switch (req.op) {',
  '    case "stat": return await statObj(req.filePath, req.followSymlinks !== false);',
  '    case "list": {',
  '      const entries = await fs.readdir(req.filePath, { withFileTypes: true });',
  '      const out = [];',
  '      for (const e of entries) {',
  '        if (e.isSymbolicLink()) { out.push({ name: e.name, type: "other" }); continue; }',
  '        const full = path.join(req.filePath, e.name);',
  '        const st = await statObj(full, false);',
  '        out.push({ name: e.name, type: st ? (st.type === "symlink" ? "other" : st.type) : "other", ...(st ? { size: st.size } : {}) });',
  '      }',
  '      out.sort((a, b) => a.name.localeCompare(b.name));',
  '      return out;',
  '    }',
  '    case "read": {',
  '      const st = await statObj(req.filePath, req.followSymlinks !== false);',
  '      if (!st) throw codeErr("ENOENT", "ENOENT");',
  '      if (st.type === "symlink") throw codeErr("ELOOP", "ELOOP");',
  '      if (st.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '      if (req.maxBytes !== undefined && st.size > req.maxBytes) throw codeErr("FS_TOO_LARGE", "FS_TOO_LARGE");',
  '      let buf;',
  '      if (req.offset !== undefined || req.length !== undefined) {',
  '        const fh = await fs.open(req.filePath, "r");',
  '        try {',
  '          const offset = req.offset ?? 0;',
  '          const len = Math.max(0, Math.min(req.length ?? st.size, Math.max(0, st.size - offset)));',
  '          buf = Buffer.alloc(len);',
  '          if (len > 0) { const r = await fh.read(buf, 0, len, offset); buf = buf.subarray(0, r.bytesRead); }',
  '        } finally { await fh.close(); }',
  '      } else { buf = await fs.readFile(req.filePath); }',
  '      const enc = req.encoding === "base64" ? "base64" : "utf8";',
  '      return { content: buf.toString(enc), encoding: enc, size: st.size, stat: st };',
  '    }',
  '    case "write": {',
  '      const buf = Buffer.from(req.content, req.encoding === "base64" ? "base64" : "utf8");',
  '      if (req.createOnly) {',
  '        await fs.mkdir(path.dirname(req.filePath), { recursive: true });',
  '        const fh = await fs.open(req.filePath, "wx", req.mode ?? 0o644);',
  '        try { await fh.writeFile(buf); } finally { await fh.close(); }',
  '      } else {',
  '        await atomicWriteBuf(req.filePath, buf, req.mode);',
  '      }',
  '      return { stat: await statObj(req.filePath, true) };',
  '    }',
  '    case "writeAtomic": {',
  '      const epoch = req.sandboxEpoch ?? "v1";',
  '      const stBefore = await statObj(req.filePath, true);',
  '      if (req.expectedKind === "createIfAbsent" && stBefore !== null) throw codeErr("FS_NOT_OBSERVED", "FS_NOT_OBSERVED");',
  '      if (req.expectedKind === "replaceIfVersion") {',
  '        if (stBefore === null || fmtVer(epoch, stBefore) !== req.expectedVersion) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '      }',
  '      if (stBefore !== null && stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '      let beforeBase64 = null;',
  '      const maxBasis = req.diffBasisMaxBytes ?? 10485760;',
  '      if (stBefore !== null && req.readBefore !== false && stBefore.size < maxBasis) {',
  '        try { beforeBase64 = (await fs.readFile(req.filePath)).toString("base64"); } catch { beforeBase64 = null; }',
  '      }',
  '      const buf = Buffer.from(req.content, req.encoding === "base64" ? "base64" : "utf8");',
  '      await atomicWriteBuf(req.filePath, buf, req.mode);',
  '      return { existed: stBefore !== null, beforeBase64, stat: await statObj(req.filePath, true) };',
  '    }',
  '    case "edit": {',
  '      const raw = await fs.readFile(req.filePath, "utf8");',
  '      const parts = raw.split(req.oldString);',
  '      const count = parts.length - 1;',
  '      if (count === 0) throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '      if (!req.replaceAll && count > 1) throw codeErr("FS_AMBIGUOUS_EDIT", "FS_AMBIGUOUS_EDIT");',
  '      const next = req.replaceAll ? parts.join(req.newString) : raw.replace(req.oldString, req.newString);',
  '      await atomicWriteBuf(req.filePath, Buffer.from(next, "utf8"), undefined);',
  '      return { replacements: req.replaceAll ? count : 1, stat: await statObj(req.filePath, true) };',
  '    }',
  '    case "editAtomic": {',
  '      const epoch = req.sandboxEpoch ?? "v1";',
  '      const stBefore = await statObj(req.filePath, true);',
  '      if (stBefore === null) throw codeErr(req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT", req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT");',
  '      if (stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '      if (req.expectedVersion && fmtVer(epoch, stBefore) !== req.expectedVersion) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '      const rawText = decodeStrict(await fs.readFile(req.filePath));',
  '      const hasCrlf = rawText.includes("\\r\\n");',
  '      const beforeLf = hasCrlf ? rawText.replace(/\\r\\n/g, "\\n") : rawText;',
  '      const oldLf = String(req.oldString).replace(/\\r\\n/g, "\\n");',
  '      const newLf = String(req.newString).replace(/\\r\\n/g, "\\n");',
  '      if (oldLf === "") throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '      const parts = beforeLf.split(oldLf);',
  '      const count = parts.length - 1;',
  '      if (count === 0) throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '      if (!req.replaceAll && count > 1) throw codeErr("FS_AMBIGUOUS_EDIT", "FS_AMBIGUOUS_EDIT");',
  '      const afterLf = req.replaceAll ? parts.join(newLf) : beforeLf.replace(oldLf, newLf);',
  '      const stored = hasCrlf ? afterLf.replace(/\\n/g, "\\r\\n") : afterLf;',
  '      await atomicWriteBuf(req.filePath, Buffer.from(stored, "utf8"), undefined);',
  '      return { replacements: req.replaceAll ? count : 1, before: beforeLf, after: afterLf, stat: await statObj(req.filePath, true) };',
  '    }',
  '    case "delete": {',
  '      await fs.unlink(req.filePath);',
  '      return { deleted: true };',
  '    }',
  '    case "deleteAtomic": {',
  '      const epoch = req.sandboxEpoch ?? "v1";',
  '      const stBefore = await statObj(req.filePath, true);',
  '      if (stBefore === null) throw codeErr(req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT", req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT");',
  '      if (stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '      if (req.expectedVersion && fmtVer(epoch, stBefore) !== req.expectedVersion) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '      let beforeBase64 = null;',
  '      const maxBasis = req.diffBasisMaxBytes ?? 10485760;',
  '      if (stBefore.size < maxBasis) {',
  '        try { beforeBase64 = (await fs.readFile(req.filePath)).toString("base64"); } catch { beforeBase64 = null; }',
  '      }',
  '      await fs.unlink(req.filePath);',
  '      return { beforeBase64 };',
  '    }',
  '    case "move": {',
  '      await fs.mkdir(path.dirname(req.toPath), { recursive: true });',
  '      await fs.rename(req.fromPath, req.toPath);',
  '      return { moved: true };',
  '    }',
  '    case "batchHash": {',
  '      const hashes = Object.create(null);',
  '      const symlinks = [];',
  '      for (const rel of req.paths ?? []) {',
  '        const segs = String(rel).split("/").filter(Boolean);',
  '        let cur = req.root; let lastSt = null; let escaped = false;',
  '        for (const seg of segs) {',
  '          cur = path.join(cur, seg);',
  '          try {',
  '            const st = await fs.lstat(cur);',
  '            if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; }',
  '            lastSt = st;',
  '          } catch (e) {',
  '            if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; }',
  '            throw e;',
  '          }',
  '        }',
  '        if (escaped) continue;',
  '        hashes[rel] = lastSt && lastSt.isFile() ? await hashFile(cur) : null;',
  '      }',
  '      const rootFileCount = typeof req.countRoot === "string" ? await countFiles(req.countRoot) : undefined;',
  '      return { hashes, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) };',
  '    }',
  '    case "batchRead": {',
  '      const files = Object.create(null);',
  '      const oversized = Object.create(null);',
  '      const symlinks = [];',
  '      const maxBytes = typeof req.maxFileBytes === "number" ? req.maxFileBytes : undefined;',
  '      for (const rel of req.paths ?? []) {',
  '        const segs = String(rel).split("/").filter(Boolean);',
  '        let cur = req.root; let lastSt = null; let escaped = false;',
  '        for (const seg of segs) {',
  '          cur = path.join(cur, seg);',
  '          try {',
  '            const st = await fs.lstat(cur);',
  '            if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; }',
  '            lastSt = st;',
  '          } catch (e) {',
  '            if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; }',
  '            throw e;',
  '          }',
  '        }',
  '        if (escaped) continue;',
  '        if (!lastSt) {',
  '          if (req.allowMissing) continue;',
  '          throw codeErr("ENOENT", `ENOENT: ${rel}`);',
  '        }',
  '        if (!lastSt.isFile()) {',
  '          if (req.allowMissing) continue;',
  '          throw codeErr("EISDIR", `EISDIR: ${rel}`);',
  '        }',
  '        if (maxBytes !== undefined && lastSt.size > maxBytes) { oversized[rel] = lastSt.size; continue; }',
  '        const buf = await fs.readFile(cur);',
  '        files[rel] = { content: buf.toString("base64"), mode: Number(lastSt.mode) };',
  '      }',
  '      return { files, oversized, symlinks };',
  '    }',
  '    case "exec": {',
  '      return await new Promise((resolve, reject) => {',
  '        const env = req.env ? { ...process.env, ...req.env } : process.env;',
  '        const cwd = req.cwd || req.defaultCwd || "/";',
  '        const useArgv = Array.isArray(req.argv) && req.argv.length > 0;',
  '        const prog = useArgv ? req.argv[0] : "/bin/sh";',
  '        const args = useArgv ? req.argv.slice(1) : ["-c", String(req.command ?? "")];',
  '        let child;',
  '        try { child = spawn(prog, args, { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe"] }); } catch (e) { reject(e); return; }',
  '        const state = { pid: child.pid, aborted: false, timedOut: false };',
  '        activeProcs.set(req.id, state);',
  '        let timer = null;',
  '        const killTree = () => {',
  '          if (!child.pid) return;',
  '          try { process.kill(-child.pid, "SIGTERM"); } catch {}',
  '          const killTimer = setTimeout(() => { try { process.kill(-child.pid, "SIGKILL"); } catch {} }, 400);',
  '          killTimer.unref?.();',
  '        };',
  '        state.kill = () => { state.aborted = true; killTree(); };',
  '        if (typeof req.timeoutMs === "number" && req.timeoutMs > 0) {',
  '          timer = setTimeout(() => { state.timedOut = true; killTree(); }, req.timeoutMs);',
  '          timer.unref?.();',
  '        }',
  '        const outDec = new TextDecoder("utf-8", { fatal: false });',
  '        const errDec = new TextDecoder("utf-8", { fatal: false });',
  '        let stdout = ""; let stderr = "";',
  '        child.stdout.on("data", c => { const t = outDec.decode(c, { stream: true }); if (t) { stdout += t; send({ id: req.id, stream: "stdout", chunk: t }); } });',
  '        child.stderr.on("data", c => { const t = errDec.decode(c, { stream: true }); if (t) { stderr += t; send({ id: req.id, stream: "stderr", chunk: t }); } });',
  '        child.on("error", err => { if (timer) clearTimeout(timer); activeProcs.delete(req.id); reject(err); });',
  '        child.on("close", (code) => {',
  '          if (timer) clearTimeout(timer);',
  '          activeProcs.delete(req.id);',
  '          const tailOut = outDec.decode(); if (tailOut) { stdout += tailOut; send({ id: req.id, stream: "stdout", chunk: tailOut }); }',
  '          const tailErr = errDec.decode(); if (tailErr) { stderr += tailErr; send({ id: req.id, stream: "stderr", chunk: tailErr }); }',
  '          resolve({ exitCode: (state.aborted || state.timedOut) ? null : (code ?? 0), stdout, stderr, timedOut: state.timedOut, aborted: state.aborted });',
  '        });',
  '        if (typeof req.stdinBase64 === "string") child.stdin.end(Buffer.from(req.stdinBase64, "base64"));',
  '        else child.stdin.end();',
  '      });',
  '    }',
  '    case "pruneCaches": return { removed: await pruneCaches(req.root || req.defaultCwd || "/") };',
  '    default: throw codeErr("InvalidInput", `Unknown helper op: ${String(req.op)}`);',
  '  }',
  '};',
  'let connected = false;',
  'const connectTimer = setTimeout(() => { if (!connected) cleanupAndExit(1); }, 5000);',
  'const server = net.createServer(conn => {',
  '  if (connected) { conn.destroy(); return; }',
  '  connected = true;',
  '  clearTimeout(connectTimer);',
  '  conn.setEncoding("utf8");',
  '  const send = obj => { if (!conn.destroyed) conn.write(JSON.stringify(obj) + "\\n"); };',
  '  let buf = "";',
  '  conn.on("data", chunk => {',
  '    buf += chunk;',
  '    let nl;',
  '    while ((nl = buf.indexOf("\\n")) !== -1) {',
  '      const line = buf.slice(0, nl).trim();',
  '      buf = buf.slice(nl + 1);',
  '      if (!line) continue;',
  '      let msg; try { msg = JSON.parse(line); } catch { continue; }',
  '      if (msg.op === "shutdown") { send({ id: msg.id, ok: true, result: {} }); conn.end(() => cleanupAndExit(0)); return; }',
  '      if (msg.op === "cancel") { const st = activeProcs.get(msg.id); if (st?.kill) st.kill(); continue; }',
  '      void (async () => {',
  '        try { const result = await handleOp(msg, send); send({ id: msg.id, ok: true, result }); }',
  '        catch (err) { send({ id: msg.id, ok: false, error: { code: err?.code ?? "ExecFailed", message: err?.message ?? String(err) } }); }',
  '      })();',
  '    }',
  '  });',
  '  conn.on("close", () => cleanupAndExit(0));',
  '  conn.on("error", () => cleanupAndExit(0));',
  '});',
  'server.on("error", () => cleanupAndExit(1));',
  'const prevUmask = process.umask(0o177);',
  'try { server.listen(sockPath); } finally { process.umask(prevUmask); }',
].join('\n')

const WS_ONESHOT_SCRIPT = [
  'import fs from "node:fs/promises";',
  'import path from "node:path";',
  'import { createHash } from "node:crypto";',
  'import { createReadStream } from "node:fs";',
  'import { TextDecoder } from "node:util";',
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
  'const fmtVer = (epoch, st) => epoch + ":" + st.dev + ":" + st.ino + ":" + st.size + ":" + st.mtimeNs + ":" + st.ctimeNs;',
  'const codeErr = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };',
  'const decodeStrict = (buf) => {',
  '  if (buf.includes(0)) throw codeErr("FS_NOT_TEXT", "FS_NOT_TEXT");',
  '  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf); } catch { throw codeErr("FS_NOT_TEXT", "FS_NOT_TEXT"); }',
  '};',
  'const atomicWriteBuf = async (fp, buf, mode) => {',
  '  await fs.mkdir(path.dirname(fp), { recursive: true });',
  '  const tmp = fp + ".mayfly-tmp-" + process.pid + "-" + Date.now();',
  '  await fs.writeFile(tmp, buf, mode !== undefined ? { mode } : undefined);',
  '  await fs.rename(tmp, fp);',
  '};',
  'const hashFile = (fp) => new Promise((res, rej) => {',
  '  const h = createHash("sha256"); const s = createReadStream(fp);',
  '  s.on("data", c => h.update(c)); s.on("end", () => res(h.digest("hex"))); s.on("error", rej);',
  '});',
  'const countFiles = async (dir) => {',
  '  let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }',
  '  let n = 0; for (const e of entries) { if (e.isSymbolicLink()) continue; const full = path.join(dir, e.name); if (e.isDirectory()) n += await countFiles(full); else if (e.isFile()) n += 1; } return n;',
  '};',
  'const PRUNE_CACHE_DIRS = new Set(["__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".hypothesis"]);',
  'const SKIP_WALK_DIRS = new Set([".git", "node_modules", ".venv", "venv", "target", "dist", "build"]);',
  'const pruneCaches = async (dir) => {',
  '  let entries; try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return 0; }',
  '  let removed = 0;',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) continue;',
  '    const full = path.join(dir, e.name);',
  '    if (e.isDirectory()) {',
  '      if (PRUNE_CACHE_DIRS.has(e.name)) { try { await fs.rm(full, { recursive: true, force: true }); removed += 1; } catch {} }',
  '      else if (!SKIP_WALK_DIRS.has(e.name)) { removed += await pruneCaches(full); }',
  '    } else if (e.isFile() && (e.name.endsWith(".pyc") || e.name.endsWith(".pyo"))) {',
  '      try { await fs.unlink(full); removed += 1; } catch {}',
  '    }',
  '  }',
  '  return removed;',
  '};',
  'let out = null;',
  'if (req.op === "stat") out = await statObj(req.filePath, req.followSymlinks !== false);',
  'else if (req.op === "list") {',
  '  const entries = await fs.readdir(req.filePath, { withFileTypes: true }); out = [];',
  '  for (const e of entries) {',
  '    if (e.isSymbolicLink()) { out.push({ name: e.name, type: "other" }); continue; }',
  '    const full = path.join(req.filePath, e.name); const st = await statObj(full, false);',
  '    out.push({ name: e.name, type: st ? (st.type === "symlink" ? "other" : st.type) : "other", ...(st ? { size: st.size } : {}) });',
  '  }',
  '  out.sort((a, b) => a.name.localeCompare(b.name));',
  '} else if (req.op === "read") {',
  '  const st = await statObj(req.filePath, req.followSymlinks !== false);',
  '  if (!st) throw codeErr("ENOENT", "ENOENT");',
  '  if (st.type === "symlink") throw codeErr("ELOOP", "ELOOP");',
  '  if (st.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '  if (req.maxBytes !== undefined && st.size > req.maxBytes) throw codeErr("FS_TOO_LARGE", "FS_TOO_LARGE");',
  '  let buf;',
  '  if (req.offset !== undefined || req.length !== undefined) {',
  '    const fh = await fs.open(req.filePath, "r");',
  '    try { const offset = req.offset ?? 0; const len = Math.max(0, Math.min(req.length ?? st.size, Math.max(0, st.size - offset))); buf = Buffer.alloc(len); if (len > 0) { const r = await fh.read(buf, 0, len, offset); buf = buf.subarray(0, r.bytesRead); } } finally { await fh.close(); }',
  '  } else { buf = await fs.readFile(req.filePath); }',
  '  const enc = req.encoding === "base64" ? "base64" : "utf8";',
  '  out = { content: buf.toString(enc), encoding: enc, size: st.size, stat: st };',
  '} else if (req.op === "write") {',
  '  const buf = Buffer.from(req.content, req.encoding === "base64" ? "base64" : "utf8");',
  '  if (req.createOnly) { await fs.mkdir(path.dirname(req.filePath), { recursive: true }); const fh = await fs.open(req.filePath, "wx", req.mode ?? 0o644); try { await fh.writeFile(buf); } finally { await fh.close(); } }',
  '  else { await atomicWriteBuf(req.filePath, buf, req.mode); }',
  '  out = { stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "writeAtomic") {',
  '  const epoch = req.sandboxEpoch ?? "v1"; const stBefore = await statObj(req.filePath, true);',
  '  if (req.expectedKind === "createIfAbsent" && stBefore !== null) throw codeErr("FS_NOT_OBSERVED", "FS_NOT_OBSERVED");',
  '  if (req.expectedKind === "replaceIfVersion" && (stBefore === null || fmtVer(epoch, stBefore) !== req.expectedVersion)) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '  if (stBefore !== null && stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '  let beforeBase64 = null; const maxBasis = req.diffBasisMaxBytes ?? 10485760;',
  '  if (stBefore !== null && req.readBefore !== false && stBefore.size < maxBasis) { try { beforeBase64 = (await fs.readFile(req.filePath)).toString("base64"); } catch {} }',
  '  const buf = Buffer.from(req.content, req.encoding === "base64" ? "base64" : "utf8");',
  '  await atomicWriteBuf(req.filePath, buf, req.mode);',
  '  out = { existed: stBefore !== null, beforeBase64, stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "edit") {',
  '  const raw = await fs.readFile(req.filePath, "utf8"); const parts = raw.split(req.oldString); const count = parts.length - 1;',
  '  if (count === 0) throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '  if (!req.replaceAll && count > 1) throw codeErr("FS_AMBIGUOUS_EDIT", "FS_AMBIGUOUS_EDIT");',
  '  const next = req.replaceAll ? parts.join(req.newString) : raw.replace(req.oldString, req.newString);',
  '  await atomicWriteBuf(req.filePath, Buffer.from(next, "utf8"), undefined);',
  '  out = { replacements: req.replaceAll ? count : 1, stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "editAtomic") {',
  '  const epoch = req.sandboxEpoch ?? "v1"; const stBefore = await statObj(req.filePath, true);',
  '  if (stBefore === null) throw codeErr(req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT", req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT");',
  '  if (stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '  if (req.expectedVersion && fmtVer(epoch, stBefore) !== req.expectedVersion) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '  const rawText = decodeStrict(await fs.readFile(req.filePath)); const hasCrlf = rawText.includes("\\r\\n");',
  '  const beforeLf = hasCrlf ? rawText.replace(/\\r\\n/g, "\\n") : rawText;',
  '  const oldLf = String(req.oldString).replace(/\\r\\n/g, "\\n"); const newLf = String(req.newString).replace(/\\r\\n/g, "\\n");',
  '  if (oldLf === "") throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '  const parts = beforeLf.split(oldLf); const count = parts.length - 1;',
  '  if (count === 0) throw codeErr("FS_EDIT_NOT_FOUND", "FS_EDIT_NOT_FOUND");',
  '  if (!req.replaceAll && count > 1) throw codeErr("FS_AMBIGUOUS_EDIT", "FS_AMBIGUOUS_EDIT");',
  '  const afterLf = req.replaceAll ? parts.join(newLf) : beforeLf.replace(oldLf, newLf);',
  '  const stored = hasCrlf ? afterLf.replace(/\\n/g, "\\r\\n") : afterLf;',
  '  await atomicWriteBuf(req.filePath, Buffer.from(stored, "utf8"), undefined);',
  '  out = { replacements: req.replaceAll ? count : 1, before: beforeLf, after: afterLf, stat: await statObj(req.filePath, true) };',
  '} else if (req.op === "delete") { await fs.unlink(req.filePath); out = { deleted: true }; }',
  'else if (req.op === "deleteAtomic") {',
  '  const epoch = req.sandboxEpoch ?? "v1"; const stBefore = await statObj(req.filePath, true);',
  '  if (stBefore === null) throw codeErr(req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT", req.expectedVersion ? "FS_STALE_VERSION" : "ENOENT");',
  '  if (stBefore.type !== "file") throw codeErr("EISDIR", "EISDIR");',
  '  if (req.expectedVersion && fmtVer(epoch, stBefore) !== req.expectedVersion) throw codeErr("FS_STALE_VERSION", "FS_STALE_VERSION");',
  '  let beforeBase64 = null; const maxBasis = req.diffBasisMaxBytes ?? 10485760;',
  '  if (stBefore.size < maxBasis) { try { beforeBase64 = (await fs.readFile(req.filePath)).toString("base64"); } catch {} }',
  '  await fs.unlink(req.filePath); out = { beforeBase64 };',
  '} else if (req.op === "move") { await fs.mkdir(path.dirname(req.toPath), { recursive: true }); await fs.rename(req.fromPath, req.toPath); out = { moved: true }; }',
  'else if (req.op === "batchHash") {',
  '  const hashes = Object.create(null); const symlinks = [];',
  '  for (const rel of req.paths ?? []) {',
  '    const segs = String(rel).split("/").filter(Boolean); let cur = req.root; let lastSt = null; let escaped = false;',
  '    for (const seg of segs) { cur = path.join(cur, seg); try { const st = await fs.lstat(cur); if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; } lastSt = st; } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; } throw e; } }',
  '    if (!escaped) hashes[rel] = lastSt && lastSt.isFile() ? await hashFile(cur) : null;',
  '  }',
  '  const rootFileCount = typeof req.countRoot === "string" ? await countFiles(req.countRoot) : undefined;',
  '  out = { hashes, symlinks, ...(rootFileCount === undefined ? {} : { rootFileCount }) };',
  '} else if (req.op === "batchRead") {',
  '  const files = Object.create(null); const oversized = Object.create(null); const symlinks = [];',
  '  const maxBytes = typeof req.maxFileBytes === "number" ? req.maxFileBytes : undefined;',
  '  for (const rel of req.paths ?? []) {',
  '    const segs = String(rel).split("/").filter(Boolean); let cur = req.root; let lastSt = null; let escaped = false;',
  '    for (const seg of segs) { cur = path.join(cur, seg); try { const st = await fs.lstat(cur); if (st.isSymbolicLink()) { escaped = true; symlinks.push(rel); break; } lastSt = st; } catch (e) { if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) { lastSt = null; break; } throw e; } }',
  '    if (escaped) continue;',
  '    if (!lastSt) { if (req.allowMissing) continue; throw codeErr("ENOENT", "ENOENT: " + rel); }',
  '    if (!lastSt.isFile()) { if (req.allowMissing) continue; throw codeErr("EISDIR", "EISDIR: " + rel); }',
  '    if (maxBytes !== undefined && lastSt.size > maxBytes) { oversized[rel] = lastSt.size; continue; }',
  '    const buf = await fs.readFile(cur); files[rel] = { content: buf.toString("base64"), mode: Number(lastSt.mode) };',
  '  }',
  '  out = { files, oversized, symlinks };',
  '} else if (req.op === "pruneCaches") {',
  '  out = { removed: await pruneCaches(req.root || ".") };',
  '} else if (req.op === "stageSync") {',
  '  const entries = [];',
  '  await fs.mkdir(path.join(req.stageDir, "f"), { recursive: true });',
  '  for (const rel of req.paths ?? []) {',
  '    const srcFp = path.join(req.root, rel);',
  '    let st = null;',
  '    try { st = await fs.lstat(srcFp); } catch (e) { if (!e || e.code !== "ENOENT") throw e; }',
  '    if (!st) { entries.push({ rel, type: "delete" }); }',
  '    else if (st.isSymbolicLink()) { entries.push({ rel, type: "symlink", target: await fs.readlink(srcFp) }); }',
  '    else if (st.isDirectory()) { entries.push({ rel, type: "dir", mode: Number(st.mode) & 0o7777 }); }',
  '    else if (st.isFile()) {',
  '      const stagedFp = path.join(req.stageDir, "f", rel);',
  '      await fs.mkdir(path.dirname(stagedFp), { recursive: true });',
  '      await fs.copyFile(srcFp, stagedFp);',
  '      entries.push({ rel, type: "file", mode: Number(st.mode) & 0o7777 });',
  '    }',
  '  }',
  '  out = { entries };',
  '} else if (req.op === "applySync") {',
  '  try {',
  '    for (const rel of req.deleted ?? []) { await fs.rm(path.join(req.root, rel), { recursive: true, force: true }); }',
  '    for (const e of req.entries ?? []) {',
  '      const dstFp = path.join(req.root, e.rel);',
  '      if (e.type === "delete") { await fs.rm(dstFp, { recursive: true, force: true }); }',
  '      else if (e.type === "dir") { await fs.mkdir(dstFp, { recursive: true, mode: e.mode || 0o755 }); }',
  '      else if (e.type === "symlink") {',
  '        await fs.rm(dstFp, { recursive: true, force: true });',
  '        await fs.mkdir(path.dirname(dstFp), { recursive: true });',
  '        await fs.symlink(e.target, dstFp);',
  '      } else if (e.type === "file") {',
  '        await fs.rm(dstFp, { recursive: true, force: true });',
  '        await fs.mkdir(path.dirname(dstFp), { recursive: true });',
  '        await fs.copyFile(path.join(req.stageDir, "f", e.rel), dstFp);',
  '        if (e.mode) await fs.chmod(dstFp, e.mode);',
  '      }',
  '    }',
  '  } finally {',
  '    if (req.stageDir) { try { await fs.rm(req.stageDir, { recursive: true, force: true }); } catch {} }',
  '  }',
  '  out = { applied: true };',
  '}',
  'process.stdout.write(JSON.stringify(out));',
].join('\n')

/**
 * Unified sandbox LayerFS 2.0 driver script supporting BOTH long-lived resident
 * NDJSON multiplexing (`MAYFLY_WORKER_MODE=resident`) and one-shot stdin-JSON
 * execution (`await lfs.close()`).
 */
export const LAYERFS_WORKER_SCRIPT = [
  'import { chmodSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";',
  'import net from "node:net";',
  'import path from "node:path";',
  `const SENTINEL = ${JSON.stringify(LAYERFS_WORKER_SENTINEL)};`,
  `const helperSource = ${JSON.stringify(WS_HELPER_SCRIPT)};`,
  `const workspaceOneshotScript = ${JSON.stringify(WS_ONESHOT_SCRIPT)};`,
  'const replacer = (_, v) => typeof v === "bigint" ? Number(v) : v;',
  'const emit = (payload) => process.stdout.write(SENTINEL + JSON.stringify(payload, replacer) + "\\n");',
  'const sq = (v) => "\'" + String(v).replace(/\'/g, "\'\\\\\'\'") + "\'";',
  'const isAlreadyExists = (err) => Boolean(err && (err.code === "Exists" || err.code === "NameTaken" || err.code === "AlreadyExists" || /already exists/i.test(String(err.message ?? ""))));',
  'const isBinaryUtf8Err = (err) => /NUL|invalid UTF-8|utf-?8/i.test(String(err?.message ?? err ?? ""));',
  'const TEMP_BRANCH_RE = /^mf-(?:bin|ro|tmp)-/;',
  'const CACHE_CONFLICT_RE = /(?:^|\\/)(?:__pycache__|\\.pytest_cache|\\.mypy_cache|\\.ruff_cache|\\.hypothesis)(?:\\/|$)|\\.py[co]$/;',
  'const deleteBranchSafe = async (lfs, projectRef, bName) => {',
  '  if (typeof lfs.branch?.delete === "function") await lfs.branch.delete(projectRef, bName);',
  '  else if (typeof lfs.branch?.rm === "function") await lfs.branch.rm(projectRef, bName);',
  '};',
  'const MAX_HELPERS = 8;',
  'const mountPaths = new Map();',
  'const helpers = new Map();',
  'const helperOpening = new Map();',
  'const rpcWorkspaceMap = new Map();',
  'let controlTail = Promise.resolve();',
  'const withControlLock = (fn) => {',
  '  const run = controlTail.then(fn, fn);',
  '  controlTail = run.then(() => undefined, () => undefined);',
  '  return run;',
  '};',
  'const ensureParentDirs = async (lfs, projectRef, branch, filePath) => {',
  '  const parts = String(filePath).replace(/^\\/+/, "").split("/").slice(0, -1);',
  '  let cur = "";',
  '  for (const seg of parts) {',
  '    if (!seg) continue;',
  '    cur += "/" + seg;',
  '    try { await lfs.file.mkdir(projectRef, branch, cur); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '  }',
  '};',
  'const sharedStagingFor = (mountPath) => {',
  '  const norm = String(mountPath || "").replace(/\\/+$/, "");',
  '  const wsDir = path.posix.dirname(norm);',
  '  if (path.posix.basename(wsDir) === "workspaces") {',
  '    const runDir = path.posix.dirname(wsDir);',
  '    if (runDir && runDir !== "/") return runDir + "/tmp";',
  '  }',
  '  return "/tmp";',
  '};',
  'const runWorkspaceOpOneshot = async (lfs, wsKey, opPayload) => {',
  '  const b64 = Buffer.from(JSON.stringify(opPayload), "utf8").toString("base64");',
  '  const cmd = "printf \'%s\' " + sq(b64) + " | base64 -d | node --input-type=module -e " + sq(workspaceOneshotScript);',
  '  const execRes = await lfs.workspace.exec(wsKey, cmd);',
  '  const exitCode = execRes.exit_code ?? execRes.exitCode ?? 0;',
  '  if (exitCode !== 0) { const err = new Error(execRes.stderr || "workspace file op failed"); err.code = "ExecFailed"; throw err; }',
  '  return JSON.parse(execRes.stdout || "null");',
  '};',
  'const sleep = (ms) => new Promise(r => setTimeout(r, ms));',
  'const stopWorkspaceHelper = async (wsKey) => {',
  '  const pendingOpen = helperOpening.get(wsKey);',
  '  if (pendingOpen) { try { await pendingOpen; } catch {} }',
  '  const h = helpers.get(wsKey);',
  '  if (!h) return;',
  '  helpers.delete(wsKey);',
  '  await h.shutdown();',
  '};',
  'const stopAllHelpers = async () => {',
  '  const keys = [...new Set([...helperOpening.keys(), ...helpers.keys()])];',
  '  await Promise.all(keys.map(k => stopWorkspaceHelper(k)));',
  '};',
  'const openWorkspaceHelper = async (lfs, wsKey) => {',
  '  if (process.env.MAYFLY_WORKER_MODE !== "resident") return null;',
  '  if (typeof lfs?.workspace?.exec !== "function") return null;',
  '  const existing = helpers.get(wsKey);',
  '  if (existing && existing.alive) { existing.lastUsed = Date.now(); return existing; }',
  '  const inflight = helperOpening.get(wsKey);',
  '  if (inflight) return await inflight;',
  '  const openTask = (async () => {',
  '    if (helpers.size >= MAX_HELPERS) {',
  '      let oldestKey = null; let oldestTs = Infinity;',
  '      for (const [k, v] of helpers.entries()) { if (v.pending.size === 0 && v.lastUsed < oldestTs) { oldestTs = v.lastUsed; oldestKey = k; } }',
  '      if (oldestKey) await stopWorkspaceHelper(oldestKey);',
  '    }',
  '    let mPath = mountPaths.get(wsKey);',
  '    if (!mPath) {',
  '      try { const pr = await lfs.workspace.exec(wsKey, "pwd"); const pOut = String(pr?.stdout ?? "").trim(); if ((pr?.exit_code ?? pr?.exitCode ?? 0) === 0 && pOut.startsWith("/")) { mPath = pOut; mountPaths.set(wsKey, mPath); } } catch { return null; }',
  '    }',
  '    const sharedTmp = sharedStagingFor(mPath || "/workspace");',
  '    try { mkdirSync(sharedTmp, { recursive: true }); } catch {}',
  '    const rand = Date.now().toString(36).slice(-4) + Math.random().toString(36).slice(2, 6);',
  '    let sockPath = `${sharedTmp}/.mf-${rand}.s`;',
  '    if (Buffer.byteLength(sockPath, "utf8") >= 104) sockPath = `/tmp/.mf-${rand}.s`;',
  '    try { unlinkSync(sockPath); } catch {}',
  '    let execDone = false;',
  '    const helperCmd = `MAYFLY_HELPER_SOCK=${sq(sockPath)} exec node --input-type=module -e ${sq(helperSource)}`;',
  '    const execPromise = Promise.resolve(lfs.workspace.exec(wsKey, helperCmd)).finally(() => { execDone = true; });',
  '    execPromise.catch(() => {});',
  '    let conn = null;',
  '    const deadline = Date.now() + 2500;',
  '    while (!execDone && Date.now() < deadline) {',
  '      conn = await new Promise(res => {',
  '        const c = net.createConnection(sockPath);',
  '        c.once("connect", () => res(c));',
  '        c.once("error", () => { c.destroy(); res(null); });',
  '      });',
  '      if (conn) break;',
  '      await sleep(15);',
  '    }',
  '    if (!conn) { try { unlinkSync(sockPath); } catch {} return null; }',
  '    conn.setEncoding("utf8");',
  '    let seq = 1; let buf = ""; let alive = true;',
  '    const pending = new Map();',
  '    const failAll = (reason) => {',
  '      alive = false; helpers.delete(wsKey);',
  '      for (const p of pending.values()) p.reject(reason);',
  '      pending.clear();',
  '    };',
  '    conn.on("data", chunk => {',
  '      buf += chunk; let nl;',
  '      while ((nl = buf.indexOf("\\n")) !== -1) {',
  '        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);',
  '        if (!line) continue;',
  '        let msg; try { msg = JSON.parse(line); } catch { continue; }',
  '        const entry = pending.get(msg.id); if (!entry) continue;',
  '        if (msg.stream) { entry.onStream?.(msg.stream, msg.chunk); continue; }',
  '        pending.delete(msg.id);',
  '        if (msg.ok) entry.resolve(msg.result);',
  '        else { const e = new Error(msg.error?.message || "helper op failed"); e.code = msg.error?.code || "ExecFailed"; entry.reject(e); }',
  '      }',
  '    });',
  '    conn.on("close", () => failAll(new Error("ws-helper closed")));',
  '    conn.on("error", err => failAll(err));',
  '    const handle = {',
  '      get alive() { return alive && !execDone; },',
  '      lastUsed: Date.now(),',
  '      defaultCwd: mPath || "/workspace",',
  '      pending,',
  '      call(payload, externalId, onStream) {',
  '        handle.lastUsed = Date.now();',
  '        const id = externalId ?? (++seq + 1000000);',
  '        return new Promise((resolve, reject) => {',
  '          pending.set(id, { resolve, reject, onStream });',
  '          conn.write(JSON.stringify({ ...payload, id }) + "\\n");',
  '        });',
  '      },',
  '      cancel(externalId) {',
  '        if (alive && !conn.destroyed) conn.write(JSON.stringify({ id: externalId, op: "cancel" }) + "\\n");',
  '      },',
  '      async shutdown() {',
  '        if (!alive) { await Promise.race([execPromise.catch(() => {}), sleep(300)]); try { unlinkSync(sockPath); } catch {} return; }',
  '        alive = false;',
  '        try { conn.write(JSON.stringify({ id: 0, op: "shutdown" }) + "\\n"); conn.end(); } catch { conn.destroy(); }',
  '        await Promise.race([execPromise.catch(() => {}), sleep(1500)]);',
  '        conn.destroy();',
  '        try { unlinkSync(sockPath); } catch {}',
  '      },',
  '    };',
  '    helpers.set(wsKey, handle);',
  '    return handle;',
  '  })();',
  '  helperOpening.set(wsKey, openTask);',
  '  try { return await openTask; } finally { helperOpening.delete(wsKey); }',
  '};',
  'const listAllBranches = async (lfs, projectRef) => {',
  '  const branches = []; let bPos;',
  '  for (let guard = 0; guard < 200; guard += 1) {',
  '    const listed = bPos === undefined ? await lfs.branch.list(projectRef) : await lfs.branch.list(projectRef, { page_pos: bPos });',
  '    const pageBranches = Array.isArray(listed) ? listed : (Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed?.branches) ? listed.branches : []));',
  '    for (const b of pageBranches) {',
  '      const bName = b?.name ?? b?.branch ?? "";',
  '      if (!TEMP_BRANCH_RE.test(bName)) branches.push(b);',
  '    }',
  '    if (!listed || Array.isArray(listed) || listed.has_more !== true || listed.next_page_pos == null || listed.next_page_pos === bPos) break;',
  '    bPos = listed.next_page_pos;',
  '  }',
  '  return branches;',
  '};',
  'const readMainHeadSafe = async (lfs, projectRef) => {',
  '  if (typeof lfs?.branch?.list !== "function") return undefined;',
  '  try {',
  '    const branches = await listAllBranches(lfs, projectRef);',
  '    const m = branches.find(b => (b?.name ?? b?.branch) === "main" || b?.isMain === true);',
  '    if (!m) return undefined;',
  '    return typeof m.head === "string" ? m.head : (typeof m.saved_head?.id === "string" ? m.saved_head.id : null);',
  '  } catch { return undefined; }',
  '};',
  'const withEphemeralReadMount = async (lfs, projectRef, sandboxName, branch, fn) => {',
  '  const sbx = sandboxName || "main";',
  '  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);',
  '  const tmpBr = `mf-ro-${tag}`;',
  '  const wsName = `ws-ro-${tag}`;',
  '  await lfs.branch.fork(projectRef, tmpBr, branch, null);',
  '  let wsKey = `${sbx}:${wsName}`;',
  '  try {',
  '    const mounted = await lfs.workspace.mount(sbx, tmpBr, { name: wsName });',
  '    if (typeof mounted?.ws === "string" && mounted.ws.includes(":")) wsKey = mounted.ws;',
  '    const mPath = mounted?.path ?? mounted?.mountPath ?? "/workspace";',
  '    return await fn(wsKey, mPath);',
  '  } finally {',
  '    try { await stopWorkspaceHelper(wsKey); } catch {}',
  '    try { await lfs.workspace.unmount(wsKey); } catch {}',
  '    try { await deleteBranchSafe(lfs, projectRef, tmpBr); } catch {}',
  '  }',
  '};',
  'const withTempWriteMount = async (lfs, sandboxName, branch, fn) => {',
  '  const sbx = sandboxName || "main";',
  '  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);',
  '  const wsName = `ws-bw-${tag}`;',
  '  let wsKey = `${sbx}:${wsName}`;',
  '  try {',
  '    const mounted = await lfs.workspace.mount(sbx, branch, { name: wsName });',
  '    if (typeof mounted?.ws === "string" && mounted.ws.includes(":")) wsKey = mounted.ws;',
  '    const mPath = mounted?.path ?? mounted?.mountPath ?? "/workspace";',
  '    return await fn(wsKey, mPath);',
  '  } finally {',
  '    try { await stopWorkspaceHelper(wsKey); } catch {}',
  '    try { await lfs.workspace.unmount(wsKey); } catch {}',
  '  }',
  '};',
  'const joinMountPath = (mountPath, filePath) => {',
  '  const rel = String(filePath || "").replace(/^\\/+/, "");',
  '  const base = String(mountPath || "/workspace").replace(/\\/+$/, "");',
  '  return rel ? `${base}/${rel}` : base;',
  '};',
  'const collectBranchDiffPages = async (lfs, projectRef, from, to, pathPrefix) => {',
  '  const allItems = []; let lastPage = null; let cursor; let pagePos;',
  '  for (let guard = 0; guard < 2000; guard += 1) {',
  '    const opts = {};',
  '    if (pathPrefix) opts.path_prefix = pathPrefix;',
  '    if (cursor !== undefined) opts.cursor = cursor;',
  '    else if (pagePos !== undefined) opts.page_pos = pagePos;',
  '    const page = Object.keys(opts).length > 0 ? await lfs.branch.diff(projectRef, from, to, opts) : await lfs.branch.diff(projectRef, from, to);',
  '    lastPage = page;',
  '    if (typeof page === "string" || page === null || page === undefined) return page;',
  '    const pageItems = Array.isArray(page.items) ? page.items : (Array.isArray(page.files) ? page.files : []);',
  '    allItems.push(...pageItems);',
  '    if (page.has_more !== true) return { ...page, items: allItems };',
  '    const nextCursor = typeof page.next_cursor === "string" && page.next_cursor.length > 0 ? page.next_cursor : undefined;',
  '    const nextPos = page.next_page_pos ?? undefined;',
  '    if (nextCursor !== undefined && nextCursor !== cursor) { cursor = nextCursor; pagePos = undefined; }',
  '    else if (nextPos !== undefined && nextPos !== pagePos) { pagePos = nextPos; cursor = undefined; }',
  '    else return { ...page, items: allItems };',
  '  }',
  '  return lastPage !== null && typeof lastPage === "object" ? { ...lastPage, items: allItems } : null;',
  '};',
  'const syncExistingIntoBranch = async (lfs, projectRef, sandboxName, dstBranch, srcBranch, dstWorkspaceKey) => {',
  '  if (!dstWorkspaceKey && (typeof lfs.branch?.delete === "function" || typeof lfs.branch?.rm === "function")) {',
  '    await deleteBranchSafe(lfs, projectRef, dstBranch);',
  '    const fk = await lfs.branch.fork(projectRef, dstBranch, srcBranch, null);',
  '    return fk?.head ?? null;',
  '  }',
  '  const diffPage = await collectBranchDiffPages(lfs, projectRef, dstBranch, srcBranch);',
  '  const items = Array.isArray(diffPage?.items) ? diffPage.items : [];',
  '  const deleted = []; const upserts = [];',
  '  for (const it of items) {',
  '    const rel = String(it?.path ?? "").replace(/^\\/+/, "");',
  '    if (!rel) continue;',
  '    const st = String(it?.kind ?? it?.status ?? "modified").toLowerCase();',
  '    if (st === "removed" || st === "deleted") deleted.push(rel);',
  '    else upserts.push(rel);',
  '  }',
  '  if (deleted.length === 0 && upserts.length === 0) return null;',
  '  const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);',
  '  let stageDir = null; let entries = [];',
  '  try {',
  '    if (upserts.length > 0) {',
  '      await withEphemeralReadMount(lfs, projectRef, sandboxName, srcBranch, async (srcWsKey, srcMount) => {',
  '        stageDir = `${sharedStagingFor(srcMount)}/mf-sync-${tag}`;',
  '        const staged = await runWorkspaceOpOneshot(lfs, srcWsKey, { op: "stageSync", root: srcMount, stageDir, paths: upserts });',
  '        entries = Array.isArray(staged?.entries) ? staged.entries : [];',
  '      });',
  '    }',
  '    const applyToWs = async (wsKey, dstMount) => {',
  '      await runWorkspaceOpOneshot(lfs, wsKey, { op: "applySync", root: dstMount, stageDir, entries, deleted });',
  '      await runWorkspaceOpOneshot(lfs, wsKey, { op: "pruneCaches", root: dstMount });',
  '      const c = await lfs.workspace.commit(wsKey, { message: `mayfly: merge into ${dstBranch}` });',
  '      return c?.head ?? c?.commit?.id ?? c?.id ?? null;',
  '    };',
  '    if (dstWorkspaceKey) {',
  '      let dstMount = mountPaths.get(dstWorkspaceKey);',
  '      if (!dstMount) {',
  '        const pr = await lfs.workspace.exec(dstWorkspaceKey, "pwd");',
  '        const out = String(pr?.stdout ?? "").trim();',
  '        dstMount = out.startsWith("/") ? out : "/workspace";',
  '      }',
  '      return await applyToWs(dstWorkspaceKey, dstMount);',
  '    }',
  '    return await withTempWriteMount(lfs, sandboxName, dstBranch, applyToWs);',
  '  } finally {',
  '    if (stageDir) { try { rmSync(stageDir, { recursive: true, force: true }); } catch {} }',
  '  }',
  '};',
  'const dispatchCore = async (lfs, action, p, rpcId, onStream) => {',
  '  switch (action) {',
  '    case "ensureInitialized": {',
  '      if (process.env.LAYERFS_HOME) { mkdirSync(process.env.LAYERFS_HOME, { recursive: true, mode: 0o700 }); chmodSync(process.env.LAYERFS_HOME, 0o700); }',
  '      if (process.env.XDG_CACHE_HOME) { mkdirSync(process.env.XDG_CACHE_HOME, { recursive: true, mode: 0o755 }); }',
  '      mkdirSync(p.seedDir, { recursive: true });',
  '      try { await lfs.store.create(p.storeName); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      try { await lfs.project.init(p.projectRef, p.seedDir); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      try { await lfs.sandbox.create(p.projectRef, p.sandboxName, "native"); } catch (e) { if (!isAlreadyExists(e)) throw e; }',
  '      return { storeName: p.storeName, projectRef: p.projectRef, sandboxName: p.sandboxName, machine: "native", initialized: true };',
  '    }',
  '    case "branchFork": return await lfs.branch.fork(p.projectRef, p.name, p.from ?? "main", p.fromCommit ?? null);',
  '    case "branchList": {',
  '      const branches = await listAllBranches(lfs, p.projectRef);',
  '      const commits = p.includeCommits ? {} : undefined;',
  '      if (p.includeCommits) {',
  '        const listFn = typeof lfs.branch.commits === "function" ? lfs.branch.commits : lfs.commit.list;',
  '        for (const b of branches) {',
  '          const bName = b.name ?? b.branch;',
  '          if (!bName) continue;',
  '          const allCommits = []; let cPos; let cPage = 1;',
  '          for (let guard = 0; guard < 50; guard += 1) {',
  '            const cOpts = cPos !== undefined ? { page_pos: cPos } : (cPage > 1 ? { page: cPage } : undefined);',
  '            const cl = cOpts === undefined ? await listFn(p.projectRef, bName) : await listFn(p.projectRef, bName, cOpts);',
  '            const cItems = Array.isArray(cl) ? cl : (Array.isArray(cl?.items) ? cl.items : []);',
  '            allCommits.push(...cItems);',
  '            if (!cl || Array.isArray(cl) || cl.has_more !== true) break;',
  '            if (cl.next_page_pos != null && cl.next_page_pos !== cPos) cPos = cl.next_page_pos;',
  '            else if (cl.next_page != null && cl.next_page !== cPage) cPage = cl.next_page;',
  '            else break;',
  '          }',
  '          commits[bName] = allCommits;',
  '        }',
  '      }',
  '      return { branches, ...(commits ? { commits } : {}) };',
  '    }',
  '    case "branchDiff": return await collectBranchDiffPages(lfs, p.projectRef, p.from, p.to, p.path);',
  '    case "branchMerge": {',
  '      const mergeClean = async (intoBr, srcBr, tgtBr) => {',
  '        try {',
  '          return await lfs.branch.merge(p.projectRef, intoBr, srcBr, tgtBr);',
  '        } catch (err) {',
  '          const conflicts = Array.isArray(err?.detail?.conflicts) ? err.detail.conflicts : [];',
  '          const hasCacheConflict = err?.code === "Conflict" && typeof lfs?.workspace?.exec === "function" && conflicts.some(c => typeof c?.path === "string" && CACHE_CONFLICT_RE.test(c.path));',
  '          if (!hasCacheConflict) throw err;',
  '          const tag = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);',
  '          const cleanSrc = `mf-tmp-msrc-${tag}`;',
  '          const cleanTgt = `mf-tmp-mtgt-${tag}`;',
  '          await lfs.branch.fork(p.projectRef, cleanSrc, srcBr, null);',
  '          await lfs.branch.fork(p.projectRef, cleanTgt, tgtBr, null);',
  '          try {',
  '            await withTempWriteMount(lfs, p.sandboxName, cleanSrc, async (wsKey, mPath) => {',
  '              await runWorkspaceOpOneshot(lfs, wsKey, { op: "pruneCaches", root: mPath });',
  '              await lfs.workspace.commit(wsKey, { message: "mayfly: strip transient caches before merge" });',
  '            });',
  '            await withTempWriteMount(lfs, p.sandboxName, cleanTgt, async (wsKey, mPath) => {',
  '              await runWorkspaceOpOneshot(lfs, wsKey, { op: "pruneCaches", root: mPath });',
  '              await lfs.workspace.commit(wsKey, { message: "mayfly: strip transient caches before merge" });',
  '            });',
  '            return await lfs.branch.merge(p.projectRef, intoBr, cleanSrc, cleanTgt);',
  '          } finally {',
  '            try { await deleteBranchSafe(lfs, p.projectRef, cleanSrc); } catch {}',
  '            try { await deleteBranchSafe(lfs, p.projectRef, cleanTgt); } catch {}',
  '          }',
  '        }',
  '      };',
  '      const mergeIntoExisting = async () => {',
  '        const tmpInto = `mf-tmp-minto-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;',
  '        const merged = await mergeClean(tmpInto, p.source, p.target);',
  '        try {',
  '          const syncedHead = await syncExistingIntoBranch(lfs, p.projectRef, p.sandboxName, p.into, tmpInto, p.intoWorkspaceKey);',
  '          return {',
  '            ...(merged && typeof merged === "object" ? merged : {}),',
  '            branch: p.into,',
  '            ...(syncedHead ? { head: syncedHead } : {}),',
  '          };',
  '        } finally {',
  '          try { await deleteBranchSafe(lfs, p.projectRef, tmpInto); } catch {}',
  '        }',
  '      };',
  '      let res;',
  '      const knownExistingInto = p.into !== "main" && p.into !== "host-base" && (Boolean(p.intoWorkspaceKey) || p.into === p.source || p.into === p.target);',
  '      if (knownExistingInto) {',
  '        res = await mergeIntoExisting();',
  '      } else {',
  '        try {',
  '          res = await mergeClean(p.into, p.source, p.target);',
  '        } catch (err) {',
  '          if (!isAlreadyExists(err) || p.into === "main" || p.into === "host-base") throw err;',
  '          res = await mergeIntoExisting();',
  '        }',
  '      }',
  '      const mainHead = await readMainHeadSafe(lfs, p.projectRef);',
  '      return res && typeof res === "object" && mainHead !== undefined ? { ...res, mainHead } : res;',
  '    }',
  '    case "branchPublish": {',
  '      const opts = {};',
  '      if (p.expectedBase !== undefined) opts.expected_base = p.expectedBase;',
  '      if (p.expectedHead !== undefined) opts.expected_head = p.expectedHead;',
  '      try {',
  '        const res = await lfs.branch.publish(p.projectRef, p.branch, opts);',
  '        const pubLayerId = res?.published_layer?.id ?? res?.layer;',
  '        const mainHead = typeof pubLayerId === "string" ? pubLayerId : await readMainHeadSafe(lfs, p.projectRef);',
  '        return res && typeof res === "object" && mainHead !== undefined ? { ...res, mainHead } : res;',
  '      } catch (err) {',
  '        if (err && err.code === "HeadMoved") {',
  '          const mainHead = await readMainHeadSafe(lfs, p.projectRef);',
  '          if (mainHead !== undefined) err.detail = { ...(typeof err.detail === "object" && err.detail ? err.detail : {}), mainHead };',
  '        }',
  '        throw err;',
  '      }',
  '    }',
    '    case "branchRewind": {',
    '      if (typeof lfs.branch.rewind === "function") return await lfs.branch.rewind(p.projectRef, p.branch, p.toCommit);',
    '      return await lfs.branch.fork(p.projectRef, p.rewoundBranch, p.branch, p.toCommit);',
    '    }',
    '    case "branchDelete": return await deleteBranchSafe(lfs, p.projectRef, p.name);',
  '    case "workspaceMount": {',
  '      const expectedKey = `${p.sandboxName}:${p.workspaceName}`;',
  '      await stopWorkspaceHelper(expectedKey);',
  '      const res = await lfs.workspace.mount(p.sandboxName, p.branch, { name: p.workspaceName });',
  '      const wsKey = typeof res?.ws === "string" && res.ws.includes(":") ? res.ws : expectedKey;',
  '      const mPath = res?.path ?? res?.mountPath;',
  '      if (typeof mPath === "string" && mPath.startsWith("/")) mountPaths.set(wsKey, mPath);',
  '      return res;',
  '    }',
  '    case "workspaceUnmount": {',
  '      await stopWorkspaceHelper(p.workspaceKey);',
  '      mountPaths.delete(p.workspaceKey);',
  '      return await lfs.workspace.unmount(p.workspaceKey);',
  '    }',
    '    case "workspaceCommit": {',
    '      if (p.pruneCaches !== false && typeof lfs?.workspace?.exec === "function") {',
    '        try {',
    '          const helper = await openWorkspaceHelper(lfs, p.workspaceKey);',
    '          if (helper) await helper.call({ op: "pruneCaches", root: helper.defaultCwd }, rpcId);',
    '          else await runWorkspaceOpOneshot(lfs, p.workspaceKey, { op: "pruneCaches", root: mountPaths.get(p.workspaceKey) || "." });',
    '        } catch {}',
    '      }',
    '      return await lfs.workspace.commit(p.workspaceKey, p.message ? { message: p.message } : undefined);',
    '    }',
  '    case "workspaceExec": {',
  '      const helper = p.execSpec ? await openWorkspaceHelper(lfs, p.workspaceKey) : null;',
  '      if (helper) {',
  '        if (rpcId !== undefined) rpcWorkspaceMap.set(rpcId, p.workspaceKey);',
  '        try {',
  '          const spec = p.execSpec;',
  '          return await helper.call({',
  '            op: "exec",',
  '            ...(Array.isArray(spec.argv) ? { argv: spec.argv } : { command: spec.command }),',
  '            cwd: spec.cwd || helper.defaultCwd,',
  '            ...(spec.env ? { env: spec.env } : {}),',
  '            ...(spec.stdinBase64 !== undefined ? { stdinBase64: spec.stdinBase64 } : {}),',
  '            ...(spec.timeoutMs !== undefined ? { timeoutMs: spec.timeoutMs } : {}),',
  '          }, rpcId, onStream);',
  '        } finally { if (rpcId !== undefined) rpcWorkspaceMap.delete(rpcId); }',
  '      }',
  '      return await lfs.workspace.exec(p.workspaceKey, p.shellCommand);',
  '    }',
  '    case "workspaceFileOp": {',
  '      const helper = await openWorkspaceHelper(lfs, p.workspaceKey);',
  '      if (helper) return await helper.call(p.opPayload, rpcId, onStream);',
  '      return await runWorkspaceOpOneshot(lfs, p.workspaceKey, p.opPayload);',
  '    }',
  '    case "fileRead": {',
  '      try {',
  '        const raw = typeof lfs.file.readBytes === "function"',
  '          ? await lfs.file.readBytes(p.projectRef, p.branch, p.filePath)',
  '          : await lfs.file.read(p.projectRef, p.branch, p.filePath);',
  '        if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {',
  '          const b = Buffer.from(raw);',
  '          return { content: b.toString("base64"), encoding: "base64", size: b.byteLength };',
  '        }',
  '        if (raw && typeof raw === "object" && (Buffer.isBuffer(raw.bytes) || raw.bytes instanceof Uint8Array || Buffer.isBuffer(raw.data) || raw.data instanceof Uint8Array || Buffer.isBuffer(raw.content) || raw.content instanceof Uint8Array)) {',
  '          const b = Buffer.from(raw.bytes ?? raw.data ?? raw.content);',
  '          return { ...raw, content: b.toString("base64"), encoding: "base64", size: b.byteLength };',
  '        }',
  '        return raw;',
  '      } catch (err) {',
  '        if (!isBinaryUtf8Err(err)) throw err;',
  '        return await withEphemeralReadMount(lfs, p.projectRef, p.sandboxName, p.branch, (wsKey, mPath) =>',
  '          runWorkspaceOpOneshot(lfs, wsKey, {',
  '            op: "read",',
  '            filePath: joinMountPath(mPath, p.filePath),',
  '            encoding: "base64",',
  '            followSymlinks: p.followSymlinks !== false,',
  '            ...(p.maxBytes === undefined ? {} : { maxBytes: p.maxBytes }),',
  '            ...(p.offset === undefined ? {} : { offset: p.offset }),',
  '            ...(p.length === undefined ? {} : { length: p.length }),',
  '          }),',
  '        );',
  '      }',
  '    }',
  '    case "fileWrite": {',
  '      if (p.encoding === "base64" || String(p.content ?? "").includes("\\0")) {',
  '        return await withTempWriteMount(lfs, p.sandboxName, p.branch, async (wsKey, mPath) => {',
  '          const w = await runWorkspaceOpOneshot(lfs, wsKey, {',
  '            op: "write",',
  '            filePath: joinMountPath(mPath, p.filePath),',
  '            content: p.content,',
  '            encoding: p.encoding ?? "utf8",',
  '            ...(p.createOnly === undefined ? {} : { createOnly: p.createOnly }),',
  '            ...(p.mode === undefined ? {} : { mode: p.mode }),',
  '          });',
  '          const c = await lfs.workspace.commit(wsKey, { message: "mayfly: binary file write" });',
  '          return { stat: w?.stat, commit: c?.commit ?? c };',
  '        });',
  '      }',
  '      try {',
  '        await ensureParentDirs(lfs, p.projectRef, p.branch, p.filePath);',
  '        return await lfs.file.write(p.projectRef, p.branch, p.filePath, p.content);',
  '      } catch (err) {',
  '        if (!isBinaryUtf8Err(err)) throw err;',
  '        return await withTempWriteMount(lfs, p.sandboxName, p.branch, async (wsKey, mPath) => {',
  '          const w = await runWorkspaceOpOneshot(lfs, wsKey, { op: "write", filePath: joinMountPath(mPath, p.filePath), content: p.content, encoding: "utf8" });',
  '          const c = await lfs.workspace.commit(wsKey, { message: "mayfly: file write" });',
  '          return { stat: w?.stat, commit: c?.commit ?? c };',
  '        });',
  '      }',
  '    }',
  '    case "fileEdit": {',
  '      if (p.replaceAll) {',
  '        const cur = await lfs.file.read(p.projectRef, p.branch, p.filePath);',
  '        const text = typeof cur === "string" ? cur : String(cur?.text ?? cur?.content ?? "");',
  '        const parts = text.split(p.oldString);',
  '        if (parts.length <= 1) { const e = new Error("FS_EDIT_NOT_FOUND"); e.code = "FS_EDIT_NOT_FOUND"; throw e; }',
  '        const written = await lfs.file.write(p.projectRef, p.branch, p.filePath, parts.join(p.newString));',
  '        return { ...written, replacements: parts.length - 1 };',
  '      }',
  '      return await lfs.file.edit(p.projectRef, p.branch, p.filePath, { old: p.oldString, new: p.newString });',
  '    }',
  '    case "fileStat": return await lfs.file.stat(p.projectRef, p.branch, p.filePath);',
  '    case "fileList": {',
  '      const allItems = []; let fPos;',
  '      for (let guard = 0; guard < 2000; guard += 1) {',
  '        const page = fPos === undefined ? await lfs.file.list(p.projectRef, p.branch, p.filePath) : await lfs.file.list(p.projectRef, p.branch, p.filePath, { page_pos: fPos });',
  '        const pageItems = Array.isArray(page) ? page : (Array.isArray(page?.items) ? page.items : []);',
  '        allItems.push(...pageItems);',
  '        if (!page || Array.isArray(page) || page.has_more !== true || page.next_page_pos == null || page.next_page_pos === fPos) break;',
  '        fPos = page.next_page_pos;',
  '      }',
  '      return { items: allItems };',
  '    }',
  '    case "fileDelete": return await lfs.file.rm(p.projectRef, p.branch, p.filePath);',
  '    case "fileMove": return await lfs.file.mv(p.projectRef, p.branch, p.fromPath, p.toPath);',
  '    case "fileReadBatch": {',
  '      return await withEphemeralReadMount(lfs, p.projectRef, p.sandboxName, p.branch, (wsKey, mPath) =>',
  '        runWorkspaceOpOneshot(lfs, wsKey, {',
  '          op: "batchRead",',
  '          root: mPath,',
  '          paths: p.paths ?? [],',
  '          allowMissing: p.allowMissing === true,',
  '          ...(p.maxFileBytes === undefined ? {} : { maxFileBytes: p.maxFileBytes }),',
  '        }),',
  '      );',
  '    }',
  '    case "fileHashBatch": {',
  '      return await withEphemeralReadMount(lfs, p.projectRef, p.sandboxName, p.branch, (wsKey, mPath) => {',
  '        const countRoot = typeof p.countSubdir === "string"',
  '          ? (p.countSubdir === "" ? mPath : `${mPath}/${p.countSubdir}`)',
  '          : undefined;',
  '        return runWorkspaceOpOneshot(lfs, wsKey, {',
  '          op: "batchHash",',
  '          root: mPath,',
  '          paths: p.paths ?? [],',
  '          ...(countRoot === undefined ? {} : { countRoot }),',
  '        });',
  '      });',
  '    }',
  '    default: { const err = new Error("Unknown action: " + String(action)); err.code = "InvalidInput"; throw err; }',
  '  }',
  '};',
  'const dispatchAction = (lfs, action, p, rpcId, onStream) => {',
  '  if (action === "workspaceExec" || action === "workspaceFileOp") {',
  '    return dispatchCore(lfs, action, p ?? {}, rpcId, onStream);',
  '  }',
  '  return withControlLock(() => dispatchCore(lfs, action, p ?? {}, rpcId, onStream));',
  '};',
  'if (process.env.MAYFLY_WORKER_MODE === "resident") {',
  '  let lfs = null;',
  '  try {',
  '    if (process.env.LAYERFS_HOME) { mkdirSync(process.env.LAYERFS_HOME, { recursive: true, mode: 0o700 }); chmodSync(process.env.LAYERFS_HOME, 0o700); }',
  '    if (process.env.XDG_CACHE_HOME) { mkdirSync(process.env.XDG_CACHE_HOME, { recursive: true, mode: 0o755 }); }',
  '    const mod = await import(process.env.MAYFLY_LAYERFS_SDK || "/opt/layerfs/sdk/node/src/index.js");',
  '    lfs = mod.default ?? mod;',
  '    emit({ ready: true });',
  '  } catch (err) {',
  '    emit({ ready: false, error: { code: err?.code ?? "ExecFailed", message: err?.message ?? String(err) } });',
  '    process.exit(1);',
  '  }',
  '  let shuttingDown = false;',
  '  const shutdownWorker = async () => {',
  '    if (shuttingDown) return;',
  '    shuttingDown = true;',
  '    await stopAllHelpers();',
  '    try { if (lfs && typeof lfs.close === "function") await lfs.close(); } catch {}',
  '    process.exit(0);',
  '  };',
  '  process.stdin.setEncoding("utf8");',
  '  let stdinBuf = "";',
  '  process.stdin.on("data", chunk => {',
  '    stdinBuf += chunk; let nl;',
  '    while ((nl = stdinBuf.indexOf("\\n")) !== -1) {',
  '      const line = stdinBuf.slice(0, nl).trim(); stdinBuf = stdinBuf.slice(nl + 1);',
  '      if (!line) continue;',
  '      let msg; try { msg = JSON.parse(line); } catch { continue; }',
  '      if (msg.cancel === true && msg.id !== undefined) {',
  '        const wsKey = rpcWorkspaceMap.get(msg.id);',
  '        if (wsKey) helpers.get(wsKey)?.cancel(msg.id);',
  '        continue;',
  '      }',
  '      const id = msg.id;',
  '      void (async () => {',
  '        try {',
  '          const result = await dispatchAction(lfs, msg.action, msg.params ?? {}, id, (stream, text) => emit({ id, stream, chunk: text }));',
  '          emit({ id, ok: true, result });',
  '        } catch (err) {',
  '          emit({ id, ok: false, error: { code: err?.code ?? "ExecFailed", message: err?.message ?? String(err), detail: err?.detail } });',
  '        }',
  '      })();',
  '    }',
  '  });',
  '  process.stdin.on("end", () => { void shutdownWorker(); });',
  '} else {',
  '  const payload = JSON.parse(readFileSync(0, "utf8"));',
  '  const mod = await import(payload.sdkPath);',
  '  const lfs = mod.default ?? mod;',
  '  try {',
  '    const result = await dispatchAction(lfs, payload.action, payload.params ?? {});',
  '    emit({ ok: true, result });',
  '  } catch (err) {',
  '    emit({ ok: false, error: { code: err?.code ?? "ExecFailed", message: err?.message ?? String(err), detail: err?.detail } });',
  '  } finally {',
  '    await lfs.close();',
  '  }',
  '}',
].join('\n')

/** Build the one-shot `node --input-type=module` command string for fallback `exec` RPCs. */
export function buildOneshotRpcCommand(): string {
  return `UV_THREADPOOL_SIZE=64 node --input-type=module -e ${posixSingleQuote(LAYERFS_WORKER_SCRIPT)}`
}

/** Build the persistent `exec node --input-type=module` command string for `startSession`. */
export function buildResidentWorkerCommand(sdkPath: string): string {
  return `UV_THREADPOOL_SIZE=64 MAYFLY_WORKER_MODE=resident MAYFLY_LAYERFS_SDK=${posixSingleQuote(sdkPath)} exec node --input-type=module -e ${posixSingleQuote(LAYERFS_WORKER_SCRIPT)}`
}

/** Structured RPC response envelope emitted by the resident or one-shot LayerFS worker. */
export interface ResidentRpcEnvelope {
  readonly ok: boolean
  readonly result?: unknown
  readonly error?: Readonly<Record<string, unknown>>
}

/** Callback for launching a persistent `SandboxProcessSession` on the target sandbox. */
export type ResidentSessionStarter = (
  request: SandboxSessionStartRequest,
  instance?: SandboxInstance,
) => Promise<SandboxProcessSession>

/** Configuration for `LayerFsResidentClient`. */
export interface LayerFsResidentClientOptions {
  readonly startSession: ResidentSessionStarter
  readonly sdkPath: string
  readonly env: Readonly<Record<string, string>>
  readonly startupTimeoutMs?: number
  readonly closeGraceMs?: number
}

/** Per-call dispatch options for `LayerFsResidentClient.request`. */
export interface ResidentRpcCallOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly instance?: SandboxInstance
  readonly onStdout?: (chunk: string) => void
  readonly onStderr?: (chunk: string) => void
}

class WorkerDisconnectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WorkerDisconnectedError'
  }
}

class WorkerAbortError extends Error {
  constructor(cause?: unknown) {
    super('LayerFS resident RPC aborted', cause === undefined ? undefined : { cause })
    this.name = 'WorkerAbortError'
  }
}

class WorkerTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`LayerFS resident RPC timed out after ${String(timeoutMs)}ms`)
    this.name = 'WorkerTimeoutError'
  }
}

interface PendingRpcEntry {
  readonly session: SandboxProcessSession
  readonly resolve: (envelope: ResidentRpcEnvelope) => void
  readonly reject: (err: unknown) => void
  readonly cleanup: () => void
  readonly onStdout: ((chunk: string) => void) | undefined
  readonly onStderr: ((chunk: string) => void) | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isIdempotentWorkerRequest(action: string, params: Record<string, unknown>): boolean {
  if (IDEMPOTENT_WORKER_ACTIONS.has(action)) return true
  if (action === 'workspaceFileOp' && isRecord(params['opPayload'])) {
    const op = params['opPayload']['op']
    return typeof op === 'string' && IDEMPOTENT_WORKSPACE_FILE_OPS.has(op)
  }
  return false
}

function isTransientGatewayStartupError(err: unknown): boolean {
  if (isRecord(err)) {
    const statusCode = err['statusCode']
    if (statusCode === 502 || statusCode === 503 || statusCode === 504) {
      return true
    }
  }
  const msg = err instanceof Error ? err.message : String(err)
  return TRANSIENT_GATEWAY_HTTP_RE.test(msg)
}

function ignoreError(): void {}

/**
 * Host-side multiplexed NDJSON client over a persistent `SandboxProcessSession`.
 * Holds zero `SandboxLeaseManager` leases while idle, serializes stdin writes,
 * supports per-request cancellation/streaming, and respawns once on stale streams.
 */
export class LayerFsResidentClient {
  readonly #startSession: ResidentSessionStarter
  readonly #sdkPath: string
  readonly #env: Readonly<Record<string, string>>
  readonly #startupTimeoutMs: number
  readonly #closeGraceMs: number
  readonly #startupRetryDelayMs: number

  #session: SandboxProcessSession | null = null
  #boundInstanceId: string | null = null
  #bootFlight: Promise<SandboxProcessSession> | null = null
  #nextId = 1
  readonly #pending = new Map<number, PendingRpcEntry>()
  readonly #closingSessions = new WeakMap<SandboxProcessSession, Promise<void>>()

  constructor(options: LayerFsResidentClientOptions & { readonly startupRetryDelayMs?: number }) {
    this.#startSession = options.startSession
    this.#sdkPath = options.sdkPath
    this.#env = options.env
    this.#startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_WORKER_STARTUP_TIMEOUT_MS
    this.#closeGraceMs = options.closeGraceMs ?? DEFAULT_WORKER_CLOSE_GRACE_MS
    this.#startupRetryDelayMs = options.startupRetryDelayMs ?? DEFAULT_STARTUP_RETRY_DELAY_MS
  }

  /** Whether an active resident worker process session is currently connected. */
  get isConnected(): boolean {
    return this.#session !== null && this.#session.alive
  }

  /** Dispatch one multiplexed RPC action to the resident worker, respawning once if disconnected. */
  async request(
    action: string,
    params: Record<string, unknown>,
    options: ResidentRpcCallOptions = {},
  ): Promise<{ readonly envelope?: ResidentRpcEnvelope, readonly timedOut?: boolean, readonly aborted?: boolean }> {
    if (options.signal?.aborted) {
      return { aborted: true }
    }
    return this.#requestWithRetry(action, params, options, true)
  }

  /** Gracefully close stdin so the resident worker stops all `ws-helper`s and calls `lfs.close()`. */
  async close(): Promise<void> {
    this.#bootFlight = null
    const session = this.#session
    if (session === null) {
      this.#boundInstanceId = null
      this.#failPendingForSession(null, new WorkerDisconnectedError('LayerFS resident session closed'))
      return
    }
    await this.#closeSession(session)
  }

  async #closeSession(session: SandboxProcessSession): Promise<void> {
    if (this.#session === session) {
      this.#session = null
      this.#boundInstanceId = null
    }
    this.#failPendingForSession(session, new WorkerDisconnectedError('LayerFS resident session closed'))

    const existing = this.#closingSessions.get(session)
    if (existing !== undefined) {
      return existing
    }

    const closeTask = (async () => {
      try {
        if (session.alive) {
          await session.closeStdin()
        }
        let timer!: ReturnType<typeof setTimeout>
        const exitedInTime = await Promise.race([
          session.closed.then(() => true),
          new Promise<boolean>(resolve => {
            timer = setTimeout(() => resolve(false), this.#closeGraceMs)
            timer.unref?.()
          }),
        ])
        clearTimeout(timer)
        if (!exitedInTime) {
          await session.kill()
        }
      } catch {
        await session.kill().catch(ignoreError)
      }
    })()

    this.#closingSessions.set(session, closeTask)
    return closeTask
  }

  async #requestWithRetry(
    action: string,
    params: Record<string, unknown>,
    options: ResidentRpcCallOptions,
    allowRespawn: boolean,
  ): Promise<{ readonly envelope?: ResidentRpcEnvelope, readonly timedOut?: boolean, readonly aborted?: boolean }> {
    let session: SandboxProcessSession
    try {
      session = await this.#ensureSession(options.instance, options.signal)
    } catch (err) {
      if (options.signal?.aborted || err instanceof WorkerAbortError) {
        return { aborted: true }
      }
      throw err
    }

    const id = this.#nextId++
    let writeSucceeded = false
    const idempotent = isIdempotentWorkerRequest(action, params)

    try {
      const envelope = await new Promise<ResidentRpcEnvelope>((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | null = null
        let settled = false

        const cleanup = () => {
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
          if (options.signal !== undefined) {
            options.signal.removeEventListener('abort', onAbort)
          }
        }

        const sendCancel = () => {
          if (session.alive) {
            void session.writeStdin(`${JSON.stringify({ id, cancel: true })}\n`).catch(ignoreError)
          }
        }

        const settle = (fn: () => void) => {
          if (settled) return
          settled = true
          cleanup()
          fn()
        }

        const onAbort = () => {
          settle(() => {
            this.#pending.delete(id)
            sendCancel()
            reject(new WorkerAbortError(options.signal?.reason))
          })
        }

        if (options.signal !== undefined) {
          options.signal.addEventListener('abort', onAbort, { once: true })
        }

        if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
          timer = setTimeout(() => {
            settle(() => {
              this.#pending.delete(id)
              sendCancel()
              reject(new WorkerTimeoutError(options.timeoutMs!))
            })
          }, options.timeoutMs)
          timer.unref?.()
        }

        this.#pending.set(id, {
          session,
          resolve: env => settle(() => resolve(env)),
          reject: err => settle(() => reject(err)),
          cleanup,
          onStdout: options.onStdout,
          onStderr: options.onStderr,
        })

        const line = `${JSON.stringify({ id, action, params })}\n`
        session.writeStdin(line, options.signal).then(
          () => { writeSucceeded = true },
          writeErr => {
            settle(() => {
              this.#pending.delete(id)
              reject(writeErr)
            })
          },
        )
      })

      return { envelope }
    } catch (err) {
      if (err instanceof WorkerAbortError || options.signal?.aborted) {
        return { aborted: true }
      }
      if (err instanceof WorkerTimeoutError) {
        if (action !== 'workspaceExec' && action !== 'workspaceFileOp') {
          await this.#closeSession(session)
          if (allowRespawn && idempotent) {
            return this.#requestWithRetry(action, params, options, false)
          }
        }
        return { timedOut: true }
      }
      const canRetry = allowRespawn && (!writeSucceeded || idempotent)
      if (canRetry) {
        await this.#closeSession(session)
        return this.#requestWithRetry(action, params, options, false)
      }
      throw err
    }
  }

  async #ensureSession(instance?: SandboxInstance, callerSignal?: AbortSignal): Promise<SandboxProcessSession> {
    callerSignal?.throwIfAborted()
    if (
      instance !== undefined
      && this.#boundInstanceId !== null
      && this.#boundInstanceId !== instance.id
      && this.#session !== null
    ) {
      await this.#closeSession(this.#session)
    }

    if (this.#session !== null && this.#session.alive) {
      return this.#session
    }

    if (this.#bootFlight === null) {
      this.#bootFlight = this.#spawnWorkerSession(instance).finally(() => {
        this.#bootFlight = null
      })
    }

    if (callerSignal === undefined) {
      return this.#bootFlight
    }

    return new Promise<SandboxProcessSession>((resolve, reject) => {
      const onAbort = () => {
        reject(new WorkerAbortError(callerSignal.reason))
      }
      callerSignal.addEventListener('abort', onAbort, { once: true })
      this.#bootFlight!.then(
        sess => {
          callerSignal.removeEventListener('abort', onAbort)
          resolve(sess)
        },
        err => {
          callerSignal.removeEventListener('abort', onAbort)
          reject(err)
        },
      )
    })
  }

  async #spawnWorkerSession(instance?: SandboxInstance): Promise<SandboxProcessSession> {
    let lastErr: unknown
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await this.#spawnWorkerSessionOnce(instance)
      } catch (err) {
        lastErr = err
        if (attempt > 0 || !isTransientGatewayStartupError(err)) {
          throw err
        }
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, this.#startupRetryDelayMs)
          t.unref?.()
        })
      }
    }
    throw lastErr
  }

  async #spawnWorkerSessionOnce(instance?: SandboxInstance): Promise<SandboxProcessSession> {
    let stdoutBuffer = ''
    let resolveReady!: () => void
    let rejectReady!: (err: unknown) => void
    let readySettled = false
    const readyPromise = new Promise<void>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })

    let stderrTail = ''
    const startupController = new AbortController()
    const timer = setTimeout(() => {
      if (!readySettled) {
        readySettled = true
        startupController.abort()
        rejectReady(new WorkerTimeoutError(this.#startupTimeoutMs))
      }
    }, this.#startupTimeoutMs)
    timer.unref?.()

    let sessionRef: SandboxProcessSession | null = null
    let session: SandboxProcessSession
    try {
      session = await this.#startSession(
        {
          command: buildResidentWorkerCommand(this.#sdkPath),
          env: this.#env,
          signal: startupController.signal,
          onStdout: chunk => {
            stdoutBuffer = this.#handleStdoutChunk(sessionRef, stdoutBuffer, chunk, {
              isReady: () => readySettled,
              onReady: () => {
                readySettled = true
                clearTimeout(timer)
                resolveReady()
              },
              onBootError: message => {
                readySettled = true
                clearTimeout(timer)
                rejectReady(new Error(message))
              },
            })
          },
          onStderr: chunk => {
            stderrTail = (stderrTail + chunk).slice(-2048)
          },
        },
        instance,
      )
      sessionRef = session
    } catch (err) {
      clearTimeout(timer)
      throw err
    }

    void session.closed.then(() => {
      if (this.#session === session) {
        this.#session = null
        this.#boundInstanceId = null
      }
      const suffix = stderrTail.trim() ? `: ${stderrTail.trim()}` : ''
      if (!readySettled) {
        readySettled = true
        clearTimeout(timer)
        rejectReady(new WorkerDisconnectedError(`LayerFS resident worker exited during startup${suffix}`))
      }
      this.#failPendingForSession(session, new WorkerDisconnectedError(`LayerFS resident worker disconnected${suffix}`))
    })

    try {
      await readyPromise
    } catch (err) {
      await session.kill().catch(ignoreError)
      throw err
    }

    this.#session = session
    this.#boundInstanceId = instance?.id ?? null
    return session
  }

  #handleStdoutChunk(
    session: SandboxProcessSession | null,
    currentBuffer: string,
    chunk: string,
    boot: {
      readonly isReady: () => boolean
      readonly onReady: () => void
      readonly onBootError: (message: string) => void
    },
  ): string {
    let buf = currentBuffer + chunk
    let nl: number
    while ((nl = buf.indexOf('\n')) !== -1) {
      const rawLine = buf.slice(0, nl).replace(/\r$/u, '')
      buf = buf.slice(nl + 1)
      if (!rawLine.startsWith(LAYERFS_WORKER_SENTINEL)) continue
      const jsonText = rawLine.slice(LAYERFS_WORKER_SENTINEL.length)
      let parsed: unknown
      try {
        parsed = JSON.parse(jsonText)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue

      if (!boot.isReady() && typeof parsed['ready'] === 'boolean') {
        if (parsed['ready']) {
          boot.onReady()
        } else {
          const errObj = isRecord(parsed['error']) ? parsed['error'] : {}
          const msg = typeof errObj['message'] === 'string' ? errObj['message'] : 'LayerFS resident worker boot failed'
          boot.onBootError(msg)
        }
        continue
      }

      const id = parsed['id']
      if (typeof id !== 'number') continue
      const entry = this.#pending.get(id)
      if (entry === undefined || (session !== null && entry.session !== session)) continue

      if (typeof parsed['stream'] === 'string' && typeof parsed['chunk'] === 'string') {
        if (parsed['stream'] === 'stdout') entry.onStdout?.(parsed['chunk'])
        else if (parsed['stream'] === 'stderr') entry.onStderr?.(parsed['chunk'])
        continue
      }

      if (typeof parsed['ok'] === 'boolean') {
        this.#pending.delete(id)
        entry.resolve({
          ok: parsed['ok'],
          ...(parsed['result'] === undefined ? {} : { result: parsed['result'] }),
          ...(isRecord(parsed['error']) ? { error: parsed['error'] } : {}),
        })
      }
    }
    return buf
  }

  #failPendingForSession(session: SandboxProcessSession | null, err: unknown): void {
    for (const [id, entry] of [...this.#pending.entries()]) {
      if (session !== null && entry.session !== session) continue
      this.#pending.delete(id)
      entry.cleanup()
      entry.reject(err)
    }
  }
}
