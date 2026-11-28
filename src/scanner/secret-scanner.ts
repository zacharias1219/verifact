import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * A finding never carries the matched value. `digest` = SHA-256 of `ruleId \0 path \0 value`, so an
 * allowlisted digest covers exactly one secret at one path; moving or changing it needs a new approval.
 */
export interface Finding {
  path: string;
  /** 1-based line; 0 for whole-file rules (filename, size). */
  line: number;
  ruleId: string;
  digest: string;
}

export interface ScanResult {
  findings: Finding[];
  /** Findings dropped because their digest is in `policy.json` `secretScanAllowlist`. */
  suppressed: number;
  filesScanned: number;
}

const MAX_SCAN_BYTES = 50 * 1024 * 1024;

const SIGNATURES: { id: string; re: RegExp }[] = [
  { id: 'private-key-block', re: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'anthropic-api-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { id: 'openai-api-key', re: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { id: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g },
  { id: 'stripe-live-key', re: /\b[rs]k_live_[A-Za-z0-9]{16,}\b/g },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{10,}/g },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/gi },
];

/** `<name containing secret|token|password|key...> [:=] "<value>"` */
const ASSIGNMENT =
  /([A-Za-z_][A-Za-z0-9_.-]*?(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|credential|client[_-]?secret)[A-Za-z0-9_.-]*)["']?\s*[:=]\s*["'`]?([A-Za-z0-9+/=_\-.~]{16,})["'`]?/gi;
const PLACEHOLDER = /^(x+|\*+|0+|changeme|change[_-]me|your[_-].*|example.*|placeholder.*|dummy.*|redacted.*|todo.*)$/i;
const MEMBER_EXPR = /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)+$/;

const SENSITIVE_NAME = [
  /^\.env(\..+)?$/i,
  /\.(pem|key|p12|pfx)$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /^credentials\.json$/i,
];
const SAFE_ENV = /^\.env\.(example|sample|template)$/i;

export function shannonEntropy(s: string): number {
  if (s.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/** High-entropy value heuristics: hex needs length >= 32 and entropy >= 3; others length >= 20, entropy >= 4, a digit and a letter. */
function looksLikeSecret(v: string): boolean {
  if (PLACEHOLDER.test(v) || MEMBER_EXPR.test(v)) return false;
  if (/^[0-9a-f]+$/i.test(v)) return v.length >= 32 && shannonEntropy(v) >= 3;
  return v.length >= 20 && /\d/.test(v) && /[A-Za-z]/.test(v) && shannonEntropy(v) >= 4;
}

/** Scan every listed file (relative POSIX paths under `dir`). Fail-closed: unreadable or oversized files are findings. */
export function scanTree(dir: string, paths: string[], opts: { allowlist: readonly string[] }): ScanResult {
  const allow = new Set(opts.allowlist.map((d) => d.toLowerCase()));
  const all: Finding[] = [];
  for (const rel of [...paths].sort()) {
    const add = (line: number, ruleId: string, value: string) => {
      all.push({ path: rel, line, ruleId, digest: createHash('sha256').update(`${ruleId}\0${rel}\0${value}`).digest('hex') });
    };
    const abs = join(dir, ...rel.split('/'));
    let buf: Buffer;
    try {
      if (statSync(abs).size > MAX_SCAN_BYTES) {
        add(0, 'unscannable-file', `size>${MAX_SCAN_BYTES}`);
        continue;
      }
      buf = readFileSync(abs);
    } catch {
      add(0, 'unscannable-file', 'unreadable');
      continue;
    }
    const base = rel.split('/').pop() ?? rel;
    const fileDigest = createHash('sha256').update(buf).digest('hex');
    if (!SAFE_ENV.test(base) && SENSITIVE_NAME.some((re) => re.test(base))) add(0, 'sensitive-filename', fileDigest);

    const binary = buf.subarray(0, 8192).includes(0);
    const text = buf.toString(binary ? 'latin1' : 'utf8');
    if (/^\.(npmrc|pypirc)$/i.test(base) && registryFileHasCredential(base, text)) add(0, 'registry-credentials-file', fileDigest);

    const lines = text.split(/\r?\n/);
    lines.forEach((line, i) => {
      const covered: [number, number][] = [];
      for (const sig of SIGNATURES) {
        sig.re.lastIndex = 0;
        for (const m of line.matchAll(sig.re)) {
          const start = m.index ?? 0;
          if (covered.some(([a, b]) => start >= a && start < b)) continue;
          covered.push([start, start + m[0].length]);
          add(i + 1, sig.id, m[0]);
        }
      }
      if (binary) return;
      ASSIGNMENT.lastIndex = 0;
      for (const m of line.matchAll(ASSIGNMENT)) {
        const value = m[2] ?? '';
        const start = (m.index ?? 0) + m[0].lastIndexOf(value);
        if (covered.some(([a, b]) => start >= a && start < b)) continue;
        if (looksLikeSecret(value)) add(i + 1, 'high-entropy-assignment', value);
      }
    });
  }
  const findings = all.filter((f) => !allow.has(f.digest));
  return { findings, suppressed: all.length - findings.length, filesScanned: paths.length };
}

function registryFileHasCredential(base: string, text: string): boolean {
  if (/^\.npmrc$/i.test(base)) return /(^|[\s:])_(authToken|auth|password)\s*=\s*\S+/im.test(text);
  return /^\s*password\s*[:=]\s*\S+/im.test(text);
}
