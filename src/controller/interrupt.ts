import type { CommandRunner } from '../util/exec.js';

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
