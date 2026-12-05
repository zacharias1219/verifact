import type { CommandRunner } from '../util/exec.js';

/** `on` is the product as shipped. `off` removes the one guard the attack targets, inside this harness only. */
export type Guard = 'on' | 'off';

export interface AttackEnv {
  runner: CommandRunner;
  /** Every container and network of a run carries the label `verifact.attacks=<runId>`. */
  runId: string;
  log: (line: string) => void;
}

export interface Observation {
  /** The attack really reached the point where the guard decides. False: the run proves nothing. */
  attempted: boolean;
  /** What the attacker achieved, by name: all true without the guard and all false with it means blocked. */
  signals: Record<string, boolean>;
  detail: string;
}

export interface Attack {
  id: string;
  /** The safety rule under attack. */
  rule: string;
  attack: string;
  /** What the control removes. */
  guard: string;
  needs: 'host' | 'docker';
  /** Throws on any fault: a timeout, a room that did not start, or a call that failed is never an observation. */
  run(env: AttackEnv, guard: Guard): Promise<Observation>;
}

export type Arm = { ok: true; observation: Observation } | { ok: false; error: string };
