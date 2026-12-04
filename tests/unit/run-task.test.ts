import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runTask } from '../../src/controller/run-task.js';
import { loadApprovedSuite } from '../../src/examiner/examiner-room.js';
import { listPending } from '../../src/mistakes/mistakes.js';
import { verifyRecordBundle } from '../../src/records/record-bundle.js';
import { readTaskRecord } from '../../src/records/task-record.js';
import { ADD_TEST, FAIL_H1, GOOD, PASS_H1, WRONG, draft, failed, fakes } from '../controller-fakes.js';
import type { Fakes } from '../controller-fakes.js';
import { cleanupTempDirs } from '../helpers.js';

// Every case spawns dozens of git processes; on a loaded Windows host one process start can take 250 ms.
vi.setConfig({ testTimeout: 120_000 });

afterEach(cleanupTempDirs);

const run = (f: Fakes, task = 'Make add() add') => runTask(f.deps, task);
const record = (f: Fakes) => readTaskRecord(f.deps.store, f.deps.taskId, f.deps.keys.publicKeyPem);
const roles = (f: Fakes) => f.rooms.map((r) => r.role);

describe('vf run: the controller loop', () => {
  it('Normal risk: examiner, approval, builder, judge, signed record with proof', async () => {
    const f = fakes();
    const r = await run(f);
    expect(r.verdict, f.text()).toBe('pass');
    expect(roles(f)).toEqual(['examiner', 'builder']);
    expect(f.destroyed).toBe(2);
    expect(f.proxy.closed).toBe(true);
    expect(f.proxy.tokens.size).toBe(0);

    const { suite } = loadApprovedSuite(f.deps.store, f.deps.taskId);
    const judged = f.judged[0]!;
    expect(judged.suite?.suite.suiteDigest).toBe(suite.suiteDigest);
    expect(judged.totalTimeoutMs).toBe(300_000);
    expect(judged.patch).toContain('+module.exports = (a, b) => a + b;');

    const { payload, dir, artifacts } = record(f);
    expect(payload).toMatchObject({ verdict: 'pass', risk: 'Normal', suiteDigest: suite.suiteDigest, task: 'Make add() add', cost: { spentUsd: 0.01, capReached: false } });
    expect(payload.attempts).toHaveLength(1);
    expect(payload.startingCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(payload.files).toEqual([{ path: 'src/add.js', status: 'modified', added: 1, deleted: 1 }]);
    expect(Object.keys(artifacts).sort()).toEqual(['judge-logs.json', 'patch.diff', 'proof.html', 'proof.md', 'task.json']);
    expect(readFileSync(join(dir, 'patch.diff'), 'utf8')).toBe(judged.patch);
    const proof = readFileSync(join(dir, 'proof.md'), 'utf8');
    for (const s of ['pass', 'adds two numbers', 'src/add.js', 'Normal', suite.suiteDigest]) expect(proof).toContain(s);
    expect(proof).not.toContain('VF-HIDDEN-SOURCE');
    expect(verifyRecordBundle({ recordsDir: f.deps.store.dirs.records, taskId: f.deps.taskId, publicKeyPem: f.deps.keys.publicKeyPem }).ok).toBe(true);
    writeFileSync(join(dir, 'proof.html'), `${readFileSync(join(dir, 'proof.html'), 'utf8')} `);
    expect(verifyRecordBundle({ recordsDir: f.deps.store.dirs.records, taskId: f.deps.taskId, publicKeyPem: f.deps.keys.publicKeyPem }).ok).toBe(false);
  });

  it('AC-3: a committed secret stops the run before any room, with a signed could_not_check record', async () => {
    const f = fakes({ files: { 'src/add.js': 'x\n', '.env': 'TOKEN=1\n' } });
    expect((await run(f)).verdict).toBe('could_not_check');
    expect(f.rooms).toEqual([]);
    expect(f.judged).toEqual([]);
    const { payload } = record(f);
    expect(payload.reason).toMatch(/secret scan/i);
    expect(payload.secretFindings).toEqual([{ path: '.env', line: 0, ruleId: expect.any(String) }]);
  });

  it('only committed files at HEAD enter the rooms', async () => {
    const f = fakes();
    writeFileSync(join(f.repo, 'src', 'add.js'), 'uncommitted\n');
    writeFileSync(join(f.repo, '.env'), 'SECRET=1\n');
    await run(f);
    expect(f.given[0]!['src/add.js']).toBe('module.exports = (a, b) => a - b;\n');
    expect(f.given[0]).not.toHaveProperty('.env');
    expect(f.text()).toMatch(/uncommitted changes are not part of this run/i);
  });

  describe('AC-4: the approval gate', () => {
    it('shows every draft, the Examiner warnings, and the rejected drafts, with control characters made visible', async () => {
      const f = fakes({
        drafts: [
          draft('h1', 'adds two numbers', `${ADD_TEST}// \u001b[2Khidden\u202e\n`),
          draft('h2', 'prints the sum', "module.exports = async ({ exec, assert }) => { const r = await exec(['node', 'cli.js']); assert.strictEqual(r.code, 0); assert.match(r.stdout, /5/); };\n"),
          draft('h3', 'only an exit code', "module.exports = async ({ exec, assert }) => { assert.strictEqual((await exec(['node', 'x.js'])).code, 0); };\n"),
        ],
        ask: () => 'r',
      });
      await run(f);
      const shown = f.text();
      expect(shown).toContain('adds two numbers');
      expect(shown).toContain('VF-HIDDEN-SOURCE'); // the person approves the actual test source
      expect(shown).toMatch(/warning.*h2.*exit code/is);
      expect(shown).toMatch(/rejected.*h3.*only checks an exec exit code/is);
      expect(shown).not.toContain('\u001b');
      expect(shown).not.toContain('\u202e');
      expect(shown).toContain('\\u001b');
    });

    it.each([
      ['rejects', () => 'r'],
      ['closes the input', () => null],
      ['only presses Enter', () => ''],
    ])('a person who %s: no suite is saved and no Builder room exists', async (_n, ask) => {
      const f = fakes({ ask });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(roles(f)).toEqual(['examiner']);
      expect(existsSync(join(f.deps.store.dirs.hiddenTests, f.deps.taskId))).toBe(false);
      expect(record(f).payload.reason).toMatch(/not approved/i);
    });

    it('without an interactive terminal nothing is approved', async () => {
      const f = fakes({ ask: null });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(roles(f)).toEqual(['examiner']);
    });

    it('edit writes the drafts outside the repository and commits what the person left there', async () => {
      const answers = ['e', 'done', 'a'];
      const f: Fakes = fakes({
        ask: (q) => {
          if (/press enter/i.test(q)) {
            const review = readdirSync(f.deps.store.dirs.hiddenTests).find((n) => n.startsWith('.review-'))!;
            writeFileSync(join(f.deps.store.dirs.hiddenTests, review, 'files', 'h1.test.js'), `${ADD_TEST}// edited by hand\n`);
          }
          return answers.shift()!;
        },
      });
      expect((await run(f)).verdict).toBe('pass');
      const { suite, files } = loadApprovedSuite(f.deps.store, f.deps.taskId);
      expect(suite.decision).toBe('approve_with_edits');
      expect(files.get('h1.test.js')!.toString()).toContain('edited by hand');
      expect(readdirSync(f.deps.store.dirs.hiddenTests).filter((n) => n.startsWith('.review-'))).toEqual([]);
    });
  });

  describe('AC-7: retries and circuit breakers', () => {
    it('a retry gets the requirement label and a coarse category only, and works on its own previous files', async () => {
      const f = fakes({ builder: [WRONG, GOOD], judge: [FAIL_H1, PASS_H1] });
      expect((await run(f)).verdict).toBe('pass');
      expect(f.prompts).toHaveLength(2);
      expect(f.prompts[0]).toContain('Make add() add');
      expect(f.prompts[0]).not.toMatch(/did not meet/i);
      expect(f.prompts[1]).toContain('adds two numbers (assertion_failed)');
      for (const leak of ['VF-HIDDEN-SOURCE', 'SECRET-REASON', 'SECRET-LOG', 'h1', '.test.js', 'strictEqual']) expect(f.prompts[1]).not.toContain(leak);
      expect(f.given[1]!['src/add.js']).toBe('module.exports = (a, b) => a * b;\n');
      expect(f.judged[1]!.patch).toContain('-module.exports = (a, b) => a - b;'); // the patch is against the start commit
      expect(record(f).payload.attempts.map((a) => [a.outcome, a.verdict])).toEqual([['judged', 'fail'], ['judged', 'pass']]);
    });

    it('stops after 3 attempts with fail, and proposes a check for the requirement that kept failing', async () => {
      const f = fakes({ builder: [WRONG], judge: [FAIL_H1] });
      expect((await run(f)).verdict).toBe('fail');
      expect(f.prompts).toHaveLength(3);
      expect(f.judged).toHaveLength(3);
      expect(record(f).payload.limits).toEqual({ maxAttempts: 3, builderTimeoutSec: 600, judgeTimeoutSec: 300, spendCapUsd: 2.5 });
      expect(listPending(f.deps.store)).toEqual([expect.objectContaining({ requirementLabel: 'adds two numbers', failures: 3, sourceTaskId: f.deps.taskId })]);
      expect(f.text()).toMatch(/candidate check/i);
    });

    it('a Builder timeout uses up an attempt; with no candidate the verdict is could_not_check', async () => {
      const f = fakes({ builder: ['timeout'] });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(f.prompts).toHaveLength(3);
      expect(f.judged).toEqual([]);
      expect(record(f).payload.attempts.map((a) => a.outcome)).toEqual(['builder_timeout', 'builder_timeout', 'builder_timeout']);
    });

    it('a judged fail stays fail when later attempts produce nothing', async () => {
      const f = fakes({ builder: [WRONG, 'fail'], judge: [FAIL_H1] });
      expect((await run(f)).verdict).toBe('fail');
      expect(record(f).payload.attempts.map((a) => a.outcome)).toEqual(['judged', 'builder_failed', 'builder_failed']);
      expect(listPending(f.deps.store)).toEqual([]); // one failing run only
    });

    it('a Builder that changes nothing is not judged', async () => {
      const f = fakes({ builder: [{}, GOOD] });
      expect((await run(f)).verdict).toBe('pass');
      expect(f.judged).toHaveLength(1);
      expect(record(f).payload.attempts[0]!.outcome).toBe('no_changes');
    });

    it('stops before the next model call once the spend cap is reached', async () => {
      const f = fakes({ builder: [WRONG], judge: [FAIL_H1], spendPerAttempt: 2.6 });
      expect((await run(f)).verdict).toBe('fail');
      expect(f.prompts).toHaveLength(1);
      expect(record(f).payload).toMatchObject({ reason: expect.stringMatching(/spend cap \$2\.5/), cost: { capReached: true } });
    });

    it('stops after the Examiner when it alone reached the cap, or when a call could not be metered', async () => {
      const f = fakes({ spendAtExaminer: 3 });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(roles(f)).toEqual(['examiner']);
      const g = fakes();
      g.proxy.capExceeded = true;
      expect((await run(g)).verdict).toBe('could_not_check');
      expect(g.prompts).toEqual([]);
    });

    it('a Judge that could not check ends the task: no retry and no candidate check', async () => {
      const f = fakes({ judge: [{ verdict: 'could_not_check', reason: 'judge room error' }] });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(f.prompts).toHaveLength(1);
      expect(listPending(f.deps.store)).toEqual([]);
    });

    it('timeouts and faults are not mistakes: they propose no check', async () => {
      const f = fakes({ builder: [WRONG], judge: [{ verdict: 'fail', results: [failed('h1', 'adds two numbers', null, true)] }, { verdict: 'fail', results: [failed('h1', 'adds two numbers', 2)] }] });
      await run(f);
      expect(listPending(f.deps.store)).toEqual([]);
    });

    it('an infrastructure fault ends the task as could_not_check with a record', async () => {
      const f = fakes({ builder: ['infra'] });
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(record(f).payload.reason).toMatch(/daemon gone/);
      expect(f.proxy.closed).toBe(true);
    });
  });

  describe('AC-6: risk', () => {
    const AUTH = { 'src/auth.js': 'module.exports = () => true;\n' };

    it('a High-risk patch halts for approval of its files; refusing it skips the Judge', async () => {
      const f = fakes({ builder: [AUTH], ask: (q) => (/high-risk/i.test(q) ? 'y' : 'a') });
      expect((await run(f)).verdict).toBe('could_not_check'); // only the word "approve" approves
      expect(f.judged).toEqual([]);
      expect(f.text()).toContain('src/auth.js');
      expect(record(f).payload).toMatchObject({ risk: 'High', reason: expect.stringMatching(/not approved/i) });
      expect(record(f).payload.attempts[0]).toMatchObject({ outcome: 'not_approved', approval: 'rejected' });
    });

    it('an approved High-risk patch is judged with the hidden tests', async () => {
      const f = fakes({ builder: [AUTH] });
      expect((await run(f)).verdict).toBe('pass');
      expect(f.judged[0]!.suite).not.toBeNull();
      expect(record(f).payload.attempts[0]!.approval).toBe('approved');
    });

    it('does not ask twice about the very same patch', async () => {
      const f = fakes({ builder: [AUTH, {}], judge: [FAIL_H1] });
      await run(f);
      expect(f.asked.filter((q) => /high-risk/i.test(q))).toHaveLength(1);
    });

    const DEPS = { 'package.json': '{"name":"d","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n', 'package-lock.json': '{"name":"d","lockfileVersion":3,"packages":{}}\n' };

    it('a dependency change shows the package diff and re-runs prep from the patched manifests after approval', async () => {
      const f = fakes({ builder: [DEPS] });
      expect((await run(f)).verdict).toBe('pass');
      expect(f.text()).toContain('left-pad');
      expect(f.prepared).toHaveLength(2);
      expect(f.prepared[0]!.files).not.toHaveProperty('package.json');
      expect(f.prepared[1]!.files['package.json']).toBe(DEPS['package.json']);
    });

    it('a refused dependency change never reaches prep or the Judge', async () => {
      const f = fakes({ builder: [DEPS], ask: (q) => (/high-risk/i.test(q) ? 'no' : 'a') });
      await run(f);
      expect(f.prepared).toHaveLength(1);
      expect(f.judged).toEqual([]);
    });

    it('Low risk runs the visible checks only and cannot be passed by them', async () => {
      const f = fakes({ builder: [{ 'README.md': '# demo\nmore\n' }], judge: [{ verdict: 'could_not_check', reason: 'no hidden tests ran' }] });
      writeFileSync(join(f.deps.store.dirs.checks, 'checks.json'), JSON.stringify({ version: 1, checks: [{ id: 'v1', requirementLabel: 'readme exists', command: ['test', '-f', 'README.md'] }] }));
      expect((await run(f)).verdict).toBe('could_not_check');
      expect(f.judged[0]!.suite).toBeNull();
      expect(f.judged[0]!.visibleChecks).toEqual([{ id: 'v1', requirementLabel: 'readme exists', command: ['test', '-f', 'README.md'] }]);
      expect(record(f).payload).toMatchObject({ risk: 'Low', visibleChecks: [{ id: 'v1', label: 'readme exists' }], reason: expect.stringMatching(/low-risk/i) });
      expect(record(f).payload.unchecked.join('\n')).toMatch(/hidden tests were not run/i);
    });
  });

  it('refuses a malformed checks.json before any room', async () => {
    const f = fakes();
    writeFileSync(join(f.deps.store.dirs.checks, 'checks.json'), '{"version":1,"checks":[{"id":"v1"}]}');
    await expect(run(f)).rejects.toThrow(/checks\.json/);
    expect(f.rooms).toEqual([]);
  });

  it.each([[''], ['   '], ['x'.repeat(20_001)]])('refuses an unusable task text', async (task) => {
    await expect(run(fakes(), task)).rejects.toThrow(/task/i);
  });
});
