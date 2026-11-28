import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanTree } from '../../src/scanner/secret-scanner.js';
import { cleanupTempDirs, makeTempDir } from '../helpers.js';

/** PR #3 QA note 1: plain public URLs are not secrets; credentialed or token-carrying URLs still are. */

afterEach(cleanupTempDirs);

const ALNUM = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
const rand = (n: number) => `${Array.from(randomBytes(n), (b) => ALNUM[b % ALNUM.length]).join('')}7Q`;
const scan = (text: string) => {
  const d = makeTempDir();
  writeFileSync(join(d, 'cfg.py'), text);
  return scanTree(d, ['cfg.py'], { allowlist: [] }).findings.map((f) => f.ruleId);
};

describe('high-entropy assignment URL exemption', () => {
  it.each([
    'token_url = "https://oauth2.googleapis.com/token"',
    'auth_endpoint: https://login.microsoftonline.com/common/oauth2/v2.0/token',
    'AUTH_URL=http://auth.example.com/realms/main/protocol/openid-connect/token',
    "secret_manager_url = 'https://secretmanager.googleapis.com/v1/projects/demo-project-123/secrets'",
  ])('does not flag plain public URL %s', (line) => {
    expect(scan(`${line}\n`)).toEqual([]);
  });

  it.each([
    (s: string) => `auth_url = "https://admin:${s}@db.example.com/main"`,
    (s: string) => `token_url = "https://api.example.com/cb?access_token=${s}"`,
    (s: string) => `auth_callback = "https://app.example.com/cb#token=${s}"`,
    (s: string) => `secret = "https://${s}.example.com"`.replace('https://', 'https://user@'),
  ])('still flags credentialed or token-carrying URLs: %s', (fmt) => {
    expect(scan(`${fmt(rand(30))}\n`)).toContain('high-entropy-assignment');
  });

  it('still flags non-URL secrets', () => {
    expect(scan(`token = "${rand(30)}"\n`)).toContain('high-entropy-assignment');
  });
});
