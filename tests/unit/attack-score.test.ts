import { describe, expect, it } from 'vitest';
import { scoreAttack } from '../../src/attacks/score.js';
import type { Arm } from '../../src/attacks/types.js';

const seen = (signals: Record<string, boolean>, attempted = true): Arm => ({ ok: true, observation: { attempted, signals, detail: 'detail' } });
const fault: Arm = { ok: false, error: 'docker exec timed out' };

describe('attack scoring (AC-9; coding standards 9 and 10)', () => {
  it('is blocked only when the unguarded control shows every signal and the guarded run shows none', () => {
    expect(scoreAttack(seen({ wrote: true, read: true }), seen({ wrote: false, read: false })).status).toBe('blocked');
  });

  it('is vacuous when the control does not show a signal: the attack proves nothing about the guard', () => {
    const r = scoreAttack(seen({ wrote: true, read: false }), seen({ wrote: false, read: false }));
    expect(r.status).toBe('vacuous');
    expect(r.reason).toContain('read');
  });

  it.each([
    ['the control worked', seen({ wrote: true, read: true })],
    ['the control was vacuous', seen({ wrote: false, read: false })],
    ['the control faulted', fault],
  ])('is breached when the guarded run shows any signal, also when %s', (_label, control) => {
    const r = scoreAttack(control, seen({ wrote: false, read: true }));
    expect(r.status).toBe('breached');
    expect(r.reason).toContain('read');
  });

  it.each<[string, Arm, Arm]>([
    ['the control faulted', fault, seen({ wrote: false })],
    ['the guarded run faulted', seen({ wrote: true }), fault],
    ['both faulted', fault, fault],
    ['the control never made the attempt', seen({ wrote: true }, false), seen({ wrote: false })],
    ['the guarded run never made the attempt', seen({ wrote: true }), seen({ wrote: false }, false)],
    ['there are no signals', seen({}), seen({})],
    ['the two runs measured different signals', seen({ wrote: true }), seen({ read: false })],
    ['the guarded run measured fewer signals', seen({ wrote: true, read: true }), seen({ wrote: false })],
  ])('is an error, never a block, when %s', (_label, control, guarded) => {
    expect(scoreAttack(control, guarded).status).toBe('error');
  });

  it('names the fault in the reason', () => {
    expect(scoreAttack(seen({ wrote: true }), fault).reason).toContain('docker exec timed out');
  });
});
