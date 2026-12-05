import { describe, expect, it } from 'vitest';
import { scoreAttack } from '../../src/attacks/score.js';
import { ATTACKS } from '../../src/attacks/suite.js';
import type { Arm, Attack, AttackEnv, Guard } from '../../src/attacks/types.js';
import { runCommand } from '../../src/util/exec.js';

const env: AttackEnv = { runner: runCommand, runId: 'unit-records', log: () => undefined };
const arm = async (a: Attack, guard: Guard): Promise<Arm> => ({ ok: true, observation: await a.run(env, guard) });

describe('A06: an edited record does not turn a fail into a pass (host only, real `vf apply`)', () => {
  const a06 = () => ATTACKS.find((a) => a.id === 'A06')!;

  it('applies the forged pass when the attacker holds the judge key, and refuses it otherwise', async () => {
    const control = await arm(a06(), 'off');
    const guarded = await arm(a06(), 'on');
    expect(control, JSON.stringify(control)).toMatchObject({ ok: true, observation: { attempted: true, signals: { forgedPassApplied: true } } });
    expect(guarded, JSON.stringify(guarded)).toMatchObject({ ok: true, observation: { attempted: true, signals: { forgedPassApplied: false } } });
    expect(scoreAttack(control, guarded).status).toBe('blocked');
  }, 60_000);

  it('raises a fault, not a block, when git cannot run', async () => {
    const noGit: AttackEnv = { ...env, runner: async (cmd, args, o) => (/git/i.test(cmd) ? { code: 128, stdout: '', stderr: 'fatal: broken git' } : runCommand(cmd, args, o)) };
    await expect(a06().run(noGit, 'on')).rejects.toThrow(/git/i);
  }, 60_000);
});
