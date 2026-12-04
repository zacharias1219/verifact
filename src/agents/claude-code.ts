import { ClaudeCodeExaminerAdapter } from '../examiner/examiner-room.js';
import { PREP_IMAGES } from '../rooms/images.js';
import type { AgentAdapter, BuilderAdapter } from './types.js';

/** Pinned CLI release installed in the agent room image. */
export const CLAUDE_CODE_VERSION = '2.1.336';

const DOCKERFILE = [
  `FROM ${PREP_IMAGES.node}`,
  'RUN apk add --no-cache bash libgcc libstdc++ ripgrep',
  `RUN npm install -g --no-audit --no-fund --no-update-notifier @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}`,
  'ENV SHELL=/bin/bash USE_BUILTIN_RIPGREP=0 DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_TELEMETRY=1 DISABLE_ERROR_REPORTING=1',
  '',
].join('\n');

/**
 * Claude Code in headless mode as the Builder. Permission prompts are skipped because the room is the boundary: no host
 * mounts, no network beyond the model proxy, an unprivileged user, and nothing but the patch leaves it.
 */
export class ClaudeCodeBuilderAdapter implements BuilderAdapter {
  command(): string[] {
    return ['claude', '-p', '--output-format', 'json', '--dangerously-skip-permissions', '--disallowedTools', 'WebSearch,WebFetch'];
  }

  parse(r: { exitCode: number | null; stdout: string; stderr: string }): { ok: true } | { ok: false; detail: string } {
    let env: { is_error?: unknown; result?: unknown } | null = null;
    try {
      const parsed: unknown = JSON.parse(r.stdout);
      if (typeof parsed === 'object' && parsed !== null) env = parsed as { is_error?: unknown; result?: unknown };
    } catch {
      /* reported below */
    }
    if (r.exitCode === 0 && env && env.is_error === false) return { ok: true };
    const said = typeof env?.result === 'string' ? env.result : r.stderr.trim().split('\n').pop() || 'no usable output';
    return { ok: false, detail: `Claude Code did not finish (exit ${r.exitCode}): ${said.slice(0, 300)}` };
  }
}

export const claudeCodeAgent: AgentAdapter = {
  name: 'claude-code',
  image: { tag: `verifact/claude-code:${CLAUDE_CODE_VERSION}`, dockerfile: DOCKERFILE },
  credential: { envVar: 'ANTHROPIC_API_KEY', header: 'x-api-key' },
  examiner: new ClaudeCodeExaminerAdapter(),
  builder: new ClaudeCodeBuilderAdapter(),
};
