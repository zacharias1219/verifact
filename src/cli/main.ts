import { proveCommand } from '../commands/prove.js';
import { VfError } from '../errors.js';
import type { HostContext } from '../store/host-store.js';
import type { CommandRunner } from '../util/exec.js';
import { doctorCommand } from './doctor.js';
import { initCommand } from './init.js';
import { verifyCommand } from './verify.js';

export const VERSION = '0.1.0';

export interface CliContext extends HostContext {
  cwd: string;
  nodeVersion: string;
  runner: CommandRunner;
  out: (line: string) => void;
  err: (line: string) => void;
}

/** Commands planned in later PR slices; they exit 2 so scripts never mistake them for success. */
const STUBS: Record<string, { usage: string; summary: string; pr: string }> = {
  run: { usage: 'vf run "<task>"', summary: 'Run the full verified task loop', pr: 'PR #5' },
  apply: { usage: 'vf apply <task-id>', summary: 'Apply a verified passing patch to the working tree', pr: 'PR #5' },
  list: { usage: 'vf list', summary: 'List task history, risk, verdicts, attempts, and cost', pr: 'PR #5' },
  inspect: { usage: 'vf inspect <task-id>', summary: 'Show proof details and pending check proposals', pr: 'PR #5' },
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
        if (rest.length !== 1 || rest[0]!.startsWith('-')) throw new VfError('usage: vf verify <task-id>');
        return await verifyCommand(rest[0]!, ctx);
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

function noArgs(command: string, rest: string[]): void {
  if (rest.length > 0) throw new VfError(`vf ${command} takes no arguments`);
}
