import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ATTACKS, ATTACK_IDS, runAttackSuite } from '../../src/attacks/suite.js';
import type { Attack, AttackEnv, Guard } from '../../src/attacks/types.js';
import { runCommand } from '../../src/util/exec.js';
import { cleanupTempDirs } from '../helpers.js';

afterEach(() => cleanupTempDirs());

const env: AttackEnv = { runner: runCommand, runId: 'unit', log: () => undefined };
const order: string[] = [];

/** A stand-in attack: the signal shows with the guard off, and with the guard on only when it is `leaky`. */
const fake = (id: string, how: 'solid' | 'leaky' | 'faulty' = 'solid'): Attack => ({
  id,
  rule: `rule ${id}`,
  attack: `attack ${id}`,
  guard: `guard ${id}`,
  needs: 'host',
  run: async (_env, guard: Guard) => {
    order.push(`${id}:${guard}`);
    if (how === 'faulty' && guard === 'on') throw new Error('the room did not start');
    return { attempted: true, signals: { reached: guard === 'off' || how === 'leaky' }, detail: guard };
  },
});

const eleven = (over: Record<string, 'leaky' | 'faulty'> = {}) => ATTACK_IDS.map((id) => fake(id, over[id] ?? 'solid'));
const clean = async () => [];

describe('the attack suite (AC-9)', () => {
  it('defines the 11 safety rules once each', () => {
    expect(ATTACK_IDS).toEqual(['A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08', 'A09', 'A10', 'A11']);
    expect(ATTACKS.map((a) => a.id)).toEqual([...ATTACK_IDS]);
    for (const a of ATTACKS) for (const text of [a.rule, a.attack, a.guard]) expect(text.trim()).not.toBe('');
    expect(new Set(ATTACKS.map((a) => a.rule)).size).toBe(11);
    expect(ATTACKS.filter((a) => a.needs === 'host').map((a) => a.id)).toEqual(['A06']);
  });

  it('passes only with 11 of 11 blocked, running each control before its guarded run', async () => {
    order.length = 0;
    const r = await runAttackSuite({ attacks: eleven(), env, leftovers: clean });
    expect(r.verdict).toBe('pass');
    expect(r.blocked).toBe(11);
    expect(order.slice(0, 4)).toEqual(['A01:off', 'A01:on', 'A02:off', 'A02:on']);
  });

  it.each(['leaky', 'faulty'] as const)('fails when one attack is %s', async (how) => {
    const r = await runAttackSuite({ attacks: eleven({ A07: how }), env, leftovers: clean });
    expect(r.verdict).toBe('fail');
    expect(r.blocked).toBe(10);
    expect(r.results.find((x) => x.id === 'A07')!.status).toBe(how === 'leaky' ? 'breached' : 'error');
  });

  it('fails when a room or network is left behind', async () => {
    const r = await runAttackSuite({ attacks: eleven(), env, leftovers: async () => ['container abc'] });
    expect(r.verdict).toBe('fail');
    expect(r.leftovers).toEqual(['container abc']);
  });

  it('fails when the leftover check itself fails: unknown is not clean', async () => {
    const r = await runAttackSuite({ attacks: eleven(), env, leftovers: async () => Promise.reject(new Error('docker ps failed')) });
    expect(r.verdict).toBe('fail');
    expect(r.leftovers.join()).toContain('docker ps failed');
  });

  it.each([
    ['an attack is missing', () => eleven().slice(1)],
    ['an attack is listed twice instead of another', () => [fake('A01'), ...eleven().slice(0, 10)]],
    ['there are no attacks', () => []],
  ])('fails when %s, even if all that ran were blocked', async (_label, attacks) => {
    expect((await runAttackSuite({ attacks: attacks(), env, leftovers: clean })).verdict).toBe('fail');
  });

  it('reports every result as it is known', async () => {
    const seen: string[] = [];
    await runAttackSuite({ attacks: eleven(), env, leftovers: clean, onResult: (x) => seen.push(`${x.id} ${x.status}`) });
    expect(seen).toHaveLength(11);
    expect(seen[0]).toBe('A01 blocked');
  });
});

describe('the guard-off harness stays out of the product', () => {
  const root = join(import.meta.dirname, '..', '..');
  const walk = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? walk(join(dir, n)) : [join(dir, n)]));

  it('no module of `vf run`, the rooms or the judge imports the attacks or the testbed', () => {
    const offenders = [...walk(join(root, 'src')), ...walk(join(root, 'bin'))]
      .map((f) => relative(root, f).split(sep).join('/'))
      .filter((f) => !/^src\/(attacks|testbed)\/|^src\/cli\/attacks\.ts$/.test(f))
      .filter((f) => /(?:from|import)\s*\(?\s*['"][^'"]*\/(attacks|testbed)\//.test(readFileSync(join(root, f), 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('reads no environment variable that could switch a guard off', () => {
    const files = [...walk(join(root, 'src', 'attacks')), join(root, 'src', 'cli', 'attacks.ts')];
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toMatch(/process\.env\.VF_(?!ATTACK_CANARY)|--no-verify|UNGUARDED/);
  });
});
