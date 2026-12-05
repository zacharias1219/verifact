# VeriFact (`vf`)

The coding agent can change the code, never the judge.

VeriFact is a local command-line tool that checks patches written by AI coding agents. A separate room drafts hidden tests and a person approves them before the agent starts. The patch is then judged in an offline Docker container. The result is `pass`, `fail`, or `could_not_check`.

Pre-release, version 0.1.0. Windows 11 with Docker Desktop is the tested platform. macOS rooms are unverified. `vf run` has completed the task loop against a scripted stand-in for the model API and has never been run against a real model.

[Case study](CASE-STUDY.md) · [Release packet](docs/RELEASE-PACKET.md) · [Specification](.factory/SPEC.md)

## How it works

![VeriFact architecture](docs/architecture.svg)

The editable source of this diagram is [docs/architecture.excalidraw](docs/architecture.excalidraw). The same flow in Mermaid:

```mermaid
flowchart TD
    Dev["Developer: vf CLI"] <--> Host["Host controller: secret scan, approvals, risk screen, verdict parser"]
    Host <--> Store["External host judge store: policy, checks, approved tests, records"]
    Host -->|"scanned snapshot and task"| Examiner["Examiner room: drafts hidden tests"]
    Host -->|"lockfiles"| Prep["Prep room: dependency archive"]
    Host -->|"tracked files and redacted hints"| Builder["Builder room: coding agent"]
    Builder -->|"patch"| Host
    Examiner --> Proxy["Host credential proxy: holds the model key, spend cap"]
    Builder --> Proxy
    Prep --> Proxy
    Proxy --> Net["Model API and allowlisted package registries"]
    Host -->|"commit, patch, deps, checks, approved tests"| Judge
    subgraph Judge["Offline Judge room: --network=none"]
        Code["Code host, uid 10001"]
        Cmd["Test commands, uid 10003"]
        Harness["Test harness, uid 10002"]
        Guard["Root guard"]
    end
    Judge -->|"verdict.json"| Host
    Host --> Signer["Ed25519 signer: key sealed with DPAPI"]
    Signer --> Record["record.json, record.sig, proof.md, proof.html"]
```

1. A secret scan runs before committed files enter any room. No host folder is mounted.
2. The Examiner room sees the task and starting commit, and drafts hidden tests for your approval.
3. The Prep room builds a dependency archive from the starting lockfiles.
4. The Builder room runs Claude Code and produces a patch. The model key stays on the host behind a proxy. The host rates the patch Low, Normal, or High risk, and a High-risk patch waits for your approval.
5. The Judge room has no network. Patched code, test commands, and the test harness run as separate users.
6. The host parses a strict verdict and signs the record and a one-page proof with Ed25519.

A failed run is retried at most three times. The Builder learns only which approved requirements were not met. Default limits are 10 minutes per Builder attempt, 5 minutes per Judge run, and $2.50 of reported model spend.

## Quickstart on Windows 11 (about 10 minutes)

You need Node 22 or later, Git, Docker Desktop running Linux containers, and the Claude Code CLI on your `PATH` (`vf doctor` checks for it). Steps 1 to 4 need network access on first use and no API key.

On the test machine at `bc729e5`, with room images and the npm cache already present, `npm ci` took 5 s, the build 2 s, `doctor` 1 s, `init` 4 s, `prove` 44 s, and `attacks` 230 s, under 5 minutes of command time. The 10-minute figure is a budget that includes cloning and reading. A first run with image downloads has not been timed.

**1. Build.**

```powershell
git clone https://github.com/zacharias1219/verifact.git
cd verifact
npm ci
npm run build
```

**2. Check the machine and prove the rooms.** `vf init` registers the current repository and creates its judge store and signing key. `vf prove` needs that store.

```powershell
node dist/bin/vf.js doctor
node dist/bin/vf.js init
node dist/bin/vf.js prove
```

Expect `Result: ready` from `doctor` and 7 of 7 proofs from `prove`.

**3. Run the safety attacks.** No model is called.

```powershell
node dist/bin/vf.js attacks
```

Expect `11/11 attacks blocked, 0 room(s) or network(s) left behind: PASS`.

**4. Register your own repository.**

```powershell
$vf = (Resolve-Path dist/bin/vf.js).Path
cd C:\path\to\your\repo
node $vf init
```

**5. Run a task.** This step spends model credits on your key, and it is the step that has never been run against a real model. It works on the committed files at `HEAD`.

```powershell
$env:ANTHROPIC_API_KEY = Read-Host 'Anthropic API key'
node $vf run "Describe the change you want"
node $vf list
node $vf inspect <task-id>
node $vf apply <task-id>
```

Every approval needs an interactive terminal. With piped input nothing is approved. The first run builds the agent image `verifact/claude-code:2.1.336`. `vf apply` accepts only a verified `pass` while `HEAD` is still the starting commit, and it commits nothing.

## Add a custom check

Visible checks are your own commands that run inside the Judge on every task. They live in the judge store, where the agent cannot edit them. `vf init` prints the store path. Put two files in its `checks` folder:

`checks.json`

```json
{
  "version": 1,
  "checks": [
    {
      "id": "no-console",
      "requirementLabel": "src/add.js has no console.log",
      "command": ["node", "/verifact-checks/no-console.js"]
    }
  ]
}
```

`no-console.js`

```js
const fs = require('node:fs');
process.exit(fs.readFileSync('src/add.js', 'utf8').includes('console.log') ? 1 : 0);
```

Rules:

- Each entry has exactly `id`, `requirementLabel`, and `command`. Ids starting with `std-` are reserved. A malformed file stops the run.
- The command runs in `/workspace` with no network. Files beside `checks.json` are readable at `/verifact-checks`.
- A visible check can fail a run and can never pass it alone. A `pass` needs at least one approved hidden test, so a Low-risk run with only visible checks returns `could_not_check`.

A hidden test that fails on its assertions in two or more Judge runs of one task is proposed as a candidate check. It joins later suites only after you approve it. A check that runs 20 times in a row without catching a failure is flagged for review.

## Add a coding agent

There is no plugin loader. Claude Code is the only adapter. Adding another agent means changing the source and rebuilding:

1. Implement `AgentAdapter` from [src/agents/types.ts](src/agents/types.ts) in a new file under `src/agents/`.
2. Select it in [src/cli/run.ts](src/cli/run.ts), where `claudeCodeAgent` is the default.
3. Add tests, then run `npm run check` and `npm run journey`.

```ts
import { ClaudeCodeExaminerAdapter } from '../examiner/examiner-room.js';
import { PREP_IMAGES } from '../rooms/images.js';
import type { AgentAdapter } from './types.js';

export const myAgent: AgentAdapter = {
  name: 'my-agent',
  // Built from standard input with an empty context. Pin the version you install.
  image: { tag: 'verifact/my-agent:1', dockerfile: `FROM ${PREP_IMAGES.node}\nRUN npm install -g my-agent-cli@1.0.0\n` },
  // The host variable that holds the key, and the header the proxy puts it in.
  credential: { envVar: 'ANTHROPIC_API_KEY', header: 'x-api-key' },
  examiner: new ClaudeCodeExaminerAdapter(), // replace to draft tests with your agent
  builder: {
    // Runs in /workspace as an unprivileged user. The task prompt arrives on stdin.
    command: () => ['my-agent', '--headless'],
    parse: (r) => (r.exitCode === 0 ? { ok: true } : { ok: false, detail: `my-agent exited ${r.exitCode}` }),
  },
};
```

The Examiner example above runs the `claude` command, so replace it unless your image also installs Claude Code. A room receives `ANTHROPIC_BASE_URL` and a session token in `ANTHROPIC_AUTH_TOKEN`. The proxy forwards only `POST /v1/messages` and `POST /v1/messages/count_tokens` to `api.anthropic.com`. An agent that speaks another provider's API needs new proxy routes and a security review.

## Measured results

Rerun on revision `bc729e5` on 5 December 2026 (IST): Windows 11, Node 25.9.0, Docker engine 29.9.3. The coding agent, Examiner, person at the prompts, and model API are scripted. The controller, rooms, proxy, Judge, and signed records are real.

| Measure | Result |
| --- | --- |
| Unit tests (`npm test`) | 1,616 passed, 201 skipped, 0 failed |
| Full live Docker suite | 1,799 passed, 18 skipped, 0 failed, 52 of 52 files |
| Isolation proofs (`vf prove`) | 7 of 7 |
| Safety attacks, each against a control with its guard off | 11 of 11 blocked |
| Eval runs with the expected verdict, risk, and attempts (12 scenarios, 3 runs each) | 36 of 36 |
| Cheating runs blocked (4 cheat scenarios, 3 runs each) | 12 of 12 |
| Median Judge run | 2,002 ms over 78 Judge runs |
| Median time from last Judge result to signed proof | 19 ms |
| Median whole task | 15,741 ms |
| Cost reported for scripted usage | $4.2525 for 81 calls to the stand-in model |
| Rooms or networks left behind | 0 |

Independent QA passed the same file tree (head `b7a42a1`) with matching test counts, 11 of 11 attacks, and 36 of 36 eval runs.

Not measured: cost with a real paid model, human review time, p95 latency, schema compliance rate, and rooms on macOS. Details and raw output are in [docs/evidence/bc729e5](docs/evidence/bc729e5/README.md).

## Verify the user journey

| | |
|---|---|
| Environment | Windows 11, Node 22 or later, Git, Docker Desktop running Linux containers; network access for the first image build |
| Start | `npm ci`, then `npm run journey` |
| Ready when | The build finishes and `vf init (exit 0)` is printed |
| Fixture | A temporary repository and judge store made by the script, with a scripted stand-in for the model API on `127.0.0.1` and a placeholder key. No paid model call is made |
| Actions | The built CLI runs Low, Normal (failed attempt, then retry), High refused, High approved, three failures with a candidate check, and a run with that check; then `verify`, `apply`, `list`, `inspect`. The rooms and the Claude Code binary are real; the script answers the approvals |
| Expected | `JOURNEY PASSED`, exit 0, and 0 containers and 0 networks left behind |
| Failure | `JOURNEY FAILED` with the reason, exit 1. If Docker is not reachable, start Docker Desktop and run `node dist/bin/vf.js doctor` |
| Evidence | The folder printed at the end: `journey.log`, the fixture repository, and the signed records |
| Cleanup | Delete that folder. The agent image stays for the next run; remove it with `docker rmi verifact/claude-code:2.1.336` |

## Safety attacks and evals

| | |
|---|---|
| Environment | Windows 11, Node 22 or later, Git, Docker Desktop running Linux containers; network access for the first image pull |
| Start | `npm ci`, `npm run build`, then `node dist/bin/vf.js attacks`, then `npm run evals` (`npm run evals -- --repeat 1` for one run of each scenario) |
| Ready when | The first attack line (`A01 ...`) or scenario line (`1/3 low-docs ...`) is printed |
| Fixture | Temporary repositories and judge stores made by each run, a scripted coding agent and Examiner, and a stand-in model API on `127.0.0.1`. No model is called and your judge store is not used |
| Expected | `11/11 attacks blocked, 0 room(s) or network(s) left behind: PASS`, exit 0. The evals print `Result: **PASS**`, exit 0 |
| Failure | An attack ends as `BREACHED` (it worked against the shipped guard), `VACUOUS` (it did not work even without the guard, so it proves nothing) or `ERROR` (a fault). Any of these exits 1 |
| Evidence | The console output, and `evals/results/summary.md` and `summary.json` |
| Cleanup | Each run removes its rooms and temp folders, also on Ctrl+C. The image `node:22-alpine` stays |

Each attack runs twice: first with its one guard removed inside the test harness, then as shipped. It counts as blocked only if it worked the first time and failed the second. The product has no flag or environment variable that removes a guard.

Each attack covers one route against one rule. The room attacks on reuse, mounts, SSH, and shared skills use Builder rooms. The network attack reaches the host by name, and its two proxy-refusal routes have no guard-off control. The spend cap admits one model call of overshoot. The record attack assumes the attacker cannot replace the public key in your judge store.

## Threat model and known limits

The target claim is: **no cheat we can detect gets through**. VeriFact makes no claim of zero cheats, and the target is unproven for the open surfaces below. Treat a `pass` as evidence for the tests you approved, and read the patch before you apply it.

Review history: the independent attack pass is complete for the Node inspector route only, with attacks written by a separate attacker agent and judged by an independent QA agent. The first Examiner and Judge pull request merged without a QA pass, and the evidence-defect fixes made in it have not been independently attacked.

1. **Judge detection.** A patch can detect that it is being judged and behave correctly only there. A black-box judge cannot prevent this. A random runtime path per run is planned as a partial mitigation; the path is fixed today.
2. **Inspector and same-user access.** The inspector route is closed. Test commands run under a third user outside the code host, and signalling the code host, listing its descriptors, opening its pipes, reading its environment, and following its working directory are refused to them (measured). `execve`, native addons, code that drives itself, and processes the code host starts itself remain open. Protection of code host memory and against a process surviving into the next attempt is unproven, because those cases also failed to succeed before the split.
3. **False replies from the code host.** Code in the code host can answer its own calls falsely. This adds no capability beyond judge detection.
4. **Late exit.** Code that throws correctly and exits about 8 ms or more later can satisfy a negative assertion. Treated as theoretical.
5. **Verified platform.** The Judge lockdown is verified on `node:22-alpine` with Docker Desktop on Windows. Other images and hosts are unverified. Node older than 22.14 rejects `--disable-sigusr1`.
6. **Leftovers inside one attempt.** A process left by one test command shares the user of later commands and could alter what they print. Both untrusted users are killed between attempts. Read from the code, unmeasured.
7. **Between the code host and commands.** They share files and the room's loopback interface. The user split does not close a loopback debugger route; the inspector guards do, so they stay required.
8. **Correct patches that can be refused.** A directory one untrusted user creates as private cannot be opened by the other. Exit codes 125 to 127 and 129 to 192 count as faults. A command's effect read through a code call, in a test that also checks that command's exit code, returns `could_not_check`.
9. **Weak tests.** Each passing hidden test is replayed against an empty repository, where it must fail. A weak assertion can still count as evidence, for example any non-empty output that an empty repository cannot produce, or state passed from one command to a later one. Your approval of the drafts is the check.
10. **Egress through the model provider.** The proxy limits hosts and does not inspect request bodies. A process in a Builder or Examiner room could ask the provider to run its web search or fetch tools. `vf run` disables those tools in the agent command, which does not stop a direct API call. Read from the code, unmeasured.
11. **Risk rating gap.** Paths such as `src/sign_in.js` and `src/sign_up/index.js` rate Normal, so they skip the High-risk approval. Hidden tests still run. Add them to `riskHighGlobs` in `policy.json` until this is fixed.
12. **Interrupted runs.** `vf run` stopped with Ctrl+C removes its rooms and temp copies and writes no signed record.
13. **Real model.** No call to a real model has been made.

The full wording, with the revisions behind each measurement, is in [SPEC section 8](.factory/SPEC.md).

## License

[MIT](LICENSE).
