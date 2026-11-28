import { randomBytes } from 'node:crypto';
import { cpSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { injectPreparedDependencies } from '../deps/dependency-prep.js';
import type { CacheEntry } from '../deps/dependency-prep.js';
import { VfError } from '../errors.js';
import type { ApprovedSuite } from '../examiner/examiner-room.js';
import { PREP_IMAGES } from '../rooms/images.js';
import { assertSafeHostSource } from '../rooms/transfer.js';
import type { RoomDriver, RoomHandle } from '../rooms/types.js';
import type { CommandRunner } from '../util/exec.js';
import { buildTar } from '../util/tar.js';
import type { TarInput } from '../util/tar.js';
import { parseVerdict } from './verdict-parser.js';
import type { ParsedVerdict } from './verdict-parser.js';

/** Unprivileged identity for code under test. Applied by the runtime (`docker exec -u`), so no capability is needed. */
export const RUNNER_USER = { name: 'runner_app', uid: 10001, gid: 10001 } as const;
const RUNNER = `${RUNNER_USER.uid}:${RUNNER_USER.gid}`;
const ROOT = '0:0';
const GUARD_PATH = '/verifact-judge/judge_guard.js';
const CHECKS_DIR = '.verifact-checks';

/**
 * judge_guard: runs as root inside the Judge. It owns /verifact-judge (0700), stages one hidden test at a time
 * into an unlistable 0711 directory, records results only for manifest checks (hidden ones only after staging),
 * and writes verdict.json (0600) carrying the per-run nonce that runner_app can never read.
 * Root has no CAP_SETUID under --cap-drop=ALL, so the host runs each check as runner_app via `docker exec -u`.
 */
export const JUDGE_GUARD_SOURCE = String.raw`'use strict';
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const base = process.env.VF_JUDGE_BASE || '/verifact-judge';
const stageRoot = process.env.VF_STAGE_ROOT || '/tmp';
const [cmd, ...a] = process.argv.slice(2);
const die = (m) => { process.stderr.write('judge_guard: ' + m + '\n'); process.exit(2); };
const M = JSON.parse(fs.readFileSync(path.join(base, 'manifest.json'), 'utf8'));
const J = path.join(base, 'results.jsonl'), S = path.join(base, 'staged.json');
const read = () => fs.existsSync(J) ? fs.readFileSync(J, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const find = (id) => {
  const v = M.visible.find((x) => x.id === id); if (v) return { kind: 'visible', t: v };
  const h = M.hidden.find((x) => x.id === id); if (h) return { kind: 'hidden', t: h };
  return null;
};
const unstage = () => { if (fs.existsSync(S)) { const s = JSON.parse(fs.readFileSync(S, 'utf8')); fs.rmSync(s.dir, { recursive: true, force: true }); fs.unlinkSync(S); } };
if (cmd === 'stage') {
  const f = find(a[0]); if (!f || f.kind !== 'hidden') die('unknown hidden test');
  if (fs.existsSync(S)) die('another hidden test is staged');
  if (read().some((r) => r.id === a[0])) die('already recorded');
  const dir = path.join(stageRoot, 'vf-' + crypto.randomBytes(16).toString('hex'));
  fs.mkdirSync(dir, { mode: 0o711 }); fs.chmodSync(dir, 0o711);
  const file = path.join(dir, path.basename(f.t.filename));
  fs.copyFileSync(path.join(base, 'hidden-tests', ...f.t.filename.split('/')), file); fs.chmodSync(file, 0o444);
  fs.writeFileSync(S, JSON.stringify({ id: a[0], dir }), { mode: 0o600 });
  process.stdout.write(JSON.stringify({ path: file }));
} else if (cmd === 'record') {
  const [id, code, to] = a; const f = find(id); if (!f) die('unknown check');
  if (read().some((r) => r.id === id)) die('already recorded');
  if (!/^(null|\d{1,3})$/.test(code || '') || !/^[01]$/.test(to || '')) die('bad result');
  if (f.kind === 'hidden') {
    if (!fs.existsSync(S)) die('hidden test was not staged');
    if (JSON.parse(fs.readFileSync(S, 'utf8')).id !== id) die('staged test mismatch');
    unstage();
  }
  fs.appendFileSync(J, JSON.stringify({ id, kind: f.kind, requirementLabel: f.t.requirementLabel, exitCode: code === 'null' ? null : Number(code), timedOut: to === '1' }) + '\n', { mode: 0o600 });
} else if (cmd === 'finalize') {
  unstage();
  const order = [...M.visible.map((x) => x.id), ...M.hidden.map((x) => x.id)];
  const rs = read().sort((x, y) => order.indexOf(x.id) - order.indexOf(y.id));
  const v = {
    schema: 'verifact.judge-verdict/v1',
    nonce: fs.readFileSync(path.join(base, 'nonce'), 'utf8').trim(),
    expectedVisibleCount: M.visible.length,
    executedVisibleCount: rs.filter((r) => r.kind === 'visible').length,
    expectedHiddenCount: M.hidden.length,
    executedHiddenCount: rs.filter((r) => r.kind === 'hidden').length,
    results: rs,
  };
  const out = path.join(base, 'verdict.json');
  fs.writeFileSync(out, JSON.stringify(v), { mode: 0o600 }); fs.chmodSync(out, 0o600);
} else die('unknown command');
`;

export interface VisibleCheck {
  id: string;
  requirementLabel: string;
  /** argv run as runner_app in /workspace; host checks are available read-only under /workspace/.verifact-checks. */
  command: string[];
}

export interface JudgeDriver extends RoomDriver {
  copyInTar(handle: RoomHandle, tar: Buffer, roomDest: string): Promise<void>;
}

export interface JudgeOutcome extends ParsedVerdict {
  nonce: string;
  /** Host-side logs for local inspection only. Never passed to the Builder (see retry-redactor). */
  logs: { id: string; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string }[];
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const STAGED_RE = /^\/[A-Za-z0-9._/-]+$/;

/**
 * AC-5: one fresh offline Judge (`--network=none`, no egress, no secrets, cap-drop ALL), two-user layout,
 * exact-count, nonce-bound verdict. Every failure path is `could_not_check`; the room is always destroyed.
 */
export async function runJudge(o: {
  driver: JudgeDriver;
  runner: CommandRunner;
  image?: string;
  snapshotDir: string;
  patch: string | null;
  deps?: CacheEntry[];
  checksDir?: string;
  visibleChecks: VisibleCheck[];
  suite: { suite: ApprovedSuite; files: Map<string, Buffer> } | null;
  testTimeoutMs?: number;
  totalTimeoutMs?: number;
}): Promise<JudgeOutcome> {
  const nonce = randomBytes(32).toString('hex');
  const logs: JudgeOutcome['logs'] = [];
  const expectedVisible = o.visibleChecks.length;
  const expectedHidden = o.suite?.suite.expectedCount ?? 0;
  const finish = (p: ParsedVerdict): JudgeOutcome => ({ ...p, nonce, logs });
  const cnc = (reason: string) => finish(parseVerdict({ verdictJson: null, nonce, expectedVisible, expectedHidden, error: reason }));

  const ids = new Set<string>();
  for (const c of [...o.visibleChecks, ...(o.suite?.suite.tests ?? [])]) {
    if (!ID_RE.test(c.id) || ids.has(c.id)) return cnc(`invalid or duplicate check id ${JSON.stringify(c.id)}`);
    if (!Array.isArray(c.command) || c.command.length === 0 || c.command.some((a) => typeof a !== 'string' || a.includes('\0'))) return cnc(`invalid command for ${c.id}`);
    ids.add(c.id);
  }
  if (expectedVisible + expectedHidden === 0) return cnc('no visible or hidden checks configured');

  const stage = mkdtempSync(join(tmpdir(), 'vf-judge-'));
  let room: RoomHandle | undefined;
  try {
    // 1. Starting commit + Builder patch, applied on the host (data only; no code runs).
    const ws = join(stage, 'workspace');
    cpSync(o.snapshotDir, ws, { recursive: true });
    if (o.patch !== null) {
      const patchFile = join(stage, 'patch.diff');
      writeFileSync(patchFile, o.patch);
      const r = await o.runner('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-C', ws, 'apply', '--whitespace=nowarn', '--', patchFile], { timeoutMs: 120_000 });
      if (r.code !== 0) return cnc(`patch did not apply: ${r.stderr.trim().split('\n')[0] ?? ''}`.slice(0, 300));
    }
    rmSync(join(ws, CHECKS_DIR), { recursive: true, force: true }); // host checks are overlaid below
    assertSafeHostSource(ws);

    // 2. One archive: root-only judge tree, runner_app workspace, root-owned read-only checks overlay.
    const manifest = {
      visible: o.visibleChecks.map((c) => ({ id: c.id, requirementLabel: c.requirementLabel })),
      hidden: (o.suite?.suite.tests ?? []).map((t) => ({ id: t.id, requirementLabel: t.requirementLabel, filename: t.filename })),
    };
    const items: TarInput[] = [
      { path: 'verifact-judge', type: 'dir', mode: 0o700, uid: 0 },
      { path: 'verifact-judge/nonce', type: 'file', mode: 0o600, uid: 0, data: Buffer.from(nonce) },
      { path: 'verifact-judge/judge_guard.js', type: 'file', mode: 0o700, uid: 0, data: Buffer.from(JUDGE_GUARD_SOURCE) },
      { path: 'verifact-judge/manifest.json', type: 'file', mode: 0o600, uid: 0, data: Buffer.from(JSON.stringify(manifest)) },
      { path: 'verifact-judge/hidden-tests', type: 'dir', mode: 0o700, uid: 0 },
    ];
    const madeDirs = new Set<string>();
    for (const t of o.suite?.suite.tests ?? []) {
      const parts = t.filename.split('/');
      for (let i = 1; i < parts.length; i++) {
        const d = `verifact-judge/hidden-tests/${parts.slice(0, i).join('/')}`;
        if (!madeDirs.has(d)) {
          items.push({ path: d, type: 'dir', mode: 0o700, uid: 0 });
          madeDirs.add(d);
        }
      }
      items.push({ path: `verifact-judge/hidden-tests/${t.filename}`, type: 'file', mode: 0o600, uid: 0, data: o.suite!.files.get(t.filename)! });
    }
    items.push({ path: 'workspace', type: 'dir', mode: 0o755, uid: RUNNER_USER.uid, gid: RUNNER_USER.gid });
    walkInto(items, ws, 'workspace', RUNNER_USER.uid, RUNNER_USER.gid);
    if (o.checksDir) {
      assertSafeHostSource(o.checksDir);
      items.push({ path: `workspace/${CHECKS_DIR}`, type: 'dir', mode: 0o755, uid: 0 });
      walkInto(items, o.checksDir, `workspace/${CHECKS_DIR}`, 0, 0);
    }

    // 3. Fresh offline room.
    room = await o.driver.create({ role: 'judge', image: o.image ?? PREP_IMAGES.node });
    await o.driver.copyInTar(room, buildTar(items), '/');
    for (const entry of o.deps ?? []) await injectPreparedDependencies({ driver: o.driver, handle: room, entry, workspace: '/workspace' });

    const h = room;
    const deadline = Date.now() + (o.totalTimeoutMs ?? 300_000);
    const testTimeout = o.testTimeoutMs ?? 120_000;
    const guard = async (args: string[]) => {
      const r = await o.driver.run(h, ['node', GUARD_PATH, ...args], { user: ROOT, timeoutMs: 30_000 });
      if (r.exitCode !== 0) throw new VfError(`judge guard ${args[0]} failed`);
      return r;
    };
    const killRunner = () => o.driver.run(h, ['sh', '-c', 'kill -9 -1 2>/dev/null; true'], { user: RUNNER, timeoutMs: 15_000, keepOnTimeout: true }).catch(() => undefined);
    const runTest = async (id: string, cmd: string[]) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return null; // skipped: executed count will not match, so the verdict cannot pass
      const r = await o.driver.run(h, cmd, { user: RUNNER, workdir: '/workspace', timeoutMs: Math.min(testTimeout, remaining), keepOnTimeout: true });
      logs.push({ id, exitCode: r.exitCode, timedOut: r.timedOut, stdout: r.stdout.slice(-4000), stderr: r.stderr.slice(-4000) });
      await killRunner(); // no runner_app process may survive into the next check
      return r;
    };
    const record = (id: string, r: { exitCode: number | null; timedOut: boolean }) =>
      guard(['record', id, r.timedOut || r.exitCode === null ? 'null' : String(r.exitCode), r.timedOut ? '1' : '0']);

    // 4. Visible checks, then hidden tests one at a time.
    let stopped = false;
    for (const c of o.visibleChecks) {
      const r = await runTest(c.id, c.command);
      if (!r) {
        stopped = true;
        break;
      }
      await record(c.id, r);
    }
    for (const t of stopped ? [] : (o.suite?.suite.tests ?? [])) {
      if (deadline - Date.now() <= 0) break;
      const staged = (JSON.parse((await guard(['stage', t.id])).stdout) as { path?: unknown }).path;
      if (typeof staged !== 'string' || !STAGED_RE.test(staged)) throw new VfError('judge guard returned an invalid staged path');
      const r = await runTest(t.id, t.command.map((a) => a.split('{test}').join(staged)));
      if (!r) break;
      await record(t.id, r);
    }

    // 5. Guard writes the nonce-bound verdict; only that file is parsed.
    await guard(['finalize']);
    const out = join(stage, 'verdict.json');
    await o.driver.copyOut(h, '/verifact-judge/verdict.json', out);
    return finish(parseVerdict({ verdictJson: readFileSync(out, 'utf8'), nonce, expectedVisible, expectedHidden }));
  } catch (e) {
    return cnc(`judge room error: ${(e as Error).message}`.slice(0, 300));
  } finally {
    if (room) await o.driver.destroy(room).catch(() => undefined);
    rmSync(stage, { recursive: true, force: true });
  }
}

function walkInto(items: TarInput[], abs: string, rel: string, uid: number, gid: number): void {
  for (const name of readdirSync(abs).sort()) {
    const a = join(abs, name);
    const r = `${rel}/${name}`;
    const st = lstatSync(a);
    if (st.isDirectory()) {
      items.push({ path: r, type: 'dir', mode: 0o755, uid, gid });
      walkInto(items, a, r, uid, gid);
    } else if (st.isFile()) {
      items.push({ path: r, type: 'file', mode: process.platform !== 'win32' && (st.mode & 0o111) !== 0 ? 0o755 : 0o644, uid, gid, data: readFileSync(a) });
    } else {
      throw new VfError(`unsupported file in judge input: ${r}`);
    }
  }
}
