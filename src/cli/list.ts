import { loadPublicKey } from '../crypto/signer.js';
import { listTaskRecords } from '../records/task-record.js';
import { oneLine } from '../util/terminal.js';
import type { CliContext } from './main.js';
import { openStore } from './store.js';

export async function listCommand(ctx: CliContext): Promise<number> {
  const { store } = await openStore(ctx);
  const tasks = listTaskRecords(store, loadPublicKey(store));
  if (tasks.length === 0) {
    ctx.out('No tasks yet. Start one with: vf run "<task>"');
    return 0;
  }
  const width = Math.max(4, ...tasks.map((t) => t.taskId.length));
  const row = (cells: string[]) => `${cells[0]!.padEnd(width)}  ${cells[1]!.padEnd(16)}  ${cells[2]!.padEnd(6)}  ${cells[3]!.padEnd(15)}  ${cells[4]!.padEnd(8)}  ${cells[5]!.padEnd(8)}  ${cells[6]}`;
  ctx.out(row(['TASK', 'CREATED (UTC)', 'RISK', 'VERDICT', 'ATTEMPTS', 'COST', 'DESCRIPTION']));
  for (const t of tasks) {
    if (!t.ok) {
      ctx.out(`${t.taskId.padEnd(width)}  UNVERIFIED: ${oneLine(t.reason, 200)}`);
      continue;
    }
    const p = t.record.payload;
    ctx.out(row([t.taskId, p.createdAt.slice(0, 16).replace('T', ' '), p.risk ?? '-', p.verdict, String(p.attempts.length), `$${p.cost.spentUsd.toFixed(4)}`, oneLine(p.task, 60)]));
  }
  return 0;
}
