import { createHash } from 'node:crypto';
import { VfError } from '../errors.js';
import type { ExaminerAdapter } from '../examiner/examiner-room.js';
import type { CommandRunner } from '../util/exec.js';

export interface AgentImage {
  tag: string;
  /** Built from standard input with an empty context: nothing from the host or the repository goes into it. */
  dockerfile: string;
}

export interface BuilderAdapter {
  /** argv run in the Builder room, cwd /workspace, as an unprivileged user. The prompt arrives on stdin. */
  command(): string[];
  /** Whether the agent says it finished. Its output comes from the untrusted room and proves nothing about the patch. */
  parse(r: { exitCode: number | null; stdout: string; stderr: string }): { ok: true } | { ok: false; detail: string };
}

/**
 * What a coding agent has to provide to run in VeriFact rooms. Claude Code is the one adapter today; a Codex adapter
 * implements the same interface (and needs OpenAI routes in the credential proxy, which do not exist yet).
 */
export interface AgentAdapter {
  readonly name: string;
  readonly image: AgentImage;
  /** Host environment variable holding the model key, and the header the proxy puts it in. Never sent to a room. */
  readonly credential: { envVar: string; header: string };
  readonly examiner: ExaminerAdapter;
  readonly builder: BuilderAdapter;
}

export function selectAgent(name: string, available: readonly AgentAdapter[]): AgentAdapter {
  const found = available.find((a) => a.name === name);
  if (!found) throw new VfError(`no "${name}" adapter is available (have: ${available.map((a) => a.name).join(', ')})`);
  return found;
}

const DIGEST_LABEL = 'verifact.dockerfile';

/** Build the agent image unless the local one was built from this exact Dockerfile. */
export async function ensureAgentImage(o: { runner: CommandRunner; image: AgentImage; out: (line: string) => void }): Promise<void> {
  const digest = createHash('sha256').update(o.image.dockerfile).digest('hex');
  const have = await o.runner('docker', ['image', 'inspect', '--format', `{{index .Config.Labels "${DIGEST_LABEL}"}}`, o.image.tag], { timeoutMs: 60_000 });
  if (have.code === 0 && have.stdout.trim() === digest) return;
  o.out(`Building the agent room image ${o.image.tag} (first run only; downloads the agent CLI) ...`);
  const r = await o.runner('docker', ['build', '--tag', o.image.tag, '--label', `${DIGEST_LABEL}=${digest}`, '-'], { input: o.image.dockerfile, timeoutMs: 900_000 });
  if (r.code !== 0) throw new VfError(`could not build the agent image ${o.image.tag}: ${(r.stderr.trim().split('\n').pop() ?? '').slice(0, 300)}`);
}
