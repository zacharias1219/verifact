import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ClaudeCodeExaminerAdapter,
  MockExaminerAdapter,
  commitApprovedHiddenTests,
  draftHiddenTests,
  loadApprovedSuite,
  reviewWarnings,
  screenDrafts,
  validateDrafts,
} from '../../src/examiner/examiner-room.js';
import type { HiddenTestDraft } from '../../src/examiner/examiner-room.js';
import type { PrecopyResult } from '../../src/scanner/precopy-gate.js';
import type { RoomCreateOptions, RoomDriver, RoomHandle, RoomRunOptions } from '../../src/rooms/types.js';
import { initHostStore, resolveHostStore } from '../../src/store/host-store.js';
import { cleanupTempDirs, makeGitRepo, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const draft = (id: string, over: Partial<HiddenTestDraft> = {}): HiddenTestDraft => ({
  id,
  requirementLabel: `requirement ${id}`,
  filename: `${id}.test.js`,
  content: "module.exports = async ({ call, assert }) => { assert.strictEqual(await call('src/add.js', null, 1, 2), 3); };\n",
  ...over,
});

function store() {
  const repo = makeGitRepo();
  const s = resolveHostStore(repo, { platform: process.platform, env: { VERIFACT_HOME: makeTempDir('vf-home-') }, homedir: makeTempDir() });
  initHostStore(s, repo, process.platform);
  return s;
}

function okSnapshot(): PrecopyResult {
  const dir = makeTempDir('vf-snap-');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  return { verdict: 'ok', snapshot: { commit: 'c'.repeat(40), dir, files: [{ path: 'README.md', size: 7, mode: 0o644 }], archiveSha256: 'd'.repeat(64) }, suppressed: 0 };
}

function fakeDriver(stdout: string, opts: { runExit?: number; failCreate?: boolean } = {}) {
  const calls: { op: string; args: unknown[] }[] = [];
  const copied: { host: string; dest: string; files: string[] }[] = [];
  const driver: RoomDriver = {
    kind: 'container',
    async create(o: RoomCreateOptions) {
      calls.push({ op: 'create', args: [o] });
      if (opts.failCreate) throw new Error('create failed');
      return { id: 'ex-1', role: o.role, kind: 'container', destroyed: false } as RoomHandle;
    },
    async copyIn(h, host, dest) {
      calls.push({ op: 'copyIn', args: [h.id, host, dest] });
      copied.push({ host, dest, files: readdirSync(host).sort() });
    },
    async run(h, cmd: string[], o: RoomRunOptions) {
      calls.push({ op: 'run', args: [h.id, cmd, o] });
      return { exitCode: opts.runExit ?? 0, stdout, stderr: '', timedOut: false };
    },
    async copyOut() {
      throw new Error('examiner never copies out');
    },
    async destroy(h) {
      calls.push({ op: 'destroy', args: [h.id] });
      h.destroyed = true;
    },
  };
  return { driver, calls, copied };
}
function fakeProxy() {
  const issued: string[] = [];
  const revoked: string[] = [];
  return { port: 45002, issued, revoked, issueToken: (role: string) => (issued.push(role), 'e'.repeat(64)), revokeToken: (t: string) => void revoked.push(t) };
}

describe('validateDrafts', () => {
  it('accepts well-formed drafts', () => {
    expect(validateDrafts({ tests: [draft('t1'), draft('t2', { filename: 'sub/t2.test.cjs' })] })).toHaveLength(2);
  });

  it.each([
    ['no tests', { tests: [] }],
    ['not an object', 'tests'],
    ['duplicate ids', { tests: [draft('t1'), draft('t1', { filename: 'other.js' })] }],
    ['duplicate filenames', { tests: [draft('t1'), draft('t2', { filename: 't1.test.js' })] }],
    ['traversal filename', { tests: [draft('t1', { filename: '../escape.js' })] }],
    ['absolute filename', { tests: [draft('t1', { filename: '/etc/x.js' })] }],
    ['backslash filename', { tests: [draft('t1', { filename: 'a\\b.js' })] }],
    ['hidden dotfile', { tests: [draft('t1', { filename: '.evil.js' })] }],
    ['non-JavaScript filename', { tests: [draft('t1', { filename: 't1.test.py' })] }],
    ['legacy command field', { tests: [{ ...draft('t1'), command: ['node', '{test}'] }] }],
    ['empty content', { tests: [draft('t1', { content: '   ' })] }],
    ['newline in label', { tests: [draft('t1', { requirementLabel: 'a\nb' })] }],
    ['empty label', { tests: [draft('t1', { requirementLabel: '' })] }],
    ['bad id', { tests: [draft('../x')] }],
    ['unknown field', { tests: [{ ...draft('t1'), runAsRoot: true }] }],
    ['huge content', { tests: [draft('t1', { content: 'x'.repeat(300 * 1024) })] }],
    // Defect N: hidden tests must reach code under test only through call/get/exec.
    ['direct require of /workspace', { tests: [draft('t1', { content: "const add = require('/workspace/src/add.js');\nmodule.exports = async ({ assert }) => assert.ok(add);" })] }],
    ['direct import of /workspace', { tests: [draft('t1', { content: "module.exports = async ({ assert }) => { const m = await import('/workspace/src/add.mjs'); assert.ok(m); };" })] }],
    ['relative require escaping to workspace', { tests: [draft('t1', { content: "const x = require(\"../../workspace/src/add.js\");\nmodule.exports = async ({ assert }) => assert.ok(x);" })] }],
  ])('rejects %s', (_n, input) => {
    expect(() => validateDrafts(input)).toThrow(/draft/i);
  });
});

describe('exit-code-only hidden tests (Chief ruling)', () => {
  const t = (line: string) => draft('t1', { content: `module.exports = async ({ call, get, exec, assert }) => {\n  ${line}\n};\n` });
  it.each([
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0);",
    "const { code } = await exec(['node', 'cli.js']); assert.ok(code === 0);",
    "assert.equal((await exec(['node', 'cli.js'])).code, 0);",
    "const r = await exec(['node', 'cli.js']); assert(r.code === 0); // checks stdout",
    "const r = await exec(['node', 'cli.js']); /* call(get()) stdout */ assert.notStrictEqual(r.code, 1);",
    "await call('src/setup.js'); const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0, 'exit');",
  ])('validateDrafts refuses: %s', (line) => {
    expect(() => validateDrafts({ tests: [t(line)] })).toThrow(/draft.*exit code/i);
  });

  it.each([
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0, r.stderr);",
    "const r = await exec(['node', 'cli.js']); assert.ok(r.code === 0, r.stdout);",
    "const r = await exec(['node', 'cli.js']); assert(r.code === 0, `out ${r.stdout}`);",
    "const { code: c, stderr } = await exec(['node', 'cli.js']); assert.equal(c, 0, stderr);",
    "const r = await exec(['node', 'cli.js']); const ok = r.code === 0; assert.ok(ok, 'cli failed');",
    "const r = await exec(['node', 'cli.js']); assert.ok(!r['code']);",
    "const r = await exec(['node', 'cli.js', 'a) b', '\\'']); assert.strictEqual(Number(r.code), 0);",
    "assert.equal((await exec(['node', 'cli.js'])).code, 0, 'stdout');",
    "const r = await exec(['node', 'cli.js']); assert.strict.equal(r.code, 0); assert.notEqual(r.code, 1);",
  ])('ignores messages and refuses: %s', (line) => {
    expect(() => validateDrafts({ tests: [t(line)] })).toThrow(/exit code/i);
  });

  // QA defect R and its relatives: a field merely named code or status is not an exec exit code.
  it.each([
    "const r = await exec(['node', 'cli.js']); const body = JSON.parse(r.stdout); assert.strictEqual(body.status, 'ok');",
    "const { stdout } = await exec(['node', 'cli.js']); const out = JSON.parse(stdout); assert.strictEqual(out.code, 'OK');",
    "await exec(['node', 'build.js']); const res = await call('dist/out.js', null); assert.strictEqual(res.status, 'built');",
    "const r = JSON.parse((await exec(['node', 'cli.js'])).stdout); assert.strictEqual(r.code, 0);",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '0');",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stderr, ''); assert.strictEqual(r.stdout, 'x');",
    "const r = await exec(['node', 'cli.js']); assert.notStrictEqual(r.stdout, '');",
    "const x = await call('a.js', null); assert.strictEqual(x.stdout, ''); await exec(['true']);",
    "const r = await exec(['node', 'cli.js']); const lines = r.stdout.split('\\n'); assert.strictEqual(lines.length, 2);",
    "const rs = await Promise.all([exec(['a']), exec(['b'])]); assert.deepStrictEqual(rs.map((r) => r.code), [0, 0]); assert.match(rs[0].stdout, /x/);",
    "const e = await call('x.js', null); assert.strictEqual(e.signal, 'up'); await exec(['true']);",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(/code (\\d)/.exec(r.stdout)[1], '0');",
  ])('accepts: %s', (line) => {
    expect(validateDrafts({ tests: [t(line)] })).toHaveLength(1);
  });

  // QA defect U: expecting nothing is the same as expecting an exit code.
  it.each([
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout, '');",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '', r.stderr);",
    "const { stdout, code } = await exec(['node', 'cli.js']); assert.equal(stdout.trim(), ''); assert.equal(code, 0);",
    "const r = await exec(['node', 'cli.js']); assert.ok(!r.stderr); assert.strictEqual(r.stdout.length, 0);",
  ])('refuses a draft that only expects empty output: %s', (line) => {
    expect(() => validateDrafts({ tests: [t(line), draft('pos')].slice(0, 1) })).toThrow(/empty output/i);
  });

  it('rejects only the bad draft and reports why; the human-approved set is still all or nothing', async () => {
    const good = draft('good');
    const bad = { ...t("const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0);"), id: 'bad', filename: 'bad.test.js' };
    const evil = draft('evil', { filename: '../evil.js' });
    expect(validateDrafts({ tests: [bad, good, evil] }).map((d) => d.id)).toEqual(['good']);
    const stdout = JSON.stringify({ tests: [bad, good, evil] });
    const r = await draftHiddenTests({ driver: fakeDriver(stdout).driver, proxy: fakeProxy(), snapshot: okSnapshot(), task: 'x', adapter: new MockExaminerAdapter([good]), timeoutMs: 1000 });
    expect(r.drafts.map((d) => d.id)).toEqual(['good']);
    expect(r.rejected).toEqual([
      { id: 'bad', reason: expect.stringMatching(/exit code/i) },
      { id: 'evil', reason: expect.stringMatching(/filename/i) },
    ]);
    const s = store();
    expect(() => commitApprovedHiddenTests({ store: s, taskId: 't-900', drafts: [good, bad], decision: { action: 'approve' } })).toThrow(/bad.*exit code/i);
    expect(() => commitApprovedHiddenTests({ store: s, taskId: 't-900', drafts: [good], decision: { action: 'approve_with_edits', tests: [good, bad] } })).toThrow(/exit code/i);
    expect(readdirSync(s.dirs.hiddenTests)).toEqual([]);
  });

  it.each([
    ["await assert.rejects(call('src/add.js', null, 'x'));"],
    ["await assert.rejects(call('src/add.js', null, 'x'), { name: 'TypeError' });"],
    ["const r = await exec(['node', 'cli.js', 'x']); assert.notStrictEqual(r.code, 0); assert.match(r.stderr, /error/i);"],
    ["assert.notStrictEqual(await call('src/add.js', null, 1, 2), 4);"],
    ["assert.doesNotMatch(await call('src/add.js', null, 1, 2), /x/); await assert.rejects(call('src/add.js', null));"],
  ])('refuses a suite with no positive assertion: %s', (line) => {
    expect(() => validateDrafts({ tests: [t(line)] })).toThrow(/positive/i);
    const positive = draft('pos');
    expect(validateDrafts({ tests: [t(line), positive] }).map((d) => d.id)).toEqual(['t1', 'pos']);
  });

  it.each([
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(r.stdout.trim(), '5');",
    "const { code, stdout } = await exec(['node', 'cli.js']); assert.strictEqual(code, 0); assert.match(stdout, /5/);",
    "await exec(['node', 'gen.js']); assert.strictEqual(await get('out.js', 'n'), 1);",
    "const r = await exec(['node', 'cli.js']); assert.deepStrictEqual(r, { code: 0, signal: null, stdout: 'x', stderr: '' });",
    "const e = await call('src/parse.js', null, 'x'); assert.strictEqual(e.code, 'ERR_X');",
  ])('validateDrafts accepts: %s', (line) => {
    expect(validateDrafts({ tests: [t(line)] })).toHaveLength(1);
  });

  // PR #5: one requirement per test. A command's result and a call/get result are two requirements: beside each other,
  // one command's side effects can lend evidence to the other (defect T's marker).
  it.each([
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.strictEqual(await call('src/add.js', null, 1, 2), 3);",
    "assert.strictEqual(await call('src/add.js', null, 1, 2), 3); const r = await exec(['node', 'cli.js']); assert.ok(r.code === 0);",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '5\\n'); assert.strictEqual(await call('src/add.js', null, 1, 2), 3);",
    "const { stdout } = await exec(['node', 'cli.js']); const body = JSON.parse(stdout); assert.strictEqual(body.n, 5); const v = await get('src/add.js', 'n'); assert.strictEqual(v, 5);",
    "const b = await exec(['node', 'build.js']); assert.strictEqual(b.stdout.trim(), 'done'); const res = await call('dist/out.js', null); assert.strictEqual(res.status, 'built');",
    "let r; r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); await assert.rejects(call('src/add.js', null, 'x'));",
    "const [a] = await Promise.all([exec(['node', 'cli.js'])]); assert.strictEqual(a.stdout, '5'); const { n: m } = await call('src/add.js', 'o'); assert.strictEqual(m, 5);",
  ])('refuses a draft with two requirements, a command and a call: %s', (line) => {
    const r = screenDrafts({ tests: [t(line), draft('pos')] });
    expect(r.drafts.map((d) => d.id)).toEqual(['pos']);
    expect(r.rejected).toEqual([{ id: 't1', reason: expect.stringMatching(/one requirement per test/i) }]);
    const s = store();
    expect(() => commitApprovedHiddenTests({ store: s, taskId: 't-901', drafts: [t(line), draft('pos')], decision: { action: 'approve' } })).toThrow(/one requirement per test/i);
  });

  it.each([
    "const a = await exec(['node', 'todo.js', 'add', 'milk']); assert.strictEqual(a.code, 0); const l = await exec(['node', 'todo.js', 'list']); assert.strictEqual(l.stdout, 'milk\\n');",
    "await exec(['node', 'build.js']); assert.strictEqual((await call('dist/out.js', null)).status, 'built');",
    "await call('src/add.js', null, 0, 0); const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout, '5\\n');",
    "const n = await get('src/add.js', 'n'); const r = await exec(['node', 'cli.js', n]); assert.strictEqual(r.stdout, '5\\n');",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(await call('src/parse.js', null, r.stdout), 5);",
    "const r = await exec(['node', 'cli.js']); assert.strictEqual(r.stdout.trim(), String(await call('src/add.js', null, 2, 3)));",
    "const m = new Map([[1, 2]]); assert.strictEqual(m.get(1), 2); const r = await exec(['node', 'cli.js']); assert.match(r.stdout, /5/);",
  ])('accepts one requirement, also with setup that is not asserted: %s', (line) => {
    expect(screenDrafts({ tests: [t(line)] }).rejected).toEqual([]);
  });

  it('warns the human reviewer about every test that checks an exit code', () => {
    const w = reviewWarnings([t("const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.match(r.stdout, /5/);"), draft('t2')]);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatch(/^t1: .*exit code.*output/i);
  });

  it('draftHiddenTests hands the warnings to the reviewer', async () => {
    const drafts = [t("const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.match(r.stdout, /5/);")];
    const r = await draftHiddenTests({ driver: fakeDriver(JSON.stringify({ tests: drafts })).driver, proxy: fakeProxy(), snapshot: okSnapshot(), task: 'x', adapter: new MockExaminerAdapter(drafts), timeoutMs: 1000 });
    expect(r.warnings).toEqual(reviewWarnings(drafts));
  });

  it('the Examiner prompt states the rules hidden tests must follow', () => {
    const prompt = new ClaudeCodeExaminerAdapter().command({ taskFile: '/t', workspace: '/w' }).join('\n');
    expect(prompt).toMatch(/exit code/i);
    expect(prompt).toMatch(/stdout/);
    expect(prompt).toContain('node:test');
    expect(prompt).toMatch(/process\.exit|crash/i);
    expect(prompt).toMatch(/at least one positive test/i);
    expect(prompt).toMatch(/clean copy/i);
    expect(prompt).toMatch(/non-empty/i);
    expect(prompt).toMatch(/visible checks or other tests/i);
    expect(prompt).toMatch(/changes state/i);
    expect(prompt).toMatch(/one requirement per test/i);
    expect(prompt).toMatch(/empty repository/i);
    expect(prompt).not.toMatch(/do not check its exit code|let nothing else in that test depend/i);
  });
});

describe('ClaudeCodeExaminerAdapter', () => {
  const a = new ClaudeCodeExaminerAdapter();

  it('runs Claude Code headless with JSON output and read-only tools, pointing at the task file', () => {
    const cmd = a.command({ taskFile: '/verifact-task/task.md', workspace: '/workspace' });
    expect(cmd[0]).toBe('claude');
    expect(cmd).toContain('--output-format');
    expect(cmd[cmd.indexOf('--output-format') + 1]).toBe('json');
    expect(cmd.join(' ')).toContain('/verifact-task/task.md');
    expect(cmd.join(' ')).not.toMatch(/Bash|Write|Edit/);
  });

  it.each([
    ['plain JSON result', JSON.stringify({ tests: [draft('t1')] })],
    ['fenced JSON result', `Here you go:\n\`\`\`json\n${JSON.stringify({ tests: [draft('t1')] })}\n\`\`\`\n`],
  ])('parses a %s', (_n, result) => {
    const stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result });
    expect(validateDrafts(a.parse(stdout))).toEqual([draft('t1')]);
  });

  it.each([
    ['error result', JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, result: '' })],
    ['non-JSON stdout', 'I wrote some tests!'],
    ['result without JSON', JSON.stringify({ type: 'result', is_error: false, result: 'no json here' })],
  ])('fails closed on %s', (_n, stdout) => {
    expect(() => validateDrafts(a.parse(stdout))).toThrow();
  });
});

describe('draftHiddenTests', () => {
  it('runs the adapter in an examiner room that only sees the snapshot and the task, then destroys it', async () => {
    const drafts = [draft('t1'), draft('t2')];
    const mock = new MockExaminerAdapter(drafts);
    const f = fakeDriver(JSON.stringify({ tests: drafts }));
    const proxy = fakeProxy();
    const s = store();
    writeFileSync(join(s.dirs.hiddenTests, 'old-secret.test.js'), 'existing hidden test');
    const snap = okSnapshot();
    const r = await draftHiddenTests({ driver: f.driver, proxy, snapshot: snap, task: 'Add an add(a, b) function', adapter: mock, timeoutMs: 1000 });
    expect(r.drafts).toEqual(drafts);
    const create = f.calls.find((c) => c.op === 'create')!.args[0] as RoomCreateOptions;
    expect(create.role).toBe('examiner');
    expect(create.egress?.proxyPort).toBe(45002);
    expect(proxy.issued).toEqual(['examiner']);
    expect(f.copied.map((c) => c.dest).sort()).toEqual(['/verifact-task', '/workspace']);
    expect(f.copied.find((c) => c.dest === '/workspace')!.host).toBe(snap.verdict === 'ok' ? snap.snapshot.dir : '');
    expect(f.copied.find((c) => c.dest === '/verifact-task')!.files).toEqual(['task.md']);
    expect(f.copied.some((c) => c.host.startsWith(s.root))).toBe(false);
    expect(f.calls.at(-1)!.op).toBe('destroy');
    expect(proxy.revoked).toHaveLength(1);
    // Drafts never touch the host store before approval.
    expect(readdirSync(s.dirs.hiddenTests)).toEqual(['old-secret.test.js']);
  });

  it('refuses a snapshot that did not pass the pre-copy gate, before creating any room', async () => {
    const f = fakeDriver('{}');
    await expect(
      draftHiddenTests({
        driver: f.driver,
        proxy: fakeProxy(),
        snapshot: { verdict: 'could_not_check', reason: 'secret', findings: [] },
        task: 'x',
        adapter: new MockExaminerAdapter([draft('t1')]),
        timeoutMs: 1000,
      }),
    ).rejects.toThrow(/pre-copy/i);
    expect(f.calls).toEqual([]);
  });

  it.each([
    ['adapter exits non-zero', { runExit: 1 }, '{"tests":[]}'],
    ['adapter returns invalid drafts', {}, '{"tests":[{"id":"../x"}]}'],
  ])('destroys the room and revokes the token when the %s', async (_n, opts, stdout) => {
    const f = fakeDriver(stdout, opts);
    const proxy = fakeProxy();
    await expect(draftHiddenTests({ driver: f.driver, proxy, snapshot: okSnapshot(), task: 'x', adapter: new MockExaminerAdapter([draft('t1')]), timeoutMs: 1000 })).rejects.toThrow();
    expect(f.calls.at(-1)!.op).toBe('destroy');
    expect(proxy.revoked).toHaveLength(1);
  });

  it('revokes the token even when the room cannot be created', async () => {
    const f = fakeDriver('{}', { failCreate: true });
    const proxy = fakeProxy();
    await expect(draftHiddenTests({ driver: f.driver, proxy, snapshot: okSnapshot(), task: 'x', adapter: new MockExaminerAdapter([draft('t1')]), timeoutMs: 1000 })).rejects.toThrow();
    expect(proxy.revoked).toHaveLength(1);
  });
});

describe('Human Approval Gate', () => {
  const drafts = [draft('t1'), draft('t2')];

  it('rejection commits nothing', () => {
    const s = store();
    expect(commitApprovedHiddenTests({ store: s, taskId: 't-001', drafts, decision: { action: 'reject', reason: 'weak tests' } })).toEqual({ status: 'rejected' });
    expect(readdirSync(s.dirs.hiddenTests)).toEqual([]);
  });

  it('approve as-is commits files, expected count, and SHA-256 digests that load back verified', () => {
    const s = store();
    const r = commitApprovedHiddenTests({ store: s, taskId: 't-001', drafts, decision: { action: 'approve' } });
    expect(r.status).toBe('committed');
    if (r.status !== 'committed') throw new Error('unreachable');
    expect(r.suite).toMatchObject({ taskId: 't-001', decision: 'approve', expectedCount: 2 });
    expect(r.suite.tests.map((t) => t.sha256)).toEqual(r.suite.tests.map(() => expect.stringMatching(/^[0-9a-f]{64}$/)));
    expect(r.suite.suiteDigest).toMatch(/^[0-9a-f]{64}$/);
    const loaded = loadApprovedSuite(s, 't-001');
    expect(loaded.suite).toEqual(r.suite);
    expect(loaded.files.get('t1.test.js')!.toString()).toBe(drafts[0]!.content);
  });

  it('approve with edits commits the user-edited tests, not the drafts', () => {
    const s = store();
    const edited = [draft('t1', { content: 'edited by human\n' })];
    const r = commitApprovedHiddenTests({ store: s, taskId: 't-002', drafts, decision: { action: 'approve_with_edits', tests: edited } });
    if (r.status !== 'committed') throw new Error('expected commit');
    expect(r.suite).toMatchObject({ decision: 'approve_with_edits', expectedCount: 1 });
    expect(loadApprovedSuite(s, 't-002').files.get('t1.test.js')!.toString()).toBe('edited by human\n');
  });

  it.each([
    ['missing decision', undefined],
    ['unknown action', { action: 'auto' }],
    ['edits that fail validation', { action: 'approve_with_edits', tests: [draft('t1', { filename: '../x.js' })] }],
  ])('refuses %s', (_n, decision) => {
    const s = store();
    expect(() => commitApprovedHiddenTests({ store: s, taskId: 't-003', drafts, decision: decision as never })).toThrow();
    expect(readdirSync(s.dirs.hiddenTests)).toEqual([]);
  });

  it('is write-once per task', () => {
    const s = store();
    commitApprovedHiddenTests({ store: s, taskId: 't-004', drafts, decision: { action: 'approve' } });
    expect(() => commitApprovedHiddenTests({ store: s, taskId: 't-004', drafts, decision: { action: 'approve' } })).toThrow(/already/i);
  });

  it.each([
    ['an edited hidden test file', (dir: string) => writeFileSync(join(dir, 'files', 't1.test.js'), 'tampered')],
    ['an edited suite.json', (dir: string) => writeFileSync(join(dir, 'suite.json'), readFileSync(join(dir, 'suite.json'), 'utf8').replace('"expectedCount":2', '"expectedCount":1'))],
    ['an extra planted file', (dir: string) => writeFileSync(join(dir, 'files', 'planted.test.js'), 'x')],
  ])('loading fails closed on %s', (_n, tamper) => {
    const s = store();
    commitApprovedHiddenTests({ store: s, taskId: 't-005', drafts, decision: { action: 'approve' } });
    tamper(join(s.dirs.hiddenTests, 't-005'));
    expect(() => loadApprovedSuite(s, 't-005')).toThrow(/tamper|digest|unexpected/i);
  });

  it('loading a missing suite fails closed', () => {
    expect(() => loadApprovedSuite(store(), 't-404')).toThrow();
    expect(existsSync('never')).toBe(false);
  });
});
