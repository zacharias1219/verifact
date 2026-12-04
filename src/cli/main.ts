import type { AgentAdapter } from '../agents/types.js';
import { proveCommand } from '../commands/prove.js';
import type { Ask } from '../controller/approval.js';
import { VfError } from '../errors.js';
import type { CredentialProxyOptions } from '../proxy/credential-proxy.js';
import type { HostContext } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { doctorCommand } from './doctor.js';
import { applyCommand } from './apply.js';
import { initCommand } from './init.js';
import { inspectCommand } from './inspect.js';
import { listCommand } from './list.js';
import { runTaskCommand } from './run.js';
import { verifyCommand } from './verify.js';

export const VERSION = '0.1.0';

export interface CliContext extends HostContext {
  cwd: string;
  nodeVersion: string;
  runner: CommandRunner;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Present only with an interactive terminal. Without it every approval gate stays closed. */
  ask?: Ask;
  /** Set by the test and journey harnesses only; `bin/vf.ts` never sets it and no environment variable reaches it. */
  services?: {
    agent?: AgentAdapter;
    /** Model API the credential proxy forwards to (a local stand-in). */
    modelUpstream?: NonNullable<CredentialProxyOptions['upstream']>;
    roomLabels?: Record<string, string>;
  };
}

/** Commands planned in later PR slices; they exit 2 so scripts never mistake them for success. */
const STUBS: Record<string, { usage: string; summary: string; pr: string }> = {
  attacks: { usage: 'vf attacks', summary: 'Run the 11 deterministic safety attack tests', pr: 'PR #6' },
};

const HELP = [
  `vf ${VERSION} - VeriFact: the coding agent can change the code, never the judge.`,
  '',
  'Usage: vf <command> [args]',
  '',
  'Commands:',
  '  vf init               Register this git repo, create its external judge store, signing key, and policy.json',
  '  vf verify <task-id>   Verify the Ed25519 signature and SHA-256 digests of a task record bundle',
  '  vf doctor             Check Node, git, docker, claude, and key sealing readiness',
  '  vf prove              Run the 7 Step 0 sandbox isolation proofs and write a signed readiness record',
  '  vf run "<task>"       Draft hidden tests for your approval, run the coding agent, judge the patch, write a signed proof',
  '  vf apply <task-id>    Apply a verified passing patch to the working tree (no commit, merge, or push)',
  '  vf list               List task history, risk, verdicts, attempts, and cost',
  '  vf inspect <task-id>  Show the verified proof, candidate checks, and idle checks',
  ...Object.values(STUBS).map((s) => `  ${s.usage.padEnd(21)} ${s.summary} (planned: ${s.pr})`),
  '',
  'Options: -h, --help   -v, --version',
].join('\n');

export async function main(argv: string[], baseCtx: CliContext): Promise<number> {
  const [command, ...rest] = argv;
  // The invocation directory (and so the target repo's git tree) is never a source of programs to run.
  const ctx: CliContext = {
    ...baseCtx,
    runner: (cmd, args, opts = {}) => baseCtx.runner(cmd, args, { ...opts, untrustedDirs: [...(opts.untrustedDirs ?? []), baseCtx.cwd] }),
  };
  try {
    if (command === undefined) {
      ctx.err(HELP);
      return 1;
    }
    if (command === '-h' || command === '--help' || command === 'help') {
      ctx.out(HELP);
      return 0;
    }
    if (command === '-v' || command === '--version') {
      ctx.out(VERSION);
      return 0;
    }
    switch (command) {
      case 'init':
        noArgs(command, rest);
        return await initCommand(ctx);
      case 'verify':
        return await verifyCommand(oneArg(rest, 'vf verify <task-id>'), ctx);
      case 'run':
        return await runTaskCommand(oneArg(rest, 'vf run "<task>"'), ctx);
      case 'apply':
        return await applyCommand(oneArg(rest, 'vf apply <task-id>'), ctx);
      case 'inspect':
        return await inspectCommand(oneArg(rest, 'vf inspect <task-id>'), ctx);
      case 'list':
        noArgs(command, rest);
        return await listCommand(ctx);
      case 'doctor':
        noArgs(command, rest);
        return await doctorCommand(ctx);
      case 'prove':
        noArgs(command, rest);
        return await proveCommand(ctx);
    }
    const stub = STUBS[command];
    if (stub) {
      ctx.err(`vf ${command}: not implemented yet (planned in ${stub.pr}). Usage: ${stub.usage}`);
      return 2;
    }
    ctx.err(`vf: unknown command "${command}"\n\n${HELP}`);
    return 1;
  } catch (e) {
    ctx.err(e instanceof VfError ? `vf: ${e.message}` : `vf: unexpected error: ${(e as Error).message}`);
    return 1;
  }
}

function oneArg(rest: string[], usage: string): string {
  if (rest.length !== 1 || rest[0]!.startsWith('-')) throw new VfError(`usage: ${usage}`);
  return rest[0]!;
}

function noArgs(command: string, rest: string[]): void {
  if (rest.length > 0) throw new VfError(`vf ${command} takes no arguments`);
}
