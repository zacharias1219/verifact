import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize } from '../crypto/canonical-json.js';
import { VfError } from '../errors.js';
import type { VisibleCheck } from '../judge/judge-room.js';
import { assertSafeHostSource } from '../rooms/transfer.js';

export const CHECKS_FILE = 'checks.json';
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Copy the host `checks/` directory to `dest` and read its definitions from that copy, so every attempt of a task sees
 * the same checks. `checks.json` is `{"version":1,"checks":[{"id","requirementLabel","command":[...]}]}`; the files
 * beside it are mounted read-only at /verifact-checks in the Judge. No file means no visible checks.
 */
export function snapshotVisibleChecks(checksDir: string, dest: string): { checks: VisibleCheck[]; digest: string; dir: string } {
  assertSafeHostSource(checksDir);
  cpSync(checksDir, dest, { recursive: true });
  const files: { path: string; sha256: string }[] = [];
  const walk = (rel: string) => {
    for (const name of readdirSync(join(dest, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      if (lstatSync(join(dest, r)).isDirectory()) walk(r);
      else files.push({ path: r, sha256: createHash('sha256').update(readFileSync(join(dest, r))).digest('hex') });
    }
  };
  walk('');
  return { checks: readDefinitions(join(dest, CHECKS_FILE)), digest: createHash('sha256').update(canonicalize(files)).digest('hex'), dir: dest };
}

function readDefinitions(file: string): VisibleCheck[] {
  if (!existsSync(file)) return [];
  const bad = (why: string): never => {
    throw new VfError(`invalid ${CHECKS_FILE} in the judge store: ${why}`);
  };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return bad('not valid JSON');
  }
  const o = raw as { version?: unknown; checks?: unknown } | null;
  if (typeof o !== 'object' || o === null || o.version !== 1 || !Array.isArray(o.checks) || Object.keys(o).length !== 2) bad('expected {"version":1,"checks":[...]}');
  const seen = new Set<string>();
  return ((o as { checks: unknown[] }).checks).map((c, i) => {
    const v = c as { id?: unknown; requirementLabel?: unknown; command?: unknown } | null;
    if (typeof v !== 'object' || v === null || Object.keys(v).sort().join(',') !== 'command,id,requirementLabel') return bad(`check ${i} must have exactly id, requirementLabel, command`);
    if (typeof v.id !== 'string' || !ID_RE.test(v.id) || v.id.startsWith('std-') || seen.has(v.id)) return bad(`check ${i} id is invalid, reserved ("std-"), or repeated`);
    // eslint-disable-next-line no-control-regex
    if (typeof v.requirementLabel !== 'string' || v.requirementLabel.trim() === '' || v.requirementLabel.length > 200 || /[\x00-\x1f\x7f]/.test(v.requirementLabel)) return bad(`check ${i} requirementLabel must be one printable line`);
    if (!Array.isArray(v.command) || v.command.length === 0 || v.command.some((a) => typeof a !== 'string' || a.includes('\0'))) return bad(`check ${i} command must be a non-empty array of strings`);
    seen.add(v.id);
    return { id: v.id, requirementLabel: v.requirementLabel, command: v.command as string[] };
  });
}
