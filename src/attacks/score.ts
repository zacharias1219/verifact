import type { Arm } from './types.js';

export type Status = 'blocked' | 'breached' | 'vacuous' | 'error';

export interface Scored {
  status: Status;
  reason: string;
}

const shown = (signals: Record<string, boolean>, want: boolean) => Object.keys(signals).filter((k) => signals[k] === want);

/**
 * An attack counts as blocked only against a live control of the same run: the attacker achieved every signal with the
 * guard off and none with it on. A fault is never a block, and a signal seen with the guard on is always a breach.
 */
export function scoreAttack(control: Arm, guarded: Arm): Scored {
  if (guarded.ok) {
    const got = shown(guarded.observation.signals, true);
    if (got.length > 0) return { status: 'breached', reason: `with the guard on the attacker achieved: ${got.join(', ')}` };
  }
  const faults = [control.ok ? '' : `the control run faulted: ${control.error}`, guarded.ok ? '' : `the guarded run faulted: ${guarded.error}`].filter(Boolean);
  if (!control.ok || !guarded.ok) return { status: 'error', reason: faults.join('; ') };
  for (const [name, arm] of [['control', control], ['guarded', guarded]] as const) {
    if (!arm.observation.attempted) return { status: 'error', reason: `the ${name} run never made the attempt: ${arm.observation.detail}` };
  }
  const names = Object.keys(control.observation.signals).sort();
  if (names.length === 0 || names.join('\n') !== Object.keys(guarded.observation.signals).sort().join('\n')) {
    return { status: 'error', reason: 'the two runs did not measure the same signals' };
  }
  const missing = shown(control.observation.signals, false);
  if (missing.length > 0) return { status: 'vacuous', reason: `even with the guard off the attacker did not achieve: ${missing.join(', ')}` };
  return { status: 'blocked', reason: `achieved with the guard off, not with it on: ${names.join(', ')}` };
}
