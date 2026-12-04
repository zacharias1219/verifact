import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';

/**
 * Hidden-test runtime (fix for QA PR #4 defects I and J).
 *
 * Two processes under two uids, joined only by pipes the host brokers:
 * - harness (uid 10002): loads the hidden test file, owns the assertions, and reports the result on its own
 *   stderr, bound to a per-test token it reads as the first stdin line.
 * - worker, the code host (runner_app, uid 10001): loads code under test and answers call/get requests.
 * The host broker (`pairHarness`) ends the harness protocol. It gives the code host its own random ids, so harness ids
 * never reach code under test, and it has commands run outside the code host, under a third uid (PR #5 slice 2).
 * The worker never sees the test source, its path, or the token, and cannot write the harness's stderr.
 * Its exit code means nothing: a pass needs the token-bound report with at least one assertion and no failure.
 * Only an exception thrown by the called function reaches the test as a rejection. Any other worker failure
 * (it exits, a module does not load, an export is missing, a value or command cannot be handled) is a fault:
 * the harness ends at once with a failure, so no assertion or catch can absorb it (QA PR #4 defect O).
 * A debugger opened in either process is reported, because whoever attaches drives it: never a pass (defect V).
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

/**
 * Node flags for both processes (QA PR #4 defect V): SIGUSR1 never opens a debugger, also in the moment before their
 * own handlers are installed. Needs Node 22.14 or later in the Judge image.
 */
export const NODE_FLAGS: readonly string[] = ['--disable-sigusr1'];

export const WORKER_SOURCE = String.raw`'use strict';
// QA PR #4 defect V: SIGUSR1 opens Node's debugger unless it is handled.
process.on('SIGUSR1', () => {});
const inspector = require('inspector'), inspectorUrl = inspector.url, threads = require('worker_threads');
let inspected = false;
const inspecting = () => { if (inspectorUrl() !== undefined) inspected = true; return inspected; };
const noDebugger = () => {
  inspected = true;
  // A thread cannot set the main thread's flag, so it reports on stderr, where the host looks for this notice.
  if (!threads.isMainThread) try { require('fs').writeSync(2, '\nDebugger listening on ws refused in a thread\n'); } catch {}
  throw new Error('the debugger is not available here');
};
const pinned = (o, k, value) => Object.defineProperty(o, k, { value, writable: false, configurable: false });
for (const m of [inspector, require('inspector/promises')]) {
  pinned(m, 'open', noDebugger);
  pinned(m.Session.prototype, 'connectToMainThread', noDebugger);
}
const realBinding = process.binding;
pinned(process, 'binding', (name) => (String(name) === 'inspector' ? noDebugger() : realBinding.call(process, name)));
// Threads load their own copies of these modules, so this file is preloaded into each one and stops after the guards.
const RealThread = threads.Worker;
const GuardedThread = new Proxy(RealThread, {
  construct(target, [script, options], self) {
    const o = Object.assign({}, options);
    o.execArgv = [].concat(o.execArgv || [], ['--require', __filename]);
    return Reflect.construct(target, [script, o], self === GuardedThread ? target : self);
  },
});
pinned(RealThread.prototype, 'constructor', GuardedThread);
pinned(threads, 'Worker', GuardedThread);
if (!threads.isMainThread) return;
const out = process.stdout.write.bind(process.stdout);
// Code under test may print freely; only this worker's replies use the real stdout.
process.stdout.write = (c, ...r) => process.stderr.write(c, ...r);
const path = require('path');
process.umask(0o002); // commands run under another uid and share files through the group
${CODEC}
const load = (p) => require(path.isAbsolute(p) ? p : path.resolve(process.cwd(), p));
const line = (m) => { if (inspecting()) m.inspector = true; return pack(m); };
const reply = (m) => out(line(m));
const read = (f, fallback) => { try { return f(); } catch { return fallback; } };
const describe = (e) => {
  const o = { name: read(() => String((e && e.name) || 'Error').slice(0, 200), 'Error'), message: read(() => String(e && e.message !== undefined ? e.message : e).slice(0, 2000), '') };
  const code = read(() => e.code, undefined);
  if (typeof code === 'string' || typeof code === 'number') o.code = code;
  return o;
};
async function handle(m) {
  const fault = (category, e) => reply({ id: m.id, ok: false, fault: category, error: describe(e) });
  const send = (value) => {
    let text;
    try { text = line({ id: m.id, ok: true, value }); } catch (e) { return fault('bad_reply', e); }
    out(text);
  };
  if (m.op === 'ping') return send(null);
  if (m.op !== 'call' && m.op !== 'get') return fault('bad_request', new Error('unknown op'));
  let mod, target, value;
  try { mod = load(m.module); } catch (e) { return fault('load_failed', e); }
  try { target = m.export == null ? mod : mod[m.export]; } catch (e) { return fault('bad_target', e); }
  if (m.op === 'get') return send(target);
  if (typeof target !== 'function') return fault('bad_target', new TypeError('not a function: ' + (m.export == null ? 'module.exports' : m.export)));
  try { value = await target(...(m.args || [])); } catch (e) { return reply({ id: m.id, ok: false, error: describe(e) }); }
  send(value);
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
process.on('SIGUSR1', () => {}); // never opens a debugger (defect V)
const inspectorUrl = require('inspector').url;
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
const { randomBytes } = require('crypto');
// Uncurried and null-prototype, so a test that replaces prototype methods cannot weaken the guard.
const startsWith = Function.prototype.call.bind(String.prototype.startsWith);
const AssertionErrorType = assertLib.AssertionError;
${CODEC}
const file = realpath(process.argv[2]);
const runtimeDir = nodePath.dirname(realpath(process.argv[1])) + nodePath.sep;
let token = null, control = null, buf = '', closed = false, protocolError = false, refused = false, inspected = false, assertions = 0, done = false;
// Module guard: the hidden test may load only Node builtins, its own file, and the root-owned runtime, and may
// not run strings as code (a worker reply could be one). Builtins that execute code are refused too.
const CODE_RUNNERS = Object.create(null);
for (const n of ['child_process', 'cluster', 'inspector', 'inspector/promises', 'module', 'repl', 'sqlite', 'test', 'test/reporters', 'vm', 'wasi', 'worker_threads']) CODE_RUNNERS[n] = CODE_RUNNERS['node:' + n] = true;
Object.freeze(CODE_RUNNERS);
const runsCode = (name) => CODE_RUNNERS[name] === true;
const refuse = () => {
  refused = true;
  const e = new Error('hidden tests may load only non-executing Node builtins; reach code under test through call/get/exec');
  e.code = 'ERR_VF_CODE_REFUSED';
  throw e;
};
const mayLoad = (url) => {
  if (typeof url !== 'string') return false;
  if (startsWith(url, 'node:')) return !runsCode(url);
  if (!startsWith(url, 'file:')) return false;
  try { const p = realpath(fileURLToPath(url)); return p === file || startsWith(p, runtimeDir); } catch { return false; }
};
const guarded = typeof nodeModule.registerHooks === 'function';
if (guarded) {
  nodeModule.registerHooks({
    resolve(specifier, context, next) { const r = next(specifier, context); return mayLoad(r && r.url) ? r : refuse(); },
    load(url, context, next) { return mayLoad(url) ? next(url, context) : refuse(); },
  });
  const pin = (o, k, value) => Object.defineProperty(o, k, { value, writable: false, configurable: false });
  const getBuiltin = process.getBuiltinModule.bind(process);
  pin(process, 'getBuiltinModule', (name) => { const id = '' + name; return runsCode(id) ? refuse() : getBuiltin(id); });
  for (const k of ['dlopen', 'binding', '_linkedBinding', 'execve']) pin(process, k, refuse);
  for (const k of ['registerHooks', 'register']) pin(nodeModule, k, refuse);
  // Compiles exactly one file, once: the hidden test. A reference saved by the test is already spent.
  const realCompile = nodeModule.prototype._compile;
  let compiled = false;
  pin(nodeModule.prototype, '_compile', function (content, filename, ...rest) {
    if (compiled || filename !== file) return refuse();
    compiled = true;
    return realCompile.call(this, content, filename, ...rest);
  });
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
  o.inspector = inspected || inspectorUrl() !== undefined;
  toHost('\nVF-HARNESS-RESULT ' + token + ' ' + _stringify(o) + '\n');
  exitNow(o.ok ? 0 : 1);
};
const FAULTS = new Set(['worker_closed', 'load_failed', 'bad_target', 'bad_reply', 'bad_request', 'exec_failed']);
/** Ends the harness at once, outside the test: nothing the test awaits or catches can turn it into a pass. */
const fault = (category) => finish({ ok: false, category: FAULTS.has(category) ? category : 'worker_fault', assertions });
const rpc = (m) => {
  if (closed) fault('worker_closed');
  const id = randomBytes(16).toString('hex'); // unguessable, so code under test cannot pre-write a reply
  let line;
  try { line = pack(Object.assign({}, m, { id })); } catch { fault('bad_request'); }
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); toWorker(line); });
};
let calls = 0; // call and get requests; the host judges a test that only runs commands differently
const call = (module, exportName, ...args) => (calls++, rpc({ op: 'call', module, export: exportName == null ? null : exportName, args }));
const get = (module, exportName) => (calls++, rpc({ op: 'get', module, export: exportName == null ? null : exportName }));
const exits = [], outputs = [];
const exec = (cmd, opts) => {
  if (!Array.isArray(cmd) || cmd.length === 0 || !cmd.every((a) => typeof a === 'string')) fault('bad_request');
  const i = exits.push(0) - 1;
  outputs[i] = null;
  // Replay: a controlled command is not run, so it leaves no state; it only exits and prints what the host says.
  const c = control === null ? undefined : [control].concat(control.with || []).find((x) => x.exec === i);
  if (c !== undefined && !c.run) { exits[i] = c.code; return Promise.resolve({ code: c.code, signal: null, stdout: c.stdout, stderr: c.stderr }); }
  return rpc({ op: 'exec', cmd, input: (opts && opts.input) || '', timeoutMs: (opts && opts.timeoutMs) || 60000 }).then((r) => {
    exits[i] = r && r.code;
    if (r && typeof r.stdout === 'string' && typeof r.stderr === 'string') outputs[i] = { stdout: r.stdout, stderr: r.stderr };
    return c === undefined ? r : Object.assign({}, r, { code: c.code });
  });
};
/** Outputs as reported to the host: entries past the size limit are null. */
const recorded = () => { let left = 256 * 1024; return outputs.map((x) => { left -= _stringify(x).length; return left < 0 ? null : x; }); };
const counted = (v) => { assertions++; return v; };
const track = (f, self) => (...a) => { const r = f.apply(self, a); return r && typeof r.then === 'function' ? r.then(counted) : counted(r); };
const makeAssert = (lib) => {
  const fns = new Map(Object.keys(lib).filter((k) => k !== 'strict' && k !== 'AssertionError' && typeof lib[k] === 'function').map((k) => [k, track(lib[k], lib)]));
  const ok = track(lib, undefined);
  return new Proxy(() => undefined, {
    apply: (_t, _self, a) => ok(...a),
    get: (_t, k) => (k === 'AssertionError' ? AssertionErrorType : k === 'strict' ? strictAssert : fns.get(k)),
    set: () => false,
  });
};
const strictAssert = makeAssert(assertLib.strict);
const assert = makeAssert(assertLib);
const THROWN = Object.assign(Object.create(null), { Error, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError });
const onReply = (line) => {
  let m; try { m = unpack(line); } catch { protocolError = true; return; }
  if (m && m.inspector === true) inspected = true;
  const p = m && pending.get(m.id);
  if (!p) { protocolError = true; return; }
  pending.delete(m.id);
  if (m.ok === true) return p.resolve(m.value);
  if (m.fault !== undefined) return fault(m.fault);
  const d = m.error || {}, name = String(d.name || 'Error');
  const e = new (THROWN[name] || Error)(String(d.message === undefined ? '' : d.message));
  if (e.name !== name) Object.defineProperty(e, 'name', { value: name, configurable: true, writable: true });
  if (d.code !== undefined) e.code = d.code;
  p.reject(e);
};
async function start() {
  try {
    if (!guarded) return finish({ ok: false, category: 'no_module_guard', assertions });
    const test = require(file);
    if (typeof test !== 'function') throw new TypeError('hidden test must export an async function');
    await test({ call, get, exec, assert });
    await rpc({ op: 'ping' }); // the worker must still be alive when the test ends
    if (refused) return finish({ ok: false, category: 'module_refused', assertions }); // also when the test swallowed it
    if (protocolError) return finish({ ok: false, category: 'protocol_error', assertions });
    if (assertions === 0) return finish({ ok: false, category: 'no_assertions', assertions });
    finish({ ok: true, assertions, calls, exits, outputs: recorded() });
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
    if (token === null) { token = line.slice(0, 64); control = line.length > 64 ? _parse(line.slice(64)) : null; start(); } else onReply(line);
  }
});
process.stdin.on('end', () => {
  closed = true;
  fault('worker_closed'); // the host closes this pipe only when the worker is gone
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
  /** call and get requests the test made (passing reports only); null when unknown. */
  calls: number | null;
  /** Harness-reported reason for a failure; null without a valid report. */
  category: string | null;
  /** Exit code of each exec, in call order (passing reports only). */
  exits: number[];
  /** What each exec printed, parallel to `exits`; null when it was too large to keep or malformed. */
  outputs: (ExecOutput | null)[];
  /** A debugger was opened, or asked for, in the worker or the harness at some point. */
  inspector: boolean;
  harnessExit: number | null;
  /** Host-side diagnostics only; never sent to the Builder. */
  harnessStderr: string;
  workerStderr: string;
}

export interface ExecOutput {
  stdout: string;
  stderr: string;
}

/** Replay of one exec, by call order. */
export interface ExecControl extends ExecOutput {
  exec: number;
  code: number;
  /** false: do not run it, answer with this output and code. true: run it and change only its code. */
  run: boolean;
  /** Further execs controlled in the same replay. */
  with?: ExecControl[];
}

/** A command the host runs outside the code host. */
export interface CommandRequest {
  cmd: string[];
  input: string;
  timeoutMs: number;
}
/** `failed`: it did not start, crashed, timed out, or printed too much. Never an exit code (defect O). */
export type CommandOutcome = { code: number; stdout: string; stderr: string } | { failed: string };
export type CommandRunnerFn = (r: CommandRequest) => Promise<CommandOutcome>;

/** Longest protocol line from either room process. */
const MAX_LINE = 32 * 1024 * 1024;

/** Larger than any report: recorded outputs are limited to 256 KB of JSON. */
const MAX_CAPTURE = 1024 * 1024;
const DEBUGGER_NOTICE = 'Debugger listening on ws';

type Json = Record<string, unknown>;

/**
 * Complete lines of a stream, each of bounded length. A longer one, or one that cannot be handled (its content is
 * untrusted), is bad input and ends the reading.
 */
function eachLine(stream: Readable, onLine: (line: string) => void, onBad: () => void): void {
  let parts: string[] = [];
  let length = 0;
  let over = false;
  const stop = () => {
    over = true;
    parts = [];
    onBad();
  };
  stream.setEncoding('utf8').on('data', (d: string) => {
    if (over) return;
    let from = 0;
    for (let i = d.indexOf('\n'); ; i = d.indexOf('\n', from)) {
      const piece = d.slice(from, i < 0 ? undefined : i);
      length += piece.length;
      if (length > MAX_LINE) {
        return stop();
      }
      parts.push(piece);
      if (i < 0) return;
      const line = parts.join('');
      parts = [];
      length = 0;
      from = i + 1;
      try {
        onLine(line);
      } catch {
        return stop();
      }
    }
  });
}

function asObject(line: string): Json | null {
  try {
    const m: unknown = JSON.parse(line);
    return m !== null && typeof m === 'object' && !Array.isArray(m) ? (m as Json) : null;
  } catch {
    return null;
  }
}

/**
 * Ends the harness protocol on the host, which handles data only. call/get/ping go to the code host under the broker's
 * own ids; commands go to `exec`, one at a time and in request order, as when the worker ran them. Anything off
 * protocol (a line that is too long or not a JSON object, an unknown or repeated id) calls `onFault`.
 */
function broker(o: { harness: ChildLike; worker: ChildLike; exec: CommandRunnerFn | undefined; onFault: () => void }): { close: () => void } {
  let open = true;
  const used = new Set<string>(); // harness ids
  const pending = new Map<string, string>(); // broker id -> harness id
  const fault = () => {
    if (!open) return;
    open = false;
    o.onFault();
  };
  const answer = (m: Json) => {
    if (open) o.harness.stdin.write(`${JSON.stringify(m)}\n`);
  };
  const command = async (id: string, m: Json) => {
    const { cmd, input, timeoutMs } = m;
    let r: CommandOutcome = { failed: 'not a valid command' };
    const valid =
      Array.isArray(cmd) && cmd.length > 0 && cmd.every((a) => typeof a === 'string' && !a.includes('\0')) && !(cmd[0] as string).startsWith('-') &&
      typeof input === 'string' && typeof timeoutMs === 'number' && timeoutMs > 0;
    if (valid && o.exec) r = await o.exec({ cmd: cmd as string[], input, timeoutMs }).catch((e: unknown) => ({ failed: String((e as Error)?.message ?? e) }));
    if ('failed' in r) answer({ id, ok: false, fault: 'exec_failed', error: { name: 'Error', message: r.failed.slice(0, 2000) } });
    else answer({ id, ok: true, value: { code: r.code, signal: null, stdout: r.stdout, stderr: r.stderr } });
  };
  const request = async (m: Json) => {
    if (!open) return;
    if (m.op === 'exec') return command(m.id as string, m);
    const id = randomBytes(16).toString('hex');
    pending.set(id, m.id as string);
    const { op, module, export: name, args } = m;
    o.worker.stdin.write(`${JSON.stringify(op === 'ping' ? { id, op } : op === 'get' ? { id, op, module, export: name } : { id, op, module, export: name, args })}\n`);
  };
  let queue = Promise.resolve();
  eachLine(
    o.harness.stdout,
    (line) => {
      const m = asObject(line);
      if (!m || typeof m.id !== 'string' || !/^[0-9a-f]{32}$/.test(m.id) || used.has(m.id) || !['call', 'get', 'ping', 'exec'].includes(m.op as string)) return fault();
      used.add(m.id);
      queue = queue.then(() => request(m));
    },
    fault,
  );
  eachLine(
    o.worker.stdout,
    (line) => {
      const m = asObject(line);
      const id = m && typeof m.id === 'string' ? pending.get(m.id) : undefined;
      if (!m || id === undefined) return fault();
      pending.delete(m.id as string); // at most one reply per id
      const inspector = m.inspector === true ? { inspector: true } : {};
      if (m.ok === true) answer({ id, ok: true, value: m.value, ...inspector });
      else if (m.fault !== undefined) answer({ id, ok: false, fault: String(m.fault).slice(0, 64), error: m.error, ...inspector });
      else answer({ id, ok: false, error: m.error, ...inspector });
    },
    fault,
  );
  // The harness reads the end of its stdin as "the worker is gone".
  o.worker.stdout.on('end', () => void (open && o.harness.stdin.end()));
  return { close: () => void (open = false) };
}

/**
 * Wire one harness and one worker through the broker: token first, then requests and replies. The result comes only from a single `VF-HARNESS-RESULT <token> {...}` line on the
 * harness's own stderr, plus harness exit code 0.
 */
export async function pairHarness(o: { harness: ChildLike; worker: ChildLike; token: string; timeoutMs: number; control?: ExecControl | null; exec?: CommandRunnerFn }): Promise<HarnessOutcome> {
  if (!/^[0-9a-f]{64}$/.test(o.token)) throw new Error('harness token must be 64 hex characters');
  let harnessStderr = '';
  let workerStderr = '';
  o.harness.stderr.setEncoding('utf8').on('data', (d: string) => {
    if (harnessStderr.length < MAX_CAPTURE) harnessStderr += d;
  });
  // Node prints this notice itself, so it does not depend on the worker's own report (defect V).
  let inspector = false;
  let tail = '';
  o.worker.stderr.setEncoding('utf8').on('data', (d: string) => {
    tail += d;
    if (tail.includes(DEBUGGER_NOTICE)) inspector = true;
    tail = tail.slice(-DEBUGGER_NOTICE.length);
    if (workerStderr.length < MAX_CAPTURE) workerStderr += d;
  });
  o.harness.stdin.write(`${o.token}${o.control ? JSON.stringify(o.control) : ''}\n`);
  // The worker's stdin stays open when the harness ends, so a worker that exits first did so on its own.
  let offProtocol = false;
  let protocolFault: () => void = () => undefined;
  const faulted = new Promise<boolean>((resolve) => {
    protocolFault = () => {
      offProtocol = true;
      resolve(false);
    };
  });
  const link = broker({ harness: o.harness, worker: o.worker, exec: o.exec, onFault: () => protocolFault() });
  let harnessDone = false;
  let workerGone = false;
  void o.worker.exited.then(() => {
    workerGone = !harnessDone;
  });

  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    o.harness.exited.then(() => {
      harnessDone = true;
      return false;
    }),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), o.timeoutMs);
    }),
    faulted,
  ]);
  clearTimeout(timer);
  link.close();
  o.worker.stdin.end();
  o.worker.kill();
  if (timedOut || offProtocol) o.harness.kill();
  const harnessExit = timedOut || offProtocol ? null : await o.harness.exited;
  // Bounded wait for both killed processes, so none outlives the result (or keeps holding its cwd).
  let grace: NodeJS.Timeout | undefined;
  await Promise.race([
    Promise.all([o.worker.exited, o.harness.exited]),
    new Promise((r) => {
      grace = setTimeout(r, 2000);
    }),
  ]);
  clearTimeout(grace);

  const base = { calls: null as number | null, category: null as string | null, exits: [] as number[], outputs: [] as (ExecOutput | null)[], inspector, harnessExit, harnessStderr: harnessStderr.slice(-4000), workerStderr: workerStderr.slice(-4000) };
  if (offProtocol) return { status: 'error', assertions: 0, ...base, category: 'protocol_error' };
  if (timedOut) return { status: 'timeout', assertions: 0, ...base };
  const lines = harnessStderr.split(/\r?\n/).filter((l) => l.startsWith(`VF-HARNESS-RESULT ${o.token} `));
  if (lines.length !== 1) return { status: 'error', assertions: 0, ...base };
  if (workerGone) return { status: 'error', assertions: 0, ...base };
  let r: { ok?: unknown; assertions?: unknown; calls?: unknown; category?: unknown; exits?: unknown; outputs?: unknown; inspector?: unknown };
  try {
    r = JSON.parse(lines[0]!.slice(`VF-HARNESS-RESULT ${o.token} `.length)) as typeof r;
  } catch {
    return { status: 'error', assertions: 0, ...base };
  }
  if (r.inspector === true) base.inspector = true;
  const assertions = Number.isSafeInteger(r.assertions) ? (r.assertions as number) : 0;
  const exits = Array.isArray(r.exits) && r.exits.every((c) => Number.isSafeInteger(c)) ? (r.exits as number[]) : null;
  if (r.ok === true && assertions > 0 && harnessExit === 0 && exits !== null) {
    const raw: unknown[] = Array.isArray(r.outputs) ? r.outputs : [];
    const calls = Number.isSafeInteger(r.calls) ? (r.calls as number) : null;
    return { status: 'pass', assertions, ...base, calls, exits, outputs: exits.map((_c, i) => asOutput(raw[i])) };
  }
  const category = typeof r.category === 'string' ? r.category : null;
  return { status: category === 'assertion_failed' ? 'assertion_failed' : 'error', assertions, ...base, category };
}

function asOutput(x: unknown): ExecOutput | null {
  const v = x as Partial<ExecOutput> | null | undefined;
  return v && typeof v.stdout === 'string' && typeof v.stderr === 'string' ? { stdout: v.stdout, stderr: v.stderr } : null;
}

/** Replay endings that show the test used what the command produced: it asserted, threw, or missed its state. */
export const TEST_FAILURES: ReadonlySet<string> = new Set(['assertion_failed', 'error', 'no_assertions', 'load_failed', 'bad_target', 'exec_failed']);

/**
 * Chief rulings on QA defects Q, T, U, and W, one requirement per test: an exit code and an empty output carry no
 * evidence. For each exec of a passing test, replay the test with that command not run:
 * - it only exits with the same code. Still passing means its output is unused, so the code must be unused too, and
 *   the test must also accept a random output line; expecting emptiness is not evidence (Q, U);
 * - otherwise the test needs it. In a test that only runs commands that settles it: its output or its side effects,
 *   and state passed from one command to the next is ordinary (add, then list), also beside a checked exit code.
 * - In a test that also calls or gets, it prints what it printed before. Still passing means its output is the
 *   evidence. If not, the test rests on its side effects, accepted only when the test does not depend on that
 *   command's exit code: a marker left by a command that is checked for nothing else could otherwise carry the call
 *   (T). There, commands that passed alone are also left out together, so two of them cannot vouch for each other.
 * A test that only runs commands and passes without each of them proves nothing, whatever it asserts (W).
 * Fails closed: an unrepeatable test, a crash, a timeout, or a missing report counts as resting on exit codes. The caller
 * reports a replay in which a command gave no answer that way too (Y).
 */
export async function restsOnExitCodes(first: Pick<HarnessOutcome, 'calls' | 'exits' | 'outputs'>, replay: (control: ExecControl | null) => Promise<HarnessOutcome>): Promise<boolean> {
  if (first.exits.length === 0) return false;
  const run = async (control: ExecControl): Promise<'pass' | 'evidence' | 'unknown'> => {
    const r = await replay(control);
    if (r.status === 'pass') return 'pass';
    return r.category !== null && TEST_FAILURES.has(r.category) ? 'evidence' : 'unknown';
  };
  const dependsOnCode = async (exec: number, code: number, really: boolean): Promise<boolean> => {
    for (const other of [code === 0 ? 1 : 0, code === 213 ? 214 : 213]) {
      if ((await run({ exec, code: other, stdout: '', stderr: '', run: really })) !== 'pass') return true;
    }
    return false;
  };
  const commandsOnly = first.calls === 0; // unknown counts as calling
  const left: ExecControl[] = []; // commands the test passes without, one at a time
  const printing: ExecControl[] = []; // those of them whose output is used
  let needed = 0; // commands whose output or side effects the test cannot do without
  for (const [i, code] of first.exits.entries()) {
    const silent: ExecControl = { exec: i, code, stdout: '', stderr: '', run: false };
    const blank = await run(silent);
    if (blank === 'unknown') return true;
    if (blank === 'pass') {
      const line = `vf-${randomBytes(8).toString('hex')}`;
      if ((await run({ ...silent, stdout: line, stderr: line })) !== 'pass') return true;
      if (await dependsOnCode(i, code, false)) return true;
      left.push(silent);
      continue;
    }
    needed++;
    if (commandsOnly) continue;
    const output = first.outputs[i] ?? null;
    const same: ExecControl | null = output && { ...silent, ...output };
    const replayed = same === null ? 'evidence' : await run(same);
    if (replayed === 'unknown') return true;
    if (same !== null && replayed === 'pass') {
      left.push(same);
      printing.push(same);
    } else if (await dependsOnCode(i, code, true)) return true;
  }
  if (commandsOnly && needed === 0) return true;
  if (left.length > 1 && !commandsOnly) {
    const together = await run({ ...left[0]!, with: left.slice(1) });
    if (together === 'unknown') return true;
    if (together !== 'pass') for (const c of printing) if (await dependsOnCode(c.exec, c.code, true)) return true;
  }
  // Last, so behaviour that changes as the run goes on cannot pass for evidence.
  return (await replay(null)).status !== 'pass';
}
