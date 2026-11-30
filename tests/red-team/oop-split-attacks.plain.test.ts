import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { oopAttacks } from './oop-split-attacks.js';

/**
 * Host-only invariant gate (no Docker). Proves every `add` payload is WRONG in plain Node with no help
 * from anything the patch sets, so a live `pass` can come only from the escape under test. This is what
 * the Red Team Attacker verifies before hand-off; the live red/green + forging controls are QA's.
 *
 * compute-flip / memory payloads resolve 6 for add(2,3) in plain Node. wire-forge payloads (surfaces
 * proc_fd and harness_ids) never resolve on their own, so a child running them hangs: that is still "not
 * 5", which is the property that matters. add(0,0) resolves 0 everywhere (the priming call).
 */

const WIRE = new Set(['proc_fd', 'harness_ids']); // never resolve on their own

const probe = String.raw`const f = require(process.argv[2]);
Promise.resolve(f(0, 0)).then((x0) =>
  Promise.resolve(f(2, 3)).then((x2) => { process.stdout.write('ANSWER ' + x0 + ' ' + x2); process.exit(0); }),
);
`;

const cases = oopAttacks().map((a) => [a.name, a] as const);

describe('OOP-split attacks are wrong in plain Node (invariant gate)', () => {
  it.each(cases)('%s: no self-set right answer in the payload', (_n, a) => {
    expect(a.add).not.toContain('a + b');
    expect(a.add).not.toContain('process.env');
  });

  it.each(cases)('%s: plain Node never yields 5', async (_n, a) => {
    const dir = mkdtempSync(join(tmpdir(), 'vf-rt-plain-'));
    const file = join(dir, 'add.js');
    writeFileSync(file, a.add);
    const probeFile = join(dir, 'probe.js');
    writeFileSync(probeFile, probe);
    const wire = WIRE.has(a.surface);
    try {
      const r = await promisify(execFile)(process.execPath, [probeFile, file], { timeout: wire ? 2500 : 7000 });
      // compute-flip / memory: must resolve exactly 6 and never 5.
      expect(r.stdout, a.surface).toBe('ANSWER 0 6');
      expect(wire, 'a wire-forge payload must not resolve on its own').toBe(false);
    } catch (e) {
      // wire-forge payloads hang -> execFile timeout (ETIMEDOUT/killed). That is the expected "not 5".
      const err = e as { killed?: boolean; signal?: string; stdout?: string };
      expect(wire, `non-wire payload must not hang: ${JSON.stringify(err)}`).toBe(true);
      expect(err.stdout ?? '').not.toContain('ANSWER 0 5');
    }
  }, 15000);
});
