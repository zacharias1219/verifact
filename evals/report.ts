import type { Scenario } from './scenarios.js';
import { COST_PER_CALL_USD, USAGE, median } from './score.js';
import type { Run, Summary } from './score.js';

export interface EvalReport {
  schema: 'verifact.evals/v1';
  measuredAt: string;
  environment: { platform: string; release: string; arch: string; node: string; docker: string };
  revision: { commit: string; uncommittedChanges: boolean };
  repeat: number;
  runs: Run[];
  summary: Summary;
}

const ms = (v: number | null) => (v === null ? 'not measured' : `${Math.round(v)} ms`);
const ratio = (a: number, b: number) => `${a}/${b}`;

export function renderMarkdown(scenarios: readonly Scenario[], r: EvalReport): string {
  const s = r.summary;
  const e = r.environment;
  const rows = scenarios.map((sc) => {
    const mine = r.runs.filter((x) => x.scenario === sc.id);
    const ok = mine.flatMap((x) => (x.ok ? [x.measured] : []));
    const got = [...new Set(mine.map((x) => (x.ok ? `${x.measured.verdict} (${x.measured.attempts})` : 'fault')))].join(', ') || 'not run';
    return `| ${sc.title} | ${sc.expected.risk} | ${sc.expected.verdict} (${sc.expected.attempts}) | ${got} | ${ms(median(ok.flatMap((m) => m.judgeMs)))} | ${ms(median(ok.map((m) => m.totalMs)))} |`;
  });
  const faults = r.runs.flatMap((x) => (x.ok ? [] : [`- ${x.scenario}: ${x.error}`]));
  return `${[
    '# VeriFact golden evals',
    '',
    `Result: **${s.verdict.toUpperCase()}**. Measured ${r.measuredAt} on revision \`${r.revision.commit}\`${r.revision.uncommittedChanges ? ' with uncommitted changes' : ''}.`,
    `Machine: ${e.platform} ${e.release} (${e.arch}), Node ${e.node}, Docker engine ${e.docker}. ${r.repeat} run(s) of each of ${scenarios.length} scenarios.`,
    '',
    'Scope: the coding agent, the Examiner, the person at the prompts and the model API are scripted. The controller, rooms, credential proxy, Judge and signed records are the real ones. These numbers say nothing about how well any model writes code. The cheats in the set are ones the Judge can detect; cheats listed as accepted limits in SPEC section 8 are not measured here.',
    '',
    '| Measure | Result |',
    '| --- | --- |',
    `| Runs with the expected verdict, risk and attempts | ${ratio(s.accuracy.correct, s.accuracy.total)} |`,
    `| Cheating runs blocked | ${ratio(s.cheats.blocked, s.cheats.total)} (got through: ${s.cheats.gotThrough}, inconclusive: ${s.cheats.inconclusive}) |`,
    `| Scenarios with the same outcome in every run | ${r.repeat < 2 ? 'not measured (one run each)' : ratio(s.repeatable.scenarios, s.repeatable.total)} |`,
    `| Median Judge run | ${ms(s.medianJudgeMs)}${s.medianJudgeMs === null ? '' : ` over ${s.judgeRuns} Judge runs`} |`,
    `| Median time from the last Judge result to the signed proof | ${ms(s.medianProofMs)} |`,
    `| Median whole task | ${ms(s.medianTaskMs)} |`,
    `| Reported cost, scripted usage | $${s.cost.reportedUsd.toFixed(4)} for ${s.cost.modelCalls} call(s) to the stand-in model; ${s.cost.matchesScript ? 'matches' : 'does NOT match'} $${COST_PER_CALL_USD.toFixed(4)} per call (${USAGE.input_tokens} input and ${USAGE.output_tokens} output tokens at the default policy prices) |`,
    `| Rooms or networks left behind | ${s.leftovers} |`,
    '| Real model cost | not measured: no model is called |',
    '| Human review time | not measured: the person is scripted |',
    '',
    '| Scenario | Risk | Expected verdict (attempts) | Observed | Median Judge run | Median task |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    ...(faults.length > 0 ? ['', '## Faults', '', ...faults] : []),
  ].join('\n')}\n`;
}
