# VeriFact case study

VeriFact (`vf`) is a local command-line tool that judges patches written by AI coding agents. The agent works in one container. The tests that decide the result live outside the repository, are approved by a person before the agent starts, and run in a separate offline container.

Numbers below were measured on Windows 11 at revision `bc729e5` unless another revision is named. The project is pre-release. No call to a real model has been made.

## The problem

A coding agent that can edit a repository can also edit the tests in it, print a success message, or exit with status 0 before anything is checked. A green run then says little about the patch. VeriFact moves the deciding evidence to a place the agent cannot write to, and returns one of three verdicts: `pass`, `fail`, or `could_not_check`.

## Architecture

![VeriFact architecture](docs/architecture.svg)

| Part | Job |
| --- | --- |
| Host controller | Scans committed files for secrets, asks for approvals, screens patch risk, parses the verdict |
| Examiner room | Sees the task and starting commit, drafts hidden tests for approval |
| Prep room | Sees manifests and lockfiles, builds a hash-verified dependency archive |
| Builder room | Runs the coding agent on a copy of tracked files; the host computes the patch |
| Host credential proxy | Adds the model key on the host, forwards two API paths, enforces a spend cap |
| Offline Judge room | No network. Separate users for the patched code, test commands, and the test harness |
| External host store | Policy, checks, approved tests, dependency cache, and records, outside every repository |
| Ed25519 signer | Signs each task record; on Windows the private key is sealed with DPAPI |

The split inside the Judge matters most. Patched code runs in a code host under uid 10001. Each command a hidden test runs is its own `docker exec` under uid 10003. The harness that holds the test source runs under uid 10002. A broker on the host passes data between harness and code host, and a root guard checks the files and idle users before it writes the verdict.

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

## Three setbacks and their fixes

Each of these produced, or could produce, a `pass` that the evidence did not support.

### 1. Defect V: patched code reached the Node debugger

**What happened.** At `330baa5`, code under test could open the Node inspector in the process that answered the tests, then attach to it and change the answer. In independent attack runs against the real Judge, four patch variants whose `add` function multiplied its inputs received `pass`.

**Fix.** Both Judge processes start with `--disable-sigusr1` and handle SIGUSR1. The routes that open a debugger are refused in the main thread and in every worker thread. An opened or refused debugger turns a `pass` into `could_not_check`, and a real `fail` stays `fail`. At `fbeb7cc` the four variants ended in `fail`. In the Builder's own control-removal run (one run per control, not an independent run), removing either the `process.binding` refusal or the thread guard alone brought a forged `pass` back, which shows those two controls carry weight.

**What remained.** The fix closed the inspector route only. A later change (merged as `80eedb9`) moved test commands to a third user, so a command can no longer signal the code host or read its descriptors or environment. `execve`, native addons, and processes that the code host starts itself remain open.

### 2. Defect W: assertions that any output satisfies

**What happened.** A hidden test could assert something about a command's output that is always true, such as the output being a string. With a stub program that did nothing and one honest test beside it, seven such forms all received `pass`, in two of two live runs at `330baa5`.

**Fix.** Every passing hidden test now runs once more against an empty workspace. If it passes there, or that run does not finish, the verdict is `could_not_check`. The Builder wrote 11 vacuous cases that returned `pass` on the earlier code (`80eedb9`) and are refused after the fix. Independent QA wrote the seven forms in its own words and saw the same change. Merged as `4dcd774`.

**What it costs.** Extra runs take time. One stress case with 20 tests of three commands each measured 261.9 s against a 250 s internal trigger and a 300 s Judge limit. A weak assertion that fails on an empty repository can still count as evidence, so the approval step still matters.

### 3. Defect Y: an unfinished replay counted as proof

**What happened.** To check that a test depends on a command, the Judge replays the test without it. Independent QA injected a timeout, a failed start, and a missing exit code into such a replay. The run returned `pass` while its own log listed the replay as unfinished. The same gap existed on the previous main branch.

**Fix.** A replay in which a command gave no answer is now unfinished, and the run is `could_not_check`. Exit codes 125 to 127 from a started command still count as an answer, so a build-then-run test keeps working. On the pre-fix revision `d65c5f8`, the new fault cases failed as expected (9 unit, 6 live, and 6 written by QA). At `6916842` QA passed the fix: 12 of 12 new holdout cases and 1,654 tests in the full live suite with 0 failures and 18 skipped.

**What was not shown.** The faults were injected. QA did not observe a natural fault causing this result.

The rule that came out of it now applies to every verification path in the project: keep a broken runner distinct from a failing program, and never count an unfinished run as evidence.

## Limits

The target claim is that no cheat VeriFact can detect gets through. It is a target. The claim stays unproven for open surfaces, and the full list is in the [README threat model](README.md#threat-model-and-known-limits) and [SPEC section 8](.factory/SPEC.md). The largest one: a patch can detect that it is being judged and behave correctly only there.

## What has not been measured

- Cost with a real, paid model. All cost figures come from a scripted stand-in.
- Time a person needs to review the drafted tests and the proof page.
- p95 latency and schema compliance rate. The committed eval summary computes neither.
- Rooms on macOS. CI runs unit tests, lint, typecheck, and build there, with no live Docker tests.
- How well any model writes code. The evals script the agent.

## How it was built

Work shipped as small pull requests with failing tests written first. A separate QA agent, starting from the specification and the diff, wrote its own holdout cases and gave the verdict. The builder agent did not grade its own work. One early pull request (the first Examiner and Judge slice) merged without a QA pass; its later defect fixes are noted in the threat model.
