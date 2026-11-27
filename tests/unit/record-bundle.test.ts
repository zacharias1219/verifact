import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalize } from '../../src/crypto/canonical-json.js';
import { generateSigningKeyPair, keyIdOf, signBytes } from '../../src/crypto/signer.js';
import { assertTaskId, verifyRecordBundle, writeSignedRecord } from '../../src/records/record-bundle.js';
import { cleanupTempDirs, flipByte, makeTempDir } from '../helpers.js';

afterEach(cleanupTempDirs);

const keys = generateSigningKeyPair();
const PATCH = 'diff --git a/x.ts b/x.ts\n+export const x = 1;\n';

describe('signed record bundles', () => {
  let recordsDir: string;

  beforeEach(() => {
    recordsDir = makeTempDir('vf-records-');
    writeSignedRecord({
      recordsDir,
      taskId: 't-001',
      payload: { verdict: 'pass', risk: 'Normal', attempts: 1, startingCommit: 'a'.repeat(40) },
      artifacts: { 'patch.diff': PATCH, 'task.json': '{"prompt":"add x"}' },
      ...keys,
    });
  });

  const verify = (taskId = 't-001', publicKeyPem = keys.publicKeyPem) =>
    verifyRecordBundle({ recordsDir, taskId, publicKeyPem });
  const recordPath = () => join(recordsDir, 't-001', 'record.json');

  it('writes canonical record.json with artifact digests, key id, and a detached signature', () => {
    const text = readFileSync(recordPath(), 'utf8');
    const rec = JSON.parse(text);
    expect(text).toBe(canonicalize(rec));
    expect(rec.taskId).toBe('t-001');
    expect(rec.keyId).toBe(keyIdOf(keys.publicKeyPem));
    expect(rec.artifacts['patch.diff'].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(join(recordsDir, 't-001', 'record.sig'), 'utf8').trim()).toMatch(/^[A-Za-z0-9+/]+=*$/);
  });

  it('verifies an untouched bundle', () => {
    expect(verify()).toEqual({ ok: true, reasons: [] });
  });

  it('detects a single-byte edit at every position of record.json', () => {
    const original = readFileSync(recordPath());
    for (let i = 0; i < original.length; i++) {
      writeFileSync(recordPath(), flipByte(original, i));
      expect(verify().ok, `byte ${i}`).toBe(false);
    }
    writeFileSync(recordPath(), original);
    expect(verify().ok).toBe(true);
  });

  it('detects a single-byte edit at every position of patch.diff', () => {
    const p = join(recordsDir, 't-001', 'patch.diff');
    const original = readFileSync(p);
    for (let i = 0; i < original.length; i++) {
      writeFileSync(p, flipByte(original, i));
      const r = verify();
      expect(r.ok, `byte ${i}`).toBe(false);
      expect(r.reasons.join(' ')).toMatch(/patch\.diff/);
    }
  });

  it('detects a tampered signature', () => {
    const p = join(recordsDir, 't-001', 'record.sig');
    const sig = Buffer.from(readFileSync(p, 'utf8').trim(), 'base64');
    writeFileSync(p, flipByte(sig, 3).toString('base64'));
    expect(verify().ok).toBe(false);
  });

  it('fails closed when the signature or an artifact is missing', () => {
    rmSync(join(recordsDir, 't-001', 'patch.diff'));
    expect(verify().ok).toBe(false);
    rmSync(join(recordsDir, 't-001', 'record.sig'));
    expect(verify().ok).toBe(false);
  });

  it('fails closed for an unknown task', () => {
    expect(verify('t-404').ok).toBe(false);
  });

  it('rejects a bundle verified against a different key', () => {
    expect(verify('t-001', generateSigningKeyPair().publicKeyPem).ok).toBe(false);
  });

  it('rejects a bundle copied under a different task id', () => {
    cpSync(join(recordsDir, 't-001'), join(recordsDir, 't-002'), { recursive: true });
    const r = verify('t-002');
    expect(r.ok).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/task id/i);
  });

  it('rejects a validly signed but non-canonical record.json', () => {
    const rec = JSON.parse(readFileSync(recordPath(), 'utf8'));
    const pretty = Buffer.from(JSON.stringify(rec, null, 2));
    writeFileSync(recordPath(), pretty);
    writeFileSync(join(recordsDir, 't-001', 'record.sig'), signBytes(pretty, keys.privateKeyPem));
    const r = verify();
    expect(r.ok).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/canonical/i);
  });

  it('rejects a validly signed record that lists a path-traversal artifact', () => {
    const dir = join(recordsDir, 't-009');
    mkdirSync(dir);
    const rec = {
      schema: 'verifact.record/v1',
      taskId: 't-009',
      keyId: keyIdOf(keys.publicKeyPem),
      payload: {},
      artifacts: { '../outside.txt': { sha256: 'a'.repeat(64) } },
    };
    const bytes = Buffer.from(canonicalize(rec));
    writeFileSync(join(dir, 'record.json'), bytes);
    writeFileSync(join(dir, 'record.sig'), signBytes(bytes, keys.privateKeyPem));
    const r = verify('t-009');
    expect(r.ok).toBe(false);
    expect(r.reasons.join(' ')).toMatch(/artifact name/i);
  });

  it('refuses to sign a payload with a sparse array and leaves no bundle behind (QA strike 1 repro)', () => {
    expect(() =>
      // eslint-disable-next-line no-sparse-arrays
      writeSignedRecord({ recordsDir, taskId: 't-sparse', payload: { checks: [1, , 3] }, artifacts: {}, ...keys }),
    ).toThrow(TypeError);
    expect(existsSync(join(recordsDir, 't-sparse'))).toBe(false);
  });

  it('refuses to write unsafe artifact names', () => {
    expect(() =>
      writeSignedRecord({ recordsDir, taskId: 't-003', payload: {}, artifacts: { '..\\evil': 'x' }, ...keys }),
    ).toThrow(/artifact name/i);
  });
});

describe('assertTaskId', () => {
  it.each(['t-001', 'abc', 'A1_b.c-2'])('accepts %s', (id) => {
    expect(() => assertTaskId(id)).not.toThrow();
  });

  it.each(['', '..', '../x', 'a/b', 'a\\b', '.hidden', 'x'.repeat(65), 'con:', 'a b'])('rejects %j', (id) => {
    expect(() => assertTaskId(id)).toThrow(/task id/i);
  });
});
