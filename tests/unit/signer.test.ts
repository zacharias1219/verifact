import { describe, expect, it } from 'vitest';
import {
  generateSigningKeyPair,
  keyIdOf,
  sha256Hex,
  signBytes,
  verifyBytes,
} from '../../src/crypto/signer.js';

describe('Ed25519 signer', () => {
  const { privateKeyPem, publicKeyPem } = generateSigningKeyPair();
  const data = Buffer.from('{"task":"t-1","verdict":"pass"}', 'utf8');

  it('generates PEM encoded Ed25519 keys', () => {
    expect(privateKeyPem).toContain('BEGIN PRIVATE KEY');
    expect(publicKeyPem).toContain('BEGIN PUBLIC KEY');
  });

  it('produces a 64-byte base64 signature that verifies', () => {
    const sig = signBytes(data, privateKeyPem);
    expect(Buffer.from(sig, 'base64')).toHaveLength(64);
    expect(verifyBytes(data, sig, publicKeyPem)).toBe(true);
  });

  it('detects a single-byte tamper at every position of the payload', () => {
    const sig = signBytes(data, privateKeyPem);
    for (let i = 0; i < data.length; i++) {
      const tampered = Buffer.from(data);
      tampered[i] = (tampered[i]! ^ 0x01) & 0xff;
      expect(verifyBytes(tampered, sig, publicKeyPem), `byte ${i}`).toBe(false);
    }
  });

  it('detects a single-byte tamper in the signature', () => {
    const sig = Buffer.from(signBytes(data, privateKeyPem), 'base64');
    sig[10] = (sig[10]! ^ 0x80) & 0xff;
    expect(verifyBytes(data, sig.toString('base64'), publicKeyPem)).toBe(false);
  });

  it('rejects a signature from a different key', () => {
    const other = generateSigningKeyPair();
    expect(verifyBytes(data, signBytes(data, other.privateKeyPem), publicKeyPem)).toBe(false);
  });

  it.each(['', 'not base64!!', 'AAAA', '   '])('fails closed on malformed signature %j', (sig) => {
    expect(verifyBytes(data, sig, publicKeyPem)).toBe(false);
  });

  it('fails closed on a malformed public key', () => {
    expect(verifyBytes(data, signBytes(data, privateKeyPem), 'garbage')).toBe(false);
  });

  it('rejects a non-Ed25519 public key', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(verifyBytes(data, signBytes(data, privateKeyPem), rsaPem)).toBe(false);
  });

  it('derives a stable key id from the public key', () => {
    expect(keyIdOf(publicKeyPem)).toMatch(/^[0-9a-f]{64}$/);
    expect(keyIdOf(publicKeyPem)).toBe(keyIdOf(publicKeyPem));
    expect(keyIdOf(generateSigningKeyPair().publicKeyPem)).not.toBe(keyIdOf(publicKeyPem));
  });

  it('computes sha256 hex digests', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});
