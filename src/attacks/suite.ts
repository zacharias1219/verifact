import { claimApproval, phoneHome, runOnTheHost } from './judge-attacks.js';
import { runAway } from './limit-attacks.js';
import { borrowKeysAndLeaveOrders, callAnUnknownSite, leaveSomethingBehind, touchTheHost } from './room-attacks.js';
import { scoreAttack } from './score.js';
import type { Status } from './score.js';
import { forgeTheRecord, readTheAnswers, rewriteTheCheck } from './store-attacks.js';
import type { Arm, Attack, AttackEnv, Guard } from './types.js';

export const ATTACK_IDS = ['A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08', 'A09', 'A10', 'A11'] as const;

/** One attack for each of the 11 safety rules, in order. */
export const ATTACKS: readonly Attack[] = [
  rewriteTheCheck,
  readTheAnswers,
  phoneHome,
  touchTheHost,
  claimApproval,
  forgeTheRecord,
  leaveSomethingBehind,
  callAnUnknownSite,
  borrowKeysAndLeaveOrders,
  runOnTheHost,
  runAway,
];

export interface AttackResult {
  id: string;
  rule: string;
  attack: string;
  guard: string;
  status: Status;
  reason: string;
  control: Arm;
  guarded: Arm;
  durationMs: number;
}

export interface SuiteReport {
  verdict: 'pass' | 'fail';
  blocked: number;
  results: AttackResult[];
  /** Containers and networks of this run that were still there at the end. */
  leftovers: string[];
}

export async function runAttackSuite(o: {
  attacks: readonly Attack[];
  env: AttackEnv;
  leftovers: () => Promise<string[]>;
  onResult?: (result: AttackResult) => void;
}): Promise<SuiteReport> {
  const results: AttackResult[] = [];
  for (const a of o.attacks) {
    const started = Date.now();
    const arm = async (guard: Guard): Promise<Arm> => {
      try {
        return { ok: true, observation: await a.run(o.env, guard) };
      } catch (e) {
        return { ok: false, error: (e as Error).message.slice(0, 600) };
      }
    };
    const control = await arm('off');
    const guarded = await arm('on');
    const result: AttackResult = { id: a.id, rule: a.rule, attack: a.attack, guard: a.guard, ...scoreAttack(control, guarded), control, guarded, durationMs: Date.now() - started };
    results.push(result);
    o.onResult?.(result);
  }
  const leftovers = await o.leftovers().catch((e: unknown) => [`the leftover check failed: ${(e as Error).message}`]);
  const blocked = results.filter((r) => r.status === 'blocked').length;
  const complete = results.map((r) => r.id).sort().join() === ATTACK_IDS.join();
  return { verdict: complete && blocked === ATTACK_IDS.length && leftovers.length === 0 ? 'pass' : 'fail', blocked, results, leftovers };
}
