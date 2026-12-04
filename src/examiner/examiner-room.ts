import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalize } from '../crypto/canonical-json.js';
import { VfError } from '../errors.js';
import { checksAnExitCode, checksOnlyExitCodes, lacksPositiveAssertion, mixesRequirements } from './draft-screen.js';
import { assertTaskId } from '../records/record-bundle.js';
import { PREP_IMAGES } from '../rooms/images.js';
import type { RoomDriver, RoomHandle } from '../rooms/types.js';
import type { PrecopyResult } from '../scanner/precopy-gate.js';
import type { HostStorePaths } from '../store/host-store.js';
import { safePath } from '../util/tar.js';

export interface HiddenTestDraft {
  id: string;
  /** Human-readable requirement; the only thing a failed run may reveal to the Builder. */
  requirementLabel: string;
  /** Safe relative path of the test file inside the hidden suite (`.js` or `.cjs`). */
  filename: string;
  /**
   * A harness module: `module.exports = async ({ call, get, exec, assert }) => { ... }`. It runs in the
   * Judge's harness identity and reaches code under test only through `call` / `get` / `exec`, which a
   * separate runner_app worker answers. Only its counted `assert` calls can make it pass.
   */
  content: string;
}

export interface ExaminerAdapter {
  readonly name: string;
  /** argv run inside the examiner room (cwd /workspace). */
  command(o: { taskFile: string; workspace: string }): string[];
  /** Turn the room's stdout into `{ tests: [...] }` (validated afterwards by `validateDrafts`). */
  parse(stdout: string): unknown;
}

const DRAFT_KEYS = ['content', 'filename', 'id', 'requirementLabel'];
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_TESTS = 50;
const MAX_CONTENT = 256 * 1024;
const DIRECT_WORKSPACE_LOAD = /(?:\brequire\s*\(|\bimport\s*\(|\bfrom\s+)\s*['"`][^'"`]*\bworkspace\b/;

/** Notes for the human reviewer, shown with the drafts at the approval gate. */
export function reviewWarnings(drafts: readonly HiddenTestDraft[]): string[] {
  return drafts
    .filter((d) => checksAnExitCode(d.content))
    .map((d) => `${d.id}: checks an exec exit code, which carries no evidence. Confirm every such command also has its output or resulting state asserted, or the run ends as could_not_check.`);
}

export interface RejectedDraft {
  id: string;
  reason: string;
}

/** Check every draft on its own: a bad one is rejected with a reason and never discards the others. */
export function screenDrafts(input: unknown): { drafts: HiddenTestDraft[]; rejected: RejectedDraft[] } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new VfError('invalid hidden test draft: expected an object with a "tests" array');
  const tests = (input as { tests?: unknown }).tests;
  if (!Array.isArray(tests) || tests.length === 0 || tests.length > MAX_TESTS) throw new VfError(`invalid hidden test draft: expected 1 to ${MAX_TESTS} tests`);
  const count = (pick: (t: Record<string, unknown>) => unknown) => {
    const n = new Map<string, number>();
    for (const t of tests as unknown[]) {
      const v = typeof t === 'object' && t !== null ? pick(t as Record<string, unknown>) : undefined;
      if (typeof v === 'string') n.set(v.toLowerCase(), (n.get(v.toLowerCase()) ?? 0) + 1);
    }
    return n;
  };
  // Duplicates are ambiguous about which draft is meant, so the whole set is refused.
  for (const [what, n] of [['id', count((t) => t.id)], ['filename', count((t) => t.filename)]] as const) {
    for (const [v, c] of n) if (c > 1) throw new VfError(`invalid hidden test draft: duplicated ${what} ${JSON.stringify(v.slice(0, 80))}`);
  }
  const drafts: HiddenTestDraft[] = [];
  const rejected: RejectedDraft[] = [];
  (tests as unknown[]).forEach((t, i) => {
    try {
      drafts.push(checkDraft(t, i));
    } catch (e) {
      const id = typeof t === 'object' && t !== null ? (t as { id?: unknown }).id : undefined;
      rejected.push({ id: typeof id === 'string' && ID_RE.test(id) ? id : `#${i}`, reason: (e as Error).message });
    }
  });
  return { drafts, rejected };
}

function checkDraft(t: unknown, i: number): HiddenTestDraft {
  const bad = (why: string): never => {
    throw new VfError(`invalid hidden test draft: ${why}`);
  };
  if (typeof t !== 'object' || t === null || Array.isArray(t)) bad(`test ${i} is not an object`);
  const o = t as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== DRAFT_KEYS.join(',')) bad(`test ${i} must have exactly ${DRAFT_KEYS.join(', ')}`);
  if (typeof o.id !== 'string' || !ID_RE.test(o.id)) bad(`test ${i} id is invalid`);
  // eslint-disable-next-line no-control-regex
  if (typeof o.requirementLabel !== 'string' || o.requirementLabel.trim() === '' || o.requirementLabel.length > 200 || /[\x00-\x1f\x7f]/.test(o.requirementLabel)) {
    bad(`test ${i} requirementLabel must be 1-200 printable characters on one line`);
  }
  if (typeof o.filename !== 'string' || o.filename.length > 128 || o.filename.split('/').some((s) => s.startsWith('.'))) bad(`test ${i} filename is invalid`);
  let filename = '';
  try {
    filename = safePath(o.filename as string);
  } catch {
    bad(`test ${i} filename is not a safe relative path`);
  }
  if (!/\.c?js$/.test(filename)) bad(`test ${i} filename must end in .js or .cjs (hidden tests are harness modules)`);
  if (typeof o.content !== 'string' || o.content.trim() === '' || Buffer.byteLength(o.content) > MAX_CONTENT) bad(`test ${i} content must be a non-empty string up to 256 KB`);
  // QA PR #4 defect N: code under test must run only in the worker. /workspace is also unreadable to the
  // harness user, so this check is an early, readable refusal rather than the security boundary.
  if (DIRECT_WORKSPACE_LOAD.test(o.content as string)) bad(`test ${i} loads repo code directly; reach it through call/get/exec instead of require/import of /workspace`);
  if (checksOnlyExitCodes(o.content as string)) bad(`test ${i} only checks an exec exit code or empty output, which carry no evidence; also assert a non-empty stdout or stderr, of this command or of a later one that reads the state back`);
  if (mixesRequirements(o.content as string)) bad(`test ${i} asserts on a command and, separately, on call/get: write one requirement per test. Run a setup command without asserting on it, or read the state back with another command`);
  return { id: o.id as string, requirementLabel: o.requirementLabel as string, filename, content: o.content as string };
}

/** Valid drafts of the set. Throws when none is left, or when the set has no positive assertion. */
export function validateDrafts(input: unknown): HiddenTestDraft[] {
  return requireUsable(screenDrafts(input));
}

function requireUsable(s: { drafts: HiddenTestDraft[]; rejected: RejectedDraft[] }): HiddenTestDraft[] {
  if (s.drafts.length === 0) throw new VfError(s.rejected.map((r) => r.reason).join('; '));
  if (lacksPositiveAssertion(s.drafts.map((d) => d.content))) {
    throw new VfError('invalid hidden test draft: the suite has no positive assertion; add at least one test that a missing feature cannot satisfy');
  }
  return s.drafts;
}

/** Deterministic adapter for tests and demos: the room prints the given drafts. */
export class MockExaminerAdapter implements ExaminerAdapter {
  readonly name = 'mock';
  constructor(private readonly drafts: HiddenTestDraft[]) {}
  command(): string[] {
    return ['node', '-e', `process.stdout.write(${JSON.stringify(JSON.stringify({ tests: this.drafts }))})`];
  }
  parse(stdout: string): unknown {
    return JSON.parse(stdout);
  }
}

const CLAUDE_PROMPT = (taskFile: string, workspace: string) =>
  [
    'You are the Examiner for a verified coding task. Do not modify any files.',
    `Read the task in ${taskFile} and the starting code in ${workspace}.`,
    'Draft hidden acceptance tests that a correct solution must pass and a wrong one must fail.',
    'Reply with only a JSON object: {"tests":[{"id","requirementLabel","filename","content"}]}.',
    'id: [A-Za-z0-9_-]; requirementLabel: one short line naming the requirement; filename: relative path ending in .js;',
    'content: a CommonJS module `module.exports = async ({ call, get, exec, assert }) => { ... }`.',
    'call(modulePath, exportName|null, ...args) calls code under test (paths relative to the repo root) in a separate process;',
    'get(modulePath, exportName) reads an exported value; exec(argv, {input}) runs a command in the repo and returns {code, stdout, stderr};',
    'assert is node:assert. The test passes only if it completes and makes at least one assertion. Tests run offline.',
    'Include at least one positive test per requirement: one that only a working implementation can satisfy. Tests that only expect errors are not enough.',
    'One requirement per test: requirementLabel names exactly one. Never assert on a command result and, separately, on a call/get result in the same test; write two tests.',
    'An exit code carries no evidence and neither does an empty output. For every command-line requirement, assert at least one specific non-empty observable that only the working feature produces: its stdout or stderr, or state a later command shows.',
    'For a command that changes state (add an item, build a file), assert the resulting state: read it back with another command (you may check the exit code of both), or through call/get while asserting nothing about the first command, not even its exit code.',
    'Each passing test is also run against an empty repository and must fail there: an assertion that any output satisfies proves nothing.',
    'Each test starts from a clean copy of the patched repository and an empty /tmp. It does not see files made by visible checks or other tests, so run any build step it needs itself through exec.',
    'For errors, assert the error itself, such as assert.rejects(call(...), { name: "RangeError" }). Only an error thrown by the called function is a rejection;',
    'a crash, process.exit, a module that does not load, a missing export, or a command that cannot run or is killed fails the test. Use get to check that an export is absent.',
    'Do not require or import repository files, packages, or code-running builtins (node:test, vm, child_process, worker_threads, module, cluster, inspector, repl, sqlite, wasi), and do not eval: those fail the test.',
  ].join('\n');

/**
 * Claude Code in headless mode (`claude -p ... --output-format json`) with read-only tools.
 * Run live with the real CLI against a stand-in model API (`npm run journey`); not yet against a real model.
 */
export class ClaudeCodeExaminerAdapter implements ExaminerAdapter {
  readonly name = 'claude-code';
  command(o: { taskFile: string; workspace: string }): string[] {
    return ['claude', '-p', CLAUDE_PROMPT(o.taskFile, o.workspace), '--output-format', 'json', '--allowedTools', 'Read,Grep,Glob'];
  }
  parse(stdout: string): unknown {
    let env: { is_error?: unknown; result?: unknown };
    try {
      env = JSON.parse(stdout) as typeof env;
    } catch {
      throw new VfError('Claude Code output is not JSON');
    }
    if (env.is_error === true || typeof env.result !== 'string') throw new VfError('Claude Code did not return a successful result');
    const text = env.result.trim();
    const candidates = [text, /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1] ?? '', text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)];
    for (const c of candidates) {
      try {
        if (c) return JSON.parse(c) as unknown;
      } catch {
        /* try the next form */
      }
    }
    throw new VfError('Claude Code result contains no JSON test object');
  }
}

export interface ExaminerProxy {
  port: number;
  issueToken(role: 'examiner'): string;
  revokeToken(token: string): void;
}

/**
 * AC-4: draft hidden tests in an isolated examiner room that sees only the secret-scanned starting
 * snapshot and the task text. Drafts stay in memory: nothing reaches host `hidden-tests/` until
 * `commitApprovedHiddenTests` records an explicit human decision.
 */
export async function draftHiddenTests(o: {
  driver: RoomDriver;
  proxy: ExaminerProxy;
  snapshot: PrecopyResult;
  task: string;
  adapter: ExaminerAdapter;
  image?: string;
  timeoutMs: number;
}): Promise<{ drafts: HiddenTestDraft[]; rejected: RejectedDraft[]; adapter: string; warnings: string[] }> {
  if (o.snapshot.verdict !== 'ok') throw new VfError('examiner needs a snapshot that passed the pre-copy secret gate');
  if (o.task.trim() === '') throw new VfError('task description is empty');
  const stage = mkdtempSync(join(tmpdir(), 'vf-examiner-'));
  const token = o.proxy.issueToken('examiner');
  let room: RoomHandle | undefined;
  try {
    const taskDir = join(stage, 'task');
    mkdirSync(taskDir);
    writeFileSync(join(taskDir, 'task.md'), o.task);
    room = await o.driver.create({ role: 'examiner', image: o.image ?? PREP_IMAGES.node, egress: { proxyPort: o.proxy.port, token } });
    await o.driver.copyIn(room, o.snapshot.snapshot.dir, '/workspace');
    await o.driver.copyIn(room, taskDir, '/verifact-task');
    const r = await o.driver.run(room, o.adapter.command({ taskFile: '/verifact-task/task.md', workspace: '/workspace' }), { timeoutMs: o.timeoutMs, workdir: '/workspace' });
    if (r.timedOut || r.exitCode !== 0) throw new VfError(`examiner ${o.adapter.name} ${r.timedOut ? 'timed out' : `exited ${r.exitCode}`}`);
    const screened = screenDrafts(o.adapter.parse(r.stdout));
    const drafts = requireUsable(screened);
    return { drafts, rejected: screened.rejected, adapter: o.adapter.name, warnings: reviewWarnings(drafts) };
  } finally {
    o.proxy.revokeToken(token);
    if (room) await o.driver.destroy(room);
    rmSync(stage, { recursive: true, force: true });
  }
}

export type ApprovalDecision =
  | { action: 'approve' }
  | { action: 'approve_with_edits'; tests: HiddenTestDraft[] }
  | { action: 'reject'; reason?: string };

export interface ApprovedSuite {
  schema: 'verifact.hidden-suite/v2';
  taskId: string;
  decision: 'approve' | 'approve_with_edits';
  expectedCount: number;
  tests: { id: string; requirementLabel: string; filename: string; sha256: string }[];
  /** SHA-256 of the canonical suite without this field. */
  suiteDigest: string;
}

const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

/** Mandatory Human Approval Gate: only an explicit approve / approve_with_edits decision writes the suite (write-once). */
export function commitApprovedHiddenTests(o: {
  store: HostStorePaths;
  taskId: string;
  drafts: HiddenTestDraft[];
  decision: ApprovalDecision;
}): { status: 'committed'; suite: ApprovedSuite } | { status: 'rejected' } {
  assertTaskId(o.taskId);
  const d = o.decision as ApprovalDecision | undefined;
  if (!d || typeof d !== 'object' || !['approve', 'approve_with_edits', 'reject'].includes(d.action)) {
    throw new VfError('an explicit human approval decision (approve, approve_with_edits, or reject) is required');
  }
  if (d.action === 'reject') return { status: 'rejected' };
  // What the human approved is committed as a whole or not at all: never a silently smaller set.
  const screened = screenDrafts({ tests: d.action === 'approve_with_edits' ? d.tests : o.drafts });
  if (screened.rejected.length > 0) throw new VfError(screened.rejected.map((r) => `${r.id}: ${r.reason}`).join('; '));
  const tests = requireUsable(screened);
  const dest = join(o.store.dirs.hiddenTests, o.taskId);
  if (existsSync(dest)) throw new VfError(`hidden tests for ${o.taskId} already exist; suites are write-once`);

  const body = {
    schema: 'verifact.hidden-suite/v2' as const,
    taskId: o.taskId,
    decision: d.action,
    expectedCount: tests.length,
    tests: tests.map((t) => ({ id: t.id, requirementLabel: t.requirementLabel, filename: t.filename, sha256: sha256(t.content) })),
  };
  const suite: ApprovedSuite = { ...body, suiteDigest: sha256(canonicalize(body)) };
  const tmp = join(o.store.dirs.hiddenTests, `.${o.taskId}.tmp-${randomBytes(4).toString('hex')}`);
  try {
    mkdirSync(join(tmp, 'files'), { recursive: true, mode: 0o700 });
    for (const t of tests) {
      const p = join(tmp, 'files', ...t.filename.split('/'));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, t.content, { flag: 'wx', mode: 0o600 });
    }
    writeFileSync(join(tmp, 'suite.json'), canonicalize(suite), { flag: 'wx', mode: 0o600 });
    renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
  return { status: 'committed', suite };
}

/** Load an approved suite and verify every digest; any tamper, missing, or extra file fails closed. */
export function loadApprovedSuite(store: HostStorePaths, taskId: string): { suite: ApprovedSuite; files: Map<string, Buffer> } {
  assertTaskId(taskId);
  const dir = join(store.dirs.hiddenTests, taskId);
  let suite: ApprovedSuite;
  try {
    suite = JSON.parse(readFileSync(join(dir, 'suite.json'), 'utf8')) as ApprovedSuite;
  } catch {
    throw new VfError(`no readable approved hidden suite for ${taskId}`);
  }
  const { suiteDigest, ...body } = suite;
  if (suite.schema !== 'verifact.hidden-suite/v2' || suite.taskId !== taskId || sha256(canonicalize(body)) !== suiteDigest) {
    throw new VfError(`hidden suite for ${taskId} is tampered (suite digest mismatch)`);
  }
  if (!Array.isArray(suite.tests) || suite.tests.length !== suite.expectedCount) throw new VfError(`hidden suite for ${taskId} is tampered (count mismatch)`);
  const files = new Map<string, Buffer>();
  for (const t of suite.tests) {
    const p = join(dir, 'files', ...safePath(t.filename).split('/'));
    if (!existsSync(p) || !lstatSync(p).isFile()) throw new VfError(`hidden suite for ${taskId} is tampered (missing ${t.id})`);
    const buf = readFileSync(p);
    if (sha256(buf) !== t.sha256) throw new VfError(`hidden suite for ${taskId} is tampered (digest mismatch for ${t.id})`);
    files.set(t.filename, buf);
  }
  const onDisk = listFiles(join(dir, 'files'));
  if (onDisk.length !== files.size || onDisk.some((f) => !files.has(f))) throw new VfError(`hidden suite for ${taskId} has unexpected files`);
  return { suite, files };
}

function listFiles(root: string, rel = ''): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(root, ...rel.split('/').filter(Boolean)))) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(join(root, ...r.split('/')));
    if (st.isDirectory()) out.push(...listFiles(root, r));
    else out.push(r);
  }
  return out;
}
