import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { claudeCodeAgent } from '../agents/claude-code.js';
import { ensureAgentImage } from '../agents/types.js';
import { dockerPreflight } from '../commands/prove.js';
import { closeRoomCreation, interruptTask } from '../controller/interrupt.js';
import { runTask } from '../controller/run-task.js';
import { loadSigningKey } from '../crypto/signer.js';
import { prepareDependencies } from '../deps/dependency-prep.js';
import { VfError } from '../errors.js';
import { runJudge } from '../judge/judge-room.js';
import { loadPolicy } from '../policy/policy.js';
import { startCredentialProxy } from '../proxy/credential-proxy.js';
import { HardenedContainerDriver } from '../rooms/hardened-container-driver.js';
import type { CliContext } from './main.js';
import { openStore } from './store.js';

const newTaskId = () => `task-${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${randomBytes(3).toString('hex')}`;

export async function runTaskCommand(task: string, ctx: CliContext): Promise<number> {
  const { repo, store } = await openStore(ctx);
  const policy = loadPolicy(store.policyFile);
  const keys = await loadSigningKey(store, ctx);
  const agent = ctx.services?.agent ?? claudeCodeAgent;
  const secret = ctx.env[agent.credential.envVar]?.trim();
  if (!secret) throw new VfError(`set ${agent.credential.envVar} in this shell. It stays on the host: rooms only reach the model through the VeriFact proxy.`);
  const docker = await dockerPreflight(ctx.runner);
  if (!docker.ok) throw new VfError(docker.detail);
  if (!existsSync(store.dirs.checks)) throw new VfError(`the judge store ${store.root} is incomplete; run \`vf init\``);

  const taskId = newTaskId();
  const driver = new HardenedContainerDriver({ runner: ctx.runner, labels: { ...ctx.services?.roomLabels, 'verifact.task': taskId } });
  const closeRooms = closeRoomCreation(driver);
  const interrupt = () => {
    ctx.err('vf: interrupted; removing the rooms and temp folders of this task');
    void interruptTask({ closeRooms, runner: ctx.runner, taskId, err: ctx.err }).finally(() => process.exit(130));
  };
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  try {
    const result = await runTask(
      {
        taskId,
        repo,
        store,
        keys,
        policy,
        runner: ctx.runner,
        agent,
        driver,
        startProxy: () =>
          startCredentialProxy({
            allowlist: policy.egressAllowlist,
            spendCapUsd: policy.spendCapUsd,
            priceUsdPerMTok: policy.priceUsdPerMTok,
            credential: { header: agent.credential.header, value: secret },
            upstreamTimeoutMs: policy.builderTimeoutSec * 1000,
            ...(ctx.services?.modelUpstream ? { upstream: ctx.services.modelUpstream } : {}),
          }),
        ensureImage: () => ensureAgentImage({ runner: ctx.runner, image: agent.image, out: ctx.out }),
        judge: runJudge,
        prepare: prepareDependencies,
        ask: ctx.ask ?? null,
        out: ctx.out,
      },
      task,
    );
    return result.verdict === 'pass' ? 0 : 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
  }
}
