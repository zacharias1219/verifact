import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter } from '../agents/types.js';
import { runBuilderAttempt } from '../builder/builder-room.js';
import type { BuilderDriver } from '../builder/builder-room.js';
import { snapshotVisibleChecks } from '../checks/visible-checks.js';
import { keyIdOf, sha256Hex } from '../crypto/signer.js';
import type { SigningKeyPair } from '../crypto/signer.js';
import { evaluateDependencyGate } from '../deps/dependency-prep.js';
import type { CacheEntry, prepareDependencies } from '../deps/dependency-prep.js';
import { VfError } from '../errors.js';
import { commitApprovedHiddenTests, draftHiddenTests, loadApprovedSuite } from '../examiner/examiner-room.js';
import type { HiddenTestDraft, RejectedDraft } from '../examiner/examiner-room.js';
import { applyPatchExact } from '../git/apply.js';
import { extractPatch, readSnapshotFiles } from '../git/patch.js';
import type { TreeFile } from '../git/patch.js';
import type { JudgeDriver, JudgeOutcome, VisibleCheck, runJudge } from '../judge/judge-room.js';
import { redactForRetry } from '../judge/retry-redactor.js';
import type { RetryHint } from '../judge/retry-redactor.js';
import type { Verdict } from '../judge/verdict-parser.js';
import { approvePending, discardPending, listPending, loadStandingChecks, proposeChecks, staleChecks } from '../mistakes/mistakes.js';
import type { Policy } from '../policy/policy.js';
import { renderProofHtml, renderProofMarkdown } from '../proof/proof.js';
import type { CredentialProxy } from '../proxy/credential-proxy.js';
import { writeSignedRecord } from '../records/record-bundle.js';
import { TASK_KIND, checkRuns, listTaskRecords } from '../records/task-record.js';
import type { AttemptRecord, TaskPayload } from '../records/task-record.js';
import { classifyPatch } from '../risk/risk-classifier.js';
import type { RiskResult } from '../risk/risk-classifier.js';
import { prepareStartingSnapshot } from '../scanner/precopy-gate.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { block, oneLine } from '../util/terminal.js';
import { reviewHiddenTests, reviewHighRisk } from './approval.js';
import type { Ask } from './approval.js';
import { builderPrompt } from './prompt.js';

export type TaskProxy = Pick<CredentialProxy, 'port' | 'issueToken' | 'revokeToken' | 'spentUsd' | 'capExceeded' | 'usage' | 'close'>;

export interface RunTaskDeps {
  taskId: string;
  repo: string;
  store: HostStorePaths;
  keys: SigningKeyPair;
  policy: Policy;
  runner: CommandRunner;
  agent: AgentAdapter;
  driver: BuilderDriver & JudgeDriver;
  /** One proxy per task, so the spend cap covers the Examiner and every Builder attempt together. */
  startProxy: () => Promise<TaskProxy>;
  ensureImage: () => Promise<void>;
  judge: typeof runJudge;
  prepare: typeof prepareDependencies;
  /** Null without an interactive terminal: nothing can be approved then. */
  ask: Ask | null;
  out: (line: string) => void;
}

export interface TaskResult {
  taskId: string;
  verdict: Verdict;
  reason: string;
  recordDir: string;
}

const MAX_TASK = 20_000;

/** Everything one run learns, collected so that a signed record can be written however the run ends. */
interface Run {
  snapshotSha256: string | null;
  base: TreeFile[];
  suite: { digest: string; tests: HiddenTestDraft[]; standing: Set<string> } | null;
  examiner: TaskPayload['examiner'];
  secretFindings: TaskPayload['secretFindings'];
  attempts: AttemptRecord[];
  /** Why the loop ended early, when it did. */
  stopped: string | null;
  patches: Map<string, { patch: string; risk: RiskResult; excluded: string[] }>;
  judged: Map<number, JudgeOutcome>;
  proxy: TaskProxy | null;
}

/**
 * `vf run`: task record, secret gate, Examiner and approval gate, dependency prep, Builder loop, risk screen, offline
 * Judge, signed record and proof. Every path that cannot be vouched for ends as `could_not_check`.
 */
export async function runTask(deps: RunTaskDeps, task: string): Promise<TaskResult> {
  if (task.trim() === '' || task.length > MAX_TASK) throw new VfError(`the task text must be 1 to ${MAX_TASK} characters`);
  const created = new Date();
  const git = async (args: string[]) => deps.runner('git', ['-c', 'core.fsmonitor=false', '-C', deps.repo, ...args], { timeoutMs: 60_000 });
  const head = await git(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const commit = head.stdout.trim();
  if (head.code !== 0 || commit === '') throw new VfError('the repository has no commit yet: VeriFact verifies committed work');

  const stage = mkdtempSync(join(tmpdir(), 'vf-run-'));
  try {
    const checks = snapshotVisibleChecks(deps.store.dirs.checks, join(stage, 'checks'));
    await reviewPendingChecks(deps);
    const standing = loadStandingChecks(deps.store);
    deps.out(`Task ${deps.taskId} on commit ${commit.slice(0, 12)}`);
    const status = await git(['status', '--porcelain']);
    if (status.code === 0 && status.stdout.trim() !== '') deps.out('Note: uncommitted changes are not part of this run; only committed files at HEAD are copied.');

    const run: Run = { snapshotSha256: null, base: [], suite: null, examiner: { warnings: [], rejected: [], decision: null }, secretFindings: [], attempts: [], stopped: null, patches: new Map(), judged: new Map(), proxy: null };
    try {
      await pipeline(deps, task, commit, stage, checks, standing, run);
    } catch (e) {
      run.stopped = `the run stopped on a fault: ${(e as Error).message}`.slice(0, 600);
    } finally {
      await run.proxy?.close().catch(() => undefined);
    }
    return finish(deps, task, commit, created, checks, run);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** The `vf run` review prompt for candidate checks. Unanswered ones stay pending. */
async function reviewPendingChecks(deps: RunTaskDeps): Promise<void> {
  const pending = listPending(deps.store);
  if (pending.length === 0) return;
  if (!deps.ask) {
    deps.out(`${pending.length} candidate check(s) wait for approval; see \`vf inspect\`.`);
    return;
  }
  for (const c of pending) {
    deps.out('');
    deps.out(`Candidate check ${c.id}: "${oneLine(c.requirementLabel)}" failed ${c.failures} times in ${c.sourceTaskId}.`);
    for (const line of block(c.content).replace(/\n$/, '').split('\n')) deps.out(`    | ${line}`);
    const a = (await deps.ask('Add this candidate check to every later suite? [a]pprove, [d]iscard, [s]kip: '))?.trim().toLowerCase();
    if (a === 'a' || a === 'approve') {
      approvePending(deps.store, c.id);
      deps.out(`  approved as a standing check`);
    } else if (a === 'd' || a === 'discard') {
      discardPending(deps.store, c.id);
      deps.out('  discarded');
    }
  }
}

async function pipeline(
  deps: RunTaskDeps,
  task: string,
  commit: string,
  stage: string,
  checks: { checks: VisibleCheck[]; dir: string },
  standing: HiddenTestDraft[],
  run: Run,
): Promise<void> {
  const { policy, store, out } = deps;
  const builderMs = policy.builderTimeoutSec * 1000;

  out('1/6 Secret scan of the committed files');
  const snap = await prepareStartingSnapshot({ repo: deps.repo, ref: commit, dest: join(stage, 'start'), runner: deps.runner, policy });
  if (snap.verdict !== 'ok') {
    run.secretFindings = snap.findings.map((f) => ({ path: f.path, line: f.line, ruleId: f.ruleId }));
    for (const f of run.secretFindings) out(`  ${oneLine(f.path)}:${f.line} ${f.ruleId}`);
    run.stopped = `pre-copy secret scan: ${snap.reason}; no room was created`;
    return;
  }
  run.snapshotSha256 = snap.snapshot.archiveSha256;
  run.base = readSnapshotFiles(snap.snapshot);

  await deps.ensureImage();
  const proxy = await deps.startProxy();
  run.proxy = proxy;
  const overCap = () => proxy.capExceeded || proxy.spentUsd >= policy.spendCapUsd;
  const capReason = () => `spend cap $${policy.spendCapUsd} reached (or a model call could not be metered): no further model call`;
  if (overCap()) {
    run.stopped = capReason();
    return;
  }

  out('2/6 Examiner drafts the hidden tests (it sees the task and the starting commit only)');
  const drafted = await draftHiddenTests({ driver: deps.driver, proxy, snapshot: snap, task, adapter: deps.agent.examiner, image: deps.agent.image.tag, timeoutMs: builderMs });
  const taken = new Set(checks.checks.map((c) => c.id));
  const standingIds = new Set(standing.map((s) => s.id));
  const usable: HiddenTestDraft[] = [];
  const rejected: RejectedDraft[] = [...drafted.rejected];
  for (const d of drafted.drafts) {
    if (taken.has(d.id) || standingIds.has(d.id) || d.filename.startsWith('standing/')) rejected.push({ id: d.id, reason: 'its id or file name is already used by a configured or standing check' });
    else usable.push(d);
  }
  run.examiner = { warnings: drafted.warnings, rejected, decision: null };
  const decision = deps.ask
    ? await reviewHiddenTests({ drafts: [...usable, ...standing], rejected, warnings: drafted.warnings, standingIds, ask: deps.ask, out, reviewDir: join(store.dirs.hiddenTests, `.review-${deps.taskId}`) })
    : ({ action: 'reject', reason: 'no interactive terminal' } as const);
  run.examiner.decision = decision.action;
  const committed = commitApprovedHiddenTests({ store, taskId: deps.taskId, drafts: [...usable, ...standing], decision });
  if (committed.status !== 'committed') {
    run.stopped = deps.ask ? 'the hidden tests were not approved' : 'the hidden tests were not approved: there is no interactive terminal to approve them';
    return;
  }
  const suite = loadApprovedSuite(store, deps.taskId);
  run.suite = {
    digest: suite.suite.suiteDigest,
    standing: standingIds,
    tests: suite.suite.tests.map((t) => ({ id: t.id, requirementLabel: t.requirementLabel, filename: t.filename, content: suite.files.get(t.filename)!.toString('utf8') })),
  };

  out('3/6 Offline dependency prep from the starting commit');
  const prep = async (dir: string): Promise<CacheEntry[]> => (await deps.prepare({ snapshotDir: dir, store, driver: deps.driver, proxy, timeoutMs: builderMs })).entries;
  const startingDeps = await prep(snap.snapshot.dir);

  let files: readonly TreeFile[] = run.base;
  let hint: RetryHint | null = null;
  const approved = new Set<string>();
  for (let n = 1; n <= policy.maxAttempts; n++) {
    if (overCap()) {
      run.stopped = capReason();
      return;
    }
    const began = Date.now();
    const attempt: AttemptRecord = { n, outcome: 'halted', detail: '', durationMs: 0, risk: null, riskReasons: [], approval: 'not_required', patchSha256: null, verdict: null, results: [] };
    run.attempts.push(attempt);
    const end = (outcome: AttemptRecord['outcome'], detail: string) => {
      attempt.outcome = outcome;
      attempt.detail = detail.slice(0, 600);
      attempt.durationMs = Date.now() - began;
      out(`  attempt ${n}: ${outcome.replace(/_/g, ' ')}: ${oneLine(detail, 300)}`);
    };
    try {
      out(`4/6 Builder attempt ${n} of ${policy.maxAttempts}`);
      const built = await runBuilderAttempt({ driver: deps.driver, proxy, agent: deps.agent, files, deps: startingDeps, prompt: builderPrompt(task, hint), timeoutMs: builderMs });
      if (built.status !== 'completed') {
        end(built.status === 'timeout' ? 'builder_timeout' : 'builder_failed', built.detail);
        continue;
      }
      let extracted: { patch: string; excluded: string[] };
      try {
        extracted = await extractPatch({ runner: deps.runner, base: run.base, head: built.files });
      } catch (e) {
        end('builder_failed', (e as Error).message);
        continue;
      }
      files = built.files;
      const { patch } = extracted;
      if (patch === '') {
        end('no_changes', 'the Builder changed nothing against the starting commit');
        continue;
      }

      const risk = classifyPatch(patch, { highGlobs: policy.riskHighGlobs });
      const sha = sha256Hex(patch);
      Object.assign(attempt, { risk: risk.level, riskReasons: risk.reasons.slice(0, 40), patchSha256: sha });
      run.patches.set(sha, { patch, risk, excluded: extracted.excluded });
      out(`5/6 Patch screen: ${risk.level} risk, ${risk.totals.files} file(s), ${risk.totals.changedLines} changed line(s)`);

      let judgeDeps = startingDeps;
      if (risk.level === 'High') {
        if (!approved.has(sha) && !(await reviewHighRisk({ risk, patch, ask: deps.ask, out }))) {
          attempt.approval = 'rejected';
          end('not_approved', 'the High-risk patch was not approved');
          run.stopped = 'the High-risk patch was not approved';
          return;
        }
        approved.add(sha);
        attempt.approval = 'approved';
      }
      if (risk.dependencyChanges.length > 0) {
        // The approval above showed this package diff; it counts only if the diff can be bound to its content.
        const gate = evaluateDependencyGate(risk, attempt.approval === 'approved' ? (risk.dependencyDigest ?? undefined) : undefined);
        if (gate.status !== 'approved') {
          end('halted', 'the dependency diff cannot be bound to its content, so it cannot be approved');
          run.stopped = attempt.detail;
          return;
        }
        const patched = join(stage, `patched-${n}`);
        cpSync(snap.snapshot.dir, patched, { recursive: true });
        const applied = await applyPatchExact({ runner: deps.runner, dir: patched, patch });
        if (!applied.ok) throw new VfError(`the patch did not apply for dependency prep: ${applied.reason}`);
        judgeDeps = await prep(patched);
      }

      const low = risk.level === 'Low';
      out(`6/6 Offline Judge (${low ? 'visible checks only' : `${run.suite.tests.length} hidden test(s), ${checks.checks.length} visible check(s)`})`);
      const judged = await deps.judge({
        driver: deps.driver,
        runner: deps.runner,
        snapshotDir: snap.snapshot.dir,
        patch,
        deps: judgeDeps,
        checksDir: checks.dir,
        visibleChecks: checks.checks,
        suite: low ? null : suite,
        totalTimeoutMs: policy.judgeTimeoutSec * 1000,
      });
      run.judged.set(n, judged);
      attempt.verdict = judged.verdict;
      attempt.results = judged.results;
      const why = low && judged.verdict === 'could_not_check' ? `Low-risk patch: only visible checks run, and they cannot vouch for a pass (${judged.reason})` : judged.reason;
      end('judged', `${judged.verdict}: ${why}`);
      attempt.detail = why.slice(0, 600);
      if (judged.verdict !== 'fail') return; // a pass is done; could_not_check is not the Builder's to retry
      hint = redactForRetry(judged);
    } catch (e) {
      if (attempt.detail === '') end('halted', (e as Error).message);
      throw e;
    }
  }
  run.stopped = `no passing patch after ${policy.maxAttempts} attempts`;
}

/** The verdict is about the last candidate patch: a Judge result for it, or `could_not_check` when it never got one. */
function conclude(run: Run): { verdict: Verdict; reason: string; candidate: AttemptRecord | null } {
  const candidate = [...run.attempts].reverse().find((a) => a.patchSha256 !== null) ?? null;
  const last = run.attempts.at(-1);
  if (candidate?.outcome === 'judged') {
    const early = candidate.verdict !== 'pass' && run.stopped ? `${run.stopped}; ` : '';
    return { verdict: candidate.verdict!, reason: `${early}attempt ${candidate.n}: ${candidate.detail}`, candidate };
  }
  return { verdict: 'could_not_check', reason: run.stopped ?? last?.detail ?? 'nothing was judged', candidate };
}

function finish(deps: RunTaskDeps, task: string, commit: string, created: Date, checks: { checks: VisibleCheck[]; digest: string }, run: Run): TaskResult {
  const { store, policy, keys, out, taskId } = deps;
  const { verdict, reason, candidate } = conclude(run);
  const found = candidate?.patchSha256 ? run.patches.get(candidate.patchSha256) : undefined;
  const judged = candidate ? run.judged.get(candidate.n) : undefined;
  const low = candidate?.risk === 'Low';
  const standing = run.suite?.standing ?? new Set<string>();

  const checked = (candidate?.results ?? []).map(
    (r) => `${r.kind === 'hidden' ? (standing.has(r.id) ? 'standing check' : 'hidden test') : 'visible check'} "${r.requirementLabel}": ${r.timedOut ? 'timed out' : r.exitCode === 0 ? 'passed' : 'failed'}`,
  );
  const unchecked = [
    ...(judged ? [] : ['The candidate patch was not judged.']),
    ...(low ? ['Hidden tests were not run: a Low-risk patch gets the visible checks only (SPEC section 4).'] : []),
    ...(checks.checks.length === 0 ? ['No visible checks are configured.'] : []),
    ...run.examiner.rejected.map((r) => `Rejected draft ${r.id}, not part of the suite: ${r.reason}`),
    ...(found?.excluded.length ? [`Left out of the patch as tool output or ignored files: ${found.excluded.slice(0, 10).join(', ')}`] : []),
    ...(judged?.replays.length ? [`${judged.replays.length} further run(s) of hidden tests did not finish or had a failing command (judge-logs.json).`] : []),
    'Any behaviour that no approved test or check covers.',
    'A patch that behaves correctly only while it is judged (SPEC section 8, limit 1).',
  ];
  const isolation = [
    'Judge: fresh Docker container, --network=none, --cap-drop=ALL, no host mounts, no secrets; image node:22-alpine by tag.',
    low ? 'Hidden tests: not run.' : 'Hidden tests: out-of-process harness; patched code runs in a code host (uid 10001), test commands as uid 10003.',
    'Visible checks: an exit code from uid 10001; it can fail a run and can never pass it.',
  ];
  const proxy = run.proxy;
  const finished = new Date();
  const payload: TaskPayload = {
    kind: TASK_KIND,
    taskId,
    task,
    repoId: store.repoId,
    createdAt: created.toISOString(),
    finishedAt: finished.toISOString(),
    durationMs: finished.getTime() - created.getTime(),
    startingCommit: commit,
    snapshotSha256: run.snapshotSha256,
    agent: deps.agent.name,
    verdict,
    reason: reason.slice(0, 1200),
    risk: candidate?.risk ?? null,
    files: (found?.risk.files ?? []).map((f) => ({ path: (f.newPath ?? f.oldPath)!, status: f.status, added: f.added, deleted: f.deleted })),
    patchSha256: candidate?.patchSha256 ?? null,
    suiteDigest: run.suite?.digest ?? null,
    requirements: (run.suite?.tests ?? []).map((t) => ({ id: t.id, label: t.requirementLabel, standing: standing.has(t.id) })),
    visibleChecks: checks.checks.map((c) => ({ id: c.id, label: c.requirementLabel })),
    checksDigest: checks.digest,
    examiner: run.examiner,
    secretFindings: run.secretFindings,
    attempts: run.attempts,
    limits: { maxAttempts: policy.maxAttempts, builderTimeoutSec: policy.builderTimeoutSec, judgeTimeoutSec: policy.judgeTimeoutSec, spendCapUsd: policy.spendCapUsd },
    cost: {
      spentUsd: proxy?.spentUsd ?? 0,
      requests: proxy?.usage.requests ?? 0,
      inputTokens: proxy?.usage.inputTokens ?? 0,
      outputTokens: proxy?.usage.outputTokens ?? 0,
      capReached: proxy ? proxy.capExceeded || proxy.spentUsd >= policy.spendCapUsd : false,
    },
    isolation,
    checked,
    unchecked,
  };

  const keyId = keyIdOf(keys.publicKeyPem);
  const logs = [...run.judged].map(([n, j]) => ({ attempt: n, verdict: j.verdict, reason: j.reason, logs: j.logs, replays: j.replays }));
  const recordDir = writeSignedRecord({
    recordsDir: store.dirs.records,
    taskId,
    payload: payload as unknown as Record<string, unknown>,
    artifacts: {
      'task.json': `${JSON.stringify({ taskId, task, startingCommit: commit, createdAt: payload.createdAt }, null, 2)}\n`,
      ...(found ? { 'patch.diff': found.patch } : {}),
      ...(logs.length ? { 'judge-logs.json': `${JSON.stringify(logs, null, 2)}\n` } : {}),
      'proof.md': renderProofMarkdown(payload, keyId),
      'proof.html': renderProofHtml(payload, keyId),
    },
    ...keys,
  });

  if (run.suite) {
    const runs = run.attempts.map((a) => ({ results: a.results }));
    for (const c of proposeChecks({ store, taskId, tests: run.suite.tests.filter((t) => !standing.has(t.id)), runs })) {
      out(`Candidate check ${c.id} proposed: "${oneLine(c.requirementLabel)}" failed ${c.failures} times. It does nothing until you approve it (\`vf inspect ${taskId}\` or the next \`vf run\`).`);
    }
  }
  const active = [...checks.checks.map((c) => ({ id: c.id, label: c.requirementLabel })), ...loadStandingChecks(store).map((s) => ({ id: s.id, label: s.requirementLabel }))];
  for (const s of staleChecks({ runs: checkRuns(listTaskRecords(store, keys.publicKeyPem)), active, threshold: policy.staleCheckThreshold })) {
    out(`Idle check: "${oneLine(s.label)}" (${s.id}) has run ${s.idleRuns} times in a row without catching a failure. Review whether it still earns its place.`);
  }

  out('');
  out(`Verdict: ${verdict}`);
  out(`  ${oneLine(payload.reason, 600)}`);
  out(`  Proof: ${join(recordDir, 'proof.html')}`);
  out(verdict === 'pass' ? `  Apply it to your working tree with: vf apply ${taskId}` : `  Details: vf inspect ${taskId}`);
  return { taskId, verdict, reason: payload.reason, recordDir };
}
