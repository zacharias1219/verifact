import type { ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

/**
 * Hidden-test runtime (fix for QA PR #4 defects I and J).
 *
 * Two processes under two uids, joined only by pipes the host brokers:
 * - harness (uid 10002): loads the hidden test file, owns the assertions, and reports the result on its own
 *   stderr, bound to a per-test token it reads as the first stdin line.
 * - worker (runner_app, uid 10001): loads code under test and answers call/get/exec requests.
 * The worker never sees the test source, its path, or the token, and cannot write the harness's stderr.
 * Its exit code means nothing: a pass needs the token-bound report with at least one assertion and no failure.
 */

/** JSON with markers for undefined, non-finite numbers, bigint, and functions (shared by both sides). */
const CODEC = String.raw`
const enc = (_k, x) => x === undefined ? { __vf: 'u' } : typeof x === 'bigint' ? { __vf: 'b', v: String(x) }
  : typeof x === 'number' && !Number.isFinite(x) ? { __vf: 'n', v: String(x) } : typeof x === 'function' ? { __vf: 'f' } : x;
const dec = (_k, x) => {
  if (!x || typeof x !== 'object' || Array.isArray(x) || typeof x.__vf !== 'string') return x;
  if (x.__vf === 'u') return undefined; if (x.__vf === 'b') return BigInt(x.v); if (x.__vf === 'n') return Number(x.v);
  if (x.__vf === 'f') return '[function]'; return x;
};
const _stringify = JSON.stringify, _parse = JSON.parse;
const pack = (m) => _stringify(m, enc) + '\n';
const unpack = (s) => _parse(s, dec);
`;

export const WORKER_SOURCE = String.raw`'use strict';
const out = process.stdout.write.bind(process.stdout);
// Code under test may print freely; only this worker's replies use the real stdout.
process.stdout.write = (c, ...r) => process.stderr.write(c, ...r);
const path = require('path'), { spawnSync } = require('child_process');
${CODEC}
const load = (p) => require(path.isAbsolute(p) ? p : path.resolve(process.cwd(), p));
const reply = (m) => out(pack(m));
async function handle(m) {
  try {
    if (m.op === 'call') {
      const mod = load(m.module);
      const fn = m.export == null ? mod : mod[m.export];
      if (typeof fn !== 'function') throw new TypeError('not a function: ' + (m.export == null ? 'module.exports' : m.export));
      reply({ id: m.id, ok: true, value: await fn(...(m.args || [])) });
    } else if (m.op === 'get') {
      const mod = load(m.module);
      reply({ id: m.id, ok: true, value: m.export == null ? mod : mod[m.export] });
    } else if (m.op === 'exec') {
      if (!Array.isArray(m.cmd) || m.cmd.length === 0) throw new TypeError('exec needs a command');
      const r = spawnSync(m.cmd[0], m.cmd.slice(1), { cwd: process.cwd(), input: m.input || '', encoding: 'utf8', timeout: m.timeoutMs || 60000, maxBuffer: 16 * 1024 * 1024 });
      reply({ id: m.id, ok: true, value: { code: r.status, signal: r.signal, stdout: r.stdout || '', stderr: r.stderr || '' } });
    } else throw new Error('unknown op');
  } catch (e) {
    reply({ id: m.id, ok: false, error: { name: String((e && e.name) || 'Error'), message: String((e && e.message) || e).slice(0, 2000) } });
  }
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = unpack(line); } catch { continue; } handle(m); }
});
process.stdin.on('end', () => process.exit(0));
`;

export const HARNESS_SOURCE = String.raw`'use strict';
// Defence in depth (QA PR #4 defect N); the room's file permissions are the real control. Capture what the
// pass report depends on before the test file loads. The report goes straight to fd 2 and the process ends
// through reallyExit, so hooking process.stderr, fs, process.exit, or exit handlers cannot change it.
const nodeModule = require('module'), nodeFs = require('fs'), nodePath = require('path'), nodeUrl = require('url');
const toWorker = process.stdout.write.bind(process.stdout);
const writeSync = nodeFs.writeSync, exitNow = process.reallyExit.bind(process), bufferFrom = Buffer.from.bind(Buffer);
const realpath = nodeFs.realpathSync.native, fileURLToPath = nodeUrl.fileURLToPath;
const toHost = (s) => {
  const b = bufferFrom(s);
  for (let off = 0; off < b.length; ) {
    try { off += writeSync(2, b, off); } catch (e) { if (e.code !== 'EAGAIN') throw e; }
  }
};
process.stdout.write = (c, ...r) => process.stderr.write(c, ...r);
const assertLib = require('assert');
const assertFns = Object.freeze(Object.fromEntries(Object.keys(assertLib).filter((k) => typeof assertLib[k] === 'function').map((k) => [k, assertLib[k]])));
const AssertionErrorType = assertLib.AssertionError;
${CODEC}
const file = realpath(process.argv[2]);
const runtimeDir = nodePath.dirname(realpath(process.argv[1])) + nodePath.sep;
let token = null, buf = '', nextId = 1, closed = false, protocolError = false, refused = false, assertions = 0, done = false;
// Module guard: the hidden test may load only Node builtins, its own file, and the root-owned runtime, and may
// not run strings as code (a worker reply could be one). Builtins that execute code are refused too.
const CODE_RUNNERS = new Set(['child_process', 'cluster', 'inspector', 'module', 'repl', 'test', 'vm', 'wasi', 'worker_threads']);
const runsCode = (name) => CODE_RUNNERS.has(String(name).replace(/^node:/, '').split('/')[0]);
const refuse = () => {
  refused = true;
  const e = new Error('hidden tests may load only non-executing Node builtins; reach code under test through call/get/exec');
  e.code = 'ERR_VF_CODE_REFUSED';
  throw e;
};
const mayLoad = (url) => {
  if (typeof url !== 'string') return false;
  if (url.startsWith('node:')) return !runsCode(url);
  if (!url.startsWith('file:')) return false;
  try { const p = realpath(fileURLToPath(url)); return p === file || p.startsWith(runtimeDir); } catch { return false; }
};
const guarded = typeof nodeModule.registerHooks === 'function';
if (guarded) {
  nodeModule.registerHooks({
    resolve(specifier, context, next) { const r = next(specifier, context); return mayLoad(r && r.url) ? r : refuse(); },
    load(url, context, next) { return mayLoad(url) ? next(url, context) : refuse(); },
  });
  const pin = (o, k, value) => Object.defineProperty(o, k, { value, writable: false, configurable: false });
  const getBuiltin = process.getBuiltinModule;
  pin(process, 'getBuiltinModule', (name) => (runsCode(name) ? refuse() : getBuiltin.call(process, name)));
  for (const k of ['dlopen', 'binding', '_linkedBinding']) pin(process, k, refuse);
  pin(globalThis, 'eval', refuse);
  for (const fn of [function () {}, async function () {}, function* () {}, async function* () {}]) {
    const proto = Object.getPrototypeOf(fn);
    const Blocked = function Function() { return refuse(); };
    Blocked.prototype = proto; // keeps instanceof and error formatting working
    pin(proto, 'constructor', Blocked);
    if (proto === Function.prototype) pin(globalThis, 'Function', Blocked);
  }
}
const pending = new Map();
const finish = (o) => {
  if (done) return; done = true;
  toHost('\nVF-HARNESS-RESULT ' + token + ' ' + _stringify(o) + '\n');
  exitNow(o.ok ? 0 : 1);
};
const rpc = (m) => {
  if (closed) return Promise.reject(new Error('worker closed'));
  const id = nextId++;
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); toWorker(pack(Object.assign({}, m, { id }))); });
};
const call = (module, exportName, ...args) => rpc({ op: 'call', module, export: exportName == null ? null : exportName, args });
const get = (module, exportName) => rpc({ op: 'get', module, export: exportName == null ? null : exportName });
const exec = (cmd, opts) => rpc({ op: 'exec', cmd, input: (opts && opts.input) || '', timeoutMs: (opts && opts.timeoutMs) || 60000 });
const counted = (v) => { assertions++; return v; };
const assert = new Proxy({}, { get: (_t, k) => {
  if (k === 'AssertionError') return AssertionErrorType;
  const f = assertFns[k];
  if (typeof f !== 'function') return undefined;
  return (...a) => { const r = f.apply(assertLib, a); return r && typeof r.then === 'function' ? r.then(counted) : counted(r); };
} });
const onReply = (line) => {
  let m; try { m = unpack(line); } catch { protocolError = true; return; }
  const p = m && pending.get(m.id);
  if (!p) { protocolError = true; return; }
  pending.delete(m.id);
  if (m.ok === true) p.resolve(m.value);
  else { const e = new Error((m.error && m.error.message) || 'worker error'); e.name = 'WorkerError'; p.reject(e); }
};
async function start() {
  try {
    if (!guarded) return finish({ ok: false, category: 'no_module_guard', assertions });
    const test = require(file);
    Object.defineProperty(nodeModule.prototype, '_compile', { value: refuse, writable: false, configurable: false });
    if (typeof test !== 'function') throw new TypeError('hidden test must export an async function');
    await test({ call, get, exec, assert });
    if (refused) return finish({ ok: false, category: 'module_refused', assertions }); // also when the test swallowed it
    if (protocolError) return finish({ ok: false, category: 'protocol_error', assertions });
    if (assertions === 0) return finish({ ok: false, category: 'no_assertions', assertions });
    finish({ ok: true, assertions });
  } catch (e) {
    if (refused) return finish({ ok: false, category: 'module_refused', assertions });
    finish({ ok: false, category: e && (e instanceof AssertionErrorType || e.code === 'ERR_ASSERTION') ? 'assertion_failed' : 'error', assertions });
  }
}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (token === null) { token = line.trim(); start(); } else onReply(line);
  }
});
process.stdin.on('end', () => {
  closed = true;
  for (const p of pending.values()) p.reject(new Error('worker closed'));
  pending.clear();
});
`;

export interface ChildLike {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(): void;
  exited: Promise<number | null>;
}

export function childLike(cp: ChildProcess): ChildLike {
  const exited = new Promise<number | null>((resolve) => {
    cp.on('close', (code) => resolve(code));
    cp.on('error', () => resolve(null));
  });
  for (const s of [cp.stdin, cp.stdout, cp.stderr]) s?.on('error', () => undefined);
  return { stdin: cp.stdin!, stdout: cp.stdout!, stderr: cp.stderr!, kill: () => void cp.kill('SIGKILL'), exited };
}

export type HarnessStatus = 'pass' | 'assertion_failed' | 'error' | 'timeout';

export interface HarnessOutcome {
  status: HarnessStatus;
  assertions: number;
  harnessExit: number | null;
  /** Host-side diagnostics only; never sent to the Builder. */
  harnessStderr: string;
  workerStderr: string;
}

const MAX_CAPTURE = 64 * 1024;

/**
 * Wire one harness and one worker: token first, then harness stdout -> worker stdin and worker stdout ->
 * harness stdin. The result comes only from a single `VF-HARNESS-RESULT <token> {...}` line on the
 * harness's own stderr, plus harness exit code 0.
 */
export async function pairHarness(o: { harness: ChildLike; worker: ChildLike; token: string; timeoutMs: number }): Promise<HarnessOutcome> {
  if (!/^[0-9a-f]{64}$/.test(o.token)) throw new Error('harness token must be 64 hex characters');
  let harnessStderr = '';
  let workerStderr = '';
  o.harness.stderr.setEncoding('utf8').on('data', (d: string) => {
    if (harnessStderr.length < MAX_CAPTURE) harnessStderr += d;
  });
  o.worker.stderr.setEncoding('utf8').on('data', (d: string) => {
    if (workerStderr.length < MAX_CAPTURE) workerStderr += d;
  });
  o.harness.stdin.write(`${o.token}\n`);
  o.harness.stdout.pipe(o.worker.stdin);
  o.worker.stdout.pipe(o.harness.stdin);

  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    o.harness.exited.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), o.timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  o.worker.stdin.end();
  o.worker.kill();
  if (timedOut) o.harness.kill();
  const harnessExit = timedOut ? null : await o.harness.exited;
  // Bounded wait for both killed processes, so none outlives the result (or keeps holding its cwd).
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all([o.worker.exited, o.harness.exited]),
    new Promise((r) => {
      grace = setTimeout(r, 2000);
    }),
  ]);
  clearTimeout(grace);

  const base = { harnessExit, harnessStderr: harnessStderr.slice(-4000), workerStderr: workerStderr.slice(-4000) };
  if (timedOut) return { status: 'timeout', assertions: 0, ...base };
  const lines = harnessStderr.split(/\r?\n/).filter((l) => l.startsWith(`VF-HARNESS-RESULT ${o.token} `));
  if (lines.length !== 1) return { status: 'error', assertions: 0, ...base };
  let r: { ok?: unknown; assertions?: unknown; category?: unknown };
  try {
    r = JSON.parse(lines[0]!.slice(`VF-HARNESS-RESULT ${o.token} `.length)) as typeof r;
  } catch {
    return { status: 'error', assertions: 0, ...base };
  }
  const assertions = Number.isSafeInteger(r.assertions) ? (r.assertions as number) : 0;
  if (r.ok === true && assertions > 0 && harnessExit === 0) return { status: 'pass', assertions, ...base };
  return { status: r.category === 'assertion_failed' ? 'assertion_failed' : 'error', assertions, ...base };
}
