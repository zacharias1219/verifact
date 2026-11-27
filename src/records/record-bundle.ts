import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VfError } from '../errors.js';
import { canonicalize } from '../crypto/canonical-json.js';
import { keyIdOf, sha256Hex, signBytes, verifyBytes } from '../crypto/signer.js';

export const RECORD_SCHEMA = 'verifact.record/v1';
export const RECORD_FILE = 'record.json';
export const SIGNATURE_FILE = 'record.sig';

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

export function assertTaskId(taskId: string): void {
  if (!SAFE_SEGMENT.test(taskId) || WINDOWS_RESERVED.test(taskId)) {
    throw new VfError(`invalid task id "${taskId}" (allowed: letters, digits, ".", "_", "-"; max 64 chars)`);
  }
}

function isSafeArtifactName(name: string): boolean {
  return SAFE_SEGMENT.test(name) && !WINDOWS_RESERVED.test(name) && name !== RECORD_FILE && name !== SIGNATURE_FILE;
}

export interface WriteRecordInput {
  recordsDir: string;
  taskId: string;
  payload: Record<string, unknown>;
  artifacts: Record<string, string | Buffer>;
  privateKeyPem: string;
  publicKeyPem: string;
}

/** Writes artifacts, canonical record.json (with artifact SHA-256 digests), and detached record.sig. Records are write-once. */
export function writeSignedRecord(input: WriteRecordInput): string {
  assertTaskId(input.taskId);
  for (const name of Object.keys(input.artifacts)) {
    if (!isSafeArtifactName(name)) throw new VfError(`invalid artifact name "${name}"`);
  }
  const dir = join(input.recordsDir, input.taskId);
  if (existsSync(dir)) throw new VfError(`record ${input.taskId} already exists; records are write-once`);
  // Serialize and sign everything before touching disk so a bad payload never leaves a half-written bundle.
  const files = Object.entries(input.artifacts).map(
    ([name, content]) => [name, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')] as const,
  );
  const artifacts: Record<string, { sha256: string }> = {};
  for (const [name, bytes] of files) artifacts[name] = { sha256: sha256Hex(bytes) };
  const record = {
    schema: RECORD_SCHEMA,
    taskId: input.taskId,
    keyId: keyIdOf(input.publicKeyPem),
    payload: input.payload,
    artifacts,
  };
  const bytes = Buffer.from(canonicalize(record), 'utf8');
  const signature = signBytes(bytes, input.privateKeyPem);
  mkdirSync(dir, { mode: 0o700 });
  for (const [name, content] of files) writeFileSync(join(dir, name), content, { flag: 'wx' });
  writeFileSync(join(dir, RECORD_FILE), bytes, { flag: 'wx' });
  writeFileSync(join(dir, SIGNATURE_FILE), `${signature}\n`, { flag: 'wx' });
  return dir;
}

export interface VerifyResult {
  ok: boolean;
  reasons: string[];
}

/** Verifies signature, canonical form, binding (task id, key id), and every artifact digest. Fails closed. */
export function verifyRecordBundle(input: { recordsDir: string; taskId: string; publicKeyPem: string }): VerifyResult {
  const fail = (...reasons: string[]): VerifyResult => ({ ok: false, reasons });
  try {
    assertTaskId(input.taskId);
  } catch (e) {
    return fail((e as Error).message);
  }
  const dir = join(input.recordsDir, input.taskId);
  const recordBytes = readRegular(join(dir, RECORD_FILE));
  const sigBytes = readRegular(join(dir, SIGNATURE_FILE));
  if (!recordBytes) return fail(`missing ${RECORD_FILE} for task ${input.taskId}`);
  if (!sigBytes) return fail(`missing ${SIGNATURE_FILE} for task ${input.taskId}`);
  if (!verifyBytes(recordBytes, sigBytes.toString('utf8'), input.publicKeyPem)) {
    return fail('signature does not verify against the judge public key');
  }

  let record: unknown;
  try {
    record = JSON.parse(recordBytes.toString('utf8'));
  } catch {
    return fail(`${RECORD_FILE} is not valid JSON`);
  }
  try {
    if (!Buffer.from(canonicalize(record), 'utf8').equals(recordBytes)) return fail(`${RECORD_FILE} is not in canonical form`);
  } catch {
    return fail(`${RECORD_FILE} is not in canonical form`);
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) return fail(`${RECORD_FILE} is not an object`);
  const rec = record as Record<string, unknown>;

  const reasons: string[] = [];
  if (rec.schema !== RECORD_SCHEMA) reasons.push(`unknown record schema ${String(rec.schema)}`);
  if (rec.taskId !== input.taskId) reasons.push(`task id mismatch: record says ${String(rec.taskId)}, requested ${input.taskId}`);
  if (rec.keyId !== keyIdOf(input.publicKeyPem)) reasons.push('key id mismatch');
  const artifacts = rec.artifacts;
  if (typeof artifacts !== 'object' || artifacts === null || Array.isArray(artifacts)) {
    reasons.push('record has no artifact digest table');
  } else {
    for (const [name, entry] of Object.entries(artifacts as Record<string, unknown>)) {
      if (!isSafeArtifactName(name)) {
        reasons.push(`unsafe artifact name "${name}"`);
        continue;
      }
      const expected = (entry as { sha256?: unknown } | null)?.sha256;
      if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
        reasons.push(`artifact ${name} has an invalid digest`);
        continue;
      }
      const bytes = readRegular(join(dir, name));
      if (!bytes) reasons.push(`artifact ${name} is missing`);
      else if (sha256Hex(bytes) !== expected) reasons.push(`artifact ${name} SHA-256 digest mismatch`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

/** Reads a regular file; symlinks, directories, and missing files return null. */
function readRegular(file: string): Buffer | null {
  try {
    if (!lstatSync(file).isFile()) return null;
    return readFileSync(file);
  } catch {
    return null;
  }
}
