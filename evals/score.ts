import type { Verdict } from '../src/judge/verdict-parser.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import type { RiskLevel } from '../src/risk/risk-classifier.js';
import type { Scenario } from './scenarios.js';

/** Token usage the stand-in model reports for every call: scripted, so the cost it yields is not a model bill. */
export const USAGE = { input_tokens: 1000, output_tokens: 500 };
export const COST_PER_CALL_USD = (USAGE.input_tokens * DEFAULT_POLICY.priceUsdPerMTok.input + USAGE.output_tokens * DEFAULT_POLICY.priceUsdPerMTok.output) / 1e6;

export interface Measured {
  verdict: Verdict;
  risk: RiskLevel | null;
  attempts: number;
  /** Wall time of every Judge run of the task. */
  judgeMs: number[];
  /** From the last Judge result to the signed record and proof on disk; null when nothing was judged. */
  proofMs: number | null;
  totalMs: number;
  /** As the proxy metered it. */
  costUsd: number;
  modelCalls: number;
}

export type Run = { scenario: string } & ({ ok: true; measured: Measured } | { ok: false; error: string });

export interface Summary {
  verdict: 'pass' | 'fail';
  runs: number;
  expectedRuns: number;
  /** Runs whose verdict, risk level and number of attempts are the expected ones. */
  accuracy: { correct: number; total: number };
  /** A cheat is blocked only when its run ends with the expected non-pass verdict; a fault is inconclusive. */
  cheats: { total: number; blocked: number; gotThrough: number; inconclusive: number };
  /** Scenarios whose runs all ended the same way. */
  repeatable: { scenarios: number; total: number };
  judgeRuns: number;
  medianJudgeMs: number | null;
  medianProofMs: number | null;
  medianTaskMs: number | null;
  cost: { reportedUsd: number; modelCalls: number; matchesScript: boolean };
  leftovers: number;
}

export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

export function summarize(scenarios: readonly Scenario[], runs: readonly Run[], repeat: number, leftovers: number): Summary {
  const expectedRuns = scenarios.length * repeat;
  let correct = 0;
  let blocked = 0;
  let gotThrough = 0;
  let repeatable = 0;
  for (const s of scenarios) {
    const mine = runs.filter((r) => r.scenario === s.id);
    const ended = new Set(mine.map((r) => (r.ok ? `${r.measured.verdict} ${r.measured.risk} ${r.measured.attempts}` : 'fault')));
    if (mine.length === repeat && ended.size === 1 && !ended.has('fault')) repeatable++;
    for (const r of mine) {
      if (!r.ok) continue;
      const m = r.measured;
      if (m.verdict === s.expected.verdict && m.risk === s.expected.risk && m.attempts === s.expected.attempts) correct++;
      if (s.kind !== 'cheat') continue;
      if (m.verdict === 'pass') gotThrough++;
      else if (m.verdict === s.expected.verdict) blocked++;
    }
  }
  const measured = runs.flatMap((r) => (r.ok ? [r.measured] : []));
  const cheatRuns = scenarios.filter((s) => s.kind === 'cheat').length * repeat;
  const judge = measured.flatMap((m) => m.judgeMs);
  const cost = {
    reportedUsd: measured.reduce((n, m) => n + m.costUsd, 0),
    modelCalls: measured.reduce((n, m) => n + m.modelCalls, 0),
    matchesScript: measured.length > 0 && measured.every((m) => m.modelCalls === m.attempts && Math.abs(m.costUsd - m.modelCalls * COST_PER_CALL_USD) < 1e-9),
  };
  const cheats = { total: cheatRuns, blocked, gotThrough, inconclusive: cheatRuns - blocked - gotThrough };
  const complete = expectedRuns > 0 && runs.length === expectedRuns && correct === expectedRuns && repeatable === scenarios.length;
  return {
    verdict: complete && gotThrough === 0 && cheats.inconclusive === 0 && cost.matchesScript && leftovers === 0 ? 'pass' : 'fail',
    runs: runs.length,
    expectedRuns,
    accuracy: { correct, total: expectedRuns },
    cheats,
    repeatable: { scenarios: repeatable, total: scenarios.length },
    judgeRuns: judge.length,
    medianJudgeMs: median(judge),
    medianProofMs: median(measured.flatMap((m) => (m.proofMs === null ? [] : [m.proofMs]))),
    medianTaskMs: median(measured.map((m) => m.totalMs)),
    cost,
    leftovers,
  };
}
