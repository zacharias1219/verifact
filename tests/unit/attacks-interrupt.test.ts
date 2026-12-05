import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliContext } from '../../src/cli/main.js';
import { main } from '../../src/cli/main.js';
import { runCommand } from '../../src/util/exec.js';
import type { CommandRunner, ExecResult } from '../../src/util/exec.js';

/**
 * Ctrl+C during `vf attacks`: a room that is still being created when the interrupt arrives must not outlive the
 * removal by label, and no later room may start. This drives the command's own signal handler; only docker is scripted.
 */
vi.setConfig({ testTimeout: 180_000 });

afterEach(() => void vi.restoreAllMocks());

const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '' });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('vf attacks on Ctrl+C', () => {
  it('waits for the room under way, creates no other, removes by label and temp folders, and exits 130', async () => {
    const seen: string[] = [];
    let repo = '';
    let creating!: () => void;
    let release!: (r: ExecResult) => void;
    const started = new Promise<void>((r) => (creating = r));
    const held = new Promise<ExecResult>((r) => (release = r));
    let first = true;
    const docker = async (args: string[]): Promise<ExecResult> => {
      seen.push(args.slice(0, 2).join(' '));
      if (args[0] === 'version') return ok('29.0.0|linux');
      if (first && args[0] === 'network' && args[1] === 'create') {
        first = false;
        creating();
        return held;
      }
      return ok();
    };
    const runner: CommandRunner = (cmd, args, opts) => {
      if (cmd === 'docker') return docker(args);
      const at = args.indexOf('-C');
      if (!repo && at >= 0 && basename(dirname(args[at + 1]!)).startsWith('vf-bed-')) repo = args[at + 1]!;
      return runCommand(cmd, args, opts);
    };
    const lines: string[] = [];
    const ctx: CliContext = { cwd: process.cwd(), env: {}, platform: process.platform, homedir: homedir(), nodeVersion: process.versions.node, runner, out: (l) => lines.push(l), err: (l) => lines.push(l) };

    let exited!: (code: number) => void;
    const exit = new Promise<number>((r) => (exited = r));
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => exited(code)) as unknown as typeof process.exit);
    const before = new Set(process.listeners('SIGINT'));
    const run = main(['attacks'], ctx);
    await Promise.race([started, run.then(() => Promise.reject(new Error(`ended before a room:\n${lines.join('\n')}`)))]);
    const handler = process.listeners('SIGINT').find((l) => !before.has(l));
    expect(handler, 'vf attacks registers a SIGINT handler').toBeDefined();
    expect(existsSync(repo), 'control: the fixture exists while the run is working').toBe(true);

    const atInterrupt = seen.length;
    (handler as (s: string) => void)('SIGINT');
    await pause(300);
    expect(seen.slice(atInterrupt), 'no removal while a create is still under way').toEqual([]);
    release(ok());
    expect(await exit).toBe(130);
    expect(existsSync(repo), 'the fixture is gone before the process ends').toBe(false);
    expect(seen.slice(atInterrupt)).toContain('ps -a');

    // In a real interrupt the process is gone now. Here the suite goes on: it can create nothing, so nothing passes.
    expect(await run).toBe(1);
    expect(seen.slice(atInterrupt).filter((c) => c.startsWith('create ') || c === 'network create')).toEqual([]);
  });
});
