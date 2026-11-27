import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { VfError } from '../errors.js';
import type { HostStorePaths } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { readSealedKey, resolveKeyMode, writeSealedKey } from './key-seal.js';
import type { KeyMode, SealOptions } from './key-seal.js';

export interface SigningKeyPair {
  privateKeyPem: string;
  publicKeyPem: string;
}

export const PUBLIC_KEY_FILE = 'judge-ed25519.pub.pem';
export const SEALED_KEY_FILE = 'judge-ed25519.sealed';

export function generateSigningKeyPair(): SigningKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
}

export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Detached Ed25519 signature, base64. */
export function signBytes(data: Buffer, privateKeyPem: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') throw new VfError('signing key is not Ed25519');
  return sign(null, data, key).toString('base64');
}

/** Never throws: any malformed key or signature is a failed verification. */
export function verifyBytes(data: Buffer, signatureB64: string, publicKeyPem: string): boolean {
  try {
    const sigText = signatureB64.trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(sigText)) return false;
    const sig = Buffer.from(sigText, 'base64');
    if (sig.length !== 64 || sig.toString('base64') !== sigText) return false;
    const key = createPublicKey(publicKeyPem);
    if (key.asymmetricKeyType !== 'ed25519') return false;
    return verify(null, data, key, sig);
  } catch {
    return false;
  }
}

/** SHA-256 of the DER SubjectPublicKeyInfo. */
export function keyIdOf(publicKeyPem: string): string {
  return sha256Hex(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }));
}

interface KeyContext {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  runner: CommandRunner;
}

function sealOptions(store: HostStorePaths, ctx: KeyContext): SealOptions {
  return { mode: resolveKeyMode(ctx.platform, ctx.env), account: store.repoId, platform: ctx.platform, runner: ctx.runner };
}

/**
 * Creates the judge keypair once. Never rotates an existing key; a half-present
 * or mismatched pair fails closed instead of being silently replaced.
 */
export async function ensureSigningKeys(
  store: HostStorePaths,
  ctx: KeyContext,
): Promise<{ created: boolean; mode: KeyMode; keyId: string }> {
  const opts = sealOptions(store, ctx);
  const pubFile = join(store.dirs.keys, PUBLIC_KEY_FILE);
  const sealedFile = join(store.dirs.keys, SEALED_KEY_FILE);
  const hasPub = existsSync(pubFile);
  const hasSealed = existsSync(sealedFile);
  if (hasPub || hasSealed) {
    if (!(hasPub && hasSealed)) {
      throw new VfError(`judge key pair is incomplete in ${store.dirs.keys}; refusing to regenerate over it`);
    }
    const keys = await loadSigningKey(store, ctx);
    return { created: false, mode: opts.mode, keyId: keyIdOf(keys.publicKeyPem) };
  }
  const pair = generateSigningKeyPair();
  await writeSealedKey(sealedFile, pair.privateKeyPem, opts);
  // Self-test the seal before publishing the public key.
  if ((await readSealedKey(sealedFile, opts)) !== pair.privateKeyPem) {
    throw new VfError('sealed private key failed its round-trip self-test');
  }
  writeFileSync(pubFile, pair.publicKeyPem, { mode: 0o644 });
  return { created: true, mode: opts.mode, keyId: keyIdOf(pair.publicKeyPem) };
}

export function loadPublicKey(store: HostStorePaths): string {
  const pubFile = join(store.dirs.keys, PUBLIC_KEY_FILE);
  if (!existsSync(pubFile)) throw new VfError('no judge public key found; run `vf init` in this repository first');
  return readFileSync(pubFile, 'utf8');
}

/** Unseals the private key and checks it matches the stored public key. */
export async function loadSigningKey(store: HostStorePaths, ctx: KeyContext): Promise<SigningKeyPair> {
  const publicKeyPem = loadPublicKey(store);
  const privateKeyPem = await readSealedKey(join(store.dirs.keys, SEALED_KEY_FILE), sealOptions(store, ctx));
  let derived: string;
  try {
    derived = createPublicKey(createPrivateKey(privateKeyPem)).export({ type: 'spki', format: 'pem' }).toString();
  } catch {
    throw new VfError('unsealed private key is not a valid key');
  }
  if (keyIdOf(derived) !== keyIdOf(publicKeyPem)) {
    throw new VfError('sealed private key does not match the stored public key');
  }
  return { privateKeyPem, publicKeyPem };
}
