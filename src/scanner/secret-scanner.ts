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

/**
 * `<name that is, starts with, or contains secret|token|password|api key...> [:=] "<value>"`. The value is
 * any run of non-space, non-quote characters, so symbol-heavy passwords count.
 */
const ASSIGNMENT =
  /(?<![A-Za-z0-9_])([A-Za-z0-9_.-]*?(?:secret|token|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|auth|credential|client[_-]?secret)[A-Za-z0-9_.-]*)["']?\s*[:=]\s*["'`]?([^\s"'`]{16,})/gi;
const TRAILING_PUNCT = /[;,)}\]]+$/;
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
/** Plain public http(s) URL: host and path only, no userinfo (`user:pass@`), query, or fragment. */
const PLAIN_PUBLIC_URL = /^https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._~%!$&'()*+,;=:-]*)*$/i;

/**
 * A plain public URL is exempt only when no host label or path piece is itself secret-like: capability URLs
 * (Slack and Discord webhooks, Telegram `bot<id>:<token>`) carry their secret in the path.
 */
function isExemptPublicUrl(v: string): boolean {
  if (!PLAIN_PUBLIC_URL.test(v)) return false;
  const rest = v.replace(/^https?:\/\//i, '');
  const pieces = rest.split(/[/.:]/).filter(Boolean);
  return !pieces.some((p) => (/^[0-9a-f]+$/i.test(p) ? p.length >= 32 : p.length >= 20 && /\d/.test(p) && /[A-Za-z]/.test(p) && shannonEntropy(p) >= 3.5));
}

function looksLikeSecret(v: string): boolean {
  if (PLACEHOLDER.test(v) || MEMBER_EXPR.test(v) || isExemptPublicUrl(v)) return false;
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

    const { text, binary } = decodeForScan(buf);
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
        const value = (m[2] ?? '').replace(TRAILING_PUNCT, '');
        const start = (m.index ?? 0) + m[0].lastIndexOf(value);
        if (covered.some(([a, b]) => start >= a && start < b)) continue;
        if (looksLikeSecret(value)) add(i + 1, 'high-entropy-assignment', value);
      }
    });
  }
  const findings = all.filter((f) => !allow.has(f.digest));
  return { findings, suppressed: all.length - findings.length, filesScanned: paths.length };
}

/**
 * UTF-16 text (BOM, or the alternating-NUL pattern of ASCII text, e.g. PowerShell 5.1 `Out-File`) is
 * decoded before matching; other NUL-bearing files are scanned as Latin-1 binary.
 */
export function decodeForScan(buf: Buffer): { text: string; binary: boolean } {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { text: buf.subarray(2).toString('utf16le'), binary: false };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { text: swap16(buf.subarray(2)).toString('utf16le'), binary: false };
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return { text: buf.subarray(3).toString('utf8'), binary: false };
  const head = buf.subarray(0, 8192);
  if (!head.includes(0)) return { text: buf.toString('utf8'), binary: false };
  const pairs = Math.floor(head.length / 2);
  if (pairs >= 2) {
    let le = 0;
    let be = 0;
    for (let i = 0; i + 1 < head.length; i += 2) {
      if (head[i] !== 0 && head[i + 1] === 0) le++;
      else if (head[i] === 0 && head[i + 1] !== 0) be++;
    }
    if (le / pairs >= 0.9) return { text: buf.toString('utf16le'), binary: false };
    if (be / pairs >= 0.9) return { text: swap16(buf).toString('utf16le'), binary: false };
  }
  return { text: buf.toString('latin1'), binary: true };
}

function swap16(b: Buffer): Buffer {
  const out = Buffer.alloc(b.length - (b.length % 2));
  for (let i = 0; i + 1 < b.length; i += 2) {
    out[i] = b[i + 1]!;
    out[i + 1] = b[i]!;
  }
  return out;
}

function registryFileHasCredential(base: string, text: string): boolean {
  if (/^\.npmrc$/i.test(base)) return /(^|[\s:])_(authToken|auth|password)\s*=\s*\S+/im.test(text);
  return /^\s*password\s*[:=]\s*\S+/im.test(text);
}
