import { runCommand } from '../src/util/exec.js';
import type { CommandRunner } from '../src/util/exec.js';

/**
 * Cleanup for live tests (vitest `globalSetup`). Each test removes its own rooms in a `finally`, but a killed run never
 * gets there and a room sleeps forever. So every room names the run that owns it: the end of a run removes what is left
 * of its own, and the start of the next one removes rooms whose run has ended. Rooms of a run that is still going, and
 * rooms without an owner label (a real `vf` run), are never touched.
 */
const OWNER = 'verifact.owner';
const OWNER_RE = /^p[1-9]\d{0,9}$/;

type Runner = (cmd: string, args: string[]) => ReturnType<CommandRunner>;

export const liveLabels = (test: string): Record<string, string> => ({ 'verifact.test': test, [OWNER]: process.env.VF_TEST_OWNER || `p${process.pid}` });

/** A reused process id reads as alive, which keeps the room: the safe direction. */
export function isAlive(owner: string): boolean {
  try {
    process.kill(Number(owner.slice(1)), 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** Remove owned containers, then owned networks, that `select` picks. Returns how many; throws when docker fails. */
export async function sweepRooms(runner: Runner, select: (owner: string) => boolean): Promise<number> {
  const docker = async (...args: string[]) => {
    const r = await runner('docker', args);
    if (r.code !== 0) throw new Error(`docker ${args.join(' ')} failed: ${r.stderr.trim()}`);
    return r.stdout;
  };
  const owned = (stdout: string) =>
    stdout.split('\n').flatMap((line) => {
      const [id, owner] = line.trim().split(' ');
      return id && owner && OWNER_RE.test(owner) && select(owner) ? [id] : [];
    });
  const filter = ['--filter', `label=${OWNER}`, '--format', `{{.ID}} {{.Label \`${OWNER}\`}}`];
  let removed = 0;
  for (const id of owned(await docker('ps', '-a', ...filter))) {
    await docker('rm', '-f', id);
    removed++;
  }
  for (const id of owned(await docker('network', 'ls', ...filter))) {
    await docker('network', 'rm', id);
    removed++;
  }
  return removed;
}

export default async function setupLiveRooms(_project?: unknown, runner: Runner = runCommand): Promise<(() => Promise<void>) | undefined> {
  if (process.env.VF_LIVE_DOCKER !== '1') return undefined;
  const mine = `p${process.pid}`;
  process.env.VF_TEST_OWNER = mine; // test workers inherit it
  await sweepRooms(runner, (owner) => owner !== mine && !isAlive(owner));
  return async () => {
    const left = await sweepRooms(runner, (owner) => owner === mine);
    if (left > 0) process.stderr.write(`live tests left ${left} room(s) or network(s) behind; removed\n`);
  };
}
