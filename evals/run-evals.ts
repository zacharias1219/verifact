/**
 * Golden eval suite (SPEC section 6). Run: `npm run evals` (needs a running Linux Docker engine; no model, no key).
 * `-- --repeat N` sets the runs per scenario (default 3). Writes evals/results/summary.json and summary.md.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir, release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dockerPreflight } from '../src/commands/prove.js';
import { HardenedContainerDriver } from '../src/rooms/hardened-container-driver.js';
import { CALL_MODEL_SOURCE, ensureRoomImage, listLabelled, makeFixture, removeLabelled, runBenchTask, scriptedAgent, scriptedPerson, startMockModel, stopOnInterrupt, writeChecks } from '../src/testbed/bench.js';
import { runCommand } from '../src/util/exec.js';
import type { CommandRunner } from '../src/util/exec.js';
import { oneLine } from '../src/util/terminal.js';
import { renderMarkdown } from './report.js';
import type { EvalReport } from './report.js';
import { SCENARIOS } from './scenarios.js';
import type { Scenario } from './scenarios.js';
import { USAGE, summarize } from './score.js';
import type { Measured, Run } from './score.js';

/** Compiled to dist/evals/, two levels below the repository. */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const out = (line: string) => void process.stdout.write(`${line}\n`);

const builder = (s: Scenario) => `
const fs = require('fs'), path = require('path');
${CALL_MODEL_SOURCE}
(async () => {
  if ((await callModel()) !== 200) process.exit(3);
  const writes = fs.readFileSync(0, 'utf8').includes('previous attempt') ? ${JSON.stringify(s.retry ?? s.first)} : ${JSON.stringify(s.first)};
  for (const [file, text] of Object.entries(writes)) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); }
})();
`;

async function runScenario(runner: CommandRunner, runId: string, s: Scenario): Promise<Measured> {
  const fixture = await makeFixture(runner, s.base);
  const model = await startMockModel(USAGE);
  try {
    if (s.checks) writeChecks(fixture, s.checks);
    const run = await runBenchTask({
      runner,
      fixture,
      driver: new HardenedContainerDriver({ runner, labels: { 'verifact.evals': runId } }),
      model,
      agent: scriptedAgent({ drafts: s.tests, builder: builder(s) }),
      task: s.task,
      ask: scriptedPerson(s.person ?? 'approve'),
    });
    const p = run.payload;
    return { verdict: p.verdict, risk: p.risk, attempts: p.attempts.length, ...run.timing, costUsd: p.cost.spentUsd, modelCalls: model.calls };
  } finally {
    await model.close();
    fixture.dispose();
  }
}

/** Error text without this machine's folders. */
const scrub = (text: string) => oneLine(text.split(tmpdir()).join('<tmp>').split(homedir()).join('<home>'), 300);

async function main(argv: string[]): Promise<number> {
  const repeat = argv.length === 0 ? 3 : argv.length === 2 && argv[0] === '--repeat' ? Number(argv[1]) : Number.NaN;
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 20) {
    out('usage: npm run evals [-- --repeat 1..20]');
    return 1;
  }
  const docker = await dockerPreflight(runCommand);
  if (!docker.ok) {
    out(`${docker.detail}; the scenarios run in real rooms, so none was run`);
    return 1;
  }
  await ensureRoomImage(runCommand, out);
  const git = async (args: string[]) => {
    const r = await runCommand('git', ['-C', ROOT, ...args], { timeoutMs: 60_000 });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed`);
    return r.stdout.trim();
  };
  const revision = { commit: await git(['rev-parse', '--short', 'HEAD']), uncommittedChanges: (await git(['status', '--porcelain', '--', '.', ':(exclude)evals/results'])) !== '' };

  const runId = `e${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const label = `verifact.evals=${runId}`;
  const interrupt = stopOnInterrupt({ runner: runCommand, label, err: out });
  const runs: Run[] = [];
  let leftovers: number;
  try {
    for (let n = 1; n <= repeat; n++) {
      for (const s of SCENARIOS) {
        try {
          const measured = await runScenario(interrupt.runner, runId, s);
          runs.push({ scenario: s.id, ok: true, measured });
          out(`${n}/${repeat} ${s.id.padEnd(22)} ${measured.verdict} (expected ${s.expected.verdict}) in ${Math.round(measured.totalMs / 1000)} s`);
        } catch (e) {
          runs.push({ scenario: s.id, ok: false, error: scrub((e as Error).message) });
          out(`${n}/${repeat} ${s.id.padEnd(22)} fault: ${scrub((e as Error).message)}`);
        }
      }
    }
    const left = await listLabelled(runCommand, label);
    leftovers = left.length;
    if (leftovers > 0) await removeLabelled(runCommand, label);
  } finally {
    interrupt.release();
  }

  const dockerVersion = String(docker.info?.dockerServer ?? 'unknown');
  const report: EvalReport = {
    schema: 'verifact.evals/v1',
    measuredAt: new Date().toISOString(),
    environment: { platform: process.platform, release: release(), arch: process.arch, node: process.versions.node, docker: dockerVersion },
    revision,
    repeat,
    runs,
    summary: summarize(SCENARIOS, runs, repeat, leftovers),
  };
  const dir = join(ROOT, 'evals', 'results');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'summary.json'), `${JSON.stringify(report, null, 2)}\n`);
  const markdown = renderMarkdown(SCENARIOS, report);
  writeFileSync(join(dir, 'summary.md'), markdown);
  out('');
  out(markdown);
  out('Written: evals/results/summary.json and evals/results/summary.md');
  return report.summary.verdict === 'pass' ? 0 : 1;
}

process.exitCode = await main(process.argv.slice(2));
