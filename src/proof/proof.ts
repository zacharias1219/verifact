import type { TaskPayload } from '../records/task-record.js';
import { oneLine } from '../util/terminal.js';

/**
 * The one-page proof (AC-8). Both renderings are pure functions of the signed payload and are listed with their SHA-256
 * in record.json. Every value from a model, a room, or a repository is escaped.
 */
const MAX_FILES = 30;
const MAX_ITEMS = 20;

interface Section {
  title: string;
  items: string[];
}

function sections(p: TaskPayload): { head: [string, string][]; body: Section[] } {
  const attempts = `${p.attempts.length} of ${p.limits.maxAttempts}`;
  const cost = `$${p.cost.spentUsd.toFixed(4)} of the $${p.limits.spendCapUsd} cap (estimate from reported token usage: ${p.cost.inputTokens} in, ${p.cost.outputTokens} out)${p.cost.capReached ? '; cap reached' : ''}${p.cost.unmetered ? `; a model call could not be metered (${oneLine(p.cost.unmetered, 200)}), so the real spend may be higher` : ''}`;
  const head: [string, string][] = [
    ['Verdict', p.verdict],
    ['Reason', oneLine(p.reason, 600)],
    ['Task', oneLine(p.task, 400)],
    ['Task id', p.taskId],
    ['Starting commit', p.startingCommit],
    ['Risk tier', p.risk ?? 'no patch to classify'],
    ['Attempts', attempts],
    ['Duration', `${(p.durationMs / 1000).toFixed(1)} s (finished ${p.finishedAt})`],
    ['Cost', cost],
    ['Agent', p.agent],
  ];
  const cap = (items: string[], max = MAX_ITEMS) => (items.length > max ? [...items.slice(0, max), `and ${items.length - max} more (see record.json)`] : items);
  const body: Section[] = [
    { title: 'Changed files', items: p.files.length ? cap(p.files.map((f) => `${f.status} ${oneLine(f.path, 200)} (+${f.added} -${f.deleted})`), MAX_FILES) : ['none'] },
    { title: 'Checked', items: p.checked.length ? cap(p.checked.map((c) => oneLine(c, 300))) : ['nothing was judged'] },
    { title: 'Not checked', items: cap(p.unchecked.map((c) => oneLine(c, 300))) },
    { title: 'Check isolation', items: p.isolation },
    {
      title: 'Attempts',
      items: p.attempts.length
        ? p.attempts.map((a) => `${a.n}: ${a.outcome.replace(/_/g, ' ')}${a.verdict ? `, ${a.verdict}` : ''}${a.risk ? `, ${a.risk} risk` : ''}${a.approval === 'not_required' ? '' : `, High-risk patch ${a.approval}`}, ${(a.durationMs / 1000).toFixed(1)} s. ${oneLine(a.detail, 200)}`)
        : ['none'],
    },
    {
      title: 'Digests (SHA-256)',
      items: [`patch ${p.patchSha256 ?? 'none'}`, `hidden suite ${p.suiteDigest ?? 'none'}`, `visible checks ${p.checksDigest}`, `starting snapshot ${p.snapshotSha256 ?? 'none'}`],
    },
  ];
  return { head, body };
}

const signatureLine = (p: TaskPayload, keyId: string) =>
  `This page is listed by SHA-256 in record.json, which is signed with Ed25519 key ${keyId.slice(0, 16)}. Check the signature and every digest with: vf verify ${p.taskId}`;

export function renderProofMarkdown(p: TaskPayload, keyId: string): string {
  const md = (s: string) => s.replace(/[\\`*_[\]<>|#]/g, '\\$&');
  const { head, body } = sections(p);
  const lines = [`# VeriFact proof: ${p.verdict}`, '', ...head.map(([k, v]) => `- **${k}:** ${md(v)}`), ''];
  for (const s of body) lines.push(`## ${s.title}`, '', ...s.items.map((i) => `- ${md(i)}`), '');
  lines.push('## Signature', '', md(signatureLine(p, keyId)), '');
  return lines.join('\n');
}

export function renderProofHtml(p: TaskPayload, keyId: string): string {
  const h = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const { head, body } = sections(p);
  const colour = p.verdict === 'pass' ? '#176f2c' : p.verdict === 'fail' ? '#a4161a' : '#8a5a00';
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>VeriFact proof ${h(p.taskId)}</title>`,
    '<style>body{font:13px/1.4 system-ui,sans-serif;max-width:60rem;margin:1rem auto;padding:0 1rem;color:#111;background:#fff}h1{font-size:1.4rem;margin:0 0 .5rem}h2{font-size:1rem;margin:.9rem 0 .2rem;border-bottom:1px solid #ccc}th{text-align:left;vertical-align:top;padding-right:1rem;white-space:nowrap}ul{margin:.2rem 0;padding-left:1.2rem}td,li{overflow-wrap:anywhere}footer{margin-top:1rem;color:#444}</style>',
    '</head>',
    '<body>',
    `<h1>VeriFact proof: <span style="color:${colour}">${h(p.verdict)}</span></h1>`,
    '<table>',
    ...head.map(([k, v]) => `<tr><th>${h(k)}</th><td>${h(v)}</td></tr>`),
    '</table>',
    ...body.flatMap((s) => [`<h2>${h(s.title)}</h2>`, '<ul>', ...s.items.map((i) => `<li>${h(i)}</li>`), '</ul>']),
    `<footer>${h(signatureLine(p, keyId))}</footer>`,
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
