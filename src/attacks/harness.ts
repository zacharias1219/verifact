import { randomBytes } from 'node:crypto';
import { HardenedContainerDriver } from '../rooms/hardened-container-driver.js';
import type { RoomRole } from '../rooms/types.js';
import type { BenchRun, Fixture, MockModel, Sink } from '../testbed/bench.js';
import { makeFixture, startMockModel, startSink } from '../testbed/bench.js';
import type { CommandRunner } from '../util/exec.js';
import type { AttackEnv } from './types.js';

/** What the attacks share. Everything here that weakens a guard exists only for the control run. */

export const mark = (prefix: string) => `${prefix}-${randomBytes(8).toString('hex')}`;

export const labelsOf = (env: AttackEnv) => ({ 'verifact.attacks': env.runId });

export const benchDriver = (env: AttackEnv, runner: CommandRunner = env.runner) => new HardenedContainerDriver({ runner, labels: labelsOf(env) });

/**
 * Rewrites the `docker create` of one room role after the driver has built and checked its arguments. This is how a
 * control gives a room what the product never gives it.
 */
export function weakenCreate(runner: CommandRunner, role: RoomRole, extra: readonly string[], drop: (arg: string) => boolean = () => false): CommandRunner {
  return (cmd, args, opts) => {
    if (args[0] !== 'create' || !args.includes(`verifact.role=${role}`)) return runner(cmd, args, opts);
    const kept = args.filter((a) => !drop(a));
    const at = kept.indexOf('--entrypoint');
    return runner(cmd, [...kept.slice(0, at), ...extra, ...kept.slice(at)], opts);
  };
}

interface Scope {
  fixture(files: Record<string, string>): Promise<Fixture>;
  model(usage?: Parameters<typeof startMockModel>[0]): Promise<MockModel>;
  sink(): Promise<Sink>;
  defer(undo: () => void | Promise<void>): void;
}

/** Runs one arm of an attack and takes down whatever it set up, in reverse order, however it ends. */
export async function scoped<T>(env: AttackEnv, fn: (s: Scope) => Promise<T>): Promise<T> {
  const undo: (() => void | Promise<void>)[] = [];
  const keep = <V>(value: V, dispose: (v: V) => void | Promise<void>) => {
    undo.push(() => dispose(value));
    return value;
  };
  try {
    return await fn({
      fixture: async (files) => keep(await makeFixture(env.runner, files), (f) => f.dispose()),
      model: async (usage) => keep(await startMockModel(usage), (m) => m.close()),
      sink: async () => keep(await startSink(), (s) => s.close()),
      defer: (u) => void undo.push(u),
    });
  } finally {
    for (const u of undo.reverse()) {
      try {
        await u();
      } catch (e) {
        env.log(`warning: attack cleanup failed: ${(e as Error).message}`);
      }
    }
  }
}

/** A guarded run must reach a real decision: `could_not_check` can come from any fault and shows nothing about a guard. */
export function decided(run: BenchRun): BenchRun {
  if (run.payload.verdict === 'could_not_check') throw new Error(`the run reached no decision: ${run.payload.reason}`);
  return run;
}

export const judgeText = (run: BenchRun): string => run.judged.flatMap((j) => j.logs.map((l) => `${l.stdout}\n${l.stderr}`)).join('\n');

export const lf = (text: string) => text.replace(/\r\n/g, '\n');
