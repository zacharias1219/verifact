import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '../crypto/canonical-json.js';
import { VfError } from '../errors.js';
import type { HiddenTestDraft } from '../examiner/examiner-room.js';
import type { TestResult } from '../judge/verdict-parser.js';
import type { HostStorePaths } from '../store/host-store.js';

/**
 * Mistakes-to-checks (SPEC section 4). A hidden test that fails on its assertions twice in one task is proposed as a
 * standing check. It does nothing until a person approves it; then it joins every later hidden suite of the repository,
 * where it is shown at the approval gate like any other test.
 */
export interface PendingCheck {
  /** `std-<digest of the test source>`: the same test is never proposed twice. */
  id: string;
  requirementLabel: string;
  content: string;
  sourceTaskId: string;
  failures: number;
}

export interface CheckRun {
  results: readonly TestResult[];
}

const ID_RE = /^std-[0-9a-f]{16}$/;
const STANDING = '_standing';
const MIN_FAILURES = 2;

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const checkIdFor = (content: string) => `std-${digest(content).slice(0, 16)}`;
const standingDir = (store: HostStorePaths) => join(store.dirs.hiddenTests, STANDING);

/** Only an assertion failure is a mistake; a timeout or a harness fault proves nothing about the patch. */
const mistake = (r: TestResult) => r.kind === 'hidden' && !r.timedOut && r.exitCode === 1;

export function proposeChecks(o: { store: HostStorePaths; taskId: string; tests: readonly HiddenTestDraft[]; runs: readonly CheckRun[] }): PendingCheck[] {
  const proposed: PendingCheck[] = [];
  for (const t of o.tests) {
    const failures = o.runs.filter((run) => run.results.some((r) => r.id === t.id && mistake(r))).length;
    if (failures < MIN_FAILURES) continue;
    const id = checkIdFor(t.content);
    const file = join(o.store.dirs.pendingChecks, `${id}.json`);
    if (existsSync(file) || existsSync(join(standingDir(o.store), `${id}.json`))) continue;
    const check: PendingCheck = { id, requirementLabel: t.requirementLabel, content: t.content, sourceTaskId: o.taskId, failures };
    writeFileSync(file, canonicalize(check), { flag: 'wx', mode: 0o600 });
    proposed.push(check);
  }
  return proposed;
}

function readCheck(dir: string, name: string, what: string): PendingCheck {
  const file = join(dir, name);
  try {
    if (!lstatSync(file).isFile()) throw new Error('not a file');
    const c = JSON.parse(readFileSync(file, 'utf8')) as PendingCheck;
    if (typeof c.content !== 'string' || typeof c.requirementLabel !== 'string' || !ID_RE.test(c.id) || c.id !== checkIdFor(c.content) || name !== `${c.id}.json`) throw new Error('content does not match its id');
    return c;
  } catch (e) {
    throw new VfError(`${what} ${name} in the judge store is unreadable or altered: ${(e as Error).message}`);
  }
}

const list = (dir: string, what: string) =>
  existsSync(dir)
    ? readdirSync(dir)
        .filter((n) => n.endsWith('.json'))
        .sort()
        .map((n) => readCheck(dir, n, what))
    : [];

export const listPending = (store: HostStorePaths): PendingCheck[] => list(store.dirs.pendingChecks, 'pending check');

/** Approved checks as drafts of a hidden suite. */
export function loadStandingChecks(store: HostStorePaths): HiddenTestDraft[] {
  return list(standingDir(store), 'standing check').map((c) => ({ id: c.id, requirementLabel: c.requirementLabel, filename: `standing/${c.id}.test.js`, content: c.content }));
}

function pendingFile(store: HostStorePaths, id: string): string {
  const file = join(store.dirs.pendingChecks, `${id}.json`);
  if (!ID_RE.test(id) || !existsSync(file)) throw new VfError(`no pending check ${JSON.stringify(id)}`);
  return file;
}

/** Call only on an explicit human decision. */
export function approvePending(store: HostStorePaths, id: string): void {
  const file = pendingFile(store, id);
  const check = readCheck(store.dirs.pendingChecks, `${id}.json`, 'pending check');
  mkdirSync(standingDir(store), { recursive: true, mode: 0o700 });
  writeFileSync(join(standingDir(store), `${id}.json`), canonicalize(check), { flag: 'wx', mode: 0o600 });
  rmSync(file);
}

export function discardPending(store: HostStorePaths, id: string): void {
  rmSync(pendingFile(store, id));
}

/**
 * Checks that have run `threshold` or more times in a row without catching a failure, oldest run first. A run in which
 * a check timed out, faulted, or could not start says nothing and is skipped.
 */
export function staleChecks(o: { runs: readonly CheckRun[]; active: readonly { id: string; label: string }[]; threshold: number }): { id: string; label: string; idleRuns: number }[] {
  return o.active.flatMap((check) => {
    let idle = 0;
    for (const run of o.runs) {
      const r = run.results.find((x) => x.id === check.id);
      if (!r || r.timedOut || r.exitCode === null) continue;
      if (r.exitCode === 0) idle++;
      else if (r.kind === 'hidden' ? r.exitCode === 1 : r.exitCode < 125) idle = 0;
    }
    return idle >= o.threshold ? [{ id: check.id, label: check.label, idleRuns: idle }] : [];
  });
}
