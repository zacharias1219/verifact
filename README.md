# VeriFact (`vf`)

The coding agent can change the code, never the judge.

VeriFact is a local CLI for checking patches written by AI coding agents. Hidden tests are drafted in a separate room and approved by a person before the agent starts. The patch is then judged in an offline Docker container, and the result is `pass`, `fail`, or `could_not_check`. Missing or unreliable evidence should give `could_not_check`; the known exceptions are listed below.

## Status

In development, with no release. `vf run` completes the task loop against a scripted stand-in for the model API (see "Verify the user journey"). It has not been run against a real model.

| Part | State |
|---|---|
| `vf init`, `vf verify`, `vf doctor`, `vf prove` | Available |
| Secret scanner, risk classifier, offline dependency prep | Built; connected by `vf run` |
| Examiner room, offline Judge, verdict parser | Built; PR #4 merged without a QA PASS |
| Inspector-route fix (defect V) | Merged in PR #5 with a QA PASS for that route only |
| Commands outside the code host (PR #5 slice 2) | Merged in PR #8 with a QA PASS on `240db8c` |
| Evidence rule and empty-workspace run (PR #5 slice 3) | Merged in PR #9 with a QA PASS on `6916842` |
| `vf run`, `vf apply`, `vf list`, `vf inspect`, proof page, candidate checks | Built; review state is in `.factory/HANDOFF.md` |
| `vf attacks` (11 safety attacks), golden eval suite (`npm run evals`) | Built in PR #6; review state is in `.factory/HANDOFF.md` |

Before the PR #4 merge, the live Docker suite at `81ed588` recorded 1,445 passed and 3 skipped on Windows 11. These are the project's own tests. At `fbeb7cc`, the PR #5 head, QA recorded 1,504 passed, 17 skipped and 0 failed in one full live run. The independent attack pass covers the inspector route only (see the security model below).

## How it works

1. A secret scan runs before committed files enter any room. No host folder is mounted.
2. The Examiner room sees the task and starting commit, and drafts hidden tests for human approval.
3. The Builder room runs Claude Code and produces a patch. Model keys stay on the host behind a proxy. The host classifies the patch as Low, Normal, or High risk; a High-risk patch waits for your approval.
4. The Judge room runs with no network. Loaded code runs in a code host under one unprivileged user, and each command a hidden test runs starts outside it under another. Both are separate from the hidden tests and the harness.
5. The host parses a strict verdict and signs the record and a one-page proof (`proof.md`, `proof.html`) with Ed25519.

A failed run is retried at most three times. The Builder learns only which approved requirements were not met. A run also stops at 10 minutes per Builder attempt, 5 minutes per Judge run, and $2.50 of reported model spend.

## Try it

Needs Node 22 or later, Git, and Docker Desktop. Windows 11 is the tested platform. macOS rooms are unverified.

```sh
npm ci
npm run build
node dist/bin/vf.js doctor
node dist/bin/vf.js prove
```

Then, in a terminal inside your own repository (PowerShell, with `$vf` set to the full path of `dist/bin/vf.js`):

```powershell
node $vf init
$env:ANTHROPIC_API_KEY = Read-Host 'Anthropic API key'
node $vf run "Describe the change you want"
node $vf list
node $vf inspect <task-id>
node $vf apply <task-id>
```

`vf run` spends model credits on your key. It works on the committed files at `HEAD`. Every approval needs an interactive terminal; with piped input nothing is approved. The first run builds the agent room image `verifact/claude-code:2.1.336`. `vf apply` accepts only a verified `pass` while `HEAD` is still the starting commit, and it commits nothing.

Optional visible checks live in the judge store that `vf init` prints, in `checks/checks.json`:

```json
{ "version": 1, "checks": [{ "id": "readme", "requirementLabel": "README exists", "command": ["node", "-e", "process.exit(require('fs').existsSync('README.md') ? 0 : 1)"] }] }
```

A requirement that fails with an assertion in two or more attempts of a task is proposed as a candidate check. It joins later suites only after you approve it. A check that runs 20 times in a row without catching a failure is flagged for review.

## Verify the user journey

| | |
|---|---|
| Environment | Windows 11, Node 22 or later, Git, Docker Desktop running Linux containers; network access for the first image build |
| Start | `npm ci`, then `npm run journey` |
| Ready when | The build finishes and `vf init (exit 0)` is printed |
| Fixture | A temporary repository and judge store made by the script, with a scripted stand-in for the model API on `127.0.0.1` and a placeholder key. No paid model call is made |
| Actions | The built CLI runs Low, Normal (failed attempt, then retry), High refused, High approved, three failures with a candidate check, and a run with that check; then `verify`, `apply`, `list`, `inspect`. The rooms and the Claude Code binary are real; approvals are answered by the script |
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

Each attack runs twice: first with its one guard removed inside the test harness, then as shipped. It counts as blocked only if it worked the first time and not the second. The product has no flag or environment variable that removes a guard.

What the attacks do not show: each covers one route against one rule, not every route. The room attacks on reuse, mounts, SSH and shared skills use Builder rooms. The network attack reaches the host by name, not by raw address. The spend cap admits one model call of overshoot. The record attack assumes the attacker cannot replace the public key in your judge store.

## Security model & known limitations

The target claim is: **no cheat we can detect gets through**. VeriFact makes no claim of zero cheats. The independent attack pass is complete for the inspector route only: a dedicated Red Team Attacker agent wrote the attacks, and Adversarial QA & Reviewer ran and judged them. The claim stays unproven for the open surfaces in limit 2, and the evidence-defect fixes from PR #4 (Q to U) have not been independently attacked.

A process exit code can fail a run and can never pass it. A low-risk run with only visible checks returns `could_not_check` until the out-of-process harness runs those checks with token-bound results.

Known and accepted limits of a black-box judge:

1. **Judge detection.** A patch can detect that it is being judged and behave correctly only there. A black-box judge cannot prevent this. Randomizing the runtime path per run is planned as a partial mitigation; the path is fixed in the current code.
2. **Inspector and same-user access (defect V, strike 1).** The inspector route is closed on `main` as of `34b8778`: both processes start with `--disable-sigusr1` and handle SIGUSR1, the debugger-opening routes are refused, the guard is loaded into every worker thread, and an opened or refused debugger turns a `pass` into `could_not_check` (a real `fail` stays `fail`). This closes one route; the defect class stays open.
   - **Out-of-process split (PR #5 slice 2):** commands run under a third uid outside the code host (see the specification).
     - **Refused to a command, measured:** signalling the code host, listing its descriptors, opening its request and reply pipes, reading its environment and following its working directory were allowed on `31389ba` and are refused on the split. Independent QA measured this on `1adf381`, and a live test in `tests/integration/judge-split-live.test.ts` holds it. QA passed `240db8c`, which adds the test.
     - **Unproven, memory:** the kernel refused `/proc/<pid>/mem` of the code host on `31389ba` too, so the split gets no credit for it.
     - **Unproven, survival into the next attempt:** the independent case for a process outliving its attempt did not succeed on `31389ba` either, which already cleaned it up. Checks on the split find nothing left, which is not a before and after proof.
   - **Open:** `execve`, native addons, code that drives itself, and any process the code host starts itself, which shares its uid and therefore that access.
   - **Start-up windows:** the worker thread window is reachable and exploitable without the fix, and closed by it. The worker process window (a signal before its handlers exist) is a separate surface, still not shown reachable by a patch.
   - **Evidence limits:** measured on Windows 11, Docker Desktop and `node:22-alpine` only. Node older than 22.14 rejects `--disable-sigusr1`. The worker and harness SIGUSR1 handlers and the thread constructor guard have no live red test of their own; they are defence in depth behind the opener pins. The PASS rests on the Red Team Attacker's attacks plus QA's own, and QA's self-authored variants remain filter-limited.
3. **False replies from the code host.** Code in the code host can answer its own calls falsely. Since PR #5 slice 2 it sees only ids the broker creates. This is an accepted limit with no defect opened: it adds no capability beyond judge detection (limit 1). Independent QA measured such a case as `pass` on `31389ba` and on `1adf381`.
4. **Late exit.** Code that throws correctly and exits about 8 ms or more later can satisfy a negative assertion. Treated as theoretical.
5. **Verified platform.** The Judge lockdown is verified on `node:22-alpine` with Docker Desktop on Windows only. Other images and hosts are unverified.
6. **Leftovers inside one attempt.** Commands are not killed between each other, so that a server started by one command can answer the next. A process left by one command shares the uid of later commands and could alter what they print. Accepted. This comes from reading the code and is unmeasured. The processes of both untrusted uids are killed between attempts.
7. **Between the code host and commands.** They share files and the room's loopback interface. Loopback between them is not blocked. **The split does not close the loopback debugger route; the inspector guards of limit 2 do, so they stay required.** Measured by QA on `1adf381` with the guards removed from a scratch copy: commands still reached a debugger that the code host opened; two cases returned `pass`, and three more passed inside the harness and were stopped only by the final host check for an opened debugger. With the guards in place those cases are green. The older cases in which a command signals its parent do not reach the code host since the split (the parent id is 0), so they test neither the guards nor the split. That blocking loopback per uid is unavailable in this room comes from reading the code and is unmeasured. A live test finds no IP socket and no named unix socket in a room that runs no such server, so the broker and the harness offer nothing to connect to.
8. **File shapes that can fail a correct patch.**
   - **Measured:** a directory made with `mkdtemp` is `0700`. A command is refused one that a call made, and a call is refused one that a command made: permission denied both ways, where `31389ba` allowed both. A live test holds this. A command cannot change the mode or owner of a submitted file or directory, or set explicit timestamps on a submitted file, because it does not own them (QA, `1adf381`).
   - **Read from the code, unmeasured:** any other file or directory that one untrusted uid deliberately creates as `0600` or `0700` and the other must open; on a Windows host, a single command line longer than about 32,000 characters.
9. **Exit codes treated as faults.** A command that exits with 125 to 127 or 129 to 192 counts as not run or killed, so a test that expects such a code fails.
10. **Egress through the model provider.** The proxy limits which hosts a Builder or Examiner room can reach, and does not inspect request bodies. A process in such a room could ask the model provider to run its web search or web fetch tools. `vf run` turns those tools off in the agent command, which does not stop a direct API call. Found by reading the code; not measured.

Each hidden test covers one requirement, and each passing test runs once more against an empty repository, where it must fail. A wrong patch can still get `pass` when a weak test slips through approval: for example, state passed from one command to a later one counts as evidence, and so does any output that an empty repository cannot produce. The specification lists these limits (section 8, limit 10).

Treat a `pass` as evidence for the approved tests, and review the patch before applying it.

The full specification is in [.factory/SPEC.md](.factory/SPEC.md).

## License

See [LICENSE](LICENSE).
