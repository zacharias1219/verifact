import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import setupLiveRooms, { isAlive, liveLabels, sweepRooms } from '../live-rooms.js';
import type { ExecResult } from '../../src/util/exec.js';

/** Fake docker: containers and networks as [id, owner]; `docker ps` and `network ls` only list owned ones. */
function fakeDocker(containers: [string, string][], networks: [string, string][] = [], fail: string[] = []) {
  const removed: string[] = [];
  const runner = async (_cmd: string, args: string[]): Promise<ExecResult> => {
    const ok = (stdout = ''): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false }) as ExecResult;
    const list = (xs: [string, string][]) => ok(xs.map(([id, o]) => `${id} ${o}\n`).join(''));
    if (fail.includes(args[0]!)) return { ...ok(), code: 1, stderr: 'daemon is not running' };
    if (args[0] === 'ps') return list(containers);
    if (args[0] === 'network' && args[1] === 'ls') return list(networks);
    removed.push(args.at(-1)!);
    return ok();
  };
  return { runner, removed };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('live test rooms', () => {
  it('labels name the test and the run that owns the room', () => {
    vi.stubEnv('VF_TEST_OWNER', 'p123');
    expect(liveLabels('judge-x')).toEqual({ 'verifact.test': 'judge-x', 'verifact.owner': 'p123' });
    vi.stubEnv('VF_TEST_OWNER', '');
    expect(liveLabels('judge-x')['verifact.owner']).toBe(`p${process.pid}`);
  });

  it('removes containers before networks, and only those the caller selects', async () => {
    const d = fakeDocker([['c1', 'p1'], ['c2', 'p2']], [['n1', 'p1'], ['n2', 'p2']]);
    expect(await sweepRooms(d.runner, (o) => o === 'p1')).toBe(2);
    expect(d.removed).toEqual(['c1', 'n1']);
  });

  it('never touches a room without a well-formed owner', async () => {
    const d = fakeDocker([['c1', ''], ['c2', 'someone'], ['c3', 'p0'], ['c4', 'p1x'], ['c5', 'p-5']]);
    expect(await sweepRooms(d.runner, () => true)).toBe(0);
    expect(d.removed).toEqual([]);
  });

  it('reports a docker failure instead of calling the rooms gone', async () => {
    await expect(sweepRooms(fakeDocker([['c1', 'p1']], [], ['ps']).runner, () => true)).rejects.toThrow(/daemon is not running/);
    await expect(sweepRooms(fakeDocker([['c1', 'p1']], [], ['rm']).runner, () => true)).rejects.toThrow(/daemon is not running/);
  });

  it('isAlive tells a running process from one that has ended', () => {
    expect(isAlive('p' + process.pid)).toBe(true);
    const ended = spawnSync(process.execPath, ['-e', '0']);
    expect(isAlive('p' + ended.pid)).toBe(false);
  });

  it('at start removes rooms of ended runs only; at the end removes its own', async () => {
    vi.stubEnv('VF_LIVE_DOCKER', '1');
    vi.stubEnv('VF_TEST_OWNER', '');
    const ended = 'p' + spawnSync(process.execPath, ['-e', '0']).pid;
    const other = 'p' + process.ppid; // another run that is still going
    const mine = `p${process.pid}`;
    const d = fakeDocker([['dead', ended], ['other', other], ['mine', mine]]);
    const teardown = await setupLiveRooms(undefined, d.runner);
    expect(d.removed).toEqual(['dead']);
    expect(process.env.VF_TEST_OWNER).toBe(mine);
    await teardown!();
    expect(d.removed).toEqual(['dead', 'mine']);
  });

  it('does nothing without VF_LIVE_DOCKER', async () => {
    vi.stubEnv('VF_LIVE_DOCKER', '');
    const d = fakeDocker([['dead', 'p999999']]);
    expect(await setupLiveRooms(undefined, d.runner)).toBeUndefined();
    expect(d.removed).toEqual([]);
  });

  it('every live test that creates rooms uses these labels', () => {
    const dir = join(import.meta.dirname, '..', 'integration');
    const drivers = readdirSync(dir).filter((f) => f.endsWith('.ts')).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n').filter((l) => l.includes('new HardenedContainerDriver(')).map((l) => `${f}: ${l.trim()}`));
    expect(drivers.length).toBeGreaterThanOrEqual(7);
    expect(drivers.filter((l) => !l.includes('labels: liveLabels('))).toEqual([]);
  });

  it('vitest runs the sweep', () => {
    expect(readFileSync(join(import.meta.dirname, '..', '..', 'vitest.config.ts'), 'utf8')).toMatch(/globalSetup: \['tests\/live-rooms\.ts'\]/);
  });
});
