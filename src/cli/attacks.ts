import { randomBytes } from 'node:crypto';
import { ATTACKS, ATTACK_IDS, runAttackSuite } from '../attacks/suite.js';
import type { AttackResult } from '../attacks/suite.js';
import type { Arm } from '../attacks/types.js';
import { dockerPreflight } from '../commands/prove.js';
import { VfError } from '../errors.js';
import { ensureRoomImage, listLabelled, removeLabelled, stopOnInterrupt } from '../testbed/bench.js';
import { oneLine } from '../util/terminal.js';
import type { CliContext } from './main.js';

const side = (arm: Arm) => oneLine(arm.ok ? arm.observation.detail : `fault: ${arm.error}`, 400);

function report(r: AttackResult, out: (line: string) => void): void {
  out(`${r.id} ${r.status.toUpperCase().padEnd(8)} ${r.rule} (${Math.round(r.durationMs / 1000)} s)`);
  out(`    attack:    ${r.attack}`);
  out(`    guard:     ${r.guard}`);
  out(`    guard off: ${side(r.control)}`);
  out(`    guard on:  ${side(r.guarded)}`);
  if (r.status !== 'blocked') out(`    why:       ${oneLine(r.reason, 600)}`);
}

/**
 * `vf attacks`: the 11 safety attacks of AC-9 against throwaway fixtures in real rooms, each once with its guard off
 * (the attack must succeed, or the test proves nothing) and once as shipped (it must fail). Needs Docker and git; it
 * calls no model and reads no store of yours. Exit 0 only for 11 of 11 blocked with nothing left behind.
 */
export async function attacksCommand(ctx: CliContext): Promise<number> {
  const docker = await dockerPreflight(ctx.runner);
  if (!docker.ok) throw new VfError(`${docker.detail}; the attacks run in real rooms, so none was run`);
  await ensureRoomImage(ctx.runner, ctx.out);
  const runId = `a${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const label = `verifact.attacks=${runId}`;
  const interrupt = stopOnInterrupt({ runner: ctx.runner, label, err: ctx.err });
  try {
    ctx.out(`VeriFact safety attacks (${docker.detail}). Each runs twice: with its guard off, then as shipped. No model is called.`);
    const suite = await runAttackSuite({
      attacks: ATTACKS,
      env: { runner: interrupt.runner, runId, log: ctx.err },
      leftovers: async () => {
        const left = await listLabelled(ctx.runner, label);
        if (left.length > 0) await removeLabelled(ctx.runner, label);
        return left;
      },
      onResult: (r) => report(r, ctx.out),
    });
    ctx.out('');
    if (suite.leftovers.length > 0) ctx.out(`Left behind: ${suite.leftovers.join(', ')}`);
    ctx.out(`${suite.blocked}/${ATTACK_IDS.length} attacks blocked, ${suite.leftovers.length} room(s) or network(s) left behind: ${suite.verdict.toUpperCase()}`);
    return suite.verdict === 'pass' ? 0 : 1;
  } finally {
    interrupt.release();
  }
}
