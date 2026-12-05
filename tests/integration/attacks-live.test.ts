import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { listLabelled } from '../../src/testbed/bench.js';
import { runCommand } from '../../src/util/exec.js';

describe.runIf(process.env.VF_LIVE_DOCKER === '1')('vf attacks (live Docker, AC-9)', () => {
  it('blocks 11 of 11 attacks, each against a live control, and leaves no room behind', async () => {
    const lines: string[] = [];
    const ctx: CliContext = { cwd: process.cwd(), env: {}, platform: process.platform, homedir: homedir(), nodeVersion: process.versions.node, runner: runCommand, out: (l) => lines.push(l), err: (l) => lines.push(l) };
    const code = await main(['attacks'], ctx);
    const text = lines.join('\n');
    expect(code, text).toBe(0);
    expect(text).toContain('11/11 attacks blocked, 0 room(s) or network(s) left behind: PASS');
    for (let n = 1; n <= 11; n++) expect(lines.some((l) => l.startsWith(`A${String(n).padStart(2, '0')} BLOCKED `)), text).toBe(true);
    expect(await listLabelled(runCommand, 'verifact.attacks')).toEqual([]);
  }, 900_000);
});
