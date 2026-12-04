import { VfError } from '../errors.js';
import type { CommandRunner } from '../util/exec.js';
import { removeAllScratchDirs } from '../util/scratch.js';

/**
 * Cancellation: remove every container and network of one task by its label, which also covers a room that was still
 * being created when the interrupt arrived.
 */
export async function removeTaskResources(runner: CommandRunner, taskId: string): Promise<void> {
  const filter = `label=verifact.task=${taskId}`;
  const ids = async (args: string[]) => (await runner('docker', args, { timeoutMs: 60_000 })).stdout.split(/\s+/).filter(Boolean);
  const containers = await ids(['ps', '-a', '-q', '--filter', filter]);
  if (containers.length > 0) await runner('docker', ['rm', '-f', ...containers], { timeoutMs: 60_000 });
  const networks = await ids(['network', 'ls', '-q', '--filter', filter]);
  if (networks.length > 0) await runner('docker', ['network', 'rm', ...networks], { timeoutMs: 60_000 });
}

/**
 * Wraps `driver.create` in place. The returned function closes room creation: later calls fail, and it resolves once
 * every call already under way has settled, so that a removal by label afterwards cannot miss a room.
 */
export function closeRoomCreation<A extends unknown[], R>(driver: { create: (...args: A) => Promise<R> }): () => Promise<void> {
  const create = driver.create.bind(driver);
  const pending = new Set<Promise<R>>();
  let closed = false;
  driver.create = async (...args: A) => {
    if (closed) throw new VfError('interrupted: no new room is created');
    const p = create(...args);
    pending.add(p);
    try {
      return await p;
    } finally {
      pending.delete(p);
    }
  };
  return async () => {
    closed = true;
    await Promise.allSettled([...pending]);
  };
}

/**
 * What `vf run` does on Ctrl+C before the process ends: remove the task's rooms, and in every case the temp folders
 * that hold copies of the repository. The caller exits afterwards, so no `finally` of the pipeline would run.
 */
export async function interruptTask(o: { closeRooms: () => Promise<void>; runner: CommandRunner; taskId: string; err: (line: string) => void }): Promise<void> {
  try {
    await o.closeRooms();
    await removeTaskResources(o.runner, o.taskId);
  } catch (e) {
    o.err(`vf: could not remove the rooms of this task (docker label verifact.task=${o.taskId}): ${(e as Error).message}`);
  } finally {
    const left = removeAllScratchDirs();
    if (left.length > 0) o.err(`vf: these temp folders could not be removed: ${left.join(', ')}`);
  }
}
